import { test, expect } from "vitest";
import Fastify from "fastify";

import type { Pool } from "../../lib/db.js";
import { registerAdminSessionDetailRoute } from "./admin-session-detail.js";

type FakeRow = Record<string, unknown>;

type DetailRows = {
  header?: FakeRow[];
  messages?: FakeRow[];
  approvals?: FakeRow[];
  pii?: FakeRow[];
  audit?: FakeRow[];
  toolEvents?: FakeRow[];
  messageToolResults?: FakeRow[];
  artifacts?: FakeRow[];
  skills?: FakeRow[];
  mcpServers?: FakeRow[];
  /** Lists whose page query reports rows after the returned page. */
  moreAfter?: { messages?: boolean; messageToolResults?: boolean; toolEvents?: boolean };
  /** The write of the admin.session.viewed event throws. */
  auditWriteFails?: boolean;
};

/**
 * The page query returns its rows with the paging columns. The fake adds them:
 * a row id, the cursor time, and the number of candidate rows (one more than
 * the page when `more` is set).
 */
function pageResult(rows: FakeRow[] = [], more = false): { rows: FakeRow[]; rowCount: number } {
  const paged = rows.map((row, index) => ({
    id: String(index + 1),
    cursor_created_at: "2026-04-20T10:01:00.000001Z",
    candidate_count: String(rows.length + (more ? 1 : 0)),
    ...row
  }));
  return { rows: paged, rowCount: paged.length };
}

function makeFakeDb(rows: DetailRows = {}): {
  db: Pool;
  capturedQueries: { text: string; values: unknown[] }[];
} {
  const captured: { text: string; values: unknown[] }[] = [];

  const fakeClient = {
    query: async (text: string, values?: unknown[]) => {
      captured.push({ text, values: values ?? [] });
      if (text.includes("BEGIN") || text.includes("set_config") || text.includes("COMMIT")) {
        return { rows: [], rowCount: 0 };
      }
      // Header query: the only query that selects from the aliased sessions
      // table. Routing on `FROM sessions s` alone keeps the fake decoupled from
      // the exact bind-index phrasing of the WHERE clause.
      if (text.includes("FROM sessions s")) {
        return { rows: rows.header ?? [], rowCount: rows.header?.length ?? 0 };
      }
      // The event of this read (admin-session-read-audit.ts).
      if (text.includes("INSERT INTO audit_events")) {
        if (rows.auditWriteFails) throw new Error("audit write failed");
        return { rows: [], rowCount: 1 };
      }
      // The three paged lists (admin-session-timeline.ts) select from the
      // alias `t`. The tool result page also reads `messages m`, so match it
      // before the message page.
      if (text.includes("FROM message_tool_results t")) {
        return pageResult(rows.messageToolResults, rows.moreAfter?.messageToolResults);
      }
      if (text.includes("FROM tool_events t")) {
        return pageResult(rows.toolEvents, rows.moreAfter?.toolEvents);
      }
      if (text.includes("FROM messages t")) {
        return pageResult(rows.messages, rows.moreAfter?.messages);
      }
      if (text.includes("FROM approvals")) {
        return { rows: rows.approvals ?? [], rowCount: rows.approvals?.length ?? 0 };
      }
      if (text.includes("FROM pii_scan_runs")) {
        return { rows: rows.pii ?? [], rowCount: rows.pii?.length ?? 0 };
      }
      if (text.includes("FROM audit_events")) {
        return { rows: rows.audit ?? [], rowCount: rows.audit?.length ?? 0 };
      }
      if (text.includes("FROM artifacts")) {
        return { rows: rows.artifacts ?? [], rowCount: rows.artifacts?.length ?? 0 };
      }
      if (text.includes("FROM resource_activations") && text.includes("admin_skills")) {
        return { rows: rows.skills ?? [], rowCount: rows.skills?.length ?? 0 };
      }
      if (text.includes("FROM resource_activations") && text.includes("admin_mcp_servers")) {
        return { rows: rows.mcpServers ?? [], rowCount: rows.mcpServers?.length ?? 0 };
      }
      throw new Error(`Unexpected query in fake: ${text.slice(0, 100)}`);
    },
    release: () => {}
  };

  const db = {
    connect: async () => fakeClient,
    query: async (text: string, values?: unknown[]) => {
      captured.push({ text, values: values ?? [] });
      return { rows: [], rowCount: 0 };
    }
  } as unknown as Pool;

  return { db, capturedQueries: captured };
}

