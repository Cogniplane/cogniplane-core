// Staged production upgrade & rollback integration suite for additive native
// agent threads (migration 107) and legacy Deep Agents backfill.
//
// Runs against a disposable PostgreSQL database (`withStagedDatabase`) that
// starts BEFORE migration 107, seeds a real legacy personal session through the
// actual Deep Agents `createDeepAgent` graph (prior tool exchange, todos, and a
// virtual workspace file in `deep_agents.*`), then applies migration 107 +
// production role provisioning (`ensureAppUserRole`, `ensureMaintenanceRole`).
//
// Proves:
// 1. Legacy Deep Agents continues the fixture seamlessly after migration 107;
// 2. Backfill converts the session into `public.agent_threads*` and the native
//    reader (`PostgresAgentThreadStore` as `app_user`) sees equivalent messages,
//    tool exchanges, todos, and virtual files;
// 3. Immediate retries are idempotent (`skipped_up_to_date`, zero duplicates);
// 4. Rolling back to the legacy Deep Agents runtime preserves all state promised
//    by the rollback procedure and can continue writing turns; a catch-up
//    backfill pass updates `agent_threads*` atomically without duplicates;
// 5. Once the native runtime writes (`native_owned = true`), subsequent backfill
//    retries skip the thread (`skipped_native_owned`) while `deep_agents.*`
//    retains the pre-cutover checkpoint;
// 6. Interrupted backfills (mid-session error before COMMIT, and mid-batch
//    AbortSignal) leave zero partial rows and recover cleanly on retry;
// 7. Busy sessions (active execution lease or pending approval) are skipped
//    until quiescent; project sessions are excluded; `_summarizationEvent`
//    converts to `summary` + `summary_through_seq`; session purge removes both
//    `public.agent_threads*` and `deep_agents.*`.

import { randomUUID } from "node:crypto";

