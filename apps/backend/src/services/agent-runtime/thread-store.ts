import type { Pool, PoolClient } from "pg";

import { withTenantScope } from "../../lib/db.js";
import {
  SessionExecutionError,
  lockExecutionForCheckpointWrite,
  type CheckpointWriteFence
} from "../session-execution-store.js";
import type {
  AgentMessage,
  AppendStepInput,
  AssistantContentBlock,
  CompactSummaryInput,
  LoadedThread,
  StoredVirtualFile,
  ThreadStore,
  TodoItem,
  ToolCallBlock
} from "./thread-types.js";

export const UNKNOWN_OUTCOME_TOOL_RESULT =
  "This action did not finish before the previous turn ended; its outcome is unknown.";

/**
 * Strips transient messages and turn-only image blocks before persisting.
 * Images belong to the current turn only and must never enter durable thread state.
 */
export function sanitizeMessagesForPersistence(messages: readonly AgentMessage[]): AgentMessage[] {
  const out: AgentMessage[] = [];
  for (const msg of messages) {
    if (msg.role === "user") {
      if (msg.transient) continue;
      if (typeof msg.content === "string") {
        out.push(msg);
      } else {
        const textOnly = msg.content.filter((part) => part.type === "text");
        if (textOnly.length === 0) continue;
        out.push({ role: "user", content: textOnly });
      }
    } else if (msg.role === "assistant") {
      out.push(msg);
    } else if (msg.role === "tool") {
      if (typeof msg.content === "string") {
        out.push(msg);
      } else {
        const stripped = msg.content.map((part) =>
          part.type === "text" ? part : { type: "text" as const, text: "[image]" }
        );
        out.push({ ...msg, content: stripped });
      }
    }
  }
  return out;
}

/**
 * Repairs an incomplete trailing tool-call exchange caused by an interrupted or
 * crashed turn. Preserves every completed tool result and fills in synthetic
 * error results only for tool calls with no recorded result — without ever
 * re-dispatching them.
 */
export function repairTrailingExchange(messages: readonly AgentMessage[]): AgentMessage[] {
  if (messages.length === 0) return [];
  const copy = [...messages];

  // Walk backwards across any trailing tool messages to locate the last assistant message.
  let idx = copy.length - 1;
  const completedIds = new Set<string>();
  while (idx >= 0 && copy[idx]!.role === "tool") {
    const toolMsg = copy[idx] as Extract<AgentMessage, { role: "tool" }>;
    completedIds.add(toolMsg.toolCallId);
    idx--;
  }

  if (idx < 0 || copy[idx]!.role !== "assistant") return copy;
  const assistant = copy[idx] as Extract<AgentMessage, { role: "assistant" }>;
  const calls = assistant.content.filter((b): b is ToolCallBlock => b.type === "tool_use");
  if (calls.length === 0) return copy;

  for (const call of calls) {
    if (!completedIds.has(call.id)) {
      copy.push({
        role: "tool",
        toolCallId: call.id,
        toolName: call.name,
        content: UNKNOWN_OUTCOME_TOOL_RESULT,
        isError: true
      });
    }
  }
  return copy;
}

function assertValidFence(fence: CheckpointWriteFence, sessionId: string): void {
  const fields = [fence.tenantId, fence.sessionId, fence.userId, fence.executionId, fence.ownerId, fence.runtimeId];
  if (fields.some((f) => typeof f !== "string" || f === "")) {
    throw new Error("A checkpoint write has no valid execution fence.");
  }
  if (fence.sessionId !== sessionId) {
    throw new Error("A checkpoint write names a thread that is not the session of its execution.");
  }
}

/**
 * Acquires locks in strict global order to prevent deadlocks with tenant deletion,
 * session purge, backfill, and execution admission:
 *   tenants (FOR KEY SHARE) -> sessions (FOR KEY SHARE) -> session_executions (FOR SHARE)
 */
async function lockParentsAndExecution(client: PoolClient, fence: CheckpointWriteFence): Promise<void> {
  const tenant = await client.query<{ ok: number }>(
    `SELECT 1 AS ok FROM tenants WHERE tenant_id = $1 FOR KEY SHARE`,
    [fence.tenantId]
  );
  if (!tenant.rows[0]) {
    throw new SessionExecutionError("execution_stopped", 403);
  }
  const session = await client.query<{ ok: number }>(
    `SELECT 1 AS ok FROM sessions WHERE tenant_id = $1 AND session_id = $2 FOR KEY SHARE`,
    [fence.tenantId, fence.sessionId]
  );
  if (!session.rows[0]) {
    throw new SessionExecutionError("execution_stopped", 403);
  }
  await lockExecutionForCheckpointWrite(client, fence);
}

