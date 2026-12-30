import { sessionContentReadAccessSql } from "./session-access.js";
import { McpAppCallSchema, ProjectInstructionsSnapshotSchema, TurnStopReasonSchema, type McpAppCall, type ProjectInstructionsSnapshot, type TurnStopReason, type UiResource } from "@cogniplane/shared-types";

import { type Pool, withTenantScope } from "../lib/db.js";
import type { PoolClient } from "pg";
import { uuidv7 } from "../lib/uuid.js";
import { isoTimestamp } from "../lib/db-mappers.js";
import { redactAppData, redactSecrets } from "../lib/redact-secrets.js";

export type ToolResultRecord = {
  id: number;
  toolResultId: string;
  messageId: string;
  sessionId: string;
  userId: string;
  kind: "command" | "mcp";
  title: string;
  status: "in_progress" | "completed" | "failed" | "declined";
  command: string | null;
  cwd: string | null;
  server: string | null;
  toolName: string | null;
  input: string;
  output: string;
  exitCode: number | null;
  durationMs: number | null;
  // Character length of the assistant text accumulated when this tool call
  // started — lets a reload interleave the card back into the right spot in the
  // turn's text. Null on legacy rows.
  textOffset: number | null;
  // Legacy inline resources from retained rows. New writes never set them.
  uiResources?: UiResource[];
  mcpApp?: McpAppCall;
  createdAt: string;
  updatedAt: string;
};

export type TokenUsageRecord = {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
};

export type MessageFeedbackRating = "thumbs_up" | "thumbs_down";

export type MessageDetail = {
  durationMs?: number;
  [key: string]: unknown;
};

// A reasoning burst positioned by its `offset` (assistant-text length when it
// started). The canonical persisted shape; AguiTurnAccumulator.reasoningSegments()
// produces structurally-identical values.
export type ReasoningSegmentRecord = {
  offset: number;
  text: string;
};

// jsonb → node-pg parses it to a value; keep only well-formed {offset,text}
// entries so a malformed row degrades to the single-block fallback, never a crash.
function mapReasoningSegments(value: unknown): ReasoningSegmentRecord[] | null {
  if (!Array.isArray(value)) return null;
  const segments = value.filter(
    (entry): entry is ReasoningSegmentRecord =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as { offset?: unknown }).offset === "number" &&
      typeof (entry as { text?: unknown }).text === "string"
  );
  return segments.length > 0 ? segments : null;
}

export type MessageRecord = {
  id: number;
  messageId: string;
  sessionId: string;
  userId: string;
  role: "user" | "assistant" | "system";
  status: "pending" | "streaming" | "completed" | "error" | "interrupted";
  content: string;
  reasoningContent: string;
  // Reasoning bursts positioned by their offset into the assistant text, for
  // reload interleaving (AG-UI turns). Null on legacy rows. `reasoningContent`
  // is the flat copy that the admin replay shows. Chat history reads
  // `reasoningSegments`.
  reasoningSegments: ReasoningSegmentRecord[] | null;
  planContent: string;
  tokenUsage: TokenUsageRecord | null;
  modelName: string | null;
  costUsd: number | null;
  feedbackRating: MessageFeedbackRating | null;
  durationMs?: number | null;
  /** Why the backend stopped an interrupted turn, when it did. */
  stopReason?: TurnStopReason | null;
  projectInstructions?: ProjectInstructionsSnapshot | null;
  detail: MessageDetail;
  toolResults: ToolResultRecord[];
  createdAt: string;
  updatedAt: string;
};

function mapToolResult(row: Record<string, unknown>): ToolResultRecord {
  const mcpApp = McpAppCallSchema.safeParse(row.mcp_app);
  return {
    id: Number(row.id),
    toolResultId: String(row.tool_result_id),
    messageId: String(row.message_id),
    sessionId: String(row.session_id),
    userId: String(row.user_id),
    kind: row.kind === "mcp" ? "mcp" : "command",
    title: String(row.title ?? ""),
    status:
      row.status === "completed" ||
      row.status === "failed" ||
      row.status === "declined"
        ? row.status
        : "in_progress",
    command: row.command_text ? String(row.command_text) : null,
    cwd: row.cwd ? String(row.cwd) : null,
    server: row.server_name ? String(row.server_name) : null,
    toolName: row.tool_name ? String(row.tool_name) : null,
    input: String(row.input_text ?? ""),
    output: String(row.output_text ?? ""),
    exitCode: row.exit_code == null ? null : Number(row.exit_code),
    durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
    textOffset: row.text_offset == null ? null : Number(row.text_offset),
    // jsonb → node-pg hands back a parsed array; keep only well-formed arrays.
    ...(Array.isArray(row.ui_resources) ? { uiResources: row.ui_resources as UiResource[] } : {}),
    ...(mcpApp.success ? { mcpApp: mcpApp.data } : {}),
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at)
  };
}

function mapTokenUsage(row: Record<string, unknown>): TokenUsageRecord | null {
  if (row.total_tokens == null) {
    return null;
  }
  return {
    inputTokens: Number(row.input_tokens ?? 0),
    cachedInputTokens: Number(row.cached_input_tokens ?? 0),
    outputTokens: Number(row.output_tokens ?? 0),
    reasoningOutputTokens: Number(row.reasoning_output_tokens ?? 0),
    totalTokens: Number(row.total_tokens)
  };
}

