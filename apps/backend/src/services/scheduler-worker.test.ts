import { describe, test, beforeEach, expect, vi } from "vitest";

import { EventType, type BaseEvent } from "@ag-ui/client";

import type { RuntimeSessionRef } from "../runtime-contracts.js";
import { AGUI_INTERRUPTED_RESULT } from "./pi-durable/agui-events.js";
import type { SessionRecord } from "./session-store.js";
import type { MessageRecord, ToolResultRecord } from "./message-store.js";
import type { ToolExecutionContext } from "./auth/tool-execution-context-store.js";
import type { ClaimJobResult, ClaimedScheduledJob, OrphanedJobRunRecord, ProjectJobStop } from "./user-settings-store.js";
import { ProjectAccessError } from "./project-access.js";
import type { ProjectStore } from "./project-store.js";
import type { AuditEventInput } from "./audit-event-store.js";
import type { ExecutionActor, SessionExecution } from "./session-execution-store.js";
import type { LimitExceededErrorPayload } from "./request-limits.js";
import { PiiProtectionServiceError, type PiiDecision } from "./pii/pii-protection-service.js";
import type { PiiFinding } from "./pii/pii-provider.js";
import { textEvaluation } from "../test-helpers/pii-evaluation.js";
import { GENERIC_TURN_FAILURE } from "./turn-transcript.js";
import { SessionExecutionError } from "./session-execution-store.js";
import { RequestLimitsUnavailableError } from "./redis-request-limits.js";
import {
  OWNER_SECURITY_CHANGED_RUN_ERROR,
  PROJECT_INSTRUCTIONS_BLOCKED_RUN_ERROR,
  PROJECT_SCHEDULES_UNAVAILABLE_RUN_ERROR,
  PROJECT_STOP_RUN_ERRORS,
  RUNNING_TURN_LIMIT_RUN_ERROR,
  SCHEDULER_STOPPED_RUN_ERROR,
  TURN_LIMITS_UNAVAILABLE_RUN_ERROR,
  TURN_QUOTA_RUN_ERROR,
  PII_CLAIM_INTERVAL_MS,
  SchedulerWorker,
  type SchedulerRuntimeResolution,
  type SchedulerRuntimeAdapter,
  type SchedulerWorkerDeps,
  type SchedulerWorkerOptions,
  type ScheduledTurnAdmission
} from "./scheduler-worker.js";

function makeFakeSessionRef(sessionId: string): RuntimeSessionRef {
  return {
    sessionId,
    runtimeId: `rt-${sessionId}`,
    mcpServerSources: [{ id: "docs", hash: "server-hash", credentialVersion: 1 }],
    integrationAccounts: { notion: "notion-user:workspace" },
    runtimePolicy: {
      id: "default-profile",
      label: "Default",
      description: null,
      webSearchMode: "disabled",
      approvalPolicy: "never",
      approvalReviewer: "user",
      sandboxMode: "workspace-write",
      sandboxEgressDomains: [],
      allowCommandExecution: true,
      autoApproveReadOnlyTools: false,
      policyEnforcementMode: "monitor",
      developerInstructions: null,
      enabledToolIds: [],
      enabledMcpServers: [],
      version: 1,
      hash: "abc123"
    }
  };
}

function makeFakeJob(overrides: Partial<ClaimedScheduledJob> = {}): ClaimedScheduledJob {
  return {
    tenantId: "test-tenant",
    jobId: "job-1",
    userId: "user-1",
    jobName: "Daily report",
    description: null,
    scheduleKind: "cron",
    cronExpression: "0 9 * * *",
    timeZone: "UTC",
    targetType: "prompt",
    targetRef: null,
    input: { prompt: "Generate the daily report" },
    settingsSnapshot: {},
    enabled: true,
    projectId: null,
    projectName: null,
    pausedReason: null,
    consecutiveFailures: 0,
    lastRunAt: null,
    nextRunAt: "2026-01-01T09:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ownerSecurityVersion: null,
    runId: "run-1",
    scheduledFor: "2026-01-01T09:00:00.000Z",
    revision: 0,
    ...overrides
  };
}

let messageIdCounter = 0;

function makeFakeMessageRecord(
  sessionId: string,
  userId: string,
  role: MessageRecord["role"],
  status: MessageRecord["status"],
  content: string,
  overrides?: Partial<MessageRecord>
): MessageRecord {
  messageIdCounter += 1;
  return {
    id: messageIdCounter,
    messageId: `msg-${messageIdCounter}`,
    sessionId,
    userId,
    role,
    status,
    content,
    reasoningContent: "",
    reasoningSegments: null,
    planContent: "",
    tokenUsage: null,
    modelName: null,
    costUsd: null,
    feedbackRating: null,
    detail: {},
    toolResults: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides
  };
}

function createFakeDeps(options?: {
  dueJobs?: ClaimedScheduledJob[];
  /** A job is a `claimed` result and null is `not_claimed`. */
  claimReturns?: (ClaimedScheduledJob | ClaimJobResult | null)[];
  /** The owner's current security version; called for each read. Default null (WorkOS). */
  ownerSecurityVersion?: () => number | null;
  /** What `pauseJobForSecurityChange` answers. Default false (nothing to pause). */
  pauseReturns?: boolean;
  runtimeEvents?: BaseEvent[][];
  runMessageImpl?: (
    session: RuntimeSessionRef,
    input: { prompt: string }
  ) => AsyncIterable<BaseEvent>;
  /** Token usage the runtime adapter is pretended to have persisted on the assistant row. */
  assistantTokenUsage?: { inputTokens: number; outputTokens: number };
  /** Override per-tenant runtime resolution (e.g. to fail it or to hand back
   * a different adapter per tenant). Defaults to resolving the shared fake
   * adapter with the fake default model. */
  resolveRuntimeImpl?: (tenantId: string) => Promise<SchedulerRuntimeResolution>;
  /** Orphaned pending runs the stale-run sweep is pretended to recover. */
  orphanedRuns?: Array<{
    tenantId: string;
    runId: string;
    jobId: string;
    userId: string;
    sessionId: string | null;
  }>;
  /** Make the stale-run sweep itself fail. */
  sweepStaleJobRunsError?: Error;
  /** Delay runtime resolution so a short jobTimeoutMs fires BEFORE `turn.adapter`
   *  is assigned — the watchdog then has no adapter to abort through. */
  resolveRuntimeDelayMs?: number;
  /** Make every assistant text/status write fail. */
  updateContentError?: Error;
  /** Make every assistant text/status write match no row, as the store does
   *  when the tenant, message, and user scope finds nothing. */
  updateContentReturnsNull?: boolean;
  /** Hold the usage read that runs before the final transcript write. */
  getOwnedGate?: Promise<void>;
  /** What `attachJobRunSession` answers. Default true (the run row exists). */
  attachReturns?: boolean;
  /** Make `finishJobRun` find no run row. */
  completeReturnsNull?: boolean;
  /** Make `finishJobRun` find the run finished by another writer. */
  finishAlreadyFinished?: boolean;
  /** The job is off when the run finishes, so the failure limit disables nothing. */
  jobOffAtFinish?: boolean;
  /** What `parkJob` answers. Default true (this call parked the job). */
  parkReturns?: boolean;
  /** Replace the lease admission (default: a lease for each call). */
  acquireImpl?: (actor: ExecutionActor) => Promise<SessionExecution>;
  /** What the daily turn quota answers, or throws. Default: allowed. */
  quotaImpl?: () => Promise<LimitExceededErrorPayload | null>;
  /** What a lease renewal answers. Default: the lease is still held. */
  heartbeatImpl?: () => Promise<boolean>;
  /** What `stoppedBySecurityChange` answers. Default false. */
  stoppedBySecurityChange?: boolean;
  /** The project stores of a project job. */
  project?: {
    /** Replace the project chat insert (default: a new chat id). */
    createSessionImpl?: () => Promise<string | null>;
    /** The project as the creator reads it, or null (default: an active project). */
    readable?: Partial<Awaited<ReturnType<ProjectStore["getReadable"]>>> | null;
    /** What `projectJobStop` answers. Default null (the job can run). */
    stop?: () => ProjectJobStop | null;
    /** What `pauseJobForProject` answers. Default true (this call paused the job). */
    pauseReturns?: boolean;
    /** Make the delete of an unused run chat fail. */
    discardError?: Error;
  };
  /** A worker built with no project stores. */
  withoutProjectTurns?: boolean;
}) {
  const dueJobs = options?.dueJobs ?? [];
  const claimReturns = options?.claimReturns ?? dueJobs.map((j) => j);
  const runtimeEventsPerCall = options?.runtimeEvents ?? [
    [
      { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" } as BaseEvent,
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "msg-1",
        delta: "Hello from scheduler"
      } as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "resp-1" } as BaseEvent
    ]
  ];

  let claimIndex = 0;
  let runtimeCallIndex = 0;

  const sessionsCreated: Array<{ userId: string; sessionName: string; options?: { purpose?: string } }> = [];
  const claimsCalled: Array<{ tenantId: string; jobId: string; runId: string }> = [];
  // Pending runs that successful claims wrote.
  const jobRunsCreated: Array<{ runId: string; jobId: string; userId: string; sessionId: string | null }> = [];
  const runSessionsAttached: Array<{ tenantId: string; runId: string; sessionId: string }> = [];
  const parkCalls: Array<{ tenantId: string; jobId: string }> = [];
  const jobRunsCompleted: Array<{
    runId: string;
    status: string;
    durationMs: number;
    inputTokens: number;
    outputTokens: number;
    errorMessage: string | null;
    summary: string | null;
  }> = [];
  const messagesCreated: Array<{
    sessionId: string;
    userId: string;
    role: string;
    status: string;
    content: string;
    detail?: unknown;
  }> = [];
  const messagesUpdated: Array<{
    messageId: string;
    userId: string;
    status: string;
    content: string;
    stopReason?: string;
  }> = [];
  const streamingUpdates: Array<{
    reasoningContent?: string;
    reasoningSegments?: Array<{ offset: number; text: string }>;
    planContent?: string;
  }> = [];
  const toolResultsSaved: Array<Record<string, unknown>> = [];
  const noticesSaved: unknown[][] = [];
  const toolContextsCreated: Array<{
    sessionId: string;
    userId: string;
    runtimeId: string;
    runtimePolicyId: string;
    messageId: string | null;
    metadata: Record<string, unknown>;
    ttlMs: number;
  }> = [];
  const runtimeSessionsCreated: Array<{ sessionId: string; userId: string }> = [];
  const runMessageCalls: Array<{
    sessionId: string; prompt: string; model?: string;
    turnContext?: string; projectApprovalMode?: string; projectInstructions?: unknown;
  }> = [];
  const projectSessionsCreated: Array<{ userId: string; projectId: string; sessionName: string; purpose?: string }> = [];
  const projectSnapshotCalls: Array<{ actor: unknown; selected: string[] | undefined }> = [];
  const projectStopReads: Array<{ tenantId: string; userId: string; projectId: string }> = [];
  const projectPauseCalls: Array<{ tenantId: string; jobId: string; revision: number; reason: ProjectJobStop }> = [];
  const projectChatDiscards: Array<{ sessionId: string; userId: string; deleted: boolean }> = [];
  const abortSessionCalls: Array<{ tenantId: string; sessionId: string; userId: string; executionId?: string }> = [];
  const purgeSessionDataCalls: Array<{ tenantId: string; sessionId: string; userId: string }> = [];
  const resolveRuntimeCalls: string[] = [];
  const auditEvents: Array<{
    sessionId: string | null;
    userId: string;
    type: string;
    payload: Record<string, unknown>;
  }> = [];
  const recordOutcomeCalls: Array<{ tenantId: string; jobId: string; succeeded: boolean }> = [];
  const finishCalls: Array<{ jobId: string; runId: string; revision: number; counts: boolean; disableAtFailures: number }> = [];
  const failureCounts = new Map<string, number>();
  const sweepStaleJobRunsCalls: Array<{ olderThanMs: number; limit: number }> = [];
  const pauseCalls: Array<{ tenantId: string; jobId: string }> = [];
  const ownerVersionReads: Array<{ tenantId: string; userId: string }> = [];
  // Admission of the turn: lease, caps and quota.
  const acquireCalls: Array<{ actor: ExecutionActor; leaseMs: number; caps: unknown; turnContext: unknown }> = [];
  const executionsAcquired: SessionExecution[] = [];
  const quotaCalls: Array<{ tenantId: string; userId: string }> = [];
  const heartbeatCalls: string[] = [];
  const releaseCalls: string[] = [];
  // The order of the admission, runtime and ledger steps, for ordering assertions.
  const order: string[] = [];

  // The adapter `resolveRuntime` hands back by default — what the worker
  // dispatches createSession/runMessageAGUI/abortSession to after resolution.
  const runtimeAdapter: Extract<SchedulerRuntimeResolution, { kind: "ok" }>["adapter"] = {
    id: "deep-agents",
    createSession: async (input) => {
      order.push("createSession");
      runtimeSessionsCreated.push(input);
      return makeFakeSessionRef(input.sessionId);
    },
    runMessageAGUI: function (_session, input) {
      order.push("run");
      runMessageCalls.push({
        sessionId: _session.sessionId, prompt: input.prompt, model: input.model, turnContext: input.turnContext,
        projectApprovalMode: input.projectApprovalMode, projectInstructions: input.projectInstructions
      });
      if (options?.runMessageImpl) {
        return options.runMessageImpl(_session, { prompt: input.prompt });
      }
      const events = runtimeEventsPerCall[runtimeCallIndex] ?? [];
      runtimeCallIndex += 1;
      return (async function* () {
        for (const event of events) {
          yield event;
        }
      })();
    },
    abortSession: async (input) => {
      order.push("abort");
      abortSessionCalls.push(input);
    },
    purgeSessionData: async (input) => {
      order.push("purge");
      purgeSessionDataCalls.push(input);
    },
    destroySandbox: async () => "killed"
  };

  const turnAdmission: ScheduledTurnAdmission = {
    executions: {
      acquire: async (actor, leaseMs, caps, turnContext) => {
        order.push("acquire");
        acquireCalls.push({ actor, leaseMs, caps, turnContext });
        const execution = options?.acquireImpl ? await options.acquireImpl(actor) : {
          ...actor,
          executionId: `execution-${acquireCalls.length}`,
          projectId: null,
          ownerId: "scheduler-replica",
          expiresAt: new Date(Date.now() + leaseMs).toISOString(),
          turnContext: turnContext ?? "interactive"
        };
        executionsAcquired.push(execution);
        return execution;
      },
      heartbeat: async (execution) => {
        heartbeatCalls.push(execution.executionId);
        return options?.heartbeatImpl ? options.heartbeatImpl() : true;
      },
      release: async (execution) => {
        order.push("release");
        releaseCalls.push(execution.executionId);
      },
      stoppedBySecurityChange: async () => options?.stoppedBySecurityChange ?? false
    },
    limits: {
      consumeTurnQuota: async (input) => {
        order.push("quota");
        quotaCalls.push(input);
        return options?.quotaImpl ? options.quotaImpl() : null;
      }
    },
    leaseMs: 30_000,
    heartbeatMs: 5_000,
    caps: { perUser: 5, perTenant: 50 }
  };

  const deps: SchedulerWorkerDeps = {
    runtimeAdapter,
    turnAdmission,
    settings: {
      listDueJobs: async (limit: number) => dueJobs.slice(0, limit),
      claimJob: async (tenantId, jobId, runId): Promise<ClaimJobResult> => {
        claimsCalled.push({ tenantId, jobId, runId });
        const result = claimReturns[claimIndex] ?? null;
        claimIndex += 1;
        if (!result) return { status: "not_claimed" };
        if ("status" in result) return result;
        jobRunsCreated.push({ runId, jobId: result.jobId, userId: result.userId, sessionId: null });
        return { status: "claimed", job: { ...result, runId } };
      },
      // Like the store, the audit event commits with a change that matched the job.
      parkJob: async (tenantId, jobId, _revision, audit) => {
        parkCalls.push({ tenantId, jobId });
        const parked = options?.parkReturns ?? true;
        if (parked && audit) auditEvents.push(audit);
        return parked;
      },
      attachJobRunSession: async (input) => {
        runSessionsAttached.push(input);
        return options?.attachReturns ?? true;
      },
      finishJobRun: async ({ counts, revision, disableAtFailures, jobId, ...input }, audit) => {
        order.push("complete");
        jobRunsCompleted.push(input);
        finishCalls.push({ jobId, runId: input.runId, revision, counts, disableAtFailures });
        if (options?.completeReturnsNull) return { status: "missing" };
        if (options?.finishAlreadyFinished) return { status: "already_finished" };
        let consecutiveFailures: number | null = null;
        let disabled = false;
        if (counts) {
          const succeeded = input.status === "completed";
          recordOutcomeCalls.push({ tenantId: input.tenantId, jobId, succeeded });
          consecutiveFailures = succeeded ? 0 : (failureCounts.get(jobId) ?? 0) + 1;
          failureCounts.set(jobId, consecutiveFailures);
          disabled = !succeeded && !options?.jobOffAtFinish && disableAtFailures > 0
            && consecutiveFailures >= disableAtFailures;
        }
        const finished = {
          status: "finished" as const,
          consecutiveFailures,
          disabled,
          run: {
            runId: input.runId,
            jobId,
            userId: "user-1",
            sessionId: null,
            status: input.status,
            scheduledFor: null,
            startedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
            durationMs: input.durationMs,
            inputTokens: input.inputTokens,
            outputTokens: input.outputTokens,
            errorMessage: input.errorMessage,
            summary: input.summary,
            createdAt: new Date().toISOString()
          }
        };
        // The run's events commit with the finish, in the store's transaction.
        if (audit) auditEvents.push(...audit(finished));
        return finished;
      },
      sweepStaleJobRuns: async (olderThanMs: number, limit: number, audit?: (run: OrphanedJobRunRecord) => AuditEventInput) => {
        sweepStaleJobRunsCalls.push({ olderThanMs, limit });
        if (options?.sweepStaleJobRunsError) {
          throw options.sweepStaleJobRunsError;
        }
        const runs = options?.orphanedRuns ?? [];
        if (audit) auditEvents.push(...runs.map(audit));
        return runs;
      },
      pauseJobForSecurityChange: async (tenantId: string, jobId: string, audit?: AuditEventInput) => {
        pauseCalls.push({ tenantId, jobId });
        const paused = options?.pauseReturns ?? false;
        if (paused && audit) auditEvents.push(audit);
        return paused;
      },
      getOwnerSecurityVersion: async (tenantId: string, userId: string) => {
        ownerVersionReads.push({ tenantId, userId });
        return options?.ownerSecurityVersion?.() ?? null;
      },
      projectJobStop: async (tenantId: string, userId: string, projectId: string) => {
        order.push("projectStop");
        projectStopReads.push({ tenantId, userId, projectId });
        return options?.project?.stop?.() ?? null;
      },
      // Like the store, the audit event commits with a pause that matched the job.
      pauseJobForProject: async (tenantId, jobId, revision, reason, audit) => {
        projectPauseCalls.push({ tenantId, jobId, revision, reason });
        const paused = options?.project?.pauseReturns ?? true;
        if (paused && audit) auditEvents.push(audit);
        return paused;
      }
    },
    ...(options?.withoutProjectTurns ? {} : {
      projectTurns: {
        projects: {
          createSession: async (_tenantId, userId, projectId, sessionName, sessionOptions) => {
            order.push("projectSession");
            projectSessionsCreated.push({ userId, projectId, sessionName, purpose: sessionOptions?.purpose });
            if (options?.project?.createSessionImpl) return options.project.createSessionImpl();
            return `project-session-${projectSessionsCreated.length}`;
          },
          getReadable: async (_tenantId, _userId, projectId) => options?.project?.readable === null ? null : {
            projectId,
            name: "Research",
            instructions: "",
            instructionsRevision: 3,
            referenceSessionId: "reference-session",
            approvalMode: "organization_default" as const,
            agentFileMode: "create-only" as const,
            archivedAt: null,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            canManage: false,
            canEdit: true,
            ...options?.project?.readable
          }
        },
        files: {
          captureRuntimeSnapshot: async (actor, selected) => {
            projectSnapshotCalls.push({ actor, selected });
            return { projectId: actor.projectId, capturedAt: "2026-01-01T09:00:00.000Z", files: [], truncated: false };
          }
        },
        sessions: {
          // Like the store: only a chat with no message is deleted.
          discardUnusedProjectRunChat: async (_tenantId, sessionId, userId) => {
            order.push("discardChat");
            if (options?.project?.discardError) throw options.project.discardError;
            const deleted = !messagesCreated.some((message) => message.sessionId === sessionId);
            projectChatDiscards.push({ sessionId, userId, deleted });
            return deleted;
          }
        }
      }
    }),
    sessions: {
      create: async (
        _tenantId: string,
        userId: string,
        sessionName: string,
        options?: { purpose?: string }
      ): Promise<SessionRecord> => {
        sessionsCreated.push({ userId, sessionName, options });
        const sessionId = `session-${sessionsCreated.length}`;
        return {
          sessionId,
          projectId: null,
          userId,
          sessionName,
          status: "active",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          transcriptFormat: "current"
        };
      }
    },
    messages: {
      create: async (input) => {
        messagesCreated.push(input);
        return makeFakeMessageRecord(
          input.sessionId,
          input.userId,
          input.role,
          input.status,
          input.content
        );
      },
      updateContent: async (_tenantId, messageId, userId, status, content, _durationMs, stopReason) => {
        messagesUpdated.push({ messageId, userId, status, content, ...(stopReason ? { stopReason } : {}) });
        if (options?.updateContentError) throw options.updateContentError;
        if (options?.updateContentReturnsNull) return null;
        return makeFakeMessageRecord("session-1", userId, "assistant", status, content, { messageId });
      },
      updateStreamingContent: async (_tenantId, _messageId, _userId, content) => {
        streamingUpdates.push(content);
      },
      upsertToolResult: async (input) => {
        toolResultsSaved.push(input);
        return input as unknown as ToolResultRecord;
      },
      setRuntimeNotices: async (_tenantId, _messageId, _userId, notices) => {
        noticesSaved.push([...notices]);
      },
      getOwned: async (_tenantId: string, messageId: string, userId: string) => {
        await options?.getOwnedGate;
        const usage = options?.assistantTokenUsage;
        return makeFakeMessageRecord("session-1", userId, "assistant", "completed", "", {
          messageId,
          tokenUsage: usage
            ? {
                inputTokens: usage.inputTokens,
                cachedInputTokens: 0,
                outputTokens: usage.outputTokens,
                reasoningOutputTokens: 0,
                totalTokens: usage.inputTokens + usage.outputTokens
              }
            : null
        });
      }
    },
    toolContexts: {
      create: async (input) => {
        toolContextsCreated.push({
          sessionId: input.sessionId,
          userId: input.userId,
          runtimeId: input.runtimeId,
          runtimePolicyId: input.runtimePolicyId,
          messageId: input.messageId,
          metadata: input.metadata ?? {},
          ttlMs: input.ttlMs
        });
        return {
          toolContextId: `ctx-${toolContextsCreated.length}`,
          tenantId: input.tenantId,
          sessionId: input.sessionId,
          userId: input.userId,
          runtimeId: input.runtimeId,
          runtimePolicyId: input.runtimePolicyId,
          messageId: input.messageId,
          credentialEnvelope: {},
          metadata: input.metadata ?? {},
          expiresAt: new Date(Date.now() + input.ttlMs).toISOString(),
          createdAt: new Date().toISOString()
        } satisfies ToolExecutionContext;
      }
    },
    resolveRuntime: async (tenantId: string) => {
      resolveRuntimeCalls.push(tenantId);
      if (options?.resolveRuntimeDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.resolveRuntimeDelayMs));
      }
      if (options?.resolveRuntimeImpl) {
        return options.resolveRuntimeImpl(tenantId);
      }
      return {
        kind: "ok",
        adapter: runtimeAdapter,
        modelId: "default-model"
      };
    },
    auditEvents: {
      create: async (input) => {
        auditEvents.push(input);
      }
    },
    logger: {
      warn: () => {},
      error: () => {},
      info: () => {}
    }
  };

  return {
    deps,
    runtimeAdapter,
    sessionsCreated,
    claimsCalled,
    jobRunsCreated,
    runSessionsAttached,
    parkCalls,
    jobRunsCompleted,
    messagesCreated,
    messagesUpdated,
    streamingUpdates,
    toolResultsSaved,
    noticesSaved,
    toolContextsCreated,
    runtimeSessionsCreated,
    runMessageCalls,
    projectSessionsCreated,
    projectSnapshotCalls,
    projectStopReads,
    projectPauseCalls,
    projectChatDiscards,
    abortSessionCalls,
    purgeSessionDataCalls,
    resolveRuntimeCalls,
    sweepStaleJobRunsCalls,
    auditEvents,
    recordOutcomeCalls,
    finishCalls,
    failureCounts,
    pauseCalls,
    ownerVersionReads,
    turnAdmission,
    acquireCalls,
    executionsAcquired,
    quotaCalls,
    heartbeatCalls,
    releaseCalls,
    order
  };
}