/**
 * Native PostgreSQL RLS-backed thread store running on the shared `app_user`
 * database pool (`withTenantScope`). Every write requires an active execution
 * fence and marks the thread `native_owned = true` so a retried legacy backfill
 * cannot overwrite native turns.
 */
export class PostgresAgentThreadStore implements ThreadStore {
  constructor(private readonly db: Pool) {}

  async loadThread(
    tenantId: string,
    sessionId: string,
    options: { includeFiles?: boolean } = {}
  ): Promise<LoadedThread> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const headRes = await client.query<{
        todos: TodoItem[];
        summary: string | null;
        summary_through_seq: string | number;
        next_seq: string | number;
        legacy_checkpoint_id: string | null;
        native_owned: boolean;
      }>(
        `SELECT todos, summary, summary_through_seq, next_seq, legacy_checkpoint_id, native_owned
         FROM agent_threads
         WHERE tenant_id = $1 AND session_id = $2`,
        [tenantId, sessionId]
      );

      const head = headRes.rows[0];
      const summary = head?.summary ?? null;
      const summaryThroughSeq = head ? Number(head.summary_through_seq) : 0;
      const todos = Array.isArray(head?.todos) ? head.todos : [];
      const legacyCheckpointId = head?.legacy_checkpoint_id ?? null;
      const nativeOwned = head?.native_owned === true;

      const msgRes = await client.query<{
        seq: string | number;
        role: "user" | "assistant" | "tool";
        content: unknown;
      }>(
        `SELECT seq, role, content
         FROM agent_thread_messages
         WHERE tenant_id = $1 AND session_id = $2 AND seq > $3
         ORDER BY seq ASC`,
        [tenantId, sessionId, summaryThroughSeq]
      );

      let lastSeq = Math.max(summaryThroughSeq, head ? Number(head.next_seq) - 1 : 0);
      const messages: AgentMessage[] = [];
      const messageSeqs: number[] = [];
      for (const row of msgRes.rows) {
        const seq = Number(row.seq);
        if (seq > lastSeq) lastSeq = seq;
        messages.push(deserializeMessage(row.role, row.content));
        messageSeqs.push(seq);
      }