async function buildApp(opts: { isAdmin: boolean; rows?: DetailRows }) {
  const app = Fastify();
  const { db, capturedQueries } = makeFakeDb(opts.rows ?? {});
  app.decorate("db", db);
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId: request.headers["x-user-id"]?.toString() || "tester",
      tenantId: request.headers["x-tenant-id"]?.toString() || "tenant-a",
      isAdmin: opts.isAdmin,
      role: opts.isAdmin ? ("admin" as const) : ("member" as const)
    };
  });
  await registerAdminSessionDetailRoute(app);
  await app.ready();
  return { app, capturedQueries };
}

const VALID_UUID = "11111111-1111-4111-8111-111111111111";

test("admin session detail — non-admin gets 403", async () => {
  const { app } = await buildApp({ isAdmin: false });
  const res = await app.inject({ method: "GET", url: `/admin/sessions/${VALID_UUID}` });
  expect(res.statusCode).toBe(403);
  await app.close();
});

test("admin session detail — malformed sessionId returns 400", async () => {
  const { app } = await buildApp({ isAdmin: true });
  const res = await app.inject({ method: "GET", url: "/admin/sessions/not-a-uuid" });
  expect(res.statusCode).toBe(400);
  await app.close();
});

test("admin session detail — empty header rows returns 404", async () => {
  const { app } = await buildApp({ isAdmin: true, rows: { header: [] } });
  const res = await app.inject({ method: "GET", url: `/admin/sessions/${VALID_UUID}` });
  expect(res.statusCode).toBe(404);
  await app.close();
});