describe("SchedulerWorker", () => {
  beforeEach(() => {
    messageIdCounter = 0;
  });

  test("tick does nothing when no jobs are due", async () => {
    const { deps, sessionsCreated, jobRunsCreated } = createFakeDeps({ dueJobs: [] });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 5, jobTimeoutMs: 60_000 });
    await worker.tick();

    expect(sessionsCreated.length).toBe(0);
    expect(jobRunsCreated.length).toBe(0);
  });

  test("a stopped worker claims no new job", async () => {
    const job = makeFakeJob();
    const { deps, jobRunsCreated } = createFakeDeps({ dueJobs: [job] });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 5, jobTimeoutMs: 60_000 });
    worker.stop();
    await worker.tick();
    expect(jobRunsCreated).toHaveLength(0);
  });

  test("drain waits for a running job and its outcome write", async () => {
    const job = makeFakeJob();
    let finishTurn = () => {};
    let turnStarted = false;
    const turnGate = new Promise<void>((resolve) => { finishTurn = resolve; });
    const { deps, jobRunsCompleted } = createFakeDeps({
      dueJobs: [job],
      async *runMessageImpl() {
        turnStarted = true;
        await turnGate;
        yield* [];
      }
    });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 5, jobTimeoutMs: 60_000 });
    void worker.tick();
    await vi.waitFor(() => expect(turnStarted).toBe(true));
    worker.stop();

    // The job is still running: a short budget is not enough.
    await expect(worker.drain(20)).resolves.toBe(false);
    const drained = worker.drain(5_000);
    finishTurn();
    await expect(drained).resolves.toBe(true);
    expect(jobRunsCompleted).toHaveLength(1);
  });

  test("drain waits for a job that outlives its timeout wrapper", async () => {
    const job = makeFakeJob();
    let finishTurn = () => {};
    const turnGate = new Promise<void>((resolve) => { finishTurn = resolve; });
    const { deps, jobRunsCompleted } = createFakeDeps({
      dueJobs: [job],
      // The turn ignores the abort and ends only when the gate opens.
      async *runMessageImpl() {
        await turnGate;
        yield* [];
      }
    });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 5, jobTimeoutMs: 10, abortSettleGraceMs: 10 });

    // The tick settles once the abort grace frees the slot; the job does not.
    await worker.tick();
    worker.stop();
    await expect(worker.drain(30)).resolves.toBe(false);
    const drained = worker.drain(5_000);
    finishTurn();
    await expect(drained).resolves.toBe(true);
    expect(jobRunsCompleted).toHaveLength(1);
  });

  test("drain waits for a started job when a later claim fails", async () => {
    const first = makeFakeJob();
    const second = { ...makeFakeJob(), jobId: "job-2" };
    let finishTurn = () => {};
    const turnGate = new Promise<void>((resolve) => { finishTurn = resolve; });
    const { deps, jobRunsCompleted } = createFakeDeps({
      dueJobs: [first, second],
      async *runMessageImpl() {
        await turnGate;
        yield* [];
      }
    });
    const claim = deps.settings.claimJob.bind(deps.settings);
    deps.settings.claimJob = async (tenantId, jobId, runId) => {
      if (jobId === "job-2") throw new Error("claim failed");
      return claim(tenantId, jobId, runId);
    };
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 5, jobTimeoutMs: 60_000 });

    await expect(worker.tick()).rejects.toThrow("claim failed");
    worker.stop();
    await expect(worker.drain(30)).resolves.toBe(false);
    const drained = worker.drain(5_000);
    finishTurn();
    await expect(drained).resolves.toBe(true);
    expect(jobRunsCompleted).toHaveLength(1);
  });

  test("a job still preparing when the runtimes close fails instead of starting a turn", async () => {
    const job = makeFakeJob();
    let turns = 0;
    const { deps, jobRunsCompleted, jobRunsCreated } = createFakeDeps({
      dueJobs: [job],
      resolveRuntimeDelayMs: 50,
      async *runMessageImpl() {
        turns += 1;
        yield* [];
      }
    });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 5, jobTimeoutMs: 60_000 });
    const tick = worker.tick();
    // Shutdown refuses new turns while the claimed job still resolves its runtime.
    await vi.waitFor(() => expect(jobRunsCreated).toHaveLength(1));
    worker.refuseNewTurns();
    await tick;
    await expect(worker.drain(5_000)).resolves.toBe(true);
    expect(turns).toBe(0);
    expect(jobRunsCompleted).toEqual([
      expect.objectContaining({ status: "failed", errorMessage: SCHEDULER_STOPPED_RUN_ERROR })
    ]);
  });

  test("a worker stopped while it lists due jobs claims none of them", async () => {
    const job = makeFakeJob();
    const { deps, claimsCalled } = createFakeDeps({ dueJobs: [job] });
    const list = deps.settings.listDueJobs.bind(deps.settings);
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 5, jobTimeoutMs: 60_000 });
    deps.settings.listDueJobs = async (limit) => {
      worker.stop();
      return list(limit);
    };

    await worker.tick();

    expect(claimsCalled).toHaveLength(0);
  });

  test("tick claims and executes a due job", async () => {
    const job = makeFakeJob();
    const {
      deps, sessionsCreated, claimsCalled, jobRunsCreated, runSessionsAttached, jobRunsCompleted,
      messagesCreated, toolContextsCreated, auditEvents
    } = createFakeDeps({ dueJobs: [job] });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 5, jobTimeoutMs: 60_000 });
    await worker.tick();

    expect(sessionsCreated.length).toBe(1);
    expect(sessionsCreated[0].sessionName).toBe("[Scheduled] Daily report");
    expect(sessionsCreated[0].userId).toBe("user-1");
    // The session is stamped purpose:'scheduled' (drives chat-sidebar filtering +
    // corpus exclusion) — a dropped 4th arg would silently create a normal session.
    expect(sessionsCreated[0].options?.purpose).toBe("scheduled");

    expect(jobRunsCreated.length).toBe(1);
    expect(jobRunsCreated[0].jobId).toBe("job-1");
    expect(jobRunsCreated[0].userId).toBe("user-1");
    // One run id from the claim to the session link and the outcome.
    const runId = claimsCalled[0].runId;
    expect(runId).toEqual(expect.any(String));
    expect(jobRunsCreated[0].runId).toBe(runId);
    expect(runSessionsAttached).toEqual([{ tenantId: "test-tenant", runId, sessionId: "session-1" }]);

    expect(jobRunsCompleted.length).toBe(1);
    expect(jobRunsCompleted[0].runId).toBe(runId);
    expect(jobRunsCompleted[0].status).toBe("completed");
    expect(jobRunsCompleted[0].summary?.includes("Hello from scheduler")).toBeTruthy();

    // Two messages: user prompt + assistant placeholder
    expect(messagesCreated.length).toBe(2);
    expect(messagesCreated[0].role).toBe("user");
    expect(messagesCreated[1].role).toBe("assistant");
    expect(toolContextsCreated[0].metadata.turnContext).toBe("scheduled");
    expect(toolContextsCreated[0].metadata.runtimePolicy).toMatchObject({
      id: "default-profile",
      enabledToolIds: [],
      enabledMcpServers: []
    });
    expect(toolContextsCreated[0].metadata.mcpServerSources).toEqual([
      { id: "docs", hash: "server-hash", credentialVersion: 1 }
    ]);
    expect(toolContextsCreated[0].metadata.integrationAccounts).toEqual({ notion: "notion-user:workspace" });

    const completedAudit = auditEvents.find((e) => e.type === "scheduler.job.run.completed");
    if (!completedAudit) throw new Error("Expected scheduler completion audit event.");
    expect(completedAudit.userId).toBe("user-1");
  });

  test("an interrupted scheduled turn records a terminal failed run", async () => {
    const job = makeFakeJob();
    const { deps, jobRunsCompleted, auditEvents, messagesUpdated } = createFakeDeps({
      dueJobs: [job],
      runMessageImpl: async function* () {
        yield { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" } as BaseEvent;
        yield { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "partial" } as BaseEvent;
        yield {
          type: EventType.RUN_FINISHED,
          threadId: "session-1",
          runId: "resp-1",
          result: AGUI_INTERRUPTED_RESULT
        } as BaseEvent;
      }
    });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });

    await worker.tick();

    expect(jobRunsCompleted).toHaveLength(1);
    expect(jobRunsCompleted[0]).toMatchObject({
      status: "failed",
      errorMessage: "Scheduled job was interrupted."
    });
    expect(auditEvents.some((event) => event.type === "scheduler.job.run.failed")).toBe(true);
    // Same row outcome as a stopped interactive turn: partial text is kept.
    expect(messagesUpdated).toEqual([
      expect.objectContaining({ status: "interrupted", content: "partial" })
    ]);
  });

  test.each([
    ["security_change", "Scheduled job stopped because your account's security settings changed.", false],
    ["tool_context_ended", "Scheduled job stopped because its tool access ended.", true]
  ] as const)("a scheduled turn that the backend stopped (%s) records why", async (reason, errorMessage, counts) => {
    const job = makeFakeJob();
    const { deps, jobRunsCompleted, messagesUpdated, finishCalls } = createFakeDeps({
      dueJobs: [job],
      runMessageImpl: async function* () {
        yield { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" } as BaseEvent;
        yield { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "resp-1", result: { interrupted: true, reason } } as BaseEvent;
      }
    });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });

    await worker.tick();

    expect(jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage });
    // The assistant row keeps the reason, so the chat shows the same notice.
    expect(messagesUpdated).toEqual([expect.objectContaining({ status: "interrupted", stopReason: reason })]);
    // A security change pauses the job at its next claim; it is not the job's failure.
    expect(finishCalls).toEqual([expect.objectContaining({ counts })]);
  });

  test("tick resolves the runtime per job tenant and dispatches to the resolved adapter", async () => {
    // The worker must not depend on one runtime. Each job runs on the adapter
    // that `resolveRuntime` picks for its tenant, as the interactive /messages
    // path does.
    const jobs = [
      makeFakeJob({ jobId: "job-a", tenantId: "tenant-a" }),
      makeFakeJob({ jobId: "job-b", tenantId: "tenant-b" })
    ];

    const completedEvents: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" } as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "resp-1" } as BaseEvent
    ];
    const makeAdapter = (id: string, calls: string[]): SchedulerRuntimeAdapter =>
      ({
        id,
        createSession: async (input: { sessionId: string }) => makeFakeSessionRef(input.sessionId),
        runMessageAGUI: function (_session: RuntimeSessionRef) {
          calls.push(_session.sessionId);
          return (async function* () {
            for (const event of completedEvents) {
              yield event;
            }
          })();
        },
        abortSession: async () => {},
        purgeSessionData: async () => {},
        destroySandbox: async () => "killed"
      });

    const callsA: string[] = [];
    const callsB: string[] = [];
    const adapterA = makeAdapter("deep-agents", callsA);
    const adapterB = makeAdapter("deep-agents", callsB);

    const { deps, resolveRuntimeCalls, jobRunsCompleted } = createFakeDeps({
      dueJobs: jobs,
      resolveRuntimeImpl: async (tenantId) =>
        tenantId === "tenant-b"
          ? { kind: "ok", adapter: adapterB, modelId: "model-b" }
          : { kind: "ok", adapter: adapterA, modelId: "model-a" }
    });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 5, jobTimeoutMs: 60_000 });
    await worker.tick();

    expect(resolveRuntimeCalls.sort()).toEqual(["tenant-a", "tenant-b"]);
    expect(callsA.length).toBe(1);
    expect(callsB.length).toBe(1);
    expect(jobRunsCompleted.length).toBe(2);
    expect(jobRunsCompleted.every((run) => run.status === "completed")).toBe(true);
  });

  test("tick threads the resolved default model into runMessage", async () => {
    const job = makeFakeJob();
    const { deps, runMessageCalls } = createFakeDeps({ dueJobs: [job] });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });
    await worker.tick();

    expect(runMessageCalls.length).toBe(1);
    expect(runMessageCalls[0].model).toBe("default-model");
  });

  test("an internal exception never reaches the job owner's run row or audit event", async () => {
    // The error message goes to scheduled_job_runs, to the scheduler.job.run.failed
    // audit payload, and to the job owner (GET /me/scheduled-jobs/:jobId/runs). A
    // raw pg or E2B error would expose connection strings and sandbox ids. The
    // interactive path classifies errors first, and this path must too.
    const job = makeFakeJob();
    const { deps, jobRunsCompleted, auditEvents, messagesUpdated } = createFakeDeps({
      dueJobs: [job],
      runMessageImpl: () => {
        throw Object.assign(
          new Error(
            "connect ECONNREFUSED postgres://app_user:s3cr3t@10.0.4.17:5432/cogniplane, sandbox i7x9k2mq0zt4vabc"
          ),
          { statusCode: 500 }
        );
      }
    });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });
    await worker.tick();

    expect(jobRunsCompleted.length).toBe(1);
    expect(jobRunsCompleted[0].status).toBe("failed");
    expect(jobRunsCompleted[0].errorMessage).toBe("The assistant run failed.");

    // The assistant row is closed out instead of staying pending.
    expect(messagesUpdated).toEqual([
      expect.objectContaining({ status: "error", content: "The assistant run failed." })
    ]);

    // Nothing internal in the run row, the transcript, or the audit trail.
    const serialized = JSON.stringify({ runs: jobRunsCompleted, audit: auditEvents, rows: messagesUpdated });
    expect(serialized).not.toContain("10.0.4.17");
    expect(serialized).not.toContain("s3cr3t");
    expect(serialized).not.toContain("i7x9k2mq0zt4vabc");
  });

  test("tick records a failed run when runtime resolution fails, without touching any runtime", async () => {
    const job = makeFakeJob();
    const { deps, jobRunsCreated, jobRunsCompleted, runtimeSessionsCreated, messagesCreated, auditEvents, recordOutcomeCalls } =
      createFakeDeps({
        dueJobs: [job],
        resolveRuntimeImpl: async () => ({
          kind: "error",
          message: "The runtime adapter is not available on this server."
        })
      });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });
    await worker.tick();

    // The run row exists and is completed as failed with the resolver's reason.
    expect(jobRunsCreated.length).toBe(1);
    expect(jobRunsCompleted.length).toBe(1);
    expect(jobRunsCompleted[0].status).toBe("failed");
    expect(jobRunsCompleted[0].errorMessage).toMatch(/runtime adapter is not available/);

    // No runtime session, no message rows (resolution happens before them),
    // and the poison counter sees a failure.
    expect(runtimeSessionsCreated.length).toBe(0);
    expect(messagesCreated.length).toBe(0);
    expect(recordOutcomeCalls).toEqual([{ tenantId: job.tenantId, jobId: job.jobId, succeeded: false }]);
    expect(auditEvents.find((e) => e.type === "scheduler.job.run.failed")).toBeTruthy();
  });

  test("tick records failure when runtime yields RUN_ERROR", async () => {
    const job = makeFakeJob();
    const failedEvents: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" },
      { type: EventType.RUN_ERROR, message: "Something went wrong" }
    ];
    const { deps, jobRunsCompleted, auditEvents, messagesUpdated } = createFakeDeps({
      dueJobs: [job],
      runtimeEvents: [failedEvents]
    });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 5, jobTimeoutMs: 60_000 });
    await worker.tick();

    expect(jobRunsCompleted.length).toBe(1);
    expect(jobRunsCompleted[0].status).toBe("failed");
    expect(jobRunsCompleted[0].errorMessage).toBe("Something went wrong");
    expect(messagesUpdated).toEqual([
      expect.objectContaining({ status: "error", content: "Something went wrong" })
    ]);

    const failedAudit = auditEvents.find((e) => e.type === "scheduler.job.run.failed");
    expect(failedAudit).toBeTruthy();
  });

  test("a scheduled turn saves reasoning, plan, notices, and tools like an interactive turn", async () => {
    const job = makeFakeJob();
    // The narration quotes a 40-character token. The store saves the redacted
    // text, so the tool offset must point into "token is [REDACTED] ".
    const narration = "token is ghp_" + "A".repeat(36) + " ";
    const notice = { noticeId: "n-1", level: "warning", title: "Skipped", message: "Tool gated", createdAt: "2026-11-14T00:00:00.000Z" };
    const { deps, jobRunsCompleted, messagesUpdated, streamingUpdates, toolResultsSaved, noticesSaved } =
      createFakeDeps({
        dueJobs: [job],
        runtimeEvents: [[
          { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" },
          { type: EventType.REASONING_MESSAGE_START, messageId: "r", role: "reasoning" },
          { type: EventType.REASONING_MESSAGE_CONTENT, messageId: "r", delta: "check the files" },
          { type: EventType.REASONING_MESSAGE_END, messageId: "r" },
          { type: EventType.STATE_DELTA, delta: [{ op: "add", path: "/plan", value: "1. list files" }] },
          { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: narration },
          { type: EventType.TOOL_CALL_START, toolCallId: "kept", toolCallName: "execute" },
          { type: EventType.TOOL_CALL_RESULT, toolCallId: "kept", messageId: "t", content: "file.txt" },
          { type: EventType.CUSTOM, name: "runtime_notice", value: notice },
          { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "resp-1" }
        ] as BaseEvent[]]
      });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });

    await worker.tick();

    expect(messagesUpdated).toEqual([expect.objectContaining({ status: "completed", content: narration })]);
    expect(streamingUpdates).toEqual([{
      reasoningContent: "check the files",
      reasoningSegments: [{ offset: 0, text: "check the files" }],
      planContent: "1. list files"
    }]);
    expect(noticesSaved).toEqual([[notice]]);
    expect(toolResultsSaved).toHaveLength(1);
    expect(toolResultsSaved[0]).toMatchObject({
      toolResultId: "kept",
      status: "completed",
      output: "file.txt",
      textOffset: "token is [REDACTED] ".length
    });
    // The row keeps the raw text for the store to redact; the summary is redacted here.
    expect(jobRunsCompleted[0]).toMatchObject({ status: "completed", summary: "token is [REDACTED] " });
  });

  test.each([
    ["ordinary text", "a".repeat(600), "a".repeat(500)],
    ["a recognizable secret", "key ghp_" + "A".repeat(36) + " end", "key [REDACTED] end"],
    // Cut first, the summary would keep "sk-BBBBBBB": too short to match the key pattern.
    ["a secret across the 500-character limit", "x".repeat(489) + " sk-" + "B".repeat(40) + " done",
      "x".repeat(489) + " [REDACTED]"]
  ])("the run summary for %s is redacted before the cut", async (_name, text, summary) => {
    const { deps, jobRunsCompleted, messagesUpdated } = createFakeDeps({
      dueJobs: [makeFakeJob()],
      runtimeEvents: [[
        { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" },
        { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: text },
        { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "resp-1" }
      ] as BaseEvent[]]
    });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });

    await worker.tick();

    expect(jobRunsCompleted[0]).toMatchObject({ status: "completed", summary });
    expect(messagesUpdated).toEqual([expect.objectContaining({ status: "completed", content: text })]);
  });

  test("a scheduled turn that throws mid-stream keeps its partial transcript", async () => {
    const job = makeFakeJob();
    const { deps, jobRunsCompleted, messagesUpdated, toolResultsSaved, purgeSessionDataCalls, order } = createFakeDeps({
      dueJobs: [job],
      runMessageImpl: async function* () {
        yield { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" } as BaseEvent;
        yield { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "partial" } as BaseEvent;
        yield { type: EventType.TOOL_CALL_START, toolCallId: "call-1", toolCallName: "execute" } as BaseEvent;
        throw new Error("socket closed by 10.0.4.17");
      }
    });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });

    await worker.tick();

    expect(messagesUpdated).toEqual([expect.objectContaining({ status: "error", content: "partial" })]);
    // The unfinished call keeps in_progress: no tool reported a failure, and history shows it as interrupted.
    expect(toolResultsSaved).toEqual([expect.objectContaining({ toolResultId: "call-1", status: "in_progress" })]);
    expect(jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: "The assistant run failed." });
    expect(JSON.stringify(jobRunsCompleted)).not.toContain("10.0.4.17");
    // Cleanup stops the runtime, then frees the lease. Retention deletes the thread.
    expect(order.slice(-3)).toEqual(["abort", "release", "complete"]);
    expect(purgeSessionDataCalls).toEqual([]);
  });

  test("a failed transcript write records a failed run and still cleans up", async () => {
    const job = makeFakeJob();
    const { deps, jobRunsCompleted, messagesUpdated, toolResultsSaved, abortSessionCalls, purgeSessionDataCalls, auditEvents, recordOutcomeCalls,
      releaseCalls } =
      createFakeDeps({
        dueJobs: [job],
        updateContentError: new Error("pool timeout"),
        runtimeEvents: [[
          { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "done" },
          { type: EventType.TOOL_CALL_START, toolCallId: "call-1", toolCallName: "execute" },
          { type: EventType.TOOL_CALL_RESULT, toolCallId: "call-1", messageId: "t", content: "ok" },
          { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "resp-1" }
        ] as BaseEvent[]]
      });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });

    await worker.tick();

    // One attempt with the runtime outcome, one that marks the row failed.
    expect(messagesUpdated.map((update) => update.status)).toEqual(["completed", "error"]);
    // Rich parts are skipped when the required write failed.
    expect(toolResultsSaved).toEqual([]);
    expect(jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: "The assistant run failed." });
    expect(auditEvents.some((event) => event.type === "scheduler.job.run.completed")).toBe(false);
    expect(recordOutcomeCalls).toEqual([{ tenantId: job.tenantId, jobId: job.jobId, succeeded: false }]);
    expect(abortSessionCalls).toEqual([expect.objectContaining({ sessionId: "session-1", executionId: "execution-1" })]);
    expect(releaseCalls).toEqual(["execution-1"]);
    expect(purgeSessionDataCalls).toEqual([]);
  });

  test("a text/status write that updates no row records a failed run and still cleans up", async () => {
    const job = makeFakeJob();
    const { deps, jobRunsCompleted, messagesUpdated, toolResultsSaved, purgeSessionDataCalls, auditEvents, recordOutcomeCalls,
      order } =
      createFakeDeps({
        dueJobs: [job],
        updateContentReturnsNull: true,
        runtimeEvents: [[
          { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "done" },
          { type: EventType.TOOL_CALL_START, toolCallId: "call-1", toolCallName: "execute" },
          { type: EventType.TOOL_CALL_RESULT, toolCallId: "call-1", messageId: "t", content: "ok" },
          { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "resp-1" }
        ] as BaseEvent[]]
      });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });

    await worker.tick();

    expect(messagesUpdated.map((update) => update.status)).toEqual(["completed", "error"]);
    expect(toolResultsSaved).toEqual([]);
    expect(jobRunsCompleted).toHaveLength(1);
    expect(jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: "The assistant run failed." });
    expect(auditEvents.some((event) => event.type === "scheduler.job.run.completed")).toBe(false);
    expect(recordOutcomeCalls).toEqual([{ tenantId: job.tenantId, jobId: job.jobId, succeeded: false }]);
    expect(order.slice(-3)).toEqual(["abort", "release", "complete"]);
    expect(purgeSessionDataCalls).toEqual([]);
  });

  test("tick records the real token usage persisted on the assistant message, not 0", async () => {
    const job = makeFakeJob();
    const { deps, jobRunsCompleted } = createFakeDeps({
      dueJobs: [job],
      assistantTokenUsage: { inputTokens: 12, outputTokens: 34 }
    });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });

    await worker.tick();

    expect(jobRunsCompleted.length).toBe(1);
    expect(jobRunsCompleted[0].inputTokens).toBe(12);
    expect(jobRunsCompleted[0].outputTokens).toBe(34);
  });

  test("tick resets the failure counter on a successful run", async () => {
    const job = makeFakeJob();
    const { deps, recordOutcomeCalls } = createFakeDeps({ dueJobs: [job] });
    const worker = new SchedulerWorker(deps, {
      maxConcurrentJobs: 1,
      jobTimeoutMs: 60_000,
      maxConsecutiveFailures: 3
    });

    await worker.tick();

    expect(recordOutcomeCalls).toEqual([
      { tenantId: job.tenantId, jobId: job.jobId, succeeded: true }
    ]);
  });

  test("tick threads the job's tenantId into the RLS-bypassing claim query", async () => {
    const job = makeFakeJob({ tenantId: "tenant-A" });
    const { deps, claimsCalled } = createFakeDeps({
      dueJobs: [job],
      claimReturns: [job]
    });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });

    await worker.tick();

    expect(claimsCalled.length).toBe(1);
    expect(claimsCalled[0].tenantId).toBe("tenant-A");
    expect(claimsCalled[0].jobId).toBe(job.jobId);
  });

  test("tick auto-disables a job once it crosses maxConsecutiveFailures", async () => {
    const job = makeFakeJob();
    const failedEvents: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" },
      { type: EventType.RUN_ERROR, message: "boom" }
    ];
    const { deps, auditEvents, finishCalls } = createFakeDeps({
      dueJobs: [job],
      runtimeEvents: [failedEvents]
    });

    const disabled: string[] = [];
    deps.disableJob = async (input) => {
      disabled.push(input.jobId);
      if (input.audit) auditEvents.push(input.audit);
      return true;
    };

    // Threshold of 1: a single failed run trips the poison guard.
    const worker = new SchedulerWorker(deps, {
      maxConcurrentJobs: 1,
      jobTimeoutMs: 60_000,
      maxConsecutiveFailures: 1
    });

    await worker.tick();

    // The finish disables the job in the write that counts the failure; the
    // separate disable is only for an invalid cron.
    expect(finishCalls).toEqual([expect.objectContaining({ jobId: job.jobId, counts: true, disableAtFailures: 1 })]);
    expect(disabled).toEqual([]);

    const disabledAudit = auditEvents.find(
      (e) => e.type === "scheduler.job.disabled" && e.payload.reason === "repeated_failures"
    );
    expect(disabledAudit).toBeTruthy();
    expect(disabledAudit?.payload.disabled).toBe(true);
  });

  test("tick does not disable a failing job before the threshold is reached", async () => {
    const job = makeFakeJob();
    const failedEvents: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" },
      { type: EventType.RUN_ERROR, message: "boom" }
    ];
    const { deps, auditEvents } = createFakeDeps({
      dueJobs: [job],
      runtimeEvents: [failedEvents]
    });

    const disabled: string[] = [];
    deps.disableJob = async (input) => {
      disabled.push(input.jobId);
      if (input.audit) auditEvents.push(input.audit);
      return true;
    };

    const worker = new SchedulerWorker(deps, {
      maxConcurrentJobs: 1,
      jobTimeoutMs: 60_000,
      maxConsecutiveFailures: 3
    });

    await worker.tick();

    expect(disabled).toHaveLength(0);
    expect(auditEvents.find((e) => e.type === "scheduler.job.disabled")).toBeFalsy();
  });

  test("tick disables a job with an invalid cron expression instead of running it", async () => {
    const job = makeFakeJob({ cronExpression: "not-a-cron" });
    const { deps, claimsCalled, parkCalls, sessionsCreated, jobRunsCompleted, auditEvents } = createFakeDeps({
      dueJobs: [job]
    });

    const disabled: string[] = [];
    deps.disableJob = async (input) => {
      disabled.push(input.jobId);
      if (input.audit) auditEvents.push(input.audit);
      return true;
    };

    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });

    await worker.tick();

    // The job is disabled, never claimed for execution, and never run.
    expect(disabled).toEqual(["job-1"]);
    expect(claimsCalled).toHaveLength(0);
    expect(parkCalls).toHaveLength(0);
    expect(sessionsCreated.length).toBe(0);
    expect(jobRunsCompleted.length).toBe(0);

    // The disable reason is carried on the audit event, not the disableJob call.
    const disabledAudit = auditEvents.find((e) => e.type === "scheduler.job.disabled");
    if (!disabledAudit) throw new Error("Expected invalid-cron disable audit event.");
    expect(disabledAudit.payload.reason).toBe("invalid_cron");
    expect(disabledAudit.payload.disabled).toBe(true);
  });

  test("an invalid-cron job that another replica already disabled gets no second audit event", async () => {
    const job = makeFakeJob({ cronExpression: "not-a-cron", revision: 3 });
    const { deps, parkCalls, auditEvents } = createFakeDeps({ dueJobs: [job] });
    const disableCalls: Array<{ revision: number }> = [];
    deps.disableJob = async (input) => {
      disableCalls.push(input);
      return false;
    };

    await new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 }).tick();

    expect(disableCalls).toEqual([expect.objectContaining({ revision: 3 })]);
    // The disable ran and changed nothing; parking is only the fallback for a missing or failed disable.
    expect(parkCalls).toEqual([]);
    expect(auditEvents.some((e) => e.type === "scheduler.job.disabled")).toBe(false);
  });

  test("an invalid-cron job that is already parked gets no second audit event", async () => {
    const { deps, parkCalls, auditEvents } = createFakeDeps({
      dueJobs: [makeFakeJob({ cronExpression: "not-a-cron" })],
      parkReturns: false
    });

    await new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 }).tick();

    expect(parkCalls).toHaveLength(1);
    expect(auditEvents.some((e) => e.type === "scheduler.job.disabled")).toBe(false);
  });

  test("tick parks an invalid-cron job dormant when no disable capability is wired", async () => {
    const job = makeFakeJob({ cronExpression: "not-a-cron" });
    const { deps, claimsCalled, parkCalls, jobRunsCreated, sessionsCreated, auditEvents } = createFakeDeps({
      dueJobs: [job]
    });
    // No deps.disableJob wired — fall back to parking the job with next_run_at = NULL.
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });

    await worker.tick();

    // Parked, not claimed: a claim would write a run that nothing completes.
    expect(parkCalls).toEqual([{ tenantId: "test-tenant", jobId: "job-1" }]);
    expect(claimsCalled).toHaveLength(0);
    expect(jobRunsCreated).toHaveLength(0);
    expect(sessionsCreated.length).toBe(0);

    const disabledAudit = auditEvents.find((e) => e.type === "scheduler.job.disabled");
    if (!disabledAudit) throw new Error("Expected invalid-cron dormant audit event.");
    expect(disabledAudit.payload.disabled).toBe(false);
  });

  test("tick sweeps orphaned pending runs with a cutoff past the watchdog worst case", async () => {
    // A crash/restart strands run rows in 'pending' forever — the
    // tick must recover them. Cutoff = timeout + abort-settle grace + buffer
    // so a legitimately in-flight run can never be swept.
    const { deps, sweepStaleJobRunsCalls, auditEvents } = createFakeDeps({
      dueJobs: [],
      orphanedRuns: [
        {
          tenantId: "tenant-1",
          runId: "run-orphan",
          jobId: "job-9",
          userId: "user-1",
          sessionId: "session-9"
        }
      ]
    });
    const worker = new SchedulerWorker(deps, {
      maxConcurrentJobs: 1,
      jobTimeoutMs: 60_000,
      abortSettleGraceMs: 5_000
    });
    await worker.tick();

    expect(sweepStaleJobRunsCalls.length).toBe(1);
    // The sweep cutoff must exceed timeout + grace so an in-flight (not-yet-stale)
    // run is never swept — the exact buffer value can be retuned without breaking
    // this invariant. (jobTimeoutMs 60_000 + abortSettleGraceMs 5_000.)
    expect(sweepStaleJobRunsCalls[0].olderThanMs).toBeGreaterThan(60_000 + 5_000);

    const orphanAudit = auditEvents.find(
      (e) => e.type === "scheduler.job.run.failed" && e.payload.reason === "orphaned_on_sweep"
    );
    expect(orphanAudit).toBeTruthy();
    expect(orphanAudit!.payload.runId).toBe("run-orphan");
    expect(orphanAudit!.payload.jobId).toBe("job-9");
    expect(orphanAudit!.sessionId).toBe("session-9");
    expect(orphanAudit!.userId).toBe("user-1");
  });

  test("tick still executes due jobs when the stale-run sweep fails", async () => {
    const job = makeFakeJob();
    const { deps, jobRunsCompleted } = createFakeDeps({
      dueJobs: [job],
      sweepStaleJobRunsError: new Error("db unavailable")
    });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });
    await worker.tick();

    expect(jobRunsCompleted.length).toBe(1);
    expect(jobRunsCompleted[0].status).toBe("completed");
  });

  test("tick does not sweep stale runs when scheduling is disabled", async () => {
    const { deps, sweepStaleJobRunsCalls } = createFakeDeps({ dueJobs: [] });
    const worker = new SchedulerWorker(deps, {
      schedulingEnabled: false,
      maxConcurrentJobs: 1,
      jobTimeoutMs: 60_000
    });
    await worker.tick();

    expect(sweepStaleJobRunsCalls.length).toBe(0);
  });

  test("tick aborts the runtime and records failure when a job exceeds jobTimeoutMs", async () => {
    const job = makeFakeJob();

    // A deferred the hanging stream awaits; resolved only when abortSession runs.
    let releaseStream: (() => void) | null = null;
    const streamReleased = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });

    const { deps, runtimeAdapter, jobRunsCompleted, auditEvents, abortSessionCalls, messagesUpdated } = createFakeDeps({
      dueJobs: [job],
      runMessageImpl: async function* () {
        // Never yields a terminal event on its own — simulates a stuck turn.
        // It only ends once the runtime is aborted, mirroring the real runtime's
        // terminal RUN_ERROR and closed event queue.
        yield { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" } as BaseEvent;
        await streamReleased;
        yield { type: EventType.RUN_ERROR, message: "aborted" } as BaseEvent;
      }
    });

    // When the watchdog aborts (via the resolved adapter), unblock the hanging
    // stream so executeJob settles.
    runtimeAdapter.abortSession = async (input) => {
      abortSessionCalls.push(input);
      releaseStream?.();
    };

    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 10 });

    await worker.tick();

    // The watchdog aborts, and reclamation aborts again unconditionally (the
    // second is a no-op on the real adapter). An exact count would push the code
    // back toward skipping reclamation's abort on `timedOut`. The tests below
    // guard against that. So assert that the abort happened and targeted the
    // right session.
    expect(abortSessionCalls.length).toBeGreaterThanOrEqual(1);
    expect(abortSessionCalls.every((c) => c.sessionId === "session-1")).toBe(true);
    expect(abortSessionCalls.every((c) => c.userId === "user-1")).toBe(true);

    expect(jobRunsCompleted.length).toBe(1);
    expect(jobRunsCompleted[0].status).toBe("failed");
    expect(jobRunsCompleted[0].errorMessage).toMatch(/timed out/);
    // The runtime's own "aborted" error loses to the timeout on the row too.
    expect(messagesUpdated).toEqual([
      expect.objectContaining({ status: "error", content: "Scheduled job timed out after 10ms" })
    ]);

    const failedAudit = auditEvents.find((e) => e.type === "scheduler.job.run.failed");
    expect(failedAudit).toBeTruthy();
  });

  test("a timeout during the usage read fails the row and the run", async () => {
    // The usage read runs before finalization, so a timeout that fires while
    // it waits still counts.
    const job = makeFakeJob();
    let watchdogFired!: () => void;
    const getOwnedGate = new Promise<void>((resolve) => { watchdogFired = resolve; });
    const { deps, runtimeAdapter, jobRunsCompleted, messagesUpdated, recordOutcomeCalls } = createFakeDeps({
      dueJobs: [job],
      getOwnedGate
    });
    // The first abort comes from the watchdog; only then does the usage read end.
    runtimeAdapter.abortSession = async () => { watchdogFired(); };
    const worker = new SchedulerWorker(deps, {
      maxConcurrentJobs: 1,
      jobTimeoutMs: 50,
      abortSettleGraceMs: 1_000
    });

    await worker.tick();

    expect(messagesUpdated).toEqual([
      expect.objectContaining({ status: "error", content: "Hello from scheduler" })
    ]);
    expect(jobRunsCompleted).toHaveLength(1);
    expect(jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: "Scheduled job timed out after 50ms" });
    expect(recordOutcomeCalls).toEqual([{ tenantId: job.tenantId, jobId: job.jobId, succeeded: false }]);
  });

  test.each(["text/status", "tool result"] as const)(
    "a timeout while the final %s write is blocked fails the row and the run",
    async (blocked) => {
      const job = makeFakeJob();
      let watchdogFired!: () => void;
      const writeGate = new Promise<void>((resolve) => { watchdogFired = resolve; });
      const { deps, runtimeAdapter, jobRunsCompleted, messagesUpdated, toolResultsSaved, purgeSessionDataCalls,
        auditEvents, recordOutcomeCalls, releaseCalls } = createFakeDeps({
        dueJobs: [job],
        runtimeEvents: [[
          { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "done" },
          { type: EventType.TOOL_CALL_START, toolCallId: "call-1", toolCallName: "execute" },
          { type: EventType.TOOL_CALL_RESULT, toolCallId: "call-1", messageId: "t", content: "ok" },
          { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "resp-1" }
        ] as BaseEvent[]]
      });
      // The first write of the blocked kind waits until the watchdog aborts.
      if (blocked === "text/status") {
        const write = deps.messages.updateContent;
        let calls = 0;
        deps.messages.updateContent = async (...args) => {
          calls += 1;
          if (calls === 1) await writeGate;
          return write(...args);
        };
      } else {
        const write = deps.messages.upsertToolResult;
        deps.messages.upsertToolResult = async (input) => {
          await writeGate;
          return write(input);
        };
      }
      const abortSession = runtimeAdapter.abortSession;
      runtimeAdapter.abortSession = async (input) => {
        watchdogFired();
        await abortSession(input);
      };
      const worker = new SchedulerWorker(deps, {
        maxConcurrentJobs: 1,
        jobTimeoutMs: 50,
        abortSettleGraceMs: 1_000
      });

      await worker.tick();

      // The runtime outcome is saved first, then replaced by the timeout.
      expect(messagesUpdated.map((update) => update.status)).toEqual(["completed", "error"]);
      expect(messagesUpdated.at(-1)).toMatchObject({ content: "done" });
      expect(toolResultsSaved).toEqual([expect.objectContaining({ toolResultId: "call-1" })]);
      expect(jobRunsCompleted).toHaveLength(1);
      expect(jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: "Scheduled job timed out after 50ms" });
      expect(auditEvents.filter((event) => event.type.startsWith("scheduler.job.run."))
        .map((event) => event.type)).toEqual(["scheduler.job.run.failed"]);
      expect(recordOutcomeCalls).toEqual([{ tenantId: job.tenantId, jobId: job.jobId, succeeded: false }]);
      expect(releaseCalls).toEqual(["execution-1"]);
      expect(purgeSessionDataCalls).toEqual([]);
    }
  );

  test("a timeout during cleanup after the transcript is final keeps the run completed", async () => {
    const job = makeFakeJob();
    let watchdogFired!: () => void;
    const cleanupGate = new Promise<void>((resolve) => { watchdogFired = resolve; });
    const { deps, runtimeAdapter, jobRunsCompleted, messagesUpdated, recordOutcomeCalls, purgeSessionDataCalls, releaseCalls } =
      createFakeDeps({ dueJobs: [job] });
    // Cleanup aborts first and waits there. The second abort comes from the
    // watchdog, which then lets cleanup continue.
    let aborts = 0;
    runtimeAdapter.abortSession = async () => {
      aborts += 1;
      if (aborts === 1) await cleanupGate;
      else watchdogFired();
    };
    const worker = new SchedulerWorker(deps, {
      maxConcurrentJobs: 1,
      jobTimeoutMs: 50,
      abortSettleGraceMs: 1_000
    });

    await worker.tick();

    expect(aborts).toBe(2);
    expect(messagesUpdated).toEqual([
      expect.objectContaining({ status: "completed", content: "Hello from scheduler" })
    ]);
    expect(jobRunsCompleted).toHaveLength(1);
    expect(jobRunsCompleted[0]).toMatchObject({ status: "completed", errorMessage: null });
    expect(recordOutcomeCalls).toEqual([{ tenantId: job.tenantId, jobId: job.jobId, succeeded: true }]);
    expect(releaseCalls).toEqual(["execution-1"]);
    expect(purgeSessionDataCalls).toEqual([]);
  });

  // The worker must never treat `timedOut` as proof of a runtime abort.
  // executeJobWithTimeout only aborts `if (turn.sessionId && turn.adapter)`, and
  // its abortSession can throw. In both cases, reclamation holds the only
  // remaining chance to release the runtime and its E2B sandbox.

  test("reclamation still aborts when the watchdog's own abort threw", async () => {
    const job = makeFakeJob();

    let releaseStream: (() => void) | null = null;
    const streamReleased = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });

    const { deps, runtimeAdapter, abortSessionCalls } = createFakeDeps({
      dueJobs: [job],
      runMessageImpl: async function* () {
        yield { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" } as BaseEvent;
        await streamReleased;
        yield { type: EventType.RUN_ERROR, message: "aborted" } as BaseEvent;
      }
    });

    let attempts = 0;
    runtimeAdapter.abortSession = async (input) => {
      attempts += 1;
      abortSessionCalls.push(input);
      if (attempts === 1) {
        // The watchdog's abort fails. It still unblocks the stream so the job
        // settles, but the runtime was NOT released.
        releaseStream?.();
        throw new Error("abort failed");
      }
    };

    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 10 });
    await worker.tick();

    // A second attempt must follow the failed one, or the runtime leaks until
    // the idle timeout and the thread is purged out from under a live graph.
    expect(abortSessionCalls.length).toBeGreaterThanOrEqual(2);
  });

  test("reclamation does NOT purge the thread when every abort attempt failed", async () => {
    const job = makeFakeJob();

    let releaseStream: (() => void) | null = null;
    const streamReleased = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });

    const { deps, runtimeAdapter, abortSessionCalls, purgeSessionDataCalls } = createFakeDeps({
      dueJobs: [job],
      runMessageImpl: async function* () {
        yield { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" } as BaseEvent;
        await streamReleased;
        yield { type: EventType.RUN_ERROR, message: "aborted" } as BaseEvent;
      }
    });

    // Every abort fails, so we can never conclude the graph stopped.
    runtimeAdapter.abortSession = async (input) => {
      abortSessionCalls.push(input);
      releaseStream?.();
      throw new Error("abort failed");
    };

    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 10 });
    await worker.tick();

    expect(abortSessionCalls.length).toBeGreaterThanOrEqual(1);
    // Purging here would delete the durable runtime rows beneath a runtime that may
    // still be writing. Orphaned rows are the cheaper failure.
    expect(purgeSessionDataCalls.length).toBe(0);
  });

  test("reclamation stops the runtime of its execution on the normal path, and leaves the thread to retention", async () => {
    const job = makeFakeJob();
    const { deps, abortSessionCalls, purgeSessionDataCalls, order } = createFakeDeps({ dueJobs: [job] });

    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 5_000 });
    await worker.tick();

    expect(abortSessionCalls).toEqual([{
      tenantId: job.tenantId, sessionId: "session-1", userId: job.userId, executionId: "execution-1"
    }]);
    // The lease ends only after the runtime is gone.
    expect(order.slice(-3)).toEqual(["abort", "release", "complete"]);
    expect(purgeSessionDataCalls).toEqual([]);
  });

  test("a watchdog timeout before admission takes no lease and leaves nothing to reclaim", async () => {
    vi.useFakeTimers();
    try {
      const job = makeFakeJob();

      const { deps, abortSessionCalls, purgeSessionDataCalls, acquireCalls, quotaCalls, releaseCalls } = createFakeDeps({
        dueJobs: [job],
        // Resolve the runtime only AFTER the watchdog has already fired, so
        // `turn.adapter` was still null when executeJobWithTimeout checked it and
        // no abort happened there.
        resolveRuntimeDelayMs: 40
      });

      const worker = new SchedulerWorker(deps, {
        maxConcurrentJobs: 1,
        jobTimeoutMs: 10,
        abortSettleGraceMs: 500
      });
      const tick = worker.tick();
      await vi.advanceTimersByTimeAsync(50);
      await tick;

      // The runtime session is created only after admission, so no runtime exists.
      expect(acquireCalls).toHaveLength(0);
      expect(quotaCalls).toHaveLength(0);
      expect(releaseCalls).toHaveLength(0);
      expect(abortSessionCalls).toHaveLength(0);
      expect(purgeSessionDataCalls).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a watchdog timeout before the runtime session exists starts no turn", async () => {
    vi.useFakeTimers();
    try {
      const job = makeFakeJob();
      const { deps, runtimeSessionsCreated, runMessageCalls, jobRunsCompleted, messagesCreated } = createFakeDeps({
        dueJobs: [job],
        // The watchdog fires while the runtime resolves, so it has no session to abort.
        resolveRuntimeDelayMs: 40
      });
      const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 10, abortSettleGraceMs: 500 });
      const tick = worker.tick();
      await vi.advanceTimersByTimeAsync(50);
      await tick;

      expect(runtimeSessionsCreated).toHaveLength(0);
      expect(runMessageCalls).toHaveLength(0);
      expect(messagesCreated).toHaveLength(0);
      expect(jobRunsCompleted).toHaveLength(1);
      expect(jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: "Scheduled job timed out after 10ms" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("a timeout after admission aborts the execution, then releases the lease", async () => {
    vi.useFakeTimers();
    try {
      let unblock!: () => void;
      const blocked = new Promise<void>((resolve) => { unblock = resolve; });
      const fake = createFakeDeps({
        dueJobs: [makeFakeJob()],
        runMessageImpl: async function* () {
          yield { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" } as BaseEvent;
          await blocked;
          yield { type: EventType.RUN_ERROR, message: "aborted" } as BaseEvent;
        }
      });
      fake.runtimeAdapter.abortSession = async (input) => {
        fake.order.push("abort");
        fake.abortSessionCalls.push(input);
        unblock();
      };
      const worker = new SchedulerWorker(fake.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 10, abortSettleGraceMs: 500 });
      const tick = worker.tick();
      await vi.advanceTimersByTimeAsync(20);
      await tick;

      expect(fake.abortSessionCalls.length).toBeGreaterThanOrEqual(1);
      expect(fake.abortSessionCalls.every((call) => call.executionId === "execution-1")).toBe(true);
      expect(fake.releaseCalls).toEqual(["execution-1"]);
      // The lease stays until the runtime is gone.
      const tail = fake.order.slice(fake.order.lastIndexOf("abort"));
      expect(tail).toEqual(["abort", "release", "complete"]);
      expect(fake.purgeSessionDataCalls).toEqual([]);
      expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: "Scheduled job timed out after 10ms" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("tick releases the slot after the abort grace even when the turn never settles", async () => {
    const firstJob = makeFakeJob();
    const secondJob = makeFakeJob({ jobId: "job-2" });
    const dueJobs = [firstJob];
    let turnsStarted = 0;
    const { deps, runtimeAdapter, claimsCalled, jobRunsCreated } = createFakeDeps({
      dueJobs,
      claimReturns: [firstJob, secondJob],
      runMessageImpl: async function* () {
        turnsStarted += 1;
        if (turnsStarted === 1) {
          yield { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" } as BaseEvent;
          await new Promise<void>(() => {});
        }
        yield { type: EventType.RUN_FINISHED, threadId: "session-2", runId: "resp-2" } as BaseEvent;
      }
    });
    runtimeAdapter.abortSession = async () => {};
    const worker = new SchedulerWorker(deps, {
      maxConcurrentJobs: 1,
      jobTimeoutMs: 5,
      abortSettleGraceMs: 10
    });

    await worker.tick();
    expect(turnsStarted).toBe(1);
    dueJobs.splice(0, 1, secondJob);
    await worker.tick();

    expect(claimsCalled.map((claim) => claim.jobId)).toEqual(["job-1", "job-2"]);
    expect(jobRunsCreated.map((run) => run.jobId)).toEqual(["job-1", "job-2"]);
    expect(turnsStarted).toBe(2);
  });

  test("tick skips job when claim returns null", async () => {
    const job = makeFakeJob();
    const { deps, sessionsCreated, jobRunsCreated } = createFakeDeps({
      dueJobs: [job],
      claimReturns: [null]
    });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 5, jobTimeoutMs: 60_000 });
    await worker.tick();

    expect(sessionsCreated.length).toBe(0);
    expect(jobRunsCreated.length).toBe(0);
  });

  test("tick respects concurrency limit", async () => {
    const jobs = [
      makeFakeJob({ jobId: "job-1", jobName: "Job 1" }),
      makeFakeJob({ jobId: "job-2", jobName: "Job 2" }),
      makeFakeJob({ jobId: "job-3", jobName: "Job 3" })
    ];
    const { deps, sessionsCreated } = createFakeDeps({
      dueJobs: jobs,
      claimReturns: [jobs[0], jobs[1], jobs[2]],
      runtimeEvents: [
        [
          { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" } as BaseEvent,
          { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "resp-1" } as BaseEvent
        ],
        [
          { type: EventType.RUN_STARTED, threadId: "session-2", runId: "resp-2" } as BaseEvent,
          { type: EventType.RUN_FINISHED, threadId: "session-2", runId: "resp-2" } as BaseEvent
        ],
        [
          { type: EventType.RUN_STARTED, threadId: "session-3", runId: "resp-3" } as BaseEvent,
          { type: EventType.RUN_FINISHED, threadId: "session-3", runId: "resp-3" } as BaseEvent
        ]
      ]
    });
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 2, jobTimeoutMs: 60_000 });
    await worker.tick();

    // Only 2 jobs should have been claimed and executed
    expect(sessionsCreated.length).toBe(2);
  });

  test("overlapping ticks cannot exceed maxConcurrentJobs (slot reserved before the claim await)", async () => {
    // `available` is computed before any await, so a stalled tick
    // plus the next interval firing would both admit with the same headroom.
    // The slot must be reserved synchronously before the claim await.
    const job1 = makeFakeJob({ jobId: "job-1" });
    const job2 = makeFakeJob({ jobId: "job-2" });
    const { deps, claimsCalled, sessionsCreated } = createFakeDeps({
      dueJobs: [job1, job2],
      claimReturns: [job1, job2]
    });

    // Stall the first claim so a second tick can overlap it.
    let releaseClaim = () => {};
    const claimGate = new Promise<void>((resolve) => {
      releaseClaim = resolve;
    });
    const originalClaim = deps.settings.claimJob.bind(deps.settings);
    deps.settings.claimJob = async (tenantId, jobId, runId) => {
      if (jobId === "job-1") {
        await claimGate;
      }
      return originalClaim(tenantId, jobId, runId);
    };

    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });

    const tick1 = worker.tick();
    const tick2 = worker.tick();
    // Let tick2 run to completion while tick1 is parked on the claim await —
    // it must see the reserved slot and admit nothing.
    await tick2;
    releaseClaim();
    await tick1;

    expect(claimsCalled.map((c) => c.jobId)).toEqual(["job-1"]);
    expect(sessionsCreated.length).toBe(1);
  });

  test("overlapping ticks cannot exceed the PII concurrency cap, and unused reservations are released", async () => {
    const { deps } = createFakeDeps({ dueJobs: [] });

    const now = new Date().toISOString();
    const makePiiJob = (jobId: string) => ({
      tenantId: "test-tenant",
      jobId,
      scanRunId: "scan-1",
      subjectType: "artifact" as const,
      subjectId: "art-1",
      sourceSessionId: null,
      sourceUserId: "user-1",
      mode: "detect" as const,
      payload: {},
      status: "queued" as const,
      attempts: 0,
      maxAttempts: 3,
      transientRetries: 0,
      runAfter: now,
      claimedAt: null,
      completedAt: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now
    });

    let releaseClaim = () => {};
    const claimGate = new Promise<void>((resolve) => {
      releaseClaim = resolve;
    });
    const claimCalls: number[] = [];
    deps.piiScanJobs = {
      async listStalledUploads() {
        return [];
      },
      async recoverStalledUpload() {
        return "skipped" as const;
      },
      async sweepStaleClaims() {
        return 0;
      },
      async listUnfinishedFailures() {
        return [];
      },
      async claimDueJobs(limit: number) {
        claimCalls.push(limit);
        if (claimCalls.length === 1) {
          await claimGate;
          // Cap is 2, reservation took both slots, but only one job exists.
          return [makePiiJob("pii-1")];
        }
        return [];
      }
    };
    deps.piiScanJobHandler = {
      async finishFailedJob() {},
      async execute() {
        await new Promise<void>(() => {}); // hangs — keeps the slot occupied
      }
    };

    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 5, maxConcurrentPiiJobs: 2, jobTimeoutMs: 60_000 });

    const tick1 = worker.tick();
    // Overlapping tick while tick1 is parked inside claimDueJobs: the full
    // headroom (2) is already reserved, so this tick must not claim at all.
    const tick2 = worker.tick();
    await tick2;
    expect(claimCalls).toEqual([2]);

    releaseClaim();
    // tick1 never resolves (the handler hangs), but the claim has settled —
    // give the microtask queue a beat so the unused reservation is released.
    await new Promise((resolve) => setImmediate(resolve));

    // One job is running (1 slot held), the second reserved slot was released:
    // a later tick has exactly 1 slot of headroom again.
    const tick3 = worker.tick();
    await tick3;
    expect(claimCalls).toEqual([2, 1]);
    void tick1;
  });

  test("tick closes the scan run of each failed PII job and continues after an error", async () => {
    const { deps } = createFakeDeps({ dueJobs: [] });
    const logger = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    deps.logger = logger;
    const now = new Date().toISOString();
    const failedJob = (jobId: string) => ({
      tenantId: "test-tenant", jobId, scanRunId: `scan-${jobId}`, subjectType: "artifact" as const,
      subjectId: `art-${jobId}`, sourceSessionId: null, sourceUserId: "user-1", mode: "detect" as const,
      payload: {}, status: "failed" as const, attempts: 3, maxAttempts: 3, transientRetries: 0, runAfter: now, claimedAt: null,
      completedAt: now, errorMessage: "claim expired", createdAt: now, updatedAt: now
    });
    const finished: string[] = [];
    deps.piiScanJobs = {
      async listStalledUploads() {
        return [];
      },
      async recoverStalledUpload() {
        return "skipped" as const;
      },
      async sweepStaleClaims() {
        return 1;
      },
      async listUnfinishedFailures() {
        return [failedJob("pii-1"), failedJob("pii-2")];
      },
      async claimDueJobs() {
        return [];
      }
    };
    deps.piiScanJobHandler = {
      async finishFailedJob(job) {
        if (job.jobId === "pii-1") throw new Error("subject write unavailable");
        finished.push(job.jobId);
      },
      async execute() {}
    };

    await new SchedulerWorker(deps, { maxConcurrentJobs: 2, jobTimeoutMs: 60_000 }).tick();

    expect(finished).toEqual(["pii-2"]);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: "pii-1" }),
      "Failed to close the scan run of a failed PII scan job"
    );
  });

  test("tick recovers stalled uploads after the stale-claim sweep and before the claim, and continues after an error", async () => {
    const { deps } = createFakeDeps({ dueJobs: [] });
    const logger = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    deps.logger = logger;
    const calls: string[] = [];
    deps.piiScanJobs = {
      async sweepStaleClaims(staleAfterMs) {
        calls.push(`sweep:${staleAfterMs}`);
        return 0;
      },
      async listStalledUploads(staleAfterMs, limit) {
        calls.push(`list:${staleAfterMs}:${limit}`);
        return [{ tenantId: "tenant-a", artifactId: "art-1" }, { tenantId: "tenant-b", artifactId: "art-2" }];
      },
      async recoverStalledUpload(tenantId, artifactId, staleAfterMs) {
        calls.push(`recover:${tenantId}:${artifactId}:${staleAfterMs}`);
        if (artifactId === "art-1") throw new Error("database unavailable");
        return "requeued" as const;
      },
      async listUnfinishedFailures() {
        calls.push("failures");
        return [];
      },
      async claimDueJobs() {
        calls.push("claim");
        return [];
      }
    };
    deps.piiScanJobHandler = { async finishFailedJob() {}, async execute() {} };

    await new SchedulerWorker(deps, { maxConcurrentJobs: 2, jobTimeoutMs: 60_000, abortSettleGraceMs: 1_000 }).tick();

    // Cutoff: job timeout + abort grace + 60 s buffer, as the stale-claim sweep.
    expect(calls).toEqual([
      "sweep:121000",
      "list:121000:50",
      "recover:tenant-a:art-1:121000",
      "recover:tenant-b:art-2:121000",
      "failures",
      "claim"
    ]);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: "tenant-a", artifactId: "art-1" }),
      "Failed to recover a stalled upload"
    );
    expect(logger.warn).toHaveBeenCalledWith(
      { tenantId: "tenant-b", artifactId: "art-2", outcome: "requeued" },
      "Recovered an upload left pending without a scan job"
    );
  });

  test("tick drains PII scan jobs when the subsystem is wired", async () => {
    const { deps } = createFakeDeps({ dueJobs: [] });

    const now = new Date().toISOString();
    const piiJob = {
      tenantId: "test-tenant",
      jobId: "pii-job-1",
      scanRunId: "scan-1",
      subjectType: "artifact" as const,
      subjectId: "art-1",
      sourceSessionId: null,
      sourceUserId: "user-1",
      mode: "detect" as const,
      payload: {},
      status: "queued" as const,
      attempts: 0,
      maxAttempts: 3,
      transientRetries: 0,
      runAfter: now,
      claimedAt: null,
      completedAt: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now
    };

    const claimed: typeof piiJob[] = [];
    const executed: typeof piiJob[] = [];
    deps.piiScanJobs = {
      async listStalledUploads() {
        return [];
      },
      async recoverStalledUpload() {
        return "skipped" as const;
      },
      async sweepStaleClaims() {
        return 0;
      },
      async listUnfinishedFailures() {
        return [];
      },
      async claimDueJobs(limit: number) {
        claimed.push(piiJob);
        return claimed.slice(0, limit);
      }
    };
    deps.piiScanJobHandler = {
      async finishFailedJob() {},
      async execute(job) {
        executed.push(job as typeof piiJob);
      }
    };

    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 2, jobTimeoutMs: 60_000 });
    await worker.tick();

    expect(claimed.length).toBe(1);
    expect(executed.length).toBe(1);
    expect(executed[0].jobId).toBe("pii-job-1");
  });

  test("tick drains PII scan jobs but skips cron jobs when schedulingEnabled is false", async () => {
    const cronJob = makeFakeJob();
    const { deps, sessionsCreated } = createFakeDeps({
      dueJobs: [cronJob],
      claimReturns: [cronJob]
    });

    const now = new Date().toISOString();
    const piiJob = {
      tenantId: "test-tenant",
      jobId: "pii-job-1",
      scanRunId: "scan-1",
      subjectType: "artifact" as const,
      subjectId: "art-1",
      sourceSessionId: null,
      sourceUserId: "user-1",
      mode: "detect" as const,
      payload: {},
      status: "queued" as const,
      attempts: 0,
      maxAttempts: 3,
      transientRetries: 0,
      runAfter: now,
      claimedAt: null,
      completedAt: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now
    };

    const executed: typeof piiJob[] = [];
    deps.piiScanJobs = {
      async listStalledUploads() {
        return [];
      },
      async recoverStalledUpload() {
        return "skipped" as const;
      },
      async sweepStaleClaims() {
        return 0;
      },
      async listUnfinishedFailures() {
        return [];
      },
      async claimDueJobs(limit: number) {
        return [piiJob].slice(0, limit);
      }
    };
    deps.piiScanJobHandler = {
      async finishFailedJob() {},
      async execute(job) {
        executed.push(job as typeof piiJob);
      }
    };

    const worker = new SchedulerWorker(deps, {
      schedulingEnabled: false,
      maxConcurrentJobs: 2,
      jobTimeoutMs: 60_000
    });
    await worker.tick();

    // PII drain still runs...
    expect(executed.length).toBe(1);
    expect(executed[0].jobId).toBe("pii-job-1");
    // ...but the cron half is skipped entirely (no scheduled turn executed).
    expect(sessionsCreated.length).toBe(0);
  });

  test("tick continues when the PII handler rejects", async () => {
    const { deps } = createFakeDeps({ dueJobs: [] });

    const now = new Date().toISOString();
    const piiJob = {
      tenantId: "test-tenant",
      jobId: "pii-job-err",
      scanRunId: "scan-1",
      subjectType: "artifact" as const,
      subjectId: "art-1",
      sourceSessionId: null,
      sourceUserId: "user-1",
      mode: "detect" as const,
      payload: {},
      status: "queued" as const,
      attempts: 0,
      maxAttempts: 3,
      transientRetries: 0,
      runAfter: now,
      claimedAt: null,
      completedAt: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now
    };

    deps.piiScanJobs = {
      async listStalledUploads() {
        return [];
      },
      async recoverStalledUpload() {
        return "skipped" as const;
      },
      async sweepStaleClaims() {
        return 0;
      },
      async listUnfinishedFailures() {
        return [];
      },
      async claimDueJobs() {
        return [piiJob];
      }
    };
    deps.piiScanJobHandler = {
      async finishFailedJob() {},
      async execute() {
        throw new Error("handler exploded");
      }
    };

    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 2, jobTimeoutMs: 60_000 });
    await expect(worker.tick()).resolves.toBeUndefined();
  });
});