      const files = new Map<string, StoredVirtualFile>();
      if (options.includeFiles) {
        const fileRes = await client.query<{
          path: string;
          content: Buffer;
          mime_type: string;
          updated_at: Date | string;
        }>(
          `SELECT path, content, mime_type, updated_at
           FROM agent_thread_files
           WHERE tenant_id = $1 AND session_id = $2
           ORDER BY path ASC`,
          [tenantId, sessionId]
        );
        for (const row of fileRes.rows) {
          files.set(row.path, {
            path: row.path,
            content: new Uint8Array(row.content.buffer, row.content.byteOffset, row.content.byteLength),
            mimeType: row.mime_type,
            updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at)
          });
        }
      }

      const repaired = repairTrailingExchange(messages);
      while (messageSeqs.length < repaired.length) messageSeqs.push(lastSeq);

      return {
        messages: repaired,
        messageSeqs,
        lastSeq,
        todos,
        summary,
        summaryThroughSeq,
        files,
        legacyCheckpointId,
        nativeOwned
      };
    });
  }

  async appendStep(
    fence: CheckpointWriteFence,
    sessionId: string,
    input: AppendStepInput
  ): Promise<{ lastSeq: number }> {
    assertValidFence(fence, sessionId);
    const toPersist = input.messages ? sanitizeMessagesForPersistence(input.messages) : [];
    const fileMutations = input.fileMutations ?? [];
    const hasTodos = input.todos !== undefined;
    if (toPersist.length === 0 && fileMutations.length === 0 && !hasTodos) {
      return { lastSeq: 0 };
    }

    return withTenantScope(this.db, fence.tenantId, async (client) => {
      await lockParentsAndExecution(client, fence);

      let endSeq: number;
      if (toPersist.length > 0) {
        const roles: string[] = [];
        const contents: string[] = [];
        for (const msg of toPersist) {
          roles.push(msg.role);
          contents.push(JSON.stringify(serializeMessagePayload(msg)));
        }
        const combinedRes = await client.query<{ end_seq: string | number }>(
          `WITH upsert_thread AS (
             INSERT INTO agent_threads (tenant_id, session_id, todos, next_seq, native_owned, updated_at)
             VALUES ($1, $2, COALESCE($3::jsonb, '[]'::jsonb), 1 + $4::bigint, true, now())
             ON CONFLICT (tenant_id, session_id) DO UPDATE SET
               todos = COALESCE($3::jsonb, agent_threads.todos),
               next_seq = agent_threads.next_seq + $4::bigint,
               native_owned = true,
               updated_at = now()
             RETURNING (next_seq - $4::bigint) AS start_seq, (next_seq - 1) AS end_seq
           ),
           inserted_msgs AS (
             INSERT INTO agent_thread_messages (tenant_id, session_id, seq, role, content)
             SELECT $1, $2, u.start_seq + (m.ord - 1), m.role, m.content::jsonb
             FROM upsert_thread u
             CROSS JOIN unnest($5::text[], $6::text[]) WITH ORDINALITY AS m(role, content, ord)
           )
           SELECT end_seq FROM upsert_thread`,
          [
            fence.tenantId,
            sessionId,
            hasTodos ? JSON.stringify(sanitizePgJsonValue(input.todos)) : null,
            toPersist.length,
            roles,
            contents
          ]
        );
        endSeq = Number(combinedRes.rows[0]!.end_seq);
      } else {
        const upsertRes = await client.query<{ end_seq: string | number }>(
          `INSERT INTO agent_threads (tenant_id, session_id, todos, next_seq, native_owned, updated_at)
           VALUES ($1, $2, COALESCE($3::jsonb, '[]'::jsonb), 1, true, now())
           ON CONFLICT (tenant_id, session_id) DO UPDATE SET
             todos = COALESCE($3::jsonb, agent_threads.todos),
             native_owned = true,
             updated_at = now()
           RETURNING (next_seq - 1) AS end_seq`,
          [fence.tenantId, sessionId, hasTodos ? JSON.stringify(sanitizePgJsonValue(input.todos)) : null]
        );
        endSeq = Number(upsertRes.rows[0]!.end_seq);
      }

      for (const mut of fileMutations) {
        const cleanPath = sanitizePgText(mut.path);
        if (mut.op === "write") {
          await client.query(
            `INSERT INTO agent_thread_files (tenant_id, session_id, path, content, mime_type, updated_at)
             VALUES ($1, $2, $3, $4, $5, now())
             ON CONFLICT (tenant_id, session_id, path) DO UPDATE SET
               content = EXCLUDED.content,
               mime_type = EXCLUDED.mime_type,
               updated_at = now()`,
            [fence.tenantId, sessionId, cleanPath, Buffer.from(mut.content), sanitizePgText(mut.mimeType)]
          );
        } else {
          await client.query(
            `DELETE FROM agent_thread_files
             WHERE tenant_id = $1 AND session_id = $2 AND path = $3`,
            [fence.tenantId, sessionId, cleanPath]
          );
        }
      }

      return { lastSeq: endSeq };
    });
  }

  async compactSummary(
    fence: CheckpointWriteFence,
    sessionId: string,
    input: CompactSummaryInput
  ): Promise<boolean> {
    assertValidFence(fence, sessionId);
    if (
      !Number.isSafeInteger(input.expectedSummaryThroughSeq) ||
      !Number.isSafeInteger(input.newSummaryThroughSeq) ||
      input.expectedSummaryThroughSeq < 0 ||
      input.newSummaryThroughSeq < input.expectedSummaryThroughSeq
    ) {
      return false;
    }
    return withTenantScope(this.db, fence.tenantId, async (client) => {
      await lockParentsAndExecution(client, fence);
      const res = await client.query<{ ok: number }>(
        `UPDATE agent_threads
         SET summary = $3,
             summary_through_seq = $4,
             native_owned = true,
             updated_at = now()
         WHERE tenant_id = $1
           AND session_id = $2
           AND summary_through_seq = $5
           AND $4 >= summary_through_seq
           AND $4 < next_seq
         RETURNING 1 AS ok`,
        [
          fence.tenantId,
          sessionId,
          sanitizePgText(input.summary),
          input.newSummaryThroughSeq,
          input.expectedSummaryThroughSeq
        ]
      );
      return Boolean(res.rows[0]);
    });
  }

  async deleteThread(tenantId: string, sessionId: string): Promise<void> {
    await withTenantScope(this.db, tenantId, async (client) => {
      await client.query(
        `DELETE FROM agent_thread_messages WHERE tenant_id = $1 AND session_id = $2`,
        [tenantId, sessionId]
      );
      await client.query(
        `DELETE FROM agent_thread_files WHERE tenant_id = $1 AND session_id = $2`,
        [tenantId, sessionId]
      );
      await client.query(
        `DELETE FROM agent_threads WHERE tenant_id = $1 AND session_id = $2`,
        [tenantId, sessionId]
      );
    });
  }
}