test("admin session detail — happy path returns all sections in camelCase", async () => {
  const created = new Date("2026-04-20T10:00:00Z");
  const lastActivity = new Date("2026-04-22T15:30:00Z");
  const { app } = await buildApp({
    isAdmin: true,
    rows: {
      header: [
        {
          session_id: VALID_UUID,
          user_id: "user-1",
          user_email: "alice@example.com",
          tenant_id: "tenant-a",
          session_name: "Investigation",
          admin_status: "active",
          runtime_provider: "deep-agents",
          created_at: created,
          last_activity_at: lastActivity,
          message_count: 4,
          total_cost_usd: 0.123,
          total_tokens: 1500
        }
      ],
      messages: [
        {
          message_id: "m-1",
          role: "user",
          status: "completed",
          content_text: "hello",
          reasoning_content: "",
          plan_content: "",
          model_name: null,
          input_tokens: null,
          output_tokens: null,
          total_tokens: null,
          cost_usd: null,
          detail_json: { foo: 1 },
          created_at: new Date("2026-04-20T10:01:00Z")
        }
      ],
      approvals: [
        {
          approval_id: "ap-1",
          turn_id: "t-1",
          item_id: "item-1",
          request_method: "tools/call",
          kind: "tool",
          title: "run command",
          summary: "ls",
          status: "resolved",
          decision: "approved",
          request_payload: { args: ["ls"] },
          created_at: new Date("2026-04-20T10:02:00Z"),
          resolved_at: new Date("2026-04-20T10:02:30Z")
        }
      ],
      pii: [
        {
          scan_run_id: "scan-1",
          subject_type: "message",
          subject_id: "m-1",
          source_user_id: "user-1",
          mode: "transform",
          provider_type: "openai-compatible",
          provider_model: "google/gemini-3.5-flash-lite",
          status: "transformed",
          findings_json: [{ kind: "email", count: 2 }],
          summary_text: "2 emails masked",
          action_taken: "transform",
          error_message: null,
          created_at: new Date("2026-04-20T10:03:00Z"),
          completed_at: new Date("2026-04-20T10:03:05Z")
        }
      ],
      audit: [
        {
          event_type: "session.created",
          user_id: "user-1",
          approval_id: null,
          payload: { ok: true },
          ip_address: "10.0.0.1",
          user_agent: "ua",
          created_at: new Date("2026-04-20T10:04:00Z")
        }
      ],
      toolEvents: [
        {
          tool_call_id: "tc-1",
          message_id: "m-1",
          approval_id: "ap-1",
          kind: "shell",
          title: "ls",
          phase: "completed",
          status: "ok",
          duration_ms: 42,
          payload: { stdout: "file.txt" },
          created_at: new Date("2026-04-20T10:05:00Z")
        }
      ],
      artifacts: [
        {
          artifact_id: "art-1",
          artifact_type: "user_upload",
          artifact_name: "report.pdf",
          mime_type: "application/pdf",
          file_size_bytes: 2048,
          status: "ready",
          created_at: new Date("2026-04-20T10:06:00Z")
        }
      ],
      skills: [
        {
          resource_id: "skill-write-artifact",
          name: "write-artifact",
          materialized: true,
          invoked_count: 3
        },
        {
          resource_id: "skill-orphan",
          name: "skill-orphan",
          materialized: true,
          invoked_count: 0
        }
      ],
      mcpServers: [
        {
          resource_id: "managed-session-context",
          name: "Session context",
          materialized: true,
          invoked_count: 7
        }
      ]
    }
  });

  const res = await app.inject({ method: "GET", url: `/admin/sessions/${VALID_UUID}` });
  expect(res.statusCode).toBe(200);
  const body = res.json();

  expect(body.overview).toEqual({
        sessionId: VALID_UUID,
        userId: "user-1",
        userEmail: "alice@example.com",
        tenantId: "tenant-a",
        sessionName: "Investigation",
        status: "active",
        trashed: false,
        trashedAt: null,
        projectId: null,
        projectName: null,
        runtimeProvider: "deep-agents",
        createdAt: created.toISOString(),
        lastActivityAt: lastActivity.toISOString(),
        messageCount: 4,
        totalCostUsd: 0.123,
        totalTokens: 1500
      });

  expect(body.messages.length).toBe(1);
  expect(body.messages[0].messageId).toBe("m-1");
  expect(body.messages[0].contentText).toBe("hello");
  expect(body.messages[0].detailJson).toEqual({ foo: 1 });

  expect(body.approvals.length).toBe(1);
  expect(body.approvals[0].approvalId).toBe("ap-1");
  expect(body.approvals[0].decision).toBe("approved");
  expect(body.approvals[0].requestPayload).toEqual({ args: ["ls"] });
  expect(body.approvals[0].resolvedAt).toBe(new Date("2026-04-20T10:02:30Z").toISOString());

  expect(body.piiRuns.length).toBe(1);
  expect(body.piiRuns[0].findings).toEqual([{ kind: "email", count: 2 }]);
  expect(body.piiRuns[0].providerModel).toBe("google/gemini-3.5-flash-lite");

  expect(body.auditEvents.length).toBe(1);
  expect(body.auditEvents[0].eventType).toBe("session.created");
  expect(body.auditEvents[0].ipAddress).toBe("10.0.0.1");

  expect(body.toolEvents.length).toBe(1);
  expect(body.toolEvents[0].toolCallId).toBe("tc-1");
  expect(body.toolEvents[0].durationMs).toBe(42);

  expect(body.artifacts.length).toBe(1);
  expect(body.artifacts[0].artifactName).toBe("report.pdf");
  expect(body.artifacts[0].fileSizeBytes).toBe(2048);

  expect(body.skills.length).toBe(2);
  expect(body.skills[0]).toEqual({
        resourceId: "skill-write-artifact",
        name: "write-artifact",
        materialized: true,
        invokedCount: 3
      });
  expect(body.skills[1].invokedCount).toBe(0);

  expect(body.mcpServers.length).toBe(1);
  expect(body.mcpServers[0]).toEqual({
        resourceId: "managed-session-context",
        name: "Session context",
        materialized: true,
        invokedCount: 7
      });

  // Each list is complete, so no list has a next page.
  expect(body.nextCursors).toEqual({ messages: null, messageToolResults: null, toolEvents: null });

  await app.close();
});

test("admin session detail — empty subsections return [] not null", async () => {
  const { app } = await buildApp({
    isAdmin: true,
    rows: {
      header: [
        {
          session_id: VALID_UUID,
          user_id: "user-1",
          user_email: null,
          tenant_id: "tenant-a",
          session_name: "Empty",
          admin_status: "active",
          runtime_provider: null,
          created_at: new Date("2026-04-20T10:00:00Z"),
          last_activity_at: new Date("2026-04-20T10:00:00Z"),
          message_count: 0,
          total_cost_usd: 0,
          total_tokens: 0
        }
      ]
    }
  });
  const res = await app.inject({ method: "GET", url: `/admin/sessions/${VALID_UUID}` });
  expect(res.statusCode).toBe(200);
  const body = res.json();
  expect(body.messages).toEqual([]);
  expect(body.approvals).toEqual([]);
  expect(body.piiRuns).toEqual([]);
  expect(body.auditEvents).toEqual([]);
  expect(body.toolEvents).toEqual([]);
  expect(body.messageToolResults).toEqual([]);
  expect(body.artifacts).toEqual([]);
  expect(body.skills).toEqual([]);
  expect(body.mcpServers).toEqual([]);
  await app.close();
});