describe("SchedulerWorker run history", () => {
  // The claim writes the pending run. Every path after it must complete that
  // run, also when the job fails before its session exists.
  beforeEach(() => {
    messageIdCounter = 0;
  });

  test("a session that cannot be created fails the claimed run with a safe message", async () => {
    const fakes = createFakeDeps({ dueJobs: [makeFakeJob()] });
    fakes.deps.sessions.create = async () => {
      throw new Error("connect ECONNREFUSED 10.0.0.7:5432");
    };

    await new SchedulerWorker(fakes.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 }).tick();

    const runId = fakes.claimsCalled[0]?.runId;
    expect(fakes.runSessionsAttached).toEqual([]);
    expect(fakes.resolveRuntimeCalls).toEqual([]);
    expect(fakes.jobRunsCompleted).toEqual([
      expect.objectContaining({ runId, status: "failed", errorMessage: GENERIC_TURN_FAILURE })
    ]);
    expect(fakes.auditEvents).toContainEqual(expect.objectContaining({
      type: "scheduler.job.run.failed",
      sessionId: null,
      payload: expect.objectContaining({ runId, errorMessage: GENERIC_TURN_FAILURE })
    }));
    expect(fakes.recordOutcomeCalls).toEqual([{ tenantId: "test-tenant", jobId: "job-1", succeeded: false }]);
  });

  test("a shutdown right after the claim fails the run before a session exists", async () => {
    const fakes = createFakeDeps({ dueJobs: [makeFakeJob()] });
    const worker = new SchedulerWorker(fakes.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });
    const claim = fakes.deps.settings.claimJob;
    fakes.deps.settings.claimJob = async (...args) => {
      const claimed = await claim(...args);
      worker.refuseNewTurns();
      return claimed;
    };

    await worker.tick();
    await expect(worker.drain(5_000)).resolves.toBe(true);

    expect(fakes.sessionsCreated).toHaveLength(0);
    expect(fakes.jobRunsCompleted).toEqual([expect.objectContaining({
      runId: fakes.claimsCalled[0]?.runId, status: "failed", errorMessage: SCHEDULER_STOPPED_RUN_ERROR
    })]);
    // A deploy is not the job's fault.
    expect(fakes.recordOutcomeCalls).toEqual([]);
  });

  test("session creation that outlives the timeout fails the run before the runtime resolves", async () => {
    vi.useFakeTimers();
    try {
      const fakes = createFakeDeps({ dueJobs: [makeFakeJob()] });
      const create = fakes.deps.sessions.create;
      fakes.deps.sessions.create = async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return create(...args);
      };
      const worker = new SchedulerWorker(fakes.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 10, abortSettleGraceMs: 500 });

      const tick = worker.tick();
      await vi.advanceTimersByTimeAsync(50);
      await tick;

      // The session exists, so the run links it; nothing else starts.
      expect(fakes.runSessionsAttached).toEqual([expect.objectContaining({ sessionId: "session-1" })]);
      expect(fakes.resolveRuntimeCalls).toEqual([]);
      expect(fakes.messagesCreated).toEqual([]);
      expect(fakes.jobRunsCompleted).toEqual([expect.objectContaining({
        runId: fakes.claimsCalled[0]?.runId, status: "failed", errorMessage: "Scheduled job timed out after 10ms"
      })]);
      // The turn never started: slow preparation is not the job's fault.
      expect(fakes.recordOutcomeCalls).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a run whose job was deleted starts no turn and writes no outcome event", async () => {
    const warnings: string[] = [];
    const fakes = createFakeDeps({ dueJobs: [makeFakeJob()], attachReturns: false, completeReturnsNull: true });
    fakes.deps.logger.warn = (_payload, message) => {
      warnings.push(message);
    };

    await new SchedulerWorker(fakes.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 }).tick();

    expect(fakes.resolveRuntimeCalls).toEqual([]);
    expect(fakes.runMessageCalls).toEqual([]);
    expect(fakes.jobRunsCompleted).toEqual([expect.objectContaining({ status: "failed", errorMessage: GENERIC_TURN_FAILURE })]);
    expect(warnings).toContain("Scheduled job was deleted during the run; outcome not saved");
    // The sweep can have failed the run, and written its event, before the
    // delete. A second event here would give the run two.
    expect(fakes.auditEvents.filter((e) => e.type.startsWith("scheduler.job."))).toEqual([]);
  });

  test("a turn that fails after shutdown began does not count toward auto-disable", async () => {
    const fakes = createFakeDeps({
      dueJobs: [makeFakeJob()],
      async *runMessageImpl() {
        yield { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" } as BaseEvent;
        // The backend refuses new turns, then closes the runtime of this one.
        worker.refuseNewTurns();
        yield { type: EventType.RUN_ERROR, message: "runtime closed" } as BaseEvent;
      }
    });
    // The turn runs during tick(), after this assignment.
    const worker = new SchedulerWorker(fakes.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000, maxConsecutiveFailures: 1 });

    await worker.tick();

    expect(fakes.jobRunsCompleted).toEqual([expect.objectContaining({ status: "failed" })]);
    expect(fakes.finishCalls).toEqual([expect.objectContaining({ counts: false })]);
    expect(fakes.recordOutcomeCalls).toEqual([]);
    expect(fakes.auditEvents.some((e) => e.type === "scheduler.job.disabled")).toBe(false);
  });

  test("the outcome and the auto-disable use the revision that the claim read", async () => {
    const job = makeFakeJob({ revision: 7 });
    const fakes = createFakeDeps({
      dueJobs: [job],
      runtimeEvents: [[
        { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" } as BaseEvent,
        { type: EventType.RUN_ERROR, message: "boom" } as BaseEvent
      ]]
    });

    await new SchedulerWorker(fakes.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000, maxConsecutiveFailures: 1 }).tick();

    expect(fakes.finishCalls).toEqual([{
      jobId: job.jobId, runId: fakes.claimsCalled[0]?.runId, revision: 7, counts: true, disableAtFailures: 1
    }]);
    expect(fakes.auditEvents.map((e) => e.type)).toEqual(["scheduler.job.run.failed", "scheduler.job.disabled"]);
    expect(fakes.auditEvents[0]).toMatchObject({ payload: { scheduledFor: job.scheduledFor } });
  });

  test("a failure at the limit that disables nothing writes no disable audit event", async () => {
    // A security change paused the job during the run.
    const fakes = createFakeDeps({
      dueJobs: [makeFakeJob()],
      jobOffAtFinish: true,
      runtimeEvents: [[
        { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" } as BaseEvent,
        { type: EventType.RUN_ERROR, message: "boom" } as BaseEvent
      ]]
    });

    await new SchedulerWorker(fakes.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000, maxConsecutiveFailures: 1 }).tick();

    expect(fakes.auditEvents.map((e) => e.type)).toEqual(["scheduler.job.run.failed"]);
  });

  test("a run that the stale-run sweep finished first gets no second outcome event", async () => {
    const warnings: string[] = [];
    const fakes = createFakeDeps({
      dueJobs: [makeFakeJob()],
      finishAlreadyFinished: true,
      runtimeEvents: [[
        { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" } as BaseEvent,
        { type: EventType.RUN_ERROR, message: "boom" } as BaseEvent
      ]]
    });
    fakes.deps.logger.warn = (_payload, message) => {
      warnings.push(message);
    };
    let disabled = false;
    fakes.deps.disableJob = async () => {
      disabled = true;
      return true;
    };

    await new SchedulerWorker(fakes.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000, maxConsecutiveFailures: 1 }).tick();

    expect(fakes.jobRunsCompleted).toHaveLength(1);
    expect(fakes.auditEvents.filter((e) => e.type.startsWith("scheduler.job."))).toEqual([]);
    expect(disabled).toBe(false);
    expect(warnings).toContain("Scheduled job run was already finished, by the stale-run sweep; outcome not saved");
  });

  test.each([
    { status: "skipped", runId: "run-skipped", scheduledFor: "2026-01-01T09:00:00.000Z" },
    { status: "slot_taken", scheduledFor: "2026-01-01T09:00:00.000Z" }
  ] satisfies ClaimJobResult[])("a $status claim starts no run and frees its slot", async (result) => {
    const job = makeFakeJob();
    const fakes = createFakeDeps({ dueJobs: [job], claimReturns: [result, job] });
    const worker = new SchedulerWorker(fakes.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });

    await worker.tick();
    expect(fakes.sessionsCreated).toHaveLength(0);
    // The first claim kept no slot, so the next tick runs the job in the only one.
    await worker.tick();

    expect(fakes.claimsCalled).toHaveLength(2);
    expect(fakes.sessionsCreated).toHaveLength(1);
    expect(fakes.jobRunsCompleted).toEqual([expect.objectContaining({ status: "completed" })]);
    // Not a refused claim, so no pause for a security change.
    expect(fakes.pauseCalls).toEqual([]);
  });
});

