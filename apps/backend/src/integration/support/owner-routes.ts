import Fastify from "fastify";
import { onTestFinished } from "vitest";
import { appPool, superuserPool } from "./database.js";
import { IGNORE_SECURITY_CHANGE } from "../../test-helpers/security-change.js";
import { IntegrationRegistry } from "../../services/integrations/integration-registry.js";
import { registerTenantRoutes } from "../../routes/tenant.js";
import type { LocalAuth } from "../../services/auth/local-auth.js";
import { TenantOrgSettingsStore } from "../../services/tenant-org-settings-store.js";
import { devDataRoutes } from "../../test-helpers/data-routes.js";

/** The tenant routes in the owner's session, with a step-up that passes. */
export async function ownerRoutes(tenant: { tenantId: string; ownerId: string }) {
  const app = Fastify();
  const session = {
    familyId: "owner-family",
    securityVersion: (
      await superuserPool().query("SELECT security_version FROM accounts WHERE tenant_id=$1 AND user_id=$2", [
        tenant.tenantId,
        tenant.ownerId
      ])
    ).rows[0].security_version
  };
  app.addHook("preHandler", async (request) => {
    request.auth = { userId: tenant.ownerId, tenantId: tenant.tenantId, role: "owner", isAdmin: true, session };
  });
  await registerTenantRoutes(app, {
    integrationDescriptors: new IntegrationRegistry(),
    dataRoutes: devDataRoutes(),
    afterSecurityChange: IGNORE_SECURITY_CHANGE,
    db: appPool(),
    tenantOrgSettings: new TenantOrgSettingsStore(appPool(), "member-removal-integration-secret-32-chars"),
    localAuth: {
      stepUp: { consume: async () => ["pwd", "otp"] },
      refreshTokens: { isActive: async () => true },
      mfa: { hasSecondFactor: async () => false }
    } as unknown as LocalAuth
  });
  await app.ready();
  onTestFinished(() => app.close());
  return {
    archives: (search: string, offset = 0) =>
      app.inject({ method: "GET", url: "/tenant/archives", query: { search, offset: String(offset) } }),
    preview: (userId: string) => app.inject({ method: "GET", url: `/tenant/members/${userId}/departure` }),
    archive: (userId: string, payload: object) =>
      app.inject({ method: "DELETE", url: `/tenant/members/${userId}`, payload }),
    remove: (userId: string) =>
      app.inject({ method: "DELETE", url: `/tenant/members/${userId}`, payload: { emergency: true } }),
    setRole: (userId: string, role: string) =>
      app.inject({ method: "PUT", url: `/tenant/members/${userId}/role`, payload: { role } })
  };
}