function mapDetail(raw: unknown): MessageDetail {
  if (!raw || typeof raw !== "object") return {};
  return raw as MessageDetail;
}

function validDuration(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function mapMessage(row: Record<string, unknown>): Omit<MessageRecord, "toolResults"> {
  // Expose measured duration and the stop reason only through the validated top-level fields.
  const { durationMs, stopReason, projectInstructions, interruptedBySweep: _sweep, ...detail } = mapDetail(row.detail_json);
  const reason = TurnStopReasonSchema.safeParse(stopReason);
  const snapshot = ProjectInstructionsSnapshotSchema.safeParse(projectInstructions);
  return {
    id: Number(row.id),
    messageId: String(row.message_id),
    sessionId: String(row.session_id),
    userId: String(row.user_id),
    role:
      row.role === "assistant" || row.role === "system"
        ? row.role
        : "user",
    status:
      row.status === "pending" ||
      row.status === "streaming" ||
      row.status === "error" ||
      row.status === "interrupted"
        ? row.status
        : "completed",
    content: String(row.content_text ?? ""),
    reasoningContent: String(row.reasoning_content ?? ""),
    reasoningSegments: mapReasoningSegments(row.reasoning_segments),
    planContent: String(row.plan_content ?? ""),
    tokenUsage: mapTokenUsage(row),
    modelName: row.model_name != null ? String(row.model_name) : null,
    costUsd: row.cost_usd != null ? Number(row.cost_usd) : null,
    feedbackRating:
      row.feedback_rating === "thumbs_up" || row.feedback_rating === "thumbs_down"
        ? row.feedback_rating
        : null,
    durationMs: validDuration(durationMs),
    stopReason: row.status === "interrupted" && reason.success ? reason.data : null,
    projectInstructions: snapshot.success ? snapshot.data : null,
    detail,
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at)
  };
}

export type CreateMessageInput = {
  tenantId: string;
  sessionId: string;
  userId: string;
  role: "user" | "assistant" | "system";
  status: "pending" | "streaming" | "completed" | "error" | "interrupted";
  content: string;
  detail?: MessageDetail;
};

export type UpsertToolResultInput = {
  tenantId: string;
  toolResultId: string;
  messageId: string;
  sessionId: string;
  userId: string;
  kind: "command" | "mcp";
  title: string;
  status: ToolResultRecord["status"];
  command: string | null;
  cwd: string | null;
  server: string | null;
  toolName: string | null;
  input: string;
  output: string;
  exitCode: number | null;
  durationMs: number | null;
  textOffset: number;
  mcpApp?: McpAppCall;
};

/**
 * Append a truncation marker to tool input/output that the LIST projection cut
 * short (see LIST_TOOL_TEXT_MAX_CHARS). Without the marker a clipped tool result
 * is indistinguishable from a genuinely short one, which would mislead both the
 * reader and any model fed this transcript. The pre-truncation lengths come from
 * the query's `length()` columns.
 */
function markTruncatedToolText(
  record: ToolResultRecord,
  row: Record<string, unknown>,
  maxChars: number
): ToolResultRecord {
  const mark = (value: string, fullLength: unknown): string => {
    const total = typeof fullLength === "number" ? fullLength : Number(fullLength);
    if (!Number.isFinite(total) || total <= maxChars) return value;
    return `${value}\n\n[… truncated ${total - maxChars} characters; open the tool result for the full output]`;
  };

  return {
    ...record,
    input: mark(record.input, row.input_text_length),
    output: mark(record.output, row.output_text_length)
  };
}

function groupToolResults(toolResults: ToolResultRecord[]): Map<string, ToolResultRecord[]> {
  const grouped = new Map<string, ToolResultRecord[]>();

  for (const toolResult of toolResults) {
    const current = grouped.get(toolResult.messageId);
    if (current) {
      current.push(toolResult);
      continue;
    }

    grouped.set(toolResult.messageId, [toolResult]);
  }

  return grouped;
}

/**
 * Postgres text columns reject NUL bytes (error 22021, "invalid byte sequence
 * for encoding UTF8: 0x00"). Tool output/input and model text are untrusted —
 * a tool surfacing binary content must degrade to a replacement character at
 * the persistence boundary, not fail the whole turn. Applied centrally here so
 * every runtime provider is covered.
 */
function stripNulBytes(value: string): string {
  return value.includes("\u0000") ? value.replaceAll("\u0000", "\uFFFD") : value;
}

/** DB columns are NOT NULL; coerce missing values to empty string. */
function ensureNonNullText(value: string | null | undefined): string {
  return stripNulBytes(value ?? "");
}

// Persisted-text caps. Tool output in particular comes from an untrusted source
// — a misbehaving or malicious tool can emit GB-scale stdout — and is stored in
// full, so an upper bound on what reaches the DB is the only thing protecting
// storage and later read/serialize cost. Assistant content/reasoning/plan are
// model-produced and effectively bounded by context, but capped here too as
// defense in depth. These are storage limits, not correctness limits: we keep
// the head of the text (where the signal usually is) and append a marker.
export const MAX_TOOL_RESULT_TEXT_LENGTH = 1_000_000;
export const MAX_MESSAGE_CONTENT_LENGTH = 1_000_000;

