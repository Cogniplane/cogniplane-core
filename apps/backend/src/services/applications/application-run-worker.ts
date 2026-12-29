import type { ApplicationExecutorKind, PinnedInputSnapshot } from "@cogniplane/shared-types";
import { hasRequiredColumns, inputTypes, freshnessLimit } from "./input-contract.js";
import type { FastifyBaseLogger } from "fastify";

import { type Pool, withTransaction } from "../../lib/db.js";
import { uuidv7 } from "../../lib/uuid.js";
import type { ApplicationExecutor, ExecutorInputDataset } from "./application-executor.js";
import { ApplicationExecutorError } from "./application-executor.js";
import type { DatasetIngestionService } from "./dataset-ingestion.js";
import type { ApplicationActionStore } from "./application-action-store.js";
import type { ApplicationPolicyGuard } from "./application-policy.js";
import {
  ApplicationOutputContractError,
  validateExecutionOutputAgainstManifest,
  verifyReleaseRuntimeAndHash
} from "./application-sql.js";
import type { ApplicationStore } from "./application-store.js";
import { type ApplicationTriggerStore, EVENT_PAYLOAD_RETENTION_DAYS } from "./application-trigger-store.js";
import { CsvValidationError, type DatasetStore, validateInputCsvContent } from "./dataset-store.js";

// Compare complete runtime tuples before the limit. A different worker
// may still serve the release during an upgrade.
const COMPATIBLE_RELEASE = `EXISTS (
  SELECT FROM jsonb_to_recordset($2::jsonb) AS runtime(kind text, engine text, template text)
   WHERE (rel.executor_kind,rel.engine_version,rel.template_version) = (runtime.kind,runtime.engine,runtime.template)
)`;

export type ApplicationRunWorkerDeps = {
  db: Pool;
  maintenanceDb: Pool;
  applications: ApplicationStore;
  datasets: DatasetStore;
  /** Turns stored events into runs. */
  triggers?: Pick<ApplicationTriggerStore, "processEvent">;
  /** Ends approval requests past their deadline. */
  actions?: Pick<ApplicationActionStore, "expireAction">;
  ingestion?: DatasetIngestionService;
  executors: readonly ApplicationExecutorKind[];
  healthyExecutors?: () => Promise<readonly ApplicationExecutorKind[]>;
  executor: ApplicationExecutor;
  policyGuard: ApplicationPolicyGuard;
  logger: Pick<FastifyBaseLogger, "info" | "warn" | "error" | "debug">;
  pollIntervalMs?: number;
  leaseDurationMs?: number;
  maxAggregateInputBytes?: number;
  killSandboxById?: (sandboxId: string) => Promise<void>;
};

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_LEASE_DURATION_MS = 180_000;
const DEFAULT_MAX_AGGREGATE_INPUT_BYTES = 50 * 1024 * 1024;
const BATCH_LIMIT = 10;
const EVENT_BATCH_LIMIT = 50;
const PAYLOAD_CLEANUP_INTERVAL_MS = 60 * 60_000;
const MAX_CONCURRENT_SYNCS = 4;

export class ApplicationRunWorker {
  readonly workerOwnerId = `app-worker-${uuidv7()}`;
  private timer: NodeJS.Timeout | null = null;
  private activeTick: Promise<unknown> | null = null;
  private closed = false;
  private activeSyncDiscovery: Promise<unknown> | null = null;
  private lastPayloadCleanupMs = 0;
  private readonly syncsByTenant = new Map<string, Promise<boolean>>();
  private readonly syncAbort = new AbortController();

  constructor(private readonly deps: ApplicationRunWorkerDeps) {}

  private async healthyRuntimes() {
    const kinds = await this.deps.healthyExecutors?.() ?? this.deps.executors;
    return JSON.stringify(kinds.map(kind => {
      const runtime = this.deps.executor.getRuntimeDescriptor?.(kind) ?? this.deps.executor;
      return { kind, engine: runtime.engineVersion, template: runtime.templateVersion };
    }));
  }

  start(): void {
    if (this.timer || this.closed) return;
    const interval = this.deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.timer = setInterval(() => {
      void this.tick();
      void this.syncTick();
    }, interval);
    this.timer.unref?.();
    void this.tick();
    void this.syncTick();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.syncAbort.abort();
    await Promise.all([this.activeTick, this.activeSyncDiscovery]);
    await Promise.all(this.syncsByTenant.values());
  }

