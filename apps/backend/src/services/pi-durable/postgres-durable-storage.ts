// Multi-tenant PostgreSQL RLS + WriteFence implementation of @earendil-works/pi-durable Storage.
//
// Each active personal/background Cogniplane session opens one PostgresDurableStorage
// scoped to (tenantId, sessionId) on the shared `app_user` pool (`withTenantScope`).
//
// Every write transaction acquires locks in Cogniplane's strict global order to
// avoid deadlocks with tenant deletion, session purge, and execution admission:
//   tenants (FOR KEY SHARE) -> sessions (FOR KEY SHARE) ->
//   session_executions (FOR SHARE via lockExecutionForCheckpointWrite) ->
//   pi_durable_sessions (FOR UPDATE)
//
// When the execution lease stops, expires, or changes owner/runtime, `commit()`
// rejects with SessionExecutionError("execution_stopped", 403), which Pi Durable
// treats as a fatal storage failure and closes the session's Harness cleanly.

import type { Context } from "@earendil-works/chord/context";
import { apply, type Op } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  StorageRequestError,
  type CommitResult,
  type ConversationId,
  type ConversationQuery,
  type ConversationRecord,
  type Cursor,
  type DocumentAddress,
  type DocumentId,
  type DocumentPoint,
  type DocumentQuery,
  type DocumentRecord,
  type EntryId,
  type EntryQuery,
  type EntryRecord,
  type Id,
  type JsonObject,
  type Page,
  type ScanOrder,
  type Seq,
  type Storage,
  type StorageWrite,
  type StoredDocument,
  type SubmissionId,
  type SubmissionQuery,
  type SubmissionRecord,
  type TaskId,
  type TaskQuery,
  type TaskRecord,
  type Wake
} from "@earendil-works/pi-durable";
import type { Pool, PoolClient } from "pg";

import { withTenantScope } from "../../lib/db.js";
import { AuditEventStore } from "../audit-event-store.js";
import { MessageStore } from "../message-store.js";
import {
  lockExecutionForCheckpointWrite,
  SessionExecutionError,
  type CheckpointWriteFence
} from "../session-execution-store.js";
import {
  addressParts,
  claimOf,
  isCurrentOnly,
  parseJson,
  PostgresCommitState,
  PostgresPendingWrites,
  prepareDocumentActions,
  scopeColumns,
  toSafeInt,
  type DocumentAction
} from "./postgres-storage-commit.js";
import { readStoredPublication, type PublicationState, type StoredPublication } from "./publication.js";

const INITIAL_NEXT_ID = 2; // ROOT_CONVERSATION_ID = 1
const INITIAL_NEXT_SEQ = 1;
const DEFAULT_WAKE_BACKOFF_BASE_MS = 5_000;
const DEFAULT_WAKE_BACKOFF_MAX_MS = 15 * 60_000;
export const MAX_WAKE_FAILURES = 8;

export type { CheckpointWriteFence };

export type PostgresDurableStorageWakeMeta = {
  ownerSecurityVersion?: number | null;
  modelId?: string | null;
};

export type PostgresDurableStorageOptions = {
  pool: Pool;
  tenantId: string;
  sessionId: string;
  fence: CheckpointWriteFence;
  wakeMeta?: PostgresDurableStorageWakeMeta;
};

export type PersistedWakeState = {
  wakeActive: boolean;
  wakeAt: Date | null;
};

export type PersistedWakeMetadata = PersistedWakeState & {
  wakeExecutionId: string | null;
  wakeOwnerSecurityVersion: number | null;
  wakeModelId: string | null;
  wakeFailureCount: number;
  wakeRetryAfter: Date | null;
};

type CachedWakeState = {
  active: boolean;
  atMs: number | null;
  executionId: string | null;
};

function assertValidFence(fence: CheckpointWriteFence, tenantId: string, sessionId: string): void {
  const fields = [
    fence.tenantId,
    fence.sessionId,
    fence.userId,
    fence.executionId,
    fence.ownerId,
    fence.runtimeId
  ];
  if (fields.some((f) => typeof f !== "string" || f === "")) {
    throw new Error("A Pi Durable storage write fence is missing required identity fields.");
  }
  if (fence.tenantId !== tenantId || fence.sessionId !== sessionId) {
    throw new Error("A Pi Durable storage write fence does not match its storage session.");
  }
}

function assertCleanIndexedString(value: string, label: string): void {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0) {
      throw new StorageRequestError(`Invalid ${label}: contains NUL`);
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        throw new StorageRequestError(`Invalid ${label}: contains lone surrogate`);
      }
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new StorageRequestError(`Invalid ${label}: contains lone surrogate`);
    }
  }
}

function scanStart(
  requested: ScanOrder | undefined,
  cursor: Cursor | undefined,
  fallback: ScanOrder
): { order: ScanOrder; after: number | undefined } {
  if (requested !== undefined && requested !== "ascending" && requested !== "descending") {
    throw new StorageRequestError(`Invalid scan order: ${String(requested)}`);
  }
  if (cursor === undefined) {
    return { order: requested ?? fallback, after: undefined };
  }
  const { after, order: stored } = cursor;
  if (typeof after !== "number" || !Number.isSafeInteger(after)) {
    throw new StorageRequestError("Invalid storage cursor");
  }
  if (stored !== undefined && stored !== "ascending" && stored !== "descending") {
    throw new StorageRequestError("Invalid storage cursor");
  }
  const order: ScanOrder = stored ?? fallback;
  if (requested !== undefined && requested !== order) {
    throw new StorageRequestError(`The cursor continues a ${order} scan; the query asks for ${requested}`);
  }
  return { order, after };
}

function cursorId(cursor: Cursor | undefined): number | undefined {
  if (cursor === undefined) return undefined;
  const after = cursor.after;
  if (after === undefined) return undefined;
  if (typeof after !== "number" || !Number.isSafeInteger(after)) {
    throw new StorageRequestError("Invalid storage cursor");
  }
  return after;
}

function nextCursor(id: number, order: ScanOrder): Cursor {
  return { after: id, order };
}

function pageOf<T extends { id: number }>(
  values: readonly T[],
  limit: number,
  order: ScanOrder = "ascending"
): Page<T, Cursor> {
  const items = values.slice(0, limit);
  if (values.length <= limit) return { items };
  return { items, next: nextCursor(items.at(-1)!.id, order) };
}

function isAliveAt(record: DocumentRecord, at: DocumentPoint): boolean {
  if (at === "current") return record.retiredAt === undefined;
  return record.createdAt <= at && (record.retiredAt === undefined || at < record.retiredAt);
}

/**
 * Locks parent rows and active execution lease in Cogniplane's strict global order:
 *   tenants (FOR KEY SHARE) -> sessions (FOR KEY SHARE) -> session_executions (FOR SHARE)
 */
async function lockParentsAndExecution(client: PoolClient, fence: CheckpointWriteFence): Promise<void> {
  await lockParents(client, fence.tenantId, fence.sessionId);
  await lockExecutionForCheckpointWrite(client, fence);
}

