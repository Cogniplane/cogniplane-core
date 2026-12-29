import { IntegrationRegistry } from "../services/integrations/integration-registry.js";
import { test, expect, onTestFinished, vi } from "vitest";

import Fastify from "fastify";

import { registerTenantRoutes } from "./tenant.js";
import { FakePool } from "../test-helpers/fake-pool.js";
import type { TenantOrgSettingsStore } from "../services/tenant-org-settings-store.js";
import type { AuditEventInput } from "../services/audit-event-store.js";
import type { Role } from "../lib/rbac.js";
import { IGNORE_SECURITY_CHANGE } from "../test-helpers/security-change.js";
import { recordSecurityChanges } from "../test-helpers/security-change.js";
import { devDataRoutes } from "../test-helpers/data-routes.js";

// ---------------------------------------------------------------------------
// In-memory TenantOrgSettingsStore for route-level tests. The real store
// encrypts API keys; the fake just stores plaintext "marker" strings — these
// tests only assert on round-trip behavior + the "configured" boolean.
// ---------------------------------------------------------------------------

type FakeOrgSettingsState = {
  openaiApiKey: string | null;
  anthropicApiKey: string | null;
  marketplaceUrl: string | null;
};

function makeFakeOrgSettingsStore(initial: Partial<FakeOrgSettingsState> = {}): {
  store: TenantOrgSettingsStore;
  state: FakeOrgSettingsState & { audits: AuditEventInput[] };
} {
  const state: FakeOrgSettingsState & { audits: AuditEventInput[] } = {
    openaiApiKey: initial.openaiApiKey ?? null,
    anthropicApiKey: initial.anthropicApiKey ?? null,
    marketplaceUrl: initial.marketplaceUrl ?? null,
    audits: []
  };
  const store = {
    async get(_tenantId: string) {
      return {
        tenantId: _tenantId,
        providerKeys: {
          anthropic: Boolean(state.anthropicApiKey),
          openai: Boolean(state.openaiApiKey),
          google: false,
          openrouter: false,
          zai: false
        },
        skillMarketplaceManifestUrl: state.marketplaceUrl,
        updatedAt: new Date().toISOString()
      };
    },
    async getDecryptedApiKey(_tenantId: string, provider: string) {
      if (provider === "openai") return state.openaiApiKey;
      if (provider === "anthropic") return state.anthropicApiKey;
      return null;
    },
    async setApiKey(_tenantId: string, provider: string, apiKey: string | null, audit?: AuditEventInput) {
      if (provider === "openai") state.openaiApiKey = apiKey;
      else if (provider === "anthropic") state.anthropicApiKey = apiKey;
      if (audit) state.audits.push(audit);
    },
    async setMarketplaceUrl(_tenantId: string, url: string | null, audit?: AuditEventInput) {
      state.marketplaceUrl = url;
      if (audit) state.audits.push(audit);
    }
  } as unknown as TenantOrgSettingsStore;
  return { store, state };
}

// ---------------------------------------------------------------------------
// In-memory DB serving GET /tenant's `SELECT tenant_id ... FROM tenants`.
// All settings live in the org-settings store, not in tenants.settings_json.
// ---------------------------------------------------------------------------

function makeTenantsDb() {
  const queryFn = async (text: string) => {
    if (text === "BEGIN" || text === "COMMIT" || text === "ROLLBACK" || text.includes("set_config")) {
      return { rows: [] };
    }
    if (text.includes("SELECT tenant_id")) {
      return {
        rows: [
          {
            tenant_id: "tenant-1",
            tenant_name: "Test Tenant",
            slug: "test",
            plan: "free",
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          }
        ]
      };
    }
    return { rows: [] };
  };
  const client = { query: queryFn, release: () => {} };
  return {
    query: queryFn,
    connect: async () => client
  };
}

function makeOrgSettingsApp(role: Role = "owner") {
  const app = Fastify();
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId: "user-1",
      tenantId: "tenant-1",
      role,
      isAdmin: role === "admin"
    };
  });
  return app;
}

test("tenant member listing runs through the RLS-bound tenant scope", async () => {
  const queries: Array<{ text: string; values?: unknown[] }> = [];
  let released = false;
  const client = {
    async query(text: string, values?: unknown[]) {
      queries.push({ text, values });
      if (text.includes("FROM tenant_memberships tm")) {
        return {
          rows: [
            {
              user_id: "member-user",
              email: "member@example.com",
              display_name: "Member",
              role: "member",
              created_at: "2026-06-10T00:00:00.000Z",
              account_status: "active",
              last_login_at: "2026-06-11T00:00:00.000Z"
            },
            {
              user_id: "new-admin",
              email: null,
              display_name: null,
              role: "admin",
              created_at: "2026-06-12T00:00:00.000Z",
              account_status: "pending_setup",
              last_login_at: null
            }
          ]
        };
      }
      return { rows: [] };
    },
    release() {
      released = true;
    }
  };
  const db = {
    async connect() {
      return client;
    },
    async query() {
      throw new Error("tenant member listing must not use an unscoped pool query");
    }
  };
  const app = makeOrgSettingsApp("admin");
  onTestFinished(async () => {
    await app.close();
  });
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE,
    db: db as never,
    tenantOrgSettings: makeFakeOrgSettingsStore().store
  });

  const response = await app.inject({ method: "GET", url: "/tenant/members" });

  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual([
    {
      userId: "member-user",
      email: "member@example.com",
      displayName: "Member",
      role: "member",
      joinedAt: "2026-06-10T00:00:00.000Z",
      accountStatus: "active",
      lastLoginAt: "2026-06-11T00:00:00.000Z"
    },
    {
      userId: "new-admin",
      email: null,
      displayName: null,
      role: "admin",
      joinedAt: "2026-06-12T00:00:00.000Z",
      accountStatus: "pending_setup",
      lastLoginAt: null
    }
  ]);
  expect(queries.map((query) => query.text)).toEqual([
    "BEGIN",
    "SELECT set_config('app.current_tenant_id', $1, true)",
    expect.stringContaining("FROM tenant_memberships tm"),
    "COMMIT"
  ]);
  expect(queries[1]?.values).toEqual(["tenant-1"]);
  expect(released).toBe(true);
});

