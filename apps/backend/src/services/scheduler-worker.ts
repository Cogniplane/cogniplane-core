import { uuidv7 } from "../lib/uuid.js";
import type {
  ProjectAgentFileMode,
  ProjectApprovalMode,
  ProjectInstructionsSnapshot,
  TurnStopReason
} from "@cogniplane/shared-types";

import type { ToolExecutionContextStore } from "./auth/tool-execution-context-store.js";
import { RequestLimitsUnavailableError } from "./redis-request-limits.js";
import type { RequestLimitsInterface } from "./request-limits.js";
import { SessionExecutionError, type SessionExecution, type SessionExecutionStore } from "./session-execution-store.js";
import { bindTurnToolContext, TurnExecutionLease } from "./turn-execution.js";
import type { AuditEventInput, AuditEventStore } from "./audit-event-store.js";
import { computeNextCronRunAt } from "../lib/cron.js";
import type { MessageStore } from "./message-store.js";
import { gateChatPrompt, type ChatPromptGateStores } from "./pii/chat-prompt-pii.js";
import type { PiiScanJobHandler } from "./pii/pii-scan-job-handler.js";
import type { PiiScanJobRecord, PiiScanJobStore } from "./pii/pii-scan-job-store.js";
import type { ArtifactStorage } from "./artifacts/artifact-storage.js";
import type { DatasetSnapshotRetention } from "./applications/dataset-snapshot-retention.js";
import type { StorageGc } from "./storage/storage-gc.js";
import { ProjectAccessError } from "./project-access.js";
import type { ProjectFileStore, ProjectRuntimeFileSnapshot } from "./project-file-store.js";
import type { ProjectStore } from "./project-store.js";
import type { RuntimeAdapter, RuntimeReasoningEffort } from "../runtime-contracts.js";
import type { SessionStore, SessionTrashCleanupOptions } from "./session-store.js";
import { redactSecrets } from "../lib/redact-secrets.js";
import {
  GENERIC_TURN_FAILURE,
  TurnTranscript,
  classifyTurnFailure,
  type TurnOutcome,
  type TurnTranscriptMessages
} from "./turn-transcript.js";
import type {
  ClaimJobResult,
  ClaimedScheduledJob,
  DueScheduledJob,
  FinishJobRunResult,
  ProjectJobStop,
  ScheduledJobRecord,
  UserSettingsStore
} from "./user-settings-store.js";

/** The text a scheduled job sends to the model. */
export function scheduledJobPrompt(input: ScheduledJobRecord["input"]): string {
  return typeof input.prompt === "string" ? input.prompt : JSON.stringify(input);
}

// 4xx so classifyTurnFailure passes the message through to the job owner.
function jobOwnerError(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 400 });
}

/**
 * A turn limit refused the run: a running-turn cap, the daily quota, or a
 * limit store that is down. That is not the job's fault, so the run does not
 * count toward the auto-disable, and the job runs again at its next time.
 */
class TurnLimitRefusal extends Error {
  readonly statusCode = 400;
}

/**
 * The PII check could not decide. A permanent error fails every run, so it
 * counts toward the auto-disable; an outage does not.
 */
class PiiCheckUnavailable extends Error {
  readonly statusCode = 400;
  constructor(message: string, readonly permanent: boolean) {
    super(message);
  }
}

/**
 * The run error of an interrupted scheduled turn. The owner reads it in the
 * job's run list, so a backend stop says why (TurnStopReason).
 */
export function scheduledInterruptionMessage(reason?: TurnStopReason): string {
  if (reason === "security_change") return "Scheduled job stopped because your account's security settings changed.";
  if (reason === "tool_context_ended") return "Scheduled job stopped because its tool access ended.";
  return "Scheduled job was interrupted.";
}

/** The run error when the owner's account security changed after the claim. */
export const OWNER_SECURITY_CHANGED_RUN_ERROR =
  "The run did not start because your account security changed after the job was saved.";

/** The run error when the backend shut down after the claim, before the turn started. */
export const SCHEDULER_STOPPED_RUN_ERROR = "The run did not start because the scheduler stopped.";

/**
 * The run errors of a project job that cannot run in its project
 * (`UserSettingsStore.projectJobStop`). The job is paused with the same
 * reason, and its creator turns it on again with a save.
 */
export const PROJECT_STOP_RUN_ERRORS: Record<ProjectJobStop, string> = {
  project_access: "The run stopped because you do not have editor access to the project of this job.",
  project_archived: "The run did not start because the project of this job is archived."
};

/** The run error of a project job on a worker that has no project stores. It never runs as a personal job. */
export const PROJECT_SCHEDULES_UNAVAILABLE_RUN_ERROR =
  "The run did not start because project schedules are not available on this server.";

/** The run error when the PII policy blocks the instructions of the job's project. */
export const PROJECT_INSTRUCTIONS_BLOCKED_RUN_ERROR =
  "The run did not start because the project instructions were blocked by organization policy. " +
  "A project owner must edit them.";

/** The run error when MAX_RUNNING_TURNS_PER_USER or MAX_RUNNING_TURNS_PER_TENANT refused the turn. */
export const RUNNING_TURN_LIMIT_RUN_ERROR =
  "The run did not start because too many turns were running. The job runs again at its next scheduled time.";

/** The run error when the daily turn quota (TURN_QUOTA_PER_*_PER_DAY) refused the turn. */
export const TURN_QUOTA_RUN_ERROR =
  "The run did not start because the daily turn quota is used up. The job runs again at its next scheduled time.";

/** The run error when the request limit store could not count the turn. */
export const TURN_LIMITS_UNAVAILABLE_RUN_ERROR =
  "The run did not start because the turn limits could not be checked. The job runs again at its next scheduled time.";

/**
 * The admission of a scheduled turn, the same as for an interactive turn
 * (routes/messages.ts): a session execution lease, the running-turn caps and
 * the daily turn quota. The `message_turn` rate limit applies to requests only.
 */
export type ScheduledTurnAdmission = {
  executions: Pick<SessionExecutionStore, "acquire" | "heartbeat" | "release" | "stoppedBySecurityChange">;
  limits: Pick<RequestLimitsInterface, "consumeTurnQuota">;
  /** SESSION_EXECUTION_LEASE_MS */
  leaseMs: number;
  /** SESSION_EXECUTION_HEARTBEAT_MS */
  heartbeatMs: number;
  /** MAX_RUNNING_TURNS_PER_USER and MAX_RUNNING_TURNS_PER_TENANT */
  caps: { perUser: number; perTenant: number };
};

/**
 * Per-job runtime resolution, mirroring the interactive /messages path
 * (`resolveRuntimeModel`): validates key presence and picks the default model
 * so a scheduled turn runs exactly as a user-initiated turn would.
 * `kind: "error"` carries the human-readable reason (adapter unavailable,
 * missing API key) — the run is recorded as failed.
 */
export type SchedulerRuntimeResolution =
  | {
      kind: "ok";
      adapter: SchedulerRuntimeAdapter;
      modelId: string | null;
      /** Tenant default-effort override for the resolved model (if any). */
      effort?: RuntimeReasoningEffort;
    }
  | { kind: "error"; message: string };

