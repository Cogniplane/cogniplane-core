import { IntegrationRegistry } from "../services/integrations/integration-registry.js";
// A member removal lasts (services/tenant-member-removal.ts). Real Postgres,
// the production tenant routes, the account service, the refresh route on the
// maintenance pool, and ToolExecutionContextStore on the application pool.
//
// - The removal ends the account, disables the member's scheduled jobs, and
//   deletes the member's project roles. No sign-in, link or manager action
//   brings the account back.
// - Each refresh family of the member is refused, also when a membership row
//   exists again.
// - Every tool context of the member stops in the commit of the removal.
//   Contexts of other members, and of the same person in another tenant, go on.
// - A role change, a turn or a job claim that overlaps the removal does not
//   outlive it.

import { randomUUID } from "node:crypto";
import cookie from "@fastify/cookie";
import Fastify from "fastify";
import type { PoolClient } from "pg";
import { describe, expect, onTestFinished, test, vi } from "vitest";

import { PasswordHasher } from "../lib/password-hash.js";
import { prepareSession, registerSessionRoutes } from "../routes/auth-session.js";
import { registerTenantRoutes } from "../routes/tenant.js";
import { bootstrapLocalTenant } from "../scripts/local-auth-commands-lib.js";
import { LocalAccountError, LocalAccountService, type RequestMeta } from "../services/auth/local-account-service.js";
import type { LocalAuth } from "../services/auth/local-auth.js";
import { RefreshTokenRotationService } from "../services/auth/refresh-token-rotation-service.js";
import { ToolContextUnavailableError, ToolExecutionContextStore } from "../services/auth/tool-execution-context-store.js";
import { TENANT_MEMBERSHIP_LOCK_SQL } from "../services/member-authority.js";
import { ProjectMemberStore } from "../services/project-member-store.js";
import { ProjectStore } from "../services/project-store.js";
import { SessionExecutionStore } from "../services/session-execution-store.js";
import { PrivilegedAuthStateLookup } from "../services/tenant-member-store.js";
import { TenantOrgSettingsStore } from "../services/tenant-org-settings-store.js";
import { UserSettingsStore } from "../services/user-settings-store.js";
import { devDataRoutes } from "../test-helpers/data-routes.js";
import { FakeRefreshTokenRedis } from "../test-helpers/fake-refresh-token-redis.js";
import { InMemoryAuditEventStore } from "../test-helpers/in-memory-audit-events.js";
import { IGNORE_SECURITY_CHANGE } from "../test-helpers/security-change.js";
import { createTestConfig } from "../test-helpers/test-config.js";
import { adminDatabaseUrl, appPool, maintenancePool, superuserPool } from "./support/database.js";
import { seedMembership, seedRuntimeSession, seedScheduledJob, seedSession, seedTenant, seedUser } from "./support/fixtures.js";

const CONFIG = createTestConfig({ AUTH_MODE: "jwt" });
const META: RequestMeta = { ipAddress: null, userAgent: "integration" };
const SECRET = "member-removal-integration-secret-32-chars";
const PASSWORD = "purple elephants dance quietly";
const ORIGIN = "https://app.example.test";
const tokenOf = (url: string) => url.split("#token=")[1]!;

type Tenant = { tenantId: string; ownerId: string };
type Member = { tenantId: string; userId: string };

function accounts() {
  return new LocalAccountService({
    db: appPool(), lookupDb: maintenancePool(), hasher: new PasswordHasher(4), frontendOrigin: ORIGIN,
    afterSecurityChange: IGNORE_SECURITY_CHANGE
  });
}

/** A tenant with an active owner. */
async function tenantWithOwner(): Promise<Tenant> {
  const boot = await bootstrapLocalTenant(superuserPool(), ORIGIN, {
    tenantName: "Removal Org", ownerEmail: `${randomUUID()}@example.test`, ownerName: null
  });
  await accounts().redeemLink("account_setup", tokenOf(boot.link.url), PASSWORD, META);
  return { tenantId: boot.tenantId, ownerId: boot.userId };
}

