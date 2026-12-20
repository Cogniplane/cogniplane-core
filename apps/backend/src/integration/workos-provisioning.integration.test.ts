// WorkOS provisioning against a real Postgres. A login never writes the role
// of an existing membership. So provisioning keeps an in-app role change that
// commits while the login runs. A member removal lasts: a login that overlaps
// with a removal never leaves a membership behind it.

import { randomUUID } from "node:crypto";
import cookie from "@fastify/cookie";
import Fastify from "fastify";
import type pg from "pg";
import { describe, expect, test, vi } from "vitest";

import { registerAuthRoutes } from "../routes/auth.js";
import { AuditEventStore } from "../services/audit-event-store.js";
import { IntegrationRegistry } from "../services/integrations/integration-registry.js";
import { MailOutbox } from "../services/mail/mail-outbox.js";
import { createTestConfig } from "../test-helpers/test-config.js";
import { FakeRefreshTokenRedis } from "../test-helpers/fake-refresh-token-redis.js";

import { withTenantScope } from "../lib/db.js";
import { provisionTenantIdentity, WorkOsOwnerBootstrapError } from "../services/auth/workos-tenant-provisioning.js";
import { buildWorkOsAuth, WorkOsMembershipRevalidation } from "../services/auth/workos-membership-revalidation.js";
import { PrivilegedAuthStateLookup } from "../services/tenant-member-store.js";
import { createFakeWorkOS } from "../test-helpers/fake-workos.js";
import { lockTenantMembership, TENANT_MEMBERSHIP_LOCK_SQL } from "../services/member-authority.js";
import { endTenantMembership, MemberRemovedError } from "../services/tenant-member-removal.js";
import { adminDatabaseUrl, appPool, maintenancePool, superuserPool } from "./support/database.js";
import { seedScheduledJob } from "./support/fixtures.js";

function login(organizationId: string, workosUserId: string, email: string, workosRoleSlug: string | null = "member") {
  return provisionTenantIdentity(maintenancePool(), {
    organizationId, organizationName: "Race Org", workosUserId, email, displayName: "Test", workosRoleSlug
  });
}

async function roleOf(tenantId: string, userId: string): Promise<string | null> {
  const result = await superuserPool().query(`SELECT role FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2`, [tenantId, userId]);
  return result.rows[0]?.role ?? null;
}

/** A WorkOS tenant with an owner, and a second user with `role`. */
async function tenantWith(role: "member" | "admin") {
  const organizationId = `org_${randomUUID()}`;
  const owner = await login(organizationId, `user_${randomUUID()}`, `${randomUUID()}@example.test`, "admin");
  const email = `${randomUUID()}@example.test`;
  const workosUserId = `user_${randomUUID()}`;
  const second = await login(organizationId, workosUserId, email, role);
  expect(owner.role).toBe("owner");
  expect(second.role).toBe(role);
  return { organizationId, tenantId: second.tenantId, userId: second.userId, ownerId: owner.userId, workosUserId, email };
}

/**
 * Runs `change` in a transaction and holds it open until the login is
 * blocked by it (Postgres shows the wait), then commits. So the login surely
 * runs its membership statement against a change that commits under it.
 */
async function loginDuring<T>(change: string, params: unknown[], start: () => Promise<T>): Promise<T> {
  const holder = await superuserPool().connect();
  let settled: Promise<unknown> = Promise.resolve();
  try {
    await holder.query("BEGIN");
    await holder.query(change, params);
    const pending = start();
    settled = Promise.allSettled([pending]);
    await waitUntilBlockedBy(holder, 1);
    await holder.query("COMMIT");
    return await pending;
  } finally {
    await releaseHolder(holder, settled);
  }
}

/**
 * Ends the holder's transaction, then returns the connection and waits for
 * the statements that waited for it. After a COMMIT, the ROLLBACK does
 * nothing. After a failed step, it releases the locks, so the waiting
 * statements end before the next test, and the pool gets no open transaction.
 * A connection whose ROLLBACK failed is destroyed.
 */
