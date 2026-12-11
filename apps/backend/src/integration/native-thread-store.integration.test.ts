// Native RLS-enforced PostgresAgentThreadStore integration suite as `app_user`.
//
// Proves against real PostgreSQL:
// - messages, todos, and text/binary virtual files round-trip as `app_user`
//   and claim `nativeOwned = true`;
// - PostgreSQL FORCE ROW LEVEL SECURITY enforces strict tenant isolation across
//   reads, writes, and deletes even with a known `sessionId`;
// - execution-fenced writes reject missing/wrong fences, stopped/released/expired
//   leases, and serialize deterministically with concurrent lease stops
//   (observed via `pg_blocking_pids`, no sleeps);
// - compaction watermark advances via CAS with monotonic bounds and filters
//   older messages on load;
// - incomplete trailing tool exchanges are repaired on load without re-dispatch;
// - transient messages and turn-only images are never persisted;
// - NUL bytes and lone UTF-16 surrogates are sanitized cleanly for Postgres;
// - direct `deleteThread`, real `SessionStore.cleanupExpired` Trash purge
//   cascades, and tenant deletion cascades remove all thread tables cleanly.

import { describe, expect, test, vi } from "vitest";
import type pg from "pg";

import { PostgresAgentThreadStore, UNKNOWN_OUTCOME_TOOL_RESULT } from "../services/agent-runtime/thread-store.js";
import type { AgentMessage } from "../services/agent-runtime/thread-types.js";
import { SessionExecutionStore, type CheckpointWriteFence } from "../services/session-execution-store.js";
import { SessionStore } from "../services/session-store.js";

import { adminDatabaseUrl, appPool, maintenancePool, superuserPool } from "./support/database.js";
import { seedMembership, seedSession, seedTenant, seedUser } from "./support/fixtures.js";

async function leasedThread(ownerId = "native-thread-store-test", leaseMs = 30_000) {
  const tenantId = await seedTenant();
  const userId = await seedUser();
  await seedMembership(tenantId, userId);
  const sessionId = await seedSession(tenantId, userId);
  const executions = new SessionExecutionStore(appPool(), ownerId);
  const execution = await executions.acquire({ tenantId, sessionId, userId }, leaseMs);
  await executions.bindRuntime(execution, "runtime-1");
  const fence: CheckpointWriteFence = {
    tenantId,
    sessionId,
    userId,
    executionId: execution.executionId,
    ownerId: execution.ownerId,
    runtimeId: "runtime-1"
  };
  return { tenantId, userId, sessionId, actor: { tenantId, sessionId, userId }, execution, executions, fence };
}

/** Polls pg_stat_activity until a backend is blocked by `blockerPid`. */
async function backendBlockedBy(blockerPid: number): Promise<number> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const { rows } = await superuserPool().query<{ pid: number }>(
      "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
      [blockerPid]
    );
    if (rows[0]) return rows[0].pid;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`No backend waited for backend ${blockerPid}.`);
}

