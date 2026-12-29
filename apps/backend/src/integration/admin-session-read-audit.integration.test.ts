import {seedSessionReview} from "./support/fixtures.js";
// Admin reads of member sessions on PostgreSQL (issue #45, "Audit admin
// transcript reads" and "Handle sessions in Trash"). The unit tests of these
// routes use a fake client, so they cannot show that `app_user` can write the
// event under RLS in the read transaction, that a failed write returns no
// content, or that a session in Trash is read with its Trash state.

import { randomUUID } from "node:crypto";

import Fastify from "fastify";
import { describe, expect, onTestFinished, test } from "vitest";

import { registerAdminSessionDetailRoute } from "../routes/admin/admin-session-detail.js";
import { registerAdminSessionRoutes } from "../routes/admin/admin-session-routes.js";
import { registerAdminSessionTimelineRoutes } from "../routes/admin/admin-session-timeline.js";
import { adminDatabaseUrl, appPool, superuserPool } from "./support/database.js";
import { seedMembership, seedTenant, seedUser } from "./support/fixtures.js";

type Tenant = { tenantId: string; adminId: string; memberId: string };

/** A tenant with an admin and a member. The member owns the sessions. */
async function seedTenantWithMember(): Promise<Tenant> {
  const tenantId = await seedTenant();
  const adminId = await seedUser();
  const memberId = await seedUser();
  await seedMembership(tenantId, adminId, "admin");
  await seedMembership(tenantId, memberId, "member");
  return { tenantId, adminId, memberId };
}

async function seedMemberSession(
  tenant: Tenant,
  options: { trashedAt?: string; projectId?: string } = {}
): Promise<string> {
  const sessionId = randomUUID();
  await superuserPool().query(
    `INSERT INTO sessions (session_id, tenant_id, user_id, session_name, status, deleted_at, project_id)
     VALUES ($1, $2, $3, 'member session', $4, $5::timestamptz, $6)`,
    [
      sessionId, tenant.tenantId, tenant.memberId,
      options.trashedAt ? "deleted" : "active", options.trashedAt ?? null, options.projectId ?? null
    ]
  );
  await superuserPool().query(
    `INSERT INTO messages (message_id, tenant_id, session_id, user_id, role, status, content_text, created_at)
     VALUES ($1, $2, $3, $4, 'assistant', 'completed', 'private-transcript-sentinel', '2026-10-04T10:00:00Z')`,
    [`message_${randomUUID()}`, tenant.tenantId, sessionId, tenant.memberId]
  );
  await seedSessionReview(tenant.tenantId,tenant.adminId,sessionId);
  return sessionId;
}

async function adminApp(tenant: Tenant) {
  const app = Fastify();
  app.decorate("db", appPool());
  app.addHook("preHandler", async (request) => {
    request.auth = { tenantId: tenant.tenantId, userId: tenant.adminId, isAdmin: true, role: "admin" };
  });
  await registerAdminSessionRoutes(app);
  await registerAdminSessionDetailRoute(app);
  await registerAdminSessionTimelineRoutes(app);
  onTestFinished(() => app.close());
  return app;
}

type ViewEvent = {
  user_id: string | null;
  session_id: string | null;
  ip_address: string | null;
  user_agent: string | null;
  payload: Record<string, unknown>;
};

/** The admin.session.viewed events of the tenant, oldest first. */
async function viewEvents(tenantId: string): Promise<ViewEvent[]> {
  const result = await superuserPool().query(
    `SELECT user_id, session_id, host(ip_address) AS ip_address, user_agent, payload
     FROM audit_events WHERE tenant_id = $1 AND event_type = 'admin.session.viewed'
     ORDER BY id`,
    [tenantId]
  );
  return result.rows as ViewEvent[];
}

// A Trash time inside the retention period. The integration tests share one
// database, and the Trash retention test deletes every session whose Trash
// time is older than the period: an old time here makes that test count this
// session too.
function recentTrashTime(): string {
  return new Date(Date.now() - 60_000).toISOString();
}