async function releaseHolder(holder: pg.PoolClient, settled: Promise<unknown>): Promise<void> {
  let rollbackError: Error | undefined;
  try {
    await holder.query("ROLLBACK");
  } catch (error) {
    rollbackError = error as Error;
    throw error;
  } finally {
    holder.release(rollbackError);
    await settled;
  }
}

/**
 * Waits until `count` other sessions wait for a lock that `holder` holds, on
 * a statement about memberships (the membership row or the tenant's
 * membership lock).
 */
async function waitUntilBlockedBy(holder: { query: pg.PoolClient["query"] }, count: number): Promise<void> {
  const holderPid = (await holder.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid;
  const deadline = Date.now() + 10_000;
  for (;;) {
    const blocked = await superuserPool().query(
      `SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND query ILIKE '%tenant_membership%'`,
      [holderPid]
    );
    if ((blocked.rowCount ?? 0) >= count) return;
    if (Date.now() > deadline) throw new Error("The statement never waited for the open transaction.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** The removal route's database steps, after the lock it takes first (routes/tenant.ts). */
function removal(tenantId: string, userId: string, removedBy: string) {
  return withTenantScope(appPool(), tenantId, async (client) => {
    await lockTenantMembership(client, tenantId);
    await endTenantMembership(client, { tenantId, userId, removedBy });
  });
}

async function removalOf(tenantId: string, userId: string): Promise<boolean> {
  const result = await superuserPool().query(
    `SELECT 1 FROM tenant_member_removals WHERE tenant_id = $1 AND user_id = $2`, [tenantId, userId]);
  return result.rowCount === 1;
}

describe.skipIf(!adminDatabaseUrl())("WorkOS provisioning and concurrent role changes", () => {
  test("an ordinary first member leaves no tenant or identity behind", async () => {
    const organizationId = `org_${randomUUID()}`;
    const email = `${randomUUID()}@example.test`;
    await expect(login(organizationId, `user_${randomUUID()}`, email, "member")).rejects.toBeInstanceOf(WorkOsOwnerBootstrapError);
    const tenant = await superuserPool().query("SELECT 1 FROM tenants WHERE workos_org_id = $1", [organizationId]);
    const user = await superuserPool().query("SELECT 1 FROM users WHERE email = $1", [email]);
    expect(tenant.rowCount).toBe(0);
    expect(user.rowCount).toBe(0);
  });

  test("an ordinary first login rolls back while an authorized admin bootstraps the owner", async () => {
    const organizationId = `org_${randomUUID()}`;
    const memberEmail = `${randomUUID()}@example.test`;
    const results = await Promise.allSettled([
      login(organizationId, `user_${randomUUID()}`, memberEmail, "member"),
      login(organizationId, `user_${randomUUID()}`, `${randomUUID()}@example.test`, "admin")
    ]);
    const admin = results[1];
    expect(admin.status).toBe("fulfilled");
    if (admin.status !== "fulfilled") throw admin.reason;
    expect(admin.value.role).toBe("owner");
    const member = results[0];
    if (member.status === "rejected") {
      expect(member.reason).toBeInstanceOf(WorkOsOwnerBootstrapError);
      const user = await superuserPool().query("SELECT 1 FROM users WHERE email = $1", [memberEmail]);
      expect(user.rowCount).toBe(0);
    } else {
      expect(member.value.role).toBe("member");
    }
    const owners = await superuserPool().query("SELECT user_id FROM tenant_memberships WHERE tenant_id = $1 AND role = 'owner'", [admin.value.tenantId]);
    expect(owners.rows).toEqual([{ user_id: admin.value.userId }]);
  });

  test.each(["deleted", "disabled"])("refresh revalidation removes a %s WorkOS member under app_user and blocks re-admission", async (status) => {
    const t = await tenantWith("member");
    const { workos, mocks } = createFakeWorkOS();
    mocks.listOrganizationMemberships.mockResolvedValue({ data: status === "deleted" ? [] : [{
      userId: t.workosUserId, organizationId: t.organizationId, status: "inactive"
    }] });
    const afterSecurityChange = vi.fn(async () => {});
    const service = new WorkOsMembershipRevalidation({
      lookupDb: maintenancePool(), db: appPool(), workos, afterSecurityChange
    });

    const jobId = await seedScheduledJob({ tenantId: t.tenantId, userId: t.userId });

    expect(await service.revalidate(t.tenantId, t.userId)).toBe(false);
    expect(await roleOf(t.tenantId, t.userId)).toBeNull();
    expect(await roleOf(t.tenantId, t.ownerId)).toBe("owner");
    // The same writes as a removal in People: the member's scheduled job is paused.
    expect((await superuserPool().query(
      "SELECT enabled, next_run_at, paused_reason FROM scheduled_jobs WHERE tenant_id = $1 AND job_id = $2", [t.tenantId, jobId]
    )).rows).toEqual([{ enabled: false, next_run_at: null, paused_reason: "security_change" }]);
    expect(await removalOf(t.tenantId, t.userId)).toBe(true);
    expect(afterSecurityChange).toHaveBeenCalledWith({ tenantId: t.tenantId, userIds: [t.userId], releasedSandboxes: [] });
    await expect(login(t.organizationId, t.workosUserId, t.email, "member")).rejects.toBeInstanceOf(MemberRemovedError);
    const audit = await superuserPool().query(
      "SELECT payload FROM audit_events WHERE tenant_id = $1 AND user_id = $2 AND event_type = 'tenant.member.removed'",
      [t.tenantId, t.userId]
    );
    expect(audit.rows[0]?.payload).toMatchObject({ targetUserId: t.userId, reason: "workos_membership_inactive" });
  });

  test("refresh revalidation refuses the last owner and keeps the membership", async () => {
    const t = await tenantWith("member");
    const owner = await superuserPool().query<{ workos_user_id: string }>(
      "SELECT workos_user_id FROM users WHERE user_id = $1", [t.ownerId]
    );
    const { workos, mocks } = createFakeWorkOS();
    mocks.listOrganizationMemberships.mockResolvedValue({ data: [] });
    const afterSecurityChange = vi.fn(async () => {});
    const afterRemoval = vi.fn(async () => {});
    const service = new WorkOsMembershipRevalidation({
      lookupDb: maintenancePool(), db: appPool(), workos, afterSecurityChange, afterRemoval
    });

    expect(await service.revalidate(t.tenantId, t.ownerId)).toBe(false);
    expect(mocks.listOrganizationMemberships).toHaveBeenLastCalledWith({
      userId: owner.rows[0]!.workos_user_id, organizationId: t.organizationId,
      statuses: ["active", "inactive", "pending"]
    });
    expect(await roleOf(t.tenantId, t.ownerId)).toBe("owner");
    expect(await removalOf(t.tenantId, t.ownerId)).toBe(false);
    expect(afterSecurityChange).not.toHaveBeenCalled();
    expect(afterRemoval).not.toHaveBeenCalled();
    const audit = await superuserPool().query(
      "SELECT event_type, payload FROM audit_events WHERE tenant_id = $1 AND user_id = $2 AND event_type LIKE 'tenant.member.%'",
      [t.tenantId, t.ownerId]
    );
    expect(audit.rows).toEqual([{
      event_type: "tenant.member.removal_refused",
      payload: { targetUserId: t.ownerId, role: "owner", reason: "workos_membership_inactive_last_owner" }
    }]);

    // With a second owner, the same owner is removed.
    await superuserPool().query(
      "UPDATE tenant_memberships SET role = 'owner' WHERE tenant_id = $1 AND user_id = $2", [t.tenantId, t.userId]
    );
    expect(await service.revalidate(t.tenantId, t.ownerId)).toBe(false);
    expect(await roleOf(t.tenantId, t.ownerId)).toBeNull();
    expect(await roleOf(t.tenantId, t.userId)).toBe("owner");
    expect(await removalOf(t.tenantId, t.ownerId)).toBe(true);
    expect(afterRemoval).toHaveBeenCalledExactlyOnceWith({ tenantId: t.tenantId, userId: t.ownerId });
  });

  test("a promotion that commits during a login is kept", async () => {
    const t = await tenantWith("member");
    const result = await loginDuring(
      `UPDATE tenant_memberships SET role = 'admin', updated_at = now() WHERE tenant_id = $1 AND user_id = $2`,
      [t.tenantId, t.userId],
      () => login(t.organizationId, t.workosUserId, t.email, "member")
    );
    expect(await roleOf(t.tenantId, t.userId)).toBe("admin");
    expect(result.role).toBe("admin");
  });

  test("a demotion that commits during a login is kept, whatever WorkOS says", async () => {
    const t = await tenantWith("admin");
    const result = await loginDuring(
      `UPDATE tenant_memberships SET role = 'member', updated_at = now() WHERE tenant_id = $1 AND user_id = $2`,
      [t.tenantId, t.userId],
      () => login(t.organizationId, t.workosUserId, t.email, "admin")
    );
    expect(await roleOf(t.tenantId, t.userId)).toBe("member");
    expect(result.role).toBe("member");
  });

  test("a membership row deleted outside a removal during a login comes back with the WorkOS role", async () => {
    // A bare DELETE records no removal, so it is not one: the login waits for
    // the row and inserts a new membership, seeded from WorkOS.
    const t = await tenantWith("admin");
    const result = await loginDuring(
      `DELETE FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2`,
      [t.tenantId, t.userId],
      () => login(t.organizationId, t.workosUserId, t.email, "member")
    );
    expect(result).toMatchObject({ role: "member", previousRole: undefined });
    expect(await roleOf(t.tenantId, t.userId)).toBe("member");
  });

  test("a login after a removal is refused, whatever WorkOS says, and writes nothing", async () => {
    const t = await tenantWith("admin");
    await removal(t.tenantId, t.userId, t.ownerId);

    await expect(login(t.organizationId, t.workosUserId, t.email, "admin")).rejects.toBeInstanceOf(MemberRemovedError);
    expect(await roleOf(t.tenantId, t.userId)).toBeNull();
    expect(await removalOf(t.tenantId, t.userId)).toBe(true);
  });

  // The removal holds the tenant's membership lock until it commits. The login
  // waits for that lock, then sees the removal. Without the lock, the login
  // would read no removal, wait for the deleted row, and insert the
  // membership again after the commit.
  test("a login that starts while a removal is open waits for it, then is refused", async () => {
    const t = await tenantWith("admin");
    const holder = await appPool().connect();
    let pending: Promise<unknown> = Promise.resolve();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [t.tenantId]);
      await lockTenantMembership(holder, t.tenantId);
      await endTenantMembership(holder, { tenantId: t.tenantId, userId: t.userId, removedBy: t.ownerId });
      // Settles in both cases: the outcome is checked after the commit.
      pending = login(t.organizationId, t.workosUserId, t.email, "admin").then(
        () => "admitted", (error: unknown) => error);
      await waitUntilBlockedBy(holder, 1);
      await holder.query("COMMIT");
    } finally {
      await releaseHolder(holder, pending);
    }
    expect(await pending).toBeInstanceOf(MemberRemovedError);
    expect(await roleOf(t.tenantId, t.userId)).toBeNull();
  });

  // A login and a removal that both wait for the lock run one at a time, in
  // either order. Either way the removal is the last word: no membership, and
  // the removal is recorded.
  test("a login and a removal that wait for the same lock end with the member removed", async () => {
    const t = await tenantWith("member");
    const holder = await superuserPool().connect();
    let outcomes: unknown[];
    const started: Promise<unknown>[] = [];
    try {
      await holder.query("BEGIN");
      await holder.query(TENANT_MEMBERSHIP_LOCK_SQL, [t.tenantId]);
      const signIn = login(t.organizationId, t.workosUserId, t.email, "admin").then(
        (identity) => identity.role, (error: unknown) => error);
      started.push(signIn);
      await waitUntilBlockedBy(holder, 1);
      const remove = removal(t.tenantId, t.userId, t.ownerId).then(() => "removed");
      started.push(remove);
      await waitUntilBlockedBy(holder, 2);
      await holder.query("COMMIT");
      outcomes = await Promise.all([signIn, remove]);
    } finally {
      await releaseHolder(holder, Promise.allSettled(started));
    }
    // The login queued first, so it ran first and kept the member's role.
    expect(outcomes).toEqual(["member", "removed"]);
    expect(await roleOf(t.tenantId, t.userId)).toBeNull();
    expect(await removalOf(t.tenantId, t.userId)).toBe(true);
    await expect(login(t.organizationId, t.workosUserId, t.email, "member")).rejects.toBeInstanceOf(MemberRemovedError);
  });

  test("a removal in one tenant does not refuse the same person in another tenant", async () => {
    const t = await tenantWith("member");
    const other = await tenantWith("member");
    // The same WorkOS person also belongs to the other organization.
    const there = await login(other.organizationId, t.workosUserId, t.email, "member");
    expect(there.userId).toBe(t.userId);
    await removal(t.tenantId, t.userId, t.ownerId);

    await expect(login(t.organizationId, t.workosUserId, t.email, "member")).rejects.toBeInstanceOf(MemberRemovedError);
    expect(await login(other.organizationId, t.workosUserId, t.email, "member")).toMatchObject({ tenantId: other.tenantId, role: "member" });
    expect(await removalOf(other.tenantId, t.userId)).toBe(false);
  });

  test("a login keeps the existing role and reports it as unchanged", async () => {
    const t = await tenantWith("member");
    await superuserPool().query(`UPDATE tenant_memberships SET role = 'admin' WHERE tenant_id = $1 AND user_id = $2`, [t.tenantId, t.userId]);
    const again = await login(t.organizationId, t.workosUserId, t.email, "member");
    expect(again).toMatchObject({ role: "admin", previousRole: "admin" });
    expect(await roleOf(t.tenantId, t.userId)).toBe("admin");
  });

  test("a first login creates the membership from the WorkOS role", async () => {
    const t = await tenantWith("member");
    const newcomer = await login(t.organizationId, `user_${randomUUID()}`, `${randomUUID()}@example.test`, "admin");
    expect(newcomer).toMatchObject({ role: "admin", previousRole: undefined });
  });

  test("HTTP /auth/callback keeps owner_notice_pending true when email_outbox write fails and clears it on retry", async () => {
    const t = await tenantWith("member");
    const newAdminWorkosId = `user_${randomUUID()}`;
    const newAdminEmail = `${randomUUID()}@example.test`;
    const config = createTestConfig({
      AUTH_MODE: "jwt",
      AUTH_LOGIN_TYPES: ["workos"],
      API_ORIGIN: "http://localhost:3000",
      WORKOS_CLIENT_ID: "client_test",
      WORKOS_API_KEY: "sk_test_fake",
      WORKOS_REDIRECT_URI: "http://localhost:3000/auth/callback"
    });
    const { workos: fakeWorkos, mocks: workosMocks } = createFakeWorkOS();
    workosMocks.authenticateWithCode.mockResolvedValue({
      user: { id: newAdminWorkosId, email: newAdminEmail, firstName: "New", lastName: "Admin" },
      organizationId: t.organizationId
    });
    workosMocks.listOrganizationMemberships.mockResolvedValue({
      data: [
        {
          id: `om_${randomUUID()}`,
          userId: newAdminWorkosId,
          organizationId: t.organizationId,
          status: "active",
          role: { slug: "admin" }
        }
      ]
    });
    workosMocks.getOrganization.mockResolvedValue({ id: t.organizationId, name: "Race Org" });

    const realOutbox = new MailOutbox({ secret: "test-secret-workos-callback-outbox-32-characters" });
    let failOutbox = true;
    const app = Fastify();
    app.decorate("config", config);
    app.decorate("redis", new FakeRefreshTokenRedis() as never);
    await app.register(cookie);
    await registerAuthRoutes(app, {
      db: maintenancePool(),
      appDb: appPool(),
      authStates: new PrivilegedAuthStateLookup(maintenancePool()),
      config,
      auditEvents: new AuditEventStore(appPool()),
      ownerNotices: {
        queueOwnerNotice: async (client, tenantId, input) => {
          if (failOutbox) throw new Error("Simulated email_outbox outage");
          return realOutbox.queueOwnerNotice(client, tenantId, input);
        }
      },
      integrationDescriptors: new IntegrationRegistry(),
      workosAuth: buildWorkOsAuth({
        workos: fakeWorkos,
        lookupDb: maintenancePool(),
        db: appPool(),
        afterSecurityChange: async () => undefined,
        integrationDescriptors: new IntegrationRegistry(),
        logger: app.log
      })
    });

    const state1 = "state_token_123456_attempt_1";
    const verifier1 = "pkce_verifier_1234567890_abcdefghijklmnopqrstuvwxyz_1";
    const cookieHeader1 = `cogniplane_oauth_state=${state1}; cogniplane_oauth_pkce=${verifier1}`;

    // 1. First /auth/callback fails while writing email_outbox -> 500, owner_notice_pending stays true and 0 outbox rows exist.
    const failedRes = await app.inject({
      method: "POST",
      url: "/auth/callback",
      headers: { origin: "http://localhost:3000", cookie: cookieHeader1 },
      payload: { code: "code-1", state: state1 }
    });
    expect(failedRes.statusCode).toBe(500);

    const pendingAfterFail = await superuserPool().query<{ owner_notice_pending: boolean; user_id: string }>(
      `SELECT tm.owner_notice_pending, tm.user_id
       FROM tenant_memberships tm
       JOIN users u ON u.user_id = tm.user_id
       WHERE tm.tenant_id = $1 AND u.email = $2`,
      [t.tenantId, newAdminEmail]
    );
    expect(pendingAfterFail.rows[0]?.owner_notice_pending).toBe(true);

    const outboxBeforeRetry = await superuserPool().query<{ kind: string }>(
      `SELECT kind FROM email_outbox WHERE tenant_id = $1 AND user_id = $2`,
      [t.tenantId, t.ownerId]
    );
    expect(outboxBeforeRetry.rows).toHaveLength(0);

    // 2. Retry /auth/callback with fresh single-use OAuth cookies & outbox healthy -> 200, 1 email_outbox row written, owner_notice_pending cleared!
    failOutbox = false;
    const state2 = "state_token_123456_attempt_2";
    const verifier2 = "pkce_verifier_1234567890_abcdefghijklmnopqrstuvwxyz_2";
    const cookieHeader2 = `cogniplane_oauth_state=${state2}; cogniplane_oauth_pkce=${verifier2}`;
    const retryRes = await app.inject({
      method: "POST",
      url: "/auth/callback",
      headers: { origin: "http://localhost:3000", cookie: cookieHeader2 },
      payload: { code: "code-2", state: state2 }
    });
    expect(retryRes.statusCode).toBe(200);

    const afterRetry = await superuserPool().query<{ owner_notice_pending: boolean }>(
      `SELECT owner_notice_pending FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2`,
      [t.tenantId, pendingAfterFail.rows[0]!.user_id]
    );
    expect(afterRetry.rows[0]?.owner_notice_pending).toBe(false);

    const outboxRows = await superuserPool().query<{ kind: string }>(
      `SELECT kind FROM email_outbox WHERE tenant_id = $1 AND user_id = $2`,
      [t.tenantId, t.ownerId]
    );
    expect(outboxRows.rows).toHaveLength(1);
    expect(outboxRows.rows.map((r) => r.kind)).toContain("tenant_setting_changed");
    await app.close();
  });
});