// ---------------------------------------------------------------------------
// Member-management routes share this fake DB. It serves the membership
// SELECT (driven by `targetRole`) and records whether the role-UPDATE or the
// member-DELETE was ever issued — those negative "no write happened" flags are
// the load-bearing privilege-escalation assertions. `deleteValues` captures
// the bind values of the DELETE so we can assert membership identity by value
// (tenantId + targetUserId) without depending on positional bind order.
// ---------------------------------------------------------------------------

function makeMembersDb(targetRole: string | null) {
  const tracked = {
    connectCalled: false,
    deleteCalled: false,
    updateCalled: false,
    deleteValues: null as unknown[] | null,
    updateValues: null as unknown[] | null,
    disableJobsCalled: false,
    disableJobsValues: null as unknown[] | null,
    /** Explicit project roles of the target, which removal deletes. */
    projectRoles: 2,
    projectRoleValues: null as unknown[] | null,
    audits: [] as Array<{ type: unknown; payload: unknown }>,
    /** The status of the target's account. */
    accountStatus: "active" as string,
    /** Overrides the caller's committed role, for a demotion mid-request. */
    actorRoles: {} as Record<string, string>,
    // Order matters: the jobs must be disabled in the same transaction as the
    // membership delete, so both statements are recorded in sequence.
    statements: [] as string[]
  };
  const client = {
    async query(text: string, values: unknown[]) {
      if (
        text === "BEGIN" ||
        text === "COMMIT" ||
        text === "ROLLBACK" ||
        text.includes("set_config")
      ) {
        return { rows: [] };
      }
      if (text.includes("pg_advisory_xact_lock")) {
        tracked.statements.push("lock_tenant");
        return { rows: [] };
      }
      if (text.includes("ownership_request_at>")) return { rows: [
        { user_id: "owner-user", role: "owner", ready: true }, { user_id: values[1], role: targetRole, ready: true }
      ] };
      if (text.includes("public.has_platform_assignment")) return { rows: [{ userId: values[1], role: targetRole, platform: false }] };
      if (text.includes("SELECT job_id FROM scheduled_jobs") || text.includes("FROM projects p") || text.includes("FROM datasets d") || text.includes("FROM applications") ||
          text.includes("AS kind,job_id") || text.includes("UPDATE approvals") || text.includes("UPDATE application_releases") ||
          text.includes("WITH withdrawn") || text.includes("WITH github AS") || text.includes("UPDATE tenant_memberships SET ownership_request_by")) return { rows: [] };
      // The caller's role as committed now: the tests name callers by role.
      // The caller's own version, as the session carries it.
      if (text.includes("FOR SHARE") && text.includes("security_version")) return { rows: [{ security_version: 1 }] };
      if (text.includes("AS actor_role")) {
        const actor = String(values[1]);
        const roleOf = tracked.actorRoles[actor] ?? (actor === "owner-user" ? "owner" : actor === "admin-user" ? "admin" : "member");
        return { rows: [{ actor_role: roleOf }] };
      }
      // The member's chats, then their leases and sandboxes (session-execution-store.ts).
      if (text.includes("FROM sessions s") && text.includes("FOR UPDATE OF s")) {
        tracked.statements.push("lock_chats");
        return { rows: [] };
      }
      if (text.includes("UPDATE session_executions")) {
        tracked.statements.push("stop_leases");
        return { rows: [] };
      }
      if (text.includes("UPDATE pi_durable_sessions")) {
        return { rows: [] };
      }
      if (text.includes("UPDATE sessions s SET sandbox_id=NULL")) {
        tracked.statements.push("take_sandboxes");
        return { rows: [] };
      }
      if (text.includes("FROM accounts") && text.includes("FOR UPDATE")) {
        tracked.statements.push("lock_identity");
        return { rows: [{ status: tracked.accountStatus }], rowCount: 1 };
      }
      if (text.includes("SELECT role FROM tenant_memberships")) {
        tracked.statements.push("lock_membership");
        return { rows: targetRole === null ? [] : [{ role: targetRole }] };
      }
      if (text.includes("UPDATE auth_action_tokens")) {
        tracked.statements.push("cancel_links");
        return { rows: [] };
      }
      if (text.includes("UPDATE session_reviews SET state='closed'")) {
        tracked.statements.push("close_reviews");
        return { rows: [] };
      }
      if (text.includes("UPDATE applications SET offered_by=NULL")) {
        tracked.statements.push("cancel_handovers");
        return { rows: [] };
      }
      if (text.includes("AS totp_enabled")) return { rows: [{ totp_enabled: true, passkeys: 0, codes_left: 10 }] };
      if (text.includes("SELECT mfa_policy FROM tenants")) return { rows: [{ mfa_policy: "optional" }] };
      if (text.includes("UPDATE accounts SET email_login_code=false")) {
        tracked.statements.push("disable_email_codes");
        return { rows: [], rowCount: 1 };
      }
      if (text.includes("UPDATE accounts")) {
        tracked.statements.push("end_account");
        return { rows: [], rowCount: 1 };
      }
      if (text.includes("DELETE FROM user_totp_factors") || text.includes("DELETE FROM user_passkeys") || text.includes("DELETE FROM user_recovery_codes")) {
        tracked.statements.push("delete_second_factors");
        return { rows: [] };
      }
      if (text.includes("DELETE FROM local_passwords") || text.includes("DELETE FROM auth_action_tokens")) {
        tracked.statements.push("delete_credentials");
        return { rows: [] };
      }
      if (text.includes("UPDATE tenant_memberships SET role")) {
        tracked.updateCalled = true;
        tracked.updateValues = values;
        return { rows: [{ tenant_id: values[1], user_id: values[2], role: values[0] }] };
      }
      if (text.includes("UPDATE scheduled_jobs")) {
        tracked.disableJobsCalled = true;
        tracked.disableJobsValues = values;
        tracked.statements.push("disable_jobs");
        return { rows: [] };
      }
      if (text.includes("DELETE FROM project_memberships")) {
        tracked.statements.push("delete_project_roles");
        tracked.projectRoleValues = values;
        return { rows: [], rowCount: tracked.projectRoles };
      }
      if (text.includes("DELETE FROM tenant_memberships")) {
        tracked.deleteCalled = true;
        tracked.deleteValues = values;
        tracked.statements.push("delete_membership");
        return { rows: [] };
      }
      if (text.includes("INSERT INTO audit_events")) {
        tracked.audits.push({ type: values[4], payload: JSON.parse(String(values[5])) });
        tracked.statements.push("audit");
        return { rows: [] };
      }
      throw new Error(`Unexpected query: ${text}`);
    },
    release() {}
  };
  const db = {
    async connect() {
      tracked.connectCalled = true;
      return client;
    }
  };
  return { db, tracked };
}