/** An active account of the tenant. */
async function activeMember(tenant: Tenant, role: "admin" | "member" = "member"): Promise<Member & { email: string }> {
  const email = `${randomUUID()}@example.test`;
  const created = await accounts().createMember({
    tenantId: tenant.tenantId, email, displayName: null, role, actorUserId: tenant.ownerId, meta: META
  });
  await accounts().redeemLink("account_setup", tokenOf(created.link!.url), PASSWORD, META);
  return { tenantId: tenant.tenantId, userId: created.userId, email };
}

async function identityOf(userId: string): Promise<{ status: string; security_version: number }> {
  return (await superuserPool().query(
    "SELECT status, security_version FROM local_identities WHERE user_id = $1", [userId])).rows[0];
}

/** The tenant routes in the owner's session, with a step-up that passes. */
async function ownerRoutes(tenant: Tenant) {
  const app = Fastify();
  const session = { familyId: "owner-family", securityVersion: (await identityOf(tenant.ownerId)).security_version };
  app.addHook("preHandler", async (request) => {
    request.auth = { userId: tenant.ownerId, tenantId: tenant.tenantId, role: "owner", isAdmin: true, session };
  });
  await registerTenantRoutes(app, {
    integrationDescriptors: new IntegrationRegistry(),
    dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE, db: appPool(),
    tenantOrgSettings: new TenantOrgSettingsStore(appPool(), SECRET),
    localAuth: {
      stepUp: { consume: async () => ["pwd"] },
      refreshTokens: { isActive: async () => true },
      mfa: { hasSecondFactor: async () => false }
    } as unknown as LocalAuth
  });
  await app.ready();
  onTestFinished(() => app.close());
  return {
    remove: (userId: string) => app.inject({ method: "DELETE", url: `/tenant/members/${userId}` }),
    setRole: (userId: string, role: string) =>
      app.inject({ method: "PUT", url: `/tenant/members/${userId}/role`, payload: { role } })
  };
}

async function removeAsOwner(tenant: Tenant, userId: string) {
  const response = await (await ownerRoutes(tenant)).remove(userId);
  expect(response.statusCode, response.body).toBe(200);
}

async function rowCount(sql: string, values: unknown[]): Promise<number> {
  return (await superuserPool().query(sql, values)).rowCount ?? 0;
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof LocalAccountError) return error.code;
    throw error;
  }
  return "ok";
}

/** Waits until `count` backends wait for a lock, directly or in the queue behind the backend `pid`. */
async function waitForBlocked(pid: number, count: number): Promise<void> {
  await vi.waitFor(async () => {
    const result = await superuserPool().query(
      `WITH RECURSIVE waiting(pid) AS (
         SELECT $1::int
         UNION
         SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid = ANY(pg_blocking_pids(a.pid))
       ) SELECT pid FROM waiting WHERE pid <> $1`, [pid]);
    expect(result.rows).toHaveLength(count);
  }, { timeout: 5_000 });
}

