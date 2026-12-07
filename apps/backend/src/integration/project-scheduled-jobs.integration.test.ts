// A project schedule runs in a chat of its project, as its creator and with
// the creator's current access to the project (migration 106,
// docs/architecture/runtime.md#project-schedules).
//
// These tests run the production store SQL (UserSettingsStore, ProjectStore,
// ProjectFileStore, SessionStore, SessionExecutionStore) and SchedulerWorker
// against real Postgres. Only the runtime and the tool context are fakes: no
// model or sandbox runs.

import { randomUUID } from "node:crypto";
import { EventType, type BaseEvent } from "@ag-ui/client";
import { describe, expect, test } from "vitest";

import type { RuntimeSessionRef } from "../runtime-contracts.js";
import { AuditEventStore } from "../services/audit-event-store.js";
import { AGUI_INTERRUPTED_RESULT } from "../services/deep-agents/agui-events.js";
import { MessageStore } from "../services/message-store.js";
import { ProjectAccessError } from "../services/project-access.js";
import { ProjectFileStore } from "../services/project-file-store.js";
import { ProjectStore } from "../services/project-store.js";
import {
  PROJECT_STOP_RUN_ERRORS,
  TURN_QUOTA_RUN_ERROR,
  SchedulerWorker,
  type SchedulerRuntimeAdapter,
  type SchedulerWorkerDeps
} from "../services/scheduler-worker.js";
import { SessionExecutionStore } from "../services/session-execution-store.js";
import { SessionStore } from "../services/session-store.js";
import { TenantDeletionService } from "../services/tenant-deletion-service.js";
import type { LimitExceededErrorPayload } from "../services/request-limits.js";
import { UserSettingsStore } from "../services/user-settings-store.js";
import { disabledDraftPii } from "../test-helpers/composition-stubs.js";
import { createSilentLogger } from "../test-helpers/silent-logger.js";
import { adminDatabaseUrl, appPool, maintenancePool, superuserPool } from "./support/database.js";
import { seedMembership, seedTenant, seedUser } from "./support/fixtures.js";

const PAST = () => new Date(Date.now() - 60_000).toISOString();

function settingsStore() {
  return new UserSettingsStore(appPool(), maintenancePool());
}
function projectStore() {
  return new ProjectStore(appPool());
}

type Fixture = { tenantId: string; owner: string; creator: string; projectId: string };

/** A project with its owner, and `creator` as an editor of it. */
async function projectWithEditor(): Promise<Fixture> {
  const tenantId = await seedTenant();
  const owner = await seedUser();
  const creator = await seedUser();
  for (const user of [owner, creator]) await seedMembership(tenantId, user);
  const projectId = (await projectStore().create(tenantId, owner, "Research")).projectId;
  await setRole({ tenantId, projectId }, creator, "editor");
  return { tenantId, owner, creator, projectId };
}

async function setRole(project: { tenantId: string; projectId: string }, userId: string, role: "editor" | "viewer" | null) {
  await superuserPool().query(
    "DELETE FROM project_memberships WHERE tenant_id=$1 AND project_id=$2 AND user_id=$3",
    [project.tenantId, project.projectId, userId]
  );
  if (role) {
    await superuserPool().query(
      "INSERT INTO project_memberships (tenant_id, project_id, user_id, role) VALUES ($1,$2,$3,$4)",
      [project.tenantId, project.projectId, userId, role]
    );
  }
}

function jobFields(fixture: Fixture, overrides: { projectId?: string | null; enabled?: boolean; userId?: string } = {}) {
  return {
    tenantId: fixture.tenantId,
    jobId: randomUUID(),
    userId: overrides.userId ?? fixture.creator,
    jobName: "Weekly digest",
    description: null,
    // Once a year: the slot that a claim takes next is not due again in a test.
    cronExpression: "0 0 1 1 *",
    timeZone: "UTC",
    targetType: "prompt" as const,
    targetRef: null,
    input: { prompt: "Summarize the project files." },
    settingsSnapshot: {},
    enabled: overrides.enabled ?? true,
    nextRunAt: PAST(),
    ownerSecurityVersion: null,
    projectId: overrides.projectId === undefined ? fixture.projectId : overrides.projectId
  };
}

/** A due project job of the creator, saved as the route saves it. */
async function saveDueJob(fixture: Fixture): Promise<string> {
  const fields = jobFields(fixture);
  const created = await settingsStore().createScheduledJob(fields, { maxActive: 0 });
  expect(created.status).toBe("created");
  return fields.jobId;
}

