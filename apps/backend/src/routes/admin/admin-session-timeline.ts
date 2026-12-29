// Paged reads of the three lists of an admin session detail that grow with
// the length of the session: messages, message tool results and tool events.
//
// The detail route (admin-session-detail.ts) returns the first page of each
// list and a cursor. The routes in this file return the next pages. A page
// ends at a row limit or at a byte budget, whichever comes first, because one
// tool result can hold megabytes of text: a row limit alone does not bound
// the response.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import {
  AdminSessionMessagesPageSchema,
  AdminSessionToolEventsPageSchema,
  AdminSessionToolResultsPageSchema
} from "@cogniplane/shared-types";
import type { PoolClient } from "pg";
import type { ZodType } from "zod";

import { withAdmin } from "../../lib/admin-guard.js";
import { withAdminAggregateScope } from "../../lib/db.js";
import { isoTimestamp, isUtcMicrosText, utcMicrosText } from "../../lib/db-mappers.js";
import { apiError, notFoundError } from "../../lib/http-errors.js";
import { parseRequestInput } from "../../lib/route-validation.js";
import { sessionIdParams } from "../../lib/route-schemas.js";
import { serialize } from "../../lib/serialize-response.js";
import { adminSessionTimelineQuerySchema } from "./admin-route-schemas.js";
import {
  findAdminSessionReadSubject,
  recordAdminSessionRead,
  type AdminSessionReadPart
} from "./admin-session-read-audit.js";

/**
 * Byte budget of one page. A page stops before the first row that starts at or
 * after this many bytes of text and JSON, counted as stored (the JSON response
 * adds escapes and field names). The last row of a page can start below the
 * budget and end above it, so a page holds at most the budget plus one row.
 */
export const ADMIN_SESSION_TIMELINE_PAGE_MAX_BYTES = 2_000_000;

export type AdminSessionDetailMessage = {
  messageId: string;
  role: string;
  status: string;
  contentText: string;
  reasoningContent: string;
  planContent: string;
  modelName: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  costUsd: number | null;
  detailJson: unknown;
  createdAt: string;
};

export type AdminSessionDetailToolEvent = {
  toolCallId: string;
  messageId: string | null;
  approvalId: string | null;
  kind: string;
  title: string;
  phase: string;
  status: string;
  durationMs: number | null;
  payload: unknown;
  createdAt: string;
};

export type AdminSessionDetailMessageToolResult = {
  toolResultId: string;
  messageId: string;
  messageStatus: string | null;
  kind: string;
  title: string;
  status: string;
  serverName: string;
  toolName: string;
  commandText: string;
  inputText: string;
  cwd: string;
  outputText: string;
  exitCode: number | null;
  durationMs: number | null;
  createdAt: string;
};

export type AdminSessionTimelinePage<T> = {
  items: T[];
  nextCursor: string | null;
};

type TimelineRow = Record<string, unknown>;
type TimelineClient = Pick<PoolClient, "query">;

export function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return isoTimestamp(value);
}

export function toNumberOrNull(value: unknown): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function toJson(value: unknown): unknown {
  if (value == null) return null;
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}

/** Position after the last row of a page: its time and its row id. */
export type TimelineCursor = {
  /** UTC text with microseconds. A JS Date would drop the microseconds. */
  createdAt: string;
  /** The bigint `id` column, as decimal text. */
  id: string;
};

// A cursor is client input that goes into `$n::timestamptz` and `$n::bigint`.
// A value that JavaScript accepts and PostgreSQL refuses would fail the query
// with a 500, so the check accepts only the text that this file writes.
const CURSOR_ID_PATTERN = /^\d{1,19}$/;
const MAX_BIGINT = 9223372036854775807n;

export function encodeTimelineCursor(cursor: TimelineCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeTimelineCursor(raw: string): TimelineCursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<TimelineCursor> | null;
    if (
      !parsed ||
      !isUtcMicrosText(parsed.createdAt) ||
      typeof parsed.id !== "string" ||
      !CURSOR_ID_PATTERN.test(parsed.id) ||
      BigInt(parsed.id) > MAX_BIGINT
    ) {
      return null;
    }
    return { createdAt: parsed.createdAt, id: parsed.id };
  } catch {
    return null;
  }
}

type TimelineSpec<T> = {
  /** A table with `tenant_id`, `session_id`, `created_at` and a bigint `id`. */
  table: "messages" | "message_tool_results" | "tool_events";
  /** Select list of the row, on the alias `t`. */
  columns: string;
  /**
   * SQL for the bytes of text and JSON of the row, on the alias `page`: the
   * rows that the row limit kept. See readTimelinePage for the reason.
   */
  rowBytes: string;
  map: (row: TimelineRow) => T;
};