export type SchedulerWorkerDeps = {
  settings: Pick<
    UserSettingsStore,
    | "listDueJobs"
    | "claimJob"
    | "parkJob"
    | "attachJobRunSession"
    | "finishJobRun"
    | "sweepStaleJobRuns"
    | "pauseJobForSecurityChange"
    | "getOwnerSecurityVersion"
    | "projectJobStop"
    | "pauseJobForProject"
  >;
  sessions: Pick<SessionStore, "create">;
  /**
   * What a project job needs: the project's chat for the run, its settings
   * and instructions, and the file snapshot of the turn. Without it, a
   * project job fails with a fixed error. It never runs as a personal job.
   */
  projectTurns?: {
    projects: Pick<ProjectStore, "createSession" | "getReadable">;
    files: Pick<ProjectFileStore, "captureRuntimeSnapshot">;
    /** Removes the chat of a run that was refused before it saved a message. */
    sessions: Pick<SessionStore, "discardUnusedProjectRunChat">;
  };
  messages: Pick<MessageStore, "create" | "getOwned"> & TurnTranscriptMessages;
  toolContexts: Pick<ToolExecutionContextStore, "create">;
  runtimeAdapter: SchedulerRuntimeAdapter;
  resolveRuntime: (tenantId: string) => Promise<SchedulerRuntimeResolution>;
  turnAdmission: ScheduledTurnAdmission;
  auditEvents: Pick<AuditEventStore, "create">;
  /**
   * Chat-prompt PII policy for scheduled prompts, the same gate interactive
   * messages use. Absent when PII protection is not configured.
   */
  piiProtection?: ChatPromptGateStores["piiProtection"];
  piiScanRuns?: ChatPromptGateStores["piiScanRuns"];
  /**
   * Optional PII scan subsystem. When both are provided, each worker tick also
   * drains up to `maxConcurrentPiiJobs` queued `pii_scan_jobs` in parallel with
   * scheduled cron jobs. Kept optional so bootstrap paths and tests that don't
   * care about PII don't have to wire it.
   */
  piiScanJobs?: Pick<
    PiiScanJobStore,
    "claimDueJobs" | "sweepStaleClaims" | "listUnfinishedFailures" | "listStalledUploads" | "recoverStalledUpload"
  >;
  piiScanJobHandler?: Pick<PiiScanJobHandler, "execute" | "finishFailedJob">;
  /** Best-effort retention sweep for project files and their stored objects. */
  projectFiles?: Pick<ProjectFileStore, "cleanupExpired">;
  projectFileStorage?: Pick<ArtifactStorage, "delete">;
  sessionTrash?: Pick<SessionStore, "cleanupExpired">;
  /** Retention of the sessions that scheduled runs create. Also needs `sessionStorage`. */
  scheduledSessions?: Pick<SessionStore, "cleanupExpiredScheduled">;
  sessionStorage?: Pick<ArtifactStorage, "delete">;
  /**
   * Retries the storage cleanup queues (artifact objects and skill bundles)
   * on every tick. Independent of the retention settings: a PII rejection or
   * a skill revision cleanup queues objects while those are off.
   */
  storageGc?: Pick<StorageGc, "drain">;
  /** Retention of replaced dataset snapshots. It queues the files for `storageGc`. */
  datasetSnapshots?: Pick<DatasetSnapshotRetention, "releaseExpired">;
  /**
   * Disables a job (sets enabled = FALSE) so it permanently leaves the
   * `listDueJobs` query. Used for a job whose cron is invalid; `finishJobRun`
   * disables a job that failed repeatedly. Returns true when this call
   * disabled the job; it changes nothing for a job that is off or that the
   * owner saved after `revision` (`UserSettingsStore.disableJob`). Optional
   * only because the SQL backing it and its bootstrap wiring live outside
   * this file; when absent the worker parks the job (next_run_at = NULL).
   */
  disableJob?: (input: { tenantId: string; jobId: string; revision: number; audit?: AuditEventInput }) => Promise<boolean>;
  logger: {
    error(payload: unknown, message: string): void;
    warn(payload: unknown, message: string): void;
    info(payload: unknown, message: string): void;
  };
};

export type SchedulerRuntimeAdapter = Pick<
  RuntimeAdapter,
  "id" | "createSession" | "runMessageAGUI" | "abortSession" | "purgeSessionData" | "destroySandbox"
>;

export type SchedulerWorkerOptions = {
  /**
   * When false, the worker still ticks but skips the cron half entirely (no
   * `listDueJobs`, no scheduled-turn execution) — it exists solely to drain the
   * async PII scan queue. This is how the PII async path stays alive when
   * `SCHEDULER_ENABLED=false`. Defaults to true (cron half active) when omitted.
   */
  schedulingEnabled?: boolean;
  maxConcurrentJobs: number;
  jobTimeoutMs: number;
  maxConcurrentPiiJobs?: number;
  /**
   * Auto-disable a job once it has failed this many times in a row (reset on any
   * success). Undefined/0 disables the poison guard. The job's running count
   * lives in `scheduled_jobs.consecutive_failures`, and `finishJobRun` disables
   * the job in the write that reaches the limit.
   */
  maxConsecutiveFailures?: number;
  /** Max time to wait for an aborted, timed-out turn to settle before releasing
   * the slot. Defaults to ABORT_SETTLE_GRACE_MS; overridable for tests. */
  abortSettleGraceMs?: number;
  /**
   * Days after its last activity that a scheduled session is deleted
   * (SCHEDULED_SESSION_RETENTION_DAYS). Without it, scheduled sessions stay.
   */
  scheduledSessionRetentionDays?: number;
  /** DATASET_SNAPSHOT_RETENTION_DAYS. Without it, dataset snapshots keep their files. */
  datasetSnapshotRetentionDays?: number;
};

/**
 * Shared mutable handle between `executeJobWithTimeout` (the watchdog) and
 * `executeJob` (the worker). The worker publishes its `sessionId` and the
 * resolved runtime adapter so the watchdog can abort the runtime on timeout
 * via the adapter that actually owns the session; the watchdog sets `timedOut`
 * so the worker records a deterministic timeout failure regardless of which
 * terminal event won the abort race.
 */
type ScheduledTurnHandle = {
  sessionId: string | null;
  adapter: SchedulerRuntimeAdapter | null;
  timedOut: boolean;
  /** The lease of the turn. Set at admission; the job keeps it until its cleanup ends. */
  lease: TurnExecutionLease | null;
};

/** What a project job's turn gets from its project, read at each run. */
type ProjectTurn = {
  projectId: string;
  /** After the PII check: the text that goes to the model. */
  instructions: ProjectInstructionsSnapshot;
  approvalMode: ProjectApprovalMode;
  agentFileMode: ProjectAgentFileMode;
  snapshot: ProjectRuntimeFileSnapshot;
};

/**
 * After a job times out we abort its runtime and wait for `executeJob` to settle
 * and record a failed outcome. But if there was no session to abort yet, or the
 * runtime ignores the abort, that wait could hang forever — which would leak the
 * `activeCount` slot and eventually wedge the whole worker. Cap the wait: once
 * this grace elapses we release the slot regardless (the abort was already sent;
 * `executeJob`, if still alive, records its outcome whenever it finally settles).
 */
const ABORT_SETTLE_GRACE_MS = 30_000;

/**
 * Safety margin added on top of (job timeout + abort-settle grace) before a
 * pending `scheduled_job_runs` row is considered orphaned by a crash/restart.
 * A healthy run can stay pending for at most timeout + grace; anything older
 * has no live `executeJob` left to complete it.
 */
const STALE_RUN_SWEEP_BUFFER_MS = 60_000;

/** Max orphaned run rows recovered per tick; the rest drain on later ticks. */
const STALE_RUN_SWEEP_BATCH_SIZE = 100;

const DATASET_SNAPSHOT_CLEANUP_INTERVAL_MS = 60 * 60_000;
// Failed PII scan jobs whose scan run each tick closes. Later ticks take the rest.
const UNFINISHED_PII_FAILURE_BATCH = 50;
// Stalled uploads that each tick closes. Later ticks take the rest.
const STALLED_UPLOAD_BATCH = 50;
/**
 * How often a started worker fills free PII scan slots, apart from the tick.
 * Without it, a slot that frees waits for the next tick
 * (SCHEDULER_POLL_INTERVAL_MS, 30 seconds by default), and a replica with two
 * slots scans at most four files a minute. The recovery steps stay on the
 * tick. A claim reserves its slots before it queries, so a claim that waits
 * for the database makes the next intervals return without a query.
 */
export const PII_CLAIM_INTERVAL_MS = 2_000;
// The interval claim logs a failure at most this often; the tick logs each one.
const PII_CLAIM_ERROR_LOG_INTERVAL_MS = 60_000;

export class SchedulerWorker {
  private interval: ReturnType<typeof setInterval> | null = null;
  private piiInterval: ReturnType<typeof setInterval> | null = null;
  private lastPiiClaimErrorLogAt = Number.NEGATIVE_INFINITY;
  private activeCount = 0;
  private activePiiCount = 0;
  private projectCleanupInFlight = false;
  private sessionCleanupInFlight = false;
  private scheduledSessionCleanupInFlight = false;
  private storageGcInFlight = false;
  private datasetSnapshotCleanupInFlight = false;
  private nextDatasetSnapshotCleanupAt = 0;
  // Set by stop(): no new job or PII scan is claimed after it.
  private stopping = false;
  // Set by refuseNewTurns(): a claimed job still preparing fails instead of
  // starting a turn on a runtime that is closing.
  private turnsRefused = false;
  // Every tick, job, PII scan and background cleanup still running. drain()
  // waits for them, so shutdown does not close the database pools under a
  // job's outcome write. A job is tracked apart from its tick, because the
  // tick or the job's timeout wrapper can settle before the job does.
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(
    private readonly deps: SchedulerWorkerDeps,
    private readonly options: SchedulerWorkerOptions
  ) {}