  async tick(): Promise<{ enqueued: number; reclaimed: number; processed: number }> {
    if (this.activeTick || this.closed) return { enqueued: 0, reclaimed: 0, processed: 0 };
    const run = (async () => {
      try {
        const reclaimed = await this.reclaimExpiredLeases();
        if (this.deps.executors.includes("e2b_duckdb")) await this.drainSandboxCleanup();
        await this.expireDueActions();
        await this.clearOldEventPayloads();
        const runtimes = await this.healthyRuntimes();
        if (this.closed) return { enqueued: 0, reclaimed, processed: 0 };
        const enqueued = (await this.enqueueDueScheduledApps(runtimes)) + (await this.processDueEvents(runtimes));
        const processed = await this.processQueuedRuns(runtimes);
        return { enqueued, reclaimed, processed };
      } catch (error) {
        this.deps.logger.error({ err: error }, "application run worker tick failed");
        return { enqueued: 0, reclaimed: 0, processed: 0 };
      }
    })();
    this.activeTick = run.finally(() => {
      this.activeTick = null;
    });
    return run;
  }

  private async reclaimExpiredLeases(): Promise<number> {
    const expired = await this.deps.maintenanceDb.query<{
      tenant_id: string;
      run_id: string;
      attempt_id: string;
    }>(
      `SELECT r.tenant_id, r.run_id, r.current_attempt_id AS attempt_id
       FROM application_runs r
       JOIN application_run_attempts a
         ON a.tenant_id = r.tenant_id AND a.attempt_id = r.current_attempt_id
       WHERE r.status = 'running'
         AND (a.status IN ('claimed', 'running') OR (a.status = 'fenced' AND a.error_code = 'attempt_lease_expired'))
         AND a.lease_expires_at <= NOW()
       ORDER BY a.lease_expires_at ASC
       LIMIT $1`,
      [BATCH_LIMIT]
    );

    let count = 0;
    for (const row of expired.rows) {
      try {
        const res = await this.deps.applications.reclaimExpiredAttempt(row.tenant_id, row.run_id, row.attempt_id);
        if (res.reclaimed) count += 1;
      } catch (error) {
        this.deps.logger.warn({ err: error, runId: row.run_id }, "failed to reclaim expired application run attempt");
      }
    }

    // Reclaim stale abandoned test executions so crashed/killed runner processes
    // release daily budget reservations and enqueue sandbox cleanup (H2).
    await withTransaction(this.deps.maintenanceDb, async (client) => {
      const abandonedTests = await client.query<{ tenant_id: string; sandbox_id: string | null }>(
        `UPDATE application_test_executions
         SET status = 'failed',
             executor_duration_ms = COALESCE(executor_duration_ms, reserved_ms),
             reserved_ms = 0,
             finished_at = COALESCE(finished_at, now())
         WHERE status = 'running'
           AND started_at < NOW() - make_interval(secs => GREATEST(60.0, reserved_ms / 1000.0 + 120.0))
         RETURNING tenant_id, sandbox_id`
      );
      for (const row of abandonedTests.rows) {
        if (row.sandbox_id) {
          await client.query(
            `INSERT INTO application_sandbox_cleanup (tenant_id, sandbox_id, attempts, next_attempt_at, last_error)
             VALUES ($1, $2, 0, now() + INTERVAL '5 seconds', 'test_execution_abandoned')
             ON CONFLICT DO NOTHING`,
            [row.tenant_id, row.sandbox_id]
          );
        }
      }
    }).catch((error) => {
      this.deps.logger.warn({ err: error }, "failed to reclaim abandoned application test executions");
    });

    return count;
  }

