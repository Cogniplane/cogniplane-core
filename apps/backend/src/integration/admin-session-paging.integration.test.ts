import {seedSessionReview} from "./support/fixtures.js";
// Admin session list and detail on PostgreSQL (issue #45, "Bound admin
// session queries and responses"). Unit tests of these routes route on SQL
// text, so they cannot show that the page-first list query returns the same
// rows as the tenant-wide aggregate did, that keyset pages neither repeat nor
// skip a row, or that the byte budget ends a page. These tests run the routes
// as `app_user` under RLS.

import { randomUUID } from "node:crypto";

import Fastify from "fastify";
import { describe, expect, onTestFinished, test } from "vitest";

import { registerAdminSessionDetailRoute } from "../routes/admin/admin-session-detail.js";
import { registerAdminSessionRoutes } from "../routes/admin/admin-session-routes.js";
import {
  ADMIN_SESSION_TIMELINE_PAGE_MAX_BYTES,
  registerAdminSessionTimelineRoutes
} from "../routes/admin/admin-session-timeline.js";
import { adminDatabaseUrl, appPool, superuserPool } from "./support/database.js";
import { seedMembership, seedTenant, seedUser } from "./support/fixtures.js";
import { withStagedDatabase } from "./support/staged-migrations.js";

type Tenant = { tenantId: string; userId: string };

async function seedAdminTenant(): Promise<Tenant> {
  const tenantId = await seedTenant();
  const userId = await seedUser();
  await seedMembership(tenantId, userId, "owner");
  return { tenantId, userId };
}

// The admin routes take a UUID session id, so these tests do not use the
// prefixed ids of the shared fixtures.
async function seedSession(tenant: Tenant, options: { status?: string; createdAt?: string } = {}): Promise<string> {
  const sessionId = randomUUID();
  await superuserPool().query(
    `INSERT INTO sessions (session_id, tenant_id, user_id, session_name, status, created_at)
     VALUES ($1, $2, $3, 'paging session', $4, $5::timestamptz)`,
    [sessionId, tenant.tenantId, tenant.userId, options.status ?? "active", options.createdAt ?? "2026-10-01T00:00:00Z"]
  );
  await seedSessionReview(tenant.tenantId,tenant.userId,sessionId);
  return sessionId;
}

async function seedMessage(
  tenant: Tenant,
  sessionId: string,
  options: { createdAt: string; status?: string; modelName?: string | null; content?: string }
): Promise<string> {
  const messageId = `message_${randomUUID()}`;
  await superuserPool().query(
    `INSERT INTO messages
       (message_id, tenant_id, session_id, user_id, role, status, content_text, model_name, total_tokens, cost_usd, created_at)
     VALUES ($1, $2, $3, $4, 'assistant', $5, $6, $7, 10, 0.25, $8::timestamptz)`,
    [
      messageId, tenant.tenantId, sessionId, tenant.userId, options.status ?? "completed",
      options.content ?? "hello", options.modelName ?? null, options.createdAt
    ]
  );
  return messageId;
}

async function seedToolResult(
  tenant: Tenant,
  sessionId: string,
  messageId: string,
  options: { createdAt: string; outputBytes?: number }
): Promise<string> {
  const toolResultId = `tool_result_${randomUUID()}`;
  await superuserPool().query(
    `INSERT INTO message_tool_results
       (tool_result_id, tenant_id, message_id, session_id, user_id, kind, title, status, output_text, created_at)
     VALUES ($1, $2, $3, $4, $5, 'command', 'run', 'in_progress', repeat('x', $6), $7::timestamptz)`,
    [toolResultId, tenant.tenantId, messageId, sessionId, tenant.userId, options.outputBytes ?? 2, options.createdAt]
  );
  return toolResultId;
}

async function seedRuntime(tenant: Tenant, sessionId: string): Promise<string> {
  const runtimeId = `runtime_${randomUUID()}`;
  await superuserPool().query(
    `INSERT INTO runtime_sessions (session_id, tenant_id, user_id, runtime_id, workspace_path, runtime_version)
     VALUES ($1, $2, $3, $4, '/home/user/workspace', 'test')`,
    [sessionId, tenant.tenantId, tenant.userId, runtimeId]
  );
  return runtimeId;
}

async function seedToolEvent(tenant: Tenant, sessionId: string, runtimeId: string, createdAt: string): Promise<string> {
  const toolCallId = `call_${randomUUID()}`;
  await superuserPool().query(
    `INSERT INTO tool_events
       (tenant_id, session_id, user_id, runtime_id, tool_call_id, kind, title, phase, status, payload, created_at)
     VALUES ($1, $2, $3, $4, $5, 'command', 'run', 'completed', 'completed', '{"ok":true}'::jsonb, $6::timestamptz)`,
    [tenant.tenantId, sessionId, tenant.userId, runtimeId, toolCallId, createdAt]
  );
  return toolCallId;
}

