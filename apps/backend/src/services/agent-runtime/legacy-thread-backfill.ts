import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import type { Pool, PoolClient } from "pg";

import { rollbackQuietly } from "../../lib/db.js";
import { DEEP_AGENTS_CHECKPOINT_SCHEMA } from "../deep-agents/deep-agents-checkpointer.js";
import {
  convertLegacySnapshotToNativeThread,
  readLegacyCheckpointSnapshot
} from "./legacy-thread-converter.js";
import { sanitizePgJsonValue, serializeMessagePayload } from "./thread-store.js";

export type LegacyBackfillCandidate = {
  tenantId: string;
  sessionId: string;
  latestCheckpointId: string;
};

export type LegacyBackfillSessionStatus =
  | "imported"
  | "updated"
  | "dry_run"
  | "skipped_up_to_date"
  | "skipped_busy"
  | "skipped_native_owned"
  | "skipped_project"
  | "skipped_orphaned"
  | "skipped_empty";

export type LegacyBackfillSessionResult = {
  tenantId: string;
  sessionId: string;
  status: LegacyBackfillSessionStatus;
  legacyCheckpointId: string | null;
  messageCount: number;
  todoCount: number;
  fileCount: number;
  hasSummary: boolean;
  hasPendingInterrupt: boolean;
};

export type LegacyBackfillSummary = {
  processed: number;
  imported: number;
  updated: number;
  dryRun: number;
  skippedUpToDate: number;
  skippedBusy: number;
  skippedNativeOwned: number;
  skippedProject: number;
  skippedOrphaned: number;
  skippedEmpty: number;
  failed: number;
  aborted: boolean;
  failures: Array<{ tenantId: string; sessionId: string; error: string }>;
};

export type BackfillSessionOptions = {
  dryRun?: boolean;
  lockTimeoutMs?: number;
  /** Test seam invoked inside the per-session transaction after writes and before COMMIT. */
  beforeCommit?: (target: { tenantId: string; sessionId: string }) => Promise<void>;
};

export type BackfillThreadsOptions = BackfillSessionOptions & {
  tenantId?: string;
  sessionIds?: readonly string[];
  batchSize?: number;
  signal?: AbortSignal;
  /** Invoked after each session settles (useful for progress logs or mid-batch abort tests). */
  onSessionResult?: (result: LegacyBackfillSessionResult) => Promise<void> | void;
};

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_BATCH_SIZE = 100;

/**
 * Wraps a pinned transaction `PoolClient` as the minimal read-only `Pool` view
 * that `PostgresSaver.getTuple` and `getDeltaChannelHistory` call. Keeping
 * reads on the same client guarantees snapshot consistency under the session
 * and execution row locks acquired before reading `deep_agents.*`.
 */
function readOnlySaverForClient(client: PoolClient): PostgresSaver {
  const txPool = {
    query: (queryTextOrConfig: unknown, values?: unknown[]) =>
      values === undefined
        ? client.query(queryTextOrConfig as never)
        : client.query(queryTextOrConfig as never, values),
    connect: () => Promise.reject(new Error("Read-only backfill saver does not open extra connections.")),
    end: () => Promise.resolve()
  } as unknown as Pool;
  return new PostgresSaver(txPool, undefined, { schema: DEEP_AGENTS_CHECKPOINT_SCHEMA });
}

/**
 * Lists personal sessions (`sessions.project_id IS NULL`) that have at least
 * one root checkpoint (`checkpoint_ns = ''`) in `deep_agents.checkpoints`.
 * Must run on the migration/operator pool (BYPASSRLS + access to `deep_agents`).
 *
 * Results are ordered deterministically by `(tenant_id, session_id)` so batch
 * scans can resume cleanly via keyset pagination.
 */