  start(intervalMs: number): void {
    if (this.interval) {
      return;
    }
    this.interval = setInterval(() => {
      this.tick().catch((error) => {
        this.deps.logger.error({ error }, "SchedulerWorker tick failed");
      });
    }, intervalMs);
    this.interval.unref();
    if (this.deps.piiScanJobs && this.deps.piiScanJobHandler) {
      this.piiInterval = setInterval(() => {
        void this.track(this.claimPiiScanJobs("interval"));
      }, PII_CLAIM_INTERVAL_MS);
      this.piiInterval.unref();
    }
  }

  stop(): void {
    this.stopping = true;
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    if (this.piiInterval) {
      clearInterval(this.piiInterval);
      this.piiInterval = null;
    }
  }

  /** Call before the runtimes close at shutdown. */
  refuseNewTurns(): void {
    this.stopping = true;
    this.turnsRefused = true;
  }

  /**
   * Waits up to `budgetMs` for the ticks, jobs and cleanups in flight. Returns
   * true when none is left. Call it after stop().
   */
  async drain(budgetMs: number): Promise<boolean> {
    const deadline = Date.now() + budgetMs;
    while (this.inFlight.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...this.inFlight]),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, remaining); })
      ]);
      clearTimeout(timer);
    }
    return true;
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.inFlight.add(work);
    void work.then(() => this.inFlight.delete(work), () => this.inFlight.delete(work));
    return work;
  }

  tick(): Promise<void> {
    return this.track(this.runTick());
  }

  private async runTick(): Promise<void> {
    if (this.stopping) return;
    const executions: Promise<void>[] = [];

    void this.track(this.cleanupExpiredProjectFiles());
    void this.track(this.cleanupExpiredSessions());
    void this.track(this.cleanupExpiredScheduledSessions());
    void this.track(this.drainStorageGc());
    void this.track(this.releaseExpiredDatasetSnapshots());

    const schedulingEnabled = this.options.schedulingEnabled ?? true;
    if (schedulingEnabled) {
      // Every tick, not just boot: the query is a no-op (partial-index scan,
      // zero rows) in steady state.
      await this.sweepStaleJobRuns();
    }

    const available = this.options.maxConcurrentJobs - this.activeCount;
    if (schedulingEnabled && available > 0) {
      const dueJobs = await this.deps.settings.listDueJobs(available);

      for (const job of dueJobs) {
        try {
          // Only a check that the cron parses. The claim computes the next run
          // from the database clock.
          computeNextCronRunAt(job.cronExpression, job.timeZone);
        } catch (error) {
          // An invalid cron can never produce a future run. Disable the job so
          // it leaves the due-job query for good instead of lingering as an
          // enabled-but-dormant row (next_run_at = NULL) that an operator might
          // mistake for "scheduled". Emit an audit event so the disable is
          // traceable.
          await this.handleInvalidCronJob(job, error);
          continue;
        }

        // Reserve the slot synchronously BEFORE the claim await. tick() can
        // overlap itself (a stalled tick plus the next interval firing), and
        // `available` was computed before any await — two overlapping ticks
        // would otherwise both admit with the same headroom and transiently
        // exceed maxConcurrentJobs. Check-and-increment with no await in
        // between makes over-admission impossible; the reservation is
        // released when the claim loses or throws. Unclaimed due jobs stay
        // due and are picked up by a later tick.
        if (this.stopping || this.activeCount >= this.options.maxConcurrentJobs) {
          break;
        }
        this.activeCount += 1;
        let claim: ClaimJobResult;
        try {
          // The claim also writes the run with this id.
          claim = await this.deps.settings.claimJob(job.tenantId, job.jobId, uuidv7());
        } catch (error) {
          this.activeCount -= 1;
          throw error;
        }
        if (claim.status !== "claimed") this.activeCount -= 1;
        if (claim.status === "skipped") {
          this.deps.logger.warn(
            { jobId: job.jobId, tenantId: job.tenantId, runId: claim.runId, scheduledFor: claim.scheduledFor },
            "Scheduled job slot skipped: the previous run is still pending"
          );
          continue;
        }
        if (claim.status === "slot_taken") {
          this.deps.logger.warn(
            { jobId: job.jobId, tenantId: job.tenantId, scheduledFor: claim.scheduledFor },
            "Scheduled job slot already has a run; moved to the next slot"
          );
          continue;
        }
        if (claim.status === "not_claimed") {
          // The claim also refuses a job whose owner had a security change
          // since the job was saved. Pause such a job, so it leaves the due
          // query. After a claim that another worker won, this changes nothing.
          await this.pauseForSecurityChange(job);
          continue;
        }

        executions.push(
          this.executeJobWithTimeout(claim.job).finally(() => {
            this.activeCount -= 1;
          })
        );
      }
    }

    await this.drainPiiScanJobs(executions);

    await Promise.allSettled(executions);
  }

  // Both session retention jobs purge through the runtime adapter.
  private sessionPurgeHandlers(): SessionTrashCleanupOptions {
    return {
      purgeRuntime: (input) => this.deps.runtimeAdapter.purgeSessionData(input),
      // The adapter logs a failed kill. This catches only an unexpected throw: the row is gone, so nothing tries again.
      destroySandbox: async (input) => {
        try {
          await this.deps.runtimeAdapter.destroySandbox(input);
        } catch (error) {
          this.deps.logger.error({ error, sessionId: input.sessionId, sandboxId: input.sandboxId },
            "Failed to kill the sandbox of a purged session; it runs until the provider expires it");
        }
      },
    };
  }

  private async cleanupExpiredSessions(): Promise<void> {
    if (!this.deps.sessionTrash || !this.deps.sessionStorage || this.sessionCleanupInFlight) return;
    this.sessionCleanupInFlight = true;
    try {
      const result = await this.deps.sessionTrash.cleanupExpired(this.deps.sessionStorage, this.sessionPurgeHandlers());
      if (result.deletedSessions || result.deletedObjects || result.purgedRuntimes) {
        this.deps.logger.info(result, "Expired session Trash cleaned up");
      }
    } catch (error) {
      this.deps.logger.error({ error }, "Expired session Trash cleanup failed; will retry");
    } finally {
      this.sessionCleanupInFlight = false;
    }
  }

  private async cleanupExpiredScheduledSessions(): Promise<void> {
    const retentionDays = this.options.scheduledSessionRetentionDays;
    if (!this.deps.scheduledSessions || !this.deps.sessionStorage || !retentionDays) return;
    if (this.scheduledSessionCleanupInFlight) return;
    this.scheduledSessionCleanupInFlight = true;
    try {
      const result = await this.deps.scheduledSessions.cleanupExpiredScheduled(this.deps.sessionStorage, {
        ...this.sessionPurgeHandlers(),
        retentionDays,
      });
      if (result.deletedSessions || result.deletedObjects || result.purgedRuntimes) {
        this.deps.logger.info(result, "Expired scheduled sessions cleaned up");
      }
    } catch (error) {
      this.deps.logger.error({ error }, "Expired scheduled session cleanup failed; will retry");
    } finally {
      this.scheduledSessionCleanupInFlight = false;
    }
  }

  /** Hourly, but on each tick while a backlog or an error remains. */
  private async releaseExpiredDatasetSnapshots(): Promise<void> {
    const retentionDays = this.options.datasetSnapshotRetentionDays;
    if (!this.deps.datasetSnapshots || !retentionDays || this.datasetSnapshotCleanupInFlight) return;
    if (Date.now() < this.nextDatasetSnapshotCleanupAt) return;
    this.datasetSnapshotCleanupInFlight = true;
    try {
      const result = await this.deps.datasetSnapshots.releaseExpired(retentionDays);
      if (result.releasedSnapshots) {
        this.deps.logger.info(result, "Expired dataset snapshots released");
      } else {
        this.nextDatasetSnapshotCleanupAt = Date.now() + DATASET_SNAPSHOT_CLEANUP_INTERVAL_MS;
      }
    } catch (error) {
      this.deps.logger.error({ error }, "Expired dataset snapshot cleanup failed; will retry");
    } finally {
      this.datasetSnapshotCleanupInFlight = false;
    }
  }

  private async drainStorageGc(): Promise<void> {
    if (!this.deps.storageGc || this.storageGcInFlight) return;
    this.storageGcInFlight = true;
    try {
      const result = await this.deps.storageGc.drain();
      if (result.deletedObjects || result.deletedBundles || result.pending) {
        this.deps.logger.info(result, "Storage cleanup queues drained");
      }
    } catch (error) {
      this.deps.logger.error({ error }, "Storage cleanup queue drain failed; will retry");
    } finally {
      this.storageGcInFlight = false;
    }
  }

  private async cleanupExpiredProjectFiles(): Promise<void> {
    if (!this.deps.projectFiles || !this.deps.projectFileStorage) {
      return;
    }
    if (this.projectCleanupInFlight) {
      return;
    }
    this.projectCleanupInFlight = true;

    try {
      const result = await this.deps.projectFiles.cleanupExpired(
        this.deps.projectFileStorage,
      );
      if (result.deletedFiles || result.deletedObjects) {
        this.deps.logger.info(
          result,
          "Expired project files cleaned up",
        );
      }
    } catch (error) {
      this.deps.logger.error(
        { error },
        "Expired project file cleanup failed; will retry",
      );
    } finally {
      this.projectCleanupInFlight = false;
    }
  }

  /**
   * Pause a job whose owner had a security change since the job was saved,
   * and write an audit event. Best-effort: after a failure the job stays
   * enabled, the claim still refuses it, and the next tick tries again.
   */
  private async pauseForSecurityChange(job: ScheduledJobRecord): Promise<void> {
    let paused: boolean;
    try {
      // The event commits with the pause. When it fails, the job stays on,
      // the claim still refuses it, and the next tick tries again.
      paused = await this.deps.settings.pauseJobForSecurityChange(job.tenantId, job.jobId, {
        tenantId: job.tenantId,
        sessionId: null,
        userId: job.userId,
        type: "scheduler.job.disabled",
        payload: { jobId: job.jobId, reason: "security_change", disabled: true }
      });
    } catch (error) {
      this.deps.logger.error(
        { error, jobId: job.jobId },
        "Failed to pause scheduled job after a security change of its owner"
      );
      return;
    }
    if (!paused) return;

    this.deps.logger.warn(
      { jobId: job.jobId, tenantId: job.tenantId, userId: job.userId },
      "Scheduled job paused: its owner's account security changed"
    );
  }

  /**
   * A job whose cron expression can't be parsed will never produce a future
   * run. Disable it (preferred) or, if no disable capability is wired, park it
   * with next_run_at = NULL so it goes dormant. Parking is not a claim, so it
   * writes no run. Both apply only to the listed revision of the job. The
   * audit event commits with the change, only when this call changed the job,
   * so several replicas that list the same job write one event.
   */
  private async handleInvalidCronJob(job: DueScheduledJob, error: unknown): Promise<void> {
    const reason = error instanceof Error ? error.message : String(error);
    this.deps.logger.error(
      { error, jobId: job.jobId, cronExpression: job.cronExpression, timeZone: job.timeZone },
      "Scheduled job has invalid cron expression; disabling"
    );

    const event = (disabledByThisCall: boolean): AuditEventInput => ({
      tenantId: job.tenantId,
      sessionId: null,
      userId: job.userId,
      type: "scheduler.job.disabled",
      payload: {
        jobId: job.jobId,
        reason: "invalid_cron",
        cronExpression: job.cronExpression,
        timeZone: job.timeZone,
        errorMessage: reason,
        disabled: disabledByThisCall
      }
    });

    // Undefined: the disable is not wired or failed, so park the job.
    let disabled: boolean | undefined;
    if (this.deps.disableJob) {
      try {
        disabled = await this.deps.disableJob({
          tenantId: job.tenantId, jobId: job.jobId, revision: job.revision, audit: event(true)
        });
      } catch (disableError) {
        this.deps.logger.error(
          { error: disableError, jobId: job.jobId },
          "Failed to disable job with invalid cron expression"
        );
      }
    }

    // Fallback: take the job out of the due query by clearing next_run_at so a
    // per-minute invalid-cron job doesn't re-fire this branch every tick.
    if (disabled === undefined) {
      try {
        await this.deps.settings.parkJob(job.tenantId, job.jobId, job.revision, event(false));
      } catch (parkError) {
        this.deps.logger.error(
          { error: parkError, jobId: job.jobId },
          "Failed to park job with invalid cron expression"
        );
      }
    }

    // A change that committed wrote its event. When another replica or an
    // owner edit changed the job first, this call changed nothing.
  }

  /**
   * Mark `scheduled_job_runs` rows stuck in `pending` past any legitimate
   * lifetime as failed. The claim writes the run, and only the `executeJob`
   * of that claim completes it, so a process crash/restart after the claim
   * strands its row forever without this. The cutoff is strictly longer than
   * the watchdog's worst case (timeout + abort-settle grace) plus a buffer, so
   * live runs are never swept. A pending run also stops the next claim of its
   * job (`claimJob` skips the slot), so the sweep frees the job too.
   * Best-effort: a sweep failure must not break the tick, and the poison
   * counter does not change, because a crash is not the job's fault.
   */
  private async sweepStaleJobRuns(): Promise<void> {
    const cutoffMs =
      this.options.jobTimeoutMs +
      (this.options.abortSettleGraceMs ?? ABORT_SETTLE_GRACE_MS) +
      STALE_RUN_SWEEP_BUFFER_MS;

    let orphaned;
    try {
      // Each swept run's event commits with the sweep. A failed event leaves
      // the batch pending for the next tick.
      orphaned = await this.deps.settings.sweepStaleJobRuns(cutoffMs, STALE_RUN_SWEEP_BATCH_SIZE, (run) => ({
        tenantId: run.tenantId,
        sessionId: run.sessionId,
        userId: run.userId,
        type: "scheduler.job.run.failed",
        payload: {
          jobId: run.jobId,
          runId: run.runId,
          reason: "orphaned_on_sweep"
        }
      }));
    } catch (error) {
      this.deps.logger.error({ error }, "Failed to sweep orphaned scheduled job runs");
      return;
    }

    for (const run of orphaned) {
      this.deps.logger.warn(
        { runId: run.runId, jobId: run.jobId, sessionId: run.sessionId },
        "Recovered scheduled job run orphaned by a crash/restart"
      );
    }
  }

  // A failed job must not leave its upload or message pending forever.
  private async finishFailedPiiScanJobs(
    piiScanJobs: Pick<PiiScanJobStore, "listUnfinishedFailures">,
    handler: Pick<PiiScanJobHandler, "finishFailedJob">
  ): Promise<void> {
    let jobs: PiiScanJobRecord[];
    try {
      jobs = await piiScanJobs.listUnfinishedFailures(UNFINISHED_PII_FAILURE_BATCH);
    } catch (error) {
      this.deps.logger.error({ error }, "Failed to list failed PII scan jobs with open scan runs");
      return;
    }
    for (const job of jobs) {
      try {
        await handler.finishFailedJob(job);
      } catch (error) {
        this.deps.logger.error({ error, jobId: job.jobId }, "Failed to close the scan run of a failed PII scan job");
      }
    }
  }

  /**
   * An upload stays `pending` when the process stops, or a write fails,
   * between its row and its scan state. No job finds such an upload, so close
   * it here: a recorded decision gets a new job (claimed below in this tick),
   * any other upload fails. Same cutoff as the stale-claim sweep, which is
   * longer than a synchronous scan can run (config.ts).
   */
  private async recoverStalledUploads(
    piiScanJobs: Pick<PiiScanJobStore, "listStalledUploads" | "recoverStalledUpload">,
    staleAfterMs: number
  ): Promise<void> {
    let stalled;
    try {
      stalled = await piiScanJobs.listStalledUploads(staleAfterMs, STALLED_UPLOAD_BATCH);
    } catch (error) {
      this.deps.logger.error({ error }, "Failed to list stalled uploads");
      return;
    }
    for (const upload of stalled) {
      try {
        const outcome = await piiScanJobs.recoverStalledUpload(upload.tenantId, upload.artifactId, staleAfterMs);
        if (outcome !== "skipped") {
          this.deps.logger.warn({ ...upload, outcome }, "Recovered an upload left pending without a scan job");
        }
      } catch (error) {
        this.deps.logger.error({ error, ...upload }, "Failed to recover a stalled upload");
      }
    }
  }

  private async drainPiiScanJobs(executions: Promise<void>[]): Promise<void> {
    const { piiScanJobs, piiScanJobHandler } = this.deps;
    if (!piiScanJobs || !piiScanJobHandler) {
      return;
    }

    // Recover jobs stranded in `claimed` by a crashed worker before claiming new
    // ones — symmetric with sweepStaleJobRuns for scheduled runs. Same cutoff as
    // that sweep (job timeout + settle grace + buffer) so a job that is merely
    // still running is never yanked out from under its handler.
    const staleAfterMs =
      this.options.jobTimeoutMs +
      (this.options.abortSettleGraceMs ?? ABORT_SETTLE_GRACE_MS) +
      STALE_RUN_SWEEP_BUFFER_MS;
    try {
      const swept = await piiScanJobs.sweepStaleClaims(staleAfterMs);
      if (swept > 0) {
        this.deps.logger.warn({ swept }, "Recovered PII scan jobs orphaned by a crash/restart");
      }
    } catch (error) {
      this.deps.logger.error({ error }, "Failed to sweep stale PII scan job claims");
    }
    await this.recoverStalledUploads(piiScanJobs, staleAfterMs);
    await this.finishFailedPiiScanJobs(piiScanJobs, piiScanJobHandler);
    executions.push(...await this.claimPiiScanJobs("tick"));
  }

  /**
   * Claims PII scan jobs for the free slots and starts them. Returns the
   * started jobs, which are also tracked for drain(). The tick and the PII
   * interval call it; the claim order gives tenants turns (claimDueJobs).
   */
  private async claimPiiScanJobs(source: "tick" | "interval"): Promise<Promise<void>[]> {
    const { piiScanJobs, piiScanJobHandler } = this.deps;
    if (!piiScanJobs || !piiScanJobHandler) return [];
    const limit = this.options.maxConcurrentPiiJobs ?? this.options.maxConcurrentJobs;
    const available = limit - this.activePiiCount;
    if (this.stopping || available <= 0) {
      return [];
    }

    // Reserve the full headroom synchronously BEFORE the claim await (same
    // overlapping-tick hazard as the cron half: two ticks computing the same
    // `available` would over-admit). The DB claim is atomic, so jobs never
    // double-run — only the concurrency cap was at stake. Unused reservations
    // are released once the claim returns.
    this.activePiiCount += available;

    let claimed: PiiScanJobRecord[];
    try {
      claimed = await piiScanJobs.claimDueJobs(available);
    } catch (error) {
      this.activePiiCount -= available;
      const now = Date.now();
      if (source === "tick" || now - this.lastPiiClaimErrorLogAt >= PII_CLAIM_ERROR_LOG_INTERVAL_MS) {
        this.lastPiiClaimErrorLogAt = now;
        this.deps.logger.error({ error }, "SchedulerWorker failed to claim PII scan jobs");
      }
      return [];
    }

    this.activePiiCount -= available - claimed.length;

    return claimed.map((job) =>
      this.track(piiScanJobHandler.execute(job))
        .catch((error) => {
          // `PiiScanJobHandler.execute` already records failure state; this
          // catch is a last-resort guard so a raised error doesn't crash the
          // worker tick or leave `activePiiCount` imbalanced.
          this.deps.logger.error(
            { error, jobId: job.jobId },
            "PiiScanJobHandler.execute rejected unexpectedly"
          );
        })
        .finally(() => {
          this.activePiiCount -= 1;
        })
    );
  }

  private async executeJobWithTimeout(job: ClaimedScheduledJob): Promise<void> {
    // The claim wrote the pending run, and `executeJob` completes it. On
    // timeout we abort the runtime session. That ends the AG-UI turn and
    // unblocks the `for await` loop, so the same promise settles with
    // status="failed" and records the outcome. We therefore never need to
    // invent a second finishJobRun here.
    const turn: ScheduledTurnHandle = {
      sessionId: null, adapter: null, timedOut: false, lease: null
    };
    // Tracked on its own: after the abort grace this wrapper returns and frees
    // the slot, but the job can still be writing its outcome.
    const execution = this.track(this.executeJob(job, turn));

    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        turn.timedOut = true;
        resolve();
      }, this.options.jobTimeoutMs);
      timer.unref?.();
    });

    try {
      const winner = await Promise.race([execution.then(() => "done" as const), timeout.then(() => "timeout" as const)]);

      if (winner === "timeout") {
        this.deps.logger.error(
          { jobId: job.jobId, sessionId: turn.sessionId, timeoutMs: this.options.jobTimeoutMs },
          "Scheduled job exceeded timeout; aborting runtime session"
        );

        // Aborting ends the AG-UI turn. `executeJob` then records a failed outcome.
        // The grace starts before the abort and bounds it too: the abort waits
        // for the runtime disposal (MCP close, sandbox kill), which can hang.
        // After the grace we return and the slot is free.
        const graceMs = this.options.abortSettleGraceMs ?? ABORT_SETTLE_GRACE_MS;
        let graceTimer: ReturnType<typeof setTimeout> | null = null;
        const settleGrace = new Promise<"grace">((resolve) => {
          graceTimer = setTimeout(() => resolve("grace"), graceMs);
          graceTimer.unref?.();
        });

        // A runtime session exists only after admission, so no lease means
        // nothing to abort. The abort names the execution of this job, so it
        // cannot stop a newer turn of the session. It can outlive the grace, so
        // drain() tracks it.
        if (turn.sessionId && turn.adapter && turn.lease) {
          const { sessionId, adapter, lease: { execution: admitted } } = turn;
          void this.track(adapter.abortSession({
            tenantId: job.tenantId, sessionId, userId: job.userId, executionId: admitted.executionId
          }).catch((error: unknown) => {
            this.deps.logger.error({ error, jobId: job.jobId, sessionId }, "Failed to abort timed-out scheduled job runtime");
          }));
        }

        try {
          const settled = await Promise.race([
            execution.then(() => "settled" as const),
            settleGrace
          ]);
          if (settled === "grace") {
            // The job is still running, so it keeps its lease: a release now
            // would let a new turn start while the old work can still write to
            // the thread. Stop renewing the lease instead. It ends at its
            // expiry, and then the runtime refuses each dispatch of the old
            // turn and the session is free. An admission that ends after this
            // point finds `timedOut` and starts no heartbeat
            // (admitScheduledTurn).
            turn.lease?.stopHeartbeat();
            this.deps.logger.error(
              { jobId: job.jobId, sessionId: turn.sessionId, graceMs },
              "Timed-out scheduled job did not settle after abort; releasing slot, its lease ends at expiry"
            );
          }
        } finally {
          if (graceTimer) clearTimeout(graceTimer);
        }
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async executeJob(job: ClaimedScheduledJob, turn: ScheduledTurnHandle): Promise<void> {
    const runId = job.runId;
    const startTime = Date.now();
    let sessionId: string | null = null;
    // Created with the assistant row; it classifies the turn and writes the
    // final transcript exactly as the interactive writer does.
    let transcript: TurnTranscript | null = null;
    let failure: TurnOutcome | undefined;
    // False when the failure is not the job's fault: a PII provider outage
    // (counting it would disable every job during a long outage), a turn
    // limit, an owner security change. See also the shutdown and timeout rules
    // after the turn.
    let countsTowardDisable = true;
    // Set when the runtime turn starts. A timeout before it is slow
    // preparation, not the job's prompt.
    let turnStarted = false;
    // A project job only: why the project refused the run.
    let projectStop: ProjectJobStop | null = null;
    // The run was refused for a security change of the owner. That cause is
    // recorded, and the job is paused for it.
    let ownerSecurityRefused = false;
    // A watchdog timeout wins over the stream's own terminal event, because
    // the abort race can let a stray event look like success. The transcript
    // reads it until finalization ends, so the row and the run agree. A
    // timeout during cleanup after that does not change the saved outcome.
    const timeoutFailure = (): TurnOutcome | undefined =>
      turn.timedOut
        ? { status: "error", message: `Scheduled job timed out after ${this.options.jobTimeoutMs}ms` }
        : undefined;
    // The watchdog aborts only a session that exists. If it fired before that,
    // stop here so the job does not start a turn or take a reservation.
    const stopIfTimedOut = () => {
      if (turn.timedOut) throw new Error("Scheduled job timed out before its turn started");
      // The runtimes close at shutdown; a job still preparing must not start a turn.
      if (this.turnsRefused) throw jobOwnerError(SCHEDULER_STOPPED_RUN_ERROR);
    };
    // The claim compared the owner's security version, but the account can
    // change while the run prepares (for example during the PII check). Check
    // again before the runtime loads the owner's tools and credentials, and
    // before the turn starts. On a change, refuse the run and pause the job.
    const admitTurn = async () => {
      const current = await this.deps.settings.getOwnerSecurityVersion(job.tenantId, job.userId);
      if (current !== job.ownerSecurityVersion) {
        // The job is paused; the run is not the job's fault.
        countsTowardDisable = false;
        ownerSecurityRefused = true;
        await this.pauseForSecurityChange(job);
        throw jobOwnerError(OWNER_SECURITY_CHANGED_RUN_ERROR);
      }
      stopIfTimedOut();
    };

    try {
      // Why: scheduled jobs replay the full interactive /messages pipeline
      // (session, user+assistant messages, tool context, runtime turn) so
      // audit, tool security, persistence, and approvals behave identically
      // to user-initiated turns. Diverging into a thinner path would mean
      // re-implementing those guarantees.
      // Shutdown can start between the claim and this point.
      stopIfTimedOut();
      // A project job runs in a chat of its project. The insert checks the
      // creator's editor access to the active project under the project lock.
      const runSessionId = job.projectId
        ? await this.createProjectRunSession(job, job.projectId)
        : (await this.deps.sessions.create(
            job.tenantId,
            job.userId,
            `[Scheduled] ${job.jobName}`,
            { purpose: "scheduled" }
          )).sessionId;
      sessionId = runSessionId;
      // Expose the session id so the timeout watchdog can abort this runtime.
      turn.sessionId = sessionId;

      // The claim wrote the run without a session. No row means that the job
      // was deleted, so the turn does not start.
      const attached = await this.deps.settings.attachJobRunSession({ tenantId: job.tenantId, runId, sessionId });
      if (!attached) throw new Error("Scheduled job run record is missing");
      // Session creation can outlive the job timeout.
      stopIfTimedOut();

      // Before the message rows, so a failure leaves no dangling pending assistant.
      const resolution = await this.deps.resolveRuntime(job.tenantId);
      if (resolution.kind === "error") {
        // 400 (statusCode) so classifyTurnFailure passes this through to
        // the job owner. The resolver's message is written for a user
        // ("configure a model provider key"), unlike the SDK and driver errors
        // that reach the same catch and are deliberately collapsed there.
        throw Object.assign(
          new Error(`Runtime provider resolution failed: ${resolution.message}`),
          { statusCode: 400 }
        );
      }
      const runtime = resolution.adapter;
      // Expose the adapter so the timeout watchdog aborts via the owning runtime.
      turn.adapter = runtime;

      // The lease, before the PII check and the quota: one turn per session on
      // all replicas, and the running-turn caps count this turn.
      stopIfTimedOut();
      const execution = await this.admitScheduledTurn(job, sessionId, runtime, turn, stopIfTimedOut);

      // Apply the current policy at every run: it can change after the job was
      // saved. Nothing is saved or sent to the model before this check.
      const pii = await gateChatPrompt(
        {
          piiProtection: this.deps.piiProtection,
          piiScanRuns: this.deps.piiScanRuns,
          auditEvents: this.deps.auditEvents,
          logger: this.deps.logger
        },
        { tenantId: job.tenantId, sessionId, userId: job.userId, rawText: scheduledJobPrompt(job.input) }
      );
      if (pii.kind === "unavailable") {
        throw new PiiCheckUnavailable(
          pii.permanent
            ? `The scheduled prompt could not be checked for sensitive data: ${pii.error.message}`
            : "PII protection was unavailable, so the prompt was not sent. The job runs again at its next scheduled time.",
          pii.permanent
        );
      }
      if (pii.kind === "block") {
        // Same record as an interactive block: the raw prompt is not saved.
        await this.deps.messages.create({
          tenantId: job.tenantId,
          sessionId,
          userId: job.userId,
          role: "system",
          status: "completed",
          content: "Message blocked by organization policy.",
          detail: {
            pii: {
              status: "blocked",
              modeApplied: "block",
              ...(pii.policyRevision !== undefined ? { policyRevision: pii.policyRevision } : {}),
              blockReason: pii.blockReason,
              ...(pii.scanRunId ? { scanRunId: pii.scanRunId } : {})
            }
          }
        });
        throw jobOwnerError(`The scheduled prompt was blocked by organization policy (${pii.blockReason}).`);
      }
      const prompt = pii.runtimePrompt;

      // The project's current settings, instructions and files, as an
      // interactive project turn reads them at each message.
      const projectTurn = job.projectId ? await this.prepareProjectTurn(job, job.projectId, sessionId) : null;

      // After the PII check, as for an interactive turn: a blocked prompt does
      // not spend the quota.
      await this.consumeTurnQuota(job);

      await this.deps.messages.create({
        tenantId: job.tenantId,
        sessionId,
        userId: job.userId,
        role: "user",
        status: "completed",
        content: pii.persistedText,
        ...(pii.userDetail ? { detail: pii.userDetail } : {})
      });

      const assistantMessage = await this.deps.messages.create({
        tenantId: job.tenantId,
        sessionId,
        userId: job.userId,
        role: "assistant",
        status: "pending",
        content: "",
        // As an interactive project turn records them (sse-stream-writer-agui.ts).
        ...(projectTurn ? { detail: { projectInstructions: projectTurn.instructions } } : {})
      });
      const scheduledTurn = new TurnTranscript({
        messages: this.deps.messages,
        tenantId: job.tenantId,
        sessionId,
        userId: job.userId,
        messageId: assistantMessage.messageId,
        logger: this.deps.logger,
        lateFailure: timeoutFailure
      });
      transcript = scheduledTurn;

      await admitTurn();
      const runtimeSession = await runtime.createSession({
        tenantId: job.tenantId,
        sessionId,
        userId: job.userId,
        execution
      });

      // The same binding as an interactive turn, with the same runtimePolicy
      // snapshot, so the MCP gateway enforces enabled tools and servers for
      // scheduled tool calls. `turnContext` marks this as an unattended turn,
      // so a Policy Center rule can gate scheduled actions more strictly.
      const toolContext = await bindTurnToolContext(this.deps.toolContexts, {
        tenantId: job.tenantId,
        sessionId,
        userId: job.userId,
        runtimeSession,
        messageId: assistantMessage.messageId,
        execution,
        turnContext: "scheduled",
        // The version that the claim and admitTurn compared. After a security
        // change of the owner, the gateway refuses the turn's tool calls, also
        // when this replica's runtime is not stopped (security-change.ts).
        ownerSecurityVersion: job.ownerSecurityVersion,
        // Outlive the job watchdog by a margin — a context TTL equal to the
        // timeout would let a tool call near the deadline race context expiry
        // and fail with -32000 instead of running to the watchdog.
        ttlMs: this.options.jobTimeoutMs + 60 * 1000,
        // The project file tools read the project, the agent file mode and
        // the file snapshot from here (managed-tools/project-tools.ts).
        ...(projectTurn ? {
          metadata: {
            projectContext: {
              projectId: projectTurn.projectId,
              agentFileMode: projectTurn.agentFileMode,
              snapshot: projectTurn.snapshot
            }
          }
        } : {})
      });

      // Scheduled turns intentionally use the organization default: they are
      // unattended, so nobody can answer a native approval prompt. The runtime
      // rejects gated tool calls at once for `turnContext: "scheduled"`. Policy
      // Center still receives the scheduled turn context through the tool
      // execution metadata above.
      await admitTurn();
      turnStarted = true;
      const stream = runtime.runMessageAGUI(runtimeSession, {
        prompt,
        toolContextId: toolContext.toolContextId,
        turnContext: "scheduled",
        assistantMessageId: assistantMessage.messageId,
        model: resolution.modelId ?? undefined,
        effort: resolution.effort,
        // The project's approval mode sets which calls are gated. A scheduled
        // turn cannot answer a prompt, so the runtime denies each gated call.
        ...(projectTurn ? {
          projectInstructions: projectTurn.instructions,
          projectApprovalMode: projectTurn.approvalMode
        } : {})
      });

      // No mid-turn progress writes: nobody watches a scheduled turn live, so
      // the transcript is written once at the end.
      for await (const event of stream) {
        scheduledTurn.apply(event);
      }
    } catch (error) {
      if (error instanceof TurnLimitRefusal) countsTowardDisable = false;
      if (error instanceof PiiCheckUnavailable) countsTowardDisable = error.permanent;
      // The project session insert and the lease refuse a creator without
      // editor access, and an archived project.
      if (job.projectId && error instanceof ProjectAccessError) {
        projectStop = error.code === "project_archived" ? "project_archived" : "project_access";
      }
      // Classify before persisting. The message is written to the assistant
      // row and scheduled_job_runs, put into the scheduler.job.run.failed audit
      // payload, and returned to the job owner by
      // GET /me/scheduled-jobs/:jobId/runs — so a raw exception puts Postgres
      // connection strings, E2B sandbox ids and internal hostnames in front of
      // a user. The full error still reaches the logger line below, which is
      // where an operator should read it.
      failure = classifyTurnFailure(error, false);
      this.deps.logger.error({ error, jobId: job.jobId }, "Scheduled job execution failed");
    }

    // A timeout before the turn started is slow preparation (session, lease,
    // PII check, runtime start), not the job's fault.
    if (turn.timedOut && !turnStarted) countsTowardDisable = false;
    let outcome: TurnOutcome = timeoutFailure() ?? failure ?? { status: "error", message: GENERIC_TURN_FAILURE };
    let responseText = "";
    let inputTokens = 0;
    let outputTokens = 0;
    // The lease stays until the runtime is gone, so no other turn of the
    // session starts before then.
    try {
      if (transcript) {
        // Read usage first, so a timeout during the read still fails the turn.
        ({ inputTokens, outputTokens } = await this.readTurnUsage(job, transcript));
        const finalized = await transcript.finalize(failure);
        outcome = finalized.outcome;
        responseText = finalized.text;
      }

      await this.reclaimScheduledSession(job, sessionId, turn);

      // A project job that did not complete: when the creator's access or the
      // project's state is the cause (also during the turn, when the lease
      // ended for it), the run records that cause and the job is paused. It
      // is not a failure of the job's prompt. The read comes before the lease
      // release: a project with a lease cannot be archived, so "archived"
      // here means that the run did not get its lease. A security change of
      // the owner keeps its own cause and its own pause.
      const securityStop = ownerSecurityRefused ||
        (outcome.status === "interrupted" && outcome.reason === "security_change");
      if (job.projectId && outcome.status !== "completed" && !securityStop) {
        projectStop ??= await this.readProjectJobStop(job, job.projectId);
      }
    } finally {
      await turn.lease?.release();
    }

    // A shutdown refuses new turns and then closes the runtimes, so a run
    // that fails after it began failed because of the deploy, not the job.
    if (this.turnsRefused && outcome.status !== "completed") countsTowardDisable = false;
    // An owner security change stopped the turn. The next claim pauses the
    // job for review; a failure-limit disable must not take its place.
    if (outcome.status === "interrupted" && outcome.reason === "security_change") countsTowardDisable = false;

    if (projectStop) {
      countsTowardDisable = false;
      await this.pauseForProject(job, projectStop);
    }
    // A project run that was refused before it saved a message leaves no chat
    // in the project. The lease is released, so the chat is not busy.
    if (job.projectId && sessionId && outcome.status !== "completed" &&
        await this.discardUnusedProjectChat(job, sessionId)) {
      sessionId = null;
    }

    const durationMs = Date.now() - startTime;
    // The job owner reads the summary from the run ledger. Redact the full
    // text before the cut, so a secret across the 500-character limit still
    // matches. `responseText` stays raw for the transcript offsets.
    // A project run keeps no summary: the reply is project content, and the
    // run ledger is the creator's own list, which stays readable after the
    // creator loses access to the project. The reply is in the project chat.
    const summary = !job.projectId && responseText.length > 0 ? redactSecrets(responseText).slice(0, 500) : null;

    await this.recordJobOutcome(job, {
      runId,
      sessionId,
      status: outcome.status === "completed" ? "completed" : "failed",
      durationMs,
      errorMessage:
        projectStop
          ? PROJECT_STOP_RUN_ERRORS[projectStop]
          : outcome.status === "error"
            ? outcome.message
            : outcome.status === "interrupted"
              ? scheduledInterruptionMessage(outcome.reason)
              : null,
      summary,
      inputTokens,
      outputTokens,
      countsTowardDisable
    });
  }

  /**
   * Creates the chat of one run of a project job, in the job's project and
   * under the creator's identity. Project members read it as other project
   * chats. Throws ProjectAccessError when the creator has no editor access or
   * the project is archived.
   */
  private async createProjectRunSession(job: ClaimedScheduledJob, projectId: string): Promise<string> {
    const projectTurns = this.deps.projectTurns;
    if (!projectTurns) throw jobOwnerError(PROJECT_SCHEDULES_UNAVAILABLE_RUN_ERROR);
    const sessionId = await projectTurns.projects.createSession(
      job.tenantId, job.userId, projectId, `[Scheduled] ${job.jobName}`, { purpose: "scheduled" }
    );
    // The role check and the insert are two statements; a role can end between them.
    if (!sessionId) throw new ProjectAccessError("project_not_found", "This project is unavailable.", 404);
    return sessionId;
  }

  /**
   * Reads what an interactive project turn reads for each message
   * (routes/messages.ts): the project's approval mode and agent file mode, its
   * instructions after the PII check, and the file snapshot of the turn. No
   * file is selected: a schedule has no file selection.
   */
  private async prepareProjectTurn(
    job: ClaimedScheduledJob,
    projectId: string,
    sessionId: string
  ): Promise<ProjectTurn> {
    const projectTurns = this.deps.projectTurns;
    if (!projectTurns) throw jobOwnerError(PROJECT_SCHEDULES_UNAVAILABLE_RUN_ERROR);
    const actor = { tenantId: job.tenantId, userId: job.userId, projectId };
    const project = await projectTurns.projects.getReadable(job.tenantId, job.userId, projectId);
    if (!project) throw new ProjectAccessError("project_not_found", "This project is unavailable.", 404);

    let instructions: ProjectInstructionsSnapshot = {
      projectId, revision: project.instructionsRevision, instructions: project.instructions
    };
    if (instructions.instructions) {
      const pii = await gateChatPrompt(
        {
          piiProtection: this.deps.piiProtection,
          piiScanRuns: this.deps.piiScanRuns,
          auditEvents: this.deps.auditEvents,
          logger: this.deps.logger
        },
        {
          tenantId: job.tenantId, sessionId, userId: job.userId, rawText: instructions.instructions,
          projectInstructions: { projectId, revision: instructions.revision }
        }
      );
      if (pii.kind === "unavailable") {
        throw new PiiCheckUnavailable(
          pii.permanent
            ? `The project instructions could not be checked for sensitive data: ${pii.error.message}`
            : "PII protection was unavailable, so the prompt was not sent. The job runs again at its next scheduled time.",
          pii.permanent
        );
      }
      if (pii.kind === "block") throw jobOwnerError(PROJECT_INSTRUCTIONS_BLOCKED_RUN_ERROR);
      instructions = { ...instructions, instructions: pii.runtimePrompt };
    }

    const snapshot = await projectTurns.files.captureRuntimeSnapshot(actor, []);
    return {
      projectId,
      instructions,
      approvalMode: project.approvalMode,
      agentFileMode: project.agentFileMode,
      snapshot
    };
  }

  /**
   * Deletes the chat of a project run that saved no message in it. Returns
   * true when the chat is gone. The store decides; a chat with a message, a
   * file or a turn stays. Best-effort: after a failure the empty chat stays,
   * and an editor of the project can move it to Trash.
   */
  private async discardUnusedProjectChat(job: ClaimedScheduledJob, sessionId: string): Promise<boolean> {
    const sessions = this.deps.projectTurns?.sessions;
    if (!sessions) return false;
    try {
      return await sessions.discardUnusedProjectRunChat(job.tenantId, sessionId, job.userId);
    } catch (error) {
      this.deps.logger.error({ error, jobId: job.jobId, sessionId }, "Failed to delete the unused chat of a project job run");
      return false;
    }
  }

  /**
   * Why the project refuses the job now, or null. A failed read is null: the
   * run keeps its own error, and the next run checks again.
   */
  private async readProjectJobStop(job: ClaimedScheduledJob, projectId: string): Promise<ProjectJobStop | null> {
    try {
      return await this.deps.settings.projectJobStop(job.tenantId, job.userId, projectId);
    } catch (error) {
      this.deps.logger.error({ error, jobId: job.jobId, projectId }, "Failed to read the project access of a scheduled job");
      return null;
    }
  }

  /**
   * Pause a project job whose creator has no editor access to the project,
   * or whose project is archived, and write an audit event. Best-effort:
   * after a failure the job stays on, and its next run is refused and tries
   * the pause again.
   */
  private async pauseForProject(job: ClaimedScheduledJob, reason: ProjectJobStop): Promise<void> {
    let paused: boolean;
    try {
      paused = await this.deps.settings.pauseJobForProject(job.tenantId, job.jobId, job.revision, reason, {
        tenantId: job.tenantId,
        sessionId: null,
        userId: job.userId,
        type: "scheduler.job.disabled",
        payload: { jobId: job.jobId, projectId: job.projectId, reason, disabled: true }
      });
    } catch (error) {
      this.deps.logger.error({ error, jobId: job.jobId, reason }, "Failed to pause a scheduled job of a project");
      return;
    }
    if (!paused) return;

    this.deps.logger.warn(
      { jobId: job.jobId, tenantId: job.tenantId, userId: job.userId, projectId: job.projectId, reason },
      "Scheduled job paused: its project refused the run"
    );
  }

  /**
   * Takes the lease of the scheduled turn and starts its heartbeat. The caps
   * are those of interactive turns. When the heartbeat loses the lease (a stop,
   * a security change, an expiry), the runtime turn of this execution stops.
   *
   * `stopIfTimedOut` runs after the lease is taken: a slow admission can end
   * after the watchdog fired, or after it gave up on the job. Then no runtime
   * session uses the lease yet, so it is released at once, and no heartbeat
   * renews it.
   */
  private async admitScheduledTurn(
    job: ClaimedScheduledJob,
    sessionId: string,
    runtime: SchedulerRuntimeAdapter,
    turn: ScheduledTurnHandle,
    stopIfTimedOut: () => void
  ): Promise<SessionExecution> {
    const admission = this.deps.turnAdmission;
    let lease: TurnExecutionLease;
    try {
      lease = await TurnExecutionLease.acquire({
        executions: admission.executions,
        actor: { tenantId: job.tenantId, sessionId, userId: job.userId },
        settings: admission,
        turnContext: "scheduled",
        onReleaseError: (error) =>
          this.deps.logger.error({ error, jobId: job.jobId, sessionId }, "Failed to release scheduled execution lease")
      });
    } catch (error) {
      if (error instanceof SessionExecutionError && error.code === "running_turn_limit") {
        throw new TurnLimitRefusal(RUNNING_TURN_LIMIT_RUN_ERROR, { cause: error });
      }
      throw error;
    }
    turn.lease = lease;
    try {
      stopIfTimedOut();
    } catch (error) {
      await lease.release();
      throw error;
    }
    lease.startHeartbeat({
      onError: (error) => this.deps.logger.warn({ error, jobId: job.jobId, sessionId }, "Scheduled execution heartbeat failed"),
      onLost: async () => {
        this.deps.logger.warn({ jobId: job.jobId, sessionId }, "Scheduled execution lease lost; stopping the turn");
        await lease.stopRuntime(runtime);
      }
    });
    return lease.execution;
  }

  /** Spends one unit of the daily turn quota of the owner and the tenant. */
  private async consumeTurnQuota(job: ClaimedScheduledJob): Promise<void> {
    let exceeded: Awaited<ReturnType<ScheduledTurnAdmission["limits"]["consumeTurnQuota"]>>;
    try {
      exceeded = await this.deps.turnAdmission.limits.consumeTurnQuota({ userId: job.userId, tenantId: job.tenantId });
    } catch (error) {
      if (error instanceof RequestLimitsUnavailableError) {
        throw new TurnLimitRefusal(TURN_LIMITS_UNAVAILABLE_RUN_ERROR, { cause: error });
      }
      throw error;
    }
    if (exceeded) throw new TurnLimitRefusal(TURN_QUOTA_RUN_ERROR);
  }

  /**
   * Recover real token usage. AG-UI events carry no usage. The in-process
   * runtime adapter saves it on the assistant row during the turn, so read the
   * row instead of recording 0. The job-run ledger backs the scheduler's
   * separate usage accounting. Also read after a failed turn, because the
   * provider may have charged for part of it.
   */
  private async readTurnUsage(
    job: ScheduledJobRecord,
    transcript: TurnTranscript
  ): Promise<{ inputTokens: number; outputTokens: number }> {
    try {
      const persisted = await this.deps.messages.getOwned(job.tenantId, transcript.messageId, job.userId);
      if (persisted?.tokenUsage) {
        return {
          inputTokens: persisted.tokenUsage.inputTokens,
          outputTokens: persisted.tokenUsage.outputTokens
        };
      }
    } catch (usageError) {
      this.deps.logger.warn(
        { error: usageError, jobId: job.jobId },
        "Failed to read scheduled-turn token usage; recording 0"
      );
    }
    return { inputTokens: 0, outputTokens: 0 };
  }

  /**
   * Releases the per-run runtime.
   *
   * Each firing creates a new session (see executeJob), and nothing else
   * reclaims its runtime. Without this call, a completed run leaves a warm
   * runtime, and a live E2B sandbox if the job touched files, until
   * RUNTIME_IDLE_TIMEOUT_MS.
   *
   * The worker does not delete the checkpoint thread. Scheduled session
   * retention (`cleanupExpiredScheduledSessions`) deletes it with the session,
   * SCHEDULED_SESSION_RETENTION_DAYS after the last activity. An eager delete
   * here would be a check and then a write with no lock between them: after a
   * Stop or a lease expiry, the owner can start a turn on this session on any
   * replica, and a delete that started before that would remove the new
   * turn's checkpoints. The cost is storage: one thread for each run, kept for
   * the retention window. The `sessions` and `messages` rows stay too:
   * `scheduled_job_runs` references the session, and the owner can read the
   * transcript and continue the chat.
   *
   * Best-effort: reclamation must never change a run's recorded outcome.
   *
   * No lease means no runtime: the runtime session is created only after
   * admission. The abort names the execution of this job, so it cannot stop a
   * newer turn of the session.
   *
   * The abort runs UNCONDITIONALLY, also after a watchdog timeout. "Timed out"
   * does not mean "aborted": the watchdog aborts only when the job had a lease
   * at that time, its abort can throw, and it can hang. abortSession is
   * idempotent (it does nothing for a session or execution that it does not
   * hold), so the second call on the normal timeout path costs a map lookup.
   */
  private async reclaimScheduledSession(
    job: ScheduledJobRecord,
    sessionId: string | null,
    turn: ScheduledTurnHandle
  ): Promise<void> {
    const { adapter, lease } = turn;
    if (!sessionId || !adapter || !lease) return;
    const { execution } = lease;
    try {
      await adapter.abortSession({
        tenantId: job.tenantId, sessionId, userId: job.userId, executionId: execution.executionId
      });
    } catch (error) {
      // Idle teardown still reclaims the runtime.
      this.deps.logger.warn(
        { error, jobId: job.jobId, sessionId },
        "Failed to release scheduled-run runtime; falling back to idle teardown"
      );
    }
  }

  /**
   * Writes the run's outcome, its failure count, a failure-limit disable and
   * their audit events in one guarded write. The run event is written only
   * when this call finished the run. Another writer can have finished it
   * first: the stale-run sweep writes the event of a run that it fails, and
   * then the owner can delete the job, so a missing run can already have its
   * event. So each run has at most one terminal audit event, and a run whose
   * job was deleted before it finished has none.
   */
  private async recordJobOutcome(
    job: ClaimedScheduledJob,
    outcome: {
      runId: string;
      sessionId: string | null;
      status: "completed" | "failed";
      durationMs: number;
      errorMessage: string | null;
      summary: string | null;
      inputTokens: number;
      outputTokens: number;
      countsTowardDisable: boolean;
    }
  ): Promise<void> {
    const { runId, sessionId, status, durationMs, errorMessage, summary, inputTokens, outputTokens } =
      outcome;
    const threshold = this.options.maxConsecutiveFailures ?? 0;

    let finished: FinishJobRunResult;
    try {
      finished = await this.deps.settings.finishJobRun({
        tenantId: job.tenantId,
        jobId: job.jobId,
        runId,
        revision: job.revision,
        status,
        durationMs,
        inputTokens,
        outputTokens,
        errorMessage,
        summary,
        counts: status === "completed" || outcome.countsTowardDisable,
        disableAtFailures: threshold
      }, (result) => {
        const events: AuditEventInput[] = [{
          tenantId: job.tenantId,
          sessionId,
          userId: job.userId,
          type: status === "completed" ? "scheduler.job.run.completed" : "scheduler.job.run.failed",
          payload: {
            jobId: job.jobId,
            runId,
            scheduledFor: job.scheduledFor,
            durationMs,
            ...(job.projectId ? { projectId: job.projectId } : {}),
            ...(errorMessage ? { errorMessage } : {})
          }
        }];
        if (result.disabled) {
          events.push({
            tenantId: job.tenantId,
            sessionId: null,
            userId: job.userId,
            type: "scheduler.job.disabled",
            payload: {
              jobId: job.jobId,
              reason: "repeated_failures",
              consecutiveFailures: result.consecutiveFailures,
              threshold,
              disabled: true
            }
          });
        }
        return events;
      });
    } catch (error) {
      // The run and its events roll back together. The run stays pending, so
      // the stale-run sweep fails it and writes its audit event.
      this.deps.logger.error({ error, runId }, "Failed to complete job run record");
      return;
    }
    if (finished.status === "already_finished") {
      this.deps.logger.warn(
        { runId, jobId: job.jobId, status },
        "Scheduled job run was already finished, by the stale-run sweep; outcome not saved"
      );
      return;
    }
    if (finished.status === "missing") {
      this.deps.logger.warn(
        { runId, jobId: job.jobId, status },
        "Scheduled job was deleted during the run; outcome not saved"
      );
      return;
    }

    // Poison-job guard: the finish disabled a job that failed too many times
    // in a row, so a perpetually-failing per-minute cron can't re-fire every
    // tick forever.
    if (!finished.disabled) return;
    const failures = finished.consecutiveFailures;
    this.deps.logger.error(
      { jobId: job.jobId, failures, threshold },
      "Scheduled job hit the consecutive-failure limit; disabled"
    );
  }
}
