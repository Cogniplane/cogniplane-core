import type { FastifyInstance, FastifyReply } from "fastify";

import {
  GithubAllowedRepositoriesRequestSchema,
  GithubAllowedRepositoriesResponseSchema,
  GithubConnectionConfirmRequestSchema,
  GithubConnectionStatusSchema,
  GithubRepositoryListResponseSchema,
  GithubUserConnectionSchema
} from "@cogniplane/shared-types";

import { ensureUser } from "../../../lib/db.js";
import { apiError, notFoundError } from "../../../lib/http-errors.js";
import { parseRequestInput } from "../../../lib/route-validation.js";
import { serialize } from "../../../lib/serialize-response.js";
import type { BuiltinConnectorInput } from "../../connectors/connector-module.js";
import { createUserOAuthConnectionHandlers } from "../integration-oauth-routes.js";
import {
  GithubConnectionError,
  GithubConnectionNotConfiguredError,
  type GithubConnectionService
} from "./github-connection-service.js";
import { InvalidGithubRepositoryListError } from "./github-repository-allowlist.js";

export type GithubSettingsRouteDeps = {
  githubConnections: Pick<
    GithubConnectionService,
    | "getConnectionStatus"
    | "getAuthorizationUrl"
    | "disconnect"
    | "listAccessibleRepositories"
    | "setAllowedRepositories"
    | "confirm"
  >;
  loadIntegrationEnablement: BuiltinConnectorInput["loadIntegrationEnablement"];
};

const GITHUB_CONNECTION_ERROR_STATUS: Record<GithubConnectionError["code"], number> = {
  not_connected: 404,
  credentials_unusable: 409,
  upstream_unavailable: 502,
  account_changed: 409
};

// Maps the failures of a GitHub repository settings request to a response.
// Anything else is a bug and rethrows to the global error handler.
function sendGithubRepositoryError(reply: FastifyReply, error: unknown) {
  if (error instanceof GithubConnectionNotConfiguredError) {
    reply.code(503);
    return notFoundError("github_integration_not_configured");
  }
  if (error instanceof GithubConnectionError) {
    reply.code(GITHUB_CONNECTION_ERROR_STATUS[error.code]);
    return apiError(`github_${error.code}`, error.message);
  }
  if (error instanceof InvalidGithubRepositoryListError) {
    reply.code(400);
    return apiError("invalid_request", error.message);
  }
  throw error;
}

// Member routes. Tenant and user always come from `request.auth`.
export function registerGithubSettingsRoutes(app: FastifyInstance, deps: GithubSettingsRouteDeps): void {
  const handlers = createUserOAuthConnectionHandlers(app, {
    integrationId: "github",
    errorPrefix: "github",
    statusSchema: GithubConnectionStatusSchema,
    confirmRequestSchema: GithubConnectionConfirmRequestSchema,
    userConnectionSchema: GithubUserConnectionSchema,
    isNotConfiguredError: (error) => error instanceof GithubConnectionNotConfiguredError,
    loadIntegrationEnablement: deps.loadIntegrationEnablement,
    getConnectionStatus: (tenantId, userId) => deps.githubConnections.getConnectionStatus(tenantId, userId),
    getAuthorizationUrl: (input) => deps.githubConnections.getAuthorizationUrl(input),
    confirm: (tenantId, userId, body, version) =>
      deps.githubConnections.confirm(tenantId, userId, body.githubUserId, version),
    disconnect: (tenantId, userId) => deps.githubConnections.disconnect(tenantId, userId)
  });

  app.get("/me/github-connection", handlers.status);
  app.post("/me/github-connection/authorize", handlers.authorize);
  app.post("/me/github-connection/confirm", handlers.confirm);
  app.delete("/me/github-connection", handlers.disconnect);

  // The choices for the allowed-repository list: what GitHub lets the member
  // reach. The model has no tool that calls this.
  app.get("/me/github-connection/repositories", async (request, reply) => {
    const { userId, tenantId } = request.auth;
    await ensureUser(app.db, userId);
    try {
      const listing = await deps.githubConnections.listAccessibleRepositories(tenantId, userId);
      return serialize(GithubRepositoryListResponseSchema, listing);
    } catch (error) {
      return sendGithubRepositoryError(reply, error);
    }
  });

  // Tenant and user come from `request.auth`. The browser sends the list and
  // the GitHub account it chose the list for. The service validates and
  // normalizes the list, and answers 409 `github_account_changed` when another
  // account is connected now.
  app.put("/me/github-connection/repositories", async (request, reply) => {
    const { userId, tenantId } = request.auth;
    await ensureUser(app.db, userId);
    const body = parseRequestInput(reply, GithubAllowedRepositoriesRequestSchema, request.body);
    if (!body.ok) return body.response;
    try {
      const allowedRepositories = await deps.githubConnections.setAllowedRepositories(
        tenantId,
        userId,
        body.value.repositories,
        body.value.githubUserId
      );
      return serialize(GithubAllowedRepositoriesResponseSchema, { allowedRepositories });
    } catch (error) {
      return sendGithubRepositoryError(reply, error);
    }
  });
}