/**
 * In-memory thread store used for ephemeral project chats and unit tests
 * without Postgres.
 */
export class InMemoryAgentThreadStore implements ThreadStore {
  private readonly threads = new Map<
    string,
    {
      messages: Array<{ seq: number; msg: AgentMessage }>;
      nextSeq: number;
      todos: TodoItem[];
      summary: string | null;
      summaryThroughSeq: number;
      files: Map<string, StoredVirtualFile>;
      legacyCheckpointId: string | null;
      nativeOwned: boolean;
    }
  >();

  private key(tenantId: string, sessionId: string): string {
    return `${tenantId}:${sessionId}`;
  }

  async loadThread(
    tenantId: string,
    sessionId: string,
    options: { includeFiles?: boolean } = {}
  ): Promise<LoadedThread> {
    const entry = this.threads.get(this.key(tenantId, sessionId));
    if (!entry) {
      return {
        messages: [],
        messageSeqs: [],
        lastSeq: 0,
        todos: [],
        summary: null,
        summaryThroughSeq: 0,
        files: new Map(),
        legacyCheckpointId: null,
        nativeOwned: false
      };
    }
    const visible = entry.messages.filter((m) => m.seq > entry.summaryThroughSeq);
    const lastSeq = Math.max(
      entry.summaryThroughSeq,
      entry.nextSeq - 1,
      visible.length > 0 ? visible[visible.length - 1]!.seq : 0
    );
    const files = new Map<string, StoredVirtualFile>();
    if (options.includeFiles) {
      for (const [p, f] of entry.files) {
        files.set(p, { ...f, content: new Uint8Array(f.content) });
      }
    }
    const repaired = repairTrailingExchange(visible.map((m) => structuredClone(m.msg)));
    const messageSeqs = visible.map((m) => m.seq);
    while (messageSeqs.length < repaired.length) messageSeqs.push(lastSeq);
    return {
      messages: repaired,
      messageSeqs,
      lastSeq,
      todos: structuredClone(entry.todos),
      summary: entry.summary,
      summaryThroughSeq: entry.summaryThroughSeq,
      files,
      legacyCheckpointId: entry.legacyCheckpointId,
      nativeOwned: entry.nativeOwned
    };
  }

  async appendStep(
    fence: CheckpointWriteFence,
    sessionId: string,
    input: AppendStepInput
  ): Promise<{ lastSeq: number }> {
    assertValidFence(fence, sessionId);
    const toPersist = input.messages ? sanitizeMessagesForPersistence(input.messages) : [];
    const fileMutations = input.fileMutations ?? [];
    const hasTodos = input.todos !== undefined;
    if (toPersist.length === 0 && fileMutations.length === 0 && !hasTodos) {
      return { lastSeq: 0 };
    }
    const k = this.key(fence.tenantId, sessionId);
    let entry = this.threads.get(k);
    if (!entry) {
      entry = {
        messages: [],
        nextSeq: 1,
        todos: [],
        summary: null,
        summaryThroughSeq: 0,
        files: new Map(),
        legacyCheckpointId: null,
        nativeOwned: false
      };
      this.threads.set(k, entry);
    }
    entry.nativeOwned = true;
    if (hasTodos) entry.todos = structuredClone([...input.todos!]);
    for (const msg of toPersist) {
      entry.messages.push({ seq: entry.nextSeq++, msg: structuredClone(msg) });
    }
    for (const mut of fileMutations) {
      if (mut.op === "write") {
        entry.files.set(mut.path, {
          path: mut.path,
          content: new Uint8Array(mut.content),
          mimeType: mut.mimeType,
          updatedAt: new Date().toISOString()
        });
      } else {
        entry.files.delete(mut.path);
      }
    }
    return { lastSeq: entry.nextSeq - 1 };
  }

  async compactSummary(
    fence: CheckpointWriteFence,
    sessionId: string,
    input: CompactSummaryInput
  ): Promise<boolean> {
    assertValidFence(fence, sessionId);
    if (
      !Number.isSafeInteger(input.expectedSummaryThroughSeq) ||
      !Number.isSafeInteger(input.newSummaryThroughSeq) ||
      input.expectedSummaryThroughSeq < 0 ||
      input.newSummaryThroughSeq < input.expectedSummaryThroughSeq
    ) {
      return false;
    }
    const entry = this.threads.get(this.key(fence.tenantId, sessionId));
    if (
      !entry ||
      entry.summaryThroughSeq !== input.expectedSummaryThroughSeq ||
      input.newSummaryThroughSeq >= entry.nextSeq
    ) {
      return false;
    }
    entry.summary = input.summary;
    entry.summaryThroughSeq = input.newSummaryThroughSeq;
    entry.nativeOwned = true;
    return true;
  }