/** tenants (FOR KEY SHARE) -> sessions (FOR KEY SHARE), the first steps of the global lock order. */
async function lockParents(client: PoolClient, tenantId: string, sessionId: string): Promise<void> {
  const tenant = await client.query<{ ok: number }>(
    "SELECT 1 AS ok FROM tenants WHERE tenant_id = $1 FOR KEY SHARE",
    [tenantId]
  );
  if (!tenant.rows[0]) {
    throw new SessionExecutionError("execution_stopped", 403);
  }
  const session = await client.query<{ ok: number }>(
    "SELECT 1 AS ok FROM sessions WHERE tenant_id = $1 AND session_id = $2 FOR KEY SHARE",
    [tenantId, sessionId]
  );
  if (!session.rows[0]) {
    throw new SessionExecutionError("execution_stopped", 403);
  }
}

// Another writer can create the row after a miss. Lock and read it again after the insert.
async function insertSessionIfMissing(client: PoolClient, tenantId: string, sessionId: string): Promise<void> {
  await client.query(
    `INSERT INTO pi_durable_sessions (tenant_id, session_id)
     VALUES ($1, $2)
     ON CONFLICT (tenant_id, session_id) DO NOTHING`,
    [tenantId, sessionId]
  );
}

async function ensureAndLockSessionHeader(
  client: PoolClient,
  tenantId: string,
  sessionId: string
): Promise<{
  nextId: number;
  nextSeq: number;
  wakeActive: boolean;
  wakeAtMs: number | null;
  wakeExecutionId: string | null;
}> {
  const lockHeader = () => client.query<{
    next_id: string;
    next_seq: string;
    wake_active: boolean;
    wake_at: Date | null;
    wake_execution_id: string | null;
  }>(
    `SELECT next_id, next_seq, wake_active, wake_at, wake_execution_id
     FROM pi_durable_sessions
     WHERE tenant_id = $1 AND session_id = $2
     FOR UPDATE`,
    [tenantId, sessionId]
  );
  let row = await lockHeader();
  if (!row.rows[0]) {
    await insertSessionIfMissing(client, tenantId, sessionId);
    row = await lockHeader();
  }
  if (!row.rows[0]) {
    throw new SessionExecutionError("execution_stopped", 403);
  }
  return {
    nextId: toSafeInt(row.rows[0].next_id, "next_id"),
    nextSeq: toSafeInt(row.rows[0].next_seq, "next_seq"),
    wakeActive: row.rows[0].wake_active,
    wakeAtMs: row.rows[0].wake_at ? row.rows[0].wake_at.getTime() : null,
    wakeExecutionId: row.rows[0].wake_execution_id
  };
}

function throwIfAborted(context: Context): void {
  context.abortSignal?.throwIfAborted();
}

export class PostgresDurableStorage implements Storage {
  private readonly pool: Pool;
  readonly tenantId: string;
  readonly sessionId: string;
  private fence: CheckpointWriteFence;
  private wakeMeta: PostgresDurableStorageWakeMeta;
  private nextId: number;
  private lastCommittedSeq: number;
  private lastPersistedWake: CachedWakeState | null;
  private closed = false;
  private closing: Promise<void> | undefined;
  private admittedReads = 0;
  /** Per execution: the newest record id it committed (`committedIdBound`). */
  private readonly committedIdBounds = new Map<string, number>();
  private readsDrained: (() => void) | undefined;

  private constructor(
    options: PostgresDurableStorageOptions,
    initial: {
      nextId: number;
      nextSeq: number;
      persistedWake: CachedWakeState | null;
    }
  ) {
    this.pool = options.pool;
    this.tenantId = options.tenantId;
    this.sessionId = options.sessionId;
    this.fence = { ...options.fence };
    this.wakeMeta = { ...(options.wakeMeta ?? {}) };
    this.nextId = initial.nextId;
    this.lastCommittedSeq = initial.nextSeq;
    this.lastPersistedWake = initial.persistedWake;
  }

  /**
   * Opens a Pi Durable storage scoped to one Cogniplane session. Reads the
   * persisted monotonic `next_id` and `next_seq` without mutating the database,
   * so a clean open works whether or not the session has written any Pi Durable
   * commits yet.
   */
  static async open(options: PostgresDurableStorageOptions): Promise<PostgresDurableStorage> {
    assertValidFence(options.fence, options.tenantId, options.sessionId);
    const initial = await withTenantScope(options.pool, options.tenantId, async (client) => {
      const result = await client.query<{
        next_id: string;
        next_seq: string;
        wake_active: boolean;
        wake_at: Date | null;
        wake_execution_id: string | null;
        wake_failure_count: number;
        wake_retry_after: Date | null;
      }>(
        `SELECT next_id, next_seq, wake_active, wake_at, wake_execution_id, wake_failure_count, wake_retry_after
         FROM pi_durable_sessions
         WHERE tenant_id = $1 AND session_id = $2`,
        [options.tenantId, options.sessionId]
      );
      const row = result.rows[0];
      if (!row) {
        return {
          nextId: INITIAL_NEXT_ID,
          nextSeq: INITIAL_NEXT_SEQ,
          persistedWake: null
        };
      }
      const hasRetryState = row.wake_failure_count > 0 || row.wake_retry_after !== null;
      return {
        nextId: toSafeInt(row.next_id, "next_id"),
        nextSeq: toSafeInt(row.next_seq, "next_seq"),
        persistedWake: hasRetryState
          ? null
          : {
              active: row.wake_active,
              atMs: row.wake_at ? row.wake_at.getTime() : null,
              executionId: row.wake_execution_id
            }
      };
    });
    return new PostgresDurableStorage(options, initial);
  }

  /** Updates the write fence when reusing a warm storage instance for a new turn lease. */
  updateFence(fence: CheckpointWriteFence): void {
    this.assertOpen();
    assertValidFence(fence, this.tenantId, this.sessionId);
    this.fence = { ...fence };
  }

  /** Updates durable wake metadata stamped alongside task/submission commits and wake updates. */
  setWakeMeta(meta: PostgresDurableStorageWakeMeta): void {
    this.wakeMeta = { ...this.wakeMeta, ...meta };
  }

  /** Returns the monotonic `next_seq` last observed/committed by this storage instance. */
  getLastCommittedSeq(): number {
    return this.lastCommittedSeq;
  }

  /** Reads the authoritative `next_seq` from Postgres to verify a warm Harness is still current. */
  async readCurrentNextSeq(): Promise<number> {
    this.assertOpen();
    return withTenantScope(this.pool, this.tenantId, async (client) => {
      const result = await client.query<{ next_seq: string }>(
        `SELECT next_seq
         FROM pi_durable_sessions
         WHERE tenant_id = $1 AND session_id = $2`,
        [this.tenantId, this.sessionId]
      );
      return result.rows[0] ? toSafeInt(result.rows[0].next_seq, "next_seq") : INITIAL_NEXT_SEQ;
    });
  }

  /**
   * Deletes all Pi Durable rows for a session (cascading from `pi_durable_sessions`
   * to all 7 child tables). Idempotent.
   */
  static async purgeSession(pool: Pool, tenantId: string, sessionId: string): Promise<void> {
    await withTenantScope(pool, tenantId, async (client) => {
      await client.query(
        "DELETE FROM pi_durable_sessions WHERE tenant_id = $1 AND session_id = $2",
        [tenantId, sessionId]
      );
    });
  }