/** A pool proxy whose transactions pause right before COMMIT until released. */
function commitGate(pool: pg.Pool) {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  let reached!: (pid: number) => void;
  const waiting = new Promise<number>((resolve) => {
    reached = resolve;
  });
  const gated = {
    async connect() {
      const client = await pool.connect();
      return new Proxy(client, {
        get(target, property) {
          if (property === "query") {
            return async (text: string, values?: unknown[]) => {
              if (text === "COMMIT") {
                const { rows } = await target.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
                reached(rows[0]!.pid);
                await opened;
              }
              return target.query(text, values);
            };
          }
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
    }
  } as unknown as pg.Pool;
  return { pool: gated, waiting, open };
}

describe.skipIf(!adminDatabaseUrl())("Native PostgresAgentThreadStore (RLS & execution fence)", () => {
  const store = () => new PostgresAgentThreadStore(appPool());

  test("round-trips messages, todos, and text/binary virtual files as app_user across steps", async () => {
    const t = await leasedThread();
    const first = await store().appendStep(t.fence, t.sessionId, {
      messages: [
        { role: "user", content: "Create a report" },
        {
          role: "assistant",
          content: [
            { type: "thinking", text: "Need to write report.", signature: "sig-1" },
            { type: "tool_use", id: "call-1", name: "write_file", args: { file_path: "/report.txt", content: "v1" } }
          ]
        },
        { role: "tool", toolCallId: "call-1", toolName: "write_file", content: "Wrote /report.txt" }
      ],
      todos: [{ content: "Draft report", status: "in_progress" }],
      fileMutations: [
        { op: "write", path: "/report.txt", content: new TextEncoder().encode("v1"), mimeType: "text/plain" },
        { op: "write", path: "/chart.bin", content: new Uint8Array([0, 1, 2, 255]), mimeType: "application/octet-stream" }
      ]
    });
    expect(first.lastSeq).toBe(3);

    const second = await store().appendStep(t.fence, t.sessionId, {
      messages: [{ role: "assistant", content: [{ type: "text", text: "Done." }] }],
      todos: [{ content: "Draft report", status: "completed" }],
      fileMutations: [
        { op: "write", path: "/report.txt", content: new TextEncoder().encode("v2"), mimeType: "text/plain" },
        { op: "write", path: "/temp.txt", content: new TextEncoder().encode("tmp"), mimeType: "text/plain" }
      ]
    });
    expect(second.lastSeq).toBe(4);

    await store().appendStep(t.fence, t.sessionId, {
      fileMutations: [{ op: "delete", path: "/temp.txt" }]
    });

    const loaded = await store().loadThread(t.tenantId, t.sessionId, { includeFiles: true });
    expect(loaded.nativeOwned).toBe(true);
    expect(loaded.legacyCheckpointId).toBeNull();
    expect(loaded.lastSeq).toBe(4);
    expect(loaded.messageSeqs).toEqual([1, 2, 3, 4]);
    expect(loaded.messages).toHaveLength(4);
    expect(loaded.messages[0]).toEqual({ role: "user", content: "Create a report" });
    expect(loaded.messages[3]).toEqual({ role: "assistant", content: [{ type: "text", text: "Done." }] });
    expect(loaded.todos).toEqual([{ content: "Draft report", status: "completed" }]);
    expect([...loaded.files.keys()]).toEqual(["/chart.bin", "/report.txt"]);
    expect(new TextDecoder().decode(loaded.files.get("/report.txt")!.content)).toBe("v2");
    expect([...loaded.files.get("/chart.bin")!.content]).toEqual([0, 1, 2, 255]);
  });

  test("enforces PostgreSQL RLS isolation across tenants even with a known sessionId", async () => {
    const tenantA = await leasedThread();
    const tenantB = await leasedThread();

    await store().appendStep(tenantA.fence, tenantA.sessionId, {
      messages: [{ role: "user", content: "tenant A secret" }],
      todos: [{ content: "Secret task", status: "in_progress" }],
      fileMutations: [
        { op: "write", path: "/a.txt", content: new TextEncoder().encode("secret A"), mimeType: "text/plain" }
      ]
    });
    await store().appendStep(tenantB.fence, tenantB.sessionId, {
      messages: [{ role: "user", content: "tenant B secret" }]
    });

    // Tenant B attempting to read Tenant A's session sees empty state due to RLS.
    const crossRead = await store().loadThread(tenantB.tenantId, tenantA.sessionId, { includeFiles: true });
    expect(crossRead.messages).toEqual([]);
    expect(crossRead.todos).toEqual([]);
    expect(crossRead.files.size).toBe(0);

    // Tenant B attempting to write into Tenant A's session with Tenant B's tenantId fails execution fence + RLS.
    await expect(
      store().appendStep(
        { ...tenantB.fence, sessionId: tenantA.sessionId },
        tenantA.sessionId,
        { messages: [{ role: "user", content: "cross-tenant write" }] }
      )
    ).rejects.toMatchObject({ code: "execution_stopped" });

    // Tenant B attempting to delete Tenant A's session leaves Tenant A untouched.
    await store().deleteThread(tenantB.tenantId, tenantA.sessionId);
    const intact = await store().loadThread(tenantA.tenantId, tenantA.sessionId, { includeFiles: true });
    expect(intact.messages).toEqual([{ role: "user", content: "tenant A secret" }]);
    expect(intact.todos).toEqual([{ content: "Secret task", status: "in_progress" }]);
    expect(intact.files.has("/a.txt")).toBe(true);
  });

  test("fences writes by execution lease across invalid fences, stops, releases, and expiries", async () => {
    const t = await leasedThread("replica-a");
    const other = await leasedThread("replica-b");
    const replicaB = new SessionExecutionStore(appPool(), "replica-b");

    // Malformed or mismatched fences fail before touching Postgres.
    await expect(
      store().appendStep({ ...t.fence, executionId: "" }, t.sessionId, {
        messages: [{ role: "user", content: "no exec" }]
      })
    ).rejects.toThrow("no valid execution fence");
    await expect(
      store().appendStep(t.fence, other.sessionId, {
        messages: [{ role: "user", content: "wrong session" }]
      })
    ).rejects.toThrow("not the session of its execution");

    // Wrong identity fields fail with execution_stopped.
    for (const override of [
      { runtimeId: "runtime-other" },
      { ownerId: "replica-other" },
      { userId: other.userId },
      { tenantId: other.tenantId },
      { executionId: "unknown-exec" }
    ]) {
      await expect(
        store().appendStep({ ...t.fence, ...override }, t.sessionId, {
          messages: [{ role: "user", content: "forged" }]
        })
      ).rejects.toMatchObject({ code: "execution_stopped" });
    }

    // Valid execution writes step 1.
    await store().appendStep(t.fence, t.sessionId, {
      messages: [
        { role: "user", content: "first" },
        { role: "assistant", content: [{ type: "text", text: "ok" }] }
      ]
    });

    // Stopping on another replica moves lease to `stopping`: old execution writes nothing.
    await replicaB.stop(t.actor);
    await expect(
      store().appendStep(t.fence, t.sessionId, { messages: [{ role: "user", content: "after stop" }] })
    ).rejects.toMatchObject({ code: "execution_stopped" });
    await expect(
      store().compactSummary(t.fence, t.sessionId, {
        expectedSummaryThroughSeq: 0,
        newSummaryThroughSeq: 1,
        summary: "late summary"
      })
    ).rejects.toMatchObject({ code: "execution_stopped" });

    // Owner releases, replica B takes next turn and writes cleanly.
    await t.executions.release(t.execution);
    const secondExec = await replicaB.acquire(t.actor, 30_000);
    await replicaB.bindRuntime(secondExec, "runtime-2");
    const secondFence: CheckpointWriteFence = {
      tenantId: t.tenantId,
      sessionId: t.sessionId,
      userId: t.userId,
      executionId: secondExec.executionId,
      ownerId: secondExec.ownerId,
      runtimeId: "runtime-2"
    };
    await store().appendStep(secondFence, t.sessionId, {
      messages: [{ role: "user", content: "second turn" }]
    });

    // Expired lease is refused even before the sweeper runs.
    await superuserPool().query(
      "UPDATE session_executions SET expires_at = clock_timestamp() - INTERVAL '1 second' WHERE execution_id = $1",
      [secondExec.executionId]
    );
    await expect(
      store().appendStep(secondFence, t.sessionId, { messages: [{ role: "user", content: "after expiry" }] })
    ).rejects.toMatchObject({ code: "execution_stopped" });

    const loaded = await store().loadThread(t.tenantId, t.sessionId);
    expect(loaded.messages).toEqual([
      { role: "user", content: "first" },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: "second turn" }
    ]);
  });

  test("serializes concurrent appendStep and stop via session_executions row lock (both race orders)", async () => {
    // Order 1: appendStep holds session_executions FOR SHARE -> stop waits until write commits, then next write fails.
    const t1 = await leasedThread("replica-a");
    const other1 = new SessionExecutionStore(appPool(), "replica-b");
    const writeGate = commitGate(appPool());
    const gatedStore = new PostgresAgentThreadStore(writeGate.pool);

    const inFlightWrite = gatedStore.appendStep(t1.fence, t1.sessionId, {
      messages: [{ role: "user", content: "authorized before stop" }]
    });
    const writerPid = await writeGate.waiting;
    const stopPromise = other1.stopAndGetOwner(t1.actor);
    await backendBlockedBy(writerPid);
    writeGate.open();

    await expect(inFlightWrite).resolves.toEqual({ lastSeq: 1 });
    await expect(stopPromise).resolves.toEqual({ executionId: t1.execution.executionId, ownerId: "replica-a" });
    await expect(
      store().appendStep(t1.fence, t1.sessionId, { messages: [{ role: "user", content: "late write" }] })
    ).rejects.toMatchObject({ code: "execution_stopped" });

    // Order 2: stop updates session_executions and pauses before COMMIT -> racing write waits, then fails.
    const t2 = await leasedThread("replica-a");
    const stopGate = commitGate(appPool());
    const stopper = new SessionExecutionStore(stopGate.pool, "replica-b");

    const racingStop = stopper.stopAndGetOwner(t2.actor);
    const stopperPid = await stopGate.waiting;
    const racingWrite = store().appendStep(t2.fence, t2.sessionId, {
      messages: [{ role: "user", content: "racing write" }]
    });
    await backendBlockedBy(stopperPid);
    stopGate.open();

    await expect(racingStop).resolves.toEqual({ executionId: t2.execution.executionId, ownerId: "replica-a" });
    await expect(racingWrite).rejects.toMatchObject({ code: "execution_stopped" });
    expect((await store().loadThread(t2.tenantId, t2.sessionId)).messages).toEqual([]);
  });

  test("strips transient messages and image blocks before persisting", async () => {
    const t = await leasedThread();
    const batch: AgentMessage[] = [
      { role: "user", transient: true, content: "Ephemeral memory context" },
      {
        role: "user",
        content: [
          { type: "text", text: "Inspect this chart" },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }
        ]
      }
    ];
    const { lastSeq } = await store().appendStep(t.fence, t.sessionId, { messages: batch });
    expect(lastSeq).toBe(1);

    const loaded = await store().loadThread(t.tenantId, t.sessionId);
    expect(loaded.messages).toEqual([{ role: "user", content: [{ type: "text", text: "Inspect this chart" }] }]);
    expect(JSON.stringify(loaded.messages)).not.toContain("iVBORw0KGgo=");
    expect(JSON.stringify(loaded.messages)).not.toContain("Ephemeral memory context");
  });

  test("compacts history via CAS watermark with bounds checks and filters older rows on load", async () => {
    const t = await leasedThread();
    await store().appendStep(t.fence, t.sessionId, {
      messages: [
        { role: "user", content: "turn 1" },
        { role: "assistant", content: [{ type: "text", text: "reply 1" }] },
        { role: "user", content: "turn 2" },
        { role: "assistant", content: [{ type: "text", text: "reply 2" }] }
      ]
    });

    // Wrong expected watermark fails CAS.
    expect(
      await store().compactSummary(t.fence, t.sessionId, {
        expectedSummaryThroughSeq: 99,
        newSummaryThroughSeq: 2,
        summary: "stale"
      })
    ).toBe(false);

    // Out-of-range watermark (>= next_seq) is rejected cleanly.
    expect(
      await store().compactSummary(t.fence, t.sessionId, {
        expectedSummaryThroughSeq: 0,
        newSummaryThroughSeq: 5,
        summary: "beyond tail"
      })
    ).toBe(false);

    // Matching watermark commits.
    expect(
      await store().compactSummary(t.fence, t.sessionId, {
        expectedSummaryThroughSeq: 0,
        newSummaryThroughSeq: 2,
        summary: "User asked turn 1; assistant replied 1."
      })
    ).toBe(true);

    // Backward watermark is rejected.
    expect(
      await store().compactSummary(t.fence, t.sessionId, {
        expectedSummaryThroughSeq: 2,
        newSummaryThroughSeq: 1,
        summary: "backward"
      })
    ).toBe(false);

    const loaded = await store().loadThread(t.tenantId, t.sessionId);
    expect(loaded.summary).toBe("User asked turn 1; assistant replied 1.");
    expect(loaded.summaryThroughSeq).toBe(2);
    expect(loaded.messageSeqs).toEqual([3, 4]);
    expect(loaded.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  test("repairs an incomplete trailing tool exchange on load without re-dispatching", async () => {
    const t = await leasedThread();
    await store().appendStep(t.fence, t.sessionId, {
      messages: [
        { role: "user", content: "Run two tools" },
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "c1", name: "ls", args: {} },
            { type: "tool_use", id: "c2", name: "execute", args: { command: "echo hi" } }
          ]
        },
        { role: "tool", toolCallId: "c1", toolName: "ls", content: "ok" }
      ]
    });

    const loaded = await store().loadThread(t.tenantId, t.sessionId);
    expect(loaded.messages).toHaveLength(4);
    expect(loaded.messages[3]).toEqual({
      role: "tool",
      toolCallId: "c2",
      toolName: "execute",
      content: UNKNOWN_OUTCOME_TOOL_RESULT,
      isError: true
    });
  });

  test("sanitizes NUL bytes and lone UTF-16 surrogates so Postgres jsonb/text writes never fail", async () => {
    const t = await leasedThread();
    const dirty = `before\u0000middle\uD800after\uDFFFend`;
    const { lastSeq } = await store().appendStep(t.fence, t.sessionId, {
      messages: [
        { role: "user", content: dirty },
        { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "execute", args: { command: dirty } }] },
        { role: "tool", toolCallId: "c1", toolName: "execute", content: dirty }
      ],
      todos: [{ content: dirty, status: "in_progress" }],
      fileMutations: [
        { op: "write", path: `/file-${dirty}.txt`, content: new TextEncoder().encode("ok"), mimeType: "text/plain" }
      ]
    });
    expect(lastSeq).toBe(3);
    expect(
      await store().compactSummary(t.fence, t.sessionId, {
        expectedSummaryThroughSeq: 0,
        newSummaryThroughSeq: 1,
        summary: dirty
      })
    ).toBe(true);

    const loaded = await store().loadThread(t.tenantId, t.sessionId, { includeFiles: true });
    expect(loaded.summary).toBe("before\uFFFDmiddle\uFFFDafter\uFFFDend");
    expect(loaded.todos[0]?.content).toBe("before\uFFFDmiddle\uFFFDafter\uFFFDend");
    expect(loaded.messages[1]).toMatchObject({
      role: "tool",
      content: "before\uFFFDmiddle\uFFFDafter\uFFFDend"
    });
    expect(loaded.files.has("/file-before\uFFFDmiddle\uFFFDafter\uFFFDend.txt")).toBe(true);
  });

  test("deleteThread, SessionStore Trash purge, and tenant deletion remove all thread tables without touching peers", async () => {
    const direct = await leasedThread();
    const trashed = await leasedThread();
    const peer = await leasedThread();

    for (const t of [direct, trashed, peer]) {
      await store().appendStep(t.fence, t.sessionId, {
        messages: [{ role: "user", content: `hello ${t.sessionId}` }],
        todos: [{ content: "Keep", status: "pending" }],
        fileMutations: [
          { op: "write", path: "/f.txt", content: new TextEncoder().encode("x"), mimeType: "text/plain" }
        ]
      });
      await t.executions.release(t.execution);
    }

    // 1. Direct deleteThread removes only the target session's rows.
    await store().deleteThread(direct.tenantId, direct.sessionId);
    expect((await store().loadThread(direct.tenantId, direct.sessionId, { includeFiles: true })).messages).toEqual([]);
    for (const table of ["agent_threads", "agent_thread_messages", "agent_thread_files"]) {
      const left = await superuserPool().query(`SELECT 1 FROM ${table} WHERE session_id = $1`, [direct.sessionId]);
      expect(left.rowCount, table).toBe(0);
    }

    // 2. Real SessionStore Trash purge (maintenance_user) cascades deletion of agent_threads*.
    await superuserPool().query(
      "UPDATE sessions SET status = 'deleted', deleted_at = NOW() - INTERVAL '31 days' WHERE session_id = $1",
      [trashed.sessionId]
    );
    const sessions = new SessionStore(appPool(), maintenancePool());
    const purgeRuntime = vi.fn(async () => undefined);
    const cleanup = await sessions.cleanupExpired({ delete: vi.fn(async () => undefined) }, { purgeRuntime });
    expect(cleanup.deletedSessions).toBeGreaterThanOrEqual(1);
    expect(purgeRuntime).toHaveBeenCalledWith({
      tenantId: trashed.tenantId,
      sessionId: trashed.sessionId,
      userId: trashed.userId
    });
    for (const table of ["agent_threads", "agent_thread_messages", "agent_thread_files"]) {
      const left = await superuserPool().query(`SELECT 1 FROM ${table} WHERE session_id = $1`, [trashed.sessionId]);
      expect(left.rowCount, table).toBe(0);
    }

    // 3. Peer session remains completely intact until its tenant is deleted.
    const peerBefore = await store().loadThread(peer.tenantId, peer.sessionId, { includeFiles: true });
    expect(peerBefore.messages).toEqual([{ role: "user", content: `hello ${peer.sessionId}` }]);
    expect(peerBefore.files.has("/f.txt")).toBe(true);

    await superuserPool().query("DELETE FROM tenants WHERE tenant_id = $1", [peer.tenantId]);
    for (const table of ["agent_threads", "agent_thread_messages", "agent_thread_files"]) {
      const left = await superuserPool().query(`SELECT 1 FROM ${table} WHERE tenant_id = $1`, [peer.tenantId]);
      expect(left.rowCount, table).toBe(0);
    }
  });
});