const MESSAGES: TimelineSpec<AdminSessionDetailMessage> = {
  table: "messages",
  columns: `
    t.message_id, t.role, t.status, t.content_text, t.reasoning_content,
    t.plan_content, t.model_name, t.input_tokens, t.output_tokens,
    t.total_tokens, t.cost_usd, t.detail_json`,
  rowBytes: `
    octet_length(page.content_text) + octet_length(page.reasoning_content)
    + octet_length(page.plan_content) + octet_length(page.detail_json::text)`,
  map: (row) => ({
    messageId: String(row.message_id),
    role: String(row.role),
    status: String(row.status),
    contentText: String(row.content_text ?? ""),
    reasoningContent: String(row.reasoning_content ?? ""),
    planContent: String(row.plan_content ?? ""),
    modelName: row.model_name == null ? null : String(row.model_name),
    inputTokens: toNumberOrNull(row.input_tokens),
    outputTokens: toNumberOrNull(row.output_tokens),
    totalTokens: toNumberOrNull(row.total_tokens),
    costUsd: toNumberOrNull(row.cost_usd),
    detailJson: toJson(row.detail_json),
    createdAt: toIso(row.created_at)
  })
};

const MESSAGE_TOOL_RESULTS: TimelineSpec<AdminSessionDetailMessageToolResult> = {
  table: "message_tool_results",
  // The message status comes with the row: the client pages tool results
  // apart from messages, so it cannot look the status up in its own list.
  columns: `
    t.tool_result_id, t.message_id, t.kind, t.title, t.status,
    t.server_name, t.tool_name, t.command_text, t.input_text, t.cwd,
    t.output_text, t.exit_code, t.duration_ms,
    (
      SELECT m.status FROM messages m
      WHERE m.tenant_id = t.tenant_id AND m.message_id = t.message_id
    ) AS message_status`,
  rowBytes: `
    octet_length(page.command_text) + octet_length(page.input_text)
    + octet_length(page.output_text)`,
  map: (row) => ({
    toolResultId: String(row.tool_result_id),
    messageId: String(row.message_id),
    messageStatus: row.message_status == null ? null : String(row.message_status),
    kind: String(row.kind),
    title: String(row.title),
    status: String(row.status),
    serverName: String(row.server_name ?? ""),
    toolName: String(row.tool_name ?? ""),
    commandText: String(row.command_text ?? ""),
    inputText: String(row.input_text ?? ""),
    cwd: String(row.cwd ?? ""),
    outputText: String(row.output_text ?? ""),
    exitCode: toNumberOrNull(row.exit_code),
    durationMs: toNumberOrNull(row.duration_ms),
    createdAt: toIso(row.created_at)
  })
};

const TOOL_EVENTS: TimelineSpec<AdminSessionDetailToolEvent> = {
  table: "tool_events",
  columns: `
    t.tool_call_id, t.message_id, t.approval_id, t.kind, t.title, t.phase,
    t.status, t.duration_ms, t.payload`,
  rowBytes: "octet_length(page.payload::text)",
  map: (row) => ({
    toolCallId: String(row.tool_call_id),
    messageId: row.message_id == null ? null : String(row.message_id),
    approvalId: row.approval_id == null ? null : String(row.approval_id),
    kind: String(row.kind),
    title: String(row.title),
    phase: String(row.phase),
    status: String(row.status),
    durationMs: toNumberOrNull(row.duration_ms),
    payload: toJson(row.payload),
    createdAt: toIso(row.created_at)
  })
};

export type TimelinePageRequest = {
  tenantId: string;
  sessionId: string;
  cursor: TimelineCursor | null;
  limit: number;
};

/**
 * One page of a session list, oldest row first.
 *
 * The inner query takes `limit + 1` rows after the cursor, in (created_at, id)
 * order. The middle query adds the bytes of the rows before each row. The
 * outer query keeps the rows that start below the byte budget. The first row
 * starts at zero, so each page returns one row or more and paging always
 * moves forward. `candidate_count` tells whether rows stay after the page.
 *
 * The middle query computes the row bytes, not the inner one. Without an index
 * in (created_at, id) order (tool results, tool events), PostgreSQL sorts all
 * rows of the session below the LIMIT. A size expression there would read and
 * serialize the JSON payload of each of those rows, not only of the page.
 */