  private async drainSandboxCleanup(): Promise<void> {
    const killFn = this.deps.killSandboxById ?? this.deps.executor.killSandbox?.bind(this.deps.executor);
    if (!killFn) return;
    const rows = await withTransaction(this.deps.maintenanceDb, async (client) => {
      const res = await client.query<{ tenant_id: string; sandbox_id: string }>(
        `SELECT tenant_id, sandbox_id
         FROM application_sandbox_cleanup
         WHERE next_attempt_at <= NOW()
         ORDER BY next_attempt_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [BATCH_LIMIT]
      );
      if (res.rowCount && res.rowCount > 0) {
        await client.query(
          `UPDATE application_sandbox_cleanup c
           SET attempts = c.attempts + 1,
               next_attempt_at = NOW() + INTERVAL '5 minutes'
           FROM (SELECT unnest($1::text[]) AS tenant_id, unnest($2::text[]) AS sandbox_id) k
           WHERE c.tenant_id = k.tenant_id AND c.sandbox_id = k.sandbox_id`,
          [res.rows.map((r) => r.tenant_id), res.rows.map((r) => r.sandbox_id)]
        );
      }
      return res.rows;
    }).catch(() => [] as Array<{ tenant_id: string; sandbox_id: string }>);

    for (const row of rows) {
      try {
        await killFn(row.sandbox_id);
        await this.deps.maintenanceDb.query(
          `DELETE FROM application_sandbox_cleanup WHERE tenant_id = $1 AND sandbox_id = $2`,
          [row.tenant_id, row.sandbox_id]
        );
      } catch (error) {
        this.deps.logger.warn({ err: error, sandboxId: row.sandbox_id }, "sandbox cleanup retry failed");
      }
    }
  }

  /**
   * Starts the due dataset syncs that fit in the free slots, and waits for
   * the ones it started. It is separate from `tick`, so a slow source never
   * delays application runs. A later call fills the slots that are free by
   * then. One sync per tenant: a tenant with slow sources cannot take every
   * slot.
   */
  async syncTick(): Promise<number> {
    if (!this.deps.ingestion || this.closed || this.activeSyncDiscovery) return 0;
    const ingestion = this.deps.ingestion;
    const discovery = (async (): Promise<Array<Promise<boolean>>> => {
      try {
        return await this.startDueDatasetSyncs(ingestion);
      } catch (error) {
        this.deps.logger.error({ err: error }, "application dataset sync tick failed");
        return [];
      }
    })();
    this.activeSyncDiscovery = discovery.finally(() => {
      this.activeSyncDiscovery = null;
    });
    const started = await discovery;
    const results = await Promise.all(started);
    return results.filter(Boolean).length;
  }

  private async startDueDatasetSyncs(
    ingestion: Pick<DatasetIngestionService, "syncProxyMcpDataset">
  ): Promise<Array<Promise<boolean>>> {
    const freeSlots = MAX_CONCURRENT_SYNCS - this.syncsByTenant.size;
    if (freeSlots <= 0) return [];
    const due = await this.deps.maintenanceDb.query<{
      tenant_id: string;
      dataset_id: string;
    }>(
      `SELECT tenant_id, dataset_id
       FROM (
         SELECT DISTINCT ON (d.tenant_id) d.tenant_id, d.dataset_id, d.next_sync_at
         FROM datasets d
         WHERE d.source_kind = 'proxy_mcp'
           AND d.sync_enabled = true
           AND d.tenant_id <> ALL($2::text[])
           AND (
             d.last_sync_status <> 'running'
             OR NOT EXISTS (
               SELECT 1
               FROM dataset_sync_runs r
               WHERE r.tenant_id = d.tenant_id
                 AND r.dataset_id = d.dataset_id
                 AND r.status = 'running'
                 AND (r.lease_expires_at IS NULL OR r.lease_expires_at > clock_timestamp())
             )
           )
           AND (d.next_sync_at IS NULL OR d.next_sync_at <= NOW())
         ORDER BY d.tenant_id, d.next_sync_at ASC NULLS FIRST
       ) due
       ORDER BY next_sync_at ASC NULLS FIRST
       LIMIT $1`,
      [freeSlots, [...this.syncsByTenant.keys()]]
    );

    const started: Array<Promise<boolean>> = [];
    for (const row of due.rows) {
      if (this.closed || this.syncsByTenant.size >= MAX_CONCURRENT_SYNCS) break;
      if (this.syncsByTenant.has(row.tenant_id)) continue;
      const sync = this.runDatasetSync(ingestion, row.tenant_id, row.dataset_id).finally(() => {
        this.syncsByTenant.delete(row.tenant_id);
      });
      this.syncsByTenant.set(row.tenant_id, sync);
      started.push(sync);
    }
    return started;
  }

  private async runDatasetSync(
    ingestion: Pick<DatasetIngestionService, "syncProxyMcpDataset">,
    tenantId: string,
    datasetId: string
  ): Promise<boolean> {
    try {
      await ingestion.syncProxyMcpDataset(tenantId, datasetId, {
        onlyIfDue: true,
        leaseOwner: this.workerOwnerId,
        signal: this.syncAbort.signal
      });
      return true;
    } catch (error) {
      this.deps.logger.warn({ err: error, datasetId }, "failed to run scheduled proxy MCP dataset sync");
      return false;
    }
  }

  private async enqueueDueScheduledApps(runtimes: string): Promise<number> {
    const due = await this.deps.maintenanceDb.query<{
      tenant_id: string;
      application_id: string;
    }>(
      `SELECT tenant_id, application_id
       FROM applications
       WHERE status = 'active'
         AND active_release_id IS NOT NULL
         AND report_state='active'
         AND schedule_cron IS NOT NULL
         AND next_run_at IS NOT NULL
         AND next_run_at <= NOW()
         AND EXISTS (
           SELECT 1 FROM application_releases rel
           WHERE rel.tenant_id = applications.tenant_id AND rel.release_id = applications.active_release_id
             AND ${COMPATIBLE_RELEASE}
         )
       ORDER BY next_run_at ASC
       LIMIT $1`,
      [BATCH_LIMIT, runtimes]
    );

    let count = 0;
    for (const row of due.rows) {
      try {
        const queued = await this.deps.applications.enqueueDueScheduledRun(row.tenant_id, row.application_id);
        if (queued) count += 1;
      } catch (error) {
        this.deps.logger.warn({ err: error, applicationId: row.application_id }, "failed to enqueue scheduled application run");
      }
    }
    return count;
  }

  /** Ends approval requests past their deadline. The approval route checks the deadline too. */
  private async expireDueActions(): Promise<void> {
    if (!this.deps.actions) return;
    const due = await this.deps.maintenanceDb.query<{ tenant_id: string; action_id: string }>(
      `SELECT tenant_id, action_id
       FROM application_run_actions
       WHERE status = 'pending_approval' AND expires_at <= clock_timestamp()
       ORDER BY expires_at
       LIMIT $1`,
      [EVENT_BATCH_LIMIT]
    );
    for (const row of due.rows) {
      try {
        await this.deps.actions.expireAction(row.tenant_id, row.action_id);
      } catch (error) {
        this.deps.logger.warn({ err: error, actionId: row.action_id }, "failed to expire an application approval request");
      }
    }
  }

  /**
   * Turns due events into runs. The applications take turns, so the backlog of
   * one webhook does not delay the events of the others.
   */
  private async processDueEvents(runtimes: string): Promise<number> {
    if (!this.deps.triggers) return 0;
    const due = await this.deps.maintenanceDb.query<{ tenant_id: string; event_id: string }>(
      `SELECT tenant_id, event_id
       FROM (
         SELECT tenant_id, event_id, received_at,
                row_number() OVER (PARTITION BY tenant_id, application_id ORDER BY received_at, event_id) AS turn
         FROM application_events
         WHERE status = 'pending' AND next_attempt_at <= clock_timestamp()
           AND EXISTS (
             SELECT 1 FROM applications app
             LEFT JOIN application_releases rel ON rel.tenant_id = app.tenant_id AND rel.release_id = app.active_release_id
             WHERE app.tenant_id = application_events.tenant_id AND app.application_id = application_events.application_id
               AND (rel.release_id IS NULL OR ${COMPATIBLE_RELEASE})
           )
       ) waiting
       ORDER BY turn, received_at
       LIMIT $1`,
      [EVENT_BATCH_LIMIT, runtimes]
    );
    let created = 0;
    for (const row of due.rows) {
      if (this.closed) break;
      try {
        const outcome = await this.deps.triggers.processEvent(row.tenant_id, row.event_id);
        if (outcome.kind === "run_created") created += 1;
      } catch (error) {
        this.deps.logger.warn({ err: error, eventId: row.event_id }, "failed to process an application event");
      }
    }
    return created;
  }

  /** The event row stays, so a very late second delivery still starts no run. */
  private async clearOldEventPayloads(): Promise<void> {
    if (!this.deps.triggers || Date.now() - this.lastPayloadCleanupMs < PAYLOAD_CLEANUP_INTERVAL_MS) return;
    this.lastPayloadCleanupMs = Date.now();
    try {
      await this.deps.maintenanceDb.query(
        `UPDATE application_events SET payload_text = NULL
         WHERE payload_text IS NOT NULL AND received_at < now() - make_interval(days => $1::int)`,
        [EVENT_PAYLOAD_RETENTION_DAYS]
      );
    } catch (error) {
      this.deps.logger.warn({ err: error }, "failed to delete old application event payloads");
    }
  }

  private async processQueuedRuns(runtimes: string): Promise<number> {
    const queued = await this.deps.maintenanceDb.query<{ tenant_id: string; run_id: string }>(
      `SELECT tenant_id, run_id
       FROM application_runs
       WHERE status = 'queued'
         AND EXISTS (
           SELECT 1 FROM application_releases rel
           WHERE rel.tenant_id = application_runs.tenant_id AND rel.release_id = application_runs.release_id
             AND ${COMPATIBLE_RELEASE}
         )
       ORDER BY created_at ASC
       LIMIT $1`,
      [BATCH_LIMIT, runtimes]
    );

    let processed = 0;
    const leaseDurationMs = this.deps.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;

    for (const candidate of queued.rows) {
      // A single calculation can outlast the health check interval. Rebuild
      // the batch on the next tick if capacity changed since selection.
      if (this.closed) break;
      const current = await this.healthyRuntimes();
      if (this.closed || current !== runtimes) break;
      const claimed = await this.deps.applications.claimRunAttempt(
        candidate.tenant_id,
        candidate.run_id,
        this.workerOwnerId,
        leaseDurationMs
      );
      if (!claimed) continue;
      processed += 1;
      await this.executeClaimedRun(claimed, leaseDurationMs);
    }

    return processed;
  }

  private async executeClaimedRun(
    claimed: NonNullable<Awaited<ReturnType<ApplicationStore["claimRunAttempt"]>>>,
    leaseDurationMs: number
  ): Promise<void> {
    const { run, attempt, release, application, pinnedInputs: existingPinnedInputs } = claimed;
    let heartbeat: NodeJS.Timeout | null = null;
    let leaseLost = false;
    let leaseExpiresAtMs = Date.now() + leaseDurationMs;
    const isLeaseExpired = (): boolean => leaseLost || Date.now() >= leaseExpiresAtMs;
    const renewMs = Math.max(2_000, Math.floor(leaseDurationMs / 3));
    let execStartTime = 0;

    try {
      heartbeat = setInterval(() => {
        const renewStartedAtMs = Date.now();
        void this.deps.applications
          .renewRunLease(run.tenantId, run.runId, attempt.attemptId, attempt.fencingToken, leaseDurationMs)
          .then((renewed) => {
            if (renewed === true) {
              leaseExpiresAtMs = Math.max(leaseExpiresAtMs, renewStartedAtMs + leaseDurationMs);
            } else if (renewed === false) {
              leaseLost = true;
              if (heartbeat) {
                clearInterval(heartbeat);
                heartbeat = null;
              }
              this.deps.logger.warn(
                { tenantId: run.tenantId, runId: run.runId, attemptId: attempt.attemptId },
                "Application run attempt lease was lost during execution"
              );
            }
          })
          .catch((err: unknown) => {
            this.deps.logger.warn(
              { err, tenantId: run.tenantId, runId: run.runId, attemptId: attempt.attemptId },
              "Application run attempt lease renewal failed"
            );
            if (Date.now() >= leaseExpiresAtMs) {
              leaseLost = true;
              if (heartbeat) {
                clearInterval(heartbeat);
                heartbeat = null;
              }
            }
          });
      }, renewMs);
      heartbeat.unref?.();

      const integrity = verifyReleaseRuntimeAndHash(release, this.deps.executor);
      if (!integrity.ok) {
        await this.deps.applications.failAttempt({
          tenantId: run.tenantId,
          runId: run.runId,
          attemptId: attempt.attemptId,
          fencingToken: attempt.fencingToken,
          status: "refused",
          errorCode: "runtime_version_mismatch",
          errorMessage: integrity.reason
        });
        return;
      }

      if (
        application.status !== "active" ||
        application.mandateVersion !== run.mandateVersion ||
        release.status !== "approved" ||
        release.mandateVersion !== run.mandateVersion ||
        application.activeReleaseId !== release.releaseId
      ) {
        await this.deps.applications.failAttempt({
          tenantId: run.tenantId,
          runId: run.runId,
          attemptId: attempt.attemptId,
          fencingToken: attempt.fencingToken,
          status: "refused",
          errorCode: "mandate_or_release_invalid",
          errorMessage: "Application mandate or release is no longer active."
        });
        return;
      }

      const policy = await this.deps.policyGuard.checkRunKillSwitch({
        tenantId: run.tenantId,
        applicationId: application.applicationId,
        slug: application.slug,
        runId: run.runId
      });
      await this.deps.applications.recordRunEvent?.({
        tenantId: run.tenantId,
        runId: run.runId,
        attemptId: attempt.attemptId,
        eventType: "policy.checked",
        severity: policy.allowed ? "info" : "warn",
        attributes: {
          stage: "pre_execution",
          allowed: policy.allowed,
          mode: policy.mode,
          matchedRuleId: policy.matchedRuleId
        }
      });
      if (!policy.allowed) {
        await this.deps.applications.failAttempt({
          tenantId: run.tenantId,
          runId: run.runId,
          attemptId: attempt.attemptId,
          fencingToken: attempt.fencingToken,
          status: "refused",
          errorCode: "policy_kill_switch",
          errorMessage: "Blocked by Policy Center kill-switch rule."
        });
        return;
      }

      const inputDatasets: ExecutorInputDataset[] = [];
      const inputSnapshotIds: Record<string, string> = {};
      const pinnedToPersist: Record<string, PinnedInputSnapshot> = {};
      let oldestSnapshotAt: Date | null = null;
      let totalInputBytes = 0;
      const maxAggregateBytes = this.deps.maxAggregateInputBytes ?? DEFAULT_MAX_AGGREGATE_INPUT_BYTES;
      const refMs = new Date(run.referenceTime).getTime();

      for (const dsSpec of release.manifest.inputs) {
        const datasetMeta = await this.deps.datasets.getDataset(run.tenantId, dsSpec.datasetId);
        const pinned = existingPinnedInputs?.[dsSpec.alias] ?? null;
        const snapshot = pinned
          ? await this.deps.datasets.getSnapshotById(run.tenantId, pinned.snapshotId)
          : await this.deps.datasets.getLatestSnapshot(run.tenantId, dsSpec.datasetId, Boolean(application.builderDatasetId), new Date(run.referenceTime));

        if (!snapshot) {
          await this.deps.applications.failAttempt({
            tenantId: run.tenantId,
            runId: run.runId,
            attemptId: attempt.attemptId,
            fencingToken: attempt.fencingToken,
            status: "failed",
            errorCode: "missing_dataset_snapshot",
            errorMessage: `Input dataset "${dsSpec.alias}" has no available snapshot.`
          });
          return;
        }
        if (
          snapshot.datasetId !== dsSpec.datasetId ||
          (pinned && (snapshot.checksumSha256 !== pinned.checksumSha256 ||
            pinned.datasetId !== dsSpec.datasetId || pinned.snapshotId !== snapshot.snapshotId ||
            pinned.version !== snapshot.version || pinned.sourceFormat !== snapshot.sourceFormat))
        ) {
          await this.deps.applications.failAttempt({
            tenantId: run.tenantId,
            runId: run.runId,
            attemptId: attempt.attemptId,
            fencingToken: attempt.fencingToken,
            status: "failed",
            errorCode: "snapshot_checksum_mismatch",
            errorMessage: `Pinned snapshot for "${dsSpec.alias}" failed integrity check.`
          });
          return;
        }
        if (snapshot.storageReleasedAt) {
          await this.deps.applications.failAttempt({
            tenantId: run.tenantId,
            runId: run.runId,
            attemptId: attempt.attemptId,
            fencingToken: attempt.fencingToken,
            status: "failed",
            errorCode: "expired_dataset_snapshot",
            errorMessage: `The snapshot of input dataset "${dsSpec.alias}" is past its retention period.`
          });
          return;
        }

        const snapTime = new Date(snapshot.sourceSnapshotAt);
        // A later sync that found this snapshot unchanged proves that it was
        // still current then. A check after the reference time counts as
        // current at the reference time.
        const verifiedAt = [
          pinned?.sourceVerifiedAt,
          datasetMeta?.verifiedSnapshotId === snapshot.snapshotId ? datasetMeta.sourceVerifiedAt : null
        ].reduce((latest, at) => (at ? Math.max(latest, new Date(at).getTime()) : latest), 0);
        const freshAsOfMs = Math.max(snapTime.getTime(), Math.min(verifiedAt, refMs));
        if (snapTime.getTime() > refMs) {
          await this.deps.applications.failAttempt({
            tenantId: run.tenantId,
            runId: run.runId,
            attemptId: attempt.attemptId,
            fencingToken: attempt.fencingToken,
            status: "failed",
            errorCode: "future_dataset_snapshot",
            errorMessage: `Input dataset "${dsSpec.alias}" snapshot timestamp is after reference time.`
          });
          return;
        }

        const effectiveMaxAgeSec = freshnessLimit(dsSpec.maxAgeSeconds, datasetMeta?.maxFreshnessSeconds);
        if (effectiveMaxAgeSec !== null && refMs - freshAsOfMs > effectiveMaxAgeSec * 1000) {
          await this.deps.applications.failAttempt({
            tenantId: run.tenantId,
            runId: run.runId,
            attemptId: attempt.attemptId,
            fencingToken: attempt.fencingToken,
            status: "failed",
            errorCode: "stale_dataset_snapshot",
            errorMessage: `Input dataset "${dsSpec.alias}" snapshot exceeded freshness limit.`
          });
          return;
        }

        if (!hasRequiredColumns(dsSpec, snapshot.schema)) {
          await this.deps.applications.failAttempt({
            tenantId: run.tenantId,
            runId: run.runId,
            attemptId: attempt.attemptId,
            fencingToken: attempt.fencingToken,
            status: "failed",
            errorCode: "missing_required_columns",
            errorMessage: `Input dataset "${dsSpec.alias}" is missing required columns.`
          });
          return;
        }

        totalInputBytes += snapshot.fileSizeBytes;
        if (totalInputBytes > maxAggregateBytes) {
          await this.deps.applications.failAttempt({
            tenantId: run.tenantId,
            runId: run.runId,
            attemptId: attempt.attemptId,
            fencingToken: attempt.fencingToken,
            status: "failed",
            errorCode: "input_size_limit_exceeded",
            errorMessage: "Aggregate input dataset size exceeds execution limit."
          });
          return;
        }

        if (isLeaseExpired()) return;
        const bytes = await this.deps.datasets.readSnapshotBytes(snapshot);
        if (snapshot.sourceFormat === "csv") {
          try {
            validateInputCsvContent(bytes, {
              requiredNonNullColumns: dsSpec.requiredNonNullColumns,
              columnTypes: dsSpec.columnTypes,
              allowEmpty: snapshot.rowCount === 0 && datasetMeta?.sourceKind === "proxy_mcp"
            });
          } catch (csvError) {
            if (csvError instanceof CsvValidationError) {
              await this.deps.applications.failAttempt({
                tenantId: run.tenantId,
                runId: run.runId,
                attemptId: attempt.attemptId,
                fencingToken: attempt.fencingToken,
                status: "failed",
                errorCode: "invalid_dataset_values",
                errorMessage: csvError.message
              });
              return;
            }
            throw csvError;
          }
        }
        inputSnapshotIds[dsSpec.alias] = snapshot.snapshotId;
        pinnedToPersist[dsSpec.alias] = {
          snapshotId: snapshot.snapshotId,
          datasetId: snapshot.datasetId,
          version: snapshot.version,
          checksumSha256: snapshot.checksumSha256,
          sourceFormat: snapshot.sourceFormat,
          sourceSnapshotAt: snapshot.sourceSnapshotAt,
          sourceVerifiedAt: verifiedAt > 0 ? new Date(verifiedAt).toISOString() : null,
          schema: snapshot.schema
        };
        inputDatasets.push({
          alias: dsSpec.alias,
          format: snapshot.sourceFormat,
          bytes,
          expectedRowCount: snapshot.rowCount,
          requiredColumns: dsSpec.requiredColumns,
          requiredNonNullColumns: dsSpec.requiredNonNullColumns,
          columnTypes: inputTypes(dsSpec, snapshot.schema)
        });
        if (!oldestSnapshotAt || snapTime < oldestSnapshotAt) {
          oldestSnapshotAt = snapTime;
        }
      }

      if (!existingPinnedInputs) {
        const saved = await this.deps.applications.savePinnedInputs(
          run.tenantId,
          run.runId,
          attempt.attemptId,
          attempt.fencingToken,
          pinnedToPersist
        );
        if (!saved) {
          return;
        }
      }

      if (isLeaseExpired()) return;
      // The condition is part of the approved release. Other triggers ask for a
      // report whatever the data says, so it applies only to a data event.
      const conditionSql = run.triggerKind === "data_event" ? release.manifest.eventCondition?.sqlQuery : undefined;
      execStartTime = Date.now();
      const result = await this.deps.executor.executeDuckDb({
        tenantId: run.tenantId,
        applicationId: application.applicationId,
        runId: run.runId,
        attemptId: attempt.attemptId,
        executor: release.manifest.executor,
        sqlQuery: release.sqlQuery,
        ...(conditionSql ? { conditionSql } : {}),
        referenceTime: run.referenceTime,
        timezone: run.timezone,
        limits: release.manifest.limits,
        maxOutputRows: release.manifest.maxOutputRows,
        fullExportRowLimit: 25_000,
        inputs: inputDatasets,
        onSandboxCreated: async (sandboxId) => {
          const attached = await this.deps.applications.attachAttemptSandbox(
            run.tenantId,
            attempt.attemptId,
            sandboxId,
            attempt.fencingToken
          );
          if (!attached) {
            throw new ApplicationExecutorError(
              "mandate_or_release_invalid",
              "Attempt was cancelled, fenced, or expired before sandbox attachment."
            );
          }
        },
        onSandboxKillFailed: async (sandboxId, reason) => {
          await this.deps.applications.queueSandboxCleanup?.(run.tenantId, sandboxId, reason);
        }
      });

      if (conditionSql && result.conditionMet !== true) {
        // An executor that gives no answer did not check the condition.
        if (result.conditionMet === undefined) {
          throw new ApplicationExecutorError("event_condition_not_checked", "The executor did not check the event condition.");
        }
        await this.deps.applications.finishConditionNotMet({
          tenantId: run.tenantId,
          runId: run.runId,
          attemptId: attempt.attemptId,
          fencingToken: attempt.fencingToken,
          executorStartMs: result.executorStartMs,
          executorDurationMs: result.executorDurationMs,
          inputBytes: result.inputBytes,
          outputBytes: result.outputBytes,
          estimatedCostMicrousd: result.estimatedCostMicrousd
        });
        return;
      }

      validateExecutionOutputAgainstManifest(result.columns, result.rows, release.manifest);
      const previewRows = result.rows.slice(0, release.manifest.maxOutputRows);
      const exportRows = result.fullRows ?? result.rows;
      if (result.totalRowCount > exportRows.length) {
        throw new ApplicationOutputContractError(
          `Query returned ${result.totalRowCount} rows, exceeding the maximum archivable export limit (${exportRows.length}).`
        );
      }
      validateExecutionOutputAgainstManifest(result.columns, exportRows, release.manifest, { maxRowsOverride: 25_000 });

      const fullPayloadBuffer = Buffer.from(
        JSON.stringify({
          columns: result.columns,
          rows: exportRows,
          totalRowCount: result.totalRowCount
        }),
        "utf8"
      );
      // Never publish without the full export artifact if the local lease
      // expired. Settling via failAttempt is a fenced no-op if another worker
      // already took over, and avoids publishing an incomplete result (D20) if
      // a delayed renewal kept the database lease alive.
      if (isLeaseExpired()) {
        await this.deps.applications.failAttempt({
          tenantId: run.tenantId,
          runId: run.runId,
          attemptId: attempt.attemptId,
          fencingToken: attempt.fencingToken,
          status: "failed",
          errorCode: "lease_expired",
          errorMessage: "Execution lease expired before output publication.",
          executorDurationMs: result.executorDurationMs
        });
        return;
      }

      const outputArtifact =
        typeof this.deps.datasets.putOutputArtifact === "function"
          ? await this.deps.datasets.putOutputArtifact(
              run.tenantId,
              application.applicationId,
              run.runId,
              attempt.attemptId,
              fullPayloadBuffer
            )
          : null;

      const runtime = this.deps.executor.getRuntimeDescriptor?.(release.manifest.executor) ?? this.deps.executor;
      await this.deps.applications.publishAttemptOutput({
        tenantId: run.tenantId,
        runId: run.runId,
        attemptId: attempt.attemptId,
        fencingToken: attempt.fencingToken,
        inputSnapshotIds,
        sourceSnapshotAt: oldestSnapshotAt ?? new Date(run.referenceTime),
        columns: result.columns,
        previewRows,
        totalRowCount: result.totalRowCount,
        executorStartMs: result.executorStartMs,
        executorDurationMs: result.executorDurationMs,
        inputBytes: result.inputBytes,
        outputBytes: result.outputBytes,
        estimatedCostMicrousd: result.estimatedCostMicrousd,
        engineVersion: runtime.engineVersion,
        templateVersion: runtime.templateVersion,
        outputStorageKey: outputArtifact?.storageKey ?? null,
        outputChecksumSha256: outputArtifact?.checksumSha256 ?? null
      });
    } catch (error) {
      const code =
        error instanceof ApplicationOutputContractError
          ? error.code
          : error instanceof ApplicationExecutorError
            ? error.code
            : "application_execution_error";
      const message =
        error instanceof ApplicationOutputContractError
          ? error.message
          : error instanceof ApplicationExecutorError
            ? "Sandbox execution failed; check run error code for details."
            : "Application execution failed unexpectedly.";
      const elapsed = execStartTime > 0 ? Math.max(0, Date.now() - execStartTime) : undefined;
      await this.deps.applications
        .failAttempt({
          tenantId: run.tenantId,
          runId: run.runId,
          attemptId: attempt.attemptId,
          fencingToken: attempt.fencingToken,
          status: code === "mandate_or_release_invalid" ? "refused" : "failed",
          errorCode: code,
          errorMessage: message,
          executorDurationMs: elapsed
        })
        .catch(() => undefined);
    } finally {
      if (heartbeat) clearInterval(heartbeat);
    }
  }
}