test("admin session detail — passes tenantId and sessionId to header query", async () => {
  const { app, capturedQueries } = await buildApp({
    isAdmin: true,
    rows: { header: [] }
  });
  await app.inject({
    method: "GET",
    url: `/admin/sessions/${VALID_UUID}`,
    headers: { "x-tenant-id": "tenant-x" }
  });
  const headerQuery = capturedQueries.find((q) => q.text.includes("FROM sessions s"));
  expect(headerQuery).toBeTruthy();
  // Assert the tenant + session id reach the query as bound values, without
  // pinning which positional placeholder ($1 vs $2) each lands in — order is
  // an implementation detail of the query builder, the membership is the
  // contract.
  expect(headerQuery!.values).toContain("tenant-x");
  expect(headerQuery!.values).toContain(VALID_UUID);
  await app.close();
});

test("admin session detail — pii findings non-array fall back to []", async () => {
  const { app } = await buildApp({
    isAdmin: true,
    rows: {
      header: [
        {
          session_id: VALID_UUID,
          user_id: "user-1",
          user_email: null,
          tenant_id: "tenant-a",
          session_name: "x",
          admin_status: "active",
          runtime_provider: "deep-agents",
          created_at: new Date("2026-04-20T10:00:00Z"),
          last_activity_at: new Date("2026-04-20T10:00:00Z"),
          message_count: 0,
          total_cost_usd: 0,
          total_tokens: 0
        }
      ],
      pii: [
        {
          scan_run_id: "s",
          subject_type: "message",
          subject_id: "m",
          source_user_id: null,
          mode: "detect",
          provider_type: null,
          provider_model: null,
          status: "completed",
          findings_json: { not: "an array" },
          summary_text: null,
          action_taken: null,
          error_message: null,
          created_at: new Date("2026-04-20T10:00:00Z"),
          completed_at: null
        }
      ]
    }
  });
  const res = await app.inject({ method: "GET", url: `/admin/sessions/${VALID_UUID}` });
  expect(res.statusCode).toBe(200);
  expect(res.json().piiRuns[0].findings).toEqual([]);
  await app.close();
});

test("admin session detail — maps each tool result row and fills unset text with empty strings", async () => {
  const { app } = await buildApp({
    isAdmin: true,
    rows: {
      header: [
        {
          session_id: VALID_UUID,
          user_id: "user-1",
          user_email: null,
          tenant_id: "tenant-a",
          session_name: "Tools",
          admin_status: "active",
          runtime_provider: "deep-agents",
          created_at: new Date("2026-04-20T10:00:00Z"),
          last_activity_at: new Date("2026-04-20T10:00:00Z"),
          message_count: 2,
          total_cost_usd: 0,
          total_tokens: 0
        }
      ],
      messageToolResults: [
        {
          tool_result_id: "tr-1",
          message_id: "m-1",
          kind: "command",
          title: "Run tests",
          status: "completed",
          server_name: null,
          tool_name: null,
          command_text: "pnpm test",
          input_text: null,
          cwd: "/home/user/workspace",
          output_text: "ok",
          exit_code: "0",
          duration_ms: 1250,
          message_status: "completed",
          created_at: new Date("2026-04-20T10:01:00Z")
        },
        {
          tool_result_id: "tr-2",
          message_id: "m-2",
          kind: "mcp",
          title: "Search",
          status: "failed",
          server_name: "notion",
          tool_name: "search",
          command_text: null,
          input_text: "{\"q\":\"plan\"}",
          cwd: null,
          output_text: null,
          exit_code: null,
          duration_ms: "not a number",
          created_at: "2026-04-20T10:02:00Z"
        }
      ]
    }
  });

  const res = await app.inject({ method: "GET", url: `/admin/sessions/${VALID_UUID}` });

  expect(res.statusCode).toBe(200);
  expect(res.json().messageToolResults).toEqual([
    {
      toolResultId: "tr-1", messageId: "m-1", messageStatus: "completed", kind: "command", title: "Run tests", status: "completed",
      serverName: "", toolName: "", commandText: "pnpm test", inputText: "", cwd: "/home/user/workspace",
      outputText: "ok", exitCode: 0, durationMs: 1250, createdAt: "2026-04-20T10:01:00.000Z"
    },
    {
      toolResultId: "tr-2", messageId: "m-2", messageStatus: null, kind: "mcp", title: "Search", status: "failed",
      serverName: "notion", toolName: "search", commandText: "", inputText: "{\"q\":\"plan\"}", cwd: "",
      // A value that is not a number reads as unknown rather than failing the response.
      outputText: "", exitCode: null, durationMs: null, createdAt: "2026-04-20T10:02:00.000Z"
    }
  ]);
  await app.close();
});

