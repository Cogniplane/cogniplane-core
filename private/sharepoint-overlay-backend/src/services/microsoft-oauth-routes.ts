import type { FastifyInstance } from "fastify";

import {
  createIntegrationOAuthCallbackHandler,
  type RequestLimitsInterface
} from "../../../../apps/backend/src/overlay-sdk.js";
import type { MicrosoftConnectionService } from "./microsoft-connection-service.js";

export const MICROSOFT_OAUTH_CALLBACK_PATHS = ["/integrations/microsoft/callback"] as const;

export function registerMicrosoftOAuthRoutes(
  app: FastifyInstance,
  connections: Pick<MicrosoftConnectionService, "completeAuthorization">,
  limits?: Pick<RequestLimitsInterface, "consumeRateLimit">
): void {
  app.get(
    "/integrations/microsoft/callback",
    createIntegrationOAuthCallbackHandler(app, {
      provider: "microsoft",
      settingsPath: "/settings/microsoft",
      authQueryParam: "microsoftAuth",
      completeAuthorization: (input) => connections.completeAuthorization(input),
      limits
    })
  );
}