  async deleteThread(tenantId: string, sessionId: string): Promise<void> {
    this.threads.delete(this.key(tenantId, sessionId));
  }
}

/**
 * PostgreSQL `text` and `jsonb` reject NUL bytes (`\u0000`) and lone UTF-16
 * surrogates. Normalize all persisted strings so binary or noisy tool outputs
 * never fail checkpoint writes or legacy backfill.
 */
export function sanitizePgText(value: string): string {
  let needsFix = false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0 || (code >= 0xd800 && code <= 0xdfff)) {
      needsFix = true;
      break;
    }
  }
  if (!needsFix) return value;

  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0) {
      out += "\uFFFD";
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i]! + value[i + 1]!;
        i++;
      } else {
        out += "\uFFFD";
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += "\uFFFD";
    } else {
      out += value[i]!;
    }
  }
  return out;
}

export function sanitizePgJsonValue(value: unknown): unknown {
  if (typeof value === "string") return sanitizePgText(value);
  if (Array.isArray(value)) return value.map(sanitizePgJsonValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[sanitizePgText(k)] = sanitizePgJsonValue(v);
    }
    return out;
  }
  return value;
}

export function serializeMessagePayload(msg: AgentMessage): Record<string, unknown> {
  if (msg.role === "user") {
    return sanitizePgJsonValue({ content: msg.content }) as Record<string, unknown>;
  }
  if (msg.role === "assistant") {
    return sanitizePgJsonValue({
      content: msg.content,
      ...(msg.providerState ? { providerState: msg.providerState } : {})
    }) as Record<string, unknown>;
  }
  return sanitizePgJsonValue({
    toolCallId: msg.toolCallId,
    toolName: msg.toolName,
    content: msg.content,
    ...(msg.isError ? { isError: true } : {})
  }) as Record<string, unknown>;
}

export function deserializeMessage(role: "user" | "assistant" | "tool", raw: unknown): AgentMessage {
  const rec = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  if (role === "user") {
    return {
      role: "user",
      content: (typeof rec.content === "string" || Array.isArray(rec.content) ? rec.content : "") as Extract<
        AgentMessage,
        { role: "user" }
      >["content"]
    };
  }
  if (role === "assistant") {
    return {
      role: "assistant",
      content: (Array.isArray(rec.content) ? rec.content : []) as AssistantContentBlock[],
      ...(rec.providerState && typeof rec.providerState === "object"
        ? { providerState: rec.providerState as Extract<AgentMessage, { role: "assistant" }>["providerState"] }
        : {})
    };
  }
  return {
    role: "tool",
    toolCallId: typeof rec.toolCallId === "string" ? rec.toolCallId : "",
    toolName: typeof rec.toolName === "string" ? rec.toolName : "",
    content: (typeof rec.content === "string" || Array.isArray(rec.content) ? rec.content : "") as Extract<
      AgentMessage,
      { role: "tool" }
    >["content"],
    ...(rec.isError === true ? { isError: true } : {})
  };
}

/**
 * Removes residual LangGraph checkpoint rows in `deep_agents.*` when a session
 * that originally ran on the legacy runtime is purged under the native runtime.
 * Uses `app_user`'s existing DML grants on `deep_agents.*` without allocating a
 * second pool or importing LangGraph, and becomes a safe no-op once the legacy
 * schema is retired.
 */
export async function purgeLegacyDeepAgentsThread(
  pool: Pool,
  tenantId: string,
  sessionId: string
): Promise<void> {
  await withTenantScope(pool, tenantId, async (client) => {
    const check = await client.query<{ reg: string | null }>(
      "SELECT to_regclass('deep_agents.checkpoints') AS reg"
    );
    if (!check.rows[0]?.reg) return;
    await client.query("DELETE FROM deep_agents.checkpoint_writes WHERE thread_id = $1", [sessionId]);
    await client.query("DELETE FROM deep_agents.checkpoint_blobs WHERE thread_id = $1", [sessionId]);
    await client.query("DELETE FROM deep_agents.checkpoints WHERE thread_id = $1", [sessionId]);
  });
}