describe("SchedulerWorker chat-prompt PII policy", () => {
  function runWithPii(evaluateText: () => Promise<PiiDecision>) {
    const fake = createFakeDeps({ dueJobs: [makeFakeJob({ input: { prompt: "Email jane@example.com" } })] });
    fake.deps.piiProtection = textEvaluation(evaluateText, { mode: "block", revision: 6 });
    fake.deps.piiScanRuns = { create: async () => ({ scanRunId: "scan-1" }) };
    const worker = new SchedulerWorker(fake.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000, maxConsecutiveFailures: 5 });
    return { ...fake, run: () => worker.tick() };
  }
  const finding: PiiFinding = { entityType: "email", value: "jane@example.com", start: 6, end: 22, confidence: "high" };

  test("a blocked prompt fails the run without saving the prompt or calling the model", async () => {
    const { run, runMessageCalls, jobRunsCompleted, messagesCreated, recordOutcomeCalls, auditEvents } = runWithPii(
      async () => ({ action: "block", findings: [finding], blockReason: "email", providerType: null, providerModel: null })
    );
    await run();

    expect(runMessageCalls).toEqual([]);
    expect(jobRunsCompleted[0]).toMatchObject({ status: "failed" });
    expect(jobRunsCompleted[0].errorMessage).toContain("blocked by organization policy (email)");
    expect(messagesCreated.map((m) => m.role)).toEqual(["system"]);
    expect(messagesCreated[0].detail).toMatchObject({ pii: { status: "blocked", modeApplied: "block", policyRevision: 6 } });
    expect(messagesCreated.some((m) => m.content.includes("jane@example.com"))).toBe(false);
    expect(auditEvents.some((e) => e.type === "pii_blocked")).toBe(true);
    // The prompt never changes, so a block counts toward auto-disable.
    expect(recordOutcomeCalls).toEqual([{ tenantId: "test-tenant", jobId: "job-1", succeeded: false }]);
  });

  test("a transformed prompt is saved and sent in its transformed form", async () => {
    const { run, runMessageCalls, messagesCreated, jobRunsCompleted } = runWithPii(async () => ({
      action: "transform", transformedText: "Email [EMAIL]", findings: [finding], providerType: null, providerModel: null
    }));
    await run();

    expect(jobRunsCompleted[0]).toMatchObject({ status: "completed" });
    expect(runMessageCalls[0].prompt).toBe("Email [EMAIL]");
    expect(messagesCreated.find((m) => m.role === "user")?.content).toBe("Email [EMAIL]");
  });

  test("a provider outage fails the run but does not count toward auto-disable", async () => {
    const { run, runMessageCalls, jobRunsCompleted, messagesCreated, recordOutcomeCalls } = runWithPii(async () => {
      throw new PiiProtectionServiceError("pii_provider_unavailable", "down");
    });
    await run();

    expect(runMessageCalls).toEqual([]);
    expect(messagesCreated).toEqual([]);
    expect(jobRunsCompleted[0]).toMatchObject({ status: "failed" });
    expect(jobRunsCompleted[0].errorMessage).toContain("PII protection was unavailable");
    expect(recordOutcomeCalls).toEqual([]);
  });

  test("a permanent PII error counts toward auto-disable", async () => {
    const { run, runMessageCalls, recordOutcomeCalls } = runWithPii(async () => {
      throw new PiiProtectionServiceError("file_too_large", "Prompt is too large to scan.");
    });
    await run();

    expect(runMessageCalls).toEqual([]);
    expect(recordOutcomeCalls).toEqual([{ tenantId: "test-tenant", jobId: "job-1", succeeded: false }]);
  });
});

