// Phase 1 verification for PostgresDurableStorage:
// 1. Official @earendil-works/pi-durable/testing `registerStorageConformance` suite
//    running against real PostgreSQL as `app_user` under FORCE RLS + WriteFence.
// 2. Reopen persistence, monotonic `mintId()` across reopens, and real `Harness.open()`.
// 3. Multi-replica WriteFence enforcement (stop, expiry, replacement, concurrent
//    lease stop via pg_blocking_pids, and Harness `SessionFailed` poison on lease loss).
// 4. Multi-tenant & sibling-session isolation, cascading session purge, and `onWake`.

import { randomUUID } from "node:crypto";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createRegistry,
  defineDoc,
  Harness,
  ROOT_CONVERSATION_ID,
  SessionFailed,
  type DocumentId,
  type EntryId
} from "@earendil-works/pi-durable";
import { registerStorageConformance } from "@earendil-works/pi-durable/testing";
import { createModels } from "@earendil-works/pi-ai/models";
import type pg from "pg";
import { afterAll, describe, expect, it, test } from "vitest";

import { PostgresDurableStorage } from "../services/pi-durable/postgres-durable-storage.js";
import {
  SessionExecutionError,
  SessionExecutionStore,
  type CheckpointWriteFence,
  type ExecutionActor,
  type SessionExecution
} from "../services/session-execution-store.js";
import { adminDatabaseUrl, appPool, superuserPool } from "./support/database.js";
import { seedMembership, seedSession, seedTenant, seedUser } from "./support/fixtures.js";

async function createPersonalSession() {
  const tenantId = await seedTenant();
  const userId = await seedUser();
  await seedMembership(tenantId, userId);
  const sessionId = await seedSession(tenantId, userId);
  return { tenantId, userId, sessionId, actor: { tenantId, sessionId, userId } as ExecutionActor };
}

function fenceOf(execution: SessionExecution, runtimeId: string): CheckpointWriteFence {
  return {
    tenantId: execution.tenantId,
    sessionId: execution.sessionId,
    userId: execution.userId,
    executionId: execution.executionId,
    ownerId: execution.ownerId,
    runtimeId
  };
}

async function startTurn(
  store: SessionExecutionStore,
  actor: ExecutionActor,
  runtimeId: string,
  leaseMs = 60_000
) {
  const execution = await store.acquire(actor, leaseMs);
  await store.bindRuntime(execution, runtimeId);
  return { execution, fence: fenceOf(execution, runtimeId) };
}

/** Waits until PostgreSQL reports a backend blocked on a lock held by `blockerPid`. */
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