export async function listLegacyBackfillCandidates(
  db: Pick<Pool, "query">,
  options: {
    tenantId?: string;
    sessionIds?: readonly string[];
    after?: { tenantId: string; sessionId: string };
    limit?: number;
  } = {}
): Promise<LegacyBackfillCandidate[]> {
  const limit = Math.max(1, Math.trunc(options.limit ?? DEFAULT_BATCH_SIZE));
  const params: unknown[] = [];
  const conditions: string[] = ["s.project_id IS NULL"];

  if (options.tenantId) {
    params.push(options.tenantId);
    conditions.push(`s.tenant_id = $${params.length}`);
  }
  if (options.sessionIds && options.sessionIds.length > 0) {
    params.push([...options.sessionIds]);
    conditions.push(`s.session_id = ANY($${params.length}::text[])`);
  }
  if (options.after) {
    params.push(options.after.tenantId, options.after.sessionId);
    conditions.push(`(s.tenant_id, s.session_id) > ($${params.length - 1}, $${params.length})`);
  }
  params.push(limit);

  const { rows } = await db.query<{
    tenant_id: string;
    session_id: string;
    latest_checkpoint_id: string;
  }>(
    `SELECT s.tenant_id, s.session_id, cp.latest_checkpoint_id
     FROM public.sessions s
     JOIN LATERAL (
       SELECT c.checkpoint_id AS latest_checkpoint_id
       FROM ${DEEP_AGENTS_CHECKPOINT_SCHEMA}.checkpoints c
       WHERE c.thread_id = s.session_id AND c.checkpoint_ns = ''
       ORDER BY c.checkpoint_id DESC
       LIMIT 1
     ) cp ON true
     WHERE ${conditions.join(" AND ")}
     ORDER BY s.tenant_id ASC, s.session_id ASC
     LIMIT $${params.length}`,
    params
  );

  return rows.map((row) => ({
    tenantId: row.tenant_id,
    sessionId: row.session_id,
    latestCheckpointId: row.latest_checkpoint_id
  }));
}

/**
 * Converts one personal session from `deep_agents.*` into `public.agent_threads*`
 * in a single atomic transaction.
 *
 * Concurrency & ownership protocol:
 *   1. Acquires row locks in strict global order matching `appendStep`,
 *      `SessionExecutionStore.acquire`, session purge, and tenant deletion:
 *        tenants (FOR KEY SHARE) -> sessions (FOR SHARE) -> session_executions (FOR UPDATE)
 *   2. Skips busy sessions (active or stopping unexpired lease, or pending
 *      unexpired approval) so an in-flight legacy turn is never read mid-step.
 *   3. Skips any thread already marked `native_owned = true` so a retried
 *      backfill never clobbers turns written by the native runtime.
 *   4. Skips threads whose `legacy_checkpoint_id` already matches the latest
 *      root checkpoint in `deep_agents.checkpoints` (idempotent retries).
 *   5. Otherwise atomically replaces the imported snapshot (head, messages,
 *      files) inside the same transaction so retries never create duplicates
 *      and an interrupted run rolls back with zero partial state.
 */
