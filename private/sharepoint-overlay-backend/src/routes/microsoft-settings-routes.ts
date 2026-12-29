import type { FastifyInstance } from "fastify";

import {
  MicrosoftConnectionConfirmRequestSchema,
  MicrosoftConnectionStatusSchema,
  MicrosoftUserConnectionSchema
} from "../../../sharepoint-overlay-contracts/src/index.js";

import { createUserOAuthConnectionHandlers } from "../../../../apps/backend/src/overlay-sdk.js";
import type { AttachOverlaysInput } from "../../../../apps/backend/src/overlay-contracts.js";
import {
  MicrosoftConnectionNotConfiguredError,
  type MicrosoftConnectionService
} from "../services/microsoft-connection-service.js";

export type MicrosoftSettingsRoutesDeps = {
  microsoftConnections: MicrosoftConnectionService;
  loadIntegrationEnablement: AttachOverlaysInput["loadIntegrationEnablement"];
};

export function registerMicrosoftSettingsRoutes(
  app: FastifyInstance,
  deps: MicrosoftSettingsRoutesDeps
): void {
  const handlers = createUserOAuthConnectionHandlers(app, {
    integrationId: "microsoft",
    errorPrefix: "microsoft",
    statusSchema: MicrosoftConnectionStatusSchema,
    confirmRequestSchema: MicrosoftConnectionConfirmRequestSchema,
    userConnectionSchema: MicrosoftUserConnectionSchema,
    isNotConfiguredError: (error) => error instanceof MicrosoftConnectionNotConfiguredError,
    loadIntegrationEnablement: deps.loadIntegrationEnablement,
    getConnectionStatus: (tenantId, userId) => deps.microsoftConnections.getConnectionStatus(tenantId, userId),
    getAuthorizationUrl: (input) => deps.microsoftConnections.getAuthorizationUrl(input),
    confirm: (tenantId, userId, body, version) =>
      deps.microsoftConnections.confirm(tenantId, userId, body.microsoftUserId, version),
    disconnect: (tenantId, userId) => deps.microsoftConnections.disconnect(tenantId, userId)
  });

  app.get("/me/microsoft-connection", handlers.status);
  app.post("/me/microsoft-connection/authorize", handlers.authorize);
  app.post("/me/microsoft-connection/confirm", handlers.confirm);
  app.delete("/me/microsoft-connection", handlers.disconnect);
}
