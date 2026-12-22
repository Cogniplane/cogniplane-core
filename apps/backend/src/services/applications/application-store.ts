import type {
  ApplicationDetailResponse,
  ApplicationErrorReportRecord,
  ApplicationManifest,
  ApplicationOutputRecord,
  ApplicationRecord,
  ApplicationReleaseRecord,
  ApplicationRunAttemptRecord,
  ApplicationRunEventRecord,
  ApplicationRunRecord,
  ApplicationSqlAstAnalysis,
  ApplicationTestCaseRecord,
  ApplicationTestFixtureInput,
  ApplicationTestResultRecord,
  ApplicationTriggerKind,
  PinnedInputSnapshot,
  ReleaseTestSummary
} from "@cogniplane/shared-types";
import type { PoolClient } from "pg";

import { computeNextCronRunAt } from "../../lib/cron.js";
import { isoTimestamp } from "../../lib/db-mappers.js";
import { type Pool, withTenantScope } from "../../lib/db.js";
import { redactSecrets } from "../../lib/redact-secrets.js";
import { uuidv7 } from "../../lib/uuid.js";
import type { ArtifactStorage } from "../artifacts/artifact-storage.js";
import { AuditEventStore } from "../audit-event-store.js";
import type { ApplicationMailQueue } from "../mail/mail-outbox.js";
import type { DataSettingChange } from "../mail/setting-change-notices.js";
import { lockTenantMembership } from "../member-authority.js";
import { lockPolicyRules } from "../policy/policy-rule-store.js";
import { cancelApplicationActionsInTx, stageRunActionInTx } from "./application-action-store.js";
import { ApplicationDomainError, selfApprovalError } from "./application-errors.js";
import { discardPendingEventsInTx } from "./application-events.js";
import { checkRunKillSwitchInTx } from "./application-policy.js";
import {
  analyzeApplicationSqlAst,
  APPLICATION_ENGINE_VERSION,
  APPLICATION_TEMPLATE_VERSION,
  ApplicationOutputContractError,
  computeReleaseHash,
  isReleaseWider,
  resolveExecutorTemplateVersion,
  validateExecutionOutputAgainstManifest,
  validateSqlForApplication
} from "./application-sql.js";
import { type RunEventInput, recordRunEventInTx } from "./application-run-events.js";
import { assertReadableDatasetsInTx, type DatasetViewer, readsAllDatasets } from "./dataset-store.js";

export { ApplicationDomainError };

export type OwnerNoticeBuilder = (
  change: DataSettingChange
) => ((client: PoolClient) => Promise<void>) | undefined;

export type ReleaseApprovalActor = {
  userId: string;
  role: string;
  securityVersion?: number;
  coolingOffMs: number;
  authorizeDatasets?: boolean;
  verifyLocalOrWorkOsStepUp: () => Promise<"ok" | "workos_blocked" | "step_up_required">;
  ownerNotice?: OwnerNoticeBuilder;
};

async function assertApplicationReleasesReadableInTx(
  client: PoolClient,
  tenantId: string,
  applicationId: string,
  viewer: DatasetViewer | undefined,
  auditContext: { action: string }
): Promise<void> {
  if (!viewer) return;
  const relRes = await client.query<{ manifest_json: ApplicationManifest | null }>(
    `SELECT manifest_json FROM application_releases
     WHERE tenant_id = $1 AND application_id = $2`,
    [tenantId, applicationId]
  );
  const datasetIds = relRes.rows.flatMap((row) =>
    Array.isArray(row.manifest_json?.inputs) ? row.manifest_json.inputs.map((i) => i.datasetId) : []
  );
  await assertReadableDatasetsInTx(client, tenantId, datasetIds, viewer, {
    ...auditContext,
    applicationId
  });
}

async function resolveLatestPinnedInputsInTx(
  client: PoolClient,
  tenantId: string,
  inputs: ApplicationManifest["inputs"],
  maxSnapshotAt?: Date
): Promise<Record<string, PinnedInputSnapshot> | null> {
  const pinned: Record<string, PinnedInputSnapshot> = {};
  for (const dsSpec of inputs) {
    const snapRes = maxSnapshotAt
      ? await client.query<Record<string, unknown>>(
          `SELECT s.*, d.source_verified_at
           FROM dataset_snapshots s
           LEFT JOIN datasets d
             ON d.tenant_id = s.tenant_id AND d.dataset_id = s.dataset_id AND d.verified_snapshot_id = s.snapshot_id
           WHERE s.tenant_id = $1 AND s.dataset_id = $2 AND s.source_snapshot_at <= $3
           ORDER BY s.source_snapshot_at DESC, s.version DESC
           LIMIT 1`,
          [tenantId, dsSpec.datasetId, maxSnapshotAt]
        )
      : await client.query<Record<string, unknown>>(
          `SELECT s.*, d.source_verified_at
           FROM dataset_snapshots s
           LEFT JOIN datasets d
             ON d.tenant_id = s.tenant_id AND d.dataset_id = s.dataset_id AND d.verified_snapshot_id = s.snapshot_id
           WHERE s.tenant_id = $1 AND s.dataset_id = $2
           ORDER BY s.version DESC
           LIMIT 1`,
          [tenantId, dsSpec.datasetId]
        );
    if (snapRes.rowCount === 0) {
      return null;
    }
    const row = snapRes.rows[0]!;
    // Only a run for a past reference time can select a snapshot without its file.
    if (row.storage_released_at) {
      throw new ApplicationDomainError(
        409,
        "expired_dataset_snapshot",
        `The snapshot of input dataset "${dsSpec.alias}" is past its retention period.`
      );
    }
    pinned[dsSpec.alias] = {
      snapshotId: String(row.snapshot_id),
      datasetId: String(row.dataset_id),
      version: Number(row.version),
      checksumSha256: String(row.checksum_sha256),
      sourceFormat: row.source_format === "parquet" ? "parquet" : "csv",
      sourceSnapshotAt: isoTimestamp(row.source_snapshot_at),
      sourceVerifiedAt: row.source_verified_at ? isoTimestamp(row.source_verified_at) : null,
      schema: Array.isArray(row.schema_json) ? (row.schema_json as PinnedInputSnapshot["schema"]) : []
    };
  }
  return pinned;
}

function mapApplication(row: Record<string, unknown>): ApplicationRecord {
  return {
    applicationId: String(row.application_id),
    tenantId: String(row.tenant_id),
    slug: String(row.slug),
    name: String(row.name),
    description: String(row.description ?? ""),
    status: String(row.status) as ApplicationRecord["status"],
    mandateVersion: Number(row.mandate_version),
    activeReleaseId: row.active_release_id ? String(row.active_release_id) : null,
    scheduleCron: row.schedule_cron ? String(row.schedule_cron) : null,
    scheduleTimezone: String(row.schedule_timezone ?? "UTC"),
    nextRunAt: row.next_run_at ? isoTimestamp(row.next_run_at) : null,
    maxExecutorMsPerDay: row.max_executor_ms_per_day === null ? null : Number(row.max_executor_ms_per_day),
    createdByUserId: row.created_by_user_id ? String(row.created_by_user_id) : null,
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at)
  };
}

function safeAnalyzeSqlAst(sqlQuery: string, manifest: ApplicationManifest): ApplicationSqlAstAnalysis | undefined {
  if (!sqlQuery) return undefined;
  try {
    return analyzeApplicationSqlAst(sqlQuery, manifest);
  } catch {
    return undefined;
  }
}

function mapRelease(row: Record<string, unknown>, includeAst = false): ApplicationReleaseRecord {
  const sqlQuery = String(row.sql_query);
  const manifest = row.manifest_json as ApplicationManifest;
  const astAnalysis = includeAst ? safeAnalyzeSqlAst(sqlQuery, manifest) : undefined;
  return {
    releaseId: String(row.release_id),
    tenantId: String(row.tenant_id),
    applicationId: String(row.application_id),
    version: Number(row.version),
    status: String(row.status) as ApplicationReleaseRecord["status"],
    revisionHash: String(row.revision_hash),
    mandateVersion: Number(row.mandate_version),
    sqlQuery,
    manifest,
    metricDefinition: String(row.metric_definition ?? ""),
    engineVersion: String(row.engine_version),
    templateVersion: String(row.template_version),
    createdByUserId: row.created_by_user_id ? String(row.created_by_user_id) : null,
    submittedByUserId: row.submitted_by_user_id ? String(row.submitted_by_user_id) : null,
    submittedAt: row.submitted_at ? isoTimestamp(row.submitted_at) : null,
    approvedByUserId: row.approved_by_user_id ? String(row.approved_by_user_id) : null,
    approvedByRole: row.approved_by_role ? String(row.approved_by_role) : null,
    approvedAt: row.approved_at ? isoTimestamp(row.approved_at) : null,
    approvalNote: row.approval_note ? String(row.approval_note) : null,
    ...(astAnalysis ? { astAnalysis } : {}),
    createdAt: isoTimestamp(row.created_at)
  };
}

function mapTestCase(row: Record<string, unknown>): ApplicationTestCaseRecord {
  const rawInputs = Array.isArray(row.inputs_json) ? (row.inputs_json as ApplicationTestFixtureInput[]) : [];
  const fixtureErased = !row.fixture_id || Boolean(row.erased_at) || row.status === "unavailable";
  return {
    testCaseId: String(row.test_case_id),
    tenantId: String(row.tenant_id),
    applicationId: String(row.application_id),
    name: String(row.name),
    description: String(row.description ?? ""),
    status: String(row.status) as ApplicationTestCaseRecord["status"],
    sourceErrorReportId: row.source_error_report_id ? String(row.source_error_report_id) : null,
    fixtureId: row.fixture_id ? String(row.fixture_id) : null,
    fixtureStatus: fixtureErased ? "erased" : "present",
    referenceTime: isoTimestamp(row.reference_time),
    timezone: String(row.timezone ?? "UTC"),
    fixtureInputs: fixtureErased ? [] : rawInputs,
    expectedColumns: Array.isArray(row.expected_columns_json)
      ? (row.expected_columns_json as ApplicationTestCaseRecord["expectedColumns"])
      : [],
    expectedRows: Array.isArray(row.expected_rows_json)
      ? (row.expected_rows_json as Array<Record<string, unknown>>)
      : [],
    createdByUserId: row.created_by_user_id ? String(row.created_by_user_id) : null,
    reviewedByUserId: row.reviewed_by_user_id ? String(row.reviewed_by_user_id) : null,
    reviewedAt: row.reviewed_at ? isoTimestamp(row.reviewed_at) : null,
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at)
  };
}

function mapTestResult(row: Record<string, unknown>): ApplicationTestResultRecord {
  return {
    resultId: String(row.result_id),
    tenantId: String(row.tenant_id),
    applicationId: String(row.application_id),
    releaseId: String(row.release_id),
    testCaseId: String(row.test_case_id),
    revisionHash: String(row.revision_hash),
    passed: Boolean(row.passed),
    actualRowCount: Number(row.actual_row_count),
    actualRows: Array.isArray(row.actual_rows_json)
      ? (row.actual_rows_json as Array<Record<string, unknown>>)
      : [],
    diffSummary: String(row.diff_summary ?? ""),
    durationMs: Number(row.duration_ms ?? 0),
    errorMessage: row.error_message ? String(row.error_message) : null,
    executedAt: isoTimestamp(row.executed_at)
  };
}

export function validateScheduleInputs(scheduleCron: string | null | undefined, tz: string): string | null {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
  } catch {
    throw new ApplicationDomainError(400, "invalid_schedule", `Invalid schedule timezone "${tz}".`);
  }
  if (!scheduleCron) return null;
  try {
    return computeNextCronRunAt(scheduleCron, tz, new Date());
  } catch (error) {
    throw new ApplicationDomainError(
      400,
      "invalid_schedule",
      error instanceof Error ? `Invalid schedule expression: ${error.message}` : "Invalid schedule expression."
    );
  }
}

function mapRun(row: Record<string, unknown>): ApplicationRunRecord {
  return {
    runId: String(row.run_id),
    tenantId: String(row.tenant_id),
    applicationId: String(row.application_id),
    releaseId: String(row.release_id),
    mandateVersion: Number(row.mandate_version),
    triggerKind: String(row.trigger_kind) as ApplicationTriggerKind,
    humanPresence: Boolean(row.human_presence),
    initiatedByUserId: row.initiated_by_user_id ? String(row.initiated_by_user_id) : null,
    referenceTime: isoTimestamp(row.reference_time),
    timezone: String(row.timezone ?? "UTC"),
    status: String(row.status) as ApplicationRunRecord["status"],
    attemptCount: row.attempt_count == null ? 0 : Number(row.attempt_count),
    maxAttempts: row.max_attempts == null ? 3 : Number(row.max_attempts),
    currentAttemptId: row.current_attempt_id ? String(row.current_attempt_id) : null,
    winningAttemptId: row.winning_attempt_id ? String(row.winning_attempt_id) : null,
    sourceSnapshotAt: row.source_snapshot_at ? isoTimestamp(row.source_snapshot_at) : null,
    startedAt: row.started_at ? isoTimestamp(row.started_at) : null,
    finishedAt: row.finished_at ? isoTimestamp(row.finished_at) : null,
    publishedAt: row.published_at ? isoTimestamp(row.published_at) : null,
    errorCode: row.error_code ? String(row.error_code) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    createdAt: isoTimestamp(row.created_at)
  };
}

function mapAttempt(row: Record<string, unknown>): ApplicationRunAttemptRecord {
  return {
    attemptId: String(row.attempt_id),
    tenantId: String(row.tenant_id),
    runId: String(row.run_id),
    attemptNumber: Number(row.attempt_number),
    fencingToken: Number(row.fencing_token),
    workerOwnerId: String(row.worker_owner_id),
    leaseExpiresAt: isoTimestamp(row.lease_expires_at),
    status: String(row.status) as ApplicationRunAttemptRecord["status"],
    sandboxId: row.sandbox_id ? String(row.sandbox_id) : null,
    executorStartMs: row.executor_start_ms === null ? null : Number(row.executor_start_ms),
    executorDurationMs: row.executor_duration_ms === null ? null : Number(row.executor_duration_ms),
    inputBytes: row.input_bytes === null ? null : Number(row.input_bytes),
    outputBytes: row.output_bytes === null ? null : Number(row.output_bytes),
    estimatedCostMicrousd: row.estimated_cost_microusd === null ? null : Number(row.estimated_cost_microusd),
    errorCode: row.error_code ? String(row.error_code) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    startedAt: isoTimestamp(row.started_at),
    finishedAt: row.finished_at ? isoTimestamp(row.finished_at) : null
  };
}

function mapOutput(row: Record<string, unknown>): ApplicationOutputRecord {
  return {
    outputId: String(row.output_id),
    tenantId: String(row.tenant_id),
    applicationId: String(row.application_id),
    releaseId: String(row.release_id),
    runId: String(row.run_id),
    attemptId: String(row.attempt_id),
    isCurrent: Boolean(row.is_current),
    inputSnapshotIds: (row.input_snapshot_ids as Record<string, string>) ?? {},
    sourceSnapshotAt: isoTimestamp(row.source_snapshot_at),
    referenceTime: isoTimestamp(row.reference_time),
    executedAt: row.executed_at ? isoTimestamp(row.executed_at) : null,
    rowCount: Number(row.row_count),
    columns: (row.columns_json as ApplicationOutputRecord["columns"]) ?? [],
    previewRows: (row.preview_rows_json as Array<Record<string, unknown>>) ?? [],
    outputStorageKey: row.output_storage_key ? String(row.output_storage_key) : null,
    outputChecksumSha256: row.output_checksum_sha256 ? String(row.output_checksum_sha256) : null,
    publishedAt: isoTimestamp(row.published_at)
  };
}