async function adminApp(tenant: Tenant) {
  const app = Fastify();
  app.decorate("db", appPool());
  app.addHook("preHandler", async (request) => {
    request.auth = { tenantId: tenant.tenantId, userId: tenant.userId, isAdmin: true, role: "owner" };
  });
  await registerAdminSessionRoutes(app);
  await registerAdminSessionDetailRoute(app);
  await registerAdminSessionTimelineRoutes(app);
  onTestFinished(() => app.close());
  return app;
}

type Page<T> = { items: T[]; nextCursor: string | null };

/** Follows the cursors of one list route to the end. Returns each page. */
async function readAllPages<T>(
  app: Awaited<ReturnType<typeof adminApp>>,
  url: string,
  firstCursor: string | null
): Promise<Page<T>[]> {
  const pages: Page<T>[] = [];
  let cursor = firstCursor;
  // A cursor that does not move forward would loop: stop the test instead.
  for (let guard = 0; cursor && guard < 50; guard++) {
    const response = await app.inject({ method: "GET", url: `${url}${url.includes("?") ? "&" : "?"}cursor=${cursor}` });
    expect(response.statusCode).toBe(200);
    const page = response.json() as Page<T>;
    expect(page.items.length).toBeGreaterThan(0);
    pages.push(page);
    cursor = page.nextCursor;
  }
  expect(cursor).toBeNull();
  return pages;
}

