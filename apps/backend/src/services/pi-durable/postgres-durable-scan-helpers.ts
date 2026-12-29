import type { Context } from "@earendil-works/chord/context";
import {
  StorageRequestError,
  type Cursor,
  type DocumentPoint,
  type DocumentRecord,
  type Page,
  type ScanOrder
} from "@earendil-works/pi-durable";
import type { PoolClient } from "pg";

import {
  lockExecutionForCheckpointWrite,
  SessionExecutionError,
  type CheckpointWriteFence
} from "../session-execution-store.js";
import { toSafeInt } from "./postgres-storage-commit.js";

export function assertValidFence(fence: CheckpointWriteFence, tenantId: string, sessionId: string): void {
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

export function assertCleanIndexedString(value: string, label: string): void {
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

export function scanStart(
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

export function cursorId(cursor: Cursor | undefined): number | undefined {
  if (cursor === undefined) return undefined;
  const after = cursor.after;
  if (after === undefined) return undefined;
  if (typeof after !== "number" || !Number.isSafeInteger(after)) {
    throw new StorageRequestError("Invalid storage cursor");
  }
  return after;
}

export function nextCursor(id: number, order: ScanOrder): Cursor {
  return { after: id, order };
}

export function pageOf<T extends { id: number }>(
  values: readonly T[],
  limit: number,
  order: ScanOrder = "ascending"
): Page<T, Cursor> {
  const items = values.slice(0, limit);
  if (values.length <= limit) return { items };
  return { items, next: nextCursor(items.at(-1)!.id, order) };
}

export function isAliveAt(record: DocumentRecord, at: DocumentPoint): boolean {
  if (at === "current") return record.retiredAt === undefined;
  return record.createdAt <= at && (record.retiredAt === undefined || at < record.retiredAt);
}

/**
 * Locks parent rows and active execution lease in Cogniplane's strict global order:
 *   tenants (FOR KEY SHARE) -> sessions (FOR KEY SHARE) -> session_executions (FOR SHARE)
 */
export async function lockParentsAndExecution(client: PoolClient, fence: CheckpointWriteFence): Promise<void> {
  await lockParents(client, fence.tenantId, fence.sessionId);
  await lockExecutionForCheckpointWrite(client, fence);
}

/** tenants (FOR KEY SHARE) -> sessions (FOR KEY SHARE), the first steps of the global lock order. */
export async function lockParents(client: PoolClient, tenantId: string, sessionId: string): Promise<void> {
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
export async function insertSessionIfMissing(client: PoolClient, tenantId: string, sessionId: string): Promise<void> {
  await client.query(
    `INSERT INTO pi_durable_sessions (tenant_id, session_id)
     VALUES ($1, $2)
     ON CONFLICT (tenant_id, session_id) DO NOTHING`,
    [tenantId, sessionId]
  );
}

export async function ensureAndLockSessionHeader(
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

export function throwIfAborted(context: Context): void {
  context.abortSignal?.throwIfAborted();
}
