// Cross-tenant Pi Durable wake worker.
//
// Polls `pi_durable_sessions` (via `privilegedDb` for cross-tenant discovery,
// identical to `staleApprovalSweeper` and `SchedulerWorker`) for personal
// sessions with runnable (`wake_active = true`) or due sleeping
// (`wake_at <= now()`) Pi Durable work, acquires a fenced
// `SessionExecutionStore` lease under `app_user` + RLS, and advances due
// tasks on any healthy replica while actively heartbeating and aborting on
// lease loss.

import type { FastifyBaseLogger } from "fastify";
import type { Pool } from "pg";

import { SessionExecutionError, type SessionExecution, type SessionExecutionStore } from "../session-execution-store.js";

export type DueDurableWake = {
  tenantId: string;
  sessionId: string;
  userId: string;
  wakeAt: Date | null;
};

export type PiDurableWakeRunner = {
  wakeDurableSession(input: {
    tenantId: string;
    sessionId: string;
    userId: string;
    execution: SessionExecution;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<{ wake: { active: boolean; at?: number } }>;
};

export type PiDurableWakeWorkerDeps = {
  /**
   * Privileged pool used ONLY for cross-tenant discovery of due wake rows
   * (`pi_durable_sessions` joined with `sessions`, `session_executions`, and
   * `local_identities`). All actual session reads/writes execute through
   * `app_user` + RLS inside `SessionExecutionStore` and `PiDurableRuntimeAdapter`.
   */
  privilegedDb: Pick<Pool, "query">;
  executions: Pick<SessionExecutionStore, "acquire" | "heartbeat" | "release">;
  runtime: PiDurableWakeRunner;
  logger: FastifyBaseLogger;
  leaseMs: number;
  heartbeatMs: number;
  maxConcurrent?: number;
  wakeTimeoutMs?: number;
  /** MAX_RUNNING_TURNS_PER_USER and MAX_RUNNING_TURNS_PER_TENANT: a wake counts as a running turn. */
  caps?: { perUser: number; perTenant: number };
};

const DEFAULT_MAX_CONCURRENT = 4;
/** How long a user at a running-turn cap is skipped, so other users' wakes get the slots. */
const CAPPED_USER_SKIP_MS = 30_000;
/** Discovery reads this many candidates per free slot, so skipped users do not starve others. */
const CANDIDATES_PER_SLOT = 4;

function selectFairCandidates(rows: readonly DueDurableWake[], limit: number): DueDurableWake[] {
  if (rows.length <= limit) return [...rows];
  const byTenant = new Map<string, DueDurableWake[]>();
  const tenantOrder: string[] = [];
  for (const row of rows) {
    let queue = byTenant.get(row.tenantId);
    if (!queue) {
      queue = [];
      byTenant.set(row.tenantId, queue);
      tenantOrder.push(row.tenantId);
    }
    queue.push(row);
  }

  const selected: DueDurableWake[] = [];
  let cursor = 0;
  while (selected.length < limit && tenantOrder.length > 0) {
    const idx = cursor % tenantOrder.length;
    const tenantId = tenantOrder[idx]!;
    const queue = byTenant.get(tenantId)!;
    const next = queue.shift();
    if (next) {
      selected.push(next);
    }
    if (queue.length === 0) {
      tenantOrder.splice(idx, 1);
      byTenant.delete(tenantId);
    } else {
      cursor = idx + 1;
    }
  }
  return selected;
}

export class PiDurableWakeWorker {
  private readonly maxConcurrent: number;
  private readonly inFlight = new Map<string, Promise<void>>();
  /** `${tenantId}:${userId}` -> time until which a capped user is skipped. */
  private readonly cappedUsers = new Map<string, number>();
  private readonly stopAbort = new AbortController();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private stopped = false;

  constructor(private readonly deps: PiDurableWakeWorkerDeps) {
    this.maxConcurrent = Math.max(1, deps.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
  }

  start(pollIntervalMs: number): void {
    if (this.stopped || this.timer) return;
    const interval = Math.max(250, pollIntervalMs);
    this.timer = setInterval(() => {
      void this.tick();
    }, interval);
    this.timer.unref?.();
    void this.tick();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.stopAbort.abort(new Error("PiDurableWakeWorker stopped"));
    await Promise.allSettled([...this.inFlight.values()]);
  }

  /**
   * Runs one discovery + dispatch cycle. Exported for deterministic unit and
   * PostgreSQL integration tests.
   */
  async tick(): Promise<number> {
    if (this.stopped || this.ticking) return 0;
    const availableSlots = this.maxConcurrent - this.inFlight.size;
    if (availableSlots <= 0) return 0;

    this.ticking = true;
    try {
      const now = Date.now();
      for (const [key, until] of this.cappedUsers) {
        if (until <= now) this.cappedUsers.delete(key);
      }
      // The query leaves out capped users and running sessions before its row
      // limit, so they cannot fill it. It reads more rows than free slots; the
      // filter below drops rows that changed during the query, then the worker
      // picks round-robin across tenants for the free slots.
      const rows = await this.findDueSessions(
        availableSlots * CANDIDATES_PER_SLOT,
        [...this.cappedUsers.keys()],
        [...this.inFlight.keys()]
      );
      const candidates = selectFairCandidates(
        rows.filter(
          (row) =>
            !this.cappedUsers.has(`${row.tenantId}:${row.userId}`) &&
            !this.inFlight.has(`${row.tenantId}:${row.sessionId}`)
        ),
        availableSlots
      );
      let dispatched = 0;
      for (const candidate of candidates) {
        if (this.stopped) break;
        const inFlightKey = `${candidate.tenantId}:${candidate.sessionId}`;
        if (this.inFlight.has(inFlightKey)) continue;
        if (this.inFlight.size >= this.maxConcurrent) break;

        dispatched++;
        const run = this.wakeOne(candidate).finally(() => {
          this.inFlight.delete(inFlightKey);
        });
        this.inFlight.set(inFlightKey, run);
      }
      return dispatched;
    } catch (err) {
      this.deps.logger.error({ err }, "Pi Durable wake discovery tick failed");
      return 0;
    } finally {
      this.ticking = false;
    }
  }

  /** Waits for all currently dispatched wakes to settle (useful for tests). */
  async waitForInFlight(): Promise<void> {
    await Promise.allSettled([...this.inFlight.values()]);
  }

  /**
   * `excludedUsers` and `excludedSessions` hold `tenantId:userId` and
   * `tenantId:sessionId` keys.
   */
  private async findDueSessions(
    limit: number,
    excludedUsers: string[],
    excludedSessions: string[]
  ): Promise<DueDurableWake[]> {
    const result = await this.deps.privilegedDb.query<{
      tenant_id: string;
      session_id: string;
      user_id: string;
      wake_at: Date | null;
    }>(
      `WITH eligible AS (
         SELECT ps.tenant_id,
                ps.session_id,
                s.user_id,
                ps.wake_at,
                ps.wake_retry_after,
                ps.updated_at,
                ROW_NUMBER() OVER (
                  PARTITION BY ps.tenant_id
                  ORDER BY ps.wake_retry_after ASC NULLS FIRST, ps.wake_at ASC NULLS FIRST, ps.updated_at ASC
                ) AS tenant_rank
         FROM pi_durable_sessions ps
         JOIN sessions s
           ON s.tenant_id = ps.tenant_id
          AND s.session_id = ps.session_id
         WHERE (ps.wake_active = true OR (ps.wake_at IS NOT NULL AND ps.wake_at <= now()))
           AND (ps.wake_retry_after IS NULL OR ps.wake_retry_after <= now())
           AND s.status = 'active'
           AND s.project_id IS NULL
           AND NOT ((ps.tenant_id::text || ':' || s.user_id::text) = ANY($2::text[]))
           AND NOT ((ps.tenant_id::text || ':' || ps.session_id::text) = ANY($3::text[]))
           AND NOT EXISTS (
             SELECT 1
             FROM session_executions e
             WHERE e.tenant_id = ps.tenant_id
               AND e.session_id = ps.session_id
               AND e.status IN ('active', 'stopping')
               AND e.expires_at > clock_timestamp()
           )
           AND (
             ps.wake_execution_id IS NULL
             OR NOT EXISTS (
               SELECT 1
               FROM session_executions se
               WHERE se.tenant_id = ps.tenant_id
                 AND se.session_id = ps.session_id
                 AND se.execution_id = ps.wake_execution_id
                 AND se.stop_reason IN ('security_change', 'cancelled')
             )
           )
           AND NOT EXISTS (
             SELECT 1
             FROM local_identities li
             WHERE li.tenant_id = ps.tenant_id
               AND li.user_id = s.user_id
               AND (
                 li.status <> 'active'
                 OR (
                   ps.wake_owner_security_version IS NOT NULL
                   AND li.security_version <> ps.wake_owner_security_version
                 )
               )
           )
       )
       SELECT tenant_id, session_id, user_id, wake_at
       FROM eligible
       ORDER BY tenant_rank ASC, wake_retry_after ASC NULLS FIRST, wake_at ASC NULLS FIRST, updated_at ASC
       LIMIT $1`,
      [limit, excludedUsers, excludedSessions]
    );
    const candidates = result.rows.map((row) => ({
      tenantId: row.tenant_id,
      sessionId: row.session_id,
      userId: row.user_id,
      wakeAt: row.wake_at
    }));
    return candidates;
  }

  private async wakeOne(candidate: DueDurableWake): Promise<void> {
    const acquireStartedAt = Date.now();
    let lease: SessionExecution;
    try {
      lease = await this.deps.executions.acquire(
        {
          tenantId: candidate.tenantId,
          sessionId: candidate.sessionId,
          userId: candidate.userId
        },
        this.deps.leaseMs,
        this.deps.caps,
        "scheduled"
      );
    } catch (err) {
      if (err instanceof SessionExecutionError && err.code === "running_turn_limit") {
        this.cappedUsers.set(`${candidate.tenantId}:${candidate.userId}`, Date.now() + CAPPED_USER_SKIP_MS);
      }
      if (err instanceof SessionExecutionError) {
        this.deps.logger.debug(
          { code: err.code, tenantId: candidate.tenantId, sessionId: candidate.sessionId },
          "Skipped Pi Durable wake candidate because execution lease could not be acquired"
        );
        return;
      }
      this.deps.logger.warn(
        { err, tenantId: candidate.tenantId, sessionId: candidate.sessionId },
        "Failed to acquire execution lease for Pi Durable wake"
      );
      return;
    }

    const wakeAbort = new AbortController();
    const onStopAbort = () => wakeAbort.abort(this.stopAbort.signal.reason);
    if (this.stopAbort.signal.aborted) {
      wakeAbort.abort(this.stopAbort.signal.reason);
    } else {
      this.stopAbort.signal.addEventListener("abort", onStopAbort, { once: true });
    }

    const safetyMarginMs = Math.min(250, Math.floor(this.deps.leaseMs / 4));
    let heartbeatInFlight = false;
    let leaseDeadlineTimer: NodeJS.Timeout | null = null;
    // Anchor the deadline to when the acquire/heartbeat request STARTED (before
    // DB round-trip latency), never when the response arrived, so a slow
    // heartbeat cannot extend the local deadline past PostgreSQL's `expires_at`.
    const armLeaseDeadline = (leaseStartedAt: number) => {
      if (leaseDeadlineTimer) clearTimeout(leaseDeadlineTimer);
      const remainingMs = Math.max(1, leaseStartedAt + this.deps.leaseMs - Date.now() - safetyMarginMs);
      leaseDeadlineTimer = setTimeout(() => {
        if (!wakeAbort.signal.aborted) {
          this.deps.logger.warn(
            { tenantId: candidate.tenantId, sessionId: candidate.sessionId, executionId: lease.executionId },
            "Pi Durable wake execution lease deadline exceeded; aborting in-flight wake"
          );
          wakeAbort.abort(new Error("Pi Durable wake execution lease deadline exceeded"));
        }
      }, remainingMs);
      leaseDeadlineTimer.unref?.();
    };
    armLeaseDeadline(acquireStartedAt);

    const heartbeatTimer = setInterval(() => {
      if (wakeAbort.signal.aborted || heartbeatInFlight) return;
      heartbeatInFlight = true;
      const attemptStartedAt = Date.now();
      void this.deps.executions
        .heartbeat(lease, this.deps.leaseMs)
        .then((alive) => {
          if (alive) {
            if (!wakeAbort.signal.aborted) armLeaseDeadline(attemptStartedAt);
            return;
          }
          this.deps.logger.warn(
            { tenantId: candidate.tenantId, sessionId: candidate.sessionId, executionId: lease.executionId },
            "Pi Durable wake execution lease lost; aborting in-flight wake"
          );
          wakeAbort.abort(new Error("Pi Durable wake execution lease lost"));
        })
        .catch((err: unknown) => {
          this.deps.logger.warn(
            { err, sessionId: candidate.sessionId, executionId: lease.executionId },
            "Pi Durable wake execution heartbeat failed"
          );
        })
        .finally(() => {
          heartbeatInFlight = false;
        });
    }, Math.max(500, this.deps.heartbeatMs));
    heartbeatTimer.unref?.();

    try {
      await this.deps.runtime.wakeDurableSession({
        tenantId: candidate.tenantId,
        sessionId: candidate.sessionId,
        userId: candidate.userId,
        execution: lease,
        signal: wakeAbort.signal,
        timeoutMs: this.deps.wakeTimeoutMs
      });
    } catch (err) {
      if (!wakeAbort.signal.aborted) {
        this.deps.logger.warn(
          { err, tenantId: candidate.tenantId, sessionId: candidate.sessionId },
          "Pi Durable wake execution failed"
        );
      }
    } finally {
      clearInterval(heartbeatTimer);
      if (leaseDeadlineTimer) clearTimeout(leaseDeadlineTimer);
      this.stopAbort.signal.removeEventListener("abort", onStopAbort);
      await this.deps.executions.release(lease).catch((err: unknown) => {
        this.deps.logger.warn(
          { err, sessionId: candidate.sessionId, executionId: lease.executionId },
          "Failed to release execution lease after Pi Durable wake"
        );
      });
    }
  }
}