  /**
   * Persists HarnessOptions.onWake(wake) state under the execution write fence so
   * multi-replica schedulers can claim and resume parked/background sessions.
   * Deduplicates unchanged wake writes to avoid redundant per-step commits.
   *
   * Failure counters (`wake_failure_count`, `wake_retry_after`) are ONLY reset
   * when transitioning cleanly to idle (`!hasWakeWork` / `clearExecution`) or
   * when `resetFailures: true` is explicitly passed after a successful turn/wake.
   */
  async setWake(
    wake: Wake,
    options?: { force?: boolean; clearExecution?: boolean; resetFailures?: boolean }
  ): Promise<void> {
    this.assertOpen();
    const wakeAtMs = wake.at === undefined ? null : wake.at;
    const hasWakeWork = wake.active || wakeAtMs !== null;
    const targetExecutionId = options?.clearExecution || !hasWakeWork ? null : this.fence.executionId;
    const resetFailures = Boolean(options?.resetFailures || options?.clearExecution || !hasWakeWork);
    if (
      !options?.force &&
      !options?.resetFailures &&
      this.lastPersistedWake &&
      this.lastPersistedWake.active === wake.active &&
      this.lastPersistedWake.atMs === wakeAtMs &&
      this.lastPersistedWake.executionId === targetExecutionId
    ) {
      return;
    }

    const wakeAt = wakeAtMs === null ? null : new Date(wakeAtMs);
    const ownerSecurityVersion = hasWakeWork ? (this.wakeMeta.ownerSecurityVersion ?? null) : null;
    const modelId = hasWakeWork ? (this.wakeMeta.modelId ?? null) : null;
    await withTenantScope(this.pool, this.tenantId, async (client) => {
      await lockParentsAndExecution(client, this.fence);
      await ensureAndLockSessionHeader(client, this.tenantId, this.sessionId);
      await client.query(
        `UPDATE pi_durable_sessions
         SET wake_active = $3,
             wake_at = $4,
             wake_execution_id = $5,
             wake_owner_security_version = COALESCE($6, wake_owner_security_version),
             wake_model_id = COALESCE($7, wake_model_id),
             wake_failure_count = CASE WHEN $8 THEN 0 ELSE wake_failure_count END,
             wake_retry_after = CASE WHEN $8 THEN NULL ELSE wake_retry_after END,
             updated_at = now()
         WHERE tenant_id = $1 AND session_id = $2`,
        [
          this.tenantId,
          this.sessionId,
          wake.active,
          wakeAt,
          targetExecutionId,
          ownerSecurityVersion,
          modelId,
          resetFailures
        ]
      );
    });
    this.lastPersistedWake = {
      active: wake.active,
      atMs: wakeAtMs,
      executionId: targetExecutionId
    };
  }

  /**
   * Records a failed background wake attempt under the active execution write
   * fence so `PiDurableWakeWorker` backs off exponentially instead of hot-looping
   * and starving other tenants. Once `wake_failure_count` reaches
   * `MAX_WAKE_FAILURES`, clears `wake_active`/`wake_at` so permanently broken
   * sessions stop consuming wake worker slots.
   */
  async recordWakeFailure(options?: {
    backoffMs?: number;
    maxFailures?: number;
    /** Saved as an error row of `userId` in the transaction that clears the wake. */
    exhaustionNotice?: { userId: string; content: string };
  }): Promise<{ failureCount: number; retryAfter: Date | null; exhausted: boolean }> {
    this.assertOpen();
    const explicitBackoffMs =
      options?.backoffMs !== undefined ? Math.max(0, Math.floor(options.backoffMs)) : null;
    const maxFailures = Math.max(1, options?.maxFailures ?? MAX_WAKE_FAILURES);
    const result = await withTenantScope(this.pool, this.tenantId, async (client) => {
      await lockParentsAndExecution(client, this.fence);
      await ensureAndLockSessionHeader(client, this.tenantId, this.sessionId);
      // The session header row is locked above, so this read and the update below are atomic.
      const current = await client.query<{ wake_failure_count: number }>(
        `SELECT wake_failure_count FROM pi_durable_sessions WHERE tenant_id = $1 AND session_id = $2`,
        [this.tenantId, this.sessionId]
      );
      const failureCount = (current.rows[0]?.wake_failure_count ?? 0) + 1;
      if (failureCount >= maxFailures) {
        // Exhaustion clears the wake and resets the counter, so later work on this
        // session starts with a full retry budget.
        await client.query(
          `UPDATE pi_durable_sessions
           SET wake_failure_count = 0,
               wake_active = false,
               wake_at = NULL,
               wake_execution_id = NULL,
               wake_retry_after = NULL,
               updated_at = now()
           WHERE tenant_id = $1 AND session_id = $2`,
          [this.tenantId, this.sessionId]
        );
        // The audit event commits in the transaction that clears the wake.
        await AuditEventStore.createInTransaction(client, {
          tenantId: this.tenantId,
          sessionId: this.sessionId,
          userId: null,
          type: "runtime.wake.exhausted",
          payload: { failureCount, executionId: this.fence.executionId }
        });
        if (options?.exhaustionNotice) {
          await MessageStore.insertRecoveredAssistantInTransaction(client, {
            tenantId: this.tenantId,
            sessionId: this.sessionId,
            userId: options.exhaustionNotice.userId,
            status: "error",
            content: options.exhaustionNotice.content,
            detail: { recoveredByWakeWorker: true, wakeExhausted: true, failureCount },
            usage: null,
            modelName: null,
            costUsd: null
          });
        }
        return { failureCount, retryAfter: null, exhausted: true };
      }
      const updated = await client.query<{ wake_retry_after: Date | null }>(
        `UPDATE pi_durable_sessions
         SET wake_failure_count = $3,
             wake_retry_after = now() + (
               (CASE
                 WHEN $4::bigint IS NOT NULL THEN $4::bigint
                 ELSE LEAST($5::bigint, ($6::bigint * POWER(2, LEAST($3::int - 1, 10)))::bigint)
               END) * interval '1 millisecond'
             ),
             updated_at = now()
         WHERE tenant_id = $1 AND session_id = $2
         RETURNING wake_retry_after`,
        [
          this.tenantId,
          this.sessionId,
          failureCount,
          explicitBackoffMs,
          DEFAULT_WAKE_BACKOFF_MAX_MS,
          DEFAULT_WAKE_BACKOFF_BASE_MS
        ]
      );
      return { failureCount, retryAfter: updated.rows[0]?.wake_retry_after ?? null, exhausted: false };
    });
    this.lastPersistedWake = null;
    return result;
  }

  private recordCommittedIdBound(executionId: string, id: number): void {
    this.committedIdBounds.delete(executionId);
    this.committedIdBounds.set(executionId, id);
    // A warm instance serves many turns; keep only the newest executions.
    while (this.committedIdBounds.size > 16) {
      this.committedIdBounds.delete(this.committedIdBounds.keys().next().value!);
    }
  }