describe.skipIf(!adminDatabaseUrl())("admin session list and detail paging", () => {
  test("migration 102 leaves both message indexes valid, with the columns the queries need", async () => {
    const { rows } = await superuserPool().query<{ indexname: string; indexdef: string; valid: boolean }>(
      `SELECT i.relname AS indexname, pg_get_indexdef(ix.indexrelid) AS indexdef, ix.indisvalid AS valid
       FROM pg_index ix JOIN pg_class i ON i.oid = ix.indexrelid
       WHERE i.relname IN ('messages_session_timeline_idx', 'messages_session_error_idx')
       ORDER BY i.relname`
    );
    expect(rows).toEqual([
      {
        indexname: "messages_session_error_idx",
        // The predicate text that the check at the end of the migration requires.
        indexdef: expect.stringContaining(
          "ON public.messages USING btree (tenant_id, session_id) WHERE (status = ANY (ARRAY['failed'::text, 'error'::text]))"
        ),
        valid: true
      },
      {
        indexname: "messages_session_timeline_idx",
        indexdef: expect.stringContaining("ON public.messages USING btree (tenant_id, session_id, created_at, id)"),
        valid: true
      }
    ]);
  });

  test("migration 102 keeps valid indexes built in advance and refuses another definition", async () => {
    await withStagedDatabase(async ({ db, migrate }) => {
      const is102 = (file: string) => file.startsWith("102_");
      const applied102 = async () =>
        (await db.query("SELECT 1 FROM schema_migrations WHERE version LIKE '102\\_%'")).rowCount;
      const refused = (name: string) => `Index ${name} is not valid or has another definition`;
      await migrate((file) => Number.parseInt(file, 10) < 102);

      // The right name and columns, but a predicate that does not hold 'error'.
      await db.query("CREATE INDEX messages_session_error_idx ON messages (tenant_id, session_id) WHERE status = 'failed'");
      await expect(migrate(is102)).rejects.toThrow(refused("messages_session_error_idx"));
      expect(await applied102()).toBe(0);
      await db.query("DROP INDEX messages_session_error_idx");

      // The right name, but the columns in another order: no (created_at, id) order inside a session.
      await db.query("CREATE INDEX messages_session_timeline_idx ON messages (tenant_id, created_at, session_id, id)");
      await expect(migrate(is102)).rejects.toThrow(refused("messages_session_timeline_idx"));
      expect(await applied102()).toBe(0);
      // The failed run rolled back: it did not leave the other index behind.
      expect((await db.query("SELECT to_regclass('public.messages_session_error_idx') AS oid")).rows[0].oid).toBeNull();
      await db.query("DROP INDEX messages_session_timeline_idx");

      // As an operator builds them in advance, with the definitions of the file.
      await db.query("CREATE INDEX CONCURRENTLY messages_session_timeline_idx ON messages (tenant_id, session_id, created_at, id)");
      await db.query("CREATE INDEX CONCURRENTLY messages_session_error_idx ON messages (tenant_id, session_id) WHERE status IN ('failed', 'error')");
      const oids = async () => (await db.query(
        "SELECT to_regclass('public.messages_session_timeline_idx')::oid AS timeline, to_regclass('public.messages_session_error_idx')::oid AS error"
      )).rows[0];
      const before = await oids();
      await migrate(is102);
      expect(await applied102()).toBe(1);
      // The same indexes: the migration did not build them again.
      expect(await oids()).toEqual(before);
    });
  });

  test("the list computes activity, counts, status and model for each page row from its own messages", async () => {
    const tenant = await seedAdminTenant();
    const foreign = await seedAdminTenant();
    // No message: last activity is the creation time.
    const empty = await seedSession(tenant, { createdAt: "2026-10-01T08:00:00Z" });
    // Created first, but its newest message makes it the most recent.
    const busy = await seedSession(tenant, { createdAt: "2026-10-01T01:00:00Z" });
    await seedMessage(tenant, busy, { createdAt: "2026-10-01T09:00:00Z", modelName: "model-old" });
    await seedMessage(tenant, busy, { createdAt: "2026-10-01T11:00:00Z", modelName: "model-new" });
    // The newest message has no model: the model is the newest one that has.
    await seedMessage(tenant, busy, { createdAt: "2026-10-01T12:00:00.123456Z", modelName: null });
    const errored = await seedSession(tenant, { createdAt: "2026-10-01T02:00:00Z" });
    await seedMessage(tenant, errored, { createdAt: "2026-10-01T10:00:00Z", status: "failed" });
    await seedMessage(tenant, errored, { createdAt: "2026-10-01T10:30:00Z", status: "completed" });
    // Not listed: in the trash, and of another tenant.
    const trashed = await seedSession(tenant, { status: "deleted", createdAt: "2026-10-01T03:00:00Z" });
    await seedMessage(tenant, trashed, { createdAt: "2026-10-01T13:00:00Z" });
    const foreignSession = await seedSession(foreign, { createdAt: "2026-10-01T04:00:00Z" });
    await seedMessage(foreign, foreignSession, { createdAt: "2026-10-01T14:00:00Z", status: "failed" });

    const app = await adminApp(tenant);
    const all = (await app.inject({ method: "GET", url: "/admin/sessions" })).json();
    expect(all.nextCursor).toBeNull();
    expect(all.items.map((item: Record<string, unknown>) => ({
      sessionId: item.sessionId, lastActivityAt: item.lastActivityAt, messageCount: item.messageCount,
      status: item.status, modelName: item.modelName
    }))).toEqual([
      { sessionId: busy, lastActivityAt: "2026-10-01T12:00:00.123Z", messageCount: 3, status: "active", modelName: "model-new" },
      { sessionId: errored, lastActivityAt: "2026-10-01T10:30:00.000Z", messageCount: 2, status: "errored", modelName: null },
      { sessionId: empty, lastActivityAt: "2026-10-01T08:00:00.000Z", messageCount: 0, status: "active", modelName: null }
    ]);

    const ids = async (query: string) =>
      (await app.inject({ method: "GET", url: `/admin/sessions?${query}` })).json().items.map((item: { sessionId: string }) => item.sessionId);
    expect(await ids("status=errored")).toEqual([errored]);
    expect(await ids("status=active")).toEqual([busy, empty]);
    expect(await ids("alert=errored")).toEqual([errored]);

    // Pages of one row cross a session without messages and keep the order.
    const paged: string[] = [];
    let listUrl: string | null = "/admin/sessions?limit=1";
    for (let guard = 0; listUrl && guard < 5; guard++) {
      const body: { items: { sessionId: string }[]; nextCursor: string | null } =
        (await app.inject({ method: "GET", url: listUrl })).json();
      expect(body.items).toHaveLength(1);
      paged.push(...body.items.map((item) => item.sessionId));
      listUrl = body.nextCursor ? `/admin/sessions?limit=1&cursor=${body.nextCursor}` : null;
    }
    expect(paged).toEqual([busy, errored, empty]);
  });

  test("the detail returns one page of each list, and the page routes return each other row once, in order", async () => {
    const tenant = await seedAdminTenant();
    const sessionId = await seedSession(tenant);
    const other = await seedSession(tenant);
    const runtimeId = await seedRuntime(tenant, sessionId);
    const otherRuntime = await seedRuntime(tenant, other);
    // Two pairs share a timestamp, and two rows differ by one microsecond: the
    // row id and the microseconds of the cursor must keep them apart.
    const times = [
      "2026-10-02T10:00:00.000001Z", "2026-10-02T10:00:00.000001Z", "2026-10-02T10:00:00.000002Z",
      "2026-10-02T10:00:00.000002Z", "2026-10-02T10:00:01Z"
    ];
    const messageIds: string[] = [];
    const toolResultIds: string[] = [];
    const toolCallIds: string[] = [];
    for (const [index, createdAt] of times.entries()) {
      const messageId = await seedMessage(tenant, sessionId, { createdAt, status: index === 0 ? "completed" : "streaming" });
      messageIds.push(messageId);
      toolResultIds.push(await seedToolResult(tenant, sessionId, messageId, { createdAt }));
      toolCallIds.push(await seedToolEvent(tenant, sessionId, runtimeId, createdAt));
      // Rows of another session at the same times. No page of `sessionId` can hold them.
      const otherMessage = await seedMessage(tenant, other, { createdAt });
      await seedToolResult(tenant, other, otherMessage, { createdAt });
      await seedToolEvent(tenant, other, otherRuntime, createdAt);
    }

    const app = await adminApp(tenant);
    const response = await app.inject({ method: "GET", url: `/admin/sessions/${sessionId}?limit=2` });
    expect(response.statusCode).toBe(200);
    const detail = response.json();
    // The header counts all messages of the session, not the page.
    expect(detail.overview).toMatchObject({ sessionId, messageCount: 5, totalTokens: 50, totalCostUsd: 1.25, status: "active" });
    expect(detail.overview.lastActivityAt).toBe("2026-10-02T10:00:01.000Z");
    expect(detail.messages).toHaveLength(2);
    expect(detail.messageToolResults).toHaveLength(2);
    expect(detail.toolEvents).toHaveLength(2);

    const messages = await readAllPages<{ messageId: string }>(app, `/admin/sessions/${sessionId}/messages?limit=2`, detail.nextCursors.messages);
    expect(messages.map((page) => page.items.length)).toEqual([2, 1]);
    expect([...detail.messages, ...messages.flatMap((page) => page.items)].map((item) => item.messageId)).toEqual(messageIds);

    const results = await readAllPages<{ toolResultId: string; messageStatus: string }>(
      app, `/admin/sessions/${sessionId}/tool-results?limit=2`, detail.nextCursors.messageToolResults
    );
    const allResults = [...detail.messageToolResults, ...results.flatMap((page) => page.items)];
    expect(allResults.map((item) => item.toolResultId)).toEqual(toolResultIds);
    // The status of the owning message comes with each row, on every page.
    expect(allResults.map((item) => item.messageStatus)).toEqual(["completed", "streaming", "streaming", "streaming", "streaming"]);

    const events = await readAllPages<{ toolCallId: string }>(app, `/admin/sessions/${sessionId}/tool-events?limit=2`, detail.nextCursors.toolEvents);
    expect([...detail.toolEvents, ...events.flatMap((page) => page.items)].map((item) => item.toolCallId)).toEqual(toolCallIds);

    // With a page that holds all rows, no list has a cursor.
    const complete = (await app.inject({ method: "GET", url: `/admin/sessions/${sessionId}` })).json();
    expect(complete.messages).toHaveLength(5);
    expect(complete.nextCursors).toEqual({ messages: null, messageToolResults: null, toolEvents: null });
  });

  test("a page ends at the byte budget, and a row larger than the budget is still returned", async () => {
    const tenant = await seedAdminTenant();
    const sessionId = await seedSession(tenant);
    const messageId = await seedMessage(tenant, sessionId, { createdAt: "2026-10-03T10:00:00Z" });
    const sixTenths = Math.floor(ADMIN_SESSION_TIMELINE_PAGE_MAX_BYTES * 0.6);
    const ids = [
      // Rows 1 and 2 start below the budget (0 and 0.6 of it). Row 3 starts at 1.2.
      await seedToolResult(tenant, sessionId, messageId, { createdAt: "2026-10-03T10:00:01Z", outputBytes: sixTenths }),
      await seedToolResult(tenant, sessionId, messageId, { createdAt: "2026-10-03T10:00:02Z", outputBytes: sixTenths }),
      // Larger than the budget: it is alone on its page.
      await seedToolResult(tenant, sessionId, messageId, { createdAt: "2026-10-03T10:00:03Z", outputBytes: ADMIN_SESSION_TIMELINE_PAGE_MAX_BYTES + 10 }),
      await seedToolResult(tenant, sessionId, messageId, { createdAt: "2026-10-03T10:00:04Z", outputBytes: 5 })
    ];

    const app = await adminApp(tenant);
    const detail = (await app.inject({ method: "GET", url: `/admin/sessions/${sessionId}` })).json();
    expect(detail.messageToolResults.map((item: { toolResultId: string }) => item.toolResultId)).toEqual(ids.slice(0, 2));
    expect(detail.nextCursors.messageToolResults).toEqual(expect.any(String));
    // The small lists of the same response are complete.
    expect(detail.nextCursors.messages).toBeNull();

    const pages = await readAllPages<{ toolResultId: string; outputText: string }>(
      app, `/admin/sessions/${sessionId}/tool-results`, detail.nextCursors.messageToolResults
    );
    expect(pages.map((page) => page.items.map((item) => item.toolResultId))).toEqual([[ids[2]], [ids[3]]]);
    // The text is complete: the budget ends pages, it does not cut rows.
    expect(pages[0]!.items[0]!.outputText).toHaveLength(ADMIN_SESSION_TIMELINE_PAGE_MAX_BYTES + 10);
  });

  test("a row that starts below the byte budget stays on the page, also when it is larger than the budget", async () => {
    const tenant = await seedAdminTenant();
    const sessionId = await seedSession(tenant);
    const messageId = await seedMessage(tenant, sessionId, { createdAt: "2026-10-03T11:00:00Z" });
    const ids = [
      await seedToolResult(tenant, sessionId, messageId, { createdAt: "2026-10-03T11:00:01Z", outputBytes: 100 }),
      // Starts at 100 bytes, so it is kept: the page holds the budget plus one row at most.
      await seedToolResult(tenant, sessionId, messageId, { createdAt: "2026-10-03T11:00:02Z", outputBytes: ADMIN_SESSION_TIMELINE_PAGE_MAX_BYTES * 2 }),
      await seedToolResult(tenant, sessionId, messageId, { createdAt: "2026-10-03T11:00:03Z", outputBytes: 100 })
    ];
    const app = await adminApp(tenant);
    const first = (await app.inject({ method: "GET", url: `/admin/sessions/${sessionId}/tool-results` })).json();
    expect(first.items.map((item: { toolResultId: string }) => item.toolResultId)).toEqual(ids.slice(0, 2));
    const rest = await readAllPages<{ toolResultId: string }>(app, `/admin/sessions/${sessionId}/tool-results`, first.nextCursor);
    expect(rest.map((page) => page.items.map((item) => item.toolResultId))).toEqual([[ids[2]]]);
  });

  test("a cursor that PostgreSQL would refuse gets 400, and a valid cursor after the last row gets an empty page", async () => {
    const tenant = await seedAdminTenant();
    const sessionId = await seedSession(tenant);
    await seedMessage(tenant, sessionId, { createdAt: "2026-10-03T12:00:00Z" });
    const app = await adminApp(tenant);
    const cursor = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    for (const bad of [
      { createdAt: "1", id: "1" },
      { createdAt: "2026-02-31T00:00:00.000000Z", id: "1" },
      { createdAt: "2026-10-03T12:00:00.000000Z", id: "9223372036854775808" }
    ]) {
      const response = await app.inject({ method: "GET", url: `/admin/sessions/${sessionId}/messages?cursor=${cursor(bad)}` });
      expect(response.statusCode, JSON.stringify(bad)).toBe(400);
      expect(response.json(), JSON.stringify(bad)).toMatchObject({ error: "invalid_cursor" });
    }
    // The largest values that the check accepts reach PostgreSQL and are valid there.
    const last = await app.inject({
      method: "GET",
      url: `/admin/sessions/${sessionId}/messages?cursor=${cursor({ createdAt: "9999-12-31T23:59:59.999999Z", id: "9223372036854775807" })}`
    });
    expect(last.statusCode).toBe(200);
    expect(last.json()).toEqual({ items: [], nextCursor: null });
  });

  test("an admin of another tenant gets 404 from the detail and from each page route", async () => {
    const tenant = await seedAdminTenant();
    const foreign = await seedAdminTenant();
    const sessionId = await seedSession(tenant);
    await seedMessage(tenant, sessionId, { createdAt: "2026-10-04T10:00:00Z", content: "private-transcript-sentinel" });
    const own = await adminApp(tenant);
    expect((await own.inject({ method: "GET", url: `/admin/sessions/${sessionId}/messages` })).json().items).toHaveLength(1);

    const app = await adminApp(foreign);
    for (const suffix of ["", "/messages", "/tool-results", "/tool-events"]) {
      const response = await app.inject({ method: "GET", url: `/admin/sessions/${sessionId}${suffix}` });
      expect(response.statusCode, suffix).toBe(404);
      expect(response.json(), suffix).toMatchObject({ error: "session_not_found" });
      expect(response.body, suffix).not.toContain("private-transcript-sentinel");
    }
  });
});