const ROUTES = [
  { suffix: "", part: "detail" },
  { suffix: "/messages", part: "messages" },
  { suffix: "/tool-results", part: "tool_results" },
  { suffix: "/tool-events", part: "tool_events" }
] as const;

describe.skipIf(!adminDatabaseUrl())("admin session read audit and Trash state", () => {
  test("each transcript route writes one event with the admin, the owner and the part", async () => {
    const tenant = await seedTenantWithMember();
    const sessionId = await seedMemberSession(tenant);
    const app = await adminApp(tenant);

    for (const route of ROUTES) {
      const response = await app.inject({
        method: "GET", url: `/admin/sessions/${sessionId}${route.suffix}`,
        remoteAddress: "203.0.113.7", headers: { "user-agent": "audit-test" }
      });
      expect(response.statusCode, route.part).toBe(200);
    }

    expect(await viewEvents(tenant.tenantId)).toEqual(ROUTES.map((route) => ({
      user_id: tenant.adminId,
      // The session id is in the payload only.
      session_id: null,
      ip_address: "203.0.113.7",
      user_agent: "audit-test",
      payload: {
        sessionId, actorUserId: tenant.adminId, ownerUserId: tenant.memberId,
        projectId: null, part: route.part, after: null, trashed: false
      }
    })));
  });

  test("an admin who opens their own session through the admin route also gets an event", async () => {
    const tenant = await seedTenantWithMember();
    // The admin owns this session.
    const sessionId = await seedMemberSession({ ...tenant, memberId: tenant.adminId });
    const app = await adminApp(tenant);

    expect((await app.inject({ method: "GET", url: `/admin/sessions/${sessionId}` })).statusCode).toBe(200);
    expect((await viewEvents(tenant.tenantId)).map((event) => event.payload)).toEqual([
      expect.objectContaining({ sessionId, actorUserId: tenant.adminId, ownerUserId: tenant.adminId, part: "detail" })
    ]);
  });

  test("the events of admin reads are not in the audit list of the session detail", async () => {
    const tenant = await seedTenantWithMember();
    const sessionId = await seedMemberSession(tenant);
    const app = await adminApp(tenant);

    await app.inject({ method: "GET", url: `/admin/sessions/${sessionId}` });
    const second = await app.inject({ method: "GET", url: `/admin/sessions/${sessionId}` });

    expect(second.statusCode).toBe(200);
    expect(second.json().auditEvents).toEqual([]);
    expect(await viewEvents(tenant.tenantId)).toHaveLength(2);
  });

  test("a session in Trash is readable with its Trash state, stays out of the list, and its events say that it was in Trash", async () => {
    const tenant = await seedTenantWithMember();
    const trashedAt = recentTrashTime();
    const sessionId = await seedMemberSession(tenant, { trashedAt });
    const activeSessionId = await seedMemberSession(tenant);
    const app = await adminApp(tenant);

    const detail = await app.inject({ method: "GET", url: `/admin/sessions/${sessionId}` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().overview).toMatchObject({
      sessionId, status: "active", trashed: true, trashedAt
    });
    expect(detail.json().messages).toHaveLength(1);

    const page = await app.inject({ method: "GET", url: `/admin/sessions/${sessionId}/messages` });
    expect(page.statusCode).toBe(200);
    expect(page.json().items).toHaveLength(1);
    for (const suffix of ["/tool-results", "/tool-events"]) {
      expect((await app.inject({ method: "GET", url: `/admin/sessions/${sessionId}${suffix}` })).statusCode, suffix).toBe(200);
    }

    // The list shows the session that is not in Trash, and only that one.
    const list = await app.inject({ method: "GET", url: "/admin/sessions" });
    expect(list.statusCode).toBe(200);
    expect((list.json().items as Array<{ sessionId: string }>).map((session) => session.sessionId)).toEqual([activeSessionId]);

    expect((await viewEvents(tenant.tenantId)).map((event) => event.payload)).toEqual(
      ["detail", "messages", "tool_results", "tool_events"].map((part) =>
        expect.objectContaining({ sessionId, part, trashed: true }))
    );
  });

  test("a session that is not in Trash has no Trash state", async () => {
    const tenant = await seedTenantWithMember();
    const sessionId = await seedMemberSession(tenant);
    const app = await adminApp(tenant);

    const detail = await app.inject({ method: "GET", url: `/admin/sessions/${sessionId}` });
    expect(detail.json().overview).toMatchObject({ trashed: false, trashedAt: null });
  });

  test("the event of a project session names the project", async () => {
    const tenant = await seedTenantWithMember();
    const projectId = `project_${randomUUID()}`;
    await superuserPool().query(
      "INSERT INTO projects (project_id, tenant_id, user_id, name) VALUES ($1, $2, $3, 'Private project')",
      [projectId, tenant.tenantId, tenant.memberId]
    );
    const sessionId = await seedMemberSession(tenant, { projectId });
    const app = await adminApp(tenant);

    expect((await app.inject({ method: "GET", url: `/admin/sessions/${sessionId}` })).statusCode).toBe(200);
    expect((await viewEvents(tenant.tenantId)).map((event) => event.payload)).toEqual([
      expect.objectContaining({ sessionId, projectId, part: "detail" })
    ]);
  });

  test("a request for a session of another tenant, or for no session, writes no event", async () => {
    const tenant = await seedTenantWithMember();
    const foreign = await seedTenantWithMember();
    const sessionId = await seedMemberSession(tenant);
    const app = await adminApp(foreign);

    for (const route of ROUTES) {
      for (const id of [sessionId, randomUUID()]) {
        const response = await app.inject({ method: "GET", url: `/admin/sessions/${id}${route.suffix}` });
        expect(response.statusCode, route.part).toBe(404);
        expect(response.body, route.part).not.toContain("private-transcript-sentinel");
      }
    }
    expect(await viewEvents(tenant.tenantId)).toEqual([]);
    expect(await viewEvents(foreign.tenantId)).toEqual([]);
  });

  test("a read whose event cannot be written returns no content and leaves no event", async () => {
    const tenant = await seedTenantWithMember();
    const sessionId = await seedMemberSession(tenant);
    const app = await adminApp(tenant);

    for (const route of ROUTES) {
      // The event stores the request address as `inet`. A value that is not an
      // address makes the INSERT fail, and with it the transaction of the read.
      const response = await app.inject({
        method: "GET", url: `/admin/sessions/${sessionId}${route.suffix}`, remoteAddress: "not-an-address"
      });
      expect(response.statusCode, route.part).toBe(500);
      expect(response.body, route.part).not.toContain("private-transcript-sentinel");
    }
    expect(await viewEvents(tenant.tenantId)).toEqual([]);

    // The same reads with a valid address return the content.
    const ok = await app.inject({ method: "GET", url: `/admin/sessions/${sessionId}/messages`, remoteAddress: "203.0.113.7" });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain("private-transcript-sentinel");
  });

  test("the event keeps the session id after the session row is deleted", async () => {
    const tenant = await seedTenantWithMember();
    const sessionId = await seedMemberSession(tenant, { trashedAt: recentTrashTime() });
    const app = await adminApp(tenant);
    expect((await app.inject({ method: "GET", url: `/admin/sessions/${sessionId}` })).statusCode).toBe(200);

    // What the Trash retention job does to the row, without its storage work.
    await superuserPool().query("DELETE FROM messages WHERE tenant_id = $1 AND session_id = $2", [tenant.tenantId, sessionId]);
    await superuserPool().query("DELETE FROM sessions WHERE tenant_id = $1 AND session_id = $2", [tenant.tenantId, sessionId]);

    expect((await app.inject({ method: "GET", url: `/admin/sessions/${sessionId}` })).statusCode).toBe(404);
    expect((await viewEvents(tenant.tenantId)).map((event) => event.payload)).toEqual([
      expect.objectContaining({ sessionId, ownerUserId: tenant.memberId, trashed: true })
    ]);
  });
});