  /** The stored publication state, read without a lock. */
  async readPublication(): Promise<StoredPublication> {
    this.assertOpen();
    return withTenantScope(this.pool, this.tenantId, async (client) => {
      const row = await client.query<{ publication: unknown }>(
        `SELECT publication FROM pi_durable_sessions WHERE tenant_id = $1 AND session_id = $2`,
        [this.tenantId, this.sessionId]
      );
      return readStoredPublication(row.rows[0]?.publication);
    });
  }

  /**
   * The newest record id that execution `executionId` committed through this
   * storage instance. Ids grow across executions (`next_id`), so every record
   * of a later execution has a larger id. Undefined when it committed nothing.
   */
  committedIdBound(executionId: string): number | undefined {
    return this.committedIdBounds.get(executionId);
  }

  /**
   * Runs `fn` with the publication state locked (`pi_durable_sessions` FOR
   * UPDATE) and saves the state it returns, in one tenant-scoped transaction.
   * Message rows that `fn` writes with `client` commit with that state. A null
   * `next` keeps the stored state.
   *
   * - `fenced: true` takes the execution write fence, so a worker that lost its
   *   lease cannot write. Use it for any write of recovered text. It creates the
   *   session row when it is missing, so a first turn can record its open row.
   * - `fenced: false` with `executionId` locks the lease row in lock order and
   *   tells `fn` whether a newer execution replaced that one (`superseded`).
   *   The caller must only add its own turn's usage and move the state over
   *   its own output. It returns undefined, with no call to `fn`, when the
   *   session has no Pi Durable row.
   */
  async publish<T>(
    options: { fenced: true } | { fenced: false; executionId: string },
    fn: (
      client: PoolClient,
      stored: StoredPublication,
      lease: { superseded: boolean }
    ) => Promise<{ next: PublicationState | null; result: T }>
  ): Promise<T | undefined> {
    this.assertOpen();
    return withTenantScope(this.pool, this.tenantId, async (client) => {
      let superseded = false;
      if (options.fenced) {
        await lockParentsAndExecution(client, this.fence);
      } else {
        await lockParents(client, this.tenantId, this.sessionId);
        const lease = await client.query<{ execution_id: string }>(
          `SELECT execution_id FROM session_executions
           WHERE tenant_id = $1 AND session_id = $2
           FOR SHARE`,
          [this.tenantId, this.sessionId]
        );
        superseded = lease.rows[0]?.execution_id !== options.executionId;
      }
      const lockPublication = () => client.query<{ publication: unknown }>(
        `SELECT publication FROM pi_durable_sessions
         WHERE tenant_id = $1 AND session_id = $2
         FOR UPDATE`,
        [this.tenantId, this.sessionId]
      );
      let row = await lockPublication();
      if (options.fenced && !row.rows[0]) {
        await insertSessionIfMissing(client, this.tenantId, this.sessionId);
        row = await lockPublication();
      }
      if (!row.rows[0]) return undefined;
      const { next, result } = await fn(client, readStoredPublication(row.rows[0].publication), { superseded });
      if (next !== null) {
        await client.query(
          `UPDATE pi_durable_sessions SET publication = $3::jsonb
           WHERE tenant_id = $1 AND session_id = $2`,
          [this.tenantId, this.sessionId, JSON.stringify(next)]
        );
      }
      return result;
    });
  }

  /**
   * Convenience static helper to record wake failure backoff using a temporary
   * fenced storage handle when setup fails before the wake Harness opens.
   */
  static async recordWakeFailureFenced(
    pool: Pool,
    fence: CheckpointWriteFence,
    options?: Parameters<PostgresDurableStorage["recordWakeFailure"]>[0]
  ): Promise<{ failureCount: number; retryAfter: Date | null; exhausted: boolean }> {
    const temp = await PostgresDurableStorage.open({
      pool,
      tenantId: fence.tenantId,
      sessionId: fence.sessionId,
      fence
    });
    try {
      return await temp.recordWakeFailure(options);
    } finally {
      await temp.close({ abortSignal: undefined } as Context).catch(() => {});
    }
  }

  /** Reads the persisted wakeup state of this session (for tests and scheduler inspection). */
  static async readWake(pool: Pool, tenantId: string, sessionId: string): Promise<PersistedWakeState | null> {
    const meta = await PostgresDurableStorage.readWakeMetadata(pool, tenantId, sessionId);
    if (!meta) return null;
    return { wakeActive: meta.wakeActive, wakeAt: meta.wakeAt };
  }

  /** Reads full wake scheduling + security/model/backoff metadata under tenant RLS. */
  static async readWakeMetadata(
    pool: Pool,
    tenantId: string,
    sessionId: string
  ): Promise<PersistedWakeMetadata | null> {
    return withTenantScope(pool, tenantId, async (client) => {
      const result = await client.query<{
        wake_active: boolean;
        wake_at: Date | null;
        wake_execution_id: string | null;
        wake_owner_security_version: number | null;
        wake_model_id: string | null;
        wake_failure_count: number;
        wake_retry_after: Date | null;
      }>(
        `SELECT wake_active,
                wake_at,
                wake_execution_id,
                wake_owner_security_version,
                wake_model_id,
                wake_failure_count,
                wake_retry_after
         FROM pi_durable_sessions
         WHERE tenant_id = $1 AND session_id = $2`,
        [tenantId, sessionId]
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        wakeActive: row.wake_active,
        wakeAt: row.wake_at,
        wakeExecutionId: row.wake_execution_id,
        wakeOwnerSecurityVersion: row.wake_owner_security_version,
        wakeModelId: row.wake_model_id,
        wakeFailureCount: row.wake_failure_count,
        wakeRetryAfter: row.wake_retry_after
      };
    });
  }