async function jobRow(jobId: string) {
  return (await superuserPool().query(
    "SELECT enabled, paused_reason, next_run_at, project_id, consecutive_failures FROM scheduled_jobs WHERE job_id = $1",
    [jobId]
  )).rows[0] as {
    enabled: boolean; paused_reason: string | null; next_run_at: Date | null; project_id: string | null;
    consecutive_failures: number;
  };
}

async function runRows(jobId: string) {
  return (await superuserPool().query(
    "SELECT status, error_message, session_id FROM scheduled_job_runs WHERE job_id = $1 ORDER BY created_at", [jobId]
  )).rows as Array<{ status: string; error_message: string | null; session_id: string | null }>;
}

async function projectSessions(fixture: Fixture) {
  return (await superuserPool().query(
    "SELECT session_id, user_id, purpose, session_name FROM sessions WHERE tenant_id=$1 AND project_id=$2 AND purpose <> 'project_reference' ORDER BY created_at",
    [fixture.tenantId, fixture.projectId]
  )).rows as Array<{ session_id: string; user_id: string; purpose: string; session_name: string }>;
}

async function pauseAudits(tenantId: string) {
  return (await superuserPool().query(
    "SELECT user_id, payload FROM audit_events WHERE tenant_id = $1 AND event_type = 'scheduler.job.disabled' ORDER BY id",
    [tenantId]
  )).rows as Array<{ user_id: string; payload: Record<string, unknown> }>;
}

function sessionRef(sessionId: string): RuntimeSessionRef {
  return {
    sessionId,
    runtimeId: `rt-${sessionId}`,
    runtimePolicy: {
      id: "default-profile", label: "Default", description: null, webSearchMode: "disabled",
      approvalPolicy: "never", approvalReviewer: "user", sandboxMode: "workspace-write",
      sandboxEgressDomains: [], allowCommandExecution: true, autoApproveReadOnlyTools: false,
      policyEnforcementMode: "monitor", developerInstructions: null, enabledToolIds: [],
      enabledMcpServers: [], version: 1, hash: "abc123"
    }
  };
}

/**
 * A worker on the production stores, limited to one tenant's due jobs: the
 * suite database holds due jobs of other test files too. `duringTurn` runs
 * while the turn holds its lease; the turn then runs until the worker aborts
 * the runtime, or ends at once when `duringTurn` is absent.
 */