/** The statements that end an account: removed status, password and links, then the second factors. */
const END_ACCOUNT = [
  "end_account", "delete_credentials", "delete_credentials", "delete_second_factors", "delete_second_factors", "delete_second_factors", "disable_email_codes"
];

function stepUpServices(valid: boolean) {
  return {
    stepUp: { consume: vi.fn(async () => (valid ? ["otp"] : null)) },
    refreshTokens: { isActive: vi.fn(async () => true) },
    mfa: { hasSecondFactor: vi.fn(async () => false) }
  } as never;
}

/** The manager's app, with a sign-in session unless `signedIn` is false. */
function makeMembersApp(role: Role, userId: string, { signedIn = true }: { signedIn?: boolean } = {}) {
  const app = Fastify();
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId, tenantId: "tenant-1", role, isAdmin: role !== "member",
      ...(signedIn ? { session: { familyId: "family-1", securityVersion: 1 } } : {})
    };
  });
  return app;
}

test("DELETE member: removing yourself returns 400 cannot_remove_self and never issues a DELETE", async () => {
  const { db, tracked } = makeMembersDb("member");
  const app = makeMembersApp("admin", "admin-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({ method: "DELETE", url: "/tenant/members/admin-user" });

  expect(response.statusCode).toBe(400);
  expect(response.json()).toEqual({ error: "cannot_remove_self" });
  // Self-removal is rejected before opening a tenant-scoped transaction.
  expect(tracked.deleteCalled).toBe(false);
});

test("DELETE member: rejects a malformed userId before opening a transaction", async () => {
  const { db, tracked } = makeMembersDb("member");
  const app = makeMembersApp("admin", "admin-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({ method: "DELETE", url: "/tenant/members/bad!id" });

  expect(response.statusCode).toBe(400);
  expect(response.json()).toMatchObject({ error: "invalid_request" });
  expect(tracked.connectCalled).toBe(false);
});

test("DELETE member: removing an owner returns 403 cannot_remove_owner and never issues a DELETE", async () => {
  const { db, tracked } = makeMembersDb("owner");
  const app = makeMembersApp("owner", "owner-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({ method: "DELETE", url: "/tenant/members/other-owner" });

  expect(response.statusCode).toBe(403);
  expect(response.json()).toEqual({ error: "cannot_remove_owner" });
  expect(tracked.deleteCalled).toBe(false);
});

test("DELETE member: an admin cannot remove another admin, but an owner can", async () => {
  const { db, tracked } = makeMembersDb("admin");
  const app = makeMembersApp("admin", "admin-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({ method: "DELETE", url: "/tenant/members/other-admin" });

  expect(response.statusCode).toBe(403);
  expect(response.json()).toEqual({ error: "only_owner_can_remove_admin" });
  expect(tracked.deleteCalled).toBe(false);
  expect(tracked.disableJobsCalled).toBe(false);
  expect(tracked.audits).toEqual([]);

  const owner = makeMembersDb("admin");
  const ownerApp = makeMembersApp("owner", "owner-user");
  onTestFinished(() => ownerApp.close());
  await registerTenantRoutes(ownerApp, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: owner.db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await ownerApp.ready();

  const ownerResponse = await ownerApp.inject({ method: "DELETE", payload: { emergency: true }, url: "/tenant/members/other-admin" });

  expect(ownerResponse.statusCode).toBe(200);
  expect(owner.tracked.deleteCalled).toBe(true);
});

test("DELETE member: unknown member returns 404 member_not_found and never issues a DELETE", async () => {
  const { db, tracked } = makeMembersDb(null);
  const app = makeMembersApp("admin", "admin-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({ method: "DELETE", url: "/tenant/members/ghost-user" });

  expect(response.statusCode).toBe(404);
  expect(response.json()).toEqual({ error: "member_not_found" });
  expect(tracked.deleteCalled).toBe(false);
});

test("DELETE member: happy path returns 200 and fires DELETE scoped to tenant + target user", async () => {
  const { db, tracked } = makeMembersDb("member");
  const app = makeMembersApp("admin", "admin-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({ method: "DELETE", payload: { emergency: true }, url: "/tenant/members/member-user" });

  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ ok: true });
  expect(tracked.deleteCalled).toBe(true);
  // Assert by value membership so the test does not couple to bind ordering:
  // the DELETE must be scoped to this tenant AND this target user.
  expect(tracked.deleteValues).toContain("tenant-1");
  expect(tracked.deleteValues).toContain("member-user");
  // The audit event is written in the membership transaction, after the delete.
  // The transaction then takes the member's sandboxes.
  expect(tracked.statements.slice(-4)).toEqual(["audit", "lock_chats", "stop_leases", "take_sandboxes"]);
  expect(tracked.audits).toEqual([
    { type: "tenant.member.removed", payload: { targetUserId: "member-user", previousRole: "member", projectRolesRemoved: 2, revision: expect.any(String), platformAssignmentEnded: false, cancelledReviews: 0, handover: { orphanedProjects: [] } } }
  ]);
});

test("DELETE member: deletes the member's project roles between the membership lock and the membership", async () => {
  const { db, tracked } = makeMembersDb("admin");
  const app = makeMembersApp("owner", "owner-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({ method: "DELETE", payload: { emergency: true }, url: "/tenant/members/member-user" });

  expect(response.statusCode).toBe(200);
  expect(tracked.projectRoleValues).toEqual(["tenant-1", "member-user"]);
  const steps = tracked.statements;
  expect(steps.indexOf("lock_membership")).toBeLessThan(steps.indexOf("delete_project_roles"));
  expect(steps.indexOf("delete_project_roles")).toBeLessThan(steps.indexOf("delete_membership"));
  expect(steps.indexOf("delete_membership")).toBeLessThan(steps.indexOf("audit"));
});

test("DELETE member: a refused removal changes nothing", async () => {
  const { db, tracked } = makeMembersDb("admin");
  const app = makeMembersApp("admin", "admin-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({ method: "DELETE", payload: { emergency: true }, url: "/tenant/members/member-user" });

  expect(response.statusCode).toBe(403);
  expect(tracked.statements).toEqual(["lock_tenant", "lock_identity", "lock_chats", "lock_membership"]);
});

// Removal needs the manager's step-up proof, and every change locks the
// identity first, then the membership, then the jobs. Removal ends the account
// in the same transaction: removed status, new security version, no password,
// no links, no second factors.
test("DELETE member: ends the member's account in the removal transaction", async () => {
  const { db, tracked } = makeMembersDb("member");
  const app = makeMembersApp("admin", "admin-user");
  const securityChanges = recordSecurityChanges();
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: securityChanges.after, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({ method: "DELETE", payload: { emergency: true }, url: "/tenant/members/member-user", headers: { "x-step-up": "t".repeat(43) } });

  expect(response.statusCode).toBe(200);
  // Identity, then the member's chats, then membership, then jobs: the order
  // disable uses too, with the chats where turn admission takes them. The
  // jobs are paused before the account ends, so a claim of a due job waits on
  // the job row and then finds the job disabled. The sandbox release at the
  // end locks the chats again (they are already held).
  expect(tracked.statements).toEqual([
    "lock_tenant", "lock_identity", "lock_chats", "lock_membership", "disable_jobs", ...END_ACCOUNT, "delete_project_roles",
    "delete_membership", "audit", "lock_chats", "stop_leases", "take_sandboxes"
  ]);
  // One stop of the member's work, though both the account and the membership end.
  expect(securityChanges.calls).toEqual([{ tenantId: "tenant-1", userIds: ["member-user"], releasedSandboxes: [] }]);
});

// The connections store their credentials outside the membership: the route
// revokes them after the commit, one integration at a time.
test("DELETE member: revokes the member's connections after the removal, and one failure does not stop the others", async () => {
  const { db, tracked } = makeMembersDb("member");
  const revoked: Array<{ integration: string; args: unknown[]; afterRemoval: boolean }> = [];
  const probe = (integration: string, failure?: Error) => ({
    id: integration,
    connectionProbe: {
      deleteConnection: async (...args: unknown[]) => {
        revoked.push({ integration, args, afterRemoval: tracked.deleteCalled });
        if (failure) throw failure;
        return true;
      }
    }
  });
  const integrationDescriptors = {
    list: () => [probe("overlay-one", new Error("provider down")), { id: "no-connection" }, probe("overlay-two")]
  } as never;
  const app = makeMembersApp("admin", "admin-user");
  onTestFinished(() => app.close());
  const stepUp = { valid: false };
  await registerTenantRoutes(app, {
    integrationDescriptors, dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never,
    tenantOrgSettings: makeFakeOrgSettingsStore().store,
    localAuth: {
      ...(stepUpServices(true) as object),
      stepUp: { consume: vi.fn(async () => (stepUp.valid ? ["pwd"] : null)) }
    } as never
  });
  await app.ready();
  const remove = () => app.inject({
    method: "DELETE", payload: { emergency: true }, url: "/tenant/members/member-user", headers: { "x-step-up": "t".repeat(43) }
  });

  // A refused removal keeps the member's connections.
  expect((await remove()).statusCode).toBe(403);
  expect(revoked).toEqual([]);

  stepUp.valid = true;
  const response = await remove();
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ ok: true });
  expect(revoked).toEqual([
    { integration: "overlay-one", args: ["tenant-1", "member-user"], afterRemoval: true },
    { integration: "overlay-two", args: ["tenant-1", "member-user"], afterRemoval: true }
  ]);
});

test.each([
  ["no step-up token", false],
  ["a refused step-up token", true]
])("DELETE member: a member cannot be removed with %s", async (_case, sendHeader) => {
  const { db, tracked } = makeMembersDb("member");
  const app = makeMembersApp("admin", "admin-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(false) });
  await app.ready();

  const response = await app.inject({
    method: "DELETE",
    url: "/tenant/members/member-user",
    ...(sendHeader ? { headers: { "x-step-up": "t".repeat(43) } } : {})
  });

  expect(response.statusCode).toBe(403);
  expect(response.json()).toMatchObject({ error: "step_up_required" });
  expect(tracked.deleteCalled).toBe(false);
});

// The middleware read the caller's role when the request started. A demotion
// that commits before the change must win: the routes read the role again.
test.each([
  ["remove a member", "DELETE", undefined],
  ["change a member's role", "PUT", { role: "member" }]
] as const)("a manager demoted mid-request cannot %s", async (_case, method, payload) => {
  const { db, tracked } = makeMembersDb("member");
  tracked.actorRoles["admin-user"] = "member";
  const app = makeMembersApp("admin", "admin-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({
    method,
    url: method === "PUT" ? "/tenant/members/member-user/role" : "/tenant/members/member-user",
    ...(payload ? { payload } : {})
  });

  expect(response.statusCode).toBe(403);
  expect(tracked.deleteCalled).toBe(false);
  expect(tracked.updateCalled).toBe(false);
});

test.each(["pending_setup", "disabled"])("PUT member role: a member whose account is %s cannot become an owner", async (status) => {
  const { db, tracked } = makeMembersDb("member");
  tracked.accountStatus = status;
  const app = makeMembersApp("owner", "owner-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({
    method: "PUT", url: "/tenant/members/member-user/role", payload: { role: "owner" }, headers: { "x-step-up": "t".repeat(43) }
  });

  // Nobody could reset or enable that owner afterwards.
  expect(response.statusCode).toBe(409);
  expect(response.json()).toEqual({ error: "account_not_active" });
  expect(tracked.updateCalled).toBe(false);
});

test("ownership changes refuse password-only proof even if the manager has no enrolled factor", async () => {
  const { db, tracked } = makeMembersDb("member");
  const app = makeMembersApp("owner", "owner-user");
  onTestFinished(() => app.close());
  const localAuth = stepUpServices(true) as { stepUp: { consume: ReturnType<typeof vi.fn> } };
  localAuth.stepUp.consume.mockResolvedValue(["pwd"]);
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(),
    afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store,
    localAuth: localAuth as never });
  const response = await app.inject({ method: "PUT", url: "/tenant/members/member-user/role", payload: { role: "owner" } });
  expect(response.statusCode).toBe(403);
  expect(response.json()).toEqual({ error: "ownership_mfa_required" });
  expect(tracked.updateCalled).toBe(false);
});

test("PUT member role: promoting a member locks the identity first and cancels open links", async () => {
  const { db, tracked } = makeMembersDb("member");
  const app = makeMembersApp("owner", "owner-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({
    method: "PUT", url: "/tenant/members/member-user/role", payload: { role: "owner" }, headers: { "x-step-up": "t".repeat(43) }
  });

  expect(response.statusCode).toBe(200);
  // A reset link an admin got for this member must not survive the promotion.
  expect(tracked.statements).toContain("cancel_handovers");
  expect(tracked.statements.filter((step) => ["lock_tenant", "lock_identity", "lock_chats", "lock_membership", "cancel_links"].includes(step)))
    .toEqual(["lock_tenant", "lock_identity", "lock_chats", "lock_membership", "cancel_links"]);
});

// A role decides what an account can do. With a stolen owner token, an
// attacker could otherwise make an account they control an owner.
test("PUT member role: a member's role changes only with the manager's step-up for member.role_change", async () => {
  const { db, tracked } = makeMembersDb("member");
  const localAuth = stepUpServices(true) as unknown as { stepUp: { consume: ReturnType<typeof vi.fn> } };
  const app = makeMembersApp("owner", "owner-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: localAuth as never });
  await app.ready();

  const response = await app.inject({
    method: "PUT", url: "/tenant/members/member-user/role", payload: { role: "admin" }, headers: { "x-step-up": "t".repeat(43) }
  });

  expect(response.statusCode).toBe(200);
  expect(tracked.updateCalled).toBe(true);
  expect(localAuth.stepUp.consume).toHaveBeenCalledTimes(1);
  expect(localAuth.stepUp.consume).toHaveBeenCalledWith("t".repeat(43), {
    userId: "owner-user", tenantId: "tenant-1", familyId: "family-1", securityVersion: 1, action: "member.role_change"
  });
});

test.each([
  ["a session without a step-up token", true, false],
  ["a session with a refused step-up token", true, true],
  // Without a sign-in session, no step-up token can match.
  ["a caller without a session", false, true]
] as const)("PUT member role: a member's role does not change from %s", async (_case, signedIn, sendHeader) => {
  const { db, tracked } = makeMembersDb("member");
  const app = makeMembersApp("owner", "owner-user", { signedIn });
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(false) });
  await app.ready();

  const response = await app.inject({
    method: "PUT",
    url: "/tenant/members/member-user/role",
    payload: { role: "owner" },
    ...(sendHeader ? { headers: { "x-step-up": "t".repeat(43) } } : {})
  });

  expect(response.statusCode).toBe(403);
  expect(response.json()).toMatchObject({ error: "step_up_required" });
  expect(tracked.updateCalled).toBe(false);
  // Refused before the membership transaction: no lock, no audit.
  expect(tracked.statements).toEqual([]);
});