function mapRunEvent(row: Record<string, unknown>): ApplicationRunEventRecord {
  return {
    eventId: String(row.event_id),
    tenantId: String(row.tenant_id),
    runId: String(row.run_id),
    attemptId: row.attempt_id ? String(row.attempt_id) : null,
    traceId: String(row.trace_id),
    spanId: String(row.span_id),
    parentSpanId: row.parent_span_id ? String(row.parent_span_id) : null,
    eventType: String(row.event_type),
    severity: String(row.severity) as ApplicationRunEventRecord["severity"],
    attributes: redactSecrets((row.attributes_json as Record<string, unknown>) ?? {}),
    durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
    errorClass: row.error_class ? String(row.error_class) : null,
    occurredAt: isoTimestamp(row.occurred_at)
  };
}

function mapErrorReport(row: Record<string, unknown>): ApplicationErrorReportRecord {
  return {
    reportId: String(row.report_id),
    tenantId: String(row.tenant_id),
    applicationId: String(row.application_id),
    releaseId: String(row.release_id),
    runId: String(row.run_id),
    outputId: row.output_id ? String(row.output_id) : null,
    reportedByUserId: row.reported_by_user_id ? String(row.reported_by_user_id) : null,
    summary: String(row.summary),
    expectedBehavior: String(row.expected_behavior ?? ""),
    status: String(row.status) as ApplicationErrorReportRecord["status"],
    createdAt: isoTimestamp(row.created_at)
  };
}

export type ApplicationStoreOptions = {
  engineVersion?: string;
  templateVersion?: string;
  localTemplateVersion?: string;
  storage?: Pick<ArtifactStorage, "put" | "delete">;
  /** Sends the email actions of releases. Null when email is off. */
  mail?: ApplicationMailQueue | null;
};

export class ApplicationStore {
  readonly engineVersion: string;
  readonly templateVersion: string;
  readonly localTemplateVersion: string;
  private readonly storage: Pick<ArtifactStorage, "put" | "delete"> | null;
  private readonly mail: ApplicationMailQueue | null;

  constructor(
    private readonly db: Pool,
    options: ApplicationStoreOptions = {}
  ) {
    this.engineVersion = options.engineVersion ?? APPLICATION_ENGINE_VERSION;
    this.templateVersion = options.templateVersion ?? APPLICATION_TEMPLATE_VERSION;
    this.localTemplateVersion = options.localTemplateVersion ?? resolveExecutorTemplateVersion("local-duckdb");
    this.storage = options.storage ?? null;
    this.mail = options.mail ?? null;
  }

  getRuntimeDescriptor(executorKind?: ApplicationManifest["executor"]): {
    engineVersion: string;
    templateVersion: string;
  } {
    if (executorKind === "local_duckdb") {
      return {
        engineVersion: this.engineVersion,
        templateVersion: this.localTemplateVersion
      };
    }
    return {
      engineVersion: this.engineVersion,
      templateVersion: this.templateVersion
    };
  }

  private async assertActorIdentityCurrentInTx(
    client: PoolClient,
    tenantId: string,
    actor: ReleaseApprovalActor
  ): Promise<void> {
    const idRow = await client.query<{ security_version: number; status: string }>(
      `SELECT security_version, status
       FROM local_identities
       WHERE tenant_id = $1 AND user_id = $2
       FOR SHARE`,
      [tenantId, actor.userId]
    );
    const localRow = idRow.rows[0];
    if (localRow) {
      if (localRow.status !== "active") {
        throw new ApplicationDomainError(403, "forbidden", "Approver is not an active owner or admin of this organization.");
      }
      if (actor.securityVersion !== undefined && localRow.security_version !== actor.securityVersion) {
        throw new ApplicationDomainError(
          401,
          "session_changed",
          "Approver security credentials changed; sign in again before modifying releases."
        );
      }
    }
  }

  private async lockRunHierarchyInTx(
    client: PoolClient,
    tenantId: string,
    runId: string,
    options: { skipLocked?: boolean } = {}
  ): Promise<Record<string, unknown> | null> {
    const runPeek = await client.query<{ application_id: string }>(
      `SELECT application_id FROM application_runs WHERE tenant_id = $1 AND run_id = $2`,
      [tenantId, runId]
    );
    if (runPeek.rowCount === 0) return null;
    await client.query(
      `SELECT application_id FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR SHARE`,
      [tenantId, runPeek.rows[0]!.application_id]
    );
    const lockClause = options.skipLocked ? "FOR UPDATE SKIP LOCKED" : "FOR UPDATE";
    const runRes = await client.query<Record<string, unknown>>(
      `SELECT * FROM application_runs WHERE tenant_id = $1 AND run_id = $2 ${lockClause}`,
      [tenantId, runId]
    );
    return runRes.rows[0] ?? null;
  }

  static async recordRunEventInTx(client: PoolClient, input: RunEventInput): Promise<void> {
    await recordRunEventInTx(client, input);
  }

  async recordRunEvent(input: RunEventInput): Promise<void> {
    await withTenantScope(this.db, input.tenantId, async (client) => {
      await ApplicationStore.recordRunEventInTx(client, input);
    });
  }

