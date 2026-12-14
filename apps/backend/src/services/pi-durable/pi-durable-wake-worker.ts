// Cross-tenant Pi Durable wake worker.
//
// Polls `pi_durable_sessions` (via `privilegedDb` for cross-tenant discovery,
// identical to `staleApprovalSweeper` and `SchedulerWorker`) for personal
// sessions whose durable `wake_active = true` and `wake_at <= now()`, acquires
// a fenced `SessionExecutionStore` lease under `app_user` + RLS, and advances
// due sleeping/pending Pi Durable tasks on any healthy replica.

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
   * (`pi_durable_sessions` joined with `sessions` and `session_executions`).
   * All actual session reads/writes execute through `app_user` + RLS inside
   * `SessionExecutionStore` and `PiDurableRuntimeAdapter`.
   */
  privilegedDb: Pick<Pool, "query">;
  executions: Pick<SessionExecutionStore, "acquire" | "heartbeat" | "release">;
  runtime: PiDurableWakeRunner;
  logger: FastifyBaseLogger;
  leaseMs: number;
  heartbeatMs: number;
  maxConcurrent?: number;
  wakeTimeoutMs?: number;
};

const DEFAULT_MAX_CONCURRENT = 4;

export class PiDurableWakeWorker {
  private readonly maxConcurrent: number;
  private readonly inFlight = new Map<string, Promise<void>>();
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
      const candidates = await this.findDueSessions(availableSlots);
      let dispatched = 0;
      for (const candidate of candidates) {
        if (this.stopped) break;
        if (this.inFlight.has(candidate.sessionId)) continue;
        if (this.inFlight.size >= this.maxConcurrent) break;

        dispatched++;
        const run = this.wakeOne(candidate).finally(() => {
          this.inFlight.delete(candidate.sessionId);
        });
        this.inFlight.set(candidate.sessionId, run);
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

  private async findDueSessions(limit: number): Promise<DueDurableWake[]> {
    const result = await this.deps.privilegedDb.query<{
      tenant_id: string;
      session_id: string;
      user_id: string;
      wake_at: Date | null;
    }>(
      `SELECT ps.tenant_id, ps.session_id, s.user_id, ps.wake_at
       FROM pi_durable_sessions ps
       JOIN sessions s
         ON s.tenant_id = ps.tenant_id
        AND s.session_id = ps.session_id
       WHERE ps.wake_active = true
         AND (ps.wake_at IS NULL OR ps.wake_at <= now())
         AND s.status = 'active'
         AND s.project_id IS NULL
         AND NOT EXISTS (
           SELECT 1
           FROM session_executions e
           WHERE e.tenant_id = ps.tenant_id
             AND e.session_id = ps.session_id
             AND e.status = 'active'
             AND e.expires_at > clock_timestamp()
         )
       ORDER BY ps.wake_at ASC NULLS FIRST, ps.updated_at ASC
       LIMIT $1`,
      [limit]
    );
    return result.rows.map((row) => ({
      tenantId: row.tenant_id,
      sessionId: row.session_id,
      userId: row.user_id,
      wakeAt: row.wake_at
    }));
  }

  private async wakeOne(candidate: DueDurableWake): Promise<void> {
    let lease: SessionExecution;
    try {
      lease = await this.deps.executions.acquire(
        {
          tenantId: candidate.tenantId,
          sessionId: candidate.sessionId,
          userId: candidate.userId
        },
        this.deps.leaseMs,
        undefined,
        "scheduled"
      );
    } catch (err) {
      if (err instanceof SessionExecutionError) {
        // Another replica won the lease or session became unavailable.
        return;
      }
      this.deps.logger.warn(
        { err, tenantId: candidate.tenantId, sessionId: candidate.sessionId },
        "Failed to acquire execution lease for Pi Durable wake"
      );
      return;
    }

    const heartbeatTimer = setInterval(() => {
      void this.deps.executions.heartbeat(lease, this.deps.leaseMs).catch((err: unknown) => {
        this.deps.logger.warn(
          { err, sessionId: candidate.sessionId, executionId: lease.executionId },
          "Pi Durable wake execution heartbeat failed"
        );
      });
    }, Math.max(500, this.deps.heartbeatMs));
    heartbeatTimer.unref?.();

    try {
      await this.deps.runtime.wakeDurableSession({
        tenantId: candidate.tenantId,
        sessionId: candidate.sessionId,
        userId: candidate.userId,
        execution: lease,
        signal: this.stopAbort.signal,
        timeoutMs: this.deps.wakeTimeoutMs
      });
    } catch (err) {
      if (!this.stopAbort.signal.aborted) {
        this.deps.logger.warn(
          { err, tenantId: candidate.tenantId, sessionId: candidate.sessionId },
          "Pi Durable wake execution failed"
        );
      }
    } finally {
      clearInterval(heartbeatTimer);
      await this.deps.executions.release(lease).catch((err: unknown) => {
        this.deps.logger.warn(
          { err, sessionId: candidate.sessionId, executionId: lease.executionId },
          "Failed to release execution lease after Pi Durable wake"
        );
      });
    }
  }
}