test("DELETE member: a refused removal stops nothing", async () => {
  const { db } = makeMembersDb("owner");
  const app = makeMembersApp("admin", "admin-user");
  const securityChanges = recordSecurityChanges();
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, {
    integrationDescriptors: new IntegrationRegistry(),
    dataRoutes: devDataRoutes(),
    afterSecurityChange: securityChanges.after,
    db: db as never,
    tenantOrgSettings: makeFakeOrgSettingsStore().store,
    localAuth: stepUpServices(true)
  });
  await app.ready();

  const response = await app.inject({ method: "DELETE", payload: { emergency: true }, url: "/tenant/members/member-user" });

  expect(response.statusCode).toBe(403);
  expect(securityChanges.calls).toEqual([]);
});

test("DELETE member: disables the removed member's scheduled jobs in the same transaction", async () => {
  const { db, tracked } = makeMembersDb("member");
  const app = makeMembersApp("admin", "admin-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({ method: "DELETE", payload: { emergency: true }, url: "/tenant/members/member-user" });

  expect(response.statusCode).toBe(200);
  // Left enabled, these keep running as synthetic turns under the removed
  // user's identity and stored OAuth tokens.
  expect(tracked.disableJobsCalled).toBe(true);
  expect(tracked.disableJobsValues).toContain("tenant-1");
  expect(tracked.disableJobsValues).toContain("member-user");
  // Both statements ran on the same client, before the commit — the disable is
  // not a best-effort follow-up that a crash could skip.
  // The member's sandboxes are taken last, in the same transaction.
  expect(tracked.statements).toEqual([
    "lock_tenant", "lock_identity", "lock_chats", "lock_membership", "disable_jobs", ...END_ACCOUNT, "delete_project_roles",
    "delete_membership", "audit",
    "lock_chats", "stop_leases", "take_sandboxes"
  ]);
});

test("DELETE member: an owner rejection disables no jobs", async () => {
  const { db, tracked } = makeMembersDb("owner");
  const app = makeMembersApp("owner", "owner-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({ method: "DELETE", url: "/tenant/members/other-owner" });

  expect(response.statusCode).toBe(403);
  expect(tracked.disableJobsCalled).toBe(false);
});

// ---------------------------------------------------------------------------
// PUT /tenant/members/:userId/role  (privilege guards)
// ---------------------------------------------------------------------------

test("PUT member role: invalid role value returns 400 invalid_role and never issues an UPDATE", async () => {
  const { db, tracked } = makeMembersDb("member");
  const app = makeMembersApp("owner", "owner-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({
    method: "PUT",
    url: "/tenant/members/member-user/role",
    payload: { role: "superuser" }
  });

  expect(response.statusCode).toBe(400);
  expect(response.json()).toEqual({ error: "invalid_role" });
  expect(tracked.updateCalled).toBe(false);
});

test("PUT member role: rejects an oversized userId before opening a transaction", async () => {
  const { db, tracked } = makeMembersDb("member");
  const app = makeMembersApp("owner", "owner-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({
    method: "PUT",
    url: `/tenant/members/${"u".repeat(81)}/role`,
    payload: { role: "member" }
  });

  expect(response.statusCode).toBe(400);
  expect(response.json()).toMatchObject({ error: "invalid_request" });
  expect(tracked.connectCalled).toBe(false);
});