function scopedWorker(tenantId: string, options: {
  duringTurn?: (sessionId: string) => Promise<void>;
  heartbeatMs?: number;
  /** The daily turn quota refuses the turn. */
  quotaExceeded?: boolean;
} = {}) {
  const settings = settingsStore();
  const executions = new SessionExecutionStore(appPool());
  const toolContexts: Array<{ sessionId: string; userId: string; metadata: Record<string, unknown> }> = [];
  const turns: Array<{ sessionId: string; projectApprovalMode?: string; projectInstructions?: unknown; turnContext?: string }> = [];
  const aborts: string[] = [];
  let aborted!: () => void;
  const abortSignal = new Promise<void>((resolve) => { aborted = resolve; });
  const runtime: SchedulerRuntimeAdapter = {
    id: "deep-agents",
    createSession: async (input) => sessionRef(input.sessionId),
    runMessageAGUI: (session, input) => {
      turns.push({
        sessionId: session.sessionId, projectApprovalMode: input.projectApprovalMode,
        projectInstructions: input.projectInstructions, turnContext: input.turnContext
      });
      return (async function* (): AsyncGenerator<BaseEvent> {
        yield { type: EventType.RUN_STARTED, threadId: session.sessionId, runId: "run" } as BaseEvent;
        yield { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "Digest ready." } as BaseEvent;
        if (options.duringTurn) {
          await options.duringTurn(session.sessionId);
          await abortSignal;
          yield { type: EventType.RUN_FINISHED, threadId: session.sessionId, runId: "run", result: AGUI_INTERRUPTED_RESULT } as BaseEvent;
          return;
        }
        yield { type: EventType.RUN_FINISHED, threadId: session.sessionId, runId: "run" } as BaseEvent;
      })();
    },
    abortSession: async (input) => {
      aborts.push(input.sessionId);
      aborted();
    },
    purgeSessionData: async () => {},
    destroySandbox: async () => "killed"
  };
  const deps: SchedulerWorkerDeps = {
    settings: {
      listDueJobs: async () => (await settings.listDueJobs(10_000)).filter((job) => job.tenantId === tenantId),
      claimJob: settings.claimJob.bind(settings),
      parkJob: settings.parkJob.bind(settings),
      attachJobRunSession: settings.attachJobRunSession.bind(settings),
      finishJobRun: settings.finishJobRun.bind(settings),
      sweepStaleJobRuns: async () => [],
      pauseJobForSecurityChange: settings.pauseJobForSecurityChange.bind(settings),
      getOwnerSecurityVersion: settings.getOwnerSecurityVersion.bind(settings),
      projectJobStop: settings.projectJobStop.bind(settings),
      pauseJobForProject: settings.pauseJobForProject.bind(settings)
    },
    sessions: new SessionStore(appPool()),
    projectTurns: {
      projects: projectStore(),
      files: new ProjectFileStore(appPool(), createSilentLogger(), disabledDraftPii, maintenancePool()),
      sessions: new SessionStore(appPool(), maintenancePool())
    },
    messages: new MessageStore(appPool()),
    toolContexts: {
      create: async (input) => {
        toolContexts.push({ sessionId: input.sessionId, userId: input.userId, metadata: input.metadata ?? {} });
        return {
          toolContextId: randomUUID(), tenantId: input.tenantId, sessionId: input.sessionId, userId: input.userId,
          runtimeId: input.runtimeId, runtimePolicyId: input.runtimePolicyId, messageId: input.messageId,
          credentialEnvelope: {}, metadata: input.metadata ?? {},
          expiresAt: new Date(Date.now() + input.ttlMs).toISOString(), createdAt: new Date().toISOString()
        };
      }
    },
    runtimeAdapter: runtime,
    resolveRuntime: async () => ({ kind: "ok", adapter: runtime, modelId: null }),
    // The lease of a real scheduled turn. No test here reaches the caps.
    turnAdmission: {
      executions,
      limits: {
        consumeTurnQuota: async () => options.quotaExceeded
          ? {
              error: "limit_exceeded", limitType: "usage_quota", resource: "message_turn", scope: "user", limit: 200,
              retryAfterMs: 1_000, resetAt: new Date().toISOString(), message: "Daily turn quota exceeded"
            } satisfies LimitExceededErrorPayload
          : null
      },
      leaseMs: 30_000,
      heartbeatMs: options.heartbeatMs ?? 5_000,
      caps: { perUser: 100, perTenant: 1_000 }
    },
    auditEvents: new AuditEventStore(appPool()),
    logger: createSilentLogger()
  };
  const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 5, jobTimeoutMs: 60_000, maxConsecutiveFailures: 3 });
  return { tick: () => worker.tick(), toolContexts, turns, aborts, executions };
}