/** Wraps a pool so the next COMMIT after `arm()` blocks until the test opens the gate. */
function commitGate(pool: pg.Pool) {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  let reached!: (pid: number) => void;
  const waiting = new Promise<number>((resolve) => {
    reached = resolve;
  });
  let armed = false;
  const gated = {
    async connect() {
      const client = await pool.connect();
      return new Proxy(client, {
        get(target, property) {
          if (property === "query") {
            return async (text: string, values?: unknown[]) => {
              if (armed && text === "COMMIT") {
                armed = false;
                reached((await target.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid);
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
  return {
    pool: gated,
    arm() {
      armed = true;
    },
    waiting,
    open
  };
}

for (const mode of adminDatabaseUrl() ? ["sql", "warm", "restart"] : []) {
  registerStorageConformance(
    { describe, expect, it },
    `PostgresDurableStorage (app_user + RLS + WriteFence, mode=${mode})`,
    async (use) => {
      const h = await createPersonalSession();
      const execStore = new SessionExecutionStore(appPool(), `conf-${randomUUID()}`);
      const runtimeId = `rt-${randomUUID()}`;
      const { execution, fence } = await startTurn(execStore, h.actor, runtimeId, 120_000);
      const open = () => PostgresDurableStorage.open({
        pool: appPool(),
        tenantId: h.tenantId,
        sessionId: h.sessionId,
        fence,
        mirrorCommits: mode !== "sql"
      });
      const storage = await open();
      // Keep the writer's uncommitted ID reservations. In restart mode read
      // exclusively through a fresh instance after each checkpoint.
      let reader = storage;
      const commit: PostgresDurableStorage["commit"] = async (...args) => {
        if (reader !== storage) await reader.close(BACKGROUND_CONTEXT);
        // A receipt callback may read immediately, before commit resolves.
        reader = storage;
        const result = await storage.commit(...args);
        reader = await open();
        return result;
      };
      try {
        await use(mode === "restart" ? new Proxy(storage, {
          get(target, property) {
            if (property === "commit") return commit;
            if (property === "close") return async () => {
              if (reader !== storage) await reader.close(BACKGROUND_CONTEXT);
              reader = storage;
              await storage.close(BACKGROUND_CONTEXT);
            };
            const instance = property === "mintId" ? target : reader;
            const value = Reflect.get(instance, property);
            return typeof value === "function" ? value.bind(instance) : value;
          }
        }) : storage);
      } finally {
        if (reader !== storage) await reader.close(BACKGROUND_CONTEXT);
        await storage.close(BACKGROUND_CONTEXT).catch(() => undefined);
        await execStore.release(execution).catch(() => undefined);
        await PostgresDurableStorage.purgeSession(appPool(), h.tenantId, h.sessionId).catch(() => undefined);
      }
    }
  );
}

describe.skipIf(!adminDatabaseUrl())("PostgresDurableStorage Cogniplane invariants", () => {
  afterAll(async () => {
    await superuserPool().query("UPDATE pi_durable_sessions SET wake_active = false, wake_at = NULL");
  });
  test("one checkpoint statement writes the journal and snapshots for replay after restart", async () => {
    const { tenantId, sessionId, actor } = await createPersonalSession();
    const owner = new SessionExecutionStore(appPool(), "journal-owner");
    const { execution, fence } = await startTurn(owner, actor, "rt-journal");
    const statements: string[] = [];
    const pool = { connect: async () => {
      const client = await appPool().connect();
      return new Proxy(client, {
        get(target, property) {
          if (property !== "query") return Reflect.get(target, property);
          return (sql: string, params: unknown[]) => {
            statements.push(sql);
            return target.query(sql, params);
          };
        }
      });
    } } as pg.Pool;
    const open = () => PostgresDurableStorage.open({ pool, tenantId, sessionId, fence, mirrorCommits: true });
    let storage = await open();
    try {
      const id = await storage.mintId<EntryId>();
      const doc = await storage.mintId<DocumentId>();
      const entry = { type: "entry" as const, value: { id, conversationId: ROOT_CONVERSATION_ID, kind: "app.tag", data: "one\0two" } };
      const base = (n: number) => ({ kind: "base" as const, version: 1, value: { n } });
      const result = await storage.commit([
        [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } },
          { type: "document.create", record: { id: doc, scope: { kind: "session" }, kind: "app.counter" }, content: base(0) }],
        [entry, { type: "document.change", id: doc, content: base(1) }]
      ], () => undefined, BACKGROUND_CONTEXT);
      expect(result.stored).toBe(2);
      const journal = statements.find(sql => sql.includes("INSERT INTO pi_durable_entries"));
      expect(journal).toContain("INSERT INTO pi_durable_document_revisions");
      expect(journal).toContain("INSERT INTO pi_durable_conversations");
      expect(journal).toContain("UPDATE pi_durable_sessions");
      await storage.close(BACKGROUND_CONTEXT);
      storage = await open();
      statements.length = 0;
      expect(await storage.entry(id, BACKGROUND_CONTEXT)).toMatchObject({ entry: entry.value, commitSeq: 2 });
      expect(await storage.document(doc, "current", BACKGROUND_CONTEXT)).toMatchObject({ value: { n: 1 }, record: { createdAt: 1 } });
      expect(statements).toEqual([]);
      expect(await storage.commit([[entry]], () => undefined, BACKGROUND_CONTEXT)).toMatchObject({ kind: "refused", stored: 0 });
      expect(await storage.commit([[{ type: "document.change", id: doc, content: base(2) }]], () => undefined, BACKGROUND_CONTEXT))
        .toMatchObject({ kind: "stored", stored: 1 });
      expect(storage.getLastCommittedSeq()).toBe(4);
    } finally {
      await storage.close(BACKGROUND_CONTEXT);
      await owner.release(execution);
    }
  });

  test("the harness reads committed data locally and drops it when a peer advances the sequence", async () => {
    const { tenantId, sessionId, actor } = await createPersonalSession();
    const owner = new SessionExecutionStore(appPool(), "mirror-owner");
    const { execution, fence } = await startTurn(owner, actor, "rt-mirror");
    let connections = 0;
    const pool = { connect: () => { connections++; return appPool().connect(); } } as pg.Pool;
    const storage = await PostgresDurableStorage.open({ pool, tenantId, sessionId, fence, mirrorCommits: true });
    const peer = await PostgresDurableStorage.open({ pool: appPool(), tenantId, sessionId, fence });
    try {
      const root = { type: "conversation" as const, value: { id: ROOT_CONVERSATION_ID } };
      const id = await storage.mintId<EntryId>();
      const entry = { type: "entry" as const, value: { id, conversationId: ROOT_CONVERSATION_ID, kind: "app.tag", data: "first" } };
      const result = await storage.commit([[root, entry], [entry]], () => undefined, BACKGROUND_CONTEXT);
      expect(result).toMatchObject({ kind: "refused", stored: 1 });
      const count = connections;
      entry.value.data = "changed by caller";
      expect((await storage.entry(id, BACKGROUND_CONTEXT))?.entry.data).toBe("first");
      expect(connections).toBe(count);
      expect((await peer.entry(id, BACKGROUND_CONTEXT))?.entry.data).toBe("first");

      const next = await storage.mintId<EntryId>();
      await peer.commit([[{ ...entry, value: { ...entry.value, id: next, data: "second" } }]], () => undefined, BACKGROUND_CONTEXT);
      expect(await storage.readCurrentNextSeq()).not.toBe(storage.getLastCommittedSeq());
      expect((await storage.entry(next, BACKGROUND_CONTEXT))?.entry.data).toBe("second");
      await owner.stop(actor);
      await expect(storage.commit([[root]], () => undefined, BACKGROUND_CONTEXT)).rejects.toThrow(SessionExecutionError);
    } finally {
      await storage.close(BACKGROUND_CONTEXT);
      await peer.close(BACKGROUND_CONTEXT);
      await owner.release(execution);
    }
  });

  test("mirrored reads see only committed batches and fall back to PostgreSQL at the size limit", async () => {
    const { tenantId, sessionId, actor } = await createPersonalSession();
    const owner = new SessionExecutionStore(appPool(), "mirror-size");
    const { execution, fence } = await startTurn(owner, actor, "rt-size");
    const gate = commitGate(appPool());
    let connections = 0;
    const pool = { connect: () => { connections++; return gate.pool.connect(); } } as pg.Pool;
    const storage = await PostgresDurableStorage.open({ pool, tenantId, sessionId, fence, mirrorCommits: true });
    try {
      gate.arm();
      const root = { type: "conversation" as const, value: { id: ROOT_CONVERSATION_ID } };
      const first = storage.commit([[root]], () => undefined, BACKGROUND_CONTEXT);
      await gate.waiting;
      try {
        expect(await storage.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)).toBeUndefined();
      } finally {
        gate.open();
      }
      await first;
      expect(await storage.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)).toEqual(root.value);

      const id = await storage.mintId<EntryId>();
      const data = "a".repeat(1024 * 1024);
      const entry = { id, conversationId: ROOT_CONVERSATION_ID, kind: "app.large", data };
      await storage.commit([[{ type: "entry", value: entry }]], () => undefined, BACKGROUND_CONTEXT);
      const count = connections;
      expect((await storage.entry(id, BACKGROUND_CONTEXT))?.entry.data).toBe(data);
      expect(connections).toBe(count + 1);
    } finally {
      await storage.close(BACKGROUND_CONTEXT);
      await owner.release(execution);
    }
  });

  test("preserves monotonic mintId(), entries, and custom documents across reopen and Harness lifecycle", async () => {
    const h = await createPersonalSession();
    const replicaA = new SessionExecutionStore(appPool(), "replica-a");
    const replicaB = new SessionExecutionStore(appPool(), "replica-b");

    const TodosDoc = defineDoc<{ items: string[] }>({
      kind: "app.todos",
      version: 1,
      scope: "conversation",
      history: "latest",
      fork: "initial",
      initial: () => ({ items: [] }),
      checkpointWhen: () => false
    });

    // Turn 1 on Replica A
    const turn1 = await startTurn(replicaA, h.actor, "rt-a");
    const storage1 = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId: h.tenantId,
      sessionId: h.sessionId,
      mirrorCommits: true,
      fence: turn1.fence
    });
    const harness1 = await Harness.open(
      storage1,
      { models: createModels(), registry: createRegistry() },
      BACKGROUND_CONTEXT
    );
    const root1 = await harness1.root(BACKGROUND_CONTEXT);
    const entry1 = await root1.commit(async (tx) => {
      const todos = await tx.doc(TodosDoc, root1.id);
      todos.items.push("ship phase 1");
      return tx.appendEntry(root1.id, { kind: "app.note", data: { step: 1 } });
    }, BACKGROUND_CONTEXT);
    const mintedBeforeClose = await storage1.mintId();
    await harness1.close(BACKGROUND_CONTEXT);
    await replicaA.release(turn1.execution);

    // Turn 2 on Replica B (fresh storage & Harness instance)
    const turn2 = await startTurn(replicaB, h.actor, "rt-b");
    const storage2 = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId: h.tenantId,
      sessionId: h.sessionId,
      fence: turn2.fence
    });
    const mintedAfterReopen = await storage2.mintId();
    expect(mintedAfterReopen).toBeGreaterThan(entry1.id);
    // Note: mintedBeforeClose was minted after the last commit; a committed ID is strictly < mintedAfterReopen.
    expect(mintedBeforeClose).toBeGreaterThan(entry1.id);

    const harness2 = await Harness.open(
      storage2,
      { models: createModels(), registry: createRegistry() },
      BACKGROUND_CONTEXT
    );
    const root2 = await harness2.root(BACKGROUND_CONTEXT);
    const loadedEntry = await root2.commit((tx) => tx.entry(entry1.id), BACKGROUND_CONTEXT);
    expect(loadedEntry?.data).toEqual({ step: 1 });
    const loadedTodos = await harness2.snapshot(TodosDoc, root2.id, BACKGROUND_CONTEXT);
    expect(loadedTodos).toEqual({ items: ["ship phase 1"] });

    await harness2.close(BACKGROUND_CONTEXT);
    await replicaB.release(turn2.execution);
  });

  test("rejects commits and poisons Harness with SessionFailed when execution lease is stopped or replaced", async () => {
    const h = await createPersonalSession();
    const replicaA = new SessionExecutionStore(appPool(), "replica-a");
    const replicaB = new SessionExecutionStore(appPool(), "replica-b");

    const turn1 = await startTurn(replicaA, h.actor, "rt-a");
    const storageA = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId: h.tenantId,
      sessionId: h.sessionId,
      fence: turn1.fence
    });

    const reports: unknown[] = [];
    const harnessA = await Harness.open(
      storageA,
      {
        models: createModels(),
        registry: createRegistry(),
        onReport: (report) => reports.push(report)
      },
      BACKGROUND_CONTEXT
    );
    const rootA = await harnessA.root(BACKGROUND_CONTEXT);
    await rootA.commit(
      (tx) => tx.appendEntry(rootA.id, { kind: "app.note", data: "before-stop" }),
      BACKGROUND_CONTEXT
    );

    // Stop turn1 (e.g. user interrupt or security change)
    await replicaA.stop(h.actor);

    // Next commit through Harness A must fail with execution_stopped and poison Harness A
    await expect(
      rootA.commit(
        (tx) => tx.appendEntry(rootA.id, { kind: "app.note", data: "after-stop" }),
        BACKGROUND_CONTEXT
      )
    ).rejects.toMatchObject({ code: "execution_stopped", statusCode: 403 });

    const end = await harnessA.closed;
    expect(end.kind).toBe("failed");
    if (end.kind === "failed") {
      expect(end.error).toBeInstanceOf(SessionExecutionError);
    }

    // Subsequent calls on poisoned Harness reject with SessionFailed
    await expect(harnessA.root(BACKGROUND_CONTEXT)).rejects.toBeInstanceOf(SessionFailed);

    // Release turn1 and verify Replica B sees only "before-stop"
    await replicaA.release(turn1.execution);
    const turn2 = await startTurn(replicaB, h.actor, "rt-b");
    const storageB = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId: h.tenantId,
      sessionId: h.sessionId,
      fence: turn2.fence
    });
    const entries = await storageB.scanEntries(
      { conversationId: ROOT_CONVERSATION_ID, order: "ascending" },
      20,
      undefined,
      BACKGROUND_CONTEXT
    );
    expect(entries.items.map((e) => e.data)).toEqual(["before-stop"]);

    // Verify stale fence from turn1 cannot write even after turn2 owns the session
    const staleStorage = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId: h.tenantId,
      sessionId: h.sessionId,
      fence: turn1.fence
    });
    const staleId = (await staleStorage.mintId<EntryId>()) as EntryId;
    await expect(
      staleStorage.commit(
        [[{ type: "entry", value: { id: staleId, conversationId: ROOT_CONVERSATION_ID, kind: "app.stale" } }]],
        () => undefined,
        BACKGROUND_CONTEXT
      )
    ).rejects.toMatchObject({ code: "execution_stopped", statusCode: 403 });

    await staleStorage.close(BACKGROUND_CONTEXT);
    await storageB.close(BACKGROUND_CONTEXT);
    await replicaB.release(turn2.execution);
  });

  test("only fenced publication creates a session and a concurrent writer reads the first publication", async () => {
    const { tenantId, sessionId, actor } = await createPersonalSession();
    const execStore = new SessionExecutionStore(appPool(), "replica-a");
    const { execution, fence } = await startTurn(execStore, actor, "rt-a");
    const gate = commitGate(appPool());
    const storage = await PostgresDurableStorage.open({ pool: gate.pool, tenantId, sessionId, fence });
    try {
      const missing = await storage.publish({ fenced: false, executionId: execution.executionId }, async () => {
        throw new Error("A missing session must skip the publication callback");
      });
      expect(missing).toBeUndefined();
      expect(await PostgresDurableStorage.readWake(appPool(), tenantId, sessionId)).toBeNull();

      const state = { lastEntryId: 7, usage: {} };
      gate.arm();
      const first = storage.publish({ fenced: true }, async (_client, stored) => ({ next: state, result: stored }));
      const writerPid = await gate.waiting;
      const second = storage.publish({ fenced: true }, async (_client, stored) => ({ next: null, result: stored }));
      try {
        await backendBlockedBy(writerPid);
      } finally {
        gate.open();
      }
      expect(await first).toEqual({ kind: "none" });
      expect(await second).toEqual({ kind: "state", state });
    } finally {
      await storage.close(BACKGROUND_CONTEXT);
      await execStore.release(execution);
    }
  });

  test("serializes an in-flight fenced commit against a concurrent lease stop (no split-brain)", async () => {
    const h = await createPersonalSession();
    const execStore = new SessionExecutionStore(appPool(), "replica-a");
    const { execution, fence } = await startTurn(execStore, h.actor, "rt-a");

    // Seed root conversation first
    const setupStorage = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId: h.tenantId,
      sessionId: h.sessionId,
      fence
    });
    await setupStorage.commit(
      [[{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }]],
      () => undefined,
      BACKGROUND_CONTEXT
    );
    await setupStorage.close(BACKGROUND_CONTEXT);

    // Gate COMMIT of an in-flight write AFTER it holds FOR SHARE on session_executions
    const gate = commitGate(appPool());
    const gatedStorage = await PostgresDurableStorage.open({
      pool: gate.pool,
      tenantId: h.tenantId,
      sessionId: h.sessionId,
      fence
    });
    const entry1 = (await gatedStorage.mintId<EntryId>()) as EntryId;
    gate.arm();
    const inflightCommit = gatedStorage.commit(
      [[{ type: "entry", value: { id: entry1, conversationId: ROOT_CONVERSATION_ID, kind: "app.inflight" } }]],
      () => undefined,
      BACKGROUND_CONTEXT
    );

    const writerPid = await gate.waiting;

    // Concurrent lease stop must block on session_executions row lock held FOR SHARE by writerPid
    const stopPromise = execStore.stop(h.actor);
    await backendBlockedBy(writerPid);

    // Release the commit gate: in-flight write finishes first, then stop succeeds
    gate.open();
    const res1 = await inflightCommit;
    expect(res1).toEqual({ kind: "stored", stored: 1 });
    await stopPromise;

    // Any write started after stop is refused with execution_stopped
    const entry2 = (await gatedStorage.mintId<EntryId>()) as EntryId;
    await expect(
      gatedStorage.commit(
        [[{ type: "entry", value: { id: entry2, conversationId: ROOT_CONVERSATION_ID, kind: "app.late" } }]],
        () => undefined,
        BACKGROUND_CONTEXT
      )
    ).rejects.toMatchObject({ code: "execution_stopped", statusCode: 403 });

    await gatedStorage.close(BACKGROUND_CONTEXT);
    await execStore.release(execution);
  });

  test("isolates sibling sessions in the same tenant, isolates across tenants, and cascades purge", async () => {
    const tenantA = await seedTenant();
    const userA = await seedUser();
    await seedMembership(tenantA, userA);
    const sessionA1 = await seedSession(tenantA, userA);
    const sessionA2 = await seedSession(tenantA, userA);

    const tenantB = await seedTenant();
    const userB = await seedUser();
    await seedMembership(tenantB, userB);
    const sessionB1 = await seedSession(tenantB, userB);

    const execStore = new SessionExecutionStore(appPool(), "replica-iso");

    const openAndWrite = async (tenantId: string, userId: string, sessionId: string, tag: string) => {
      const turn = await startTurn(execStore, { tenantId, sessionId, userId }, `rt-${tag}`);
      const storage = await PostgresDurableStorage.open({
        pool: appPool(),
        tenantId,
        sessionId,
        fence: turn.fence
      });
      const entryId = (await storage.mintId<EntryId>()) as EntryId;
      await storage.commit(
        [
          [
            { type: "conversation", value: { id: ROOT_CONVERSATION_ID } },
            { type: "entry", value: { id: entryId, conversationId: ROOT_CONVERSATION_ID, kind: "app.tag", data: tag } }
          ]
        ],
        () => undefined,
        BACKGROUND_CONTEXT
      );
      return { storage, turn };
    };

    const a1 = await openAndWrite(tenantA, userA, sessionA1, "a1");
    const a2 = await openAndWrite(tenantA, userA, sessionA2, "a2");
    const b1 = await openAndWrite(tenantB, userB, sessionB1, "b1");

    const readTags = async (storage: PostgresDurableStorage) =>
      (
        await storage.scanEntries(
          { conversationId: ROOT_CONVERSATION_ID, order: "ascending" },
          10,
          undefined,
          BACKGROUND_CONTEXT
        )
      ).items.map((e) => e.data);

    expect(await readTags(a1.storage)).toEqual(["a1"]);
    expect(await readTags(a2.storage)).toEqual(["a2"]);
    expect(await readTags(b1.storage)).toEqual(["b1"]);

    // Purge sessionA1 and confirm sibling sessionA2 and peer tenantB are untouched
    await a1.storage.close(BACKGROUND_CONTEXT);
    await execStore.release(a1.turn.execution);
    await PostgresDurableStorage.purgeSession(appPool(), tenantA, sessionA1);

    const remainingA1 = await superuserPool().query(
      "SELECT count(*)::int AS c FROM pi_durable_entries WHERE tenant_id = $1 AND session_id = $2",
      [tenantA, sessionA1]
    );
    expect(remainingA1.rows[0]!.c).toBe(0);
    expect(await readTags(a2.storage)).toEqual(["a2"]);
    expect(await readTags(b1.storage)).toEqual(["b1"]);

    // Deleting session row directly cascades all Pi Durable rows
    await a2.storage.close(BACKGROUND_CONTEXT);
    await execStore.release(a2.turn.execution);
    await superuserPool().query("DELETE FROM sessions WHERE tenant_id = $1 AND session_id = $2", [tenantA, sessionA2]);
    const remainingA2 = await superuserPool().query(
      "SELECT count(*)::int AS c FROM pi_durable_entries WHERE tenant_id = $1 AND session_id = $2",
      [tenantA, sessionA2]
    );
    expect(remainingA2.rows[0]!.c).toBe(0);

    await b1.storage.close(BACKGROUND_CONTEXT);
    await execStore.release(b1.turn.execution);
  });

  test("persists fenced onWake state (wake_active, wake_at) and rejects stale fences", async () => {
    const h = await createPersonalSession();
    const execStore = new SessionExecutionStore(appPool(), "replica-wake");
    const { execution, fence } = await startTurn(execStore, h.actor, "rt-wake");

    const storage = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId: h.tenantId,
      sessionId: h.sessionId,
      fence
    });

    const dueAt = Date.now() + 60_000;
    await storage.setWake({ active: true, at: dueAt });
    const wake1 = await PostgresDurableStorage.readWake(appPool(), h.tenantId, h.sessionId);
    expect(wake1?.wakeActive).toBe(true);
    expect(wake1?.wakeAt?.getTime()).toBe(dueAt);

    await storage.setWake({ active: false });
    const wake2 = await PostgresDurableStorage.readWake(appPool(), h.tenantId, h.sessionId);
    expect(wake2).toEqual({ wakeActive: false, wakeAt: null });

    await execStore.stop(h.actor);
    await expect(storage.setWake({ active: true })).rejects.toMatchObject({
      code: "execution_stopped",
      statusCode: 403
    });

    await storage.close(BACKGROUND_CONTEXT);
    await execStore.release(execution);
  });
});