test("SECURITY REGRESSION: PUT member role — a non-owner admin cannot assign owner; rejected 403 before any DB write", async () => {
  const { db, tracked } = makeMembersDb("member");
  // Actor is an admin, NOT an owner — escalating a member to owner is forbidden.
  const app = makeMembersApp("admin", "admin-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({
    method: "PUT",
    url: "/tenant/members/member-user/role",
    payload: { role: "owner" }
  });

  expect(response.statusCode).toBe(403);
  expect(response.json()).toEqual({ error: "only_owner_can_assign_owner" });
  // The guard must short-circuit before the membership lookup OR the UPDATE.
  expect(tracked.updateCalled).toBe(false);
});

test("SECURITY REGRESSION: PUT member role — a non-owner admin cannot demote another admin to member", async () => {
  const { db, tracked } = makeMembersDb("admin");
  const app = makeMembersApp("admin", "admin-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({
    method: "PUT",
    url: "/tenant/members/other-admin/role",
    payload: { role: "member" }
  });

  expect(response.statusCode).toBe(403);
  expect(response.json()).toEqual({ error: "only_owner_can_change_admin_role" });
  expect(tracked.updateCalled).toBe(false);
});

test("PUT member role: an owner can demote an admin to member", async () => {
  const { db, tracked } = makeMembersDb("admin");
  const app = makeMembersApp("owner", "owner-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({
    method: "PUT",
    url: "/tenant/members/other-admin/role",
    payload: { role: "member" }
  });

  expect(response.statusCode).toBe(200);
  expect(tracked.updateCalled).toBe(true);
  expect(tracked.statements).toContain("close_reviews");
  expect(tracked.audits).toEqual([{
    type: "tenant.member.role_changed",
    payload: { targetUserId: "other-admin", previousRole: "admin", role: "member" }
  }]);
});