// A scheduled turn takes the admission of an interactive turn: a session
// execution lease with the running-turn caps, then the daily turn quota.
describe("SchedulerWorker turn admission", () => {
  beforeEach(() => {
    messageIdCounter = 0;
  });

  function withPiiOrder(fake: ReturnType<typeof createFakeDeps>, decision: () => PiiDecision) {
    fake.deps.piiProtection = textEvaluation(async () => {
      fake.order.push("pii");
      return decision();
    }, { mode: "block", revision: 1 });
    fake.deps.piiScanRuns = { create: async () => ({ scanRunId: "scan-1" }) };
  }

  /** Advances the fake clock until `done` is true. */
  async function advanceUntil(done: () => boolean, stepMs = 10, maxSteps = 1_000): Promise<void> {
    for (let step = 0; step < maxSteps && !done(); step += 1) await vi.advanceTimersByTimeAsync(stepMs);
    expect(done()).toBe(true);
  }

  /** Advances the fake clock until `promise` settles, and returns its value. */
  async function settle<T>(promise: Promise<T>): Promise<T> {
    let settled = false;
    const result = promise.finally(() => { settled = true; });
    await advanceUntil(() => settled);
    return result;
  }

  /**
   * A runtime that knows the execution of each session and the checkpoints of
   * each thread. An abort stops only the execution it names, and a purge
   * deletes the thread.
   */
  function trackRuntime(fake: ReturnType<typeof createFakeDeps>) {
    const active = new Map<string, string>();
    const threads = new Map<string, string[]>();
    const createSession = fake.runtimeAdapter.createSession;
    fake.runtimeAdapter.createSession = async (input) => {
      if (input.execution) active.set(input.sessionId, input.execution.executionId);
      threads.set(input.sessionId, ["scheduled turn"]);
      return createSession(input);
    };
    fake.runtimeAdapter.abortSession = async (input) => {
      fake.order.push("abort");
      fake.abortSessionCalls.push(input);
      if (!input.executionId || active.get(input.sessionId) === input.executionId) active.delete(input.sessionId);
    };
    fake.runtimeAdapter.purgeSessionData = async (input) => {
      fake.order.push("purge");
      fake.purgeSessionDataCalls.push(input);
      threads.delete(input.sessionId);
    };
    return {
      active,
      threads,
      startNewerTurn(sessionId: string, executionId: string) {
        active.set(sessionId, executionId);
        threads.get(sessionId)?.push("newer turn");
      }
    };
  }

  test("takes a scheduled lease with the caps before the PII check, and spends the quota once after it", async () => {
    const fake = createFakeDeps({ dueJobs: [makeFakeJob()] });
    withPiiOrder(fake, () => ({ action: "allow", reason: "no_findings" }));
    const worker = new SchedulerWorker(fake.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000, maxConsecutiveFailures: 3 });
    await worker.tick();

    expect(fake.acquireCalls).toEqual([{
      actor: { tenantId: "test-tenant", sessionId: "session-1", userId: "user-1" },
      leaseMs: 30_000,
      caps: { perUser: 5, perTenant: 50 },
      turnContext: "scheduled"
    }]);
    expect(fake.quotaCalls).toEqual([{ userId: "user-1", tenantId: "test-tenant" }]);
    expect(fake.order).toEqual([
      "acquire", "pii", "quota", "createSession", "run", "abort", "release", "complete"
    ]);
    // The runtime and the tool context name the admitted execution.
    const execution = fake.executionsAcquired[0];
    expect(execution.turnContext).toBe("scheduled");
    expect(fake.runtimeSessionsCreated[0]).toMatchObject({ execution });
    expect(fake.toolContextsCreated[0].metadata).toMatchObject({
      executionId: execution.executionId, turnContext: "scheduled"
    });
    expect(fake.abortSessionCalls[0]).toMatchObject({ executionId: execution.executionId });
    expect(fake.purgeSessionDataCalls).toEqual([]);
    expect(fake.releaseCalls).toEqual([execution.executionId]);
    expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "completed" });
  });

  test("a blocked prompt spends no quota and releases the lease", async () => {
    const fake = createFakeDeps({ dueJobs: [makeFakeJob()] });
    withPiiOrder(fake, () => ({
      action: "block", blockReason: "email", providerType: null, providerModel: null,
      findings: [{ entityType: "email", value: "a@b.c", start: 0, end: 5, confidence: "high" }]
    }));
    const worker = new SchedulerWorker(fake.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });
    await worker.tick();

    expect(fake.quotaCalls).toEqual([]);
    expect(fake.runMessageCalls).toEqual([]);
    expect(fake.releaseCalls).toEqual(["execution-1"]);
    expect(fake.order.indexOf("release")).toBeLessThan(fake.order.indexOf("complete"));
  });

  test("a running-turn cap refuses the run before the PII check, with a safe message and no auto-disable count", async () => {
    const fake = createFakeDeps({
      dueJobs: [makeFakeJob()],
      acquireImpl: async () => { throw new SessionExecutionError("running_turn_limit", 429); }
    });
    withPiiOrder(fake, () => ({ action: "allow", reason: "no_findings" }));
    const worker = new SchedulerWorker(fake.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000, maxConsecutiveFailures: 1 });
    await worker.tick();

    expect(fake.order).not.toContain("pii");
    expect(fake.quotaCalls).toEqual([]);
    expect(fake.messagesCreated).toEqual([]);
    expect(fake.runtimeSessionsCreated).toEqual([]);
    expect(fake.runMessageCalls).toEqual([]);
    // Nothing was acquired, so nothing is released or reclaimed.
    expect(fake.releaseCalls).toEqual([]);
    expect(fake.abortSessionCalls).toEqual([]);
    expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: RUNNING_TURN_LIMIT_RUN_ERROR });
    expect(fake.recordOutcomeCalls).toEqual([]);
    expect(fake.auditEvents).not.toContainEqual(expect.objectContaining({ type: "scheduler.job.disabled" }));
  });

  test("another admission error fails the run with its safe message and counts toward auto-disable", async () => {
    const fake = createFakeDeps({
      dueJobs: [makeFakeJob()],
      acquireImpl: async () => { throw new SessionExecutionError("session_unavailable", 404); }
    });
    const worker = new SchedulerWorker(fake.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });
    await worker.tick();

    expect(fake.runtimeSessionsCreated).toEqual([]);
    expect(fake.jobRunsCompleted[0]).toMatchObject({
      status: "failed", errorMessage: "This session is unavailable for execution."
    });
    expect(fake.recordOutcomeCalls).toEqual([{ tenantId: "test-tenant", jobId: "job-1", succeeded: false }]);
  });

  test("a used-up daily quota refuses the run without the model or the messages, and releases the lease", async () => {
    const fake = createFakeDeps({
      dueJobs: [makeFakeJob()],
      quotaImpl: async () => ({
        error: "limit_exceeded", limitType: "usage_quota", resource: "message_turn", scope: "user", limit: 200,
        retryAfterMs: 1_000, resetAt: new Date().toISOString(), message: "Daily turn quota exceeded"
      } as LimitExceededErrorPayload)
    });
    const worker = new SchedulerWorker(fake.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000, maxConsecutiveFailures: 1 });
    await worker.tick();

    expect(fake.quotaCalls).toHaveLength(1);
    expect(fake.messagesCreated).toEqual([]);
    expect(fake.runtimeSessionsCreated).toEqual([]);
    expect(fake.runMessageCalls).toEqual([]);
    expect(fake.releaseCalls).toEqual(["execution-1"]);
    expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: TURN_QUOTA_RUN_ERROR });
    expect(fake.recordOutcomeCalls).toEqual([]);
  });

  test("a limit store outage refuses the run with a safe message and no auto-disable count", async () => {
    const fake = createFakeDeps({
      dueJobs: [makeFakeJob()],
      quotaImpl: async () => { throw new RequestLimitsUnavailableError(new Error("redis://internal:6379 refused")); }
    });
    const worker = new SchedulerWorker(fake.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000, maxConsecutiveFailures: 1 });
    await worker.tick();

    expect(fake.runMessageCalls).toEqual([]);
    expect(fake.releaseCalls).toEqual(["execution-1"]);
    expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: TURN_LIMITS_UNAVAILABLE_RUN_ERROR });
    expect(fake.jobRunsCompleted[0].errorMessage).not.toContain("redis");
    expect(fake.recordOutcomeCalls).toEqual([]);
  });

  test("releases the lease when the runtime session cannot start, after the cleanup", async () => {
    const fake = createFakeDeps({ dueJobs: [makeFakeJob()] });
    fake.runtimeAdapter.createSession = async () => { throw new Error("runtime down"); };
    const worker = new SchedulerWorker(fake.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });
    await worker.tick();

    expect(fake.releaseCalls).toEqual(["execution-1"]);
    expect(fake.order.slice(-3)).toEqual(["abort", "release", "complete"]);
    expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed" });
  });

  test("releases the lease when the PII provider is down", async () => {
    const fake = createFakeDeps({ dueJobs: [makeFakeJob()] });
    fake.deps.piiProtection = textEvaluation(async () => {
      throw new PiiProtectionServiceError("pii_provider_unavailable", "down");
    });
    const worker = new SchedulerWorker(fake.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });
    await worker.tick();

    expect(fake.quotaCalls).toEqual([]);
    expect(fake.releaseCalls).toEqual(["execution-1"]);
  });

  test("a lost lease stops the turn of its execution and leaves the thread", async () => {
    vi.useFakeTimers();
    try {
      let unblock!: () => void;
      const blocked = new Promise<void>((resolve) => { unblock = resolve; });
      const fake = createFakeDeps({
        dueJobs: [makeFakeJob()],
        heartbeatImpl: async () => false,
        runMessageImpl: async function* () {
          yield { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" } as BaseEvent;
          await blocked;
          yield { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "resp-1", result: AGUI_INTERRUPTED_RESULT } as BaseEvent;
        }
      });
      fake.turnAdmission.heartbeatMs = 5;
      fake.runtimeAdapter.abortSession = async (input) => {
        fake.order.push("abort");
        fake.abortSessionCalls.push(input);
        unblock();
      };
      const worker = new SchedulerWorker(fake.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });
      await settle(worker.tick());

      expect(fake.abortSessionCalls[0]).toEqual({
        tenantId: "test-tenant", sessionId: "session-1", userId: "user-1", executionId: "execution-1"
      });
      // Another turn can use the session now, so the job does not delete its thread.
      expect(fake.purgeSessionDataCalls).toEqual([]);
      expect(fake.releaseCalls).toEqual(["execution-1"]);
      expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("a lease that a security change stopped ends the turn with that reason", async () => {
    vi.useFakeTimers();
    try {
      let unblock!: () => void;
      const blocked = new Promise<void>((resolve) => { unblock = resolve; });
      const fake = createFakeDeps({
        dueJobs: [makeFakeJob()],
        heartbeatImpl: async () => false,
        stoppedBySecurityChange: true,
        runMessageImpl: async function* () {
          yield { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" } as BaseEvent;
          await blocked;
          yield { type: EventType.RUN_ERROR, message: "aborted" } as BaseEvent;
        }
      });
      fake.turnAdmission.heartbeatMs = 5;
      fake.runtimeAdapter.abortSession = async (input) => {
        fake.abortSessionCalls.push(input);
        unblock();
      };
      const worker = new SchedulerWorker(fake.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });
      await settle(worker.tick());

      expect(fake.abortSessionCalls[0]).toMatchObject({ executionId: "execution-1", reason: "security_change" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("a turn that does not settle after the abort grace keeps its lease unrenewed until it ends", async () => {
    vi.useFakeTimers();
    try {
      let unblock!: () => void;
      const blocked = new Promise<void>((resolve) => { unblock = resolve; });
      const fake = createFakeDeps({
        dueJobs: [makeFakeJob()],
        runMessageImpl: async function* () {
          yield { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" } as BaseEvent;
          // The runtime ignores the abort.
          await blocked;
          yield { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "resp-1" } as BaseEvent;
        }
      });
      fake.turnAdmission.heartbeatMs = 10;
      fake.runtimeAdapter.abortSession = async (input) => { fake.abortSessionCalls.push(input); };
      const worker = new SchedulerWorker(fake.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 100, abortSettleGraceMs: 50 });

      // The tick returns after the grace, and the slot is free.
      await settle(worker.tick());
      // The old work can still write to the thread, so the lease is not released.
      expect(fake.releaseCalls).toEqual([]);
      const renewals = fake.heartbeatCalls.length;
      expect(renewals).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(1_000);
      // The heartbeat stopped: the lease ends at its expiry.
      expect(fake.heartbeatCalls).toHaveLength(renewals);

      unblock();
      expect(await settle(worker.drain(1_000))).toBe(true);
      expect(fake.heartbeatCalls).toHaveLength(renewals);
      expect(fake.purgeSessionDataCalls).toEqual([]);
      expect(fake.releaseCalls).toEqual(["execution-1"]);
      expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: "Scheduled job timed out after 100ms" });
    } finally {
      vi.useRealTimers();
    }
  });

  // abortSession waits for the runtime disposal (MCP close, sandbox kill),
  // which has no bound of its own. The grace must bound it.
  test("a watchdog abort that never settles cannot hold the slot, the lease or a newer turn", async () => {
    vi.useFakeTimers();
    try {
      const first = makeFakeJob();
      const second = makeFakeJob({ jobId: "job-2" });
      const dueJobs = [first];
      let unblock!: () => void;
      const blocked = new Promise<void>((resolve) => { unblock = resolve; });
      let turns = 0;
      const fake = createFakeDeps({
        dueJobs,
        claimReturns: [first, second],
        runMessageImpl: async function* () {
          turns += 1;
          if (turns === 1) {
            yield { type: EventType.RUN_STARTED, threadId: "session-1", runId: "resp-1" } as BaseEvent;
            // The runtime ignores the abort.
            await blocked;
          }
          yield { type: EventType.RUN_FINISHED, threadId: "session-x", runId: "resp-x" } as BaseEvent;
        }
      });
      const runtime = trackRuntime(fake);
      // The first abort is the watchdog's, and its disposal never ends.
      let aborts = 0;
      const abort = fake.runtimeAdapter.abortSession;
      fake.runtimeAdapter.abortSession = async (input) => {
        aborts += 1;
        if (aborts === 1) {
          fake.abortSessionCalls.push(input);
          await new Promise<void>(() => {});
        }
        await abort(input);
      };
      fake.turnAdmission.heartbeatMs = 10;
      const worker = new SchedulerWorker(fake.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 100, abortSettleGraceMs: 50 });

      const tick = worker.tick();
      let tickDone = false;
      void tick.then(() => { tickDone = true; });
      await vi.advanceTimersByTimeAsync(100);
      expect(fake.abortSessionCalls).toEqual([{
        tenantId: first.tenantId, sessionId: "session-1", userId: first.userId, executionId: "execution-1"
      }]);
      await vi.advanceTimersByTimeAsync(50);
      // The tick returned at the end of the grace, although the abort hangs.
      expect(tickDone).toBe(true);
      await tick;
      const renewals = fake.heartbeatCalls.length;
      expect(renewals).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fake.heartbeatCalls).toHaveLength(renewals);
      expect(fake.releaseCalls).toEqual([]);
      // drain() waits for the hung abort until its budget ends.
      expect(await settle(worker.drain(100))).toBe(false);

      // The slot is free: the next job runs to its end.
      dueJobs.splice(0, 1, second);
      await settle(worker.tick());
      expect(fake.jobRunsCompleted).toEqual([expect.objectContaining({ status: "completed" })]);

      // The lease of the first job expired, and the owner started a new turn
      // on its session, which wrote checkpoints.
      runtime.startNewerTurn("session-1", "execution-newer");
      unblock();
      await advanceUntil(() => fake.jobRunsCompleted.length === 2);

      // The late cleanup touches only its own execution.
      expect(runtime.threads.get("session-1")).toEqual(["scheduled turn", "newer turn"]);
      expect(runtime.active.get("session-1")).toBe("execution-newer");
      expect(fake.abortSessionCalls.filter((call) => call.sessionId === "session-1")
        .every((call) => call.executionId === "execution-1")).toBe(true);
      expect(fake.purgeSessionDataCalls).toEqual([]);
      expect(fake.heartbeatCalls.filter((id) => id === "execution-1")).toHaveLength(renewals);
      expect(fake.jobRunsCompleted[1]).toMatchObject({ status: "failed", errorMessage: "Scheduled job timed out after 100ms" });
    } finally {
      vi.useRealTimers();
    }
  });

  test.each(["before", "after"] as const)(
    "a lease that admission takes %s the end of the abort grace is released at once, with no heartbeat",
    async (when) => {
      vi.useFakeTimers();
      try {
        let admit!: () => void;
        const admitted = new Promise<void>((resolve) => { admit = resolve; });
        const fake = createFakeDeps({
          dueJobs: [makeFakeJob()],
          acquireImpl: async (actor) => {
            await admitted;
            return {
              ...actor, executionId: "execution-late", projectId: null, ownerId: "scheduler-replica",
              expiresAt: new Date(Date.now() + 30_000).toISOString(), turnContext: "scheduled"
            };
          }
        });
        fake.turnAdmission.heartbeatMs = 10;
        const worker = new SchedulerWorker(fake.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 100, abortSettleGraceMs: 50 });

        const tick = worker.tick();
        let tickDone = false;
        void tick.then(() => { tickDone = true; });
        // The watchdog fires while the acquire waits, so it has no execution to abort.
        await vi.advanceTimersByTimeAsync(when === "before" ? 120 : 150);
        expect(tickDone).toBe(when === "after");
        expect(fake.abortSessionCalls).toEqual([]);

        admit();
        await advanceUntil(() => fake.jobRunsCompleted.length === 1);
        await tick;
        await vi.advanceTimersByTimeAsync(1_000);

        expect(fake.heartbeatCalls).toEqual([]);
        expect(fake.releaseCalls).toEqual(["execution-late"]);
        expect(fake.acquireCalls).toHaveLength(1);
        expect(fake.messagesCreated).toEqual([]);
        expect(fake.quotaCalls).toEqual([]);
        expect(fake.runtimeSessionsCreated).toEqual([]);
        expect(fake.runMessageCalls).toEqual([]);
        expect(fake.abortSessionCalls.every((call) => call.executionId === "execution-late")).toBe(true);
        expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: "Scheduled job timed out after 100ms" });
        expect(await worker.drain(0)).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  // The cleanup used to check the lease, then delete the thread. Nothing held
  // the lease between the two: the owner could stop the turn and start a new
  // one on another replica, and the delete then removed its checkpoints.
  test("a Stop and a new turn during cleanup keep the checkpoints and the runtime of the new turn", async () => {
    const fake = createFakeDeps({ dueJobs: [makeFakeJob()] });
    const runtime = trackRuntime(fake);
    // Pause where the old cleanup deleted the thread, and before the release.
    let reachCleanup!: () => void;
    const cleanupReached = new Promise<void>((resolve) => { reachCleanup = resolve; });
    let resume!: () => void;
    const resumed = new Promise<void>((resolve) => { resume = resolve; });
    const purge = fake.runtimeAdapter.purgeSessionData;
    fake.runtimeAdapter.purgeSessionData = async (input) => {
      reachCleanup();
      await resumed;
      await purge(input);
    };
    const release = fake.turnAdmission.executions.release;
    fake.turnAdmission.executions.release = async (execution) => {
      reachCleanup();
      await resumed;
      await release(execution);
    };
    const worker = new SchedulerWorker(fake.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000 });

    const tick = worker.tick();
    await cleanupReached;
    // The owner stops the scheduled turn and starts a new one on replica B.
    expect(runtime.active.has("session-1")).toBe(false);
    runtime.startNewerTurn("session-1", "execution-newer");
    resume();
    await tick;

    expect(runtime.threads.get("session-1")).toEqual(["scheduled turn", "newer turn"]);
    expect(runtime.active.get("session-1")).toBe("execution-newer");
    expect(fake.purgeSessionDataCalls).toEqual([]);
    expect(fake.abortSessionCalls).toEqual([expect.objectContaining({ sessionId: "session-1", executionId: "execution-1" })]);
    expect(fake.releaseCalls).toEqual(["execution-1"]);
    expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "completed" });
  });
});

