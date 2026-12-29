import type { FastifyInstance } from "fastify";

import type { RequestLimitsInterface } from "../../request-limits.js";
import { createIntegrationOAuthCallbackHandler } from "../integration-oauth-routes.js";
import type { GithubConnectionService } from "./github-connection-service.js";

export const GITHUB_OAUTH_CALLBACK_PATHS = ["/auth/github/user/callback"] as const;

export function registerGithubOAuthRoutes(
  app: FastifyInstance,
  connections: Pick<GithubConnectionService, "completeAuthorization">,
  limits?: Pick<RequestLimitsInterface, "consumeRateLimit">
): void {
  app.get(
    "/auth/github/user/callback",
    createIntegrationOAuthCallbackHandler(app, {
      provider: "github",
      settingsPath: "/settings/github",
      authQueryParam: "githubAuth",
      completeAuthorization: (input) => connections.completeAuthorization(input),
      limits
    })
  );
}
