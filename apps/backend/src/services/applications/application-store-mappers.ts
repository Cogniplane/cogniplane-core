import type {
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
  ApplicationTriggerKind
} from "@cogniplane/shared-types";
import type { PoolClient } from "pg";

import { computeNextCronRunAt } from "../../lib/cron.js";
import { isoTimestamp } from "../../lib/db-mappers.js";
import { redactSecrets } from "../../lib/redact-secrets.js";
import { ApplicationDomainError } from "./application-errors.js";
import { analyzeApplicationSqlAst } from "./application-sql.js";
import type { DatasetViewer } from "./dataset-store.js";
import { applicationAccess, manager } from "./work-access.js";

export function mapApplication(row: Record<string, unknown>, viewer?: DatasetViewer): ApplicationRecord {
  return {
    access: viewer ? applicationAccess(row, viewer) : undefined,
    builderDatasetId: row.builder_dataset_id ? String(row.builder_dataset_id) : null,
    maintainerUserId: row.maintainer_user_id ? String(row.maintainer_user_id) : null,
    maintainerName: row.maintainer_name ? String(row.maintainer_name) : null,
    responsibilityVersion: Number(row.responsibility_version ?? 1),
    offeredTo: viewer && row.offered_to && (manager(viewer.role) || (row.valid_offer && row.offered_to === viewer.userId))
      ? String(row.offered_to) : null,
    ...(viewer && manager(viewer.role) && Boolean(row.offered_to) && row.valid_offer === false && { offerBlocked: true as const }),
    applicationId: String(row.application_id),
    tenantId: String(row.tenant_id),
    slug: String(row.slug),
    name: String(row.name),
    description: String(row.description ?? ""),
    status: String(row.status) as ApplicationRecord["status"],
    mandateVersion: Number(row.mandate_version),
    activeReleaseId: row.active_release_id ? String(row.active_release_id) : null,
    ...(row.report_state === "paused" || row.report_state === "retired" ? { reportState: row.report_state } : {}),
    scheduleCron: row.schedule_cron ? String(row.schedule_cron) : null,
    scheduleTimezone: String(row.schedule_timezone ?? "UTC"),
    nextRunAt: row.next_run_at ? isoTimestamp(row.next_run_at) : null,
    maxExecutorMsPerDay: row.max_executor_ms_per_day === null ? null : Number(row.max_executor_ms_per_day),
    createdByUserId: row.created_by_user_id ? String(row.created_by_user_id) : null,
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at)
  };
}

export function safeAnalyzeSqlAst(sqlQuery: string, manifest: ApplicationManifest): ApplicationSqlAstAnalysis | undefined {
  if (!sqlQuery) return undefined;
  try {
    return analyzeApplicationSqlAst(sqlQuery, manifest);
  } catch {
    return undefined;
  }
}

export function mapRelease(row: Record<string, unknown>, includeAst = false): ApplicationReleaseRecord {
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

export function mapTestCase(row: Record<string, unknown>): ApplicationTestCaseRecord {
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

export function mapTestResult(row: Record<string, unknown>): ApplicationTestResultRecord {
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

// CSV reports need a bound approval to reach readers. A claim-time
// block keeps that binding for retry status but prevents delivery.
export function internalCalculation(row: Record<string, unknown>, builderDatasetId: unknown = row.builder_dataset_id) {
  return row.report_held === true || row.publication_blocked === true ||
    (Boolean(builderDatasetId) && !row.publication_contract_id);
}

export function mapRun(row: Record<string, unknown>, builderDatasetId?: string | null): ApplicationRunRecord {
  return {
    runId: String(row.run_id),
    tenantId: String(row.tenant_id),
    applicationId: String(row.application_id),
    releaseId: String(row.release_id),
    mandateVersion: Number(row.mandate_version),
    ...(internalCalculation(row, builderDatasetId) && { internalOnly: true as const }),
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

export function mapAttempt(row: Record<string, unknown>): ApplicationRunAttemptRecord {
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

export const outputSql = `SELECT o.*, r.report_held, r.publication_blocked, r.publication_contract_id, a.builder_dataset_id,
   (SELECT (e.attributes_json->>'approvalChecked')::boolean FROM application_run_events e
    WHERE e.tenant_id=o.tenant_id AND e.run_id=o.run_id AND e.event_type='run.published' LIMIT 1) AS approval_checked
  FROM application_run_outputs o JOIN application_runs r USING (tenant_id, application_id, run_id)
  JOIN applications a USING (tenant_id, application_id)`;

export function mapOutput(row: Record<string, unknown>): ApplicationOutputRecord {
  return {
    ...(internalCalculation(row) && {
      internalOnly: true as const,
      ...(typeof row.approval_checked === "boolean" && { approvalChecked: row.approval_checked })
    }),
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

export function mapRunEvent(row: Record<string, unknown>): ApplicationRunEventRecord {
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

export function mapErrorReport(row: Record<string, unknown>): ApplicationErrorReportRecord {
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

export async function getDailyUsedAndReservedMsInTx(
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