// A job runs as its owner. After a security change of the owner's local
// account (password change, sign out everywhere), a job that the old session
// saved must not run: the claim refuses it, and the worker checks again
// before the runtime loads the owner's tools and before the turn starts.
describe("SchedulerWorker owner security changes", () => {
  beforeEach(() => {
    messageIdCounter = 0;
  });

  test("a claim refused after an owner security change pauses the job and audits it, without a run", async () => {
    const { deps, pauseCalls, auditEvents, sessionsCreated, jobRunsCreated } = createFakeDeps({
      dueJobs: [makeFakeJob({ ownerSecurityVersion: 1 })],
      claimReturns: [null],
      pauseReturns: true
    });
    await new SchedulerWorker(deps, { maxConcurrentJobs: 5, jobTimeoutMs: 60_000 }).tick();

    expect(pauseCalls).toEqual([{ tenantId: "test-tenant", jobId: "job-1" }]);
    expect(auditEvents).toEqual([expect.objectContaining({
      userId: "user-1",
      type: "scheduler.job.disabled",
      payload: { jobId: "job-1", reason: "security_change", disabled: true }
    })]);
    expect(sessionsCreated).toEqual([]);
    expect(jobRunsCreated).toEqual([]);
  });

  test("a claim lost to another worker pauses nothing and writes no audit event", async () => {
    const { deps, pauseCalls, auditEvents } = createFakeDeps({
      dueJobs: [makeFakeJob()],
      claimReturns: [null],
      pauseReturns: false
    });
    await new SchedulerWorker(deps, { maxConcurrentJobs: 5, jobTimeoutMs: 60_000 }).tick();

    expect(pauseCalls).toHaveLength(1);
    expect(auditEvents).toEqual([]);
  });

  test("a security change after the claim refuses the run before the runtime starts", async () => {
    const { deps, runtimeSessionsCreated, runMessageCalls, jobRunsCompleted, recordOutcomeCalls, pauseCalls, auditEvents } =
      createFakeDeps({
        dueJobs: [makeFakeJob({ ownerSecurityVersion: 1 })],
        ownerSecurityVersion: () => 2,
        pauseReturns: true
      });
    await new SchedulerWorker(deps, { maxConcurrentJobs: 5, jobTimeoutMs: 60_000, maxConsecutiveFailures: 1 }).tick();

    expect(runtimeSessionsCreated).toEqual([]);
    expect(runMessageCalls).toEqual([]);
    expect(jobRunsCompleted).toEqual([expect.objectContaining({
      status: "failed", errorMessage: OWNER_SECURITY_CHANGED_RUN_ERROR
    })]);
    expect(pauseCalls).toEqual([{ tenantId: "test-tenant", jobId: "job-1" }]);
    expect(auditEvents.map((event) => [event.type, event.payload.reason])).toEqual([
      ["scheduler.job.disabled", "security_change"],
      ["scheduler.job.run.failed", undefined]
    ]);
    // The job is paused, so the refused run does not count toward auto-disable.
    expect(recordOutcomeCalls).toEqual([]);
  });

  test("a security change while the runtime session starts refuses the turn", async () => {
    let reads = 0;
    const { deps, runtimeSessionsCreated, runMessageCalls, jobRunsCompleted } = createFakeDeps({
      dueJobs: [makeFakeJob({ ownerSecurityVersion: 1 })],
      ownerSecurityVersion: () => (reads++ === 0 ? 1 : 2),
      pauseReturns: true
    });
    await new SchedulerWorker(deps, { maxConcurrentJobs: 5, jobTimeoutMs: 60_000 }).tick();

    expect(runtimeSessionsCreated).toHaveLength(1);
    expect(runMessageCalls).toEqual([]);
    expect(jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: OWNER_SECURITY_CHANGED_RUN_ERROR });
  });

  test("a WorkOS owner and a local owner with an unchanged version run the job", async () => {
    for (const version of [null, 3]) {
      const { deps, runMessageCalls, jobRunsCompleted, ownerVersionReads, pauseCalls } = createFakeDeps({
        dueJobs: [makeFakeJob({ ownerSecurityVersion: version })],
        ownerSecurityVersion: () => version
      });
      await new SchedulerWorker(deps, { maxConcurrentJobs: 5, jobTimeoutMs: 60_000 }).tick();

      expect(runMessageCalls).toHaveLength(1);
      expect(jobRunsCompleted[0]).toMatchObject({ status: "completed" });
      expect(ownerVersionReads).toEqual([
        { tenantId: "test-tenant", userId: "user-1" },
        { tenantId: "test-tenant", userId: "user-1" }
      ]);
      expect(pauseCalls).toEqual([]);
    }
  });
});