describe.skipIf(!adminDatabaseUrl())("project scheduled jobs: saving", () => {
  test("a project job needs editor access to an active project, also when it is saved off", async () => {
    const fixture = await projectWithEditor();
    const store = settingsStore();
    const outsider = await seedUser();
    const viewer = await seedUser();
    for (const user of [outsider, viewer]) await seedMembership(fixture.tenantId, user);
    await setRole(fixture, viewer, "viewer");
    const refusal = async (userId: string, enabled: boolean) =>
      store.createScheduledJob(jobFields(fixture, { userId, enabled }), { maxActive: 0 }).then(
        () => null, (error: unknown) => error instanceof ProjectAccessError ? error.code : String(error)
      );

    for (const enabled of [true, false]) {
      // A member who cannot read the project gets the answer of a project that does not exist.
      expect(await refusal(outsider, enabled)).toBe("project_not_found");
      expect(await refusal(viewer, enabled)).toBe("project_role_required");
    }
    expect((await superuserPool().query(
      "SELECT 1 FROM scheduled_jobs WHERE tenant_id=$1", [fixture.tenantId]
    )).rowCount).toBe(0);

    const created = await store.createScheduledJob(jobFields(fixture), { maxActive: 0 });
    expect(created).toMatchObject({ status: "created", job: { projectId: fixture.projectId, projectName: "Research" } });

    expect(await projectStore().setArchived(fixture.tenantId, fixture.owner, fixture.projectId, true)).toBe(true);
    expect(await refusal(fixture.creator, true)).toBe("project_archived");
    expect(await refusal(fixture.creator, false)).toBe("project_archived");
  });

  test("a job cannot name a project of another tenant", async () => {
    const fixture = await projectWithEditor();
    const other = await projectWithEditor();
    // The creator is a member of both tenants; the access check reads the job's tenant.
    await seedMembership(other.tenantId, fixture.creator);
    await expect(settingsStore().createScheduledJob(
      jobFields(fixture, { projectId: other.projectId }), { maxActive: 0 }
    )).rejects.toMatchObject({ code: "project_not_found" });
    // The foreign key has the tenant in it too.
    await expect(superuserPool().query(
      `INSERT INTO scheduled_jobs (job_id, tenant_id, user_id, job_name, cron_expression, time_zone, project_id)
       VALUES ($1, $2, $3, 'cross tenant', '0 0 1 1 *', 'UTC', $4)`,
      [randomUUID(), fixture.tenantId, fixture.creator, other.projectId]
    )).rejects.toMatchObject({ constraint: "scheduled_jobs_project_fk" });
  });

  test("the list gives the project name only while the creator can read the project", async () => {
    const fixture = await projectWithEditor();
    const store = settingsStore();
    const jobId = await saveDueJob(fixture);
    await store.createScheduledJob(jobFields(fixture, { projectId: null }), { maxActive: 0 });
    const names = async () => (await store.listScheduledJobs(fixture.tenantId, fixture.creator)).scheduledJobs
      .map((job) => [job.projectId, job.projectName]);

    expect(await names()).toEqual(expect.arrayContaining([[fixture.projectId, "Research"], [null, null]]));
    expect(await names()).toHaveLength(2);

    await setRole(fixture, fixture.creator, null);
    await projectStore().rename(fixture.tenantId, fixture.owner, fixture.projectId, "Renamed after the creator left");
    expect(await names()).toEqual(expect.arrayContaining([[fixture.projectId, null], [null, null]]));
    expect(await store.getScheduledJob(fixture.tenantId, jobId, fixture.creator))
      .toMatchObject({ projectId: fixture.projectId, projectName: null });
  });

  test("an edit keeps the project, and checks the access only for a job that stays on", async () => {
    const fixture = await projectWithEditor();
    const store = settingsStore();
    const fields = jobFields(fixture);
    await store.createScheduledJob(fields, { maxActive: 0 });
    const other = (await projectStore().create(fixture.tenantId, fixture.creator, "Other")).projectId;
    const edit = (enabled: boolean, projectId: string | null = fixture.projectId) => store.updateScheduledJob(
      { ...fields, projectId, jobName: "Edited", enabled, nextRunAt: enabled ? PAST() : null }, { maxActive: 0 }
    );

    expect(await edit(true)).toMatchObject({ status: "updated", job: { jobName: "Edited", projectId: fixture.projectId } });
    // The store edits only a job of the project that the caller names: an
    // edit cannot move the job to a project that its creator owns, or out of
    // its project, and so cannot skip the access check of the job's project.
    expect(await edit(true, other)).toEqual({ status: "not_found" });
    expect(await edit(true, null)).toEqual({ status: "not_found" });
    expect(await edit(false, null)).toEqual({ status: "not_found" });
    expect((await jobRow(fields.jobId)).project_id).toBe(fixture.projectId);

    await setRole(fixture, fixture.creator, "viewer");
    await expect(edit(true)).rejects.toMatchObject({ code: "project_role_required" });
    expect((await jobRow(fields.jobId)).enabled).toBe(true);
    // The creator can always turn the job off.
    expect(await edit(false)).toMatchObject({ status: "updated", job: { enabled: false, projectId: fixture.projectId } });

    await setRole(fixture, fixture.creator, "editor");
    expect(await edit(true)).toMatchObject({ status: "updated", job: { enabled: true } });
    expect((await jobRow(fields.jobId)).project_id).toBe(fixture.projectId);
  });
});