const HEADER_ROW = {
  session_id: VALID_UUID,
  user_id: "user-1",
  user_email: null,
  tenant_id: "tenant-a",
  session_name: "Long",
  admin_status: "active",
  runtime_provider: "deep-agents",
  created_at: new Date("2026-04-20T10:00:00Z"),
  last_activity_at: new Date("2026-04-20T10:00:00Z"),
  message_count: 500,
  total_cost_usd: 0,
  total_tokens: 0
};

const MESSAGE_ROW = {
  message_id: "m-1",
  role: "user",
  status: "completed",
  content_text: "hello",
  reasoning_content: "",
  plan_content: "",
  model_name: null,
  input_tokens: null,
  output_tokens: null,
  total_tokens: null,
  cost_usd: null,
  detail_json: {},
  created_at: new Date("2026-04-20T10:01:00Z")
};

test("admin session detail — a list with rows after its first page returns a cursor for that list only", async () => {
  const { app } = await buildApp({
    isAdmin: true,
    rows: { header: [HEADER_ROW], messages: [MESSAGE_ROW], moreAfter: { messages: true } }
  });
  const res = await app.inject({ method: "GET", url: `/admin/sessions/${VALID_UUID}` });
  expect(res.statusCode).toBe(200);
  const { nextCursors, messages } = res.json();
  expect(messages).toHaveLength(1);
  // The cursor holds the position of the last returned row, with microseconds.
  expect(JSON.parse(Buffer.from(nextCursors.messages, "base64url").toString("utf8"))).toEqual({
    createdAt: "2026-04-20T10:01:00.000001Z",
    id: "1"
  });
  expect(nextCursors.messageToolResults).toBeNull();
  expect(nextCursors.toolEvents).toBeNull();
  await app.close();
});

test("admin session detail — each list query asks for one page, not for all rows", async () => {
  const { app, capturedQueries } = await buildApp({ isAdmin: true, rows: { header: [HEADER_ROW] } });
  await app.inject({ method: "GET", url: `/admin/sessions/${VALID_UUID}?limit=25` });
  for (const table of ["messages t", "message_tool_results t", "tool_events t"]) {
    const query = capturedQueries.find((q) => q.text.includes(`FROM ${table}`));
    expect(query, table).toBeTruthy();
    expect(query!.text).toContain("LIMIT $3");
    // limit + 1 candidate rows, then the byte budget of one page.
    expect(query!.values).toEqual(["tenant-a", VALID_UUID, 26, 2_000_000]);
  }
  await app.close();
});

test("admin session detail — the header aggregate reads the messages of the session only", async () => {
  const { app, capturedQueries } = await buildApp({ isAdmin: true, rows: { header: [HEADER_ROW] } });
  await app.inject({ method: "GET", url: `/admin/sessions/${VALID_UUID}` });
  const header = capturedQueries.find((q) => q.text.includes("FROM sessions s"))!;
  expect(header.text).toContain("AND session_id = s.session_id");
  expect(header.text).not.toContain("GROUP BY session_id");
  await app.close();
});

const READ_HEADER_ROW = {
  session_id: VALID_UUID, user_id: "user-1", user_email: "alice@example.com", tenant_id: "tenant-a",
  project_id: null, session_status: "active", deleted_at: null,
  session_name: "Investigation", admin_status: "active", runtime_provider: "deep-agents",
  created_at: new Date("2026-04-20T10:00:00Z"), last_activity_at: new Date("2026-04-22T15:30:00Z"),
  message_count: 1, total_cost_usd: 0, total_tokens: 0
};