// Each tick starts the retention cleanups in the background. What counts as
// expired is the stores' job; the worker must hand them the right storage,
// report what they removed, contain a failure, and never run two at once.
describe("SchedulerWorker retention cleanup", () => {
  type CleanupCase = {
    name: string;
    wire: (deps: SchedulerWorkerDeps, cleanupExpired: ReturnType<typeof vi.fn>, storage: { delete: () => Promise<void> } | undefined) => void;
    removed: Record<string, number>;
    nothing: Record<string, number>;
    logged: string;
    failed: string;
  };
  const cases: CleanupCase[] = [
    {
      name: "session Trash",
      wire: (deps, cleanupExpired, storage) => {
        deps.sessionTrash = { cleanupExpired } as unknown as SchedulerWorkerDeps["sessionTrash"];
        deps.sessionStorage = storage;
      },
      removed: { deletedSessions: 2, deletedObjects: 3, purgedRuntimes: 1 },
      nothing: { deletedSessions: 0, deletedObjects: 0, purgedRuntimes: 0 },
      logged: "Expired session Trash cleaned up",
      failed: "Expired session Trash cleanup failed; will retry"
    },
    {
      name: "scheduled sessions",
      wire: (deps, cleanupExpired, storage) => {
        deps.scheduledSessions = { cleanupExpiredScheduled: cleanupExpired } as unknown as SchedulerWorkerDeps["scheduledSessions"];
        deps.sessionStorage = storage;
      },
      removed: { deletedSessions: 6, deletedObjects: 2, purgedRuntimes: 6 },
      nothing: { deletedSessions: 0, deletedObjects: 0, purgedRuntimes: 0 },
      logged: "Expired scheduled sessions cleaned up",
      failed: "Expired scheduled session cleanup failed; will retry"
    },
    {
      name: "project files",
      wire: (deps, cleanupExpired, storage) => {
        deps.projectFiles = { cleanupExpired } as unknown as SchedulerWorkerDeps["projectFiles"];
        deps.projectFileStorage = storage;
      },
      removed: { deletedFiles: 4, deletedObjects: 5 },
      nothing: { deletedFiles: 0, deletedObjects: 0 },
      logged: "Expired project files cleaned up",
      failed: "Expired project file cleanup failed; will retry"
    }
  ];

  function setup(
    cleanupCase: CleanupCase,
    cleanupExpired: ReturnType<typeof vi.fn>,
    withStorage = true,
    options: Partial<SchedulerWorkerOptions> = { scheduledSessionRetentionDays: 30 }
  ) {
    const fake = createFakeDeps({ dueJobs: [] });
    const logger = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    fake.deps.logger = logger;
    const storage = withStorage ? { delete: async () => undefined } : undefined;
    cleanupCase.wire(fake.deps, cleanupExpired, storage);
    const worker = new SchedulerWorker(fake.deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000, ...options });
    return { worker, logger, storage, fake };
  }
  const scheduledCase = cases.find(({ name }) => name === "scheduled sessions")!;

  test.each(cases)("hands the storage to the $name cleanup and logs what it removed", async (cleanupCase) => {
    const cleanupExpired = vi.fn(async (_storage: unknown, _options?: unknown) => cleanupCase.removed);
    const { worker, logger, storage } = setup(cleanupCase, cleanupExpired);

    await worker.tick();

    await vi.waitFor(() => expect(logger.info).toHaveBeenCalledWith(cleanupCase.removed, cleanupCase.logged));
    expect(cleanupExpired.mock.calls[0]![0]).toBe(storage);
  });

  test.each(cases)("logs nothing when the $name cleanup removed nothing", async (cleanupCase) => {
    const cleanupExpired = vi.fn(async () => cleanupCase.nothing);
    const { worker, logger } = setup(cleanupCase, cleanupExpired);

    await worker.tick();

    await vi.waitFor(() => expect(cleanupExpired).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setImmediate(resolve));
    expect(logger.info).not.toHaveBeenCalled();
  });

  test.each(cases)("contains a failed $name cleanup and retries it on the next tick", async (cleanupCase) => {
    const cleanupExpired = vi.fn()
      .mockRejectedValueOnce(new Error("storage down"))
      .mockResolvedValueOnce(cleanupCase.removed);
    const { worker, logger } = setup(cleanupCase, cleanupExpired);

    await expect(worker.tick()).resolves.toBeUndefined();
    await vi.waitFor(() => expect(logger.error).toHaveBeenCalledWith({ error: expect.any(Error) }, cleanupCase.failed));

    await worker.tick();
    await vi.waitFor(() => expect(logger.info).toHaveBeenCalledWith(cleanupCase.removed, cleanupCase.logged));
    expect(cleanupExpired).toHaveBeenCalledTimes(2);
  });

  test.each(cases)("does not start a second $name cleanup while one runs", async (cleanupCase) => {
    let finish!: () => void;
    const cleanupExpired = vi.fn()
      .mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve(cleanupCase.nothing); }))
      .mockResolvedValue(cleanupCase.nothing);
    const { worker } = setup(cleanupCase, cleanupExpired);

    await worker.tick();
    await worker.tick();
    expect(cleanupExpired).toHaveBeenCalledTimes(1);

    finish();
    // Once the first cleanup settles, the next tick may start another.
    await vi.waitFor(async () => {
      await worker.tick();
      expect(cleanupExpired).toHaveBeenCalledTimes(2);
    });
  });

  test.each(cases)("skips the $name cleanup when its storage is not wired", async (cleanupCase) => {
    const cleanupExpired = vi.fn(async () => cleanupCase.removed);
    const { worker } = setup(cleanupCase, cleanupExpired, false);

    await worker.tick();
    await new Promise((resolve) => setImmediate(resolve));

    expect(cleanupExpired).not.toHaveBeenCalled();
  });

  test("lets the session Trash cleanup purge a runtime through the runtime adapter", async () => {
    const target = { tenantId: "tenant-a", sessionId: "session-1", userId: "user-1" };
    const cleanupExpired = vi.fn(async (_storage: unknown, options: { purgeRuntime: (input: typeof target) => Promise<void> }) => {
      await options.purgeRuntime(target);
      return cases[0]!.removed;
    });
    const { worker, fake } = setup(cases[0]!, cleanupExpired);

    await worker.tick();

    await vi.waitFor(() => expect(fake.purgeSessionDataCalls).toEqual([target]));
  });

  // Purge takes the sandbox that a trashed row still names and kills it through the
  // runtime adapter. A kill that throws is logged: the row is gone, and nothing tries again.
  test("lets the session Trash cleanup kill a released sandbox through the runtime adapter", async () => {
    const released = { tenantId: "tenant-a", sessionId: "session-1", sandboxId: "sandbox-one" };
    type Options = { destroySandbox: (input: typeof released) => Promise<void> };
    const cleanupExpired = vi.fn(async (_storage: unknown, options: Options) => {
      await options.destroySandbox(released);
      await options.destroySandbox(released);
      return cases[0]!.removed;
    });
    const { worker, fake, logger } = setup(cases[0]!, cleanupExpired);
    const failure = new Error("unexpected");
    const destroySandbox = vi.fn(async (_input: typeof released) => "killed" as const)
      .mockRejectedValueOnce(failure);
    fake.deps.runtimeAdapter.destroySandbox = destroySandbox;

    await worker.tick();

    await vi.waitFor(() => expect(logger.info).toHaveBeenCalledWith(cases[0]!.removed, cases[0]!.logged));
    expect(destroySandbox.mock.calls).toEqual([[released], [released]]);
    expect(logger.error).toHaveBeenCalledWith(
      { error: failure, sessionId: "session-1", sandboxId: "sandbox-one" },
      "Failed to kill the sandbox of a purged session; it runs until the provider expires it");
  });

  test("gives the scheduled session cleanup its window and the runtime adapter", async () => {
    const target = { tenantId: "tenant-a", sessionId: "scheduled-1", userId: "user-1" };
    const released = { tenantId: "tenant-a", sessionId: "scheduled-1", sandboxId: "sandbox-two" };
    type Options = {
      retentionDays: number;
      purgeRuntime: (input: typeof target) => Promise<void>;
      destroySandbox: (input: typeof released) => Promise<void>;
    };
    const cleanupExpired = vi.fn(async (_storage: unknown, options: Options) => {
      await options.purgeRuntime(target);
      await options.destroySandbox(released);
      return scheduledCase.removed;
    });
    const { worker, fake, logger } = setup(scheduledCase, cleanupExpired, true, { scheduledSessionRetentionDays: 45 });
    const destroySandbox = vi.fn(async (_input: typeof released) => "killed" as const);
    fake.deps.runtimeAdapter.destroySandbox = destroySandbox;

    await worker.tick();

    await vi.waitFor(() => expect(logger.info).toHaveBeenCalledWith(scheduledCase.removed, scheduledCase.logged));
    expect(cleanupExpired.mock.calls[0]![1]).toMatchObject({ retentionDays: 45 });
    expect(fake.purgeSessionDataCalls).toEqual([target]);
    expect(destroySandbox.mock.calls).toEqual([[released]]);
  });

  test("skips the scheduled session cleanup when no retention window is set", async () => {
    const cleanupExpired = vi.fn(async () => scheduledCase.removed);
    const { worker } = setup(scheduledCase, cleanupExpired, true, {});

    await worker.tick();
    await new Promise((resolve) => setImmediate(resolve));

    expect(cleanupExpired).not.toHaveBeenCalled();
  });

  test("runs the scheduled session cleanup when the cron half is off", async () => {
    const cleanupExpired = vi.fn(async () => scheduledCase.nothing);
    const { worker, fake } = setup(scheduledCase, cleanupExpired, true,
      { schedulingEnabled: false, scheduledSessionRetentionDays: 30 });
    const listDueJobs = vi.fn(fake.deps.settings.listDueJobs);
    fake.deps.settings.listDueJobs = listDueJobs;

    await worker.tick();

    await vi.waitFor(() => expect(cleanupExpired).toHaveBeenCalledTimes(1));
    expect(listDueJobs).not.toHaveBeenCalled();
  });
});

describe("SchedulerWorker dataset snapshot retention", () => {
  function setup(releaseExpired: ReturnType<typeof vi.fn>, options: Partial<SchedulerWorkerOptions> = { datasetSnapshotRetentionDays: 45 }) {
    const { deps } = createFakeDeps({ dueJobs: [] });
    const logger = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    deps.logger = logger;
    deps.datasetSnapshots = { releaseExpired } as unknown as SchedulerWorkerDeps["datasetSnapshots"];
    const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, jobTimeoutMs: 60_000, schedulingEnabled: false, ...options });
    const tick = async () => {
      await worker.tick();
      await worker.drain(1_000);
    };
    return { logger, tick };
  }

  test("runs on each tick while snapshots expire or a pass fails, then once an hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const releaseExpired = vi.fn()
        .mockResolvedValueOnce({ releasedSnapshots: 100 })
        .mockRejectedValueOnce(new Error("database down"))
        .mockResolvedValue({ releasedSnapshots: 0 });
      const { logger, tick } = setup(releaseExpired);

      await tick();
      expect(releaseExpired).toHaveBeenCalledWith(45);
      expect(logger.info).toHaveBeenCalledWith({ releasedSnapshots: 100 }, "Expired dataset snapshots released");
      await tick();
      expect(logger.error).toHaveBeenCalledWith({ error: expect.any(Error) }, "Expired dataset snapshot cleanup failed; will retry");
      await tick();
      expect(releaseExpired).toHaveBeenCalledTimes(3);

      await tick();
      expect(releaseExpired).toHaveBeenCalledTimes(3);
      vi.setSystemTime(Date.now() + 60 * 60_000);
      await tick();
      expect(releaseExpired).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  test("does nothing without a retention window", async () => {
    const releaseExpired = vi.fn();
    await setup(releaseExpired, {}).tick();
    expect(releaseExpired).not.toHaveBeenCalled();
  });
});