/** Holds a lock in an open transaction while `during` starts the calls that wait for it, then releases it. */
async function whileLocked(sql: string, values: unknown[], during: (pid: number) => Promise<void>): Promise<void> {
  const gate: PoolClient = await superuserPool().connect();
  try {
    await gate.query("BEGIN");
    const pid = (await gate.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
    await gate.query(sql, values);
    await during(pid);
  } finally {
    await gate.query("ROLLBACK");
    gate.release();
  }
}

describe.skipIf(!adminDatabaseUrl())("member removal lasts", () => {
  test("ends the account, its jobs and its project roles, and nothing brings the account back", async () => {
    const tenant = await tenantWithOwner();
    const admin = await activeMember(tenant, "admin");
    const { security_version: versionBefore } = await identityOf(admin.userId);

    // The admin owns a private project and edits one of the owner's projects.
    const projects = new ProjectStore(appPool());
    const own = await projects.create(tenant.tenantId, admin.userId, "Admin's project");
    const shared = await projects.create(tenant.tenantId, tenant.ownerId, "Owner's project");
    await new ProjectMemberStore(appPool()).setMember(
      { tenantId: tenant.tenantId, userId: tenant.ownerId, projectId: shared.projectId }, admin.userId, "editor");
    const jobId = await seedScheduledJob({ tenantId: tenant.tenantId, userId: admin.userId });
    // A link that the owner made before the removal.
    const { link } = await accounts().resetMemberPassword(tenant.tenantId, admin.userId, tenant.ownerId, META);

    await removeAsOwner(tenant, admin.userId);

    // The member's scheduled job cannot run again without a review.
    expect((await superuserPool().query(
      "SELECT enabled, next_run_at, paused_reason FROM scheduled_jobs WHERE tenant_id = $1 AND job_id = $2", [tenant.tenantId, jobId]
    )).rows).toEqual([{ enabled: false, next_run_at: null, paused_reason: "security_change" }]);
    const roles = async () => ({
      tenant: await rowCount("SELECT 1 FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2", [tenant.tenantId, admin.userId]),
      project: await rowCount("SELECT 1 FROM project_memberships WHERE tenant_id = $1 AND user_id = $2", [tenant.tenantId, admin.userId])
    });
    expect(await roles()).toEqual({ tenant: 0, project: 0 });
    const audit = await superuserPool().query(
      `SELECT user_id, payload FROM audit_events WHERE tenant_id = $1 AND event_type = 'tenant.member.removed'`, [tenant.tenantId]);
    expect(audit.rows).toEqual([{
      user_id: tenant.ownerId, payload: { targetUserId: admin.userId, previousRole: "admin", projectRolesRemoved: 2 }
    }]);
    // The project lost its only owner; an owner or admin can give it a new one.
    expect(await new ProjectMemberStore(appPool()).listOwnerless(tenant.tenantId, tenant.ownerId))
      .toEqual([{ projectId: own.projectId, name: "Admin's project" }]);

    // The identity stays for audit references, without its password and links.
    const removed = await identityOf(admin.userId);
    expect(removed.status).toBe("removed");
    expect(removed.security_version).toBeGreaterThan(versionBefore);
    expect(await rowCount("SELECT 1 FROM local_passwords WHERE user_id = $1", [admin.userId])).toBe(0);
    expect(await rowCount("SELECT 1 FROM auth_action_tokens WHERE user_id = $1", [admin.userId])).toBe(0);

    const service = accounts();
    expect({
      signIn: await codeOf(service.signInWithPassword(admin.email, PASSWORD, META)),
      link: await codeOf(service.redeemLink("password_reset", tokenOf(link!.url), "a different long passphrase", META)),
      reset: await codeOf(service.resetMemberPassword(tenant.tenantId, admin.userId, tenant.ownerId, META)),
      enable: await codeOf(service.enableMember(tenant.tenantId, admin.userId, tenant.ownerId, META)),
      sameEmail: await codeOf(service.createMember({
        tenantId: tenant.tenantId, email: admin.email, displayName: null, role: "member", actorUserId: tenant.ownerId, meta: META
      }))
    }).toEqual({
      signIn: "invalid_credentials", link: "link_invalid", reset: "member_not_found", enable: "member_not_found", sameEmail: "email_in_use"
    });
    expect(await identityOf(admin.userId)).toEqual(removed);
    expect(await roles()).toEqual({ tenant: 0, project: 0 });
  });

  test("refuses each refresh family of the member, also when a membership exists again", async () => {
    const tenant = await tenantWithOwner();
    const member = await activeMember(tenant);
    const refreshTokens = new RefreshTokenRotationService(new FakeRefreshTokenRedis(), 60);
    const app = Fastify();
    onTestFinished(() => app.close());
    await app.register(cookie);
    await registerSessionRoutes(app, {
      db: maintenancePool(), authStates: new PrivilegedAuthStateLookup(maintenancePool()),
      config: CONFIG, auditEvents: new InMemoryAuditEventStore() as never, refreshTokens
    });
    const refresh = (refreshToken: string) => app.inject({
      method: "POST", url: "/auth/refresh", headers: { origin: CONFIG.API_ORIGIN }, cookies: { cogniplane_refresh: refreshToken }
    });
    const session = async (userId: string) => prepareSession(CONFIG, refreshTokens, {
      userId, tenantId: tenant.tenantId, role: "member", email: "m@example.test", amr: ["pwd"],
      securityVersion: (await identityOf(userId)).security_version
    });
    const familyOf = (refreshToken: string) => JSON.parse(Buffer.from(refreshToken.split(".")[1]!, "base64url").toString()).fid as string;

    const used = await session(member.userId);
    const unused = await session(member.userId);
    const kept = await session(member.userId);
    const owners = await session(tenant.ownerId);
    expect((await refresh(used.refreshToken)).statusCode).toBe(200);

    await removeAsOwner(tenant, member.userId);

    // No membership: the refresh is refused and its family revoked.
    const refused = await refresh(unused.refreshToken);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toEqual({ error: "not_a_member" });
    expect(await refreshTokens.isActive(familyOf(unused.refreshToken))).toBe(false);

    // Re-admission is not a feature; this row stands for one. The account has
    // ended, so a family from before the removal and a session at the
    // account's version now are both refused.
    await superuserPool().query(
      `INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES ($1, $2, 'member')`, [member.tenantId, member.userId]);
    for (const { refreshToken } of [kept, await session(member.userId)]) {
      const response = await refresh(refreshToken);
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ error: "session_revoked" });
      expect(await refreshTokens.isActive(familyOf(refreshToken))).toBe(false);
    }
    // Another member's session goes on.
    expect((await refresh(owners.refreshToken)).statusCode).toBe(200);
  });

  // Scheduled contexts: a normal chat with no execution, so no lease ends them.
  test("stops every tool context of the removed member, and only in that tenant", async () => {
    const tenant = await tenantWithOwner();
    const colleague = await activeMember(tenant);
    const member = await activeMember(tenant);
    const elsewhere = { tenantId: await seedTenant(), userId: await seedUser() };
    await seedMembership(elsewhere.tenantId, elsewhere.userId);

    const contexts = new ToolExecutionContextStore(appPool());
    const scheduledContext = async (owner: Member) => {
      const sessionId = await seedSession(owner.tenantId, owner.userId);
      const runtimeId = await seedRuntimeSession(owner.tenantId, owner.userId, sessionId);
      const context = await contexts.create({
        tenantId: owner.tenantId, sessionId, userId: owner.userId, runtimeId, runtimePolicyId: "removal-test",
        messageId: null, metadata: { turnContext: "scheduled" }, ttlMs: 300_000,
        ownerSecurityVersion: await contexts.currentOwnerSecurityVersion(owner.tenantId, owner.userId)
      });
      return { tenantId: owner.tenantId, userId: owner.userId, sessionId, toolContextId: context.toolContextId };
    };
    const targets = [await scheduledContext(member), await scheduledContext(await activeMember(tenant))];
    const others = [await scheduledContext(colleague), await scheduledContext(elsewhere)];

    const state = async (c: (typeof targets)[number]) => ({
      get: (await contexts.get(c.tenantId, c.toolContextId))?.toolContextId ?? null,
      liveness: await contexts.liveness(c.tenantId, c.toolContextId),
      extended: (await contexts.extend(c.tenantId, c.toolContextId, 300_000)) !== null,
      latest: (await contexts.findLatestActiveBySession(c.tenantId, c.sessionId))?.toolContextId ?? null
    });
    const live = (c: { toolContextId: string }) => ({ get: c.toolContextId, liveness: "live", extended: true, latest: c.toolContextId });

    for (const c of [...targets, ...others]) expect(await state(c)).toEqual(live(c));

    for (const target of targets) await removeAsOwner(tenant, target.userId);

    for (const target of targets) {
      expect(await state(target)).toEqual({ get: null, liveness: "security_change", extended: false, latest: null });
      await expect(contexts.requireOwned(target.tenantId, target.toolContextId, target.userId))
        .rejects.toBeInstanceOf(ToolContextUnavailableError);
      // A context is read only in its own tenant.
      expect(await contexts.get(elsewhere.tenantId, target.toolContextId)).toBeNull();
    }
    for (const other of others) expect(await state(other)).toEqual(live(other));
    expect(await contexts.liveness(tenant.tenantId, others[1]!.toolContextId)).toBe("ended");
  });
});