test("PUT member role: an owner cannot be demoted", async () => {
  const { db, tracked } = makeMembersDb("owner");
  const app = makeMembersApp("admin", "admin-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({ method: "PUT", url: "/tenant/members/other-owner/role", payload: { role: "member" } });

  expect(response.statusCode).toBe(403);
  expect(response.json()).toEqual({ error: "cannot_demote_owner" });
  expect(tracked.updateCalled).toBe(false);
});

// AUTH_MODE=dev-headers has no sign-in, so no proof is possible: refused, not skipped.
test.each([
  ["role change", "PUT", "/tenant/members/member-user/role", { role: "admin" }],
  ["removal", "DELETE", "/tenant/members/member-user", undefined]
] as const)("without sign-in services, a member's %s is refused before the transaction", async (_case, method, url, payload) => {
  const { db, tracked } = makeMembersDb("member");
  const app = makeMembersApp("owner", "owner-user", { signedIn: false });
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store });
  await app.ready();

  const response = await app.inject({ method, url, ...(payload ? { payload } : {}) });

  expect(response.statusCode).toBe(403);
  expect(response.json()).toMatchObject({ error: "step_up_required" });
  expect(tracked.connectCalled).toBe(false);
});

test("PUT member role: changing your own role returns 400 cannot_change_own_role and never issues an UPDATE", async () => {
  const { db, tracked } = makeMembersDb("owner");
  const app = makeMembersApp("owner", "owner-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({
    method: "PUT",
    url: "/tenant/members/owner-user/role",
    payload: { role: "admin" }
  });

  expect(response.statusCode).toBe(400);
  expect(response.json()).toEqual({ error: "cannot_change_own_role" });
  expect(tracked.updateCalled).toBe(false);
});

test("PUT member role: unknown member returns 404 member_not_found and never issues an UPDATE", async () => {
  const { db, tracked } = makeMembersDb(null);
  const app = makeMembersApp("owner", "owner-user");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: makeFakeOrgSettingsStore().store, localAuth: stepUpServices(true) });
  await app.ready();

  const response = await app.inject({
    method: "PUT",
    url: "/tenant/members/ghost-user/role",
    payload: { role: "admin" }
  });

  expect(response.statusCode).toBe(404);
  expect(response.json()).toEqual({ error: "member_not_found" });
  expect(tracked.updateCalled).toBe(false);
});

// ---------------------------------------------------------------------------
// PUT /tenant/settings (provider key set/clear)
// ---------------------------------------------------------------------------

test("provider key: a non-empty apiKey is stored for the selected provider", async () => {
  const { store, state } = makeFakeOrgSettingsStore();
  const db = makeTenantsDb();
  const app = makeOrgSettingsApp();
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: store });
  await app.ready();

  const response = await app.inject({
    method: "PUT",
    url: "/tenant/settings",
    payload: { provider: "openai", apiKey: "sk-openai-new" }
  });

  expect(response.statusCode).toBe(200);
  expect(response.json().ok).toBe(true);
  expect(state.openaiApiKey).toBe("sk-openai-new");
  // The audit records that a key changed, never the key.
  expect(state.audits).toEqual([expect.objectContaining({
    tenantId: "tenant-1",
    userId: "user-1",
    type: "tenant.provider_key.updated",
    payload: { provider: "openai", keySet: true }
  })]);
});

test("provider key: an empty apiKey CLEARS the selected provider's key (R11)", async () => {
  const { store, state } = makeFakeOrgSettingsStore({ anthropicApiKey: "sk-ant-existing" });
  const db = makeTenantsDb();
  const app = makeOrgSettingsApp();
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: store });
  await app.ready();

  const response = await app.inject({
    method: "PUT",
    url: "/tenant/settings",
    payload: { provider: "anthropic", apiKey: "" }
  });

  expect(response.statusCode).toBe(200);
  expect(response.json().ok).toBe(true);
  // The stored key is revoked, not left in place.
  expect(state.anthropicApiKey).toBe(null);
  expect(response.json().providerKeys.anthropic).toBe(false);
});

test.each([
  {},
  { anthropicApiKey: "sk-ant-legacy" },
  { provider: "anthropic" },
  { apiKey: "sk-ant-new" },
  { provider: "anthropic", apiKey: "", anthropicApiKey: "sk-ant-legacy" },
  { provider: "invalid", apiKey: "" },
  { provider: "anthropic", apiKey: null },
  { provider: "anthropic", apiKey: "x".repeat(513) }
])("provider key: rejects invalid or obsolete payload %j without changing keys", async (payload) => {
  const { store, state } = makeFakeOrgSettingsStore({
    anthropicApiKey: "sk-ant-existing",
    openaiApiKey: "sk-openai-existing"
  });
  const before = { ...state };
  const app = makeOrgSettingsApp();
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: makeTenantsDb() as never, tenantOrgSettings: store });

  const response = await app.inject({ method: "PUT", url: "/tenant/settings", payload });

  expect(response.statusCode).toBe(400);
  expect(response.json().error).toBe("invalid_request");
  expect(state).toEqual(before);
});

