import type { FastifyInstance } from "fastify";

import { type AppConfig, arePasskeysEnabled, isMailEnabled } from "../config.js";
import type { Pool } from "../lib/db.js";
import type { AuditEventStore } from "../services/audit-event-store.js";
import type { LocalAuth } from "../services/auth/local-auth.js";
import type { IntegrationRegistry } from "../services/integrations/integration-registry.js";
import type { RequestLimitsInterface } from "../services/request-limits.js";
import type { PrivilegedAuthStateLookup } from "../services/tenant-member-store.js";
import { installationOpen } from "../services/auth/installation-setup.js";
import { type LocalAuthRoutes, registerLocalAuthRoutes } from "./auth-local.js";
import { createRefreshTokenRotationService, registerSessionRoutes } from "./auth-session.js";

type AuthRouteDeps = {
  /** Privileged pool in jwt mode: session routes run before tenant context. */
  db: Pool;
  /** app_user pool, for the tenant-scoped work of accounts. */
  appDb?: Pool;
  /** Required in jwt mode. */
  localAuth?: LocalAuth;
  authStates: Pick<PrivilegedAuthStateLookup, "getAuthState">;
  config: AppConfig;
  auditEvents: AuditEventStore;
  limits?: RequestLimitsInterface;
  integrationDescriptors: IntegrationRegistry;
};

/** Work of the auth routes for the app lifecycle; see LocalAuthRoutes. */
export type AuthRoutes = LocalAuthRoutes;

export async function registerAuthRoutes(app: FastifyInstance, deps: AuthRouteDeps): Promise<AuthRoutes> {
  const { config, integrationDescriptors } = deps;

  // Register callbacks from this app's integration services.
  for (const descriptor of integrationDescriptors.list()) {
    if (descriptor.oauthRoutes) {
      await descriptor.oauthRoutes.register(app);
    }
  }

  // Public in every mode: the login page reads it before anyone signs in.
  app.get("/auth/config", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    const setupAvailable = config.AUTH_MODE === "jwt" && deps.appDb && await installationOpen(deps.appDb);
    return {
      mode: config.AUTH_MODE,
      passwordRecovery: isMailEnabled(config),
      passkeys: arePasskeysEnabled(config),
      ...(setupAvailable ? { setupAvailable: true } : {})
    };
  });

  switch (config.AUTH_MODE) {
    case "dev-headers":
      // Identity comes from request headers; there is no session to manage.
      return { passwordResets: null };
    case "jwt": {
      if (!deps.localAuth || !deps.appDb) throw new Error("AUTH_MODE=jwt needs the local account services.");
      const refreshTokens = createRefreshTokenRotationService(app);
      await registerSessionRoutes(app, { ...deps, refreshTokens });
      return registerLocalAuthRoutes(app, {
        db: deps.appDb,
        config,
        auditEvents: deps.auditEvents,
        limits: deps.limits,
        localAuth: deps.localAuth
      });
    }
    default: {
      const unknownMode: never = config.AUTH_MODE;
      throw new Error(`Unknown AUTH_MODE: ${String(unknownMode)}`);
    }
  }
}