  async listApplications(tenantId: string): Promise<ApplicationRecord[]> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM applications WHERE tenant_id = $1 ORDER BY created_at DESC`,
        [tenantId]
      );
      return res.rows.map(mapApplication);
    });
  }

  async getApplicationDetail(
    tenantId: string,
    applicationId: string,
    viewer?: { userId: string; role: string }
  ): Promise<ApplicationDetailResponse | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const appRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM applications WHERE tenant_id = $1 AND application_id = $2`,
        [tenantId, applicationId]
      );
      if (appRes.rowCount === 0) return null;
      const application = mapApplication(appRes.rows[0]!);

      const releasesRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_releases WHERE tenant_id = $1 AND application_id = $2 ORDER BY version DESC`,
        [tenantId, applicationId]
      );
      const outputRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_run_outputs WHERE tenant_id = $1 AND application_id = $2 AND is_current = true LIMIT 1`,
        [tenantId, applicationId]
      );
      const runsRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_runs WHERE tenant_id = $1 AND application_id = $2 ORDER BY created_at DESC LIMIT 20`,
        [tenantId, applicationId]
      );
      const reportsRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_error_reports WHERE tenant_id = $1 AND application_id = $2 ORDER BY created_at DESC LIMIT 20`,
        [tenantId, applicationId]
      );
      const seenRunIds = new Set(runsRes.rows.map((r) => String(r.run_id)));
      const missingReportRunIds = [...new Set(reportsRes.rows.map((r) => String(r.run_id)))].filter(
        (id) => !seenRunIds.has(id)
      );
      const extraReportRunsRows =
        missingReportRunIds.length > 0
          ? (
              await client.query<Record<string, unknown>>(
                `SELECT * FROM application_runs WHERE tenant_id = $1 AND application_id = $2 AND run_id = ANY($3::text[])`,
                [tenantId, applicationId, missingReportRunIds]
              )
            ).rows
          : [];
      const testCasesRes = await client.query<Record<string, unknown>>(
        `SELECT tc.*, f.inputs_json, f.erased_at
         FROM application_test_cases tc
         LEFT JOIN application_test_fixtures f
           ON f.tenant_id = tc.tenant_id AND f.application_id = tc.application_id AND f.fixture_id = tc.fixture_id
         WHERE tc.tenant_id = $1 AND tc.application_id = $2
         ORDER BY CASE WHEN tc.status = 'active' THEN 0 ELSE 1 END, tc.created_at DESC LIMIT 200`,
        [tenantId, applicationId]
      );
      const testResultsRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_test_results
         WHERE tenant_id = $1 AND application_id = $2
         ORDER BY executed_at DESC LIMIT 200`,
        [tenantId, applicationId]
      );

      const isManagerViewer = !viewer || viewer.role === "owner" || viewer.role === "admin";
      const allReleases = releasesRes.rows.map((r) => mapRelease(r, isManagerViewer));
      const currentOutput = outputRes.rowCount ? mapOutput(outputRes.rows[0]!) : null;
      const activeReleaseRaw = application.activeReleaseId
        ? allReleases.find((r) => r.releaseId === application.activeReleaseId) ?? null
        : null;

      // Members only see approved active/output releases (no unapproved draft SQL or approval notes)
      // and only their own submitted error reports (M4).
      const sanitizeRelease = (rel: ApplicationReleaseRecord): ApplicationReleaseRecord =>
        isManagerViewer
          ? rel
          : {
              ...rel,
              // The condition is SQL, and an action names people and holds their message.
              manifest: { ...rel.manifest, actions: undefined, eventCondition: undefined },
              sqlQuery: "",
              approvalNote: null,
              astAnalysis: undefined
            };
      const releases = isManagerViewer
        ? allReleases
        : allReleases
            .filter(
              (r) =>
                r.releaseId === application.activeReleaseId ||
                (currentOutput ? r.releaseId === currentOutput.releaseId : false)
            )
            .map(sanitizeRelease);
      const activeRelease = activeReleaseRaw ? sanitizeRelease(activeReleaseRaw) : null;

      // Atomically authorize every dataset referenced by visible releases & outputs in this same transaction (H3).
      if (viewer) {
        const visibleReleasesForAuth = isManagerViewer ? allReleases : releases;
        const outputSnapshotIds = currentOutput ? Object.values(currentOutput.inputSnapshotIds).filter(Boolean) : [];
        let outputDatasetIds: string[] = [];
        if (outputSnapshotIds.length > 0) {
          const snapDsRes = await client.query<{ dataset_id: string }>(
            `SELECT DISTINCT dataset_id FROM dataset_snapshots
             WHERE tenant_id = $1 AND snapshot_id = ANY($2::text[])`,
            [tenantId, outputSnapshotIds]
          );
          outputDatasetIds = snapDsRes.rows.map((r) => r.dataset_id);
        }
        const referencedDatasetIds = [
          ...visibleReleasesForAuth.flatMap((rel) => rel.manifest.inputs.map((inp) => inp.datasetId)),
          ...outputDatasetIds
        ];
        await assertReadableDatasetsInTx(client, tenantId, referencedDatasetIds, viewer, {
          action: "application_detail",
          applicationId
        });
      }
      const errorReports = reportsRes.rows
        .map(mapErrorReport)
        .filter((rep) => isManagerViewer || rep.reportedByUserId === viewer.userId);
      const recentRuns = [...runsRes.rows, ...extraReportRunsRows].map(mapRun).map((r) =>
        isManagerViewer
          ? r
          : {
              ...r,
              errorMessage: r.errorCode ? "Run failed; see status code for details." : null
            }
      );
      const testCases = isManagerViewer
        ? testCasesRes.rows.map(mapTestCase)
        : [];
      const testResults = isManagerViewer
        ? testResultsRes.rows.map(mapTestResult)
        : [];
      let releaseTestSummaries: Record<string, ReleaseTestSummary> | undefined;
      if (isManagerViewer) {
        const sumRes = await client.query<{
          release_id: string;
          total_active: number;
          passed_count: number;
          failed_count: number;
        }>(
          `WITH active_cases AS (
             SELECT test_case_id
             FROM application_test_cases
             WHERE tenant_id = $1 AND application_id = $2 AND status = 'active' AND fixture_id IS NOT NULL
           )
           SELECT
             r.release_id,
             (SELECT COUNT(*)::int FROM active_cases) AS total_active,
             COUNT(tr.result_id) FILTER (WHERE tr.passed = true)::int AS passed_count,
             COUNT(tr.result_id) FILTER (WHERE tr.passed = false)::int AS failed_count
           FROM application_releases r
           LEFT JOIN active_cases tc ON true
           LEFT JOIN application_test_results tr
             ON tr.tenant_id = r.tenant_id
            AND tr.application_id = r.application_id
            AND tr.release_id = r.release_id
            AND tr.revision_hash = r.revision_hash
            AND tr.test_case_id = tc.test_case_id
           WHERE r.tenant_id = $1 AND r.application_id = $2
           GROUP BY r.release_id`,
          [tenantId, applicationId]
        );
        releaseTestSummaries = Object.fromEntries(
          sumRes.rows.map((row) => {
            const totalActiveCases = Number(row.total_active);
            const passedCount = Number(row.passed_count);
            const failedCount = Number(row.failed_count);
            const unexecutedCount = Math.max(0, totalActiveCases - passedCount - failedCount);
            return [
              row.release_id,
              {
                totalActiveCases,
                passedCount,
                failedCount,
                unexecutedCount,
                allPassedForRevision:
                  totalActiveCases > 0 && failedCount === 0 && passedCount === totalActiveCases
              }
            ];
          })
        );
      }

      return {
        application,
        activeRelease,
        releases,
        currentOutput,
        recentRuns,
        errorReports,
        testCases,
        testResults,
        ...(releaseTestSummaries ? { releaseTestSummaries } : {})
      };
    });
  }

  async slugExists(tenantId: string, slug: string): Promise<boolean> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const res = await client.query<{ application_id: string }>(
        `SELECT application_id FROM applications WHERE tenant_id = $1 AND slug = $2`,
        [tenantId, slug]
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  private async insertApplicationInTx(
    client: PoolClient,
    tenantId: string,
    input: {
      slug: string;
      name: string;
      description?: string;
      scheduleCron?: string | null;
      scheduleTimezone?: string;
      maxExecutorMsPerDay?: number | null;
    },
    actorUserId: string
  ): Promise<ApplicationRecord> {
    const applicationId = uuidv7();
    const tz = input.scheduleTimezone ?? "UTC";
    const nextRunAt = validateScheduleInputs(input.scheduleCron, tz);
    const existing = await client.query<{ application_id: string }>(
      `SELECT application_id FROM applications WHERE tenant_id = $1 AND slug = $2`,
      [tenantId, input.slug]
    );
    if (existing.rowCount && existing.rowCount > 0) {
      throw new ApplicationDomainError(409, "application_slug_conflict", "An application with this slug already exists.");
    }
    const res = await client.query<Record<string, unknown>>(
      `INSERT INTO applications (
         tenant_id, application_id, slug, name, description,
         schedule_cron, schedule_timezone, next_run_at, max_executor_ms_per_day, created_by_user_id
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        tenantId,
        applicationId,
        input.slug,
        input.name,
        input.description ?? "",
        input.scheduleCron ?? null,
        tz,
        nextRunAt,
        input.maxExecutorMsPerDay ?? null,
        actorUserId
      ]
    );
    await AuditEventStore.createInTransaction(client, {
      tenantId,
      sessionId: null,
      userId: actorUserId,
      type: "application.created",
      payload: { applicationId, slug: input.slug, name: input.name }
    });
    return mapApplication(res.rows[0]!);
  }

  private async insertDraftReleaseInTx(
    client: PoolClient,
    tenantId: string,
    app: ApplicationRecord,
    input: { sqlQuery: string; manifest: ApplicationManifest; metricDefinition?: string },
    actorUserId: string,
    viewer?: DatasetViewer
  ): Promise<ApplicationReleaseRecord> {
    for (const dsInput of input.manifest.inputs) {
      const dsRes = await client.query<{ dataset_id: string }>(
        `SELECT dataset_id FROM datasets WHERE tenant_id = $1 AND dataset_id = $2`,
        [tenantId, dsInput.datasetId]
      );
      if (dsRes.rowCount === 0) {
        throw new ApplicationDomainError(400, "dataset_not_found", "Referenced dataset does not exist.");
      }
    }
    if (viewer) {
      await assertReadableDatasetsInTx(
        client,
        tenantId,
        input.manifest.inputs.map((i) => i.datasetId),
        viewer,
        { action: "release_create", applicationId: app.applicationId }
      );
    }
    await this.assertActionsPossibleInTx(client, tenantId, input.manifest);
    const releaseId = uuidv7();
    const verRes = await client.query<{ next_version: number }>(
      `SELECT COALESCE(MAX(version), 0) + 1 AS next_version
       FROM application_releases
       WHERE tenant_id = $1 AND application_id = $2`,
      [tenantId, app.applicationId]
    );
    const version = Number(verRes.rows[0]?.next_version ?? 1);
    const runtime = this.getRuntimeDescriptor(input.manifest.executor);
    const revisionHash = computeReleaseHash({
      sqlQuery: input.sqlQuery,
      manifest: input.manifest,
      metricDefinition: input.metricDefinition ?? "",
      mandateVersion: app.mandateVersion,
      engineVersion: runtime.engineVersion,
      templateVersion: runtime.templateVersion
    });
    const ins = await client.query<Record<string, unknown>>(
      `INSERT INTO application_releases (
         tenant_id, application_id, release_id, version, status, revision_hash,
         mandate_version, sql_query, manifest_json, metric_definition,
         engine_version, template_version, created_by_user_id
       )
       VALUES ($1, $2, $3, $4, 'draft', $5, $6, $7, $8::jsonb, $9, $10, $11, $12)
       RETURNING *`,
      [
        tenantId,
        app.applicationId,
        releaseId,
        version,
        revisionHash,
        app.mandateVersion,
        input.sqlQuery.trim(),
        JSON.stringify(input.manifest),
        input.metricDefinition ?? "",
        runtime.engineVersion,
        runtime.templateVersion,
        actorUserId
      ]
    );
    await AuditEventStore.createInTransaction(client, {
      tenantId,
      sessionId: null,
      userId: actorUserId,
      type: "application.release_draft_created",
      payload: { applicationId: app.applicationId, releaseId, version, revisionHash }
    });
    return mapRelease(ins.rows[0]!);
  }

  /** Refuses an action that could never be done, before two people review it. */
  private async assertActionsPossibleInTx(
    client: PoolClient,
    tenantId: string,
    manifest: ApplicationManifest
  ): Promise<void> {
    const recipientIds = [...new Set((manifest.actions ?? []).flatMap((action) => action.recipientUserIds))];
    if (recipientIds.length === 0) return;
    if (!this.mail) {
      throw new ApplicationDomainError(409, "email_unavailable", "Email is off on this server, so the release cannot have an email action.");
    }
    const members = await client.query<{ user_id: string }>(
      `SELECT user_id FROM tenant_memberships WHERE tenant_id = $1 AND user_id = ANY($2::text[])`,
      [tenantId, recipientIds]
    );
    if (members.rows.length !== recipientIds.length) {
      throw new ApplicationDomainError(400, "action_recipient_not_member", "Every recipient of the action must be a member of the organization.");
    }
  }

  private async submitReleaseInTx(
    client: PoolClient,
    tenantId: string,
    applicationId: string,
    releaseId: string,
    actorUserId: string,
    viewer?: DatasetViewer
  ): Promise<ApplicationReleaseRecord> {
    const relRes = await client.query<Record<string, unknown>>(
      `SELECT * FROM application_releases
       WHERE tenant_id = $1 AND application_id = $2 AND release_id = $3
       FOR UPDATE`,
      [tenantId, applicationId, releaseId]
    );
    if (relRes.rowCount === 0) {
      throw new ApplicationDomainError(404, "release_not_found", "Release not found.");
    }
    const rel = mapRelease(relRes.rows[0]!);
    if (viewer) {
      await assertReadableDatasetsInTx(
        client,
        tenantId,
        rel.manifest.inputs.map((i) => i.datasetId),
        viewer,
        { action: "release_submit", applicationId, releaseId }
      );
    }
    if (rel.status !== "draft") {
      throw new ApplicationDomainError(409, "invalid_release_state", "Only draft releases can be submitted for approval.");
    }
    const upd = await client.query<Record<string, unknown>>(
      `UPDATE application_releases
       SET status = 'pending_approval', submitted_by_user_id = $4, submitted_at = now()
       WHERE tenant_id = $1 AND application_id = $2 AND release_id = $3
       RETURNING *`,
      [tenantId, applicationId, releaseId, actorUserId]
    );
    await AuditEventStore.createInTransaction(client, {
      tenantId,
      sessionId: null,
      userId: actorUserId,
      type: "application.release_submitted",
      payload: { applicationId, releaseId, version: rel.version, revisionHash: rel.revisionHash }
    });
    return mapRelease(upd.rows[0]!);
  }

  private async insertTestCaseInTx(
    client: PoolClient,
    tenantId: string,
    applicationId: string,
    input: {
      name: string;
      description?: string;
      referenceTime: Date;
      timezone?: string;
      fixtureInputs: ApplicationTestFixtureInput[];
      expectedColumns: ApplicationTestCaseRecord["expectedColumns"];
      expectedRows: Array<Record<string, unknown>>;
    },
    actorUserId: string
  ): Promise<ApplicationTestCaseRecord> {
    const fixtureId = uuidv7();
    const testCaseId = uuidv7();
    await client.query(
      `INSERT INTO application_test_fixtures (tenant_id, fixture_id, application_id, inputs_json, created_by_user_id)
       VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [tenantId, fixtureId, applicationId, JSON.stringify(input.fixtureInputs), actorUserId]
    );
    const ins = await client.query<Record<string, unknown>>(
      `INSERT INTO application_test_cases (
         tenant_id, test_case_id, application_id, name, description, status,
         fixture_id, reference_time, timezone, expected_columns_json, expected_rows_json,
         created_by_user_id, reviewed_by_user_id, reviewed_at
       )
       VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $8, $9::jsonb, $10::jsonb, $11, $11, now())
       RETURNING *`,
      [
        tenantId,
        testCaseId,
        applicationId,
        input.name,
        input.description ?? "",
        fixtureId,
        input.referenceTime,
        input.timezone ?? "UTC",
        JSON.stringify(input.expectedColumns),
        JSON.stringify(input.expectedRows),
        actorUserId
      ]
    );
    await AuditEventStore.createInTransaction(client, {
      tenantId,
      sessionId: null,
      userId: actorUserId,
      type: "application.test_case_created",
      payload: { applicationId, testCaseId, fixtureId, name: input.name }
    });
    return mapTestCase({ ...ins.rows[0]!, inputs_json: input.fixtureInputs, erased_at: null });
  }

  /**
   * Atomically creates an application, its initial draft release, all fixtures
   * and test cases, and optionally submits the release for D-3 approval (M8).
   */
  async createAuthoredApplicationBundle(
    tenantId: string,
    input: {
      application: {
        slug: string;
        name: string;
        description?: string;
        scheduleCron?: string | null;
        scheduleTimezone?: string;
        maxExecutorMsPerDay?: number | null;
      };
      release: { sqlQuery: string; manifest: ApplicationManifest; metricDefinition?: string };
      testCases: Array<{
        name: string;
        description?: string;
        referenceTime: Date;
        timezone?: string;
        fixtureInputs: ApplicationTestFixtureInput[];
        expectedColumns: ApplicationTestCaseRecord["expectedColumns"];
        expectedRows: Array<Record<string, unknown>>;
      }>;
      submitForApproval: boolean;
    },
    actorUserId: string,
    viewer?: DatasetViewer
  ): Promise<{
    application: ApplicationRecord;
    release: ApplicationReleaseRecord;
    testCases: ApplicationTestCaseRecord[];
  }> {
    validateSqlForApplication(input.release.sqlQuery, input.release.manifest);
    return withTenantScope(this.db, tenantId, async (client) => {
      if (viewer) {
        const datasetIds = input.release.manifest.inputs.map((i) => i.datasetId);
        await assertReadableDatasetsInTx(client, tenantId, datasetIds, viewer, {
          action: "author_from_session"
        });
      }
      const application = await this.insertApplicationInTx(client, tenantId, input.application, actorUserId);
      let release = await this.insertDraftReleaseInTx(client, tenantId, application, input.release, actorUserId);
      const testCases: ApplicationTestCaseRecord[] = [];
      for (const tc of input.testCases) {
        testCases.push(await this.insertTestCaseInTx(client, tenantId, application.applicationId, tc, actorUserId));
      }
      if (input.submitForApproval) {
        release = await this.submitReleaseInTx(client, tenantId, application.applicationId, release.releaseId, actorUserId);
      }
      return { application, release, testCases };
    });
  }

  async createApplication(
    tenantId: string,
    input: {
      slug: string;
      name: string;
      description?: string;
      scheduleCron?: string | null;
      scheduleTimezone?: string;
      maxExecutorMsPerDay?: number | null;
    },
    actorUserId: string
  ): Promise<ApplicationRecord> {
    validateScheduleInputs(input.scheduleCron, input.scheduleTimezone ?? "UTC");
    return withTenantScope(this.db, tenantId, (client) =>
      this.insertApplicationInTx(client, tenantId, input, actorUserId)
    );
  }

  async createDraftRelease(
    tenantId: string,
    applicationId: string,
    input: { sqlQuery: string; manifest: ApplicationManifest; metricDefinition?: string },
    actorUserId: string,
    viewer?: DatasetViewer
  ): Promise<ApplicationReleaseRecord> {
    validateSqlForApplication(input.sqlQuery, input.manifest);
    return withTenantScope(this.db, tenantId, async (client) => {
      const appRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE`,
        [tenantId, applicationId]
      );
      if (appRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "application_not_found", "Application not found.");
      }
      const app = mapApplication(appRes.rows[0]!);
      return this.insertDraftReleaseInTx(client, tenantId, app, input, actorUserId, viewer);
    });
  }

  async submitReleaseForApproval(
    tenantId: string,
    applicationId: string,
    releaseId: string,
    actorUserId: string,
    viewer?: DatasetViewer
  ): Promise<ApplicationReleaseRecord> {
    return withTenantScope(this.db, tenantId, (client) =>
      this.submitReleaseInTx(client, tenantId, applicationId, releaseId, actorUserId, viewer)
    );
  }

  async approveRelease(
    tenantId: string,
    applicationId: string,
    releaseId: string,
    actor: ReleaseApprovalActor,
    options: { note?: string | null; expectedRevisionHash: string }
  ): Promise<ApplicationReleaseRecord> {
    if (actor.role !== "owner" && actor.role !== "admin") {
      throw new ApplicationDomainError(403, "forbidden", "Only organization owners or admins can approve releases.");
    }
    const note = options.note ?? null;
    const expectedRevisionHash = options.expectedRevisionHash;

    return withTenantScope(this.db, tenantId, async (client) => {
      // Member-authority lock goes first to prevent lock cycles with role changes (H3).
      await lockTenantMembership(client, tenantId);
      await this.assertActorIdentityCurrentInTx(client, tenantId, actor);

      const appRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE`,
        [tenantId, applicationId]
      );
      if (appRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "application_not_found", "Application not found.");
      }
      const app = mapApplication(appRes.rows[0]!);

      const relRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_releases
         WHERE tenant_id = $1 AND application_id = $2 AND release_id = $3
         FOR UPDATE`,
        [tenantId, applicationId, releaseId]
      );
      if (relRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "release_not_found", "Release not found.");
      }
      const rel = mapRelease(relRes.rows[0]!);
      if (actor.authorizeDatasets) {
        await assertReadableDatasetsInTx(
          client,
          tenantId,
          rel.manifest.inputs.map((i) => i.datasetId),
          { userId: actor.userId, role: actor.role },
          { action: "release_approve", applicationId, releaseId }
        );
      }
      if (rel.status !== "pending_approval") {
        throw new ApplicationDomainError(409, "invalid_release_state", "Release is not waiting for approval.");
      }
      if (rel.mandateVersion !== app.mandateVersion) {
        throw new ApplicationDomainError(409, "mandate_version_mismatch", "Release mandate version is stale; create a new draft.");
      }
      const expectedRuntime = this.getRuntimeDescriptor(rel.manifest.executor);
      const recomputedHash = computeReleaseHash({
        sqlQuery: rel.sqlQuery,
        manifest: rel.manifest,
        metricDefinition: rel.metricDefinition,
        mandateVersion: rel.mandateVersion,
        engineVersion: rel.engineVersion,
        templateVersion: rel.templateVersion
      });
      if (recomputedHash !== rel.revisionHash || (expectedRevisionHash && expectedRevisionHash !== rel.revisionHash)) {
        throw new ApplicationDomainError(409, "revision_hash_mismatch", "Release digest does not match the reviewed revision.");
      }
      if (rel.engineVersion !== expectedRuntime.engineVersion || rel.templateVersion !== expectedRuntime.templateVersion) {
        throw new ApplicationDomainError(
          409,
          "runtime_version_mismatch",
          "Release runtime engine or template version does not match the deployed executor."
        );
      }

      // Check cooling-off and eligible active owners/admins under membership lock (D19, H3).
      const membersRes = await client.query<{
        user_id: string;
        role: string;
        role_granted_at: Date | string;
        reads_all: boolean;
      }>(
        `SELECT tm.user_id, tm.role, tm.role_granted_at, ${readsAllDatasets("tm", "$2")} AS reads_all
         FROM tenant_memberships tm
         LEFT JOIN local_identities li
           ON li.tenant_id = tm.tenant_id AND li.user_id = tm.user_id
         WHERE tm.tenant_id = $1
           AND tm.role IN ('owner', 'admin')
           AND (li.status IS NULL OR li.status = 'active')`,
        [tenantId, rel.manifest.inputs.map((input) => input.datasetId)]
      );
      const cutoffMs = Date.now() - Math.max(0, actor.coolingOffMs);
      const actorRow = membersRes.rows.find((m) => m.user_id === actor.userId);
      if (!actorRow) {
        throw new ApplicationDomainError(403, "forbidden", "Approver is not an active owner or admin of this organization.");
      }
      if (new Date(actorRow.role_granted_at).getTime() > cutoffMs) {
        throw new ApplicationDomainError(
          403,
          "approver_in_cooling_off",
          "Recently promoted owners or admins must wait for the cooling-off period before approving."
        );
      }

      const eligibleManagers = membersRes.rows.filter((m) => new Date(m.role_granted_at).getTime() <= cutoffMs);
      if (eligibleManagers.length > 1) {
        if (actor.userId === rel.createdByUserId || actor.userId === rel.submittedByUserId) {
          throw selfApprovalError(
            "The author or submitter of a release cannot approve it. Another owner or admin must approve it.",
            eligibleManagers.filter((m) => m.user_id !== rel.createdByUserId && m.user_id !== rel.submittedByUserId)
          );
        }
      } else {
        // Genuine single-admin tenant: local step-up required for local sessions; WorkOS sessions block.
        const stepUp = await actor.verifyLocalOrWorkOsStepUp();
        if (stepUp === "workos_blocked") {
          throw new ApplicationDomainError(
            403,
            "workos_step_up_unavailable",
            "WorkOS tenants require a second eligible owner or admin to approve a release."
          );
        }
        if (stepUp === "step_up_required") {
          throw new ApplicationDomainError(403, "step_up_required", "Step-up verification required to approve this release.");
        }
      }

      const upd = await client.query<Record<string, unknown>>(
        `UPDATE application_releases
         SET status = 'approved',
             approved_by_user_id = $4,
             approved_by_role = $5,
             approved_at = now(),
             approval_note = $6
         WHERE tenant_id = $1 AND application_id = $2 AND release_id = $3
         RETURNING *`,
        [tenantId, applicationId, releaseId, actor.userId, actorRow.role, note]
      );

      const nextRunAt = app.scheduleCron
        ? computeNextCronRunAt(app.scheduleCron, app.scheduleTimezone, new Date())
        : null;
      await client.query(
        `UPDATE applications
         SET active_release_id = $3, next_run_at = COALESCE(next_run_at, $4), updated_at = now()
         WHERE tenant_id = $1 AND application_id = $2`,
        [tenantId, applicationId, releaseId, nextRunAt]
      );
      await cancelApplicationActionsInTx(client, tenantId, applicationId, "mandate_or_release_changed");

      // Resolve triaged error reports only when at least one active regression case
      // exists AND every active regression case for that report passes on this
      // exact release + revision_hash (Principle 12, M1).
      const resolvedReportsRes = await client.query<{ report_id: string; run_id: string }>(
        `UPDATE application_error_reports er
         SET status = 'resolved'
         WHERE er.tenant_id = $1
           AND er.application_id = $2
           AND er.status = 'triaged'
           AND EXISTS (
             SELECT 1
             FROM application_test_cases tc_any
             WHERE tc_any.tenant_id = er.tenant_id
               AND tc_any.application_id = er.application_id
               AND tc_any.source_error_report_id = er.report_id
               AND tc_any.status = 'active'
           )
           AND NOT EXISTS (
             SELECT 1
             FROM application_test_cases tc_miss
             WHERE tc_miss.tenant_id = er.tenant_id
               AND tc_miss.application_id = er.application_id
               AND tc_miss.source_error_report_id = er.report_id
               AND tc_miss.status = 'active'
               AND NOT EXISTS (
                 SELECT 1
                 FROM application_test_results tr
                 WHERE tr.tenant_id = tc_miss.tenant_id
                   AND tr.application_id = tc_miss.application_id
                   AND tr.test_case_id = tc_miss.test_case_id
                   AND tr.release_id = $3
                   AND tr.revision_hash = $4
                   AND tr.passed = true
               )
           )
         RETURNING er.report_id, er.run_id`,
        [tenantId, applicationId, releaseId, rel.revisionHash]
      );
      for (const resolved of resolvedReportsRes.rows) {
        await ApplicationStore.recordRunEventInTx(client, {
          tenantId,
          runId: resolved.run_id,
          eventType: "error_report.resolved",
          attributes: { reportId: resolved.report_id, releaseId, revisionHash: rel.revisionHash }
        });
        await AuditEventStore.createInTransaction(client, {
          tenantId,
          sessionId: null,
          userId: actor.userId,
          type: "application.error_report_resolved",
          payload: {
            applicationId,
            reportId: resolved.report_id,
            releaseId,
            revisionHash: rel.revisionHash
          }
        });
      }

      await AuditEventStore.createInTransaction(client, {
        tenantId,
        sessionId: null,
        userId: actor.userId,
        type: "application.release_approved",
        payload: {
          applicationId,
          releaseId,
          version: rel.version,
          revisionHash: rel.revisionHash,
          approverRole: actorRow.role
        },
        alsoInTransaction: actor.ownerNotice?.({
          setting: "application_release",
          applicationId,
          releaseId,
          action: "approved"
        })
      });

      return mapRelease(upd.rows[0]!);
    });
  }

  async rollbackRelease(
    tenantId: string,
    applicationId: string,
    targetReleaseId: string,
    actor: ReleaseApprovalActor
  ): Promise<ApplicationReleaseRecord> {
    if (actor.role !== "owner" && actor.role !== "admin") {
      throw new ApplicationDomainError(403, "forbidden", "Only organization owners or admins can roll back releases.");
    }
    return withTenantScope(this.db, tenantId, async (client) => {
      await lockTenantMembership(client, tenantId);
      await this.assertActorIdentityCurrentInTx(client, tenantId, actor);
      const actorCheck = await client.query<{ role: string }>(
        `SELECT tm.role FROM tenant_memberships tm
         LEFT JOIN local_identities li ON li.tenant_id = tm.tenant_id AND li.user_id = tm.user_id
         WHERE tm.tenant_id = $1 AND tm.user_id = $2 AND tm.role IN ('owner', 'admin')
           AND (li.status IS NULL OR li.status = 'active')`,
        [tenantId, actor.userId]
      );
      if (actorCheck.rowCount === 0) {
        throw new ApplicationDomainError(403, "forbidden", "Caller is no longer an active owner or admin.");
      }

      const appRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE`,
        [tenantId, applicationId]
      );
      if (appRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "application_not_found", "Application not found.");
      }
      const app = mapApplication(appRes.rows[0]!);

      const targetRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_releases
         WHERE tenant_id = $1 AND application_id = $2 AND release_id = $3 FOR UPDATE`,
        [tenantId, applicationId, targetReleaseId]
      );
      if (targetRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "release_not_found", "Target release not found.");
      }
      const target = mapRelease(targetRes.rows[0]!);
      if (actor.authorizeDatasets) {
        await assertReadableDatasetsInTx(
          client,
          tenantId,
          target.manifest.inputs.map((i) => i.datasetId),
          { userId: actor.userId, role: actor.role },
          { action: "release_rollback", applicationId, releaseId: targetReleaseId }
        );
      }
      if (target.status !== "approved") {
        throw new ApplicationDomainError(409, "invalid_release_state", "Rollback target must be an approved release.");
      }
      if (target.mandateVersion !== app.mandateVersion) {
        throw new ApplicationDomainError(409, "mandate_version_mismatch", "Target release belongs to a revoked mandate.");
      }
      const expectedRuntime = this.getRuntimeDescriptor(target.manifest.executor);
      if (target.engineVersion !== expectedRuntime.engineVersion || target.templateVersion !== expectedRuntime.templateVersion) {
        throw new ApplicationDomainError(
          409,
          "rollback_requires_approval",
          "Target release runtime version does not match the current executor; create and approve a new release."
        );
      }

      if (app.activeReleaseId) {
        const curRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM application_releases
           WHERE tenant_id = $1 AND application_id = $2 AND release_id = $3`,
          [tenantId, applicationId, app.activeReleaseId]
        );
        if (curRes.rowCount) {
          const current = mapRelease(curRes.rows[0]!);
          if (isReleaseWider(target, current)) {
            throw new ApplicationDomainError(
              409,
              "rollback_requires_approval",
              "Target release has wider scope, schema, SQL, or limits than current active release; create and approve a new release."
            );
          }
        }
      }

      await client.query(
        `UPDATE applications SET active_release_id = $3, updated_at = now() WHERE tenant_id = $1 AND application_id = $2`,
        [tenantId, applicationId, targetReleaseId]
      );
      if (app.activeReleaseId !== targetReleaseId) {
        await cancelApplicationActionsInTx(client, tenantId, applicationId, "mandate_or_release_changed");
      }
      await AuditEventStore.createInTransaction(client, {
        tenantId,
        sessionId: null,
        userId: actor.userId,
        type: "application.release_rolled_back",
        payload: { applicationId, releaseId: targetReleaseId, version: target.version, revisionHash: target.revisionHash },
        alsoInTransaction: actor.ownerNotice?.({
          setting: "application_release",
          applicationId,
          releaseId: targetReleaseId,
          action: "rolled_back"
        })
      });
      return target;
    });
  }

  async revokeMandate(
    tenantId: string,
    applicationId: string,
    actor: { userId: string; role: string; suspend?: boolean; ownerNotice?: OwnerNoticeBuilder }
  ): Promise<{ application: ApplicationRecord; releasedSandboxes: string[] }> {
    if (actor.role !== "owner" && actor.role !== "admin") {
      throw new ApplicationDomainError(403, "forbidden", "Only organization owners or admins can revoke application mandates.");
    }
    return withTenantScope(this.db, tenantId, async (client) => {
      const appRes = await client.query<Record<string, unknown>>(
        `UPDATE applications
         SET mandate_version = mandate_version + 1,
             status = CASE WHEN $3 THEN 'suspended' ELSE status END,
             active_release_id = CASE WHEN $3 THEN NULL ELSE active_release_id END,
             updated_at = now()
         WHERE tenant_id = $1 AND application_id = $2
         RETURNING *`,
        [tenantId, applicationId, actor.suspend ?? true]
      );
      if (appRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "application_not_found", "Application not found.");
      }
      const application = mapApplication(appRes.rows[0]!);

      await client.query(
        `UPDATE application_runs
         SET status = 'cancelled',
             finished_at = COALESCE(finished_at, now()),
             error_code = 'mandate_revoked',
             error_message = 'Application mandate was revoked.'
         WHERE tenant_id = $1 AND application_id = $2 AND status IN ('queued', 'running')`,
        [tenantId, applicationId]
      );

      await discardPendingEventsInTx(client, tenantId, applicationId, "mandate_revoked");
      await cancelApplicationActionsInTx(client, tenantId, applicationId, "mandate_revoked", { unsentEmails: true });

      const cancelledAttempts = await client.query<{ sandbox_id: string | null }>(
        `UPDATE application_run_attempts a
         SET status = 'cancelled',
             finished_at = COALESCE(a.finished_at, now()),
             error_code = 'mandate_revoked',
             error_message = 'Application mandate was revoked.'
         FROM application_runs r
         WHERE a.tenant_id = $1
           AND r.tenant_id = a.tenant_id
           AND r.run_id = a.run_id
           AND r.application_id = $2
           AND a.status IN ('claimed', 'running')
         RETURNING a.sandbox_id`,
        [tenantId, applicationId]
      );

      const cancelledTestExecutions = await client.query<{ sandbox_id: string | null }>(
        `UPDATE application_test_executions
         SET status = 'cancelled',
             executor_duration_ms = COALESCE(
               executor_duration_ms,
               LEAST(reserved_ms, GREATEST(0, ROUND(EXTRACT(EPOCH FROM (now() - started_at)) * 1000)::integer))
             ),
             reserved_ms = 0,
             finished_at = COALESCE(finished_at, now())
         WHERE tenant_id = $1 AND application_id = $2 AND status = 'running'
         RETURNING sandbox_id`,
        [tenantId, applicationId]
      );

      const releasedSandboxes = [
        ...cancelledAttempts.rows.map((r) => r.sandbox_id),
        ...cancelledTestExecutions.rows.map((r) => r.sandbox_id)
      ].filter((s): s is string => typeof s === "string" && s.length > 0);

      if (releasedSandboxes.length > 0) {
        await client.query(
          `INSERT INTO application_sandbox_cleanup (tenant_id, sandbox_id, attempts, next_attempt_at, last_error)
           SELECT $1, id, 0, now() + INTERVAL '10 seconds', 'mandate_revoked'
           FROM unnest($2::text[]) AS id
           ON CONFLICT DO NOTHING`,
          [tenantId, releasedSandboxes]
        );
      }

      for (const runRow of (
        await client.query<{ run_id: string }>(
          `SELECT run_id FROM application_runs WHERE tenant_id = $1 AND application_id = $2 AND error_code = 'mandate_revoked' AND finished_at >= now() - INTERVAL '5 seconds'`,
          [tenantId, applicationId]
        )
      ).rows) {
        await ApplicationStore.recordRunEventInTx(client, {
          tenantId,
          runId: runRow.run_id,
          eventType: "run.cancelled",
          severity: "warn",
          errorClass: "mandate_revoked",
          attributes: { newMandateVersion: application.mandateVersion }
        });
      }

      await AuditEventStore.createInTransaction(client, {
        tenantId,
        sessionId: null,
        userId: actor.userId,
        type: "application.mandate_revoked",
        payload: { applicationId, newMandateVersion: application.mandateVersion, suspended: application.status === "suspended" },
        alsoInTransaction: actor.ownerNotice?.({
          setting: "application_release",
          applicationId,
          releaseId: application.activeReleaseId ?? "revoked",
          action: "mandate_revoked"
        })
      });

      return { application, releasedSandboxes };
    });
  }

  async queueSandboxCleanup(tenantId: string, sandboxId: string, lastError?: string): Promise<void> {
    await withTenantScope(this.db, tenantId, async (client) => {
      await client.query(
        `INSERT INTO application_sandbox_cleanup (tenant_id, sandbox_id, attempts, next_attempt_at, last_error)
         VALUES ($1, $2, 0, now(), $3)
         ON CONFLICT DO NOTHING`,
        [tenantId, sandboxId, lastError ?? null]
      );
    });
  }

  async enqueueRun(
    tenantId: string,
    applicationId: string,
    input: {
      triggerKind: ApplicationTriggerKind;
      humanPresence: boolean;
      initiatedByUserId: string | null;
      referenceTime?: Date;
      timezone?: string;
      viewer?: DatasetViewer;
    }
  ): Promise<ApplicationRunRecord> {
    return withTenantScope(this.db, tenantId, (client) => this.enqueueRunInTx(client, tenantId, applicationId, input));
  }

  /**
   * `triggerEventId` is the idempotency key of an event: the unique index on
   * it refuses a second run.
   */
  async enqueueRunInTx(
    client: PoolClient,
    tenantId: string,
    applicationId: string,
    input: {
      triggerKind: ApplicationTriggerKind;
      humanPresence: boolean;
      initiatedByUserId: string | null;
      referenceTime?: Date;
      timezone?: string;
      viewer?: DatasetViewer;
      triggerEventId?: string;
    }
  ): Promise<ApplicationRunRecord> {
    const runId = uuidv7();
    const referenceTime = input.referenceTime ?? new Date();
    if (referenceTime.getTime() > Date.now() + 60_000) {
      throw new ApplicationDomainError(400, "invalid_reference_time", "Run reference time cannot be in the future.");
    }
    if (input.timezone) {
      validateScheduleInputs(null, input.timezone);
    }

    const appRes = await client.query<Record<string, unknown>>(
      `SELECT * FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE`,
      [tenantId, applicationId]
    );
    if (appRes.rowCount === 0) {
      throw new ApplicationDomainError(404, "application_not_found", "Application not found.");
    }
    const app = mapApplication(appRes.rows[0]!);
    if (app.status !== "active") {
      throw new ApplicationDomainError(409, "application_not_active", "Application is suspended or archived.");
    }
    if (!app.activeReleaseId) {
      throw new ApplicationDomainError(409, "no_active_release", "Application has no approved active release.");
    }
    const relRes = await client.query<Record<string, unknown>>(
      `SELECT * FROM application_releases
       WHERE tenant_id = $1 AND application_id = $2 AND release_id = $3`,
      [tenantId, applicationId, app.activeReleaseId]
    );
    if (relRes.rowCount === 0) {
      throw new ApplicationDomainError(409, "no_active_release", "Active release was not found.");
    }
    const rel = mapRelease(relRes.rows[0]!);
    if (input.viewer) {
      await assertReadableDatasetsInTx(
        client,
        tenantId,
        rel.manifest.inputs.map((i) => i.datasetId),
        input.viewer,
        { action: "run_enqueue", applicationId, releaseId: rel.releaseId }
      );
    }
    if (rel.status !== "approved" || rel.mandateVersion !== app.mandateVersion) {
      throw new ApplicationDomainError(409, "release_not_valid", "Active release is no longer valid for the current mandate.");
    }

    const activeQueueRes = await client.query<{ active_count: string }>(
      `SELECT COUNT(*)::text AS active_count
       FROM application_runs
       WHERE tenant_id = $1 AND application_id = $2 AND status IN ('queued', 'running')`,
      [tenantId, applicationId]
    );
    if (Number(activeQueueRes.rows[0]?.active_count ?? 0) >= 20) {
      throw new ApplicationDomainError(429, "application_run_queue_full", "Too many queued or running executions for this application.");
    }

    const prePinned = await resolveLatestPinnedInputsInTx(client, tenantId, rel.manifest.inputs, referenceTime);
    const ins = await client.query<Record<string, unknown>>(
      `INSERT INTO application_runs (
         tenant_id, run_id, application_id, release_id, mandate_version,
         trigger_kind, human_presence, initiated_by_user_id, reference_time, timezone,
         pinned_inputs_json, trigger_event_id, status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, 'queued')
       RETURNING *`,
      [
        tenantId,
        runId,
        applicationId,
        rel.releaseId,
        app.mandateVersion,
        input.triggerKind,
        input.humanPresence,
        input.initiatedByUserId,
        referenceTime,
        input.timezone ?? app.scheduleTimezone,
        prePinned ? JSON.stringify(prePinned) : null,
        input.triggerEventId ?? null
      ]
    );
    await ApplicationStore.recordRunEventInTx(client, {
      tenantId,
      runId,
      eventType: "run.queued",
      attributes: {
        applicationId,
        releaseId: rel.releaseId,
        mandateVersion: app.mandateVersion,
        triggerKind: input.triggerKind,
        ...(input.triggerEventId ? { triggerEventId: input.triggerEventId } : {}),
        referenceTime: referenceTime.toISOString(),
        snapshotsPinned: Boolean(prePinned)
      }
    });
    await AuditEventStore.createInTransaction(client, {
      tenantId,
      sessionId: null,
      userId: input.initiatedByUserId,
      type: "application.run_queued",
      payload: { applicationId, runId, releaseId: rel.releaseId, triggerKind: input.triggerKind }
    });
    return mapRun(ins.rows[0]!);
  }

  /**
   * Atomically advances `next_run_at` and enqueues the due scheduled run in a
   * single transaction with unique `(tenant_id, application_id, schedule_slot_at)`
   * deduplication (M1).
   */
  async enqueueDueScheduledRun(tenantId: string, applicationId: string): Promise<ApplicationRunRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const appRes = await client.query<Record<string, unknown>>(
        `SELECT *
         FROM applications
         WHERE tenant_id = $1 AND application_id = $2
           AND status = 'active'
           AND active_release_id IS NOT NULL
           AND schedule_cron IS NOT NULL
           AND next_run_at IS NOT NULL
           AND next_run_at <= NOW()
         FOR UPDATE SKIP LOCKED`,
        [tenantId, applicationId]
      );
      if (appRes.rowCount === 0) return null;
      const app = mapApplication(appRes.rows[0]!);
      if (!app.activeReleaseId || !app.scheduleCron || !app.nextRunAt) return null;

      const relRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_releases
         WHERE tenant_id = $1 AND application_id = $2 AND release_id = $3`,
        [tenantId, applicationId, app.activeReleaseId]
      );
      if (relRes.rowCount === 0) return null;
      const rel = mapRelease(relRes.rows[0]!);
      if (rel.status !== "approved" || rel.mandateVersion !== app.mandateVersion) return null;

      const slotAt = new Date(app.nextRunAt);
      const now = new Date();
      const referenceAt = now.getTime() > slotAt.getTime() ? now : slotAt;
      const nextAt = computeNextCronRunAt(app.scheduleCron, app.scheduleTimezone, now);

      await client.query(
        `UPDATE applications SET next_run_at = $3, updated_at = now()
         WHERE tenant_id = $1 AND application_id = $2`,
        [tenantId, applicationId, nextAt]
      );

      const runId = uuidv7();
      const prePinned = await resolveLatestPinnedInputsInTx(client, tenantId, rel.manifest.inputs, referenceAt);
      const ins = await client.query<Record<string, unknown>>(
        `INSERT INTO application_runs (
           tenant_id, run_id, application_id, release_id, mandate_version,
           trigger_kind, human_presence, initiated_by_user_id, reference_time, timezone,
           schedule_slot_at, pinned_inputs_json, status
         )
         VALUES ($1, $2, $3, $4, $5, 'schedule', false, NULL, $6, $7, $8, $9::jsonb, 'queued')
         ON CONFLICT (tenant_id, application_id, schedule_slot_at) WHERE schedule_slot_at IS NOT NULL DO NOTHING
         RETURNING *`,
        [
          tenantId,
          runId,
          applicationId,
          rel.releaseId,
          app.mandateVersion,
          referenceAt,
          app.scheduleTimezone,
          slotAt,
          prePinned ? JSON.stringify(prePinned) : null
        ]
      );
      if (ins.rowCount === 0) return null;

      await ApplicationStore.recordRunEventInTx(client, {
        tenantId,
        runId,
        eventType: "run.queued",
        attributes: {
          applicationId,
          releaseId: rel.releaseId,
          mandateVersion: app.mandateVersion,
          triggerKind: "schedule",
          scheduleSlotAt: slotAt.toISOString(),
          referenceTime: referenceAt.toISOString()
        }
      });
      await AuditEventStore.createInTransaction(client, {
        tenantId,
        sessionId: null,
        userId: null,
        type: "application.run_queued",
        payload: { applicationId, runId, releaseId: rel.releaseId, triggerKind: "schedule" }
      });
      return mapRun(ins.rows[0]!);
    });
  }

  async claimRunAttempt(
    tenantId: string,
    runId: string,
    workerOwnerId: string,
    leaseDurationMs: number
  ): Promise<{
    run: ApplicationRunRecord;
    attempt: ApplicationRunAttemptRecord;
    release: ApplicationReleaseRecord;
    application: ApplicationRecord;
    pinnedInputs: Record<string, PinnedInputSnapshot> | null;
  } | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      // Lock application FOR UPDATE (canonical order: applications -> application_runs -> attempts)
      // so concurrent claims serialize daily executor budget reservations (H6).
      const runPeek = await client.query<{ application_id: string }>(
        `SELECT application_id FROM application_runs WHERE tenant_id = $1 AND run_id = $2`,
        [tenantId, runId]
      );
      if (runPeek.rowCount === 0) return null;
      const appRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE`,
        [tenantId, runPeek.rows[0]!.application_id]
      );
      if (appRes.rowCount === 0) return null;
      const application = mapApplication(appRes.rows[0]!);

      const runRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_runs
         WHERE tenant_id = $1 AND run_id = $2 AND status = 'queued'
         FOR UPDATE SKIP LOCKED`,
        [tenantId, runId]
      );
      if (runRes.rowCount === 0) return null;
      const rawRun = runRes.rows[0]!;
      const run = mapRun(rawRun);

      const relRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_releases WHERE tenant_id = $1 AND release_id = $2`,
        [tenantId, run.releaseId]
      );
      if (relRes.rowCount === 0) return null;
      const release = mapRelease(relRes.rows[0]!);

      // Reserve worst-case executor timeout against unified daily budget atomically (H9, H2).
      const reserveMs = release.manifest.limits.timeoutMs;
      if (application.maxExecutorMsPerDay != null) {
        const usedAndReservedMs = await this.getDailyUsedAndReservedMsInTx(client, tenantId, application.applicationId);
        if (usedAndReservedMs + reserveMs > application.maxExecutorMsPerDay) {
          await client.query(
            `UPDATE application_runs
             SET status = 'refused', finished_at = now(), error_code = 'daily_budget_exceeded',
                 error_message = 'Daily executor duration budget exceeded for this application.'
             WHERE tenant_id = $1 AND run_id = $2`,
            [tenantId, runId]
          );
          await ApplicationStore.recordRunEventInTx(client, {
            tenantId,
            runId,
            eventType: "run.refused",
            severity: "warn",
            errorClass: "daily_budget_exceeded",
            attributes: { usedAndReservedMs, requestedReserveMs: reserveMs, limitMs: application.maxExecutorMsPerDay }
          });
          return null;
        }
      }

      const numRes = await client.query<{ next_num: number; next_fence: number }>(
        `SELECT COALESCE(MAX(attempt_number), 0) + 1 AS next_num,
                COALESCE(MAX(fencing_token), 0) + 1 AS next_fence
         FROM application_run_attempts
         WHERE tenant_id = $1 AND run_id = $2`,
        [tenantId, runId]
      );
      const attemptId = uuidv7();
      const attemptNumber = Number(numRes.rows[0]?.next_num ?? 1);
      const fencingToken = Number(numRes.rows[0]?.next_fence ?? 1);
      const boundedLeaseMs = Math.max(1000, Math.trunc(leaseDurationMs));

      const attemptRes = await client.query<Record<string, unknown>>(
        `INSERT INTO application_run_attempts (
           tenant_id, run_id, attempt_id, attempt_number, fencing_token,
           worker_owner_id, lease_expires_at, reserved_ms, status
         )
         VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp() + ($7 * INTERVAL '1 millisecond'), $8, 'running')
         RETURNING *`,
        [tenantId, runId, attemptId, attemptNumber, fencingToken, workerOwnerId, boundedLeaseMs, reserveMs]
      );

      const updatedRunRes = await client.query<Record<string, unknown>>(
        `UPDATE application_runs
         SET status = 'running',
             attempt_count = attempt_count + 1,
             current_attempt_id = $3,
             started_at = COALESCE(started_at, now())
         WHERE tenant_id = $1 AND run_id = $2
         RETURNING *`,
        [tenantId, runId, attemptId]
      );

      await ApplicationStore.recordRunEventInTx(client, {
        tenantId,
        runId,
        attemptId,
        eventType: "attempt.claimed",
        attributes: { attemptNumber, fencingToken, workerOwnerId }
      });

      const pinnedInputs =
        rawRun.pinned_inputs_json && typeof rawRun.pinned_inputs_json === "object"
          ? (rawRun.pinned_inputs_json as Record<string, PinnedInputSnapshot>)
          : null;

      return {
        run: mapRun(updatedRunRes.rows[0]!),
        attempt: mapAttempt(attemptRes.rows[0]!),
        release,
        application,
        pinnedInputs
      };
    });
  }

  async savePinnedInputs(
    tenantId: string,
    runId: string,
    attemptId: string,
    fencingToken: number,
    pinnedInputs: Record<string, PinnedInputSnapshot>
  ): Promise<boolean> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const rawRun = await this.lockRunHierarchyInTx(client, tenantId, runId);
      if (!rawRun) return false;
      const upd = await client.query(
        `UPDATE application_runs r
         SET pinned_inputs_json = COALESCE(r.pinned_inputs_json, $4::jsonb)
         FROM application_run_attempts a
         WHERE r.tenant_id = $1
           AND r.run_id = $2
           AND a.tenant_id = r.tenant_id
           AND a.attempt_id = $3
           AND r.current_attempt_id = a.attempt_id
           AND a.fencing_token = $5
           AND a.status = 'running'
           AND a.lease_expires_at > clock_timestamp()`,
        [tenantId, runId, attemptId, JSON.stringify(pinnedInputs), fencingToken]
      );
      if (!upd.rowCount) return false;
      await ApplicationStore.recordRunEventInTx(client, {
        tenantId,
        runId,
        attemptId,
        eventType: "input.snapshots_resolved",
        attributes: {
          inputs: Object.fromEntries(
            Object.entries(pinnedInputs).map(([alias, s]) => [alias, { snapshotId: s.snapshotId, version: s.version }])
          )
        }
      });
      return true;
    });
  }

  async renewRunLease(
    tenantId: string,
    runId: string,
    attemptId: string,
    fencingToken: number,
    leaseDurationMs: number
  ): Promise<boolean> {
    const boundedLeaseMs = Math.max(1000, Math.trunc(leaseDurationMs));
    return withTenantScope(this.db, tenantId, async (client) => {
      const rawRun = await this.lockRunHierarchyInTx(client, tenantId, runId);
      if (!rawRun) return false;
      const upd = await client.query(
        `UPDATE application_run_attempts a
         SET lease_expires_at = clock_timestamp() + ($4 * INTERVAL '1 millisecond')
         FROM application_runs r, applications app
         WHERE a.tenant_id = $1
           AND a.attempt_id = $2
           AND a.fencing_token = $3
           AND a.status = 'running'
           AND a.lease_expires_at > clock_timestamp()
           AND r.tenant_id = a.tenant_id
           AND r.run_id = a.run_id
           AND r.run_id = $5
           AND r.status = 'running'
           AND r.current_attempt_id = a.attempt_id
           AND app.tenant_id = r.tenant_id
           AND app.application_id = r.application_id
           AND app.status = 'active'
           AND app.mandate_version = r.mandate_version
           AND app.active_release_id = r.release_id`,
        [tenantId, attemptId, fencingToken, boundedLeaseMs, runId]
      );
      return Boolean(upd.rowCount && upd.rowCount > 0);
    });
  }

  async reclaimExpiredAttempt(
    tenantId: string,
    runId: string,
    attemptId: string
  ): Promise<{ reclaimed: boolean; requeued: boolean; orphanedSandboxId: string | null }> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const rawRun = await this.lockRunHierarchyInTx(client, tenantId, runId, { skipLocked: true });
      if (!rawRun || rawRun.status !== "running" || rawRun.current_attempt_id !== attemptId) {
        return { reclaimed: false, requeued: false, orphanedSandboxId: null };
      }
      const run = mapRun(rawRun);

      const attRes = await client.query<Record<string, unknown>>(
        `UPDATE application_run_attempts
         SET status = 'expired',
             finished_at = COALESCE(finished_at, now()),
             error_code = 'attempt_lease_expired',
             error_message = 'Worker lease expired before completion.',
             executor_duration_ms = COALESCE(
               executor_duration_ms,
               LEAST(reserved_ms, GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (COALESCE(finished_at, clock_timestamp()) - started_at)) * 1000)::int))
             ),
             reserved_ms = 0
         WHERE tenant_id = $1
           AND attempt_id = $2
           AND (
             (status IN ('claimed', 'running') AND lease_expires_at <= clock_timestamp())
             OR (status = 'fenced' AND error_code = 'attempt_lease_expired')
           )
         RETURNING sandbox_id`,
        [tenantId, attemptId]
      );
      if (attRes.rowCount === 0) return { reclaimed: false, requeued: false, orphanedSandboxId: null };
      const orphanedSandboxId = attRes.rows[0]?.sandbox_id ? String(attRes.rows[0]!.sandbox_id) : null;
      if (orphanedSandboxId) {
        await client.query(
          `INSERT INTO application_sandbox_cleanup (tenant_id, sandbox_id, attempts, next_attempt_at)
           VALUES ($1, $2, 0, now())
           ON CONFLICT DO NOTHING`,
          [tenantId, orphanedSandboxId]
        );
      }

      const canRetry = run.attemptCount < run.maxAttempts;
      if (canRetry) {
        await client.query(
          `UPDATE application_runs
           SET status = 'queued', current_attempt_id = NULL
           WHERE tenant_id = $1 AND run_id = $2`,
          [tenantId, runId]
        );
      } else {
        await client.query(
          `UPDATE application_runs
           SET status = 'failed', current_attempt_id = NULL, finished_at = now(),
               error_code = 'attempt_lease_expired', error_message = 'Application execution timed out after maximum retry attempts.'
           WHERE tenant_id = $1 AND run_id = $2`,
          [tenantId, runId]
        );
      }

      await ApplicationStore.recordRunEventInTx(client, {
        tenantId,
        runId,
        attemptId,
        eventType: "attempt.lease_expired",
        severity: "warn",
        errorClass: "attempt_lease_expired",
        attributes: { requeued: canRetry, attemptCount: run.attemptCount, maxAttempts: run.maxAttempts }
      });

      return { reclaimed: true, requeued: canRetry, orphanedSandboxId };
    });
  }

  async attachAttemptSandbox(
    tenantId: string,
    attemptId: string,
    sandboxId: string,
    fencingToken: number
  ): Promise<boolean> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const attPeek = await client.query<{ run_id: string }>(
        `SELECT run_id FROM application_run_attempts WHERE tenant_id = $1 AND attempt_id = $2`,
        [tenantId, attemptId]
      );
      if (attPeek.rowCount === 0) return false;
      const rawRun = await this.lockRunHierarchyInTx(client, tenantId, attPeek.rows[0]!.run_id);
      if (!rawRun) return false;

      const upd = await client.query<{ run_id: string }>(
        `UPDATE application_run_attempts a
         SET sandbox_id = $3
         FROM application_runs r, applications app
         WHERE a.tenant_id = $1
           AND a.attempt_id = $2
           AND a.status IN ('claimed', 'running')
           AND a.lease_expires_at > clock_timestamp()
           AND a.fencing_token = $4
           AND r.tenant_id = a.tenant_id
           AND r.run_id = a.run_id
           AND r.status = 'running'
           AND r.current_attempt_id = a.attempt_id
           AND app.tenant_id = r.tenant_id
           AND app.application_id = r.application_id
           AND app.status = 'active'
           AND app.mandate_version = r.mandate_version
           AND app.active_release_id = r.release_id
         RETURNING r.run_id`,
        [tenantId, attemptId, sandboxId, fencingToken]
      );
      if (upd.rowCount === 0) return false;
      await ApplicationStore.recordRunEventInTx(client, {
        tenantId,
        runId: upd.rows[0]!.run_id,
        attemptId,
        eventType: "sandbox.attached",
        attributes: { sandboxId }
      });
      return true;
    });
  }

  async publishAttemptOutput(input: {
    tenantId: string;
    runId: string;
    attemptId: string;
    fencingToken: number;
    inputSnapshotIds: Record<string, string>;
    sourceSnapshotAt: Date;
    columns: ApplicationOutputRecord["columns"];
    previewRows: Array<Record<string, unknown>>;
    totalRowCount: number;
    executorStartMs: number;
    executorDurationMs: number;
    inputBytes: number;
    outputBytes: number;
    estimatedCostMicrousd: number;
    engineVersion?: string;
    templateVersion?: string;
    outputStorageKey?: string | null;
    outputChecksumSha256?: string | null;
  }): Promise<{ published: boolean; output: ApplicationOutputRecord | null; reason?: string }> {
    return withTenantScope(this.db, input.tenantId, async (client) => {
      // Lock tenant_settings and policy rules first so concurrent mode/rule edits serialize with publish (C2, H7).
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('tenant_settings:' || $1, 0))`, [input.tenantId]);
      await lockPolicyRules(client, input.tenantId);

      const runPeek = await client.query<{ application_id: string }>(
        `SELECT application_id FROM application_runs WHERE tenant_id = $1 AND run_id = $2`,
        [input.tenantId, input.runId]
      );
      if (runPeek.rowCount === 0) return { published: false, output: null, reason: "run_not_found" };

      // Canonical lock order: applications -> application_runs -> application_run_attempts.
      const appRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE`,
        [input.tenantId, runPeek.rows[0]!.application_id]
      );
      if (appRes.rowCount === 0) return { published: false, output: null, reason: "application_not_found" };
      const app = mapApplication(appRes.rows[0]!);

      const runRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_runs WHERE tenant_id = $1 AND run_id = $2 FOR UPDATE`,
        [input.tenantId, input.runId]
      );
      if (runRes.rowCount === 0) return { published: false, output: null, reason: "run_not_found" };
      const run = mapRun(runRes.rows[0]!);

      const attRes = await client.query<Record<string, unknown> & { lease_valid: boolean }>(
        `SELECT *, (lease_expires_at > clock_timestamp()) AS lease_valid
         FROM application_run_attempts WHERE tenant_id = $1 AND attempt_id = $2 FOR UPDATE`,
        [input.tenantId, input.attemptId]
      );
      if (attRes.rowCount === 0) return { published: false, output: null, reason: "attempt_not_found" };
      const attRow = attRes.rows[0]!;
      const attempt = mapAttempt(attRow);

      const relRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_releases WHERE tenant_id = $1 AND application_id = $2 AND release_id = $3`,
        [input.tenantId, run.applicationId, run.releaseId]
      );
      if (relRes.rowCount === 0) {
        return { published: false, output: null, reason: "release_not_found" };
      }
      const release = mapRelease(relRes.rows[0]!);

      const settleMetricsSql = `
        reserved_ms = 0,
        executor_start_ms = $3,
        executor_duration_ms = $4,
        input_bytes = $5,
        output_bytes = $6,
        estimated_cost_microusd = $7`;
      const settleMetricsParams = [
        input.executorStartMs,
        input.executorDurationMs,
        input.inputBytes,
        input.outputBytes,
        input.estimatedCostMicrousd
      ];

      if (app.status !== "active" || app.mandateVersion !== run.mandateVersion || app.activeReleaseId !== run.releaseId) {
        await client.query(
          `UPDATE application_run_attempts SET status = 'fenced', finished_at = now(), error_code = 'mandate_or_release_changed', ${settleMetricsSql}
           WHERE tenant_id = $1 AND attempt_id = $2`,
          [input.tenantId, input.attemptId, ...settleMetricsParams]
        );
        await client.query(
          `UPDATE application_runs SET status = 'cancelled', finished_at = COALESCE(finished_at, now()),
                  error_code = 'mandate_or_release_changed',
                  error_message = 'Application mandate or active release changed before publication.'
           WHERE tenant_id = $1 AND run_id = $2 AND status IN ('queued', 'running')`,
          [input.tenantId, input.runId]
        );
        await ApplicationStore.recordRunEventInTx(client, {
          tenantId: input.tenantId,
          runId: input.runId,
          attemptId: input.attemptId,
          eventType: "run.cancelled",
          severity: "warn",
          errorClass: "mandate_or_release_changed"
        });
        return { published: false, output: null, reason: "mandate_or_release_changed" };
      }

      if (
        run.status !== "running" ||
        run.currentAttemptId !== input.attemptId ||
        attempt.fencingToken !== input.fencingToken ||
        attempt.status !== "running" ||
        !attRow.lease_valid
      ) {
        const reason = !attRow.lease_valid ? "attempt_lease_expired" : "fenced_by_newer_attempt";
        await client.query(
          `UPDATE application_run_attempts SET status = 'fenced', finished_at = now(), error_code = $8, ${settleMetricsSql}
           WHERE tenant_id = $1 AND attempt_id = $2 AND status IN ('claimed', 'running')`,
          [input.tenantId, input.attemptId, ...settleMetricsParams, reason]
        );
        await ApplicationStore.recordRunEventInTx(client, {
          tenantId: input.tenantId,
          runId: input.runId,
          attemptId: input.attemptId,
          eventType: "attempt.fenced",
          severity: "warn",
          errorClass: reason
        });
        return { published: false, output: null, reason };
      }

      // Verify release digest & runtime version match (H4).
      const recomputedHash = computeReleaseHash({
        sqlQuery: release.sqlQuery,
        manifest: release.manifest,
        metricDefinition: release.metricDefinition,
        mandateVersion: release.mandateVersion,
        engineVersion: release.engineVersion,
        templateVersion: release.templateVersion
      });
      const runtime = this.getRuntimeDescriptor(release.manifest.executor);
      if (
        recomputedHash !== release.revisionHash ||
        release.engineVersion !== (input.engineVersion ?? runtime.engineVersion) ||
        release.templateVersion !== (input.templateVersion ?? runtime.templateVersion)
      ) {
        await client.query(
          `UPDATE application_run_attempts SET status = 'refused', finished_at = now(), error_code = 'runtime_version_mismatch', ${settleMetricsSql}
           WHERE tenant_id = $1 AND attempt_id = $2`,
          [input.tenantId, input.attemptId, ...settleMetricsParams]
        );
        await client.query(
          `UPDATE application_runs SET status = 'refused', finished_at = now(), error_code = 'runtime_version_mismatch', error_message = 'Execution runtime does not match approved release.'
           WHERE tenant_id = $1 AND run_id = $2`,
          [input.tenantId, input.runId]
        );
        return { published: false, output: null, reason: "runtime_version_mismatch" };
      }

      // Re-evaluate Policy Center kill-switch inside the publication transaction (C2).
      const policy = await checkRunKillSwitchInTx(client, {
        tenantId: input.tenantId,
        applicationId: app.applicationId,
        slug: app.slug
      });
      await ApplicationStore.recordRunEventInTx(client, {
        tenantId: input.tenantId,
        runId: input.runId,
        attemptId: input.attemptId,
        eventType: "policy.checked",
        severity: policy.allowed ? "info" : "warn",
        attributes: { phase: "publish", allowed: policy.allowed, mode: policy.mode, matchedRuleId: policy.matchedRuleId }
      });
      if (!policy.allowed) {
        await client.query(
          `UPDATE application_run_attempts SET status = 'refused', finished_at = now(), error_code = 'policy_kill_switch', ${settleMetricsSql}
           WHERE tenant_id = $1 AND attempt_id = $2`,
          [input.tenantId, input.attemptId, ...settleMetricsParams]
        );
        await client.query(
          `UPDATE application_runs SET status = 'refused', finished_at = now(), error_code = 'policy_kill_switch', error_message = 'Blocked by Policy Center kill-switch rule.'
           WHERE tenant_id = $1 AND run_id = $2`,
          [input.tenantId, input.runId]
        );
        await ApplicationStore.recordRunEventInTx(client, {
          tenantId: input.tenantId,
          runId: input.runId,
          attemptId: input.attemptId,
          eventType: "run.refused",
          severity: "warn",
          errorClass: "policy_kill_switch",
          attributes: { matchedRuleId: policy.matchedRuleId, phase: "publish" }
        });
        return { published: false, output: null, reason: "policy_kill_switch" };
      }

      // Validate output schema and caps strictly against the approved manifest (C1).
      try {
        validateExecutionOutputAgainstManifest(input.columns, input.previewRows, release.manifest);
      } catch (err) {
        const message = err instanceof ApplicationOutputContractError ? err.message : "Output contract mismatch.";
        await client.query(
          `UPDATE application_run_attempts SET status = 'failed', finished_at = now(), error_code = 'output_contract_mismatch', error_message = $8, ${settleMetricsSql}
           WHERE tenant_id = $1 AND attempt_id = $2`,
          [input.tenantId, input.attemptId, ...settleMetricsParams, message]
        );
        await client.query(
          `UPDATE application_runs SET status = 'failed', finished_at = now(), error_code = 'output_contract_mismatch', error_message = $3
           WHERE tenant_id = $1 AND run_id = $2`,
          [input.tenantId, input.runId, message]
        );
        await ApplicationStore.recordRunEventInTx(client, {
          tenantId: input.tenantId,
          runId: input.runId,
          attemptId: input.attemptId,
          eventType: "run.failed",
          severity: "error",
          errorClass: "output_contract_mismatch"
        });
        return { published: false, output: null, reason: "output_contract_mismatch" };
      }

      // Ensure an older or backdated run never replaces a newer enterprise report output (Principle 5, H12).
      const newerPublished = await client.query<{ output_id: string }>(
        `SELECT o.output_id
         FROM application_run_outputs o
         JOIN application_runs r ON r.tenant_id = o.tenant_id AND r.run_id = o.run_id
         WHERE o.tenant_id = $1
           AND o.application_id = $2
           AND o.is_current = true
           AND (r.created_at > $3 OR (r.created_at = $3 AND r.run_id > $4) OR o.reference_time > $5)`,
        [input.tenantId, run.applicationId, run.createdAt, run.runId, run.referenceTime]
      );
      if (newerPublished.rowCount && newerPublished.rowCount > 0) {
        await client.query(
          `UPDATE application_run_attempts SET status = 'fenced', finished_at = now(), error_code = 'superseded_by_newer_run', ${settleMetricsSql}
           WHERE tenant_id = $1 AND attempt_id = $2`,
          [input.tenantId, input.attemptId, ...settleMetricsParams]
        );
        await client.query(
          `UPDATE application_runs SET status = 'cancelled', finished_at = now(), error_code = 'superseded_by_newer_run' WHERE tenant_id = $1 AND run_id = $2`,
          [input.tenantId, input.runId]
        );
        await ApplicationStore.recordRunEventInTx(client, {
          tenantId: input.tenantId,
          runId: input.runId,
          attemptId: input.attemptId,
          eventType: "attempt.fenced",
          severity: "warn",
          errorClass: "superseded_by_newer_run"
        });
        return { published: false, output: null, reason: "superseded_by_newer_run" };
      }

      await client.query(
        `UPDATE application_run_outputs SET is_current = false
         WHERE tenant_id = $1 AND application_id = $2 AND is_current = true`,
        [input.tenantId, run.applicationId]
      );

      const outputId = uuidv7();
      const outRes = await client.query<Record<string, unknown>>(
        `INSERT INTO application_run_outputs (
           tenant_id, output_id, application_id, release_id, run_id, attempt_id,
           is_current, input_snapshot_ids, source_snapshot_at, reference_time, executed_at,
           row_count, columns_json, preview_rows_json, output_storage_key, output_checksum_sha256
         )
         VALUES ($1, $2, $3, $4, $5, $6, true, $7::jsonb, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14, $15)
         RETURNING *`,
        [
          input.tenantId,
          outputId,
          run.applicationId,
          run.releaseId,
          input.runId,
          input.attemptId,
          JSON.stringify(input.inputSnapshotIds),
          input.sourceSnapshotAt,
          run.referenceTime,
          attempt.startedAt,
          input.totalRowCount,
          JSON.stringify(input.columns),
          JSON.stringify(input.previewRows),
          input.outputStorageKey ?? null,
          input.outputChecksumSha256 ?? null
        ]
      );

      await client.query(
        `UPDATE application_run_attempts
         SET status = 'succeeded',
             reserved_ms = 0,
             executor_start_ms = $3,
             executor_duration_ms = $4,
             input_bytes = $5,
             output_bytes = $6,
             estimated_cost_microusd = $7,
             finished_at = now()
         WHERE tenant_id = $1 AND attempt_id = $2`,
        [
          input.tenantId,
          input.attemptId,
          input.executorStartMs,
          input.executorDurationMs,
          input.inputBytes,
          input.outputBytes,
          input.estimatedCostMicrousd
        ]
      );

      // The report is current from here. Only the external action can wait.
      const runStatus = await stageRunActionInTx(client, {
        tenantId: input.tenantId,
        application: app,
        release,
        run,
        rowCount: input.totalRowCount,
        mail: this.mail
      });
      await client.query(
        `UPDATE application_runs
         SET status = $5,
             winning_attempt_id = $3,
             source_snapshot_at = $4,
             published_at = now(),
             finished_at = CASE WHEN $5 = 'succeeded' THEN now() END
         WHERE tenant_id = $1 AND run_id = $2`,
        [input.tenantId, input.runId, input.attemptId, input.sourceSnapshotAt, runStatus]
      );

      await ApplicationStore.recordRunEventInTx(client, {
        tenantId: input.tenantId,
        runId: input.runId,
        attemptId: input.attemptId,
        eventType: "run.published",
        durationMs: input.executorDurationMs,
        attributes: {
          outputId,
          rowCount: input.totalRowCount,
          executorStartMs: input.executorStartMs,
          executorDurationMs: input.executorDurationMs,
          inputBytes: input.inputBytes,
          outputBytes: input.outputBytes,
          estimatedCostMicrousd: input.estimatedCostMicrousd
        }
      });

      await AuditEventStore.createInTransaction(client, {
        tenantId: input.tenantId,
        sessionId: null,
        userId: run.initiatedByUserId,
        type: "application.run_published",
        payload: {
          applicationId: run.applicationId,
          releaseId: run.releaseId,
          runId: input.runId,
          outputId,
          rowCount: input.totalRowCount
        }
      });

      return { published: true, output: mapOutput(outRes.rows[0]!) };
    });
  }

  /** Ends a data-event run whose approved condition is not true. It publishes nothing. */
  async finishConditionNotMet(input: {
    tenantId: string;
    runId: string;
    attemptId: string;
    fencingToken: number;
    executorStartMs: number;
    executorDurationMs: number;
    inputBytes: number;
    outputBytes: number;
    estimatedCostMicrousd: number;
  }): Promise<boolean> {
    return withTenantScope(this.db, input.tenantId, async (client) => {
      const rawRun = await this.lockRunHierarchyInTx(client, input.tenantId, input.runId);
      if (!rawRun) return false;
      const run = mapRun(rawRun);
      if (run.status !== "running" || run.currentAttemptId !== input.attemptId) return false;
      const attempt = await client.query(
        `UPDATE application_run_attempts
         SET status = 'succeeded', reserved_ms = 0, finished_at = now(),
             executor_start_ms = $4, executor_duration_ms = $5, input_bytes = $6, output_bytes = $7,
             estimated_cost_microusd = $8
         WHERE tenant_id = $1 AND attempt_id = $2 AND fencing_token = $3
           AND status IN ('claimed', 'running') AND lease_expires_at > clock_timestamp()`,
        [
          input.tenantId,
          input.attemptId,
          input.fencingToken,
          input.executorStartMs,
          input.executorDurationMs,
          input.inputBytes,
          input.outputBytes,
          input.estimatedCostMicrousd
        ]
      );
      if (attempt.rowCount === 0) return false;
      await client.query(
        `UPDATE application_runs
         SET status = 'cancelled', finished_at = now(), winning_attempt_id = $3, error_code = 'event_condition_not_met',
             error_message = 'The condition of the release was not true for this data. No report was published.'
         WHERE tenant_id = $1 AND run_id = $2`,
        [input.tenantId, input.runId, input.attemptId]
      );
      await recordRunEventInTx(client, {
        tenantId: input.tenantId,
        runId: input.runId,
        attemptId: input.attemptId,
        eventType: "run.condition_not_met",
        durationMs: input.executorDurationMs
      });
      await AuditEventStore.createInTransaction(client, {
        tenantId: input.tenantId,
        sessionId: null,
        userId: null,
        type: "application.run_condition_not_met",
        payload: { applicationId: run.applicationId, releaseId: run.releaseId, runId: input.runId }
      });
      return true;
    });
  }

  async failAttempt(input: {
    tenantId: string;
    runId: string;
    attemptId: string;
    fencingToken: number;
    status: "failed" | "refused";
    errorCode: string;
    errorMessage: string;
    executorDurationMs?: number;
  }): Promise<void> {
    const safeMessage = redactSecrets(input.errorMessage).slice(0, 500);
    await withTenantScope(this.db, input.tenantId, async (client) => {
      const rawRun = await this.lockRunHierarchyInTx(client, input.tenantId, input.runId);
      if (!rawRun) return;
      const run = mapRun(rawRun);
      if (run.currentAttemptId && run.currentAttemptId !== input.attemptId) {
        return;
      }

      const attStatus = input.status === "refused" ? "refused" : "failed";
      const attUpd = await client.query(
        `UPDATE application_run_attempts
         SET status = $5,
             reserved_ms = 0,
             finished_at = now(),
             error_code = $3,
             error_message = $4,
             executor_duration_ms = COALESCE(executor_duration_ms, $6)
         WHERE tenant_id = $1
           AND attempt_id = $2
           AND status IN ('claimed', 'running')
           AND fencing_token = $7
           AND lease_expires_at > clock_timestamp()`,
        [
          input.tenantId,
          input.attemptId,
          input.errorCode,
          safeMessage,
          attStatus,
          input.executorDurationMs ?? null,
          input.fencingToken
        ]
      );
      if (attUpd.rowCount === 0) return;

      await client.query(
        `UPDATE application_runs
         SET status = $3, finished_at = now(), error_code = $4, error_message = $5
         WHERE tenant_id = $1 AND run_id = $2 AND status IN ('queued', 'running')`,
        [input.tenantId, input.runId, input.status, input.errorCode, safeMessage]
      );
      await ApplicationStore.recordRunEventInTx(client, {
        tenantId: input.tenantId,
        runId: input.runId,
        attemptId: input.attemptId,
        eventType: input.status === "refused" ? "run.refused" : "run.failed",
        severity: "error",
        errorClass: input.errorCode,
        attributes: { errorCode: input.errorCode }
      });
      await AuditEventStore.createInTransaction(client, {
        tenantId: input.tenantId,
        sessionId: null,
        userId: run.initiatedByUserId,
        type: "application.run_failed",
        payload: {
          applicationId: run.applicationId,
          releaseId: run.releaseId,
          runId: input.runId,
          status: input.status,
          errorCode: input.errorCode
        }
      });
    });
  }

  async getRun(tenantId: string, applicationId: string, runId: string): Promise<ApplicationRunRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_runs WHERE tenant_id = $1 AND application_id = $2 AND run_id = $3`,
        [tenantId, applicationId, runId]
      );
      return res.rowCount ? mapRun(res.rows[0]!) : null;
    });
  }

  async listRunEvents(tenantId: string, applicationId: string, runId: string): Promise<ApplicationRunEventRecord[] | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const runCheck = await client.query<{ run_id: string }>(
        `SELECT run_id FROM application_runs WHERE tenant_id = $1 AND application_id = $2 AND run_id = $3`,
        [tenantId, applicationId, runId]
      );
      if (runCheck.rowCount === 0) return null;
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_run_events
         WHERE tenant_id = $1 AND run_id = $2
         ORDER BY id ASC`,
        [tenantId, runId]
      );
      return res.rows.map(mapRunEvent);
    });
  }

  async getRunOutput(tenantId: string, applicationId: string, runId: string): Promise<ApplicationOutputRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_run_outputs
         WHERE tenant_id = $1 AND application_id = $2 AND run_id = $3`,
        [tenantId, applicationId, runId]
      );
      return res.rowCount ? mapOutput(res.rows[0]!) : null;
    });
  }

  async reportOutputError(
    tenantId: string,
    applicationId: string,
    input: { runId: string; outputId?: string | null; summary: string; expectedBehavior?: string },
    actorUserId: string,
    viewer?: DatasetViewer
  ): Promise<ApplicationErrorReportRecord> {
    const reportId = uuidv7();
    return withTenantScope(this.db, tenantId, async (client) => {
      const runRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_runs
         WHERE tenant_id = $1 AND application_id = $2 AND run_id = $3`,
        [tenantId, applicationId, input.runId]
      );
      if (runRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "run_not_found", "Application run not found.");
      }
      const run = mapRun(runRes.rows[0]!);
      if (viewer) {
        const relRes = await client.query<{ manifest_json: ApplicationManifest | null }>(
          `SELECT manifest_json FROM application_releases
           WHERE tenant_id = $1 AND application_id = $2 AND release_id = $3`,
          [tenantId, applicationId, run.releaseId]
        );
        const datasetIds = relRes.rows.flatMap((r) => r.manifest_json?.inputs.map((i) => i.datasetId) ?? []);
        await assertReadableDatasetsInTx(client, tenantId, datasetIds, viewer, {
          action: "error_report",
          applicationId,
          releaseId: run.releaseId,
          runId: run.runId
        });
      }
      if (input.outputId) {
        const outCheck = await client.query<{ output_id: string }>(
          `SELECT output_id FROM application_run_outputs
           WHERE tenant_id = $1 AND application_id = $2 AND run_id = $3 AND output_id = $4`,
          [tenantId, applicationId, input.runId, input.outputId]
        );
        if (outCheck.rowCount === 0) {
          throw new ApplicationDomainError(404, "output_not_found", "Referenced run output not found for this application run.");
        }
      }
      const ins = await client.query<Record<string, unknown>>(
        `INSERT INTO application_error_reports (
           tenant_id, report_id, application_id, release_id, run_id, output_id,
           reported_by_user_id, summary, expected_behavior
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING *`,
        [
          tenantId,
          reportId,
          applicationId,
          run.releaseId,
          input.runId,
          input.outputId ?? null,
          actorUserId,
          input.summary,
          input.expectedBehavior ?? ""
        ]
      );
      await ApplicationStore.recordRunEventInTx(client, {
        tenantId,
        runId: input.runId,
        eventType: "output.error_reported",
        severity: "warn",
        attributes: { reportId }
      });
      await AuditEventStore.createInTransaction(client, {
        tenantId,
        sessionId: null,
        userId: actorUserId,
        type: "application.error_reported",
        payload: { applicationId, runId: input.runId, reportId }
      });
      return mapErrorReport(ins.rows[0]!);
    });
  }

  async getApplication(
    tenantId: string,
    applicationId: string
  ): Promise<ApplicationRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM applications WHERE tenant_id = $1 AND application_id = $2`,
        [tenantId, applicationId]
      );
      return res.rowCount ? mapApplication(res.rows[0]!) : null;
    });
  }

  private async getDailyUsedAndReservedMsInTx(
    client: PoolClient,
    tenantId: string,
    applicationId: string
  ): Promise<number> {
    const spentRes = await client.query<{ used_ms: string }>(
      `SELECT (
         COALESCE((
           SELECT COALESCE(SUM(a.executor_duration_ms), 0) +
                  COALESCE(SUM(CASE WHEN a.status IN ('claimed', 'running') THEN a.reserved_ms ELSE 0 END), 0)
           FROM application_run_attempts a
           JOIN application_runs r ON r.tenant_id = a.tenant_id AND r.run_id = a.run_id
           WHERE a.tenant_id = $1 AND r.application_id = $2 AND a.started_at >= date_trunc('day', now())
         ), 0) +
         COALESCE((
           SELECT COALESCE(SUM(te.executor_duration_ms), 0) +
                  COALESCE(SUM(CASE WHEN te.status = 'running' THEN te.reserved_ms ELSE 0 END), 0)
           FROM application_test_executions te
           WHERE te.tenant_id = $1 AND te.application_id = $2 AND te.started_at >= date_trunc('day', now())
         ), 0)
       )::text AS used_ms`,
      [tenantId, applicationId]
    );
    return Number(spentRes.rows[0]?.used_ms ?? 0);
  }

  /**
   * Atomically checks application active status, release state/mandate/hash,
   * active test fixture availability, and unified daily executor budget before
   * starting a sandboxed test case execution (H2, H3).
   */
  async reserveTestCaseExecution(
    tenantId: string,
    input: {
      applicationId: string;
      releaseId: string;
      testCaseId: string;
      expectedRevisionHash: string;
      reserveMs: number;
    }
  ): Promise<{ executionId: string }> {
    const executionId = uuidv7();
    // Reclaim any stale abandoned test reservations in their own committed TX
    // FIRST so a subsequent daily_budget_exceeded rollback never undoes cleanup (H2).
    await withTenantScope(this.db, tenantId, async (client) => {
      const abandonedRes = await client.query<{ sandbox_id: string | null }>(
        `UPDATE application_test_executions
         SET status = 'failed',
             executor_duration_ms = COALESCE(executor_duration_ms, reserved_ms),
             reserved_ms = 0,
             finished_at = COALESCE(finished_at, now())
         WHERE tenant_id = $1
           AND application_id = $2
           AND status = 'running'
           AND started_at < now() - make_interval(secs => GREATEST(60.0, reserved_ms / 1000.0 + 120.0))
         RETURNING sandbox_id`,
        [tenantId, input.applicationId]
      );
      const abandonedSandboxes = abandonedRes.rows
        .map((r) => r.sandbox_id)
        .filter((s): s is string => typeof s === "string" && s.length > 0);
      if (abandonedSandboxes.length > 0) {
        await client.query(
          `INSERT INTO application_sandbox_cleanup (tenant_id, sandbox_id, attempts, next_attempt_at, last_error)
           SELECT $1, id, 0, now() + INTERVAL '5 seconds', 'test_execution_abandoned'
           FROM unnest($2::text[]) AS id
           ON CONFLICT DO NOTHING`,
          [tenantId, abandonedSandboxes]
        );
      }
    });

    return withTenantScope(this.db, tenantId, async (client) => {
      const appRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE`,
        [tenantId, input.applicationId]
      );
      if (appRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "application_not_found", "Application not found.");
      }
      const app = mapApplication(appRes.rows[0]!);
      if (app.status !== "active") {
        throw new ApplicationDomainError(
          409,
          "application_not_active",
          "Cannot run tests when the application is suspended or archived."
        );
      }

      const relRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_releases
         WHERE tenant_id = $1 AND application_id = $2 AND release_id = $3`,
        [tenantId, input.applicationId, input.releaseId]
      );
      if (relRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "release_not_found", "Release not found.");
      }
      const rel = mapRelease(relRes.rows[0]!, true);
      if (rel.status !== "draft" && rel.status !== "pending_approval" && rel.status !== "approved") {
        throw new ApplicationDomainError(
          409,
          "invalid_release_state",
          `Cannot execute test suite against a release in state "${rel.status}".`
        );
      }
      if (rel.revisionHash !== input.expectedRevisionHash || rel.mandateVersion !== app.mandateVersion) {
        throw new ApplicationDomainError(
          409,
          "mandate_or_release_changed",
          "Release digest or mandate version is no longer current for this application."
        );
      }

      const tcRes = await client.query<{ status: string; fixture_id: string | null }>(
        `SELECT status, fixture_id
         FROM application_test_cases
         WHERE tenant_id = $1 AND application_id = $2 AND test_case_id = $3
         FOR UPDATE`,
        [tenantId, input.applicationId, input.testCaseId]
      );
      if (tcRes.rowCount === 0 || tcRes.rows[0]!.status !== "active" || !tcRes.rows[0]!.fixture_id) {
        throw new ApplicationDomainError(
          409,
          "test_case_unavailable",
          "Test case or fixture is no longer active."
        );
      }

      if (app.maxExecutorMsPerDay != null) {
        const usedAndReservedMs = await this.getDailyUsedAndReservedMsInTx(client, tenantId, input.applicationId);
        if (usedAndReservedMs + input.reserveMs > app.maxExecutorMsPerDay) {
          throw new ApplicationDomainError(
            429,
            "daily_budget_exceeded",
            "Daily executor duration budget exceeded for running this test case."
          );
        }
      }

      await client.query(
        `INSERT INTO application_test_executions (
           tenant_id, execution_id, application_id, release_id, test_case_id,
           status, reserved_ms, started_at
         )
         VALUES ($1, $2, $3, $4, $5, 'running', $6, now())`,
        [tenantId, executionId, input.applicationId, input.releaseId, input.testCaseId, input.reserveMs]
      );
      return { executionId };
    });
  }

  async attachTestSandbox(tenantId: string, executionId: string, sandboxId: string): Promise<void> {
    await withTenantScope(this.db, tenantId, async (client) => {
      const upd = await client.query<{ execution_id: string }>(
        `UPDATE application_test_executions
         SET sandbox_id = $3
         WHERE tenant_id = $1 AND execution_id = $2 AND status = 'running'
         RETURNING execution_id`,
        [tenantId, executionId, sandboxId]
      );
      if (upd.rowCount === 0) {
        throw new ApplicationDomainError(409, "mandate_revoked", "Test execution was cancelled before sandbox attachment.");
      }
    });
  }

  async completeTestExecution(
    tenantId: string,
    executionId: string,
    status: "completed" | "failed",
    durationMs: number
  ): Promise<void> {
    await withTenantScope(this.db, tenantId, async (client) => {
      await client.query(
        `UPDATE application_test_executions
         SET status = $3,
             reserved_ms = 0,
             executor_duration_ms = COALESCE(executor_duration_ms, $4),
             finished_at = COALESCE(finished_at, now())
         WHERE tenant_id = $1 AND execution_id = $2 AND status = 'running'`,
        [tenantId, executionId, status, Math.max(0, durationMs)]
      );
    });
  }

  async getRelease(
    tenantId: string,
    applicationId: string,
    releaseId: string
  ): Promise<ApplicationReleaseRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_releases
         WHERE tenant_id = $1 AND application_id = $2 AND release_id = $3`,
        [tenantId, applicationId, releaseId]
      );
      return res.rowCount ? mapRelease(res.rows[0]!, true) : null;
    });
  }

  async listTestCases(tenantId: string, applicationId: string): Promise<ApplicationTestCaseRecord[]> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT tc.*, f.inputs_json, f.erased_at
         FROM application_test_cases tc
         LEFT JOIN application_test_fixtures f
           ON f.tenant_id = tc.tenant_id AND f.application_id = tc.application_id AND f.fixture_id = tc.fixture_id
         WHERE tc.tenant_id = $1 AND tc.application_id = $2
         ORDER BY tc.created_at DESC`,
        [tenantId, applicationId]
      );
      return res.rows.map(mapTestCase);
    });
  }

  async createTestCase(
    tenantId: string,
    applicationId: string,
    input: {
      name: string;
      description?: string;
      referenceTime: Date;
      timezone?: string;
      fixtureInputs: ApplicationTestFixtureInput[];
      expectedColumns: ApplicationTestCaseRecord["expectedColumns"];
      expectedRows: Array<Record<string, unknown>>;
    },
    actorUserId: string,
    viewer?: DatasetViewer
  ): Promise<ApplicationTestCaseRecord> {
    const fixtureId = uuidv7();
    const testCaseId = uuidv7();
    return withTenantScope(this.db, tenantId, async (client) => {
      const appRes = await client.query<{ application_id: string }>(
        `SELECT application_id FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR SHARE`,
        [tenantId, applicationId]
      );
      if (appRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "application_not_found", "Application not found.");
      }
      await assertApplicationReleasesReadableInTx(client, tenantId, applicationId, viewer, {
        action: "test_case_create"
      });

      await client.query(
        `INSERT INTO application_test_fixtures (tenant_id, fixture_id, application_id, inputs_json, created_by_user_id)
         VALUES ($1, $2, $3, $4::jsonb, $5)`,
        [tenantId, fixtureId, applicationId, JSON.stringify(input.fixtureInputs), actorUserId]
      );

      const ins = await client.query<Record<string, unknown>>(
        `INSERT INTO application_test_cases (
           tenant_id, test_case_id, application_id, name, description, status,
           fixture_id, reference_time, timezone, expected_columns_json, expected_rows_json,
           created_by_user_id, reviewed_by_user_id, reviewed_at
         )
         VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $8, $9::jsonb, $10::jsonb, $11, $11, now())
         RETURNING *`,
        [
          tenantId,
          testCaseId,
          applicationId,
          input.name,
          input.description ?? "",
          fixtureId,
          input.referenceTime,
          input.timezone ?? "UTC",
          JSON.stringify(input.expectedColumns),
          JSON.stringify(input.expectedRows),
          actorUserId
        ]
      );

      await AuditEventStore.createInTransaction(client, {
        tenantId,
        sessionId: null,
        userId: actorUserId,
        type: "application.test_case_created",
        payload: { applicationId, testCaseId, fixtureId, name: input.name }
      });

      return mapTestCase({ ...ins.rows[0]!, inputs_json: input.fixtureInputs, erased_at: null });
    });
  }

  async convertErrorReportToTestCase(
    tenantId: string,
    applicationId: string,
    reportId: string,
    input: {
      name: string;
      description?: string;
      referenceTime: Date;
      timezone?: string;
      fixtureInputs: ApplicationTestFixtureInput[];
      expectedColumns: ApplicationTestCaseRecord["expectedColumns"];
      expectedRows: Array<Record<string, unknown>>;
    },
    actorUserId: string,
    viewer?: DatasetViewer
  ): Promise<ApplicationTestCaseRecord> {
    const fixtureId = uuidv7();
    const testCaseId = uuidv7();
    return withTenantScope(this.db, tenantId, async (client) => {
      const appRes = await client.query<{ application_id: string }>(
        `SELECT application_id FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR SHARE`,
        [tenantId, applicationId]
      );
      if (appRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "application_not_found", "Application not found.");
      }
      await assertApplicationReleasesReadableInTx(client, tenantId, applicationId, viewer, {
        action: "error_report_convert"
      });

      const repRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_error_reports
         WHERE tenant_id = $1 AND application_id = $2 AND report_id = $3
         FOR UPDATE`,
        [tenantId, applicationId, reportId]
      );
      if (repRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "error_report_not_found", "Error report not found.");
      }
      const rep = mapErrorReport(repRes.rows[0]!);
      if (rep.status === "resolved" || rep.status === "dismissed") {
        throw new ApplicationDomainError(
          409,
          "invalid_error_report_state",
          `Cannot convert an error report in state "${rep.status}".`
        );
      }

      const existingCaseRes = await client.query<{ test_case_id: string }>(
        `SELECT test_case_id
         FROM application_test_cases
         WHERE tenant_id = $1 AND application_id = $2 AND source_error_report_id = $3 AND status = 'active'
         LIMIT 1`,
        [tenantId, applicationId, reportId]
      );
      if (existingCaseRes.rowCount && existingCaseRes.rowCount > 0) {
        throw new ApplicationDomainError(
          409,
          "duplicate_test_case_for_report",
          "This error report already has an active regression test case."
        );
      }

      await client.query(
        `INSERT INTO application_test_fixtures (tenant_id, fixture_id, application_id, inputs_json, created_by_user_id)
         VALUES ($1, $2, $3, $4::jsonb, $5)`,
        [tenantId, fixtureId, applicationId, JSON.stringify(input.fixtureInputs), actorUserId]
      );

      const ins = await client.query<Record<string, unknown>>(
        `INSERT INTO application_test_cases (
           tenant_id, test_case_id, application_id, name, description, status,
           source_error_report_id, fixture_id, reference_time, timezone,
           expected_columns_json, expected_rows_json,
           created_by_user_id, reviewed_by_user_id, reviewed_at
         )
         VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $12, now())
         RETURNING *`,
        [
          tenantId,
          testCaseId,
          applicationId,
          input.name,
          input.description ?? "",
          reportId,
          fixtureId,
          input.referenceTime,
          input.timezone ?? "UTC",
          JSON.stringify(input.expectedColumns),
          JSON.stringify(input.expectedRows),
          actorUserId
        ]
      );

      await client.query(
        `UPDATE application_error_reports
         SET status = CASE WHEN status = 'open' THEN 'triaged' ELSE status END
         WHERE tenant_id = $1 AND application_id = $2 AND report_id = $3`,
        [tenantId, applicationId, reportId]
      );

      await ApplicationStore.recordRunEventInTx(client, {
        tenantId,
        runId: rep.runId,
        eventType: "test_case.created_from_error_report",
        attributes: { reportId, testCaseId }
      });

      await AuditEventStore.createInTransaction(client, {
        tenantId,
        sessionId: null,
        userId: actorUserId,
        type: "application.error_report_converted",
        payload: { applicationId, reportId, testCaseId, fixtureId }
      });

      return mapTestCase({ ...ins.rows[0]!, inputs_json: input.fixtureInputs, erased_at: null });
    });
  }

  async eraseTestFixture(
    tenantId: string,
    applicationId: string,
    testCaseId: string,
    actorUserId: string,
    viewer?: DatasetViewer
  ): Promise<ApplicationTestCaseRecord> {
    return withTenantScope(this.db, tenantId, async (client) => {
      await assertApplicationReleasesReadableInTx(client, tenantId, applicationId, viewer, {
        action: "test_fixture_erase"
      });
      const tcRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_test_cases
         WHERE tenant_id = $1 AND application_id = $2 AND test_case_id = $3
         FOR UPDATE`,
        [tenantId, applicationId, testCaseId]
      );
      if (tcRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "test_case_not_found", "Test case not found.");
      }
      const existingFixtureId = tcRes.rows[0]!.fixture_id ? String(tcRes.rows[0]!.fixture_id) : null;

      // Principle 12: erasing a fixture removes all fixture-derived payloads
      // (inputs, expected rows, actual rows, diff summaries, and error messages)
      // and marks the test case 'unavailable' without modifying any release.
      const upd = await client.query<Record<string, unknown>>(
        `UPDATE application_test_cases
         SET status = 'unavailable', fixture_id = NULL, expected_rows_json = '[]'::jsonb, updated_at = now()
         WHERE tenant_id = $1 AND application_id = $2 AND test_case_id = $3
         RETURNING *`,
        [tenantId, applicationId, testCaseId]
      );

      if (existingFixtureId) {
        await client.query(
          `UPDATE application_test_fixtures
           SET inputs_json = '[]'::jsonb, erased_at = now()
           WHERE tenant_id = $1 AND application_id = $2 AND fixture_id = $3`,
          [tenantId, applicationId, existingFixtureId]
        );
      }

      await client.query(
        `UPDATE application_test_results
         SET actual_rows_json = '[]'::jsonb,
             actual_row_count = 0,
             diff_summary = 'Fixture erased',
             error_message = NULL
         WHERE tenant_id = $1 AND application_id = $2 AND test_case_id = $3`,
        [tenantId, applicationId, testCaseId]
      );

      await AuditEventStore.createInTransaction(client, {
        tenantId,
        sessionId: null,
        userId: actorUserId,
        type: "application.test_fixture_erased",
        payload: { applicationId, testCaseId, fixtureId: existingFixtureId }
      });

      return mapTestCase({ ...upd.rows[0]!, inputs_json: [], erased_at: new Date().toISOString() });
    });
  }

  async recordTestResult(
    tenantId: string,
    input: {
      executionId: string;
      applicationId: string;
      releaseId: string;
      testCaseId: string;
      revisionHash: string;
      passed: boolean;
      actualRowCount: number;
      actualRows: Array<Record<string, unknown>>;
      diffSummary: string;
      durationMs: number;
      errorMessage?: string | null;
      actorUserId: string;
    }
  ): Promise<ApplicationTestResultRecord> {
    const resultId = uuidv7();
    return withTenantScope(this.db, tenantId, async (client) => {
      const appRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR SHARE`,
        [tenantId, input.applicationId]
      );
      if (appRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "application_not_found", "Application not found.");
      }
      const app = mapApplication(appRes.rows[0]!);
      if (app.status !== "active") {
        throw new ApplicationDomainError(
          409,
          "application_not_active",
          "Cannot record test result because application is suspended or archived."
        );
      }

      const relRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_releases WHERE tenant_id = $1 AND application_id = $2 AND release_id = $3 FOR SHARE`,
        [tenantId, input.applicationId, input.releaseId]
      );
      if (relRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "release_not_found", "Release not found.");
      }
      const rel = mapRelease(relRes.rows[0]!, true);
      if (
        (rel.status !== "draft" && rel.status !== "pending_approval" && rel.status !== "approved") ||
        rel.revisionHash !== input.revisionHash ||
        rel.mandateVersion !== app.mandateVersion
      ) {
        throw new ApplicationDomainError(
          409,
          "mandate_or_release_changed",
          "Cannot record test result because release state, digest, or mandate changed."
        );
      }

      const tcRes = await client.query<{ status: string; fixture_id: string | null }>(
        `SELECT status, fixture_id
         FROM application_test_cases
         WHERE tenant_id = $1 AND application_id = $2 AND test_case_id = $3
         FOR UPDATE`,
        [tenantId, input.applicationId, input.testCaseId]
      );
      if (tcRes.rowCount === 0 || tcRes.rows[0]!.status !== "active" || !tcRes.rows[0]!.fixture_id) {
        throw new ApplicationDomainError(
          409,
          "test_case_unavailable",
          "Cannot record result because the test case or its fixture was erased."
        );
      }

      const execRes = await client.query<{ status: string }>(
        `SELECT status FROM application_test_executions
         WHERE tenant_id = $1
           AND application_id = $2
           AND execution_id = $3
           AND release_id = $4
           AND test_case_id = $5
         FOR UPDATE`,
        [tenantId, input.applicationId, input.executionId, input.releaseId, input.testCaseId]
      );
      if (execRes.rowCount === 0 || execRes.rows[0]!.status !== "running") {
        throw new ApplicationDomainError(
          409,
          "mandate_revoked",
          "Test execution was cancelled or already settled before result persistence."
        );
      }
      await client.query(
        `UPDATE application_test_executions
         SET status = $6,
             reserved_ms = 0,
             executor_duration_ms = COALESCE(executor_duration_ms, LEAST(reserved_ms, $7)),
             finished_at = COALESCE(finished_at, now())
         WHERE tenant_id = $1
           AND application_id = $2
           AND execution_id = $3
           AND release_id = $4
           AND test_case_id = $5
           AND status = 'running'`,
        [
          tenantId,
          input.applicationId,
          input.executionId,
          input.releaseId,
          input.testCaseId,
          input.errorMessage ? "failed" : "completed",
          Math.max(0, input.durationMs)
        ]
      );

      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO application_test_results (
           tenant_id, result_id, application_id, release_id, test_case_id, revision_hash,
           passed, actual_row_count, actual_rows_json, diff_summary, duration_ms, error_message, executed_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, now())
         ON CONFLICT (tenant_id, release_id, test_case_id)
         DO UPDATE SET
           result_id = EXCLUDED.result_id,
           revision_hash = EXCLUDED.revision_hash,
           passed = EXCLUDED.passed,
           actual_row_count = EXCLUDED.actual_row_count,
           actual_rows_json = EXCLUDED.actual_rows_json,
           diff_summary = EXCLUDED.diff_summary,
           duration_ms = EXCLUDED.duration_ms,
           error_message = EXCLUDED.error_message,
           executed_at = now()
         RETURNING *`,
        [
          tenantId,
          resultId,
          input.applicationId,
          input.releaseId,
          input.testCaseId,
          input.revisionHash,
          input.passed,
          input.actualRowCount,
          JSON.stringify(input.actualRows),
          input.diffSummary,
          input.durationMs,
          input.errorMessage ?? null
        ]
      );

      await AuditEventStore.createInTransaction(client, {
        tenantId,
        sessionId: null,
        userId: input.actorUserId,
        type: "application.test_case_executed",
        payload: {
          applicationId: input.applicationId,
          releaseId: input.releaseId,
          testCaseId: input.testCaseId,
          passed: input.passed
        }
      });

      return mapTestResult(res.rows[0]!);
    });
  }
}