async function readTimelinePage<T>(
  client: TimelineClient,
  spec: TimelineSpec<T>,
  request: TimelinePageRequest
): Promise<AdminSessionTimelinePage<T>> {
  const params: unknown[] = [
    request.tenantId,
    request.sessionId,
    request.limit + 1,
    ADMIN_SESSION_TIMELINE_PAGE_MAX_BYTES
  ];
  let afterCursor = "";
  if (request.cursor) {
    params.push(request.cursor.createdAt, request.cursor.id);
    afterCursor = "AND (t.created_at, t.id) > ($5::timestamptz, $6::bigint)";
  }

  const result = await client.query<TimelineRow>(
    `
      SELECT sized.*
      FROM (
        SELECT
          page.*,
          COUNT(*) OVER () AS candidate_count,
          COALESCE(SUM((${spec.rowBytes})::bigint) OVER (
            ORDER BY page.created_at ASC, page.id ASC
            ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
          ), 0) AS bytes_before
        FROM (
          SELECT
            t.id,
            t.created_at,
            ${utcMicrosText("t.created_at")} AS cursor_created_at,
            ${spec.columns}
          FROM ${spec.table} t
          WHERE t.tenant_id = $1
            AND t.session_id = $2
            ${afterCursor}
          ORDER BY t.created_at ASC, t.id ASC
          LIMIT $3
        ) page
      ) sized
      WHERE sized.bytes_before < $4
      ORDER BY sized.created_at ASC, sized.id ASC
    `,
    params
  );

  const pageRows = result.rows.slice(0, request.limit);
  const candidateCount = Number(result.rows[0]?.candidate_count ?? 0);
  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor =
    lastRow && candidateCount > pageRows.length
      ? encodeTimelineCursor({ createdAt: String(lastRow.cursor_created_at), id: String(lastRow.id) })
      : null;
  return { items: pageRows.map(spec.map), nextCursor };
}

export function readSessionMessagesPage(client: TimelineClient, request: TimelinePageRequest) {
  return readTimelinePage(client, MESSAGES, request);
}

export function readSessionToolResultsPage(client: TimelineClient, request: TimelinePageRequest) {
  return readTimelinePage(client, MESSAGE_TOOL_RESULTS, request);
}

export function readSessionToolEventsPage(client: TimelineClient, request: TimelinePageRequest) {
  return readTimelinePage(client, TOOL_EVENTS, request);
}

/** The handler of one page route. Each route differs in its reader, its schema and its audit part only. */
function timelineHandler<T>(
  app: FastifyInstance,
  part: AdminSessionReadPart,
  schema: ZodType<AdminSessionTimelinePage<T>>,
  readPage: (client: TimelineClient, request: TimelinePageRequest) => Promise<AdminSessionTimelinePage<T>>
) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const params = parseRequestInput(reply, sessionIdParams, request.params);
    if (!params.ok) return params.response;
    const query = parseRequestInput(reply, adminSessionTimelineQuerySchema, request.query);
    if (!query.ok) return query.response;

    const cursor = query.value.cursor ? decodeTimelineCursor(query.value.cursor) : null;
    if (query.value.cursor && !cursor) {
      reply.code(400);
      return apiError("invalid_cursor", "The pagination cursor is malformed.");
    }

    const { sessionId } = params.value;
    const { tenantId } = request.auth;
    const page = await withAdminAggregateScope(app.db, tenantId, async (client) => {
      // The same rule as the detail route: a session of the tenant, found by
      // id, also when it is in Trash. A page of a session that does not exist
      // is a 404, not an empty list.
      const subject = await findAdminSessionReadSubject(client, tenantId, sessionId,request.auth.userId);
      if (!subject) return null;
      // Each page is a read of the transcript, so each page has its event
      // (admin-session-read-audit.ts).
      await recordAdminSessionRead(client, request, part, subject, cursor);
      return readPage(client, { tenantId, sessionId, cursor, limit: query.value.limit });
    });

    if (!page) {
      reply.code(404);
      return notFoundError("session_not_found");
    }
    return serialize(schema, page);
  };
}

// Each path is a literal in an `app.get(..., withAdmin(...))` call, so that
// scripts/generate-route-index.ts lists the route and its guard.
export async function registerAdminSessionTimelineRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/admin/sessions/:sessionId/messages",
    withAdmin(app, timelineHandler(app, "messages", AdminSessionMessagesPageSchema, readSessionMessagesPage))
  );
  app.get(
    "/admin/sessions/:sessionId/tool-results",
    withAdmin(app, timelineHandler(app, "tool_results", AdminSessionToolResultsPageSchema, readSessionToolResultsPage))
  );
  app.get(
    "/admin/sessions/:sessionId/tool-events",
    withAdmin(app, timelineHandler(app, "tool_events", AdminSessionToolEventsPageSchema, readSessionToolEventsPage))
  );
}