describe.skipIf(!adminDatabaseUrl())("project scheduled jobs: runs", () => {
  test("an allowed run is a chat of the project by its creator, with project authority and no personal authority", async () => {
    const fixture = await projectWithEditor();
    await superuserPool().query(
      "UPDATE projects SET instructions='Write in French.', instructions_revision=2, approval_mode='manual', agent_file_mode='read-write' WHERE project_id=$1",
      [fixture.projectId]
    );
    const jobId = await saveDueJob(fixture);
    const worker = scopedWorker(fixture.tenantId);
    await worker.tick();

    // The run's chat is in the project, attributed to the creator, with the scheduled purpose.
    const sessions = await projectSessions(fixture);
    expect(sessions).toEqual([
      { session_id: expect.any(String), user_id: fixture.creator, purpose: "scheduled", session_name: "[Scheduled] Weekly digest" }
    ]);
    const sessionId = sessions[0]!.session_id;
    expect(await runRows(jobId)).toEqual([{ status: "completed", error_message: null, session_id: sessionId }]);
    // No personal chat of the creator.
    expect((await superuserPool().query(
      "SELECT 1 FROM sessions WHERE tenant_id=$1 AND user_id=$2 AND project_id IS NULL", [fixture.tenantId, fixture.creator]
    )).rowCount).toBe(0);
    // The creator is the author of the prompt and of the reply.
    expect((await superuserPool().query(
      "SELECT role, user_id, status FROM messages WHERE tenant_id=$1 AND session_id=$2 ORDER BY id", [fixture.tenantId, sessionId]
    )).rows).toEqual([
      { role: "user", user_id: fixture.creator, status: "completed" },
      { role: "assistant", user_id: fixture.creator, status: "completed" }
    ]);

    // The turn got the project's instructions, approval mode and file context.
    expect(worker.turns).toEqual([{
      sessionId, turnContext: "scheduled", projectApprovalMode: "manual",
      projectInstructions: { projectId: fixture.projectId, revision: 2, instructions: "Write in French." }
    }]);
    expect(worker.toolContexts[0]).toMatchObject({
      sessionId, userId: fixture.creator,
      metadata: {
        turnContext: "scheduled",
        projectContext: { projectId: fixture.projectId, agentFileMode: "read-write", snapshot: { projectId: fixture.projectId } }
      }
    });

    // What the runtime config and the MCP gateway read for this chat: project
    // skills, and no personal skills, memories, connections or credentials,
    // also for the creator.
    const sessionStore = new SessionStore(appPool());
    expect(await sessionStore.getRuntimeCapabilities(fixture.tenantId, sessionId, fixture.creator)).toMatchObject({
      personalAuthority: false, personalUserId: null, projectId: fixture.projectId
    });
    expect(await sessionStore.getReadable(fixture.tenantId, sessionId, fixture.creator))
      .toMatchObject({ projectId: fixture.projectId, purpose: "scheduled" });
    // Other project members read the chat; its lease is released.
    expect(await sessionStore.getReadable(fixture.tenantId, sessionId, fixture.owner)).toMatchObject({ sessionId });
    expect(await worker.executions.currentOwner(fixture.tenantId, sessionId)).toBeNull();

    expect(await jobRow(jobId)).toMatchObject({ enabled: true, paused_reason: null, consecutive_failures: 0 });
    expect(await pauseAudits(fixture.tenantId)).toEqual([]);
    // The reply stays in the project chat. The creator's run list has no copy of it.
    expect((await settingsStore().listJobRuns(fixture.tenantId, jobId, fixture.creator))[0])
      .toMatchObject({ status: "completed", sessionId, summary: null });
  });

  test("a run that a turn limit refuses leaves no chat in the project, at each slot", async () => {
    const fixture = await projectWithEditor();
    const jobId = await saveDueJob(fixture);
    const worker = scopedWorker(fixture.tenantId, { quotaExceeded: true });
    await worker.tick();

    // The refusal does not count toward the failure limit, so the job stays on.
    expect(await jobRow(jobId)).toMatchObject({ enabled: true, paused_reason: null, consecutive_failures: 0 });
    expect(await runRows(jobId)).toEqual([{ status: "failed", error_message: TURN_QUOTA_RUN_ERROR, session_id: null }]);
    // The chat that the run made for its lease is deleted, with its lease row.
    expect(await projectSessions(fixture)).toEqual([]);
    expect((await superuserPool().query(
      "SELECT 1 FROM session_executions WHERE tenant_id=$1 AND project_id=$2", [fixture.tenantId, fixture.projectId]
    )).rowCount).toBe(0);
    // The run's audit event names no chat.
    expect((await superuserPool().query(
      "SELECT session_id FROM audit_events WHERE tenant_id=$1 AND event_type='scheduler.job.run.failed'", [fixture.tenantId]
    )).rows).toEqual([{ session_id: null }]);
  });

  test("only an unused run chat of its creator is deleted", async () => {
    const fixture = await projectWithEditor();
    const sessions = new SessionStore(appPool(), maintenancePool());
    const projects = projectStore();
    const chat = (purpose?: "scheduled") =>
      projects.createSession(fixture.tenantId, fixture.creator, fixture.projectId, "Chat", purpose ? { purpose } : {});
    const discard = (sessionId: string, userId = fixture.creator, tenantId = fixture.tenantId) =>
      sessions.discardUnusedProjectRunChat(tenantId, sessionId, userId);

    // A normal project chat, and a personal scheduled chat, are never deleted.
    const normal = (await chat())!;
    expect(await discard(normal)).toBe(false);
    const personal = (await sessions.create(fixture.tenantId, fixture.creator, "[Scheduled] personal", { purpose: "scheduled" })).sessionId;
    expect(await discard(personal)).toBe(false);

    // A run chat with a message stays.
    const used = (await chat("scheduled"))!;
    await new MessageStore(appPool()).create({
      tenantId: fixture.tenantId, sessionId: used, userId: fixture.creator, role: "user", status: "completed", content: "Prompt"
    });
    expect(await discard(used)).toBe(false);

    // A run chat that a turn holds stays.
    const busy = (await chat("scheduled"))!;
    const executions = new SessionExecutionStore(appPool());
    const lease = await executions.acquire({ tenantId: fixture.tenantId, sessionId: busy, userId: fixture.creator }, 30_000);
    expect(await discard(busy)).toBe(false);
    await executions.release(lease);

    // Another member, and another tenant, cannot delete the chat.
    const unused = (await chat("scheduled"))!;
    expect(await discard(unused, fixture.owner)).toBe(false);
    expect(await discard(unused, fixture.creator, await seedTenant())).toBe(false);
    expect((await projectSessions(fixture)).map((row) => row.session_id).sort()).toEqual([normal, used, busy, unused].sort());

    expect(await discard(unused)).toBe(true);
    expect(await discard(busy)).toBe(true);
    expect((await projectSessions(fixture)).map((row) => row.session_id).sort()).toEqual([normal, used].sort());
  });

  test("a slot that comes due while the previous run of the job is pending is skipped; no chat", async () => {
    const fixture = await projectWithEditor();
    const jobId = await saveDueJob(fixture);
    await superuserPool().query(
      `INSERT INTO scheduled_job_runs (tenant_id, run_id, job_id, user_id, status, started_at)
       VALUES ($1, $2, $3, $4, 'pending', NOW())`,
      [fixture.tenantId, randomUUID(), jobId, fixture.creator]
    );
    const worker = scopedWorker(fixture.tenantId);
    await worker.tick();

    expect((await runRows(jobId)).map((run) => run.status).sort()).toEqual(["pending", "skipped"]);
    expect(await projectSessions(fixture)).toEqual([]);
    expect(worker.turns).toEqual([]);
  });

  test("the project list has a filter for the projects that a job of the member can run in", async () => {
    const fixture = await projectWithEditor();
    const viewerOnly = (await projectStore().create(fixture.tenantId, fixture.owner, "Read only")).projectId;
    await setRole({ tenantId: fixture.tenantId, projectId: viewerOnly }, fixture.creator, "viewer");
    const names = async (editable: boolean) =>
      (await projectStore().list(fixture.tenantId, fixture.creator, { editable })).projects.map((project) => project.name).sort();

    expect(await names(false)).toEqual(["Read only", "Research"]);
    expect(await names(true)).toEqual(["Research"]);
  });

  test.each([
    { name: "has no role in the project", role: null },
    { name: "is only a viewer", role: "viewer" }
  ] as const)("a creator who $name gets no run in the project; the job is paused", async ({ role }) => {
    const fixture = await projectWithEditor();
    const jobId = await saveDueJob(fixture);
    await setRole(fixture, fixture.creator, role);
    const worker = scopedWorker(fixture.tenantId);
    await worker.tick();

    expect(await projectSessions(fixture)).toEqual([]);
    expect(worker.turns).toEqual([]);
    expect(await runRows(jobId)).toEqual([
      { status: "failed", error_message: PROJECT_STOP_RUN_ERRORS.project_access, session_id: null }
    ]);
    // Paused, not counted as a failure of the job.
    expect(await jobRow(jobId)).toMatchObject({
      enabled: false, paused_reason: "project_access", next_run_at: null, consecutive_failures: 0
    });
    expect(await pauseAudits(fixture.tenantId)).toEqual([{
      user_id: fixture.creator,
      payload: { jobId, projectId: fixture.projectId, reason: "project_access", disabled: true }
    }]);

    // The paused job is not due: the next tick writes no run.
    await worker.tick();
    expect(await runRows(jobId)).toHaveLength(1);

    // With the access back, the creator's save turns the job on again.
    await setRole(fixture, fixture.creator, "editor");
    const store = settingsStore();
    const saved = await store.getScheduledJob(fixture.tenantId, jobId, fixture.creator);
    expect(saved).toMatchObject({ enabled: false, pausedReason: "project_access" });
    const resumed = await store.updateScheduledJob({
      ...jobFields(fixture), jobId, nextRunAt: PAST()
    }, { maxActive: 0 });
    expect(resumed).toMatchObject({ status: "updated", job: { enabled: true, pausedReason: null } });
    await worker.tick();
    expect((await runRows(jobId)).map((run) => run.status)).toEqual(["failed", "completed"]);
  });

  test("an archived project gets no run; the job is paused until the creator turns it on again", async () => {
    const fixture = await projectWithEditor();
    const jobId = await saveDueJob(fixture);
    await projectStore().setArchived(fixture.tenantId, fixture.owner, fixture.projectId, true);
    const worker = scopedWorker(fixture.tenantId);
    await worker.tick();

    expect(await projectSessions(fixture)).toEqual([]);
    expect(worker.turns).toEqual([]);
    expect(await runRows(jobId)).toEqual([
      { status: "failed", error_message: PROJECT_STOP_RUN_ERRORS.project_archived, session_id: null }
    ]);
    expect(await jobRow(jobId)).toMatchObject({ enabled: false, paused_reason: "project_archived", next_run_at: null });
    expect((await pauseAudits(fixture.tenantId))[0]!.payload).toMatchObject({ reason: "project_archived" });

    // A restore alone does not turn the job on.
    await projectStore().setArchived(fixture.tenantId, fixture.owner, fixture.projectId, false);
    await worker.tick();
    expect(await runRows(jobId)).toHaveLength(1);
    expect((await jobRow(jobId)).enabled).toBe(false);
  });

  test("a project job whose creator left the tenant is not claimed", async () => {
    const fixture = await projectWithEditor();
    const jobId = await saveDueJob(fixture);
    await superuserPool().query(
      "DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2", [fixture.tenantId, fixture.creator]
    );
    await scopedWorker(fixture.tenantId).tick();

    expect(await runRows(jobId)).toEqual([]);
    expect(await projectSessions(fixture)).toEqual([]);
  });

  test("access that ends during the turn stops the turn and pauses the job", async () => {
    const fixture = await projectWithEditor();
    const jobId = await saveDueJob(fixture);
    const worker = scopedWorker(fixture.tenantId, {
      heartbeatMs: 25,
      // The project owner removes the creator's role while the turn runs.
      duringTurn: async () => setRole(fixture, fixture.creator, null)
    });
    await worker.tick();

    const [session] = await projectSessions(fixture);
    // The lease renewal reads the creator's role; the worker stopped that runtime.
    expect(worker.aborts).toContain(session!.session_id);
    expect(await runRows(jobId)).toEqual([
      { status: "failed", error_message: PROJECT_STOP_RUN_ERRORS.project_access, session_id: session!.session_id }
    ]);
    expect(await jobRow(jobId)).toMatchObject({ enabled: false, paused_reason: "project_access", consecutive_failures: 0 });
    // The partial reply stays in the project chat, marked as interrupted.
    expect((await superuserPool().query(
      "SELECT status, content_text FROM messages WHERE tenant_id=$1 AND session_id=$2 AND role='assistant'",
      [fixture.tenantId, session!.session_id]
    )).rows).toEqual([{ status: "interrupted", content_text: "Digest ready." }]);
    expect(await worker.executions.currentOwner(fixture.tenantId, session!.session_id)).toBeNull();
  });

  test("a project editor stops the running turn; a viewer cannot; the project cannot be archived under it", async () => {
    const fixture = await projectWithEditor();
    const viewer = await seedUser();
    await seedMembership(fixture.tenantId, viewer);
    await setRole(fixture, viewer, "viewer");
    const jobId = await saveDueJob(fixture);
    const observed: Record<string, unknown> = {};
    const worker = scopedWorker(fixture.tenantId, {
      heartbeatMs: 25,
      duringTurn: async (sessionId) => {
        const stops = new SessionExecutionStore(appPool());
        // An archive waits for the turn: the project is busy.
        observed.archive = await projectStore().setArchived(fixture.tenantId, fixture.owner, fixture.projectId, true)
          .then(() => "archived", (error: unknown) => (error as ProjectAccessError).code);
        observed.viewerStop = await stops.stop({ tenantId: fixture.tenantId, sessionId, userId: viewer });
        // The project owner is not the creator of the job, and stops its turn.
        observed.ownerStop = await stops.stop({ tenantId: fixture.tenantId, sessionId, userId: fixture.owner });
      }
    });
    await worker.tick();

    expect(observed).toEqual({ archive: "project_busy", viewerStop: false, ownerStop: true });
    const [session] = await projectSessions(fixture);
    expect(worker.aborts).toContain(session!.session_id);
    expect(await runRows(jobId)).toEqual([
      { status: "failed", error_message: "Scheduled job was interrupted.", session_id: session!.session_id }
    ]);
    // A stop cancels one run, and counts as one failed run, as for a personal
    // job. The creator still has access, so the job stays on.
    expect(await jobRow(jobId)).toMatchObject({ enabled: true, paused_reason: null, consecutive_failures: 1 });
    expect(await pauseAudits(fixture.tenantId)).toEqual([]);
    // The stop is in the audit log under the member who stopped the turn.
    expect((await superuserPool().query(
      "SELECT user_id FROM audit_events WHERE tenant_id=$1 AND event_type='turn.interrupted'", [fixture.tenantId]
    )).rows).toEqual([{ user_id: fixture.owner }]);
  });

  test("two jobs of one project run at the same time, each in its own chat", async () => {
    const fixture = await projectWithEditor();
    const first = await saveDueJob(fixture);
    const second = await saveDueJob(fixture);
    await scopedWorker(fixture.tenantId).tick();

    const sessions = await projectSessions(fixture);
    expect(sessions).toHaveLength(2);
    expect(new Set([(await runRows(first))[0]!.session_id, (await runRows(second))[0]!.session_id]))
      .toEqual(new Set(sessions.map((session) => session.session_id)));
  });

  test("tenant deletion removes a project job, its runs and its project", async () => {
    const fixture = await projectWithEditor();
    const jobId = await saveDueJob(fixture);
    await scopedWorker(fixture.tenantId).tick();
    expect((await runRows(jobId)).map((run) => run.status)).toEqual(["completed"]);

    // The job row names the project (foreign key of migration 106).
    const receipt = await new TenantDeletionService({
      db: superuserPool(),
      artifactStorage: { delete: async () => undefined },
      skillBundleStorage: { deleteBundle: async () => undefined },
      purgeRuntimeThread: async () => undefined
    }).execute({
      requestId: `NONPROD-OFFBOARD-${randomUUID()}`,
      tenantId: fixture.tenantId,
      redisDisposition: "No Redis in this test.",
      thirdPartyDisposition: "None.",
      backupDisposition: "None."
    });
    expect(receipt.status).toBe("completed");
    for (const table of ["scheduled_jobs", "scheduled_job_runs", "projects", "sessions"]) {
      expect((await superuserPool().query(`SELECT 1 FROM ${table} WHERE tenant_id=$1`, [fixture.tenantId])).rowCount, table).toBe(0);
    }
  });

  test("scheduled session retention keeps the chat of a project run", async () => {
    const fixture = await projectWithEditor();
    await saveDueJob(fixture);
    await scopedWorker(fixture.tenantId).tick();
    const [session] = await projectSessions(fixture);
    // Older than any retention window.
    await superuserPool().query(
      `UPDATE sessions SET created_at = NOW() - INTERVAL '400 days', updated_at = NOW() - INTERVAL '400 days' WHERE session_id=$1`,
      [session!.session_id]
    );
    await superuserPool().query(
      `UPDATE messages SET created_at = NOW() - INTERVAL '400 days', updated_at = NOW() - INTERVAL '400 days' WHERE session_id=$1`,
      [session!.session_id]
    );
    await superuserPool().query(
      `UPDATE scheduled_job_runs SET started_at = NOW() - INTERVAL '400 days', completed_at = NOW() - INTERVAL '400 days' WHERE session_id=$1`,
      [session!.session_id]
    );
    await new SessionStore(appPool(), maintenancePool()).cleanupExpiredScheduled(
      { delete: async () => {} }, { retentionDays: 1, purgeRuntime: async () => {}, destroySandbox: async () => {} }
    );
    expect(await projectSessions(fixture)).toHaveLength(1);
  });
});