export async function backfillLegacySession(
  db: Pool,
  target: { tenantId: string; sessionId: string },
  options: BackfillSessionOptions = {}
): Promise<LegacyBackfillSessionResult> {
  const lockTimeoutMs = Math.max(100, Math.trunc(options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS));
  const emptyResult = (
    status: LegacyBackfillSessionStatus,
    legacyCheckpointId: string | null = null
  ): LegacyBackfillSessionResult => ({
    tenantId: target.tenantId,
    sessionId: target.sessionId,
    status,
    legacyCheckpointId,
    messageCount: 0,
    todoCount: 0,
    fileCount: 0,
    hasSummary: false,
    hasPendingInterrupt: false
  });

  const client = await db.connect();
  let inTx = false;
  let rollbackError: Error | null = null;
  const abortTx = async () => {
    if (!inTx) return;
    inTx = false;
    rollbackError = await rollbackQuietly(client);
  };
  try {
    await client.query("BEGIN");
    inTx = true;
    await client.query(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);

    const tenantRes = await client.query<{ ok: number }>(
      `SELECT 1 AS ok FROM public.tenants WHERE tenant_id = $1 FOR KEY SHARE`,
      [target.tenantId]
    );
    if (!tenantRes.rows[0]) {
      await abortTx();
      return emptyResult("skipped_orphaned");
    }

    const sessionRes = await client.query<{ project_id: string | null }>(
      `SELECT project_id FROM public.sessions WHERE tenant_id = $1 AND session_id = $2 FOR SHARE`,
      [target.tenantId, target.sessionId]
    );
    if (!sessionRes.rows[0]) {
      await abortTx();
      return emptyResult("skipped_orphaned");
    }
    if (sessionRes.rows[0].project_id !== null) {
      await abortTx();
      return emptyResult("skipped_project");
    }

    // Wait for any in-flight ExecutionFencedCheckpointSaver write (FOR SHARE)
    // and ensure no active/stopping execution currently owns the session.
    const execRes = await client.query<{ status: string; expired: boolean }>(
      `SELECT status, (expires_at <= clock_timestamp()) AS expired
       FROM public.session_executions
       WHERE tenant_id = $1 AND session_id = $2
       FOR UPDATE`,
      [target.tenantId, target.sessionId]
    );
    const execRow = execRes.rows[0];
    if (execRow && (execRow.status === "active" || execRow.status === "stopping") && !execRow.expired) {
      await abortTx();
      return emptyResult("skipped_busy");
    }

    const approvalRes = await client.query<{ ok: number }>(
      `SELECT 1 AS ok
       FROM public.approvals
       WHERE tenant_id = $1 AND session_id = $2
         AND status = 'pending' AND expires_at > clock_timestamp()
       LIMIT 1`,
      [target.tenantId, target.sessionId]
    );
    if (approvalRes.rows[0]) {
      await abortTx();
      return emptyResult("skipped_busy");
    }

    const existingRes = await client.query<{
      legacy_checkpoint_id: string | null;
      native_owned: boolean;
    }>(
      `SELECT legacy_checkpoint_id, native_owned
       FROM public.agent_threads
       WHERE tenant_id = $1 AND session_id = $2
       FOR UPDATE`,
      [target.tenantId, target.sessionId]
    );
    const existing = existingRes.rows[0];
    if (existing?.native_owned) {
      await abortTx();
      return emptyResult("skipped_native_owned", existing.legacy_checkpoint_id);
    }

    const latestRes = await client.query<{ checkpoint_id: string }>(
      `SELECT checkpoint_id
       FROM ${DEEP_AGENTS_CHECKPOINT_SCHEMA}.checkpoints
       WHERE thread_id = $1 AND checkpoint_ns = ''
       ORDER BY checkpoint_id DESC
       LIMIT 1`,
      [target.sessionId]
    );
    const latestCheckpointId = latestRes.rows[0]?.checkpoint_id ?? null;
    if (!latestCheckpointId) {
      await abortTx();
      return emptyResult("skipped_empty");
    }
    if (existing && existing.legacy_checkpoint_id === latestCheckpointId) {
      await abortTx();
      return emptyResult("skipped_up_to_date", latestCheckpointId);
    }

    const txSaver = readOnlySaverForClient(client);
    const snapshot = await readLegacyCheckpointSnapshot(txSaver, target.sessionId);
    if (!snapshot) {
      await abortTx();
      return emptyResult("skipped_empty");
    }

    const converted = convertLegacySnapshotToNativeThread(snapshot);
    const resultBase = {
      tenantId: target.tenantId,
      sessionId: target.sessionId,
      legacyCheckpointId: converted.legacyCheckpointId,
      messageCount: converted.messages.length,
      todoCount: converted.todos.length,
      fileCount: converted.files.length,
      hasSummary: converted.summary !== null,
      hasPendingInterrupt: converted.hasPendingInterrupt
    };

    if (options.dryRun) {
      await abortTx();
      return { ...resultBase, status: "dry_run" };
    }

    const nextSeq = converted.messages.length + 1;
    const upserted = await client.query<{ ok: number }>(
      `INSERT INTO public.agent_threads
         (tenant_id, session_id, todos, summary, summary_through_seq, next_seq, legacy_checkpoint_id, native_owned, updated_at)
       VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, false, now())
       ON CONFLICT (tenant_id, session_id) DO UPDATE SET
         todos = EXCLUDED.todos,
         summary = EXCLUDED.summary,
         summary_through_seq = EXCLUDED.summary_through_seq,
         next_seq = EXCLUDED.next_seq,
         legacy_checkpoint_id = EXCLUDED.legacy_checkpoint_id,
         updated_at = now()
       WHERE public.agent_threads.native_owned = false
       RETURNING 1 AS ok`,
      [
        target.tenantId,
        target.sessionId,
        JSON.stringify(sanitizePgJsonValue(converted.todos)),
        converted.summary,
        converted.summaryThroughSeq,
        nextSeq,
        converted.legacyCheckpointId
      ]
    );
    if (!upserted.rows[0]) {
      await abortTx();
      return emptyResult("skipped_native_owned", existing?.legacy_checkpoint_id ?? null);
    }

    await client.query(
      `DELETE FROM public.agent_thread_messages WHERE tenant_id = $1 AND session_id = $2`,
      [target.tenantId, target.sessionId]
    );
    if (converted.messages.length > 0) {
      const roles: string[] = [];
      const contents: string[] = [];
      for (const msg of converted.messages) {
        roles.push(msg.role);
        contents.push(JSON.stringify(serializeMessagePayload(msg)));
      }
      await client.query(
        `INSERT INTO public.agent_thread_messages (tenant_id, session_id, seq, role, content)
         SELECT $1, $2, m.ord::bigint, m.role, m.content::jsonb
         FROM unnest($3::text[], $4::text[]) WITH ORDINALITY AS m(role, content, ord)`,
        [target.tenantId, target.sessionId, roles, contents]
      );
    }

    await client.query(
      `DELETE FROM public.agent_thread_files WHERE tenant_id = $1 AND session_id = $2`,
      [target.tenantId, target.sessionId]
    );
    for (const file of converted.files) {
      await client.query(
        `INSERT INTO public.agent_thread_files (tenant_id, session_id, path, content, mime_type, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz)`,
        [target.tenantId, target.sessionId, file.path, Buffer.from(file.content), file.mimeType, file.updatedAt]
      );
    }

    await options.beforeCommit?.(target);

    await client.query("COMMIT");
    inTx = false;
    return {
      ...resultBase,
      status: existing ? "updated" : "imported"
    };
  } catch (error) {
    await abortTx();
    throw error;
  } finally {
    client.release(rollbackError ?? undefined);
  }
}