import { describe, expect, test, vi } from "vitest";
import pg from "pg";
import { FakeStreamingChatModel } from "@langchain/core/utils/testing";
import { AIMessage, AIMessageChunk, HumanMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { todoListMiddleware } from "langchain";
import { CompositeBackend, StateBackend, createDeepAgent } from "deepagents";
import { z } from "zod";

import {
  APP_USER_CHECKPOINT_GRANTS,
  APP_USER_GRANTS,
  APP_USER_LOCK_GRANTS,
  APP_USER_SEQUENCES
} from "../scripts/app-user-grants.js";
import { ensureMaintenanceRole } from "../scripts/maintenance-role.js";
import { ensureAppUserRole } from "../scripts/migrate-lib.js";
import {
  backfillLegacySession,
  backfillLegacyThreads
} from "../services/agent-runtime/legacy-thread-backfill.js";
import { PostgresAgentThreadStore } from "../services/agent-runtime/thread-store.js";
import { CurrentSkillsCheckpointer } from "../services/deep-agents/current-skills-checkpointer.js";
import {
  CHECKPOINT_FENCE_KEY,
  DEEP_AGENTS_CHECKPOINT_SCHEMA,
  createDeepAgentsCheckpointer,
  setupDeepAgentsCheckpointer,
  type ExecutionFencedCheckpointSaver
} from "../services/deep-agents/deep-agents-checkpointer.js";
import { SessionExecutionStore, type CheckpointWriteFence } from "../services/session-execution-store.js";
import { SessionStore } from "../services/session-store.js";
import { savedMessages } from "../test-helpers/saved-messages.js";

import { APP_USER_PASSWORD, adminDatabaseUrl } from "./support/database.js";
import { withStagedDatabase } from "./support/staged-migrations.js";

type ToolCallSpec = { id: string; name: string; args: Record<string, unknown> };
type ScriptStep = ToolCallSpec[] | string;

class ScriptedDeepAgentsModel extends FakeStreamingChatModel {
  readonly seenMessageCounts: number[] = [];

  constructor(private readonly script: ScriptStep[]) {
    super({ sleep: 0, responses: [new AIMessage("Done.")], chunks: [] });
  }

  override bindTools() {
    return this.withConfig({});
  }

  override async *_streamResponseChunks(
    messages: Parameters<InstanceType<typeof FakeStreamingChatModel>["_streamResponseChunks"]>[0],
    options: Parameters<InstanceType<typeof FakeStreamingChatModel>["_streamResponseChunks"]>[1],
    runManager?: Parameters<InstanceType<typeof FakeStreamingChatModel>["_streamResponseChunks"]>[2]
  ) {
    this.seenMessageCounts.push(messages.length);
    const step = this.script.shift() ?? "Done.";
    this.chunks = [
      typeof step === "string"
        ? new AIMessageChunk({ content: step })
        : new AIMessageChunk({ content: "", tool_calls: step })
    ];
    yield* super._streamResponseChunks(messages, options, runManager);
  }
}

const NATIVE_THREAD_TABLES = new Set(["agent_threads", "agent_thread_messages", "agent_thread_files"]);

/**
 * Simulates the pre-107 release's `app_user` provisioning (same role/grant
 * rules, excluding the three tables added by migration 107).
 */
async function provisionPre107AppRole(client: pg.PoolClient, role: string, password: string): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    await client.query(`GRANT USAGE ON SCHEMA public, ${DEEP_AGENTS_CHECKPOINT_SCHEMA} TO ${role}`);
    for (const [privileges, tables] of Object.entries(APP_USER_GRANTS)) {
      const existing = tables.filter((table) => !NATIVE_THREAD_TABLES.has(table));
      if (existing.length > 0) {
        await client.query(`GRANT ${privileges} ON ${existing.map((table) => `public.${table}`).join(", ")} TO ${role}`);
      }
    }
    for (const grant of APP_USER_LOCK_GRANTS) {
      await client.query(`${grant} TO ${role}`);
    }
    await client.query(
      `GRANT USAGE ON SEQUENCE ${APP_USER_SEQUENCES.map((seq) => `public.${seq}`).join(", ")} TO ${role}`
    );
    for (const [privileges, tables] of Object.entries(APP_USER_CHECKPOINT_GRANTS)) {
      await client.query(
        `GRANT ${privileges} ON ${tables.map((table) => `${DEEP_AGENTS_CHECKPOINT_SCHEMA}.${table}`).join(", ")} TO ${role}`
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

function buildUrlForDb(database: string, user?: string, password?: string): string {
  const url = new URL(adminDatabaseUrl()!);
  url.pathname = `/${database}`;
  if (user !== undefined) url.username = user;
  if (password !== undefined) url.password = password;
  return url.toString();
}

async function seedPersonalAndProjectFixtures(
  db: pg.Pool,
  label: string
): Promise<{ tenantId: string; userId: string; personalSessionId: string; projectSessionId: string }> {
  const suffix = randomUUID();
  const tenantId = `tenant_${label}_${suffix}`;
  const userId = `user_${label}_${suffix}`;
  const projectId = `project_${label}_${suffix}`;
  const personalSessionId = `sess_personal_${label}_${suffix}`;
  const projectSessionId = `sess_project_${label}_${suffix}`;

  await db.query("INSERT INTO tenants (tenant_id, tenant_name, slug) VALUES ($1, $2, $3)", [
    tenantId,
    `Upgrade Tenant ${label}`,
    `upgrade-${label}-${suffix}`
  ]);
  await db.query("INSERT INTO users (user_id, email) VALUES ($1, $2)", [userId, `${userId}@example.test`]);
  await db.query("INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES ($1, $2, 'owner')", [
    tenantId,
    userId
  ]);
  await db.query("INSERT INTO projects (project_id, tenant_id, user_id, name) VALUES ($1, $2, $3, 'Project')", [
    projectId,
    tenantId,
    userId
  ]);
  await db.query(
    "INSERT INTO project_memberships (project_id, tenant_id, user_id, role) VALUES ($1, $2, $3, 'owner')",
    [projectId, tenantId, userId]
  );
  await db.query(
    "INSERT INTO sessions (session_id, tenant_id, user_id, session_name) VALUES ($1, $2, $3, 'Legacy personal chat')",
    [personalSessionId, tenantId, userId]
  );
  await db.query(
    "INSERT INTO sessions (session_id, tenant_id, user_id, project_id, session_name) VALUES ($1, $2, $3, $4, 'Project chat')",
    [projectSessionId, tenantId, userId, projectId]
  );

  return { tenantId, userId, personalSessionId, projectSessionId };
}

/**
 * Runs one real Deep Agents turn (`createDeepAgent` + `CurrentSkillsCheckpointer`
 * + `ExecutionFencedCheckpointSaver` + `StateBackend` + `todoListMiddleware`)
 * under an active `SessionExecutionStore` lease as `app_user`.
 */
async function runRealLegacyTurn(input: {
  appDb: pg.Pool;
  legacySaver: ExecutionFencedCheckpointSaver;
  tenantId: string;
  userId: string;
  sessionId: string;
  prompt: string;
  script: ScriptStep[];
  runtimeId: string;
}): Promise<{ model: ScriptedDeepAgentsModel }> {
  const executions = new SessionExecutionStore(input.appDb, "legacy-replica");
  const execution = await executions.acquire(
    { tenantId: input.tenantId, sessionId: input.sessionId, userId: input.userId },
    30_000
  );
  await executions.bindRuntime(execution, input.runtimeId);

  const fence: CheckpointWriteFence = {
    tenantId: input.tenantId,
    sessionId: input.sessionId,
    userId: input.userId,
    executionId: execution.executionId,
    ownerId: execution.ownerId,
    runtimeId: input.runtimeId
  };

  const lookupTicket = tool(async ({ id }) => `Ticket ${id}: active`, {
    name: "lookup_ticket",
    description: "Look up ticket status",
    schema: z.object({ id: z.string() })
  });

  const model = new ScriptedDeepAgentsModel([...input.script]);
  const agent = createDeepAgent({
    model,
    checkpointer: new CurrentSkillsCheckpointer(input.legacySaver),
    tools: [lookupTicket],
    middleware: [todoListMiddleware()],
    backend: (config: unknown) =>
      new CompositeBackend(new StateBackend(config as ConstructorParameters<typeof StateBackend>[0]), {})
  });

  try {
    for await (const _event of agent.streamEvents(
      { messages: [{ role: "user", content: input.prompt }] },
      {
        version: "v2",
        configurable: {
          thread_id: input.sessionId,
          [CHECKPOINT_FENCE_KEY]: fence
        }
      }
    )) {
      // Drain the real stream to completion.
    }
  } finally {
    await executions.release(execution);
  }

  return { model };
}

function toolContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : ""))
      .join("\n");
  }
  return "";
}

