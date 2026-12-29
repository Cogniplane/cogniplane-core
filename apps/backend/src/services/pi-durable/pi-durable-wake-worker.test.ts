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
    expect(query.mock.calls[0]?.[0]).toContain("ps.wake_active = true OR (ps.wake_at IS NOT NULL AND ps.wake_at <= now())");
    expect(query.mock.calls[0]?.[0]).toContain("ROW_NUMBER() OVER");
    // Discovery reads 4 candidates per free slot.
    expect(query.mock.calls[0]?.[1]).toEqual([16, [], []]);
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
    expect(query.mock.calls[0]?.[1]).toEqual([4, [], []]);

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

  it("aborts an in-flight wake immediately when execution heartbeat returns false", async () => {
    let observedAbort = false;
    let wakeStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      wakeStarted = resolve;
    });

    const query = vi.fn().mockResolvedValue({
      rows: [{ tenant_id: "t-1", session_id: "s-lease-loss", user_id: "u-1", wake_at: null }]
    });
    const lease = makeExecution("s-lease-loss", "t-1", "u-1");
    const executions = {
      acquire: vi.fn().mockResolvedValue(lease),
      heartbeat: vi.fn().mockResolvedValue(false),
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
      heartbeatMs: 500
    });

    await worker.tick();
    await startedPromise;
    await worker.waitForInFlight();

    expect(executions.heartbeat).toHaveBeenCalled();
    expect(observedAbort).toBe(true);
    expect(executions.release).toHaveBeenCalledWith(lease);
  });

  it("schedules due sessions round-robin across tenants so one tenant cannot starve another", async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [
        { tenant_id: "tenant-noisy", session_id: "s-a1", user_id: "u-a", wake_at: null },
        { tenant_id: "tenant-noisy", session_id: "s-a2", user_id: "u-a", wake_at: null },
        { tenant_id: "tenant-noisy", session_id: "s-a3", user_id: "u-a", wake_at: null },
        { tenant_id: "tenant-quiet", session_id: "s-b1", user_id: "u-b", wake_at: null }
      ]
    });
    const wokeSessions: string[] = [];
    const executions = {
      acquire: vi.fn(async (actor: { tenantId: string; sessionId: string; userId: string }) =>
        makeExecution(actor.sessionId, actor.tenantId, actor.userId)
      ),
      heartbeat: vi.fn().mockResolvedValue(true),
      release: vi.fn().mockResolvedValue(undefined)
    };
    const runtime: PiDurableWakeRunner = {
      wakeDurableSession: vi.fn(async (input) => {
        wokeSessions.push(input.sessionId);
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
      maxConcurrent: 2
    });

    const dispatched = await worker.tick();
    await worker.waitForInFlight();

    expect(dispatched).toBe(2);
    expect(wokeSessions).toEqual(["s-a1", "s-b1"]);
  });

  it("aborts an in-flight wake when a heartbeat hangs past leaseMs", async () => {
    let observedAbort = false;
    const query = vi.fn().mockResolvedValue({
      rows: [{ tenant_id: "t-1", session_id: "s-hung-hb", user_id: "u-1", wake_at: null }]
    });
    const lease = makeExecution("s-hung-hb", "t-1", "u-1");
    const executions = {
      acquire: vi.fn().mockResolvedValue(lease),
      // Never resolves (simulates hung database connection during heartbeat).
      heartbeat: vi.fn(() => new Promise<boolean>(() => {})),
      release: vi.fn().mockResolvedValue(undefined)
    };
    const runtime: PiDurableWakeRunner = {
      wakeDurableSession: vi.fn(async (input) => {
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
      leaseMs: 120,
      heartbeatMs: 50
    });

    await worker.tick();
    await worker.waitForInFlight();

    expect(observedAbort).toBe(true);
    expect(executions.release).toHaveBeenCalledWith(lease);
  });

  it("skips a user at a running-turn cap so other users' wakes get the slot", async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [
        { tenant_id: "t-1", session_id: "s-capped", user_id: "u-capped", wake_at: null },
        { tenant_id: "t-1", session_id: "s-other", user_id: "u-other", wake_at: null }
      ]
    });
    const executions = {
      acquire: vi.fn(async (actor: { sessionId: string; tenantId: string; userId: string }) => {
        if (actor.userId === "u-capped") throw new SessionExecutionError("running_turn_limit", 429);
        return makeExecution(actor.sessionId, actor.tenantId, actor.userId);
      }),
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
      maxConcurrent: 1,
      caps: { perUser: 2, perTenant: 10 }
    });

    expect(await worker.tick()).toBe(1);
    await worker.waitForInFlight();
    expect(executions.acquire).toHaveBeenLastCalledWith(
      { tenantId: "t-1", sessionId: "s-capped", userId: "u-capped" },
      30_000,
      { perUser: 2, perTenant: 10 },
      "scheduled"
    );

    expect(await worker.tick()).toBe(1);
    await worker.waitForInFlight();
    // The query leaves out the capped user before its row limit.
    expect(query.mock.calls[1]?.[1]).toEqual([4, ["t-1:u-capped"], []]);
    expect(executions.acquire).toHaveBeenLastCalledWith(
      { tenantId: "t-1", sessionId: "s-other", userId: "u-other" },
      30_000,
      { perUser: 2, perTenant: 10 },
      "scheduled"
    );
    expect(runtime.wakeDurableSession).toHaveBeenCalledTimes(1);
  });

  it("polls at once and on its interval after start, and stops polling after stop", async () => {
    vi.useFakeTimers();
    try {
      const query = vi.fn().mockResolvedValue({ rows: [] });
      const worker = new PiDurableWakeWorker({
        privilegedDb: { query },
        executions: { acquire: vi.fn(), heartbeat: vi.fn(), release: vi.fn() },
        runtime: { wakeDurableSession: vi.fn() },
        logger: createSilentLogger(),
        leaseMs: 30_000,
        heartbeatMs: 5_000
      });

      worker.start(10);
      worker.start(10);
      await vi.advanceTimersByTimeAsync(0);
      expect(query).toHaveBeenCalledTimes(1);
      // The interval is at least 250 ms.
      await vi.advanceTimersByTimeAsync(249);
      expect(query).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(query).toHaveBeenCalledTimes(2);

      await worker.stop();
      await worker.stop();
      worker.start(10);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(query).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts a wake whose lease heartbeat is lost, logs a failed heartbeat, and logs a failed release", async () => {
    vi.useFakeTimers();
    try {
      const warn = vi.fn();
      const logger = { ...createSilentLogger(), warn } as unknown as ReturnType<typeof createSilentLogger>;
      const query = vi.fn().mockResolvedValue({ rows: [{ tenant_id: "t-1", session_id: "s-1", user_id: "u-1", wake_at: null }] });
      const lease = makeExecution("s-1", "t-1", "u-1");
      const executions = {
        acquire: vi.fn().mockResolvedValue(lease),
        heartbeat: vi.fn().mockRejectedValueOnce(new Error("db blip")).mockResolvedValueOnce(true).mockResolvedValueOnce(false),
        release: vi.fn().mockRejectedValue(new Error("release failed"))
      };
      let wakeSignal: AbortSignal | undefined;
      const runtime: PiDurableWakeRunner = {
        wakeDurableSession: vi.fn(
          (input: { signal: AbortSignal }) =>
            new Promise((_resolve, reject) => {
              wakeSignal = input.signal;
              input.signal.addEventListener("abort", () => reject(input.signal.reason), { once: true });
            })
        ) as unknown as PiDurableWakeRunner["wakeDurableSession"]
      };
      const worker = new PiDurableWakeWorker({
        privilegedDb: { query },
        executions,
        runtime,
        logger,
        leaseMs: 30_000,
        heartbeatMs: 100,
        maxConcurrent: 1
      });

      expect(await worker.tick()).toBe(1);
      await vi.advanceTimersByTimeAsync(500);
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ err: new Error("db blip") }), "Pi Durable wake execution heartbeat failed");
      expect(wakeSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(500);
      expect(wakeSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(500);
      expect(wakeSignal?.aborted).toBe(true);
      await worker.waitForInFlight();

      const messages = warn.mock.calls.map((call) => call[1]);
      expect(messages).toContain("Pi Durable wake execution lease lost; aborting in-flight wake");
      expect(messages).toContain("Failed to release execution lease after Pi Durable wake");
      // A wake that its own abort stopped is not logged as a failure.
      expect(messages).not.toContain("Pi Durable wake execution failed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs a wake that fails on its own", async () => {
    const warn = vi.fn();
    const logger = { ...createSilentLogger(), warn } as unknown as ReturnType<typeof createSilentLogger>;
    const worker = new PiDurableWakeWorker({
      privilegedDb: { query: vi.fn().mockResolvedValue({ rows: [{ tenant_id: "t-1", session_id: "s-1", user_id: "u-1", wake_at: null }] }) },
      executions: {
        acquire: vi.fn().mockResolvedValue(makeExecution("s-1", "t-1", "u-1")),
        heartbeat: vi.fn().mockResolvedValue(true),
        release: vi.fn().mockResolvedValue(undefined)
      },
      runtime: { wakeDurableSession: vi.fn().mockRejectedValue(new Error("harness crashed")) },
      logger,
      leaseMs: 30_000,
      heartbeatMs: 5_000
    });

    await worker.tick();
    await worker.waitForInFlight();

    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ err: new Error("harness crashed") }), "Pi Durable wake execution failed");
  });

  it("stops renewing execution leases immediately when stop() is called during a pending wake", async () => {
    vi.useFakeTimers();
    try {
      const query = vi.fn().mockResolvedValue({
        rows: [{ tenant_id: "t-1", session_id: "s-stop-hb", user_id: "u-1", wake_at: null }]
      });
      const lease = makeExecution("s-stop-hb", "t-1", "u-1");
      const executions = {
        acquire: vi.fn().mockResolvedValue(lease),
        heartbeat: vi.fn().mockResolvedValue(true),
        release: vi.fn().mockResolvedValue(undefined)
      };
      let releaseWake!: () => void;
      let markWakeStarted!: () => void;
      const wakeStarted = new Promise<void>((resolve) => {
        markWakeStarted = resolve;
      });
      const runtime: PiDurableWakeRunner = {
        wakeDurableSession: vi.fn(
          () =>
            new Promise<{ wake: { active: boolean } }>((resolve) => {
              markWakeStarted();
              releaseWake = () => resolve({ wake: { active: false } });
            })
        )
      };
      const worker = new PiDurableWakeWorker({
        privilegedDb: { query },
        executions,
        runtime,
        logger: createSilentLogger(),
        leaseMs: 30_000,
        heartbeatMs: 500
      });

      expect(await worker.tick()).toBe(1);
      await wakeStarted;
      const stopPromise = worker.stop();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(executions.heartbeat).not.toHaveBeenCalled();
      releaseWake();
      await stopPromise;
      expect(executions.release).toHaveBeenCalledWith(lease);
    } finally {
      vi.useRealTimers();
    }
  });
});