test("tenant responses expose provider presence without compatibility aliases", async () => {
  const { store } = makeFakeOrgSettingsStore({ anthropicApiKey: "sk-ant-existing" });
  const app = makeOrgSettingsApp();
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: makeTenantsDb() as never, tenantOrgSettings: store });

  const details = await app.inject({ method: "GET", url: "/tenant" });
  expect(details.statusCode).toBe(200);
  expect(details.json().settings.providerKeys.anthropic).toBe(true);
  expect(details.json().settings).not.toHaveProperty("anthropicApiKeyConfigured");
  // The settings name no overlay integration. Overlays report status from their own routes.
  expect(Object.keys(details.json().settings).sort()).toEqual(
    ["github", "providerKeys", "skillMarketplaceManifestUrl"]
  );

  const update = await app.inject({
    method: "PUT", url: "/tenant/settings",
    payload: { provider: "openai", apiKey: "  sk-openai-new  " }
  });
  expect(update.statusCode).toBe(200);
  expect(update.json()).toEqual({
    ok: true,
    providerKeys: { anthropic: true, openai: true, google: false, openrouter: false, zai: false }
  });
});

test("marketplace: valid URL is stored and returned", async () => {
  const { store, state } = makeFakeOrgSettingsStore();
  const db = makeTenantsDb();
  const app = makeOrgSettingsApp();
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: store });
  await app.ready();

  const response = await app.inject({
    method: "PUT",
    url: "/tenant/settings/marketplace",
    payload: { skillMarketplaceManifestUrl: "https://example.com/manifest.json" }
  });

  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({
        ok: true,
        skillMarketplaceManifestUrl: "https://example.com/manifest.json"
      });
  expect(state.marketplaceUrl).toBe("https://example.com/manifest.json");
});

test("marketplace: empty string is stored as null", async () => {
  const { store, state } = makeFakeOrgSettingsStore({ marketplaceUrl: "https://prev.example.com" });
  const db = makeTenantsDb();
  const app = makeOrgSettingsApp();
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: store });
  await app.ready();

  const response = await app.inject({
    method: "PUT",
    url: "/tenant/settings/marketplace",
    payload: { skillMarketplaceManifestUrl: "" }
  });

  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ ok: true, skillMarketplaceManifestUrl: null });
  expect(state.marketplaceUrl).toBe(null);
});

test("marketplace: null is stored as null", async () => {
  const { store, state } = makeFakeOrgSettingsStore({ marketplaceUrl: "https://prev.example.com" });
  const db = makeTenantsDb();
  const app = makeOrgSettingsApp();
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: store });
  await app.ready();

  const response = await app.inject({
    method: "PUT",
    url: "/tenant/settings/marketplace",
    payload: { skillMarketplaceManifestUrl: null }
  });

  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ ok: true, skillMarketplaceManifestUrl: null });
  expect(state.marketplaceUrl).toBe(null);
});

test("marketplace: whitespace-only string is stored as null, not a 400", async () => {
  const { store, state } = makeFakeOrgSettingsStore({ marketplaceUrl: "https://prev.example.com" });
  const db = makeTenantsDb();
  const app = makeOrgSettingsApp();
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: store });
  await app.ready();

  const response = await app.inject({
    method: "PUT",
    url: "/tenant/settings/marketplace",
    payload: { skillMarketplaceManifestUrl: "   " }
  });

  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ ok: true, skillMarketplaceManifestUrl: null });
  expect(state.marketplaceUrl).toBe(null);
});

test("marketplace: invalid URL returns 400 invalid_url", async () => {
  const { store } = makeFakeOrgSettingsStore();
  const db = makeTenantsDb();
  const app = makeOrgSettingsApp();
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: store });
  await app.ready();

  const response = await app.inject({
    method: "PUT",
    url: "/tenant/settings/marketplace",
    payload: { skillMarketplaceManifestUrl: "not-a-url" }
  });

  expect(response.statusCode).toBe(400);
  expect(response.json()).toEqual({ error: "invalid_url" });
});

test("marketplace: http:// URL returns 400 invalid_url (SSRF protection)", async () => {
  const { store } = makeFakeOrgSettingsStore();
  const db = makeTenantsDb();
  const app = makeOrgSettingsApp();
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: store });
  await app.ready();

  for (const badUrl of ["http://example.com/manifest.json", "file:///etc/passwd", "ftp://example.com/x"]) {
    const response = await app.inject({
      method: "PUT",
      url: "/tenant/settings/marketplace",
      payload: { skillMarketplaceManifestUrl: badUrl }
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "invalid_url" });
  }
});

test("marketplace: private/reserved IP URLs are rejected (SSRF protection)", async () => {
  const { store, state } = makeFakeOrgSettingsStore();
  const db = makeTenantsDb();
  const app = makeOrgSettingsApp();
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: store });
  await app.ready();

  const ssrfUrls = [
    // AWS IMDS — the canonical SSRF target on EC2/ECS hosts.
    "https://169.254.169.254/latest/meta-data/iam/security-credentials/",
    // Loopback / localhost.
    "https://127.0.0.1/manifest.json",
    "https://127.0.0.1:8080/manifest.json",
    // RFC1918 private ranges.
    "https://10.0.0.1/manifest.json",
    "https://192.168.1.1/manifest.json",
    "https://172.16.0.1/manifest.json",
    // IPv6 loopback.
    "https://[::1]/manifest.json",
    // Numeric-shaped formats the OS resolver may still treat as IPs.
    "https://2130706433/manifest.json", // 32-bit form of 127.0.0.1
    "https://0177.0.0.1/manifest.json"  // octal-shaped 127.0.0.1
  ];

  for (const ssrfUrl of ssrfUrls) {
    const response = await app.inject({
      method: "PUT",
      url: "/tenant/settings/marketplace",
      payload: { skillMarketplaceManifestUrl: ssrfUrl }
    });
    expect(response.statusCode, `expected 400 for ${ssrfUrl}`).toBe(400);
    expect(response.json()).toEqual({ error: "invalid_url" });
  }

  // Critical: the store must NOT have been touched by any of the rejected URLs.
  expect(state.marketplaceUrl).toBe(null);
});

test("marketplace: URL longer than 2048 chars returns 400 url_too_long", async () => {
  const { store } = makeFakeOrgSettingsStore();
  const db = makeTenantsDb();
  const app = makeOrgSettingsApp();
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: store });
  await app.ready();

  const longUrl = "https://example.com/" + "a".repeat(2048);
  const response = await app.inject({
    method: "PUT",
    url: "/tenant/settings/marketplace",
    payload: { skillMarketplaceManifestUrl: longUrl }
  });

  expect(response.statusCode).toBe(400);
  expect(response.json()).toEqual({ error: "url_too_long" });
});

