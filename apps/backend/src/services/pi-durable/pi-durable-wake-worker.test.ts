import { describe, expect, it, vi } from "vitest";

import { SessionExecutionError, type SessionExecution } from "../session-execution-store.js";
import { createSilentLogger } from "../../test-helpers/silent-logger.js";
import { PiDurableWakeWorker, type PiDurableWakeRunner } from "./pi-durable-wake-worker.js";

function makeExecution(sessionId: string, tenantId = "tenant-1", userId = "user-1"): SessionExecution {
  return {
    executionId: `exec-${sessionId}`,
    tenantId,
    sessionId,
    userId,
    ownerId: "replica-wake",
    projectId: null,
    turnContext: "scheduled",
    expiresAt: new Date(Date.now() + 30_000).toISOString()
  };
}

describe("PiDurableWakeWorker", () => {
  it("discovers due sessions, acquires a scheduled lease, runs wakeDurableSession, and releases the lease", async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [
        { tenant_id: "t-1", session_id: "s-1", user_id: "u-1", wake_at: new Date(Date.now() - 1_000) }
      ]
    });
    const lease = makeExecution("s-1", "t-1", "u-1");
    const executions = {
      acquire: vi.fn().mockResolvedValue(lease),
      heartbeat: vi.fn().mockResolvedValue(true),
      release: vi.fn().mockResolvedValue(undefined)
    };
    const runtime: PiDurableWakeRunner = {
      wakeDurableSession: vi.fn().mockResolvedValue({ wake: { active: false } })
    };

    const worker = new PiDurableWakeWorker({
      privilegedDb: { query },
      executions,
      runtime,
      logger: createSilentLogger(),
      leaseMs: 30_000,
      heartbeatMs: 5_000,
      maxConcurrent: 4,
      wakeTimeoutMs: 60_000
    });

    const dispatched = await worker.tick();
    await worker.waitForInFlight();

    expect(dispatched).toBe(1);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[1]).toEqual([4]);
    expect(executions.acquire).toHaveBeenCalledWith(
      { tenantId: "t-1", sessionId: "s-1", userId: "u-1" },
      30_000,
      undefined,
      "scheduled"
    );
    expect(runtime.wakeDurableSession).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "t-1",
        sessionId: "s-1",
        userId: "u-1",
        execution: lease,
        timeoutMs: 60_000
      })
    );
    expect(executions.release).toHaveBeenCalledWith(lease);
  });

  it("skips a session cleanly when another replica already holds its lease", async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [{ tenant_id: "t-1", session_id: "s-busy", user_id: "u-1", wake_at: null }]
    });
    const executions = {
      acquire: vi.fn().mockRejectedValue(new SessionExecutionError("session_busy", 409)),
      heartbeat: vi.fn(),
      release: vi.fn()
    };
    const runtime: PiDurableWakeRunner = {
      wakeDurableSession: vi.fn()
    };

    const worker = new PiDurableWakeWorker({
      privilegedDb: { query },
      executions,
      runtime,
      logger: createSilentLogger(),
      leaseMs: 30_000,
      heartbeatMs: 5_000
    });

    await worker.tick();
    await worker.waitForInFlight();

    expect(runtime.wakeDurableSession).not.toHaveBeenCalled();
    expect(executions.release).not.toHaveBeenCalled();
  });

  it("respects maxConcurrent, deduplicates in-flight sessions, and releases leases even on failure", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const query = vi.fn().mockResolvedValue({
      rows: [
        { tenant_id: "t-1", session_id: "s-1", user_id: "u-1", wake_at: null },
        { tenant_id: "t-1", session_id: "s-2", user_id: "u-1", wake_at: null }
      ]
    });
    const executions = {
      acquire: vi.fn(async (actor: { tenantId: string; sessionId: string; userId: string }) =>
        makeExecution(actor.sessionId, actor.tenantId, actor.userId)
      ),
      heartbeat: vi.fn().mockResolvedValue(true),
      release: vi.fn().mockResolvedValue(undefined)
    };
    const runtime: PiDurableWakeRunner = {
      wakeDurableSession: vi.fn(async (input) => {
        if (input.sessionId === "s-1") {
          await firstGate;
          throw new Error("transient wake error");
        }
        return { wake: { active: false } };
      })
    };

    const worker = new PiDurableWakeWorker({
      privilegedDb: { query },
      executions,
      runtime,
      logger: createSilentLogger(),
      leaseMs: 30_000,
      heartbeatMs: 5_000,
      maxConcurrent: 1
    });

    // Only 1 slot available -> dispatches s-1 only.
    const firstDispatched = await worker.tick();
    expect(firstDispatched).toBe(1);
    expect(query.mock.calls[0]?.[1]).toEqual([1]);

    // While s-1 is in flight, a second tick finds 0 available slots and does not query again.
    const secondDispatched = await worker.tick();
    expect(secondDispatched).toBe(0);
    expect(query).toHaveBeenCalledTimes(1);

    releaseFirst();
    await worker.waitForInFlight();

    expect(executions.release).toHaveBeenCalledTimes(1);
    expect(executions.release).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "s-1" }));
  });

  it("aborts in-flight wakes on stop() and awaits their cleanup", async () => {
    let observedAbort = false;
    let wakeStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      wakeStarted = resolve;
    });

    const query = vi.fn().mockResolvedValue({
      rows: [{ tenant_id: "t-1", session_id: "s-stop", user_id: "u-1", wake_at: null }]
    });
    const lease = makeExecution("s-stop", "t-1", "u-1");
    const executions = {
      acquire: vi.fn().mockResolvedValue(lease),
      heartbeat: vi.fn().mockResolvedValue(true),
      release: vi.fn().mockResolvedValue(undefined)
    };
    const runtime: PiDurableWakeRunner = {
      wakeDurableSession: vi.fn(async (input) => {
        wakeStarted();
        await new Promise<void>((resolve) => {
          if (input.signal?.aborted) {
            observedAbort = true;
            resolve();
            return;
          }
          input.signal?.addEventListener(
            "abort",
            () => {
              observedAbort = true;
              resolve();
            },
            { once: true }
          );
        });
        return { wake: { active: true } };
      })
    };

    const worker = new PiDurableWakeWorker({
      privilegedDb: { query },
      executions,
      runtime,
      logger: createSilentLogger(),
      leaseMs: 30_000,
      heartbeatMs: 5_000
    });

    await worker.tick();
    await startedPromise;
    await worker.stop();

    expect(observedAbort).toBe(true);
    expect(executions.release).toHaveBeenCalledWith(lease);
    // Subsequent ticks after stop are no-ops.
    expect(await worker.tick()).toBe(0);
  });
});