// READ-side caps for listBySession. The storage caps above bound one row; these
// bound a whole *response*, which is a different exposure: a transcript is
// re-read in full on every session switch and after every turn (the frontend
// refetches), and `read_skill_corpus` loads up to 200 transcripts in one tool
// call. Without these, a session with a few hundred 1 MB tool results
// serializes hundreds of MB into a single JSON body.
//
// - MESSAGE_LIST_DEFAULT_LIMIT keeps the NEWEST N messages (a transcript is read
//   from the bottom). `hasMore` tells the caller older turns were withheld.
// - LIST_TOOL_TEXT_MAX_CHARS truncates tool input/output in the LIST projection
//   only. This is the dominant term by far, and no list consumer renders full
//   tool text: the chat UI shows the card, and the admin tools tab reads through
//   its own detail query. Truncation is marked so it never reads as real output.
export const MESSAGE_LIST_DEFAULT_LIMIT = 500;
export const LIST_TOOL_TEXT_MAX_CHARS = 32_000;

export type ListBySessionOptions = {
  /** Max messages returned, newest-first-selected then re-ordered ascending. */
  limit?: number | null;
  /** Per-field cap on tool input/output text in this projection. */
  toolTextMaxChars?: number;
  sinceMessageId?: string;
};

export type ListBySessionResult = {
  messages: MessageRecord[];
  /** True when older messages exist beyond `limit` and were withheld. */
  hasMore: boolean;
};

// Single source of truth for the columns returned by message and tool-result
// mutations — keeps the RETURNING clauses (and the shape mapMessage /
// mapToolResult expect) in sync across the create/update/upsert/append queries.
const MESSAGE_RETURNING_COLUMNS = `id, message_id, session_id, user_id, role, status, content_text,
                    reasoning_content, reasoning_segments, plan_content,
                    input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens, total_tokens,
                    model_name, cost_usd, feedback_rating,
                    detail_json,
                    created_at, updated_at`;

const TOOL_RESULT_RETURNING_COLUMNS = `id,
          tool_result_id,
          message_id,
          session_id,
          user_id,
          kind,
          title,
          status,
          command_text,
          cwd,
          server_name,
          tool_name,
          input_text,
          output_text,
          exit_code,
          duration_ms,
          text_offset,
          ui_resources,
          mcp_app,
          created_at,
          updated_at`;

// MCP App input and results are untrusted tool data, so they get the same
// persistence-boundary treatment as input/output tool text:
//   - `redactAppData` strips credentials from nested strings and secret-named
//     keys so they aren't stored and replayed on reload.
//   - NUL bytes are neutralized: Postgres jsonb REJECTS a serialized NUL escape,
//     which would fail the whole turn. stripNulBytes runs on each string VALUE
//     via the stringify replacer (not against the serialized JSON) so only a
//     real NUL char is rewritten to U+FFFD — a result that legitimately
//     contains the literal text backslash-u-0000 is left intact.
// Finally the call is dropped whole if it blows past the tool-text cap so a
// hostile server can't balloon a row. Returns null for the common no-app case.
export const MAX_MCP_APP_JSON_LENGTH = MAX_TOOL_RESULT_TEXT_LENGTH;
function serializeMcpApp(mcpApp: McpAppCall | undefined): string | null {
  if (!mcpApp) return null;
  if (redactSecrets(mcpApp.resourceUri) !== mcpApp.resourceUri) return null;
  const json = JSON.stringify(redactAppData(mcpApp), (_key, value) =>
    typeof value === "string" ? stripNulBytes(value) : value
  );
  return json.length > MAX_MCP_APP_JSON_LENGTH ? null : json;
}

function truncateForStorage(value: string, max: number): string {
  const clean = stripNulBytes(value);
  if (clean.length <= max) {
    return clean;
  }
  const marker = `\n\n[… truncated ${clean.length - max} characters for storage]`;
  return clean.slice(0, max) + marker;
}

export class MessageStore {
  constructor(private readonly db: Pool) {}