  async commit(
    batches: readonly (readonly StorageWrite[])[],
    receive: (index: number, seq: Seq) => void,
    context: Context
  ): Promise<CommitResult> {
    this.assertOpen();
    throwIfAborted(context);

    const seqs: Seq[] = [];
    let refused: { error: unknown } | undefined;
    let candidateNextId = this.nextId;
    let committedNextSeq = this.lastCommittedSeq;
    let committedWakeState: CachedWakeState | null = this.lastPersistedWake;
    let committedNextId: number | undefined;
    const executionId = this.fence.executionId;

    await withTenantScope(this.pool, this.tenantId, async (client) => {
      await lockParentsAndExecution(client, this.fence);
      const header = await ensureAndLockSessionHeader(client, this.tenantId, this.sessionId);
      let nextSeq = header.nextSeq;

      const state = await PostgresCommitState.read(client, this.tenantId, this.sessionId, batches);
      const pending = new PostgresPendingWrites();

      let touchedRunnableWake = false;
      let minSleepUntilMs: number | null = null;

      for (const writes of batches) {
        const checked = await this.checkBatch(client, state, pending, writes);
        if (checked.kind === "refused") {
          refused = { error: checked.refused };
          break;
        }
        const seq = nextSeq++ as Seq;
        state.apply(writes, checked.actions, seq);
        pending.add(writes, checked.actions, seq, state);
        seqs.push(seq);
        candidateNextId = Math.max(candidateNextId, this.candidateNextId(writes));
        for (const write of writes) {
          if (write.type === "task") {
            const taskStatus = write.value.state.status;
            if (
              taskStatus === "pending" ||
              taskStatus === "running" ||
              taskStatus === "completing" ||
              (taskStatus === "waiting" && write.value.abortRequested)
            ) {
              touchedRunnableWake = true;
            } else if (taskStatus === "sleeping" && typeof write.value.state.until === "number") {
              minSleepUntilMs =
                minSleepUntilMs === null
                  ? write.value.state.until
                  : Math.min(minSleepUntilMs, write.value.state.until);
            }
          } else if (write.type === "submission") {
            if (write.value.status === "queued" || write.value.status === "placed") {
              touchedRunnableWake = true;
            }
          }
        }
      }

      await pending.flush(client, this.tenantId, this.sessionId);

      if (seqs.length > 0) {
        const persistedNextId = Math.max(header.nextId, candidateNextId);
        committedNextId = persistedNextId;
        if (touchedRunnableWake || minSleepUntilMs !== null) {
          const nextWakeActive = touchedRunnableWake ? true : header.wakeActive;
          const nextWakeAtMs =
            minSleepUntilMs !== null
              ? header.wakeAtMs !== null
                ? Math.min(header.wakeAtMs, minSleepUntilMs)
                : minSleepUntilMs
              : header.wakeAtMs;
          const nextWakeAt = nextWakeAtMs === null ? null : new Date(nextWakeAtMs);
          await client.query(
            `UPDATE pi_durable_sessions
             SET next_id = $3,
                 next_seq = $4,
                 wake_active = $5,
                 wake_at = $6,
                 wake_execution_id = $7,
                 wake_owner_security_version = COALESCE($8, wake_owner_security_version),
                 wake_model_id = COALESCE($9, wake_model_id),
                 updated_at = now()
             WHERE tenant_id = $1 AND session_id = $2`,
            [
              this.tenantId,
              this.sessionId,
              persistedNextId,
              nextSeq,
              nextWakeActive,
              nextWakeAt,
              this.fence.executionId,
              this.wakeMeta.ownerSecurityVersion ?? null,
              this.wakeMeta.modelId ?? null
            ]
          );
          committedWakeState = {
            active: nextWakeActive,
            atMs: nextWakeAtMs,
            executionId: this.fence.executionId
          };
        } else {
          await client.query(
            `UPDATE pi_durable_sessions
             SET next_id = $3, next_seq = $4, updated_at = now()
             WHERE tenant_id = $1 AND session_id = $2`,
            [this.tenantId, this.sessionId, persistedNextId, nextSeq]
          );
          committedWakeState = {
            active: header.wakeActive,
            atMs: header.wakeAtMs,
            executionId: header.wakeExecutionId
          };
        }
        committedNextSeq = nextSeq;
      }
    });

    this.nextId = Math.max(this.nextId, candidateNextId);
    if (committedNextId !== undefined) this.recordCommittedIdBound(executionId, committedNextId - 1);
    this.lastCommittedSeq = committedNextSeq;
    this.lastPersistedWake = committedWakeState;
    for (const [index, seq] of seqs.entries()) {
      receive(index, seq);
    }
    return refused === undefined
      ? { kind: "stored", stored: seqs.length }
      : { kind: "refused", stored: seqs.length, refused: refused.error };
  }

  async mintId<I extends Id<string>>(): Promise<I> {
    this.assertOpen();
    if (!Number.isSafeInteger(this.nextId)) {
      throw new Error("ID space is exhausted");
    }
    return this.nextId++ as I;
  }

  async conversation(id: ConversationId, context: Context): Promise<ConversationRecord | undefined> {
    return this.admitRead(context, async () => {
      return withTenantScope(this.pool, this.tenantId, async (client) => {
        return this.readConversation(client, id);
      });
    });
  }

  async scanConversations(
    query: ConversationQuery,
    limit: number,
    cursor: Cursor | undefined,
    context: Context
  ): Promise<Page<ConversationRecord, Cursor>> {
    return this.admitRead(context, async () => {
      const start = scanStart(query.order, cursor, "ascending");
      const clauses = ["tenant_id = $1", "session_id = $2"];
      const params: unknown[] = [this.tenantId, this.sessionId];
      const push = (value: unknown) => {
        params.push(value);
        return `$${params.length}`;
      };

      if (start.order === "ascending") {
        clauses.push(`id > ${push(start.after ?? -1)}`);
      } else {
        clauses.push(`id < ${push(start.after ?? Number.MAX_SAFE_INTEGER)}`);
      }
      if (query.ownerConversationId !== undefined) {
        clauses.push(`owner_conversation_id = ${push(query.ownerConversationId)}`);
      }
      if (query.ownerTaskId !== undefined) {
        clauses.push(`owner_task_id = ${push(query.ownerTaskId)}`);
      }
      const limitParam = push(limit + 1);
      const direction = start.order === "ascending" ? "ASC" : "DESC";

      return withTenantScope(this.pool, this.tenantId, async (client) => {
        const result = await client.query<{ record: string }>(
          `SELECT record
           FROM pi_durable_conversations
           WHERE ${clauses.join(" AND ")}
           ORDER BY id ${direction}
           LIMIT ${limitParam}`,
          params
        );
        return pageOf(
          result.rows.map((row) => parseJson<ConversationRecord>(row.record)),
          limit,
          start.order
        );
      });
    });
  }

  entry(
    id: EntryId,
    context: Context
  ): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined>;
  entry(
    conversationId: ConversationId,
    id: EntryId,
    context: Context
  ): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined>;
  async entry(
    idOrConversationId: EntryId | ConversationId,
    idOrContext: EntryId | Context,
    maybeContext?: Context
  ): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined> {
    const context = maybeContext ?? (idOrContext as Context);
    return this.admitRead(context, async () => {
      const entryId =
        maybeContext === undefined
          ? (idOrConversationId as EntryId)
          : typeof idOrContext === "number"
            ? (idOrContext as EntryId)
            : undefined;
      if (entryId === undefined) {
        throw new StorageRequestError("Storage.entry() requires an entry ID");
      }

      return withTenantScope(this.pool, this.tenantId, async (client) => {
        let conversation: ConversationRecord | undefined;
        if (maybeContext !== undefined) {
          const conversationId = idOrConversationId as ConversationId;
          conversation = await this.readConversation(client, conversationId);
          if (conversation === undefined) {
            throw new StorageRequestError(`Unknown conversation: ${conversationId}`);
          }
        }
        const row = await client.query<{ record: string; commit_seq: string }>(
          `SELECT record, commit_seq
           FROM pi_durable_entries
           WHERE tenant_id = $1 AND session_id = $2 AND id = $3`,
          [this.tenantId, this.sessionId, entryId]
        );
        if (!row.rows[0]) return undefined;
        const entry = parseJson<EntryRecord>(row.rows[0].record);
        if (conversation !== undefined) {
          let upperEntryId = Number.POSITIVE_INFINITY;
          while (conversation.id !== entry.conversationId) {
            if (conversation.parent === undefined) return undefined;
            upperEntryId = Math.min(upperEntryId, conversation.parent.at);
            const parent = await this.readConversation(client, conversation.parent.conversationId);
            if (parent === undefined) return undefined;
            conversation = parent;
          }
          if (entry.id > upperEntryId) return undefined;
        }
        return {
          entry,
          commitSeq: toSafeInt(row.rows[0].commit_seq, "commit_seq") as Seq
        };
      });
    });
  }