function auditWrites(captured: { text: string; values: unknown[] }[]) {
  return captured
    .filter((query) => query.text.includes("INSERT INTO audit_events"))
    .map((query) => ({
      sessionColumn: query.values[1],
      userId: query.values[2],
      type: query.values[4],
      payload: JSON.parse(String(query.values[5]))
    }));
}

test("admin session detail — writes one admin.session.viewed event before it reads the content", async () => {
  const { app, capturedQueries } = await buildApp({ isAdmin: true, rows: { header: [READ_HEADER_ROW] } });
  const res = await app.inject({
    method: "GET", url: `/admin/sessions/${VALID_UUID}`, headers: { "x-user-id": "admin-1", "user-agent": "vitest" }
  });
  expect(res.statusCode).toBe(200);
  expect(res.json().overview).toMatchObject({
    status: "active", trashed: false, trashedAt: null, projectId: null, projectName: null
  });
  expect(auditWrites(capturedQueries)).toEqual([{
    type: "admin.session.viewed",
    // The session id is in the payload, not in the session column: the event
    // is not in the audit list of the session and stays complete after purge.
    sessionColumn: null,
    userId: "admin-1",
    payload: {
      sessionId: VALID_UUID, actorUserId: "admin-1", ownerUserId: "user-1",
      projectId: null, part: "detail", after: null, trashed: false
    }
  }]);
  const order = capturedQueries.map((query) => query.text);
  expect(order.findIndex((text) => text.includes("INSERT INTO audit_events")))
    .toBeLessThan(order.findIndex((text) => text.includes("FROM messages t")));
  await app.close();
});

test("admin session detail — a session in Trash is readable, and the response and the event say that it is in Trash", async () => {
  const { app, capturedQueries } = await buildApp({
    isAdmin: true,
    rows: { header: [{
      ...READ_HEADER_ROW, project_id: "project-1", project_name: "Research",
      session_status: "deleted", deleted_at: new Date("2026-04-23T08:00:00Z")
    }] }
  });
  const res = await app.inject({ method: "GET", url: `/admin/sessions/${VALID_UUID}` });
  expect(res.statusCode).toBe(200);
  // `status` keeps its two values for an older frontend; `trashed` holds the Trash state.
  expect(res.json().overview).toMatchObject({ status: "active", trashed: true, trashedAt: "2026-04-23T08:00:00.000Z" });
  // The header names the project of a project session.
  expect(res.json().overview).toMatchObject({ projectId: "project-1", projectName: "Research" });
  expect(auditWrites(capturedQueries).map((event) => event.payload)).toEqual([
    expect.objectContaining({ projectId: "project-1", part: "detail", trashed: true })
  ]);
  await app.close();
});

test("admin session detail — an old Trash row with no stored time is in Trash with a null time", async () => {
  const { app } = await buildApp({
    isAdmin: true, rows: { header: [{ ...READ_HEADER_ROW, session_status: "deleted", deleted_at: null }] }
  });
  const res = await app.inject({ method: "GET", url: `/admin/sessions/${VALID_UUID}` });
  expect(res.json().overview).toMatchObject({ trashed: true, trashedAt: null });
  await app.close();
});

test("admin session detail — a session that does not exist writes no event", async () => {
  const { app, capturedQueries } = await buildApp({ isAdmin: true, rows: { header: [] } });
  const res = await app.inject({ method: "GET", url: `/admin/sessions/${VALID_UUID}` });
  expect(res.statusCode).toBe(404);
  expect(auditWrites(capturedQueries)).toEqual([]);
  await app.close();
});

test("admin session detail — fails with no content when the audit event cannot be written", async () => {
  const { app, capturedQueries } = await buildApp({
    isAdmin: true,
    rows: { header: [READ_HEADER_ROW], auditWriteFails: true, messages: [{ message_id: "m-1", content_text: "secret text" }] }
  });
  const res = await app.inject({ method: "GET", url: `/admin/sessions/${VALID_UUID}` });
  expect(res.statusCode).toBe(500);
  expect(res.body).not.toContain("secret text");
  expect(capturedQueries.some((query) => query.text.includes("INSERT INTO audit_events"))).toBe(true);
  expect(capturedQueries.some((query) => query.text.includes("FROM messages t"))).toBe(false);
  await app.close();
});
