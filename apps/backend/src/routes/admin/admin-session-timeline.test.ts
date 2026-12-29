import { describe, expect, test } from "vitest";
import Fastify from "fastify";

import type { Pool } from "../../lib/db.js";
import {
  decodeTimelineCursor,
  encodeTimelineCursor,
  registerAdminSessionTimelineRoutes
} from "./admin-session-timeline.js";

type FakeRow = Record<string, unknown>;
type Captured = { text: string; values: unknown[] };

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const ROUTES = ["messages", "tool-results", "tool-events"] as const;

const MESSAGE_ROW = {
  message_id: "m-1", role: "assistant", status: "completed", content_text: "hello",
  reasoning_content: "", plan_content: "", model_name: "model-x", input_tokens: 1,
  output_tokens: 2, total_tokens: 3, cost_usd: "0.5", detail_json: { a: 1 },
  created_at: new Date("2026-04-20T10:01:00Z")
};

function pageRows(rows: FakeRow[], candidateCount: number): FakeRow[] {
  return rows.map((row, index) => ({
    id: String(index + 10),
    cursor_created_at: `2026-04-20T10:01:00.00000${index + 1}Z`,
    candidate_count: String(candidateCount),
    ...row
  }));
}

const SESSION_ROW = {
  session_id: SESSION_ID, user_id: "owner-1", project_id: null, session_status: "active", deleted_at: null
};
/** The `part` that each route writes in its audit event. */
const AUDIT_PART = { messages: "messages", "tool-results": "tool_results", "tool-events": "tool_events" } as const;

async function buildApp(options: {
  isAdmin?: boolean;
  sessionExists?: boolean;
  session?: FakeRow;
  auditWriteFails?: boolean;
  page?: FakeRow[];
}) {
  const captured: Captured[] = [];
  const client = {
    query: async (text: string, values: unknown[] = []) => {
      captured.push({ text, values });
      if (text.includes("FROM sessions s")) {
        return { rows: options.sessionExists === false ? [] : [options.session ?? SESSION_ROW] };
      }
      if (text.includes("INSERT INTO audit_events") && options.auditWriteFails) {
        throw new Error("audit write failed");
      }
      if (text.includes("LIMIT $3")) return { rows: options.page ?? [] };
      return { rows: [] };
    },
    release: () => {}
  };
  const app = Fastify();
  // `db.query` serves the admin guard (ensureUser). The tenant-scoped reads
  // of the route go through `connect`, and only those are captured.
  app.decorate("db", { connect: async () => client, query: async () => ({ rows: [] }) } as unknown as Pool);
  app.addHook("preHandler", async (request) => {
    const isAdmin = options.isAdmin ?? true;
    request.auth = { userId: "admin-1", tenantId: "tenant-a", isAdmin, role: isAdmin ? "admin" : "member" };
  });
  await registerAdminSessionTimelineRoutes(app);
  await app.ready();
  return { app, captured };
}

/** The audit events that the request wrote, as [event type, payload]. */
function auditWrites(captured: Captured[]): Array<{ type: unknown; sessionColumn: unknown; userId: unknown; payload: unknown }> {
  return captured
    .filter((query) => query.text.includes("INSERT INTO audit_events"))
    .map((query) => ({
      sessionColumn: query.values[1],
      userId: query.values[2],
      type: query.values[4],
      payload: JSON.parse(String(query.values[5]))
    }));
}

describe("timeline cursor", () => {
  test("round-trips a position with microseconds and a 64-bit id", () => {
    const cursor = { createdAt: "2026-04-20T10:01:00.123456Z", id: "9223372036854775807" };
    expect(decodeTimelineCursor(encodeTimelineCursor(cursor))).toEqual(cursor);
  });

  test.each([
    ["not base64 JSON", "abc"],
    ["a JSON null", Buffer.from("null").toString("base64url")],
    ["an invalid time", encodeTimelineCursor({ createdAt: "yesterday", id: "1" })],
    // JavaScript parses these; PostgreSQL refuses them or reads another time.
    ["a time that is not in the cursor format", encodeTimelineCursor({ createdAt: "1", id: "1" })],
    ["a time without microseconds", encodeTimelineCursor({ createdAt: "2026-04-20T10:01:00Z", id: "1" })],
    ["a day that does not exist", encodeTimelineCursor({ createdAt: "2026-02-31T10:01:00.000000Z", id: "1" })],
    ["hour 24", encodeTimelineCursor({ createdAt: "2026-04-20T24:00:00.000000Z", id: "1" })],
    ["year zero", encodeTimelineCursor({ createdAt: "0000-01-01T00:00:00.000000Z", id: "1" })],
    ["an id above the bigint range", encodeTimelineCursor({ createdAt: "2026-04-20T10:01:00.000000Z", id: "9223372036854775808" })],
    ["an id that is not a number", encodeTimelineCursor({ createdAt: "2026-04-20T10:01:00.000000Z", id: "1; DROP" })],
    ["a negative id", encodeTimelineCursor({ createdAt: "2026-04-20T10:01:00.000000Z", id: "-1" })],
    ["an id with too many digits", encodeTimelineCursor({ createdAt: "2026-04-20T10:01:00.000000Z", id: "1".repeat(20) })],
    ["a numeric id", Buffer.from(JSON.stringify({ createdAt: "2026-04-20T10:01:00.000000Z", id: 1 })).toString("base64url")]
  ])("refuses %s", (_label, raw) => {
    expect(decodeTimelineCursor(raw)).toBeNull();
  });
});