  async findLatestHeadMarker(
    conversationId: ConversationId,
    atOrBeforeEntryId: EntryId | undefined,
    context: Context
  ): Promise<(EntryRecord & { readonly head: EntryId }) | undefined> {
    return this.admitRead(context, async () => {
      return withTenantScope(this.pool, this.tenantId, async (client) => {
        let conversation = await this.readConversation(client, conversationId);
        if (conversation === undefined) {
          throw new StorageRequestError(`Unknown conversation: ${conversationId}`);
        }
        let upper: number | undefined = atOrBeforeEntryId;
        while (true) {
          const result =
            upper === undefined
              ? await client.query<{ record: string }>(
                  `SELECT record
                   FROM pi_durable_entries
                   WHERE tenant_id = $1 AND session_id = $2
                     AND conversation_id = $3 AND head IS NOT NULL
                   ORDER BY id DESC
                   LIMIT 1`,
                  [this.tenantId, this.sessionId, conversation.id]
                )
              : await client.query<{ record: string }>(
                  `SELECT record
                   FROM pi_durable_entries
                   WHERE tenant_id = $1 AND session_id = $2
                     AND conversation_id = $3 AND head IS NOT NULL AND id <= $4
                   ORDER BY id DESC
                   LIMIT 1`,
                  [this.tenantId, this.sessionId, conversation.id, upper]
                );
          if (result.rows[0]) {
            return parseJson<EntryRecord & { readonly head: EntryId }>(result.rows[0].record);
          }
          if (conversation.parent === undefined) return undefined;
          upper = upper === undefined ? conversation.parent.at : Math.min(upper, conversation.parent.at);
          const parent = await this.readConversation(client, conversation.parent.conversationId);
          if (parent === undefined) return undefined;
          conversation = parent;
        }
      });
    });
  }

  async scanEntries(
    query: EntryQuery,
    limit: number,
    cursor: Cursor | undefined,
    context: Context
  ): Promise<Page<EntryRecord, Cursor>> {
    return this.admitRead(context, async () => {
      const { order, after } = scanStart(query.order, cursor, "descending");
      return withTenantScope(this.pool, this.tenantId, async (client) => {
        if (order === "ascending") {
          return this.readEntriesAscending(client, query, limit, after);
        }
        let conversation = await this.readConversation(client, query.conversationId);
        if (conversation === undefined) {
          throw new StorageRequestError(`Unknown conversation: ${query.conversationId}`);
        }
        let upper: number | undefined = query.maxEntryId;
        if (after !== undefined) {
          upper = Math.min(upper ?? Number.MAX_SAFE_INTEGER, after - 1);
        }
        const values: EntryRecord[] = [];
        while (true) {
          const clauses = ["tenant_id = $1", "session_id = $2", "conversation_id = $3"];
          const params: unknown[] = [this.tenantId, this.sessionId, conversation.id];
          const push = (value: unknown) => {
            params.push(value);
            return `$${params.length}`;
          };
          if (query.minEntryId !== undefined) {
            clauses.push(`id >= ${push(query.minEntryId)}`);
          }
          if (upper !== undefined) {
            clauses.push(`id <= ${push(upper)}`);
          }
          const limitParam = push(limit + 1 - values.length);
          const result = await client.query<{ record: string }>(
            `SELECT record
             FROM pi_durable_entries
             WHERE ${clauses.join(" AND ")}
             ORDER BY id DESC
             LIMIT ${limitParam}`,
            params
          );
          for (const row of result.rows) values.push(parseJson<EntryRecord>(row.record));
          if (values.length > limit || conversation.parent === undefined) break;
          upper = upper === undefined ? conversation.parent.at : Math.min(upper, conversation.parent.at);
          if (query.minEntryId !== undefined && upper < query.minEntryId) break;
          const parent = await this.readConversation(client, conversation.parent.conversationId);
          if (parent === undefined) break;
          conversation = parent;
        }
        return pageOf(values, limit, "descending");
      });
    });
  }

  async task(
    id: TaskId,
    context: Context
  ): Promise<TaskRecord<JsonValue, JsonValue, JsonValue> | undefined> {
    return this.admitRead(context, async () => {
      return withTenantScope(this.pool, this.tenantId, async (client) => {
        const result = await client.query<{ record: string }>(
          `SELECT record
           FROM pi_durable_tasks
           WHERE tenant_id = $1 AND session_id = $2 AND id = $3`,
          [this.tenantId, this.sessionId, id]
        );
        return result.rows[0] ? parseJson<TaskRecord<JsonValue, JsonValue, JsonValue>>(result.rows[0].record) : undefined;
      });
    });
  }

  async scanTasks(
    query: TaskQuery,
    limit: number,
    cursor: Cursor | undefined,
    context: Context
  ): Promise<Page<TaskRecord<JsonValue, JsonValue, JsonValue>, Cursor>> {
    return this.admitRead(context, async () => {
      if (query.kind !== undefined) assertCleanIndexedString(query.kind, "task kind");
      const start = scanStart(query.order, cursor, "ascending");
      const clauses = ["tenant_id = $1", "session_id = $2"];
      const params: unknown[] = [this.tenantId, this.sessionId];
      const push = (value: unknown) => {
        params.push(value);
        return `$${params.length}`;
      };

      if (start.order === "ascending") {
        clauses.push(`id > ${push(start.after ?? -1)}`);
      } else {
        clauses.push(`id < ${push(start.after ?? Number.MAX_SAFE_INTEGER)}`);
      }
      if (query.conversationId !== undefined) {
        clauses.push(`conversation_id = ${push(query.conversationId)}`);
      }
      if (query.kind !== undefined) {
        clauses.push(`kind = ${push(query.kind)}`);
      }
      if (query.status !== undefined) {
        clauses.push(`status = ${push(query.status)}`);
      }
      if (query.abortRequested !== undefined) {
        clauses.push(`abort_requested = ${push(query.abortRequested)}`);
      }
      if (query.background !== undefined) {
        clauses.push(`background = ${push(query.background)}`);
      }
      const limitParam = push(limit + 1);
      const direction = start.order === "ascending" ? "ASC" : "DESC";

      return withTenantScope(this.pool, this.tenantId, async (client) => {
        const result = await client.query<{ record: string }>(
          `SELECT record
           FROM pi_durable_tasks
           WHERE ${clauses.join(" AND ")}
           ORDER BY id ${direction}
           LIMIT ${limitParam}`,
          params
        );
        return pageOf(
          result.rows.map((row) => parseJson<TaskRecord<JsonValue, JsonValue, JsonValue>>(row.record)),
          limit,
          start.order
        );
      });
    });
  }

  async submission(id: SubmissionId, context: Context): Promise<SubmissionRecord | undefined> {
    return this.admitRead(context, async () => {
      return withTenantScope(this.pool, this.tenantId, async (client) => {
        const result = await client.query<{ record: string }>(
          `SELECT record
           FROM pi_durable_submissions
           WHERE tenant_id = $1 AND session_id = $2 AND id = $3`,
          [this.tenantId, this.sessionId, id]
        );
        return result.rows[0] ? parseJson<SubmissionRecord>(result.rows[0].record) : undefined;
      });
    });
  }