  async getMcpAppCall(tenantId: string, sessionId: string, toolCallId: string): Promise<{
    app: McpAppCall;
    serverId: string;
    toolName: string;
    input: string;
  } | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const result = await client.query(
        `SELECT mcp_app, message_id, user_id, server_name, tool_name, input_text FROM message_tool_results
         WHERE tenant_id = $1 AND session_id = $2 AND tool_result_id = $3
           AND kind = 'mcp' AND status = 'completed' LIMIT 1`,
        [tenantId, sessionId, toolCallId]
      );
      const row = result.rows[0];
      const app = McpAppCallSchema.safeParse(row?.mcp_app);
      if (!app.success || typeof row?.server_name !== "string" || typeof row.tool_name !== "string") return null;
      if (!app.data.sourceHash) {
        // Older calls stored the connector hash only in the turn's tool context.
        const contexts = await client.query(
          `SELECT metadata->'mcpServerSources' AS sources FROM tool_execution_contexts
           WHERE tenant_id=$1 AND session_id=$2 AND message_id=$3 AND user_id=$4 LIMIT 2`,
          [tenantId, sessionId, row.message_id, row.user_id]);
        const sources = contexts.rows.length === 1 ? contexts.rows[0].sources : null;
        const matches = Array.isArray(sources) ? sources.filter(source => source?.id === row.server_name) : [];
        if (matches.length === 1 && typeof matches[0].hash === "string") app.data.sourceHash = matches[0].hash;
      }
      return { app: app.data, serverId: row.server_name, toolName: row.tool_name, input: String(row.input_text ?? "{}") };
    });
  }

  async getOwned(tenantId: string, messageId: string, userId: string): Promise<MessageRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const messageRows = await client.query(
        `
          SELECT id, message_id, session_id, user_id, role, status, content_text,
                 reasoning_content, reasoning_segments, plan_content,
                 input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens, total_tokens,
                 model_name, cost_usd, feedback_rating,
                 detail_json,
                 created_at, updated_at
          FROM messages
          WHERE tenant_id = $1 AND message_id = $2 AND user_id = $3
          LIMIT 1
`,
        [tenantId, messageId, userId]
      );

      return messageRows.rows[0]
        ? {
            ...mapMessage(messageRows.rows[0]),
            toolResults: []
          }
        : null;
    });
  }

  /**
   * Read a session transcript, bounded on both axes by default. Callers that
   * need the complete durable transcript can pass `limit: null`. See
   * MESSAGE_LIST_DEFAULT_LIMIT / LIST_TOOL_TEXT_MAX_CHARS for why a read cap is
   * needed on top of the write caps.
   *
   * Selection is newest-first (`ORDER BY ... DESC LIMIT n+1`) then re-ordered
   * ascending for the caller, so a truncated transcript keeps the tail the user
   * is actually looking at. `n+1` is fetched to detect `hasMore` without a
   * second COUNT query.
   *
   * The tool-result query is scoped to the returned message ids rather than the
   * whole session, so capping the messages also caps the tool rows. That makes
   * it dependent on the first query, hence sequential — no loss, since
   * node-postgres serializes queries on a single pooled client anyway.
   */
  async listBySession(
    tenantId: string,
    sessionId: string,
    userId: string,
    options: ListBySessionOptions = {}
  ): Promise<ListBySessionResult> {
    const limit = options.limit === null
      ? null
      : Math.max(1, Math.trunc(options.limit ?? MESSAGE_LIST_DEFAULT_LIMIT));
    const toolTextMaxChars = Math.max(
      1,
      Math.trunc(options.toolTextMaxChars ?? LIST_TOOL_TEXT_MAX_CHARS)
    );

    return withTenantScope(this.db, tenantId, async (client) => {
      const params: (string | number)[] = [tenantId, sessionId, userId];
      const sinceClause = options.sinceMessageId
        ? `AND (created_at, id) >= (
             SELECT anchor.created_at, anchor.id FROM messages anchor
             WHERE anchor.tenant_id = $1 AND anchor.session_id = $2 AND anchor.message_id = $4
           )`
        : "";
      if (options.sinceMessageId) params.push(options.sinceMessageId);
      if (limit != null) params.push(limit + 1);
      const messageResult = await client.query(
        `
            SELECT id, message_id, session_id, user_id, role, status, content_text,
                   reasoning_content, reasoning_segments, plan_content,
                   input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens, total_tokens,
                   model_name, cost_usd, feedback_rating,
                   detail_json,
                   created_at, updated_at
            FROM messages
            WHERE tenant_id = $1 AND session_id = $2 AND ${sessionContentReadAccessSql("messages", "$3")}
              AND COALESCE(detail_json->>'kind', '') <> 'session_titling'
              ${sinceClause}
            ORDER BY created_at DESC, id DESC
            ${limit == null ? "" : `LIMIT $${params.length}`}
          `,
        params
      );

      // The +1 probe row proves older messages exist; drop it before mapping.
      const hasMore = limit != null && messageResult.rows.length > limit;
      const pageRows = hasMore ? messageResult.rows.slice(0, limit) : messageResult.rows;
      // Selected newest-first above; the caller wants chronological order.
      pageRows.reverse();
      const messageIds = pageRows.map((row) => row.message_id as string);

      // No messages → no tool results to fetch. Skip the round-trip (also keeps
      // `= ANY($4)` off an empty array).
      const toolRows = messageIds.length
        ? (
            await client.query(
              `
            SELECT
              id,
              tool_result_id,
              message_id,
              session_id,
              user_id,
              kind,
              title,
              status,
              command_text,
              cwd,
              server_name,
              tool_name,
              -- Truncated in SQL so the oversized bytes never leave Postgres.
              -- length() is computed pre-truncation to build an honest marker.
              left(input_text, $4) AS input_text,
              length(input_text) AS input_text_length,
              left(output_text, $4) AS output_text,
              length(output_text) AS output_text_length,
              exit_code,
              duration_ms,
              text_offset,
              ui_resources,
              mcp_app,
              created_at,
              updated_at
            FROM message_tool_results
            WHERE tenant_id = $1 AND session_id = $2 AND ${sessionContentReadAccessSql("message_tool_results", "$3")}
              AND message_id = ANY($5::text[])
            ORDER BY created_at ASC, id ASC
          `,
              [tenantId, sessionId, userId, toolTextMaxChars, messageIds]
            )
          ).rows
        : [];

      const grouped = groupToolResults(
        toolRows.map((row) => markTruncatedToolText(mapToolResult(row), row, toolTextMaxChars))
      );

      return {
        messages: pageRows.map((row) => {
          const message = mapMessage(row);
          return {
            ...message,
            toolResults: grouped.get(message.messageId) ?? []
          };
        }),
        hasMore
      };
    });
  }

  async create(input: CreateMessageInput): Promise<MessageRecord> {
    const messageId = uuidv7();
    return withTenantScope(this.db, input.tenantId, async (client) => {
      const insertedMessage = await client.query(
        `
          INSERT INTO messages (message_id, tenant_id, session_id, user_id, role, status, content_text, detail_json)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
          RETURNING ${MESSAGE_RETURNING_COLUMNS}
        `,
        [
          messageId,
          input.tenantId,
          input.sessionId,
          input.userId,
          input.role,
          input.status,
          truncateForStorage(input.content, MAX_MESSAGE_CONTENT_LENGTH),
          JSON.stringify(input.detail ?? {})
        ]
      );

      return {
        ...mapMessage(insertedMessage.rows[0]),
        toolResults: []
      };
    });
  }

  /**
   * Inserts an assistant row that the Pi Durable runtime recovered, with its
   * token usage, in the caller's transaction. The caller takes the session's
   * publication lock (`PostgresDurableStorage.publish`) and records the row in
   * the same transaction, so a retry cannot insert it twice.
   */
  static async insertRecoveredAssistantInTransaction(
    client: PoolClient,
    input: Omit<CreateMessageInput, "role"> & {
      usage: TokenUsageRecord | null;
      modelName: string | null;
      costUsd: number | null;
    }
  ): Promise<string> {
    const usage = input.usage && input.usage.totalTokens > 0 ? input.usage : null;
    const messageId = uuidv7();
    await client.query(
      `
        INSERT INTO messages (
          message_id, tenant_id, session_id, user_id, role, status, content_text, detail_json,
          input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens, total_tokens,
          model_name, cost_usd
        )
        VALUES ($1, $2, $3, $4, 'assistant', $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14)
      `,
      [
        messageId,
        input.tenantId,
        input.sessionId,
        input.userId,
        input.status,
        truncateForStorage(redactSecrets(input.content), MAX_MESSAGE_CONTENT_LENGTH),
        JSON.stringify(input.detail ?? {}),
        usage?.inputTokens ?? null,
        usage?.cachedInputTokens ?? null,
        usage?.outputTokens ?? null,
        usage?.reasoningOutputTokens ?? null,
        usage?.totalTokens ?? null,
        usage ? input.modelName : null,
        usage ? input.costUsd : null
      ]
    );
    return messageId;
  }

  /**
   * Complete an open Pi reply, including one that cleanup mistook for an
   * abandoned turn. Preserve intentional interruptions and saved outcomes.
   */
  static async completeAssistantInTransaction(
    client: PoolClient,
    input: {
      tenantId: string;
      sessionId: string;
      messageId: string;
      userId: string;
      status: "completed" | "error";
      content: string;
      detail: Record<string, unknown>;
    }
  ): Promise<"saved" | "terminal" | "missing"> {
    const updated = await client.query(
      `
        UPDATE messages
        SET status = $4, content_text = $5, updated_at = NOW(),
            detail_json = (COALESCE(detail_json, '{}'::jsonb) - 'interruptedBySweep') || $6::jsonb
        WHERE tenant_id = $1 AND message_id = $2 AND user_id = $3 AND session_id = $7
          AND role = 'assistant' AND (status IN ('pending', 'streaming') OR
            (status = 'interrupted' AND detail_json @> '{"interruptedBySweep":true}'::jsonb))
      `,
      [
        input.tenantId,
        input.messageId,
        input.userId,
        input.status,
        truncateForStorage(redactSecrets(input.content), MAX_MESSAGE_CONTENT_LENGTH),
        JSON.stringify(input.detail),
        input.sessionId
      ]
    );
    if (!updated.rowCount) {
      const row = await client.query(
        `SELECT 1 FROM messages WHERE tenant_id=$1 AND message_id=$2 AND user_id=$3
         AND session_id=$4 AND role='assistant'`,
        [input.tenantId, input.messageId, input.userId, input.sessionId]
      );
      return row.rowCount ? "terminal" : "missing";
    }
    await client.query(
      `UPDATE message_tool_results SET status = 'failed', updated_at = NOW()
       WHERE tenant_id = $1 AND message_id = $2 AND user_id = $3 AND status = 'in_progress'`,
      [input.tenantId, input.messageId, input.userId]
    );
    return "saved";
  }

  /**
   * Adds usage to the newest assistant row of a session, in the caller's
   * transaction. Returns false when the session has no assistant row.
   */
  static async addTokenUsageToLatestAssistantInTransaction(
    client: PoolClient,
    tenantId: string,
    sessionId: string,
    delta: TokenUsageRecord,
    modelName: string | null,
    costUsd: number | null
  ): Promise<boolean> {
    const latest = await client.query<{ message_id: string; user_id: string }>(
      `SELECT message_id, user_id FROM messages
       WHERE tenant_id = $1 AND session_id = $2 AND role = 'assistant'
       ORDER BY id DESC
       LIMIT 1`,
      [tenantId, sessionId]
    );
    const row = latest.rows[0];
    if (!row) return false;
    const updated = await MessageStore.addTokenUsageInTransaction(
      client,
      tenantId,
      row.message_id,
      row.user_id,
      delta,
      modelName,
      costUsd
    );
    return updated !== null;
  }

  /**
   * Saves the text and status of an assistant row. Returns null when no row
   * of this tenant and user matches.
   *
   * An active status (`pending` or `streaming`) changes only a row that is
   * still active. The mid-turn checkpoint saves `streaming` and the text it
   * had when it started. The turn waits for it for a limited time only, so the
   * checkpoint can reach the database after the final write. It then changes
   * nothing and returns null. A terminal status always replaces the row.
   */
  async updateContent(
    tenantId: string,
    messageId: string,
    userId: string,
    status: MessageRecord["status"],
    content: string,
    durationMs?: number,
    /** Saved only on an interrupted turn: why the backend stopped it. */
    stopReason?: TurnStopReason
  ): Promise<MessageRecord | null> {
    const duration = ["completed", "error", "interrupted"].includes(status)
      ? validDuration(durationMs)
      : null;
    const detail = {
      ...(duration === null ? {} : { durationMs: duration }),
      ...(status === "interrupted" && stopReason ? { stopReason } : {})
    };
    const activeRowOnly = status === "pending" || status === "streaming"
      ? "AND status IN ('pending', 'streaming')"
      : "";
    return withTenantScope(this.db, tenantId, async (client) => {
      const updatedMessage = await client.query(
        `
          UPDATE messages
          SET status = $4, content_text = $5, updated_at = NOW(),
              detail_json = (COALESCE(detail_json, '{}'::jsonb) - 'interruptedBySweep') || $6::jsonb
          WHERE tenant_id = $1 AND message_id = $2 AND user_id = $3
            ${activeRowOnly}
          RETURNING ${MESSAGE_RETURNING_COLUMNS}
        `,
        [tenantId, messageId, userId, status, truncateForStorage(redactSecrets(content), MAX_MESSAGE_CONTENT_LENGTH),
          JSON.stringify(detail)]
      );

      // A turn that ended normally or with an error has no running call. A stopped
      // turn keeps its unreturned calls as `in_progress`: history shows them as
      // interrupted instead of reporting a tool failure.
      if (updatedMessage.rows[0] && ["completed", "error"].includes(status)) {
        await client.query(
          `UPDATE message_tool_results SET status = 'failed', updated_at = NOW()
           WHERE tenant_id = $1 AND message_id = $2 AND user_id = $3 AND status = 'in_progress'`,
          [tenantId, messageId, userId]
        );
      }

      return updatedMessage.rows[0]
        ? {
            ...mapMessage(updatedMessage.rows[0]),
            toolResults: []
          }
        : null;
    });
  }

  async updateStreamingContent(
    tenantId: string,
    messageId: string,
    userId: string,
    content: {
      reasoningContent?: string;
      reasoningSegments?: ReasoningSegmentRecord[];
      planContent?: string;
    }
  ): Promise<void> {
    if (
      content.reasoningContent === undefined &&
      content.reasoningSegments === undefined &&
      content.planContent === undefined
    ) {
      return;
    }
    // Redact each reasoning segment's text at the persistence boundary, exactly
    // as reasoning_content is redacted — reasoning can quote a secret. Truncate
    // per-segment so one runaway burst can't blow the row.
    const reasoningSegments =
      content.reasoningSegments === undefined
        ? null
        : JSON.stringify(
            content.reasoningSegments.map((segment) => ({
              offset: segment.offset,
              text: truncateForStorage(redactSecrets(segment.text), MAX_MESSAGE_CONTENT_LENGTH)
            }))
          );
    await withTenantScope(this.db, tenantId, async (client) => {
      await client.query(
        `
          UPDATE messages
          SET reasoning_content  = COALESCE($4, reasoning_content),
              plan_content       = COALESCE($5, plan_content),
              reasoning_segments = COALESCE($6::jsonb, reasoning_segments),
              updated_at         = NOW()
          WHERE tenant_id = $1 AND message_id = $2 AND user_id = $3
        `,
        [
          tenantId,
          messageId,
          userId,
          content.reasoningContent === undefined
            ? null
            : truncateForStorage(redactSecrets(content.reasoningContent), MAX_MESSAGE_CONTENT_LENGTH),
          content.planContent === undefined
            ? null
            : truncateForStorage(redactSecrets(content.planContent), MAX_MESSAGE_CONTENT_LENGTH),
          reasoningSegments
        ]
      );
    });
  }

  async setRuntimeNotices(
    tenantId: string,
    messageId: string,
    userId: string,
    notices: unknown[]
  ): Promise<void> {
    await withTenantScope(this.db, tenantId, async (client) => {
      await client.query(
        `UPDATE messages
         SET detail_json = COALESCE(detail_json, '{}'::jsonb) || jsonb_build_object('runtimeNotices', $4::jsonb),
             updated_at = NOW()
         WHERE tenant_id = $1 AND message_id = $2 AND user_id = $3`,
        [tenantId, messageId, userId, JSON.stringify(redactSecrets(notices.slice(-50)))]
      );
    });
  }

  async markInterruptedIfActive(tenantId: string, messageId: string, userId: string): Promise<void> {
    await withTenantScope(this.db, tenantId, async (client) => {
      await client.query(
        `UPDATE messages SET status = 'interrupted', updated_at = NOW()
         WHERE tenant_id = $1 AND message_id = $2 AND user_id = $3
           AND status IN ('pending', 'streaming')`,
        [tenantId, messageId, userId]
      );
    });
  }

  /**
   * Atomically add the given usage to the message's running totals and
   * return the new cumulative usage so the caller can compute a fresh
   * cost_usd from the model's pricing table.
   *
   * Per-turn semantics: one assistant message can be backed by N upstream
   * model calls (each tool-use round trip in the agent loop is one call).
   * A REPLACE-style update would record only the last call's numbers and
   * silently undercount production usage; INCREMENT-then-recalc is the
   * only correct shape here.
   */
  async addTokenUsage(
    tenantId: string,
    messageId: string,
    userId: string,
    delta: TokenUsageRecord,
    modelName: string | null,
    // When given, added to cost_usd. Null marks the cost unknown. Once unknown,
    // the cost stays null: a known part alone would understate it.
    costUsd?: number | null
  ): Promise<TokenUsageRecord | null> {
    return withTenantScope(this.db, tenantId, (client) =>
      MessageStore.addTokenUsageInTransaction(client, tenantId, messageId, userId, delta, modelName, costUsd)
    );
  }

  /** `addTokenUsage` in the caller's transaction. */
  static async addTokenUsageInTransaction(
    client: PoolClient,
    tenantId: string,
    messageId: string,
    userId: string,
    delta: TokenUsageRecord,
    modelName: string | null,
    costUsd?: number | null
  ): Promise<TokenUsageRecord | null> {
    const result = await client.query<{
      input_tokens: string | number;
      cached_input_tokens: string | number;
      output_tokens: string | number;
      reasoning_output_tokens: string | number;
      total_tokens: string | number;
    }>(
      `
        UPDATE messages
        SET input_tokens            = COALESCE(input_tokens, 0)            + $4,
            cached_input_tokens     = COALESCE(cached_input_tokens, 0)     + $5,
            output_tokens           = COALESCE(output_tokens, 0)           + $6,
            reasoning_output_tokens = COALESCE(reasoning_output_tokens, 0) + $7,
            total_tokens            = COALESCE(total_tokens, 0)            + $8,
            model_name              = COALESCE($9, model_name),
            cost_usd                = CASE
              WHEN NOT $10::boolean THEN cost_usd
              WHEN $11::numeric IS NULL THEN NULL
              WHEN COALESCE(total_tokens, 0) > 0 AND cost_usd IS NULL THEN NULL
              ELSE COALESCE(cost_usd, 0) + $11::numeric
            END,
            updated_at              = NOW()
        WHERE tenant_id = $1 AND message_id = $2 AND user_id = $3
        RETURNING input_tokens, cached_input_tokens, output_tokens,
                  reasoning_output_tokens, total_tokens
      `,
      [
        tenantId,
        messageId,
        userId,
        delta.inputTokens,
        delta.cachedInputTokens,
        delta.outputTokens,
        delta.reasoningOutputTokens,
        delta.totalTokens,
        modelName,
        costUsd !== undefined,
        costUsd ?? null
      ]
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      inputTokens: Number(row.input_tokens),
      cachedInputTokens: Number(row.cached_input_tokens),
      outputTokens: Number(row.output_tokens),
      reasoningOutputTokens: Number(row.reasoning_output_tokens),
      totalTokens: Number(row.total_tokens)
    };
  }

  async setCostUsd(
    tenantId: string,
    messageId: string,
    userId: string,
    costUsd: number | null
  ): Promise<void> {
    await withTenantScope(this.db, tenantId, async (client) => {
      await client.query(
        `
          UPDATE messages
          SET cost_usd   = $4,
              updated_at = NOW()
          WHERE tenant_id = $1 AND message_id = $2 AND user_id = $3
        `,
        [tenantId, messageId, userId, costUsd]
      );
    });
  }

  async upsertToolResult(input: UpsertToolResultInput): Promise<ToolResultRecord> {
    const [saved] = await this.writeToolResults([input], true);
    return mapToolResult(saved!);
  }

  /** One ordered insert per batch. Each tool can occur only once per ON CONFLICT statement. */
  async upsertToolResults(inputs: UpsertToolResultInput[]): Promise<void> {
    if (inputs.length) await this.writeToolResults(inputs, false);
  }

  private async writeToolResults(inputs: UpsertToolResultInput[], returnRow: boolean) {
    const { tenantId, messageId, sessionId, userId } = inputs[0]!;
    const values: unknown[] = [];
    const tuples = inputs.map((input) => {
      if (input.tenantId !== tenantId || input.messageId !== messageId ||
          input.sessionId !== sessionId || input.userId !== userId) {
        throw new Error("Tool results must belong to the same message.");
      }
      const fields = [
        input.tenantId,
        input.toolResultId,
        input.messageId,
        input.sessionId,
        input.userId,
        input.kind,
        input.title,
        input.status,
        ensureNonNullText(input.command),
        ensureNonNullText(input.cwd),
        ensureNonNullText(input.server),
        ensureNonNullText(input.toolName),
        // Redact at the persistence boundary so no writer can bypass it. An MCP tool that
        // echoes a Bearer header / PAT / ?token= URL must never reach durable
        // storage or the next turn's prompt context unredacted.
        truncateForStorage(redactSecrets(ensureNonNullText(input.input)), MAX_TOOL_RESULT_TEXT_LENGTH),
        truncateForStorage(redactSecrets(ensureNonNullText(input.output)), MAX_TOOL_RESULT_TEXT_LENGTH),
        input.exitCode,
        input.durationMs,
        input.textOffset,
        serializeMcpApp(input.mcpApp)
      ];
      const offset = values.length;
      values.push(...fields);
      return `(${fields.map((_, i) => `$${offset + i + 1}`).join(", ")})`;
    });
    return withTenantScope(this.db, tenantId, async (client) => {
      const result = await client.query(
        `
          INSERT INTO message_tool_results (
            tenant_id,
            tool_result_id,
            message_id,
            session_id,
            user_id,
            kind,
            title,
            status,
            command_text,
            cwd,
            server_name,
            tool_name,
            input_text,
            output_text,
            exit_code,
            duration_ms,
            text_offset,
            mcp_app
          )
          VALUES ${tuples.join(", ")}
          ON CONFLICT (tool_result_id)
          DO UPDATE SET
            kind = EXCLUDED.kind,
            title = EXCLUDED.title,
            status = EXCLUDED.status,
            command_text = EXCLUDED.command_text,
            cwd = EXCLUDED.cwd,
            server_name = EXCLUDED.server_name,
            tool_name = EXCLUDED.tool_name,
            input_text = EXCLUDED.input_text,
            output_text = EXCLUDED.output_text,
            exit_code = EXCLUDED.exit_code,
            duration_ms = EXCLUDED.duration_ms,
            -- ui_resources is not written. A retained legacy value stays as it is.
            -- Preserve an earlier non-null value: an in-progress upsert writes NULL
            -- before completion carries the app call, so COALESCE stops the first
            -- write from clobbering the second on the conflict path.
            mcp_app = COALESCE(EXCLUDED.mcp_app, message_tool_results.mcp_app),
            text_offset = COALESCE(EXCLUDED.text_offset, message_tool_results.text_offset),
            updated_at = NOW()
          ${returnRow ? `RETURNING ${TOOL_RESULT_RETURNING_COLUMNS}` : ""}
        `,
        values
      );
      if (result.rowCount !== inputs.length) throw new Error("Incomplete tool result write.");
      return result.rows;
    });
  }

  async updateFeedback(
    tenantId: string,
    messageId: string,
    userId: string,
    rating: MessageFeedbackRating,
    notes: string | null
  ): Promise<boolean> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const feedbackUpdate = await client.query(
        `
          UPDATE messages
          SET feedback_rating   = $4,
              feedback_notes    = $5,
              feedback_given_at = NOW(),
              updated_at        = NOW()
          WHERE tenant_id = $1 AND message_id = $2 AND user_id = $3 AND role = 'assistant'
        `,
        [tenantId, messageId, userId, rating, notes]
      );
      return (feedbackUpdate.rowCount ?? 0) > 0;
    });
  }

  /**
   * Cross-tenant recovery for assistant rows abandoned mid-turn. A SIGKILL or a
   * rolling deploy drops the process while a turn is streaming, so no `finally`
   * runs to close the row out and it stays `pending`/`streaming` forever — the
   * UI renders a spinner that never resolves and history shows a turn with no
   * outcome. Rows older than `olderThanMs` cannot belong to a live turn (the
   * caller passes the turn watchdog's ceiling), so flipping them to
   * `interrupted` is safe.
   *
   * NOT tenant-scoped: this deliberately runs OUTSIDE `withTenantScope` because
   * it spans every tenant in one statement, so it MUST be constructed on the
   * privileged (BYPASSRLS) pool — on the RLS-scoped pool it silently matches
   * nothing. `FOR UPDATE SKIP LOCKED` keeps concurrent sweeps and a live
   * turn's own write from blocking each other.
   */
  async sweepStaleStreaming(
    olderThanMs: number,
    limit = 500
  ): Promise<Array<{ tenantId: string; sessionId: string; messageId: string }>> {
    const result = await this.db.query(
      `
        WITH interrupted AS (
          UPDATE messages
          SET status = 'interrupted', updated_at = NOW(),
              detail_json = COALESCE(detail_json, '{}'::jsonb) || '{"interruptedBySweep":true}'::jsonb
          WHERE message_id IN (
            SELECT message_id
            FROM messages
            WHERE role = 'assistant'
              AND status IN ('pending', 'streaming')
              AND updated_at < NOW() - ($1::bigint * INTERVAL '1 millisecond')
            ORDER BY updated_at ASC
            LIMIT $2
            FOR UPDATE SKIP LOCKED
          )
          RETURNING tenant_id, session_id, message_id
        )
        SELECT tenant_id, session_id, message_id FROM interrupted
      `,
      [Math.max(0, Math.floor(olderThanMs)), limit]
    );

    return result.rows.map((row: { tenant_id: string; session_id: string; message_id: string }) => ({
      tenantId: row.tenant_id,
      sessionId: row.session_id,
      messageId: row.message_id
    }));
  }
}