describe.each(ROUTES)("GET /admin/sessions/:sessionId/%s", (route) => {
  const url = `/admin/sessions/${SESSION_ID}/${route}`;

  test("refuses a member with 403 and runs no query", async () => {
    const { app, captured } = await buildApp({ isAdmin: false });
    const response = await app.inject({ method: "GET", url });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: "admin_required" });
    expect(captured).toEqual([]);
    await app.close();
  });

  test("refuses a session id that is not a UUID with 400", async () => {
    const { app } = await buildApp({});
    const response = await app.inject({ method: "GET", url: `/admin/sessions/nope/${route}` });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  test("refuses a malformed cursor with 400 invalid_cursor and runs no query", async () => {
    const { app, captured } = await buildApp({});
    const response = await app.inject({ method: "GET", url: `${url}?cursor=abc` });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "invalid_cursor", message: "The pagination cursor is malformed." });
    expect(captured).toEqual([]);
    await app.close();
  });

  test("writes one admin.session.viewed event for the page, before it reads the page", async () => {
    const { app, captured } = await buildApp({ page: pageRows([MESSAGE_ROW], 1) });
    const response = await app.inject({ method: "GET", url });
    expect(response.statusCode).toBe(200);
    expect(auditWrites(captured)).toEqual([{
      type: "admin.session.viewed",
      // The session id is in the payload, not in the session column.
      sessionColumn: null,
      userId: "admin-1",
      payload: {
        sessionId: SESSION_ID, actorUserId: "admin-1", ownerUserId: "owner-1",
        projectId: null, part: AUDIT_PART[route], after: null, trashed: false
      }
    }]);
    const order = captured.map((query) => query.text);
    expect(order.findIndex((text) => text.includes("INSERT INTO audit_events")))
      .toBeLessThan(order.findIndex((text) => text.includes("LIMIT $3")));
    await app.close();
  });

  test("the event of a later page holds the position that the page starts after", async () => {
    const after = { createdAt: "2026-04-20T10:01:00.000002Z", id: "11" };
    const { app, captured } = await buildApp({ page: pageRows([MESSAGE_ROW], 1) });
    const response = await app.inject({ method: "GET", url: `${url}?cursor=${encodeTimelineCursor(after)}` });
    expect(response.statusCode).toBe(200);
    expect(auditWrites(captured).map((event) => event.payload)).toEqual([
      expect.objectContaining({ part: AUDIT_PART[route], after })
    ]);
    await app.close();
  });

  test("returns the page of a session in Trash, and the event says that it is in Trash", async () => {
    const { app, captured } = await buildApp({
      session: { ...SESSION_ROW, project_id: "project-1", session_status: "deleted", deleted_at: new Date("2026-04-21T00:00:00Z") },
      page: pageRows([MESSAGE_ROW], 1)
    });
    const response = await app.inject({ method: "GET", url });
    expect(response.statusCode).toBe(200);
    expect(response.json().items).toHaveLength(1);
    expect(auditWrites(captured).map((event) => event.payload)).toEqual([
      expect.objectContaining({ projectId: "project-1", trashed: true })
    ]);
    await app.close();
  });

  test("fails with no page when the audit event cannot be written", async () => {
    const { app, captured } = await buildApp({ auditWriteFails: true, page: pageRows([MESSAGE_ROW], 1) });
    const response = await app.inject({ method: "GET", url });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain("hello");
    expect(captured.some((query) => query.text.includes("INSERT INTO audit_events"))).toBe(true);
    expect(captured.some((query) => query.text.includes("LIMIT $3"))).toBe(false);
    await app.close();
  });

  test("returns 404 session_not_found and reads no page when the tenant has no such session", async () => {
    const { app, captured } = await buildApp({ sessionExists: false });
    const response = await app.inject({ method: "GET", url });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: "session_not_found" });
    const sessionQuery = captured.find((query) => query.text.includes("FROM sessions s"))!;
    expect(sessionQuery.values).toEqual(["tenant-a", SESSION_ID,"admin-1"]);
    expect(captured.filter((query) => query.text.includes("LIMIT $3"))).toEqual([]);
    await app.close();
  });

  test("binds the tenant, the session, the clamped limit, the byte budget and the cursor position", async () => {
    const { app, captured } = await buildApp({});
    const cursor = encodeTimelineCursor({ createdAt: "2026-04-20T10:01:00.123456Z", id: "42" });
    const response = await app.inject({ method: "GET", url: `${url}?limit=9999&cursor=${cursor}` });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ items: [], nextCursor: null });
    const page = captured.find((query) => query.text.includes("LIMIT $3"))!;
    // The largest limit is 200; the query asks for one more row.
    expect(page.values).toEqual(["tenant-a", SESSION_ID, 201, 2_000_000, "2026-04-20T10:01:00.123456Z", "42"]);
    expect(page.text).toContain("(t.created_at, t.id) > ($5::timestamptz, $6::bigint)");
    await app.close();
  });

  test("computes the row bytes for the rows that the row limit kept, not for all rows of the session", async () => {
    const { app, captured } = await buildApp({});
    await app.inject({ method: "GET", url });
    const page = captured.find((query) => query.text.includes("LIMIT $3"))!;
    // The innermost query starts at `t.id,`. A size expression in it would run
    // below the sort of all session rows (see readTimelinePage).
    const innermost = page.text.slice(page.text.indexOf("t.id,"), page.text.indexOf("LIMIT $3"));
    expect(innermost).toContain("ORDER BY t.created_at ASC, t.id ASC");
    expect(innermost).not.toContain("octet_length");
    expect(page.text.slice(0, page.text.indexOf("t.id,"))).toContain("octet_length(page.");
  });

  test("reads the first page without a cursor predicate, with the default limit", async () => {
    const { app, captured } = await buildApp({});
    await app.inject({ method: "GET", url });
    const page = captured.find((query) => query.text.includes("LIMIT $3"))!;
    expect(page.values).toEqual(["tenant-a", SESSION_ID, 101, 2_000_000]);
    expect(page.text).not.toContain("$5");
    await app.close();
  });
});