describe("SchedulerWorker PII claim interval", () => {
  test("a started worker claims PII jobs every two seconds without its tick, logs a failing claim once a minute, and stops", async () => {
    vi.useFakeTimers();
    try {
      const { deps } = createFakeDeps({ dueJobs: [] });
      const logger = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
      deps.logger = logger;
      const claims: number[] = [];
      let failing = false;
      const sweeps = vi.fn(async () => 0);
      deps.piiScanJobs = {
        listStalledUploads: async () => [],
        recoverStalledUpload: async () => "skipped" as const,
        sweepStaleClaims: sweeps,
        listUnfinishedFailures: async () => [],
        async claimDueJobs(limit: number) {
          claims.push(limit);
          if (failing) throw new Error("database unavailable");
          return [];
        }
      };
      deps.piiScanJobHandler = { async finishFailedJob() {}, async execute() {} };
      const worker = new SchedulerWorker(deps, { maxConcurrentJobs: 1, maxConcurrentPiiJobs: 2, jobTimeoutMs: 60_000 });
      worker.start(10 * 60_000);

      await vi.advanceTimersByTimeAsync(PII_CLAIM_INTERVAL_MS);
      expect(claims).toEqual([2]);
      // The interval only claims; recovery stays on the tick.
      expect(sweeps).not.toHaveBeenCalled();

      failing = true;
      await vi.advanceTimersByTimeAsync(PII_CLAIM_INTERVAL_MS * 10);
      expect(claims).toHaveLength(11);
      expect(logger.error.mock.calls.filter(([, message]) => message === "SchedulerWorker failed to claim PII scan jobs"))
        .toHaveLength(1);

      worker.stop();
      await vi.advanceTimersByTimeAsync(PII_CLAIM_INTERVAL_MS * 5);
      expect(claims).toHaveLength(11);
    } finally {
      vi.useRealTimers();
    }
  });
});

// A job with a project runs in a chat of that project, as its creator and with
// the creator's current project access (docs/architecture/runtime.md#project-schedules).
describe("SchedulerWorker project schedules", () => {
  const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
  const options: SchedulerWorkerOptions = { maxConcurrentJobs: 1, jobTimeoutMs: 60_000, maxConsecutiveFailures: 3 };
  const QUOTA_REFUSAL: LimitExceededErrorPayload = {
    error: "limit_exceeded", limitType: "usage_quota", resource: "message_turn", scope: "user", limit: 200,
    retryAfterMs: 1_000, resetAt: "2026-01-02T00:00:00.000Z", message: "Daily turn quota exceeded"
  };
  const projectJob = (overrides: Partial<ClaimedScheduledJob> = {}) =>
    makeFakeJob({ projectId: PROJECT_ID, revision: 4, ...overrides });

  beforeEach(() => {
    messageIdCounter = 0;
  });

  test("an allowed run uses a chat of the project, the creator's identity and the project's settings", async () => {
    const fake = createFakeDeps({
      dueJobs: [projectJob()],
      project: { readable: { instructions: "Write in French.", approvalMode: "manual", agentFileMode: "read-write" } }
    });
    await new SchedulerWorker(fake.deps, options).tick();

    // No personal chat: the run's chat is in the project, with the scheduled purpose.
    expect(fake.sessionsCreated).toEqual([]);
    expect(fake.projectSessionsCreated).toEqual([
      { userId: "user-1", projectId: PROJECT_ID, sessionName: "[Scheduled] Daily report", purpose: "scheduled" }
    ]);
    expect(fake.runSessionsAttached).toEqual([
      { tenantId: "test-tenant", runId: expect.any(String), sessionId: "project-session-1" }
    ]);
    // The lease is the creator's, for the project chat. It checks the project access under the project lock.
    expect(fake.acquireCalls[0]).toMatchObject({
      actor: { tenantId: "test-tenant", sessionId: "project-session-1", userId: "user-1" },
      turnContext: "scheduled"
    });
    // The creator is the author of the prompt and of the reply.
    expect(fake.messagesCreated.map((m) => [m.role, m.userId, m.sessionId])).toEqual([
      ["user", "user-1", "project-session-1"],
      ["assistant", "user-1", "project-session-1"]
    ]);
    const instructions = { projectId: PROJECT_ID, revision: 3, instructions: "Write in French." };
    expect(fake.messagesCreated[1]!.detail).toEqual({ projectInstructions: instructions });
    // The project file tools get the project, its agent file mode and a snapshot with no selected file.
    expect(fake.projectSnapshotCalls).toEqual([
      { actor: { tenantId: "test-tenant", userId: "user-1", projectId: PROJECT_ID }, selected: [] }
    ]);
    expect(fake.toolContextsCreated[0]!.metadata).toMatchObject({
      turnContext: "scheduled",
      projectContext: {
        projectId: PROJECT_ID,
        agentFileMode: "read-write",
        snapshot: { projectId: PROJECT_ID, files: [], truncated: false }
      }
    });
    // An unattended turn: the runtime denies each call that the project's approval mode gates.
    expect(fake.runMessageCalls).toEqual([expect.objectContaining({
      sessionId: "project-session-1",
      turnContext: "scheduled",
      projectApprovalMode: "manual",
      projectInstructions: instructions
    })]);

    expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "completed", errorMessage: null });
    expect(fake.auditEvents.find((e) => e.type === "scheduler.job.run.completed")).toMatchObject({
      userId: "user-1", sessionId: "project-session-1", payload: { jobId: "job-1", projectId: PROJECT_ID }
    });
    // A completed run reads no access again, pauses nothing and keeps its chat.
    expect(fake.projectStopReads).toEqual([]);
    expect(fake.projectPauseCalls).toEqual([]);
    expect(fake.projectChatDiscards).toEqual([]);
    // The reply is project content: the creator's run list keeps no copy of it.
    expect(fake.messagesUpdated.at(-1)).toMatchObject({ status: "completed", content: "Hello from scheduler" });
    expect(fake.jobRunsCompleted[0]!.summary).toBeNull();
  });

  test("a personal job reads no project and gets no project settings", async () => {
    const fake = createFakeDeps({
      dueJobs: [makeFakeJob()],
      runtimeEvents: [[{ type: EventType.RUN_ERROR, message: "boom" } as BaseEvent]]
    });
    await new SchedulerWorker(fake.deps, options).tick();

    expect(fake.sessionsCreated).toHaveLength(1);
    expect(fake.projectSessionsCreated).toEqual([]);
    expect(fake.projectSnapshotCalls).toEqual([]);
    expect(fake.toolContextsCreated[0]!.metadata).not.toHaveProperty("projectContext");
    expect(fake.runMessageCalls[0]).toMatchObject({ projectApprovalMode: undefined, projectInstructions: undefined });
    expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed" });
    expect(fake.projectStopReads).toEqual([]);
    expect(fake.projectPauseCalls).toEqual([]);
  });

  test.each([
    { name: "a creator without access", error: new ProjectAccessError("project_not_found", "This project is unavailable.", 404), reason: "project_access" },
    { name: "a creator who is only a viewer", error: new ProjectAccessError("project_role_required", "Your project role does not allow this action."), reason: "project_access" },
    { name: "an archived project", error: new ProjectAccessError("project_archived", "Restore the project before changing it.", 409), reason: "project_archived" }
  ] as const)("$name gets no chat and no turn; the run fails and the job is paused", async ({ error, reason }) => {
    const fake = createFakeDeps({
      dueJobs: [projectJob()],
      project: { createSessionImpl: async () => { throw error; } }
    });
    await new SchedulerWorker(fake.deps, options).tick();

    expect(fake.acquireCalls).toEqual([]);
    expect(fake.messagesCreated).toEqual([]);
    expect(fake.runtimeSessionsCreated).toEqual([]);
    expect(fake.runMessageCalls).toEqual([]);
    expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: PROJECT_STOP_RUN_ERRORS[reason] });
    // The pause applies to the claimed revision only, and its event commits with it.
    expect(fake.projectPauseCalls).toEqual([{ tenantId: "test-tenant", jobId: "job-1", revision: 4, reason }]);
    expect(fake.auditEvents.find((e) => e.type === "scheduler.job.disabled")).toMatchObject({
      userId: "user-1", payload: { jobId: "job-1", projectId: PROJECT_ID, reason, disabled: true }
    });
    // Not a failure of the job's prompt: the failure limit does not count it.
    expect(fake.finishCalls[0]).toMatchObject({ counts: false });
    expect(fake.recordOutcomeCalls).toEqual([]);
  });

  test("a lease that refuses the creator fails the run for the project access and starts no turn", async () => {
    // The role ended after the chat insert: the lease check runs under the project lock.
    const fake = createFakeDeps({
      dueJobs: [projectJob()],
      acquireImpl: async () => { throw new SessionExecutionError("session_unavailable", 404); },
      project: { stop: () => "project_access" }
    });
    await new SchedulerWorker(fake.deps, options).tick();

    expect(fake.runMessageCalls).toEqual([]);
    expect(fake.projectStopReads).toEqual([{ tenantId: "test-tenant", userId: "user-1", projectId: PROJECT_ID }]);
    expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: PROJECT_STOP_RUN_ERRORS.project_access });
    expect(fake.projectPauseCalls).toEqual([expect.objectContaining({ reason: "project_access" })]);
    expect(fake.finishCalls[0]).toMatchObject({ counts: false });
    // The chat that the run made before the lease is gone, so the run names no chat.
    expect(fake.projectChatDiscards).toEqual([{ sessionId: "project-session-1", userId: "user-1", deleted: true }]);
    expect(fake.auditEvents.find((e) => e.type === "scheduler.job.run.failed")).toMatchObject({ sessionId: null });
  });

  test.each([
    { name: "the daily turn quota", quotaImpl: async () => QUOTA_REFUSAL, error: TURN_QUOTA_RUN_ERROR },
    { name: "an unavailable limit store", quotaImpl: async () => { throw new RequestLimitsUnavailableError(new Error("down")); }, error: TURN_LIMITS_UNAVAILABLE_RUN_ERROR }
  ])("a run that $name refuses leaves no empty chat in the project", async ({ quotaImpl, error }) => {
    // These refusals do not count toward the failure limit, so the job runs
    // again at each slot: each one must not add a chat to the project.
    const fake = createFakeDeps({ dueJobs: [projectJob()], quotaImpl });
    await new SchedulerWorker(fake.deps, options).tick();

    expect(fake.messagesCreated).toEqual([]);
    expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: error });
    expect(fake.finishCalls[0]).toMatchObject({ counts: false });
    expect(fake.projectPauseCalls).toEqual([]);
    expect(fake.projectChatDiscards).toEqual([{ sessionId: "project-session-1", userId: "user-1", deleted: true }]);
    // After the lease release, so the chat is not busy when the store checks it.
    expect(fake.order.indexOf("discardChat")).toBeGreaterThan(fake.order.indexOf("release"));
    expect(fake.auditEvents.find((e) => e.type === "scheduler.job.run.failed")).toMatchObject({ sessionId: null });
  });

  test("a failed delete of the unused chat does not change the run's outcome", async () => {
    const fake = createFakeDeps({
      dueJobs: [projectJob()],
      quotaImpl: async () => QUOTA_REFUSAL,
      project: { discardError: new Error("database unavailable") }
    });
    await new SchedulerWorker(fake.deps, options).tick();

    expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: TURN_QUOTA_RUN_ERROR });
    // The chat stays, so the run still names it.
    expect(fake.auditEvents.find((e) => e.type === "scheduler.job.run.failed")).toMatchObject({ sessionId: "project-session-1" });
  });

  test("a security change of the owner keeps its own cause; the project is not read", async () => {
    let version = 1;
    const fake = createFakeDeps({
      dueJobs: [projectJob({ ownerSecurityVersion: 1 })],
      ownerSecurityVersion: () => version,
      pauseReturns: true,
      project: { stop: () => "project_access" }
    });
    // The account changes while the run prepares, after the claim.
    version = 2;
    await new SchedulerWorker(fake.deps, options).tick();

    expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: OWNER_SECURITY_CHANGED_RUN_ERROR });
    expect(fake.pauseCalls).toHaveLength(1);
    expect(fake.projectStopReads).toEqual([]);
    expect(fake.projectPauseCalls).toEqual([]);
  });

  /** A turn that runs until its runtime is aborted, on a worker whose lease renewal fails. */
  async function runUntilLeaseLost(stop: () => ProjectJobStop | null) {
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    const fake = createFakeDeps({
      dueJobs: [projectJob()],
      heartbeatImpl: async () => false,
      project: { stop },
      runMessageImpl: async function* () {
        yield { type: EventType.RUN_STARTED, threadId: "project-session-1", runId: "resp-1" } as BaseEvent;
        yield { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "msg-1", delta: "Partial" } as BaseEvent;
        await blocked;
        yield {
          type: EventType.RUN_FINISHED, threadId: "project-session-1", runId: "resp-1", result: AGUI_INTERRUPTED_RESULT
        } as BaseEvent;
      }
    });
    fake.turnAdmission.heartbeatMs = 5;
    fake.runtimeAdapter.abortSession = async (input) => {
      fake.abortSessionCalls.push(input);
      unblock();
    };
    await new SchedulerWorker(fake.deps, options).tick();
    return fake;
  }

  test("access that ends during the turn stops the turn, fails the run for that cause and pauses the job", async () => {
    const fake = await runUntilLeaseLost(() => "project_access");

    // The lease renewal checks the creator's project role; the worker stops the runtime of that execution.
    expect(fake.abortSessionCalls[0]).toMatchObject({ sessionId: "project-session-1", executionId: "execution-1" });
    expect(fake.messagesUpdated.at(-1)).toMatchObject({ status: "interrupted", content: "Partial" });
    expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: PROJECT_STOP_RUN_ERRORS.project_access });
    expect(fake.projectPauseCalls).toEqual([expect.objectContaining({ jobId: "job-1", reason: "project_access" })]);
    expect(fake.finishCalls[0]).toMatchObject({ counts: false });
    // The cause is read while the turn still holds its lease: a project with a
    // lease cannot be archived, so the recorded cause is the one of this run.
    expect(fake.order.indexOf("projectStop")).toBeGreaterThan(-1);
    expect(fake.order.indexOf("projectStop")).toBeLessThan(fake.order.indexOf("release"));
    // The chat has the prompt and the partial reply, so it stays in the project.
    expect(fake.projectChatDiscards).toEqual([{ sessionId: "project-session-1", userId: "user-1", deleted: false }]);
    expect(fake.auditEvents.find((e) => e.type === "scheduler.job.run.failed")).toMatchObject({ sessionId: "project-session-1" });
  });

  test("a project editor who stops the turn cancels the run and leaves the job on", async () => {
    // The stop route ends the lease; the creator still has access.
    const fake = await runUntilLeaseLost(() => null);

    expect(fake.abortSessionCalls[0]).toMatchObject({ sessionId: "project-session-1", executionId: "execution-1" });
    expect(fake.messagesUpdated.at(-1)).toMatchObject({ status: "interrupted", content: "Partial" });
    expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: "Scheduled job was interrupted." });
    expect(fake.projectStopReads).toHaveLength(1);
    expect(fake.projectPauseCalls).toEqual([]);
    expect(fake.releaseCalls).toEqual(["execution-1"]);
  });

  test("a turn failure with the project access intact keeps its own error and counts", async () => {
    const fake = createFakeDeps({
      dueJobs: [projectJob()],
      runtimeEvents: [[{ type: EventType.RUN_ERROR, message: "boom" } as BaseEvent]]
    });
    await new SchedulerWorker(fake.deps, options).tick();

    expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed" });
    expect(fake.jobRunsCompleted[0]!.errorMessage).not.toBe(PROJECT_STOP_RUN_ERRORS.project_access);
    expect(fake.projectPauseCalls).toEqual([]);
    expect(fake.finishCalls[0]).toMatchObject({ counts: true });
  });

  test("a failed access read after a failure keeps the run's own error and pauses nothing", async () => {
    const fake = createFakeDeps({
      dueJobs: [projectJob()],
      runtimeEvents: [[{ type: EventType.RUN_ERROR, message: "boom" } as BaseEvent]],
      project: { stop: () => { throw new Error("database unavailable"); } }
    });
    await new SchedulerWorker(fake.deps, options).tick();

    expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: "boom" });
    expect(fake.projectPauseCalls).toEqual([]);
  });

  test("a project that the creator cannot read after admission starts no turn", async () => {
    const fake = createFakeDeps({ dueJobs: [projectJob()], project: { readable: null } });
    await new SchedulerWorker(fake.deps, options).tick();

    expect(fake.quotaCalls).toEqual([]);
    expect(fake.runMessageCalls).toEqual([]);
    expect(fake.releaseCalls).toEqual(["execution-1"]);
    expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: PROJECT_STOP_RUN_ERRORS.project_access });
    expect(fake.projectPauseCalls).toEqual([expect.objectContaining({ reason: "project_access" })]);
  });

  test("blocked project instructions fail the run before the quota and the model", async () => {
    const fake = createFakeDeps({
      dueJobs: [projectJob()],
      project: { readable: { instructions: "Contact jane@example.com" } }
    });
    const checked: string[] = [];
    fake.deps.piiProtection = textEvaluation(async (input) => {
      checked.push(input.text);
      return input.text === "Contact jane@example.com"
        ? {
            action: "block", blockReason: "email", providerType: null, providerModel: null,
            findings: [{ entityType: "email", value: "jane@example.com", start: 8, end: 24, confidence: "high" }]
          }
        : { action: "allow", reason: "no_findings" };
    }, { mode: "block", revision: 6 });
    await new SchedulerWorker(fake.deps, options).tick();

    // The current policy checks the prompt and then the instructions, at each run.
    expect(checked).toEqual(["Generate the daily report", "Contact jane@example.com"]);
    expect(fake.quotaCalls).toEqual([]);
    expect(fake.runMessageCalls).toEqual([]);
    expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: PROJECT_INSTRUCTIONS_BLOCKED_RUN_ERROR });
    // The creator keeps access, so the job is not paused for its project.
    expect(fake.projectPauseCalls).toEqual([]);
  });

  test("a worker with no project stores fails a project job; it never runs as a personal job", async () => {
    const fake = createFakeDeps({ dueJobs: [projectJob()], withoutProjectTurns: true });
    await new SchedulerWorker(fake.deps, options).tick();

    expect(fake.sessionsCreated).toEqual([]);
    expect(fake.acquireCalls).toEqual([]);
    expect(fake.runMessageCalls).toEqual([]);
    expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: PROJECT_SCHEDULES_UNAVAILABLE_RUN_ERROR });
  });

  test("a pause that fails leaves the run's outcome saved", async () => {
    const fake = createFakeDeps({
      dueJobs: [projectJob()],
      project: { createSessionImpl: async () => { throw new ProjectAccessError("project_archived", "Restore the project before changing it.", 409); } }
    });
    fake.deps.settings.pauseJobForProject = async () => { throw new Error("database unavailable"); };
    await new SchedulerWorker(fake.deps, options).tick();

    expect(fake.jobRunsCompleted[0]).toMatchObject({ status: "failed", errorMessage: PROJECT_STOP_RUN_ERRORS.project_archived });
    expect(fake.finishCalls[0]).toMatchObject({ counts: false });
  });
});
