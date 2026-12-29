import type { FastifyInstance } from "fastify";

import type { RequestLimitsInterface } from "../../request-limits.js";
import { createIntegrationOAuthCallbackHandler } from "../integration-oauth-routes.js";
import type { NotionConnectionService } from "./notion-connection-service.js";

export const NOTION_OAUTH_CALLBACK_PATHS = ["/integrations/notion/callback"] as const;

export function registerNotionOAuthRoutes(
  app: FastifyInstance,
  connections: Pick<NotionConnectionService, "completeAuthorization">,
  limits?: Pick<RequestLimitsInterface, "consumeRateLimit">
): void {
  app.get(
    "/integrations/notion/callback",
    createIntegrationOAuthCallbackHandler(app, {
      provider: "notion",
      settingsPath: "/settings/notion",
      authQueryParam: "notionAuth",
      completeAuthorization: (input) => connections.completeAuthorization(input),
      limits
    })
  );
}
