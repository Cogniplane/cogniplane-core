import type { FastifyInstance } from "fastify";

import {
  NotionConnectionConfirmRequestSchema,
  NotionConnectionStatusSchema,
  NotionUserConnectionSchema
} from "@cogniplane/shared-types";

import type { BuiltinConnectorInput } from "../../connectors/connector-module.js";
import { createUserOAuthConnectionHandlers } from "../integration-oauth-routes.js";
import {
  NotionConnectionNotConfiguredError,
  type NotionConnectionService
} from "./notion-connection-service.js";

export type NotionSettingsRouteDeps = {
  notionConnections: Pick<
    NotionConnectionService,
    "getConnectionStatus" | "getAuthorizationUrl" | "disconnect" | "confirm"
  >;
  loadIntegrationEnablement: BuiltinConnectorInput["loadIntegrationEnablement"];
};

// Member routes. Tenant and user always come from `request.auth`.
export function registerNotionSettingsRoutes(app: FastifyInstance, deps: NotionSettingsRouteDeps): void {
  const handlers = createUserOAuthConnectionHandlers(app, {
    integrationId: "notion",
    errorPrefix: "notion",
    statusSchema: NotionConnectionStatusSchema,
    confirmRequestSchema: NotionConnectionConfirmRequestSchema,
    userConnectionSchema: NotionUserConnectionSchema,
    isNotConfiguredError: (error) => error instanceof NotionConnectionNotConfiguredError,
    loadIntegrationEnablement: deps.loadIntegrationEnablement,
    getConnectionStatus: (tenantId, userId) => deps.notionConnections.getConnectionStatus(tenantId, userId),
    getAuthorizationUrl: (input) => deps.notionConnections.getAuthorizationUrl(input),
    confirm: (tenantId, userId, body, version) =>
      deps.notionConnections.confirm(tenantId, userId, body, version),
    disconnect: (tenantId, userId) => deps.notionConnections.disconnect(tenantId, userId)
  });

  app.get("/me/notion-connection", handlers.status);
  app.post("/me/notion-connection/authorize", handlers.authorize);
  app.post("/me/notion-connection/confirm", handlers.confirm);
  app.delete("/me/notion-connection", handlers.disconnect);
}
