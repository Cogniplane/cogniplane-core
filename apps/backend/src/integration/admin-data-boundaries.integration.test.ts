import Fastify from "fastify";
import { describe, expect, onTestFinished, test } from "vitest";
import { withTenantScope } from "../lib/db.js";
import { deriveSessionAlerts } from "../services/admin-session-alerts.js";
import { registerAdminSessionRoutes } from "../routes/admin/admin-session-routes.js";
import { adminDatabaseUrl, appPool, superuserPool } from "./support/database.js";
import { seedApproval, seedMessage, seedSession, seedTenantGraph, type TenantFixture } from "./support/fixtures.js";

async function adminApp(owner: TenantFixture) {
  const app = Fastify();
  app.decorate("db", appPool());
  app.addHook("preHandler", async request => {
    request.auth = { tenantId: owner.tenantId, userId: owner.userId, isAdmin: true, role: "owner" };
  });
  onTestFinished(() => app.close());
  return app;
}

describe.skipIf(!adminDatabaseUrl())("admin database response boundaries", () => {
  test("aggregates actual approval and message statuses for only the requested tenant", async () => {
    const owner = await seedTenantGraph();
    const foreign = await seedTenantGraph();
    const emptySession = await seedSession(owner.tenantId, owner.userId);
    for (const tenant of [owner, foreign]) {
      const rejected = await seedApproval(tenant);
      const approved = await seedApproval(tenant);
      await superuserPool().query("UPDATE approvals SET status = 'rejected' WHERE approval_id = $1", [rejected]);
      await superuserPool().query("UPDATE approvals SET status = 'approved' WHERE approval_id = $1", [approved]);
      for (const status of ["failed", "error", "completed"]) {
        const message = await seedMessage(tenant.tenantId, tenant.userId, tenant.sessionId);
        await superuserPool().query("UPDATE messages SET status = $2 WHERE message_id = $1", [message, status]);
      }
    }
    const ids = [owner.sessionId, foreign.sessionId, emptySession];
    const expected = [
      { kind: "approval-rejected", count: 1 },
      { kind: "approval-pending", count: 1 }, { kind: "errored", count: 2 }
    ];
    const actual = await withTenantScope(appPool(), owner.tenantId, client => deriveSessionAlerts(client, owner.tenantId, ids));
    expect([...actual.entries()]).toEqual([[owner.sessionId, expected]]);
    // The explicit tenant predicate also protects callers with broader DB privileges.
    expect([...(await deriveSessionAlerts(superuserPool(), owner.tenantId, ids)).entries()])
      .toEqual([[owner.sessionId, expected]]);
    expect([...(await withTenantScope(appPool(), foreign.tenantId, client => deriveSessionAlerts(client, foreign.tenantId, ids))).entries()])
      .toEqual([[foreign.sessionId, expected]]);
  });

  test("admin session pages preserve timestamp ties and microseconds while applying filters", async () => {
    const owner = await seedTenantGraph();
    const foreign = await seedTenantGraph();
    const ids: string[] = [];
    const timestamps = ["2026-09-20T12:00:00.123001Z", "2026-09-20T12:00:00.123002Z", "2026-09-20T12:00:00.123002Z", "2026-09-20T12:00:00.123003Z"];
    for (const timestamp of timestamps) {
      const sessionId = await seedSession(owner.tenantId, owner.userId);
      const messageId = await seedMessage(owner.tenantId, owner.userId, sessionId);
      await superuserPool().query("UPDATE sessions SET created_at = '2026-09-20T00:00:00Z' WHERE session_id = $1", [sessionId]);
      await superuserPool().query("UPDATE messages SET status = 'failed', created_at = $2 WHERE message_id = $1", [messageId, timestamp]);
      ids.push(sessionId);
    }
    // Same date and error status, but a different user. It must not appear.
    const otherSession = await seedSession(owner.tenantId, foreign.userId);
    const otherMessage = await seedMessage(owner.tenantId, foreign.userId, otherSession);
    await superuserPool().query("UPDATE sessions SET created_at = '2026-09-20T00:00:00Z' WHERE session_id = $1", [otherSession]);
    await superuserPool().query("UPDATE messages SET status = 'failed', created_at = '2026-09-20T12:00:00.123004Z' WHERE message_id = $1", [otherMessage]);
    // Correct owner/date but no error, and a correct owner/error outside the date range.
    await superuserPool().query("UPDATE sessions SET created_at = '2026-09-20T00:00:00Z' WHERE session_id = $1", [owner.sessionId]);
    const oldSession = await seedSession(owner.tenantId, owner.userId);
    const oldMessage = await seedMessage(owner.tenantId, owner.userId, oldSession);
    await superuserPool().query("UPDATE sessions SET created_at = '2026-09-01T00:00:00Z' WHERE session_id = $1", [oldSession]);
    await superuserPool().query("UPDATE messages SET status = 'failed' WHERE message_id = $1", [oldMessage]);
    const app = await adminApp(owner);
    await registerAdminSessionRoutes(app);
    const query = new URLSearchParams({ limit: "1", userId: owner.userId, status: "errored", alert: "errored",
      from: "2026-09-20T00:00:00Z", to: "2026-09-21T00:00:00Z" });
    const seen: string[] = [];
    for (let page = 0; page < 4; page++) {
      const response = await app.inject({ method: "GET", url: `/admin/sessions?${query}` });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.items).toHaveLength(1);
      seen.push(body.items[0].sessionId);
      if (page === 3) {
        expect(body.nextCursor).toBeNull();
      } else {
        expect(body.nextCursor).toEqual(expect.any(String));
        expect(body.nextCursor).not.toBe("");
        query.set("cursor", body.nextCursor);
      }
    }
    expect(seen).toEqual([ids[3], ...[ids[1]!, ids[2]!].sort().reverse(), ids[0]]);
  });
});