describe("GET /admin/sessions/:sessionId/messages paging", () => {
  const url = `/admin/sessions/${SESSION_ID}/messages`;

  test("drops the probe row and returns the cursor of the last returned row", async () => {
    // limit=2: the query returns limit + 1 rows, all below the byte budget.
    const page = pageRows(
      [MESSAGE_ROW, { ...MESSAGE_ROW, message_id: "m-2" }, { ...MESSAGE_ROW, message_id: "m-3" }],
      3
    );
    const { app } = await buildApp({ page });
    const body = (await app.inject({ method: "GET", url: `${url}?limit=2` })).json();
    expect(body.items.map((item: { messageId: string }) => item.messageId)).toEqual(["m-1", "m-2"]);
    expect(decodeTimelineCursor(body.nextCursor)).toEqual({ createdAt: "2026-04-20T10:01:00.000002Z", id: "11" });
    expect(body.items[0]).toEqual({
      messageId: "m-1", role: "assistant", status: "completed", contentText: "hello", reasoningContent: "",
      planContent: "", modelName: "model-x", inputTokens: 1, outputTokens: 2, totalTokens: 3, costUsd: 0.5,
      detailJson: { a: 1 }, createdAt: "2026-04-20T10:01:00.000Z"
    });
    await app.close();
  });

  test("returns a cursor when the byte budget ended the page before the row limit", async () => {
    // Three candidate rows, but the budget kept one: two rows stay unread.
    const { app } = await buildApp({ page: pageRows([MESSAGE_ROW], 3) });
    const body = (await app.inject({ method: "GET", url: `${url}?limit=2` })).json();
    expect(body.items).toHaveLength(1);
    expect(decodeTimelineCursor(body.nextCursor)).toEqual({ createdAt: "2026-04-20T10:01:00.000001Z", id: "10" });
    await app.close();
  });

  test("returns no cursor on the last page", async () => {
    const { app } = await buildApp({ page: pageRows([MESSAGE_ROW, { ...MESSAGE_ROW, message_id: "m-2" }], 2) });
    const body = (await app.inject({ method: "GET", url: `${url}?limit=2` })).json();
    expect(body.items).toHaveLength(2);
    expect(body.nextCursor).toBeNull();
    await app.close();
  });
});