describe.skipIf(!adminDatabaseUrl())("Staged native agent thread upgrade & rollback", () => {
  test("real legacy fixture survives additive migration 107, converts accurately, supports rollback & catch-up, and protects native ownership", async () => {
    await withStagedDatabase(async ({ db, migrate }) => {
      const dbName = (await db.query<{ name: string }>("SELECT current_database() AS name")).rows[0]!.name;
      const appRole = dbName.replace("cogniplane_it_", "cogniplane_it_role_");
      const maintRole = dbName.replace("cogniplane_it_", "cogniplane_it_maint_");
      const superuserUrl = buildUrlForDb(dbName);
      const appUrl = buildUrlForDb(dbName, appRole, APP_USER_PASSWORD);
      const maintUrl = buildUrlForDb(dbName, maintRole, APP_USER_PASSWORD);

      // 1. Pre-107 database state (the existing production release).
      await migrate((file) => Number.parseInt(file, 10) < 107);
      await setupDeepAgentsCheckpointer(superuserUrl);
      const preClient = await db.connect();
      try {
        await provisionPre107AppRole(preClient, appRole, APP_USER_PASSWORD);
        await ensureMaintenanceRole(preClient, APP_USER_PASSWORD, maintRole);
      } finally {
        preClient.release();
      }

      expect(
        (await db.query<{ oid: string | null }>("SELECT to_regclass('public.agent_threads')::oid AS oid")).rows[0]!.oid
      ).toBeNull();

      const stagedAppPool = new pg.Pool({ connectionString: appUrl, max: 4 });
      const stagedMaintPool = new pg.Pool({ connectionString: maintUrl, max: 2 });
      const legacySaver = createDeepAgentsCheckpointer(appUrl);

      try {
        const fixture = await seedPersonalAndProjectFixtures(db, "main");
        const peer = await seedPersonalAndProjectFixtures(db, "peer");

        // Seed Turn 1 on the REAL legacy Deep Agents runtime before migration 107:
        // prior tool exchange (lookup_ticket), todos (write_todos), and a virtual file (write_file).
        await runRealLegacyTurn({
          appDb: stagedAppPool,
          legacySaver,
          tenantId: fixture.tenantId,
          userId: fixture.userId,
          sessionId: fixture.personalSessionId,
          runtimeId: "legacy-runtime-1",
          prompt: "Check ticket T-184, track our plan, and draft /notes/plan.md.",
          script: [
            [
              {
                id: "call-todo-1",
                name: "write_todos",
                args: {
                  todos: [
                    { content: "Draft report", status: "in_progress" },
                    { content: "Verify totals", status: "pending" }
                  ]
                }
              },
              {
                id: "call-file-1",
                name: "write_file",
                args: { file_path: "/notes/plan.md", content: "# Plan\nStep 1: gather data" }
              },
              {
                id: "call-ticket-1",
                name: "lookup_ticket",
                args: { id: "T-184" }
              }
            ],
            "Checked T-184 (active), created /notes/plan.md, and recorded the two todos."
          ]
        });

        // Also seed a legacy checkpoint row for the project session to prove backfill skips project chats.
        await db.query(
          `INSERT INTO ${DEEP_AGENTS_CHECKPOINT_SCHEMA}.checkpoints
             (thread_id, checkpoint_ns, checkpoint_id, checkpoint, metadata)
           VALUES ($1, '', 'cp-project-ignored', '{"v":4,"id":"cp-project-ignored","ts":"2026-12-01T00:00:00Z","channel_values":{},"channel_versions":{},"versions_seen":{}}'::jsonb, '{}'::jsonb)`,
          [fixture.projectSessionId]
        );

        // 2. Apply additive migration 107 and re-run production role grants (exact `pnpm db:migrate` flow).
        await migrate((file) => Number.parseInt(file, 10) >= 107);
        await setupDeepAgentsCheckpointer(superuserUrl);
        const postClient = await db.connect();
        try {
          await ensureMaintenanceRole(postClient, APP_USER_PASSWORD, maintRole);
          await ensureAppUserRole(postClient, APP_USER_PASSWORD, appRole);
        } finally {
          postClient.release();
        }

        // 3. Demonstrate the old Deep Agents runtime continues the fixture seamlessly after migration 107.
        const turn2 = await runRealLegacyTurn({
          appDb: stagedAppPool,
          legacySaver,
          tenantId: fixture.tenantId,
          userId: fixture.userId,
          sessionId: fixture.personalSessionId,
          runtimeId: "legacy-runtime-2",
          prompt: "Read /notes/plan.md, update step 1 to verified data, and mark Draft report completed.",
          script: [
            [{ id: "call-read-2", name: "read_file", args: { file_path: "/notes/plan.md" } }],
            [
              {
                id: "call-edit-2",
                name: "edit_file",
                args: {
                  file_path: "/notes/plan.md",
                  old_string: "Step 1: gather data",
                  new_string: "Step 1: verified data"
                }
              },
              {
                id: "call-todo-2",
                name: "write_todos",
                args: {
                  todos: [
                    { content: "Draft report", status: "completed" },
                    { content: "Verify totals", status: "in_progress" }
                  ]
                }
              }
            ],
            "Updated /notes/plan.md to verified data and marked Draft report completed."
          ]
        });

        // Turn 2's first model call saw all Turn 1 messages + the new Turn 2 prompt.
        expect(turn2.model.seenMessageCounts[0]).toBeGreaterThanOrEqual(7);

        const legacyAfterTurn2 = await savedMessages(legacySaver, {
          configurable: { thread_id: fixture.personalSessionId, checkpoint_ns: "" }
        });
        const legacyTupleAfterTurn2 = await legacySaver.getTuple({
          configurable: { thread_id: fixture.personalSessionId, checkpoint_ns: "" }
        });
        expect(legacyTupleAfterTurn2?.checkpoint.channel_values.todos).toEqual([
          { content: "Draft report", status: "completed" },
          { content: "Verify totals", status: "in_progress" }
        ]);

        // 4. Dry-run writes nothing; real backfill converts only the personal session.
        const dryRun = await backfillLegacyThreads(db, { dryRun: true });
        expect(dryRun).toMatchObject({ processed: 1, dryRun: 1, imported: 0, failed: 0 });
        const nativeStore = new PostgresAgentThreadStore(stagedAppPool);
        expect((await nativeStore.loadThread(fixture.tenantId, fixture.personalSessionId)).messages).toEqual([]);

        const firstPass = await backfillLegacyThreads(db);
        expect(firstPass).toMatchObject({
          processed: 1,
          imported: 1,
          updated: 0,
          skippedUpToDate: 0,
          skippedBusy: 0,
          skippedNativeOwned: 0,
          failed: 0
        });

        // Verify the native reader as `app_user` sees equivalent context to the legacy checkpointer.
        const nativeAfterBackfill = await nativeStore.loadThread(fixture.tenantId, fixture.personalSessionId, {
          includeFiles: true
        });
        expect(nativeAfterBackfill.legacyCheckpointId).toBe(legacyTupleAfterTurn2!.checkpoint.id);
        expect(nativeAfterBackfill.nativeOwned).toBe(false);
        expect(nativeAfterBackfill.messages).toHaveLength(legacyAfterTurn2.length);
        expect(nativeAfterBackfill.todos).toEqual([
          { content: "Draft report", status: "completed" },
          { content: "Verify totals", status: "in_progress" }
        ]);
        expect([...nativeAfterBackfill.files.keys()]).toEqual(["/notes/plan.md"]);
        expect(new TextDecoder().decode(nativeAfterBackfill.files.get("/notes/plan.md")!.content)).toBe(
          "# Plan\nStep 1: verified data"
        );
        expect(nativeAfterBackfill.files.get("/notes/plan.md")!.mimeType).toBe("text/markdown");

        // Verify exact tool call & tool result preservation from Turn 1 and Turn 2.
        const toolResults = nativeAfterBackfill.messages.filter(
          (m): m is Extract<typeof m, { role: "tool" }> => m.role === "tool"
        );
        expect(toolResults.find((m) => m.toolCallId === "call-ticket-1")).toMatchObject({
          toolName: "lookup_ticket",
          content: "Ticket T-184: active"
        });
        expect(toolContentText(toolResults.find((m) => m.toolCallId === "call-read-2")?.content)).toContain(
          "Step 1: gather data"
        );

        // Cross-tenant RLS check on the backfilled thread: peer tenant sees nothing.
        const peerRead = await nativeStore.loadThread(peer.tenantId, fixture.personalSessionId, { includeFiles: true });
        expect(peerRead.messages).toEqual([]);
        expect(peerRead.todos).toEqual([]);
        expect(peerRead.files.size).toBe(0);

        // Project session was NOT backfilled.
        const projectRows = await db.query("SELECT 1 FROM public.agent_threads WHERE session_id = $1", [
          fixture.projectSessionId
        ]);
        expect(projectRows.rowCount).toBe(0);

        // Immediate retry is idempotent: skipped_up_to_date, zero duplicates.
        const secondPass = await backfillLegacyThreads(db);
        expect(secondPass).toMatchObject({
          processed: 1,
          imported: 0,
          updated: 0,
          skippedUpToDate: 1,
          failed: 0
        });
        expect((await nativeStore.loadThread(fixture.tenantId, fixture.personalSessionId)).messages).toHaveLength(
          legacyAfterTurn2.length
        );

        // 5. Rollback to the old runtime (Stage 1 / pre-cutover): lossless continuation.
        await runRealLegacyTurn({
          appDb: stagedAppPool,
          legacySaver,
          tenantId: fixture.tenantId,
          userId: fixture.userId,
          sessionId: fixture.personalSessionId,
          runtimeId: "legacy-runtime-3",
          prompt: "Confirm /notes/plan.md and save /notes/rollback.txt.",
          script: [
            [
              { id: "call-read-3", name: "read_file", args: { file_path: "/notes/plan.md" } },
              {
                id: "call-write-3",
                name: "write_file",
                args: { file_path: "/notes/rollback.txt", content: "legacy rollback intact" }
              }
            ],
            "Rollback confirmed: /notes/plan.md still has verified data and /notes/rollback.txt was written."
          ]
        });

        const legacyAfterTurn3 = await savedMessages(legacySaver, {
          configurable: { thread_id: fixture.personalSessionId, checkpoint_ns: "" }
        });
        expect(legacyAfterTurn3.length).toBeGreaterThan(legacyAfterTurn2.length);
        const readResult3 = legacyAfterTurn3.find(
          (m) => (m as { tool_call_id?: string }).tool_call_id === "call-read-3"
        );
        expect(toolContentText(readResult3?.content)).toContain("Step 1: verified data");

        // Catch-up backfill updates the thread atomically with zero duplicate messages.
        const catchupPass = await backfillLegacyThreads(db);
        expect(catchupPass).toMatchObject({
          processed: 1,
          imported: 0,
          updated: 1,
          skippedUpToDate: 0,
          failed: 0
        });
        const nativeAfterCatchup = await nativeStore.loadThread(fixture.tenantId, fixture.personalSessionId, {
          includeFiles: true
        });
        expect(nativeAfterCatchup.messages).toHaveLength(legacyAfterTurn3.length);
        expect([...nativeAfterCatchup.files.keys()]).toEqual(["/notes/plan.md", "/notes/rollback.txt"]);
        expect(new TextDecoder().decode(nativeAfterCatchup.files.get("/notes/rollback.txt")!.content)).toBe(
          "legacy rollback intact"
        );

        // 6. Native cutover write flips `native_owned = true`; retried backfill skips it,
        // while `deep_agents.*` still preserves the complete pre-cutover state for rollback.
        const executions = new SessionExecutionStore(stagedAppPool, "native-replica");
        const nativeExec = await executions.acquire(
          { tenantId: fixture.tenantId, sessionId: fixture.personalSessionId, userId: fixture.userId },
          30_000
        );
        await executions.bindRuntime(nativeExec, "native-runtime-1");
        try {
          await nativeStore.appendStep(
            {
              tenantId: fixture.tenantId,
              sessionId: fixture.personalSessionId,
              userId: fixture.userId,
              executionId: nativeExec.executionId,
              ownerId: nativeExec.ownerId,
              runtimeId: "native-runtime-1"
            },
            fixture.personalSessionId,
            {
              messages: [
                { role: "user", content: "Native Turn 4 prompt" },
                { role: "assistant", content: [{ type: "text", text: "Native Turn 4 reply" }] }
              ],
              fileMutations: [
                {
                  op: "write",
                  path: "/notes/native-only.txt",
                  content: new TextEncoder().encode("post-cutover native state"),
                  mimeType: "text/plain"
                }
              ]
            }
          );
        } finally {
          await executions.release(nativeExec);
        }

        const postCutoverBackfill = await backfillLegacyThreads(db);
        expect(postCutoverBackfill).toMatchObject({
          processed: 1,
          imported: 0,
          updated: 0,
          skippedNativeOwned: 1,
          failed: 0
        });

        const nativeAfterTurn4 = await nativeStore.loadThread(fixture.tenantId, fixture.personalSessionId, {
          includeFiles: true
        });
        expect(nativeAfterTurn4.nativeOwned).toBe(true);
        expect(nativeAfterTurn4.messages).toHaveLength(legacyAfterTurn3.length + 2);
        expect(nativeAfterTurn4.files.has("/notes/native-only.txt")).toBe(true);

        // Post-cutover rollback boundary: legacy saver still holds the exact pre-cutover checkpoint.
        const legacyPreCutoverTuple = await legacySaver.getTuple({
          configurable: { thread_id: fixture.personalSessionId, checkpoint_ns: "" }
        });
        const legacyPreCutoverFiles = legacyPreCutoverTuple!.checkpoint.channel_values.files as Record<string, unknown>;
        expect(Object.keys(legacyPreCutoverFiles).sort()).toEqual(["/notes/plan.md", "/notes/rollback.txt"]);
        expect(legacyPreCutoverFiles["/notes/native-only.txt"]).toBeUndefined();
      } finally {
        await Promise.all([legacySaver.end(), stagedAppPool.end(), stagedMaintPool.end()]);
      }
    });
  }, 120_000);

  test("interrupted backfill (mid-session rollback and mid-batch abort) recovers cleanly on retry with zero partial or duplicate state", async () => {
    await withStagedDatabase(async ({ db, migrate }) => {
      const dbName = (await db.query<{ name: string }>("SELECT current_database() AS name")).rows[0]!.name;
      const appRole = dbName.replace("cogniplane_it_", "cogniplane_it_role_");
      const maintRole = dbName.replace("cogniplane_it_", "cogniplane_it_maint_");
      const superuserUrl = buildUrlForDb(dbName);
      const appUrl = buildUrlForDb(dbName, appRole, APP_USER_PASSWORD);

      await migrate(() => true);
      await setupDeepAgentsCheckpointer(superuserUrl);
      const client = await db.connect();
      try {
        await ensureMaintenanceRole(client, APP_USER_PASSWORD, maintRole);
        await ensureAppUserRole(client, APP_USER_PASSWORD, appRole);
      } finally {
        client.release();
      }

      const stagedAppPool = new pg.Pool({ connectionString: appUrl, max: 4 });
      const legacySaver = createDeepAgentsCheckpointer(appUrl);
      const nativeStore = new PostgresAgentThreadStore(stagedAppPool);

      try {
        // Seed 3 personal sessions across 2 tenants.
        const s1 = await seedPersonalAndProjectFixtures(db, "a");
        const s2 = await seedPersonalAndProjectFixtures(db, "b");
        const s3 = await seedPersonalAndProjectFixtures(db, "c");

        for (const [idx, s] of [s1, s2, s3].entries()) {
          await runRealLegacyTurn({
            appDb: stagedAppPool,
            legacySaver,
            tenantId: s.tenantId,
            userId: s.userId,
            sessionId: s.personalSessionId,
            runtimeId: `rt-${idx}`,
            prompt: `Seed session ${idx}`,
            script: [
              [
                {
                  id: `call-file-${idx}`,
                  name: "write_file",
                  args: { file_path: `/s${idx}.txt`, content: `content-${idx}` }
                },
                {
                  id: `call-todo-${idx}`,
                  name: "write_todos",
                  args: { todos: [{ content: `Task ${idx}`, status: "in_progress" }] }
                }
              ],
              `Done ${idx}`
            ]
          });
        }

        // Case A: Mid-session crash right before COMMIT on s2 -> s2 rolls back with ZERO partial rows.
        const crashedRun = await backfillLegacyThreads(db, {
          beforeCommit: async (target) => {
            if (target.sessionId === s2.personalSessionId) {
              throw new Error("Simulated process crash before COMMIT");
            }
          }
        });
        expect(crashedRun).toMatchObject({
          processed: 3,
          imported: 2,
          failed: 1,
          aborted: false
        });
        for (const table of ["agent_threads", "agent_thread_messages", "agent_thread_files"]) {
          const rows = await db.query(`SELECT 1 FROM public.${table} WHERE session_id = $1`, [s2.personalSessionId]);
          expect(rows.rowCount, `${table} must have 0 partial rows after rollback`).toBe(0);
        }

        // Retry completes s2 without duplicating s1 or s3.
        const retryAfterCrash = await backfillLegacyThreads(db);
        expect(retryAfterCrash).toMatchObject({
          processed: 3,
          imported: 1,
          skippedUpToDate: 2,
          failed: 0,
          aborted: false
        });
        for (const [idx, s] of [s1, s2, s3].entries()) {
          const loaded = await nativeStore.loadThread(s.tenantId, s.personalSessionId, { includeFiles: true });
          const legacyCount = (
            await savedMessages(legacySaver, { configurable: { thread_id: s.personalSessionId, checkpoint_ns: "" } })
          ).length;
          expect(loaded.messages).toHaveLength(legacyCount);
          expect(loaded.todos).toEqual([{ content: `Task ${idx}`, status: "in_progress" }]);
          expect(new TextDecoder().decode(loaded.files.get(`/s${idx}.txt`)!.content)).toBe(`content-${idx}`);
        }

        // Case B: Mid-batch AbortSignal after 1 fresh session -> stops cleanly, retry imports remaining.
        const b1 = await seedPersonalAndProjectFixtures(db, "d");
        const b2 = await seedPersonalAndProjectFixtures(db, "e");
        for (const [idx, s] of [b1, b2].entries()) {
          await runRealLegacyTurn({
            appDb: stagedAppPool,
            legacySaver,
            tenantId: s.tenantId,
            userId: s.userId,
            sessionId: s.personalSessionId,
            runtimeId: `rt-b-${idx}`,
            prompt: `Batch ${idx}`,
            script: [`Reply ${idx}`]
          });
        }

        const controller = new AbortController();
        const abortedRun = await backfillLegacyThreads(db, {
          sessionIds: [b1.personalSessionId, b2.personalSessionId],
          signal: controller.signal,
          onSessionResult: () => controller.abort()
        });
        expect(abortedRun).toMatchObject({
          processed: 1,
          imported: 1,
          aborted: true,
          failed: 0
        });

        const resumedRun = await backfillLegacyThreads(db, {
          sessionIds: [b1.personalSessionId, b2.personalSessionId]
        });
        expect(resumedRun).toMatchObject({
          processed: 2,
          imported: 1,
          skippedUpToDate: 1,
          aborted: false,
          failed: 0
        });
      } finally {
        await Promise.all([legacySaver.end(), stagedAppPool.end()]);
      }
    });
  }, 120_000);

  test("skips busy sessions until quiescent, converts _summarizationEvent, and cleans up on session purge", async () => {
    await withStagedDatabase(async ({ db, migrate }) => {
      const dbName = (await db.query<{ name: string }>("SELECT current_database() AS name")).rows[0]!.name;
      const appRole = dbName.replace("cogniplane_it_", "cogniplane_it_role_");
      const maintRole = dbName.replace("cogniplane_it_", "cogniplane_it_maint_");
      const superuserUrl = buildUrlForDb(dbName);
      const appUrl = buildUrlForDb(dbName, appRole, APP_USER_PASSWORD);
      const maintUrl = buildUrlForDb(dbName, maintRole, APP_USER_PASSWORD);

      await migrate(() => true);
      await setupDeepAgentsCheckpointer(superuserUrl);
      const client = await db.connect();
      try {
        await ensureMaintenanceRole(client, APP_USER_PASSWORD, maintRole);
        await ensureAppUserRole(client, APP_USER_PASSWORD, appRole);
      } finally {
        client.release();
      }

      const stagedAppPool = new pg.Pool({ connectionString: appUrl, max: 4 });
      const stagedMaintPool = new pg.Pool({ connectionString: maintUrl, max: 2 });
      const legacySaver = createDeepAgentsCheckpointer(appUrl);
      const nativeStore = new PostgresAgentThreadStore(stagedAppPool);

      try {
        const fixture = await seedPersonalAndProjectFixtures(db, "busy");
        await runRealLegacyTurn({
          appDb: stagedAppPool,
          legacySaver,
          tenantId: fixture.tenantId,
          userId: fixture.userId,
          sessionId: fixture.personalSessionId,
          runtimeId: "rt-busy",
          prompt: "Hello before busy check",
          script: ["Reply before busy check"]
        });

        // 1. Active execution lease causes backfill to defer with `skipped_busy`.
        const executions = new SessionExecutionStore(stagedAppPool, "replica-busy");
        const activeLease = await executions.acquire(
          { tenantId: fixture.tenantId, sessionId: fixture.personalSessionId, userId: fixture.userId },
          30_000
        );
        const busyLeaseResult = await backfillLegacySession(db, {
          tenantId: fixture.tenantId,
          sessionId: fixture.personalSessionId
        });
        expect(busyLeaseResult.status).toBe("skipped_busy");
        await executions.release(activeLease);

        // 2. Unexpired pending approval also causes backfill to defer with `skipped_busy`.
        const runtimeId = `rt_approval_${randomUUID()}`;
        await db.query(
          `INSERT INTO runtime_sessions (session_id, tenant_id, user_id, runtime_id, workspace_path, runtime_version)
           VALUES ($1, $2, $3, $4, '/workspace', 'test')`,
          [fixture.personalSessionId, fixture.tenantId, fixture.userId, runtimeId]
        );
        const approvalId = `apr_${randomUUID()}`;
        await db.query(
          `INSERT INTO approvals
             (approval_id, tenant_id, session_id, user_id, runtime_id, turn_id, item_id,
              request_method, request_id, kind, title, summary, status, expires_at)
           VALUES ($1, $2, $3, $4, $5, 'turn-1', 'item-1', 'tools/call', 'req-1', 'tool', 'Run tool',
                   'Pending approval blocks backfill', 'pending', NOW() + INTERVAL '5 minutes')`,
          [approvalId, fixture.tenantId, fixture.personalSessionId, fixture.userId, runtimeId]
        );
        const busyApprovalResult = await backfillLegacySession(db, {
          tenantId: fixture.tenantId,
          sessionId: fixture.personalSessionId
        });
        expect(busyApprovalResult.status).toBe("skipped_busy");

        await db.query("UPDATE approvals SET status = 'approved' WHERE approval_id = $1", [approvalId]);
        const importedResult = await backfillLegacySession(db, {
          tenantId: fixture.tenantId,
          sessionId: fixture.personalSessionId
        });
        expect(importedResult.status).toBe("imported");

        // 3. Legacy checkpoint with `_summarizationEvent` maps into `summary` + `summaryThroughSeq`.
        const sumFixture = await seedPersonalAndProjectFixtures(db, "sum");
        const sumExec = await executions.acquire(
          { tenantId: sumFixture.tenantId, sessionId: sumFixture.personalSessionId, userId: sumFixture.userId },
          30_000
        );
        await executions.bindRuntime(sumExec, "rt-sum");
        const sumFence: CheckpointWriteFence = {
          tenantId: sumFixture.tenantId,
          sessionId: sumFixture.personalSessionId,
          userId: sumFixture.userId,
          executionId: sumExec.executionId,
          ownerId: sumExec.ownerId,
          runtimeId: "rt-sum"
        };
        await legacySaver.put(
          {
            configurable: {
              thread_id: sumFixture.personalSessionId,
              checkpoint_ns: "",
              [CHECKPOINT_FENCE_KEY]: sumFence
            }
          },
          {
            v: 4,
            id: "cp-summary-1",
            ts: new Date().toISOString(),
            channel_values: {
              messages: [
                new HumanMessage("old prompt"),
                new AIMessage("old reply"),
                new HumanMessage("recent prompt"),
                new AIMessage("recent reply")
              ],
              _summarizationEvent: {
                cutoffIndex: 2,
                summaryMessage: new HumanMessage("Summary of earlier exchange."),
                filePath: null
              }
            },
            channel_versions: { messages: 1, _summarizationEvent: 1 },
            versions_seen: {}
          },
          { source: "loop", step: 1, parents: {} },
          { messages: 1, _summarizationEvent: 1 }
        );
        await executions.release(sumExec);

        const sumBackfill = await backfillLegacySession(db, {
          tenantId: sumFixture.tenantId,
          sessionId: sumFixture.personalSessionId
        });
        expect(sumBackfill).toMatchObject({ status: "imported", hasSummary: true, messageCount: 4 });
        const loadedSum = await nativeStore.loadThread(sumFixture.tenantId, sumFixture.personalSessionId);
        expect(loadedSum.summary).toBe("Summary of earlier exchange.");
        expect(loadedSum.summaryThroughSeq).toBe(2);
        expect(loadedSum.messageSeqs).toEqual([3, 4]);
        expect(loadedSum.messages).toEqual([
          { role: "user", content: "recent prompt" },
          { role: "assistant", content: [{ type: "text", text: "recent reply" }] }
        ]);

        // 4. Session deletion (real Trash purge) cascades `public.agent_threads*` and purges `deep_agents.*`.
        await db.query(
          "UPDATE sessions SET status = 'deleted', deleted_at = NOW() - INTERVAL '31 days' WHERE session_id = $1",
          [fixture.personalSessionId]
        );
        const sessionStore = new SessionStore(stagedAppPool, stagedMaintPool);
        await sessionStore.cleanupExpired(
          { delete: vi.fn(async () => undefined) },
          {
            purgeRuntime: async ({ sessionId }) => {
              await legacySaver.deleteThread(sessionId);
            }
          }
        );

        for (const table of ["agent_threads", "agent_thread_messages", "agent_thread_files"]) {
          const left = await db.query(`SELECT 1 FROM public.${table} WHERE session_id = $1`, [
            fixture.personalSessionId
          ]);
          expect(left.rowCount, table).toBe(0);
        }
        expect(
          await legacySaver.getTuple({
            configurable: { thread_id: fixture.personalSessionId, checkpoint_ns: "" }
          })
        ).toBeUndefined();
        // Unrelated session stays intact.
        expect((await nativeStore.loadThread(sumFixture.tenantId, sumFixture.personalSessionId)).messages).toHaveLength(
          2
        );
      } finally {
        await Promise.all([legacySaver.end(), stagedAppPool.end(), stagedMaintPool.end()]);
      }
    });
  }, 120_000);
});