describe.skipIf(!adminDatabaseUrl())("member removal and concurrent work", () => {
  test.each([
    { first: "removal", roleStatus: 404 },
    { first: "role change", roleStatus: 200 }
  ])("a removal and a role change that wait for the same lock end with the member removed ($first first)", async ({ first, roleStatus }) => {
    const tenant = await tenantWithOwner();
    const member = await activeMember(tenant);
    const routes = await ownerRoutes(tenant);
    const calls = [() => routes.remove(member.userId), () => routes.setRole(member.userId, "admin")];
    if (first === "role change") calls.reverse();
    const started: Array<ReturnType<typeof routes.remove>> = [];

    await whileLocked(TENANT_MEMBERSHIP_LOCK_SQL, [tenant.tenantId], async (pid) => {
      for (const call of calls) {
        started.push(Promise.resolve(call()));
        await waitForBlocked(pid, started.length);
      }
    });
    const responses = await Promise.all(started);
    if (first === "role change") responses.reverse();

    const [removal, roleChange] = responses;
    expect(removal!.statusCode, removal!.body).toBe(200);
    expect(roleChange!.statusCode, roleChange!.body).toBe(roleStatus);
    expect(await rowCount("SELECT 1 FROM tenant_memberships WHERE user_id = $1", [member.userId])).toBe(0);
    expect((await identityOf(member.userId)).status).toBe("removed");
  });

  test("a turn and a job claim that wait for an open removal are refused", async () => {
    const tenant = await tenantWithOwner();
    const member = await activeMember(tenant);
    const sessionId = await seedSession(tenant.tenantId, member.userId);
    // The gate holds this role, so the removal waits after it took the
    // member's chats, membership and jobs.
    await new ProjectStore(appPool()).create(tenant.tenantId, member.userId, "Member's project");
    const settings = new UserSettingsStore(appPool(), maintenancePool());
    const saveJob = async () => {
      const jobId = randomUUID();
      await settings.createScheduledJob({
        tenantId: tenant.tenantId, jobId, userId: member.userId, jobName: "Digest", description: null,
        cronExpression: "* * * * *", timeZone: "UTC", targetType: "prompt", targetRef: null, input: { prompt: "Summarize." },
        settingsSnapshot: {}, enabled: true, nextRunAt: new Date(Date.now() - 60_000).toISOString(),
        ownerSecurityVersion: (await identityOf(member.userId)).security_version
      }, { maxActive: 0 });
      return jobId;
    };
    // The same job, without a removal, is claimed.
    expect((await settings.claimJob(tenant.tenantId, await saveJob(), randomUUID())).status).toBe("claimed");
    const jobId = await saveJob();

    const routes = await ownerRoutes(tenant);
    let removal: ReturnType<typeof routes.remove> | undefined;
    let turn: Promise<unknown> | undefined;
    let claim: ReturnType<UserSettingsStore["claimJob"]> | undefined;
    await whileLocked("SELECT 1 FROM project_memberships WHERE tenant_id = $1 AND user_id = $2 FOR UPDATE",
      [tenant.tenantId, member.userId], async (pid) => {
        removal = routes.remove(member.userId);
        void removal.then(() => undefined, () => undefined);
        await waitForBlocked(pid, 1);
        turn = new SessionExecutionStore(appPool(), "replica-b")
          .acquire({ tenantId: tenant.tenantId, sessionId, userId: member.userId }, 30_000)
          .then(() => "started", (error: { code?: string }) => error.code);
        await waitForBlocked(pid, 2);
        claim = settings.claimJob(tenant.tenantId, jobId, randomUUID());
        await waitForBlocked(pid, 3);
      });

    expect((await removal!).statusCode).toBe(200);
    expect(await turn).toBe("session_unavailable");
    expect(await claim).toEqual({ status: "not_claimed" });
    expect(await rowCount("SELECT 1 FROM session_executions WHERE session_id = $1", [sessionId])).toBe(0);
    expect(await rowCount("SELECT 1 FROM scheduled_job_runs WHERE job_id = $1", [jobId])).toBe(0);
  });
});