/**
 * Scans all eligible personal sessions with legacy checkpoints in deterministic
 * keyset batches and backfills each one in its own atomic transaction.
 * Safe to stop and re-run at any point.
 */
export async function backfillLegacyThreads(
  db: Pool,
  options: BackfillThreadsOptions = {}
): Promise<LegacyBackfillSummary> {
  const batchSize = Math.max(1, Math.trunc(options.batchSize ?? DEFAULT_BATCH_SIZE));
  const summary: LegacyBackfillSummary = {
    processed: 0,
    imported: 0,
    updated: 0,
    dryRun: 0,
    skippedUpToDate: 0,
    skippedBusy: 0,
    skippedNativeOwned: 0,
    skippedProject: 0,
    skippedOrphaned: 0,
    skippedEmpty: 0,
    failed: 0,
    aborted: false,
    failures: []
  };

  let after: { tenantId: string; sessionId: string } | undefined;

  while (true) {
    if (options.signal?.aborted) {
      summary.aborted = true;
      break;
    }

    const candidates = await listLegacyBackfillCandidates(db, {
      tenantId: options.tenantId,
      sessionIds: options.sessionIds,
      after,
      limit: batchSize
    });
    if (candidates.length === 0) break;

    for (const candidate of candidates) {
      if (options.signal?.aborted) {
        summary.aborted = true;
        return summary;
      }
      after = { tenantId: candidate.tenantId, sessionId: candidate.sessionId };
      summary.processed += 1;

      try {
        const result = await backfillLegacySession(db, candidate, {
          dryRun: options.dryRun,
          lockTimeoutMs: options.lockTimeoutMs,
          beforeCommit: options.beforeCommit
        });
        switch (result.status) {
          case "imported":
            summary.imported += 1;
            break;
          case "updated":
            summary.updated += 1;
            break;
          case "dry_run":
            summary.dryRun += 1;
            break;
          case "skipped_up_to_date":
            summary.skippedUpToDate += 1;
            break;
          case "skipped_busy":
            summary.skippedBusy += 1;
            break;
          case "skipped_native_owned":
            summary.skippedNativeOwned += 1;
            break;
          case "skipped_project":
            summary.skippedProject += 1;
            break;
          case "skipped_orphaned":
            summary.skippedOrphaned += 1;
            break;
          case "skipped_empty":
            summary.skippedEmpty += 1;
            break;
        }
        await options.onSessionResult?.(result);
      } catch (error) {
        summary.failed += 1;
        summary.failures.push({
          tenantId: candidate.tenantId,
          sessionId: candidate.sessionId,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }

    if (candidates.length < batchSize) break;
  }

  return summary;
}