  async scanSubmissions(
    query: SubmissionQuery,
    limit: number,
    cursor: Cursor | undefined,
    context: Context
  ): Promise<Page<SubmissionRecord, Cursor>> {
    return this.admitRead(context, async () => {
      const start = scanStart(query.order, cursor, "ascending");
      const clauses = ["tenant_id = $1", "session_id = $2"];
      const params: unknown[] = [this.tenantId, this.sessionId];
      const push = (value: unknown) => {
        params.push(value);
        return `$${params.length}`;
      };

      if (start.order === "ascending") {
        clauses.push(`id > ${push(start.after ?? -1)}`);
      } else {
        clauses.push(`id < ${push(start.after ?? Number.MAX_SAFE_INTEGER)}`);
      }
      if (query.conversationId !== undefined) {
        clauses.push(`conversation_id = ${push(query.conversationId)}`);
      }
      if (query.status !== undefined) {
        clauses.push(`status = ${push(query.status)}`);
      }
      const limitParam = push(limit + 1);
      const direction = start.order === "ascending" ? "ASC" : "DESC";

      return withTenantScope(this.pool, this.tenantId, async (client) => {
        const result = await client.query<{ record: string }>(
          `SELECT record
           FROM pi_durable_submissions
           WHERE ${clauses.join(" AND ")}
           ORDER BY id ${direction}
           LIMIT ${limitParam}`,
          params
        );
        return pageOf(
          result.rows.map((row) => parseJson<SubmissionRecord>(row.record)),
          limit,
          start.order
        );
      });
    });
  }

  async submissionByRequest(
    conversationId: ConversationId,
    requestId: string,
    context: Context
  ): Promise<SubmissionRecord | undefined> {
    return this.admitRead(context, async () => {
      if (requestId === "") {
        throw new StorageRequestError("Invalid requestId: empty");
      }
      assertCleanIndexedString(requestId, "requestId");
      return withTenantScope(this.pool, this.tenantId, async (client) => {
        const result = await client.query<{ record: string }>(
          `SELECT record
           FROM pi_durable_submissions
           WHERE tenant_id = $1 AND session_id = $2
             AND conversation_id = $3 AND request_id = $4
           LIMIT 1`,
          [this.tenantId, this.sessionId, conversationId, requestId]
        );
        return result.rows[0] ? parseJson<SubmissionRecord>(result.rows[0].record) : undefined;
      });
    });
  }

  async findDocument(
    address: DocumentAddress,
    at: DocumentPoint,
    context: Context
  ): Promise<DocumentRecord | undefined> {
    return this.admitRead(context, async () => {
      assertCleanIndexedString(address.kind, "document kind");
      if (address.key !== undefined) {
        if (address.key === "") {
          throw new StorageRequestError("Invalid document key: empty");
        }
        assertCleanIndexedString(address.key, "document key");
      }
      const parts = addressParts(address);
      return withTenantScope(this.pool, this.tenantId, async (client) => {
        const result =
          at === "current"
            ? await client.query<{ record: string }>(
                `SELECT record
                 FROM pi_durable_documents
                 WHERE tenant_id = $1 AND session_id = $2
                   AND kind = $3 AND scope_kind = $4 AND owner_id = $5
                   AND family = $6 AND key_value = $7
                   AND retired_at IS NULL
                 ORDER BY created_at DESC
                 LIMIT 1`,
                [
                  this.tenantId,
                  this.sessionId,
                  parts.kind,
                  parts.scopeKind,
                  parts.ownerId,
                  parts.family,
                  parts.keyValue
                ]
              )
            : await client.query<{ record: string }>(
                `SELECT record
                 FROM pi_durable_documents
                 WHERE tenant_id = $1 AND session_id = $2
                   AND kind = $3 AND scope_kind = $4 AND owner_id = $5
                   AND family = $6 AND key_value = $7
                   AND created_at <= $8 AND (retired_at IS NULL OR retired_at > $8)
                 ORDER BY created_at DESC
                 LIMIT 1`,
                [
                  this.tenantId,
                  this.sessionId,
                  parts.kind,
                  parts.scopeKind,
                  parts.ownerId,
                  parts.family,
                  parts.keyValue,
                  at
                ]
              );
        return result.rows[0] ? parseJson<DocumentRecord>(result.rows[0].record) : undefined;
      });
    });
  }

  async document(id: DocumentId, at: DocumentPoint, context: Context): Promise<StoredDocument | undefined> {
    return this.admitRead(context, async () => {
      return withTenantScope(this.pool, this.tenantId, async (client) => {
        return this.materializeDocument(client, id, at);
      });
    });
  }

  async scanDocuments(
    query: DocumentQuery,
    limit: number,
    cursor: Cursor | undefined,
    context: Context
  ): Promise<Page<DocumentRecord, Cursor>> {
    return this.admitRead(context, async () => {
      if (query.kind !== undefined) assertCleanIndexedString(query.kind, "document kind");
      const scope = scopeColumns(query.scope);
      const clauses = [
        "tenant_id = $1",
        "session_id = $2",
        "scope_kind = $3",
        "owner_id = $4",
        "id > $5"
      ];
      const params: unknown[] = [
        this.tenantId,
        this.sessionId,
        scope.scopeKind,
        scope.ownerId,
        cursorId(cursor) ?? -1
      ];
      const push = (value: unknown) => {
        params.push(value);
        return `$${params.length}`;
      };
      if (query.kind !== undefined) {
        clauses.push(`kind = ${push(query.kind)}`);
      }
      if (query.at === "current") {
        clauses.push("retired_at IS NULL");
      } else {
        const atParam = push(query.at);
        clauses.push(`created_at <= ${atParam}`, `(retired_at IS NULL OR retired_at > ${atParam})`);
      }
      const limitParam = push(limit + 1);

      return withTenantScope(this.pool, this.tenantId, async (client) => {
        const result = await client.query<{ record: string }>(
          `SELECT record
           FROM pi_durable_documents
           WHERE ${clauses.join(" AND ")}
           ORDER BY id ASC
           LIMIT ${limitParam}`,
          params
        );
        return pageOf(
          result.rows.map((row) => parseJson<DocumentRecord>(row.record)),
          limit,
          "ascending"
        );
      });
    });
  }

  close(_context: Context): Promise<void> {
    if (this.closing === undefined) {
      this.closed = true;
      this.closing = this.drainReads();
    }
    return this.closing;
  }

  private async drainReads(): Promise<void> {
    if (this.admittedReads > 0) {
      await new Promise<void>((resolve) => {
        this.readsDrained = resolve;
      });
    }
  }

  private async admitRead<T>(context: Context, read: () => Promise<T>): Promise<T> {
    this.assertOpen();
    throwIfAborted(context);
    this.admittedReads++;
    try {
      return await read();
    } finally {
      if (--this.admittedReads === 0) {
        this.readsDrained?.();
      }
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("PostgresDurableStorage is closed");
    }
  }