test("marketplace: member role returns 403", async () => {
  const { store } = makeFakeOrgSettingsStore();
  const db = makeTenantsDb();
  const app = makeOrgSettingsApp("member");
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: store });
  await app.ready();

  const response = await app.inject({
    method: "PUT",
    url: "/tenant/settings/marketplace",
    payload: { skillMarketplaceManifestUrl: "https://example.com/manifest.json" }
  });

  expect(response.statusCode).toBe(403);
});

test("GET /tenant response includes skillMarketplaceManifestUrl", async () => {
  const { store } = makeFakeOrgSettingsStore({
    marketplaceUrl: "https://example.com/manifest.json"
  });
  const db = makeTenantsDb();
  const app = makeOrgSettingsApp();
  onTestFinished(() => app.close());
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: db as never, tenantOrgSettings: store });
  await app.ready();

  const response = await app.inject({ method: "GET", url: "/tenant" });

  expect(response.statusCode).toBe(200);
  const body = response.json();
  expect(body.settings.skillMarketplaceManifestUrl).toBe("https://example.com/manifest.json");
});

// ---------------------------------------------------------------------------
// PUT /tenant (owner only)
// ---------------------------------------------------------------------------

async function renameTenant(role: Role, payload: Record<string, unknown>, previousName = "Old Name") {
  const pool = new FakePool()
    .onQuery(/SELECT tenant_name FROM tenants/, () => ({ rows: [{ tenant_name: previousName }], rowCount: 1 }))
    .onQuery(/UPDATE tenants SET/, (_text, values) => ({
      rows: [{ tenant_id: values.at(-1), tenant_name: values[0], slug: "test", plan: "free", updated_at: "2026-10-03T00:00:00.000Z" }],
      rowCount: 1
    }))
    .onQuery(/INSERT INTO audit_events/, () => ({ rows: [], rowCount: 1 }));
  // Records each owner notice and the statements that ran before it, so a
  // test can check that the notice is in the rename's transaction.
  const notices: Array<{ change: unknown; statementsBefore: string[] }> = [];
  const dataRoutes = {
    requireStepUp: async () => true,
    ownerNotice: (_request: unknown, change: unknown) => async () => {
      notices.push({ change, statementsBefore: pool.queries.map((query) => query.text.trim().split(/\s+/).slice(0, 3).join(" ")) });
    }
  };
  const app = makeOrgSettingsApp(role);
  onTestFinished(async () => {
    await app.close();
  });
  await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes, afterSecurityChange: IGNORE_SECURITY_CHANGE, db: pool.asPool(), tenantOrgSettings: makeFakeOrgSettingsStore().store });
  const response = await app.inject({ method: "PUT", url: "/tenant", payload });
  const updates = pool.queries.filter((query) => query.text.includes("UPDATE tenants"));
  const audits = pool.queries.filter((query) => query.text.includes("INSERT INTO audit_events"));
  return { response, updates, audits, notices, statements: pool.queries.map((query) => query.text.trim()) };
}

test("PUT /tenant: an owner renames their own tenant, whatever tenant the body names", async () => {
  const { response, updates } = await renameTenant("owner", { tenantName: "  Acme Inc.  ", tenantId: "tenant-2" });

  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({ tenant_id: "tenant-1", tenant_name: "Acme Inc." });
  expect(updates).toHaveLength(1);
  expect(updates[0]!.values).toEqual(["Acme Inc.", "tenant-1"]);
});

test.each(["admin", "member"] as const)("PUT /tenant: refuses a tenant %s before any write", async (role) => {
  const { response, updates } = await renameTenant(role, { tenantName: "Acme Inc." });

  expect(response.statusCode).toBe(403);
  expect(response.json()).toEqual({ error: "forbidden", message: "Insufficient permissions" });
  expect(updates).toEqual([]);
});

test("PUT /tenant: answers no_updates when the body changes nothing", async () => {
  const { response, updates } = await renameTenant("owner", {});

  expect(response.statusCode).toBe(400);
  expect(response.json()).toEqual({ error: "no_updates" });
  expect(updates).toEqual([]);
});

// The name appears in every owner notice. A rename is a change that owners
// must see, and a name must not pass for a link or an address.
test("PUT /tenant: a rename writes an audit event and the owner notice in its transaction", async () => {
  const { response, audits, notices, statements } = await renameTenant("owner", { tenantName: "Acme Inc." });

  expect(response.statusCode).toBe(200);
  expect(audits).toHaveLength(1);
  expect(audits[0]!.values).toEqual(expect.arrayContaining(["tenant.renamed", JSON.stringify({ previousName: "Old Name", tenantName: "Acme Inc." })]));
  expect(notices).toEqual([{ change: { setting: "organization_name", previousName: "Old Name" }, statementsBefore: expect.any(Array) }]);
  // BEGIN, the lock, the rename, the audit event, then the notice; COMMIT after it.
  expect(notices[0]!.statementsBefore.at(-1)).toBe("INSERT INTO audit_events");
  expect(statements.indexOf("COMMIT")).toBeGreaterThan(statements.findIndex((text) => text.startsWith("INSERT INTO audit_events")));
});

test("PUT /tenant: the same name again writes no event and sends no notice", async () => {
  const { response, audits, notices } = await renameTenant("owner", { tenantName: "Acme Inc." }, "Acme Inc.");

  expect(response.statusCode).toBe(200);
  expect(audits).toEqual([]);
  expect(notices).toEqual([]);
});

test.each([
  ["a link", "Acme https://evil.example"],
  ["a link without a scheme", "Acme www.evil.example"],
  ["an email address", "support@evil.example"],
  ["upper case", "Acme WWW.EVIL.EXAMPLE"]
])("PUT /tenant: refuses a name with %s before any write", async (_case, tenantName) => {
  const { response, updates, notices } = await renameTenant("owner", { tenantName });

  expect(response.statusCode).toBe(400);
  expect(response.json()).toMatchObject({ error: "invalid_tenant_name", message: expect.stringContaining("plain organization name") });
  expect(updates).toEqual([]);
  expect(notices).toEqual([]);
});

test.each([
  ["a blank name", { tenantName: "   " }],
  ["a name over 200 characters", { tenantName: "x".repeat(201) }]
])("PUT /tenant: rejects %s before any write", async (_case, payload) => {
  const { response, updates } = await renameTenant("owner", payload);

  expect(response.statusCode).toBe(400);
  expect(response.json().error).not.toBe("no_updates");
  expect(updates).toEqual([]);
});
