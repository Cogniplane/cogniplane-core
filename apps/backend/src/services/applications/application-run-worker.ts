import type { DatasetColumn, PinnedInputSnapshot } from "@cogniplane/shared-types";
import type { FastifyBaseLogger } from "fastify";

import { type Pool, withTransaction } from "../../lib/db.js";
import { uuidv7 } from "../../lib/uuid.js";
import type { ApplicationExecutor, ExecutorInputDataset } from "./application-executor.js";
import { ApplicationExecutorError } from "./application-executor.js";
import type { DatasetIngestionService } from "./dataset-ingestion.js";
import type { ApplicationPolicyGuard } from "./application-policy.js";
import {
  ApplicationOutputContractError,
  validateExecutionOutputAgainstManifest,
  verifyReleaseRuntimeAndHash
} from "./application-sql.js";
import type { ApplicationStore } from "./application-store.js";
import { CsvValidationError, type DatasetStore, validateInputCsvContent } from "./dataset-store.js";

export type ApplicationRunWorkerDeps = {
  db: Pool;
  maintenanceDb: Pool;
  applications: ApplicationStore;
  datasets: DatasetStore;
  ingestion?: DatasetIngestionService;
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

export class ApplicationRunWorker {
  readonly workerOwnerId = `app-worker-${uuidv7()}`;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private closed = false;

  constructor(private readonly deps: ApplicationRunWorkerDeps) {}

  start(): void {
    if (this.timer || this.closed) return;
    const interval = this.deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.timer = setInterval(() => {
      void this.tick();
    }, interval);
    this.timer.unref?.();
    void this.tick();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    while (this.running) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  async tick(): Promise<{ enqueued: number; reclaimed: number; processed: number }> {
    if (this.running || this.closed) return { enqueued: 0, reclaimed: 0, processed: 0 };
    this.running = true;
    try {
      const reclaimed = await this.reclaimExpiredLeases();
      await this.drainSandboxCleanup();
      await this.enqueueDueDatasetSyncs();
      const enqueued = await this.enqueueDueScheduledApps();
      const processed = await this.processQueuedRuns();
      return { enqueued, reclaimed, processed };
    } catch (error) {
      this.deps.logger.error({ err: error }, "application run worker tick failed");
      return { enqueued: 0, reclaimed: 0, processed: 0 };
    } finally {
      this.running = false;
    }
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

  private async enqueueDueDatasetSyncs(): Promise<number> {
    if (!this.deps.ingestion) return 0;
    const due = await this.deps.maintenanceDb.query<{
      tenant_id: string;
      dataset_id: string;
    }>(
      `SELECT d.tenant_id, d.dataset_id
       FROM datasets d
       WHERE d.source_kind = 'proxy_mcp'
         AND d.sync_enabled = true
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
       ORDER BY d.next_sync_at ASC NULLS FIRST
       LIMIT $1`,
      [BATCH_LIMIT]
    );

    let synced = 0;
    for (const row of due.rows) {
      if (this.closed) break;
      try {
        await this.deps.ingestion.syncProxyMcpDataset(row.tenant_id, row.dataset_id, {
          onlyIfDue: true
        });
        synced += 1;
      } catch (error) {
        this.deps.logger.warn(
          { err: error, datasetId: row.dataset_id },
          "failed to run scheduled proxy MCP dataset sync"
        );
      }
    }
    return synced;
  }

  private async enqueueDueScheduledApps(): Promise<number> {
    const due = await this.deps.maintenanceDb.query<{
      tenant_id: string;
      application_id: string;
    }>(
      `SELECT tenant_id, application_id
       FROM applications
       WHERE status = 'active'
         AND active_release_id IS NOT NULL
         AND schedule_cron IS NOT NULL
         AND next_run_at IS NOT NULL
         AND next_run_at <= NOW()
       ORDER BY next_run_at ASC
       LIMIT $1`,
      [BATCH_LIMIT]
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

  private async processQueuedRuns(): Promise<number> {
    const queued = await this.deps.maintenanceDb.query<{ tenant_id: string; run_id: string }>(
      `SELECT tenant_id, run_id
       FROM application_runs
       WHERE status = 'queued'
       ORDER BY created_at ASC
       LIMIT $1`,
      [BATCH_LIMIT]
    );

    let processed = 0;
    const leaseDurationMs = this.deps.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;

    for (const candidate of queued.rows) {
      if (this.closed) break;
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
    const renewMs = Math.max(2_000, Math.floor(leaseDurationMs / 3));
    let execStartTime = 0;

    try {
      heartbeat = setInterval(() => {
        void this.deps.applications
          .renewRunLease(run.tenantId, run.runId, attempt.attemptId, attempt.fencingToken, leaseDurationMs)
          .catch(() => undefined);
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
          : await this.deps.datasets.getLatestSnapshot(run.tenantId, dsSpec.datasetId);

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
        if (pinned && snapshot.checksumSha256 !== pinned.checksumSha256) {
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

        const snapTime = new Date(snapshot.sourceSnapshotAt);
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

        const ageCandidates = [dsSpec.maxAgeSeconds, datasetMeta?.maxFreshnessSeconds].filter(
          (v): v is number => typeof v === "number" && v > 0
        );
        const effectiveMaxAgeSec = ageCandidates.length > 0 ? Math.min(...ageCandidates) : null;
        if (effectiveMaxAgeSec !== null && refMs - snapTime.getTime() > effectiveMaxAgeSec * 1000) {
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

        const schemaByName = new Map<string, DatasetColumn["type"]>(
          snapshot.schema.map((c) => [c.name, c.type])
        );
        const missingCols = dsSpec.requiredColumns.filter((c) => !schemaByName.has(c));
        if (missingCols.length > 0) {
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
          schema: snapshot.schema
        };
        inputDatasets.push({
          alias: dsSpec.alias,
          format: snapshot.sourceFormat,
          bytes,
          requiredColumns: dsSpec.requiredColumns,
          requiredNonNullColumns: dsSpec.requiredNonNullColumns,
          columnTypes: Object.fromEntries(
            dsSpec.requiredColumns.map((col) => [col, dsSpec.columnTypes?.[col] ?? schemaByName.get(col) ?? "text"])
          )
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

      execStartTime = Date.now();
      const result = await this.deps.executor.executeDuckDb({
        tenantId: run.tenantId,
        applicationId: application.applicationId,
        runId: run.runId,
        attemptId: attempt.attemptId,
        executor: release.manifest.executor,
        sqlQuery: release.sqlQuery,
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