  private async readConversation(
    client: PoolClient,
    id: ConversationId
  ): Promise<ConversationRecord | undefined> {
    const result = await client.query<{ record: string }>(
      `SELECT record
       FROM pi_durable_conversations
       WHERE tenant_id = $1 AND session_id = $2 AND id = $3`,
      [this.tenantId, this.sessionId, id]
    );
    return result.rows[0] ? parseJson<ConversationRecord>(result.rows[0].record) : undefined;
  }

  private async readEntriesAscending(
    client: PoolClient,
    query: EntryQuery,
    limit: number,
    after: number | undefined
  ): Promise<Page<EntryRecord, Cursor>> {
    const segments: Array<{ conversationId: ConversationId; upper: number | undefined }> = [];
    let conversation = await this.readConversation(client, query.conversationId);
    if (conversation === undefined) {
      throw new StorageRequestError(`Unknown conversation: ${query.conversationId}`);
    }
    let upper: number | undefined = query.maxEntryId;
    while (true) {
      segments.push({ conversationId: conversation.id, upper });
      if (conversation.parent === undefined) break;
      upper = upper === undefined ? conversation.parent.at : Math.min(upper, conversation.parent.at);
      if (query.minEntryId !== undefined && upper < query.minEntryId) break;
      const parent = await this.readConversation(client, conversation.parent.conversationId);
      if (parent === undefined) break;
      conversation = parent;
    }

    let lower: number | undefined = query.minEntryId;
    if (after !== undefined) {
      lower = Math.max(lower ?? after + 1, after + 1);
    }

    const values: EntryRecord[] = [];
    for (const segment of segments.reverse()) {
      const clauses = ["tenant_id = $1", "session_id = $2", "conversation_id = $3"];
      const params: unknown[] = [this.tenantId, this.sessionId, segment.conversationId];
      const push = (value: unknown) => {
        params.push(value);
        return `$${params.length}`;
      };
      if (lower !== undefined) clauses.push(`id >= ${push(lower)}`);
      if (segment.upper !== undefined) clauses.push(`id <= ${push(segment.upper)}`);
      const limitParam = push(limit + 1 - values.length);
      const result = await client.query<{ record: string }>(
        `SELECT record
         FROM pi_durable_entries
         WHERE ${clauses.join(" AND ")}
         ORDER BY id ASC
         LIMIT ${limitParam}`,
        params
      );
      for (const row of result.rows) values.push(parseJson<EntryRecord>(row.record));
      if (values.length > limit) break;
    }
    return pageOf(values, limit, "ascending");
  }

  private async materializeDocument(
    client: PoolClient,
    id: DocumentId,
    at: DocumentPoint
  ): Promise<StoredDocument | undefined> {
    const docResult = await client.query<{ record: string }>(
      `SELECT record
       FROM pi_durable_documents
       WHERE tenant_id = $1 AND session_id = $2 AND id = $3`,
      [this.tenantId, this.sessionId, id]
    );
    if (!docResult.rows[0]) return undefined;
    const record = parseJson<DocumentRecord>(docResult.rows[0].record);
    if (at !== "current" && isCurrentOnly(record)) {
      throw new StorageRequestError(`Document ${id} does not retain historical content`);
    }
    if (!isAliveAt(record, at)) return undefined;

    const upper = at === "current" ? Number.MAX_SAFE_INTEGER : at;
    const baseResult = await client.query<{
      seq: string;
      kind: string;
      version: number;
      content: string;
    }>(
      `SELECT seq, kind, version, content
       FROM pi_durable_document_revisions
       WHERE tenant_id = $1 AND session_id = $2
         AND document_id = $3 AND kind = 'base' AND seq <= $4
       ORDER BY seq DESC
       LIMIT 1`,
      [this.tenantId, this.sessionId, id, upper]
    );
    const base = baseResult.rows[0];
    if (!base) {
      throw new Error(`Document ${id} is missing a required base`);
    }
    const baseSeq = toSafeInt(base.seq, "revision_seq");
    let value = parseJson<JsonObject>(base.content);

    const tailResult = await client.query<{
      seq: string;
      kind: string;
      version: number;
      content: string;
    }>(
      `SELECT seq, kind, version, content
       FROM pi_durable_document_revisions
       WHERE tenant_id = $1 AND session_id = $2
         AND document_id = $3 AND seq > $4 AND seq <= $5
       ORDER BY seq ASC`,
      [this.tenantId, this.sessionId, id, baseSeq, upper]
    );
    for (const revision of tailResult.rows) {
      if (revision.kind !== "delta" || revision.version !== base.version) {
        throw new Error(`Document ${id} crosses a stored version boundary without a base`);
      }
      value = apply(value, parseJson<readonly Op[]>(revision.content));
    }

    return {
      record,
      version: base.version,
      value,
      deltasSinceBase: tailResult.rows.length
    };
  }

  private async checkBatch(
    client: PoolClient,
    state: PostgresCommitState,
    pending: PostgresPendingWrites,
    writes: readonly StorageWrite[]
  ): Promise<{ kind: "checked"; actions: Map<DocumentId, DocumentAction> } | { kind: "refused"; refused: unknown }> {
    let actions: Map<DocumentId, DocumentAction>;
    try {
      actions = prepareDocumentActions(writes);
      state.check(writes, actions);
    } catch (error) {
      return { kind: "refused", refused: error };
    }

    if (![...actions.values()].some((action) => action.copy !== undefined)) {
      return { kind: "checked", actions };
    }

    await pending.flush(client, this.tenantId, this.sessionId);
    const dbFailed = { current: false };
    const watchedClient = {
      query: async (...args: Parameters<PoolClient["query"]>) => {
        try {
          return await client.query(...args);
        } catch (error) {
          dbFailed.current = true;
          throw error;
        }
      }
    } as unknown as PoolClient;

    try {
      await this.resolveCopies(watchedClient, actions);
    } catch (error) {
      if (dbFailed.current) throw error;
      return { kind: "refused", refused: error };
    }
    return { kind: "checked", actions };
  }

  private async resolveCopies(client: PoolClient, actions: Map<DocumentId, DocumentAction>): Promise<void> {
    for (const [id, action] of actions) {
      if (action.copy === undefined) continue;
      try {
        const stored = await this.materializeDocument(client, action.copy.id, action.copy.at);
        if (stored === undefined) {
          throw new Error(`Fork source document ${action.copy.id} cannot be read`);
        }
        const create = action.create!;
        if (
          stored.record.scope.kind !== "conversation" ||
          create.scope.kind !== "conversation" ||
          stored.record.kind !== create.kind ||
          stored.record.key !== create.key ||
          stored.record.history !== create.history ||
          stored.record.fork !== create.fork
        ) {
          throw new Error(`Fork source document ${action.copy.id} does not match the copied record`);
        }
        action.content = { kind: "base", version: stored.version, value: stored.value };
      } catch (error) {
        throw new Error(`Document copy ${id} was rejected`, { cause: error });
      }
    }
  }

  private candidateNextId(writes: readonly StorageWrite[]): number {
    let nextId = this.nextId;
    for (const write of writes) {
      const id = claimOf(write)?.id;
      if (id !== undefined) nextId = Math.max(nextId, id + 1);
    }
    return nextId;
  }
}
