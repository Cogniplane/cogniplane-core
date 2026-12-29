import { permits, type MaintenanceChange, type SubmitPublication, type DecidePublication } from "@cogniplane/shared-types";
import type {
  ReportLifecycleChange,
  ClosePublicationAudience,
  WithdrawalScope,
  WithdrawPublication,
  ApplicationDetailResponse,
  ApplicationErrorReportRecord,
  ApplicationManifest,
  ApplicationOutputRecord,
  ApplicationRecord,
  ApplicationReleaseRecord,
  ApplicationRunAttemptRecord,
  ApplicationRunEventRecord,
  ApplicationRunRecord,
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
import { currentRole, isManager, lockTenantMembership, lockTenantMembershipShared } from "../member-authority.js";
import { refreshProblems, reportTasks, runFailureAdvice } from "./report-continuity.js";
import { sharedReports, readerReport } from "./report-reader.js";
import { reportDeliveries, notWithdrawnSql, deliverResult, projectResult, readResults, withdrawalImpact, withdrawPublication } from "./publication-delivery.js";
import { deliveryContract, latestApprovalSql, closePublicationAudience, publicationReview, submitPublication, decidePublication, type ReviewActor, type DecisionProof } from "./publication-review.js";
import { changeReportLifecycle, lifecyclePreview } from "./report-lifecycle.js";
import { changeMaintenance } from "./maintenance.js";
import { applicationAccess, applicationProjection, checkBuilder, checkBuilderManifest, checkSource, liveActor, manager, requireDecision, scopedVisible } from "./work-access.js";
import { lockPolicyRulesShared } from "../policy/policy-rule-store.js";
import { cancelApplicationActionsInTx, stageRunActionInTx } from "./application-action-store.js";
import { type applicationCapacity, requireExecutor } from "./execution-capacity.js";
import { ApplicationDomainError, assertLiveManagerInTx, selfApprovalError } from "./application-errors.js";
import { discardPendingEventsInTx } from "./application-events.js";
import { checkRunKillSwitchInTx, lockTenantSettingsShared } from "./application-policy.js";
import {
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
import {
  getDailyUsedAndReservedMsInTx,
  internalCalculation,
  mapApplication,
  mapAttempt,
  mapErrorReport,
  mapOutput,
  mapRelease,
  mapRun,
  mapRunEvent,
  mapTestCase,
  mapTestResult,
  outputSql,
  validateScheduleInputs
} from "./application-store-mappers.js";
import { ApplicationTestStore } from "./application-test-store.js";
import { assertReadableDatasetsInTx, type DatasetViewer, readsAllDatasets } from "./dataset-store.js";

export { ApplicationDomainError, ApplicationTestStore, validateScheduleInputs };

export type OwnerNoticeBuilder = (
  change: DataSettingChange
) => ((client: PoolClient) => Promise<void>) | undefined;

export type ReleaseApprovalActor = {
  userId: string;
  role: string;
  securityVersion?: number;
  coolingOffMs: number;
  authorizeDatasets?: boolean;
  /** The step-up check of the only eligible manager. False when the proof is missing. */
  verifyStepUp: () => Promise<boolean>;
  ownerNotice?: OwnerNoticeBuilder;
};

// Called with the application locked. Old runtimes may have no workers
// left to claim their queue after a release switch.
async function retireQueuedRuns(client: PoolClient, tenantId: string, applicationId: string, activeReleaseId: string) {
  const obsolete = await client.query<{run_id: string}>(
    `UPDATE application_runs SET status='cancelled', finished_at=clock_timestamp(), error_code='mandate_or_release_changed',
       error_message='The active release changed.'
     WHERE tenant_id=$1 AND application_id=$2 AND release_id<>$3 AND status='queued' RETURNING run_id`,
    [tenantId,applicationId,activeReleaseId]
  );
  for (const row of obsolete.rows) await ApplicationStore.recordRunEventInTx(client, {
    tenantId, runId: row.run_id, eventType: "run.cancelled", severity: "warn", errorClass: "mandate_or_release_changed"
  });
}

async function resolveLatestPinnedInputsInTx(
  client: PoolClient,
  tenantId: string,
  inputs: ApplicationManifest["inputs"],
  maxSnapshotAt?: Date,
  reviewedSource = false
): Promise<Record<string, PinnedInputSnapshot> | null> {
  if (inputs.length === 0) return {};
  const datasetIds = [...new Set(inputs.map((dsSpec) => dsSpec.datasetId))];
  const snapRes = maxSnapshotAt
    ? await client.query<Record<string, unknown>>(
        `SELECT s.*, d.source_verified_at
         FROM unnest($2::text[]) AS ds(dataset_id)
         CROSS JOIN LATERAL (
           SELECT s.*
           FROM dataset_snapshots s
           WHERE s.tenant_id = $1 AND s.dataset_id = ds.dataset_id AND s.source_snapshot_at <= $3
             AND (NOT $4::boolean OR NOT EXISTS (SELECT FROM application_publication_withdrawals w
               WHERE w.tenant_id=s.tenant_id AND w.dataset_id=s.dataset_id AND w.through_version>=s.version))
           ORDER BY s.source_snapshot_at DESC, s.version DESC
           LIMIT 1
         ) s
         LEFT JOIN datasets d
           ON d.tenant_id = s.tenant_id AND d.dataset_id = s.dataset_id AND d.verified_snapshot_id = s.snapshot_id`,
        [tenantId, datasetIds, maxSnapshotAt, reviewedSource]
      )
    : await client.query<Record<string, unknown>>(
        `SELECT s.*, d.source_verified_at
         FROM unnest($2::text[]) AS ds(dataset_id)
         CROSS JOIN LATERAL (
           SELECT s.*
           FROM dataset_snapshots s
           WHERE s.tenant_id = $1 AND s.dataset_id = ds.dataset_id
           ORDER BY s.version DESC
           LIMIT 1
         ) s
         LEFT JOIN datasets d
           ON d.tenant_id = s.tenant_id AND d.dataset_id = s.dataset_id AND d.verified_snapshot_id = s.snapshot_id`,
        [tenantId, datasetIds]
      );
  const byDatasetId = new Map<string, Record<string, unknown>>(
    snapRes.rows.map((row) => [String(row.dataset_id), row])
  );
  const pinned: Record<string, PinnedInputSnapshot> = {};
  for (const dsSpec of inputs) {
    const row = byDatasetId.get(dsSpec.datasetId);
    if (!row) {
      return null;
    }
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

export type ApplicationStoreOptions = {
  coolingOffMs?: number;
  capacity?: Pick<ReturnType<typeof applicationCapacity>, "configured" | "available">;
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
  private readonly coolingOffMs: number;
  private readonly capacity: ApplicationStoreOptions["capacity"];
  private readonly mail: ApplicationMailQueue | null;
  private readonly tests: ApplicationTestStore;

  constructor(
    private readonly db: Pool,
    options: ApplicationStoreOptions = {}
  ) {
    this.engineVersion = options.engineVersion ?? APPLICATION_ENGINE_VERSION;
    this.templateVersion = options.templateVersion ?? APPLICATION_TEMPLATE_VERSION;
    this.localTemplateVersion = options.localTemplateVersion ?? resolveExecutorTemplateVersion("local-duckdb");
    this.storage = options.storage ?? null;
    this.coolingOffMs = options.coolingOffMs ?? 86_400_000;
    this.capacity = options.capacity;
    this.mail = options.mail ?? null;
    this.tests = new ApplicationTestStore(db);
  }

  assertExecutorConfigured(kind: ApplicationManifest["executor"]): void {
    if (this.capacity) requireExecutor(this.capacity.configured, kind);
  }

  supportsRelease(release: ApplicationReleaseRecord, available: readonly ApplicationManifest["executor"][]): boolean {
    const kind = release.manifest.executor ?? "e2b_duckdb";
    if (!available.includes(kind) || (this.capacity && !this.capacity.configured.includes(kind))) return false;
    const runtime = this.getRuntimeDescriptor(kind);
    return release.engineVersion === runtime.engineVersion && release.templateVersion === runtime.templateVersion;
  }

  getRuntimeDescriptor(executorKind?: ApplicationManifest["executor"]): {
    engineVersion: string;
    templateVersion: string;
  } {
    this.assertExecutorConfigured(executorKind ?? "e2b_duckdb");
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
       FROM accounts
       WHERE tenant_id = $1 AND user_id = $2
       FOR SHARE`,
      [tenantId, actor.userId]
    );
    const account = idRow.rows[0];
    if (account?.status !== "active") {
      throw new ApplicationDomainError(403, "forbidden", "Approver is not an active owner or admin of this organization.");
    }
    if (actor.securityVersion !== undefined && account.security_version !== actor.securityVersion) {
      throw new ApplicationDomainError(
        401,
        "session_changed",
        "Approver security credentials changed; sign in again before modifying releases."
      );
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

  async reportTasks(tenantId: string, viewer: DatasetViewer) {
    return withTenantScope(this.db, tenantId, (client) => reportTasks(client, tenantId, viewer, this.coolingOffMs));
  }

  async sharedReports(tenantId: string, viewer: DatasetViewer) {
    return withTenantScope(this.db, tenantId, (client) => sharedReports(client, tenantId, viewer, this.coolingOffMs));
  }

  async readerReport(tenantId: string, viewer: DatasetViewer, applicationId: string, publicationId?: string) {
    return withTenantScope(this.db, tenantId, (client) =>
      readerReport(client, tenantId, viewer, applicationId, publicationId, this.coolingOffMs)
    );
  }

  async readResults(tenantId: string, viewer: DatasetViewer, target: { publicationId: string } | { applicationId: string }) {
    return withTenantScope(this.db, tenantId, (client) => readResults(client, tenantId, viewer, target));
  }

  async withdrawalImpact(tenantId: string, viewer: DatasetViewer, datasetId: string, scope: WithdrawalScope) {
    return withTenantScope(this.db, tenantId, (client) => withdrawalImpact(client, tenantId, viewer, datasetId, scope, "preview"));
  }

  async withdrawPublication(tenantId: string, viewer: DatasetViewer, datasetId: string, input: WithdrawPublication) {
    return withTenantScope(this.db, tenantId, (client) => withdrawPublication(client, tenantId, viewer, datasetId, input));
  }

  async publicationTasks(tenantId: string, viewer: ReviewActor) {
    return withTenantScope(this.db, tenantId, async (client) => {
      const actor = await liveActor(client, tenantId, viewer.userId, viewer.securityVersion, true);
      const possible = await client.query<{ application_id: string }>(
        `SELECT a.application_id FROM applications a
         JOIN datasets ds ON ds.tenant_id=a.tenant_id AND ds.dataset_id=a.builder_dataset_id
         LEFT JOIN dataset_access_grants g ON g.tenant_id=a.tenant_id AND g.dataset_id=a.builder_dataset_id AND g.user_id=$2
         JOIN LATERAL (SELECT contract_id,release_id FROM application_publication_contracts c
           WHERE c.tenant_id=a.tenant_id AND c.application_id=a.application_id ORDER BY revision DESC LIMIT 1) c ON true
         WHERE a.tenant_id=$1 AND a.status='active' AND a.report_state<>'retired' AND (ds.sensitivity<>'restricted' OR g.user_id IS NOT NULL)
           AND ($3 OR (a.builder_user_id=$2 AND g.can_submit AND g.can_build)
             OR (c.release_id=a.active_release_id AND (g.can_review OR g.role='data_owner')
               AND NOT EXISTS (SELECT FROM application_publication_decisions d
                 WHERE d.tenant_id=a.tenant_id AND d.contract_id=c.contract_id AND
                   (d.kind<>'calculation' OR d.outcome='request_changes' OR d.actor_user_id=$2))))
         ORDER BY a.application_id`,
        [tenantId, actor.userId, manager(actor.role)]
      );
      const tasks = [];
      for (const { application_id } of possible.rows) {
        const { review } = await publicationReview(client, tenantId, application_id, viewer, "task");
        const rejected = review.status === "changes_requested";
        const resubmit = review.canSubmit && (review.status === "stale" || (rejected && (
          review.current?.submittedBy.userId === actor.userId || !review.approvedRevision || !review.previous ||
          !await deliveryContract(client, tenantId, application_id,
            review.previous.contractId, this.coolingOffMs, false)
        )));
        const kind = resubmit ? "resubmit" : review.canDecide;
        if (kind) tasks.push({ applicationId: application_id, name: review.name, kind });
      }
      return tasks;
    });
  }

  async getPublication(tenantId: string, applicationId: string, viewer: ReviewActor) {
    return withTenantScope(
      this.db,
      tenantId,
      async (client) => {
        const context = await publicationReview(client, tenantId, applicationId, viewer, "preview");
        const { review } = context;
        review.lifecycle = await lifecyclePreview(client, tenantId, context, viewer.coolingOffMs);
        if (review.approvedRevision) review.deliveries = await reportDeliveries(client, tenantId, applicationId);
        return review;
      }
    );
  }

  async changeReportLifecycle(tenantId: string, applicationId: string, viewer: ReviewActor, input: ReportLifecycleChange,
    notice?: (client: PoolClient) => Promise<void>) {
    return withTenantScope(this.db,tenantId,client => changeReportLifecycle(client,tenantId,applicationId,viewer,input,notice));
  }

  async closePublicationAudience(tenantId: string, applicationId: string, viewer: ReviewActor, input: ClosePublicationAudience) {
    return withTenantScope(this.db, tenantId, (client) =>
      closePublicationAudience(client, tenantId, applicationId, viewer, input)
    );
  }

  async submitPublication(tenantId: string, applicationId: string, viewer: ReviewActor, input: SubmitPublication) {
    const refusal = await withTenantScope(this.db, tenantId, (client) =>
      submitPublication(client, tenantId, applicationId, viewer, input)
    );
    if (refusal) throw refusal;
  }

  async decidePublication(
    tenantId: string,
    applicationId: string,
    viewer: ReviewActor,
    input: DecidePublication,
    proof: DecisionProof,
    notice?: (client: PoolClient) => Promise<void>
  ) {
    const refusal = await withTenantScope(this.db, tenantId, (client) =>
      decidePublication(client, tenantId, applicationId, viewer, input, proof, notice)
    );
    if (refusal) throw refusal;
  }

  async updateMaintenance(tenantId: string, applicationId: string, viewer: DatasetViewer, change: MaintenanceChange) {
    return withTenantScope(this.db, tenantId, (client) =>
      changeMaintenance(client, tenantId, applicationId, viewer, change)
    );
  }

  async listApplications(tenantId: string, viewer?: DatasetViewer): Promise<ApplicationRecord[]> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const res = await client.query(applicationProjection + " ORDER BY a.created_at DESC", [
        tenantId,
        viewer?.userId ?? null
      ]);
      return res.rows.flatMap((row) => {
        if (!viewer || scopedVisible(row, viewer)) return [mapApplication(row, viewer)];
        // Offers and management require only the identity and schedule.
        if (!manager(viewer.role) && (row.offered_to !== viewer.userId || row.valid_offer === false)) return [];
        const app = mapApplication(row, viewer);
        // Managers and offer recipients need the delivery setting to
        // describe the handover. Keep the underlying source private.
        app.description = "";
        app.builderDatasetId = null;
        app.activeReleaseId = null;
        return [app];
      });
    });
  }

  async getApplicationDetail(
    tenantId: string,
    applicationId: string,
    viewer?: DatasetViewer
  ): Promise<ApplicationDetailResponse | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const appRes = await client.query(applicationProjection + " AND a.application_id=$3", [
        tenantId,
        viewer?.userId ?? null,
        applicationId
      ]);
      const row = appRes.rows[0];
      if (!row || (viewer && !scopedVisible(row, viewer))) return null;
      const application = mapApplication(row, viewer);
      const canDraft = permits(application.access, "draft");

      const releasesRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_releases WHERE tenant_id = $1 AND application_id = $2 ORDER BY version DESC`,
        [tenantId, applicationId]
      );
      const outputRes = await client.query<Record<string, unknown>>(
        `${outputSql}
         WHERE o.tenant_id = $1 AND o.application_id = $2 AND o.is_current = true LIMIT 1`,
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
      const isManagerViewer = !viewer || viewer.role === "owner" || viewer.role === "admin";
      const testCasesRows = isManagerViewer
        ? (
            await client.query<Record<string, unknown>>(
              `SELECT tc.*, f.inputs_json, f.erased_at
               FROM application_test_cases tc
               LEFT JOIN application_test_fixtures f
                 ON f.tenant_id = tc.tenant_id AND f.application_id = tc.application_id AND f.fixture_id = tc.fixture_id
               WHERE tc.tenant_id = $1 AND tc.application_id = $2
               ORDER BY CASE WHEN tc.status = 'active' THEN 0 ELSE 1 END, tc.created_at DESC LIMIT 200`,
              [tenantId, applicationId]
            )
          ).rows
        : [];
      const testResultsRows = isManagerViewer
        ? (
            await client.query<Record<string, unknown>>(
              `SELECT * FROM application_test_results
               WHERE tenant_id = $1 AND application_id = $2
               ORDER BY executed_at DESC LIMIT 200`,
              [tenantId, applicationId]
            )
          ).rows
        : [];

      const currentOutput = outputRes.rowCount ? mapOutput(outputRes.rows[0]!) : null;
      const visibleReleaseRows = isManagerViewer
        ? releasesRes.rows
        : releasesRes.rows.filter((r) => {
            const relId = String(r.release_id);
            return (
              (canDraft && String(r.created_by_user_id) === viewer?.userId) ||
              relId === application.activeReleaseId ||
              (currentOutput ? relId === currentOutput.releaseId : false)
            );
          });
      // Only compute SQL AST analysis for releases whose SQL is visible to the caller.
      const mappedReleases = visibleReleaseRows.map((r) =>
        mapRelease(r, isManagerViewer || (canDraft && String(r.created_by_user_id) === viewer?.userId))
      );
      const activeReleaseRaw = application.activeReleaseId
        ? (mappedReleases.find((r) => r.releaseId === application.activeReleaseId) ?? null)
        : null;

      // Builders may inspect their own SQL. Approval notes stay private to managers.
      const sanitizeRelease = (rel: ApplicationReleaseRecord): ApplicationReleaseRecord =>
        isManagerViewer
          ? rel
          : canDraft && rel.createdByUserId === viewer?.userId
            ? { ...rel, approvalNote: null }
            : {
                ...rel,
                // The condition is SQL, and an action names people and holds their message.
                manifest: { ...rel.manifest, actions: undefined, eventCondition: undefined },
                sqlQuery: "",
                approvalNote: null,
                astAnalysis: undefined
              };
      const releases = isManagerViewer ? mappedReleases : mappedReleases.map(sanitizeRelease);
      const activeRelease = activeReleaseRaw ? sanitizeRelease(activeReleaseRaw) : null;

      // Atomically authorize every dataset referenced by visible releases & outputs in this same transaction (H3).
      if (viewer) {
        const visibleReleasesForAuth = isManagerViewer ? mappedReleases : releases;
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
          ...(application.builderDatasetId ? [application.builderDatasetId] : []),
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
      const recentRuns = [...runsRes.rows, ...extraReportRunsRows].map(r => mapRun(r, application.builderDatasetId)).map((r) =>
        isManagerViewer
          ? r
          : {
              ...r,
              errorMessage: r.errorCode ? runFailureAdvice(r.errorCode) : null
            }
      );
      const testCases = isManagerViewer
        ? testCasesRows.map(mapTestCase)
        : [];
      const testResults = isManagerViewer
        ? testResultsRows.map(mapTestResult)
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

      const refreshProblem = viewer && application.builderDatasetId && application.maintainerUserId === viewer.userId
        ? (await refreshProblems(client, tenantId, viewer, this.coolingOffMs, applicationId))[0]
        : undefined;
      // An author can share the exact reader URL without joining its audience.
      const currentPublicationId = currentOutput && (canDraft || application.maintainerUserId === viewer?.userId) && application.builderDatasetId
        ? (await client.query<{ publication_id: string }>(
            `SELECT p.publication_id FROM application_publications p
             WHERE p.tenant_id=$1 AND p.application_id=$2 AND p.output_id=$3 AND ${notWithdrawnSql}`,
            [tenantId, applicationId, currentOutput.outputId]
          )).rows[0]?.publication_id
        : undefined;

      return {
        application,
        activeRelease,
        releases,
        currentOutput,
        ...(refreshProblem ? { refreshProblem } : {}),
        ...(currentPublicationId ? { currentPublicationId } : {}),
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
      builderDatasetId?: string;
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
         schedule_cron, schedule_timezone, next_run_at, max_executor_ms_per_day, created_by_user_id, maintainer_user_id,
         builder_dataset_id, builder_user_id
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11, CASE WHEN $11::text IS NULL THEN NULL ELSE $10 END)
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
        actorUserId,
        input.builderDatasetId ?? null
      ]
    );
    await AuditEventStore.createInTransaction(client, {
      tenantId,
      sessionId: null,
      userId: actorUserId,
      type: "application.created",
      payload: { applicationId, slug: input.slug, name: input.name, builderDatasetId: input.builderDatasetId }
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
      await assertLiveManagerInTx(client, tenantId, { userId: actorUserId, securityVersion: viewer?.securityVersion });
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
      builderDatasetId?: string;
    },
    actorUserId: string,
    securityVersion?: number
  ): Promise<ApplicationRecord> {
    validateScheduleInputs(input.scheduleCron, input.scheduleTimezone ?? "UTC");
    return withTenantScope(this.db, tenantId, async (client) => {
      if (input.builderDatasetId) {
        const actor = await liveActor(client, tenantId, actorUserId, securityVersion);
        await checkSource(client, tenantId, input.builderDatasetId, actor, "create_application");
        if (!manager(actor.role) && input.maxExecutorMsPerDay != null) {
          throw new ApplicationDomainError(403, "forbidden", "Only managers can set an execution budget.");
        }
      } else {
        await assertLiveManagerInTx(client, tenantId, { userId: actorUserId, securityVersion });
      }
      return this.insertApplicationInTx(client, tenantId, input, actorUserId);
    });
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
      const actor = await liveActor(client, tenantId, actorUserId, viewer?.securityVersion);
      if (!manager(actor.role)) await checkBuilder(client, tenantId, applicationId, actor, "draft");
      const appRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE`,
        [tenantId, applicationId]
      );
      if (appRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "application_not_found", "Application not found.");
      }
      const app = mapApplication(appRes.rows[0]!);
      if (app.builderDatasetId) checkBuilderManifest(app.builderDatasetId, input.manifest);
      return this.insertDraftReleaseInTx(client, tenantId, app, input, actorUserId, viewer ? actor : undefined);
    });
  }

  async submitReleaseForApproval(
    tenantId: string,
    applicationId: string,
    releaseId: string,
    actorUserId: string,
    viewer?: DatasetViewer
  ): Promise<ApplicationReleaseRecord> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const actor = await liveActor(client, tenantId, actorUserId, viewer?.securityVersion);
      if (!manager(actor.role)) {
        await checkBuilder(client, tenantId, applicationId, actor, "submit");
        const draft = await client.query(
          "SELECT created_by_user_id FROM application_releases WHERE tenant_id=$1 AND application_id=$2 AND release_id=$3",
          [tenantId, applicationId, releaseId]
        );
        if (draft.rows[0]?.created_by_user_id !== actorUserId) {
          throw new ApplicationDomainError(403, "forbidden", "Builders can submit only their own drafts.");
        }
      }
      return this.submitReleaseInTx(client, tenantId, applicationId, releaseId, actorUserId, viewer ? actor : undefined);
    });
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
          actor,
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
         JOIN accounts li
           ON li.tenant_id = tm.tenant_id AND li.user_id = tm.user_id
         WHERE tm.tenant_id = $1
           AND tm.role IN ('owner', 'admin')
           AND li.status = 'active'`,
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
        // The only eligible manager approves with step-up.
        if (!(await actor.verifyStepUp())) {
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
         SET active_release_id = $3, next_run_at = CASE WHEN report_state='active' THEN COALESCE(next_run_at, $4) END, updated_at = now()
         WHERE tenant_id = $1 AND application_id = $2`,
        [tenantId, applicationId, releaseId, nextRunAt]
      );
      await cancelApplicationActionsInTx(client, tenantId, applicationId, "mandate_or_release_changed");

      if (app.activeReleaseId && app.activeReleaseId !== releaseId) await retireQueuedRuns(client, tenantId, applicationId, releaseId);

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
         JOIN accounts li ON li.tenant_id = tm.tenant_id AND li.user_id = tm.user_id
         WHERE tm.tenant_id = $1 AND tm.user_id = $2 AND tm.role IN ('owner', 'admin')
           AND li.status = 'active'`,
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
          actor,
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
        await retireQueuedRuns(client, tenantId, applicationId, targetReleaseId);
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
    actor: { userId: string; role: string; securityVersion?: number; suspend?: boolean; ownerNotice?: OwnerNoticeBuilder }
  ): Promise<{ application: ApplicationRecord; releasedSandboxes: string[] }> {
    if (actor.role !== "owner" && actor.role !== "admin") {
      throw new ApplicationDomainError(403, "forbidden", "Only organization owners or admins can revoke application mandates.");
    }
    return withTenantScope(this.db, tenantId, async (client) => {
      await assertLiveManagerInTx(client, tenantId, actor);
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
             finished_at = COALESCE(finished_at, clock_timestamp()),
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
             finished_at = COALESCE(a.finished_at, clock_timestamp()),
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
      retryRunId?: string;
      internalOnly?: boolean;
      referenceTime?: Date;
      timezone?: string;
      viewer?: DatasetViewer;
    }
  ): Promise<ApplicationRunRecord> {
    // Do not wait on Redis with tenant locks or a DB connection held.
    const workers = await this.capacity?.available();
    return withTenantScope(this.db, tenantId, (client) =>
      this.enqueueRunInTx(client, tenantId, applicationId, { ...input, workers })
    );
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
      retryRunId?: string;
      internalOnly?: boolean;
      referenceTime?: Date;
      timezone?: string;
      viewer?: DatasetViewer;
      workers?: ApplicationManifest["executor"][];
      triggerEventId?: string;
    }
  ): Promise<ApplicationRunRecord> {
    const runId = uuidv7();
    if (input.referenceTime && input.referenceTime.getTime() > Date.now() + 60_000) {
      throw new ApplicationDomainError(400, "invalid_reference_time", "Run reference time cannot be in the future.");
    }
    if (input.timezone) {
      validateScheduleInputs(null, input.timezone);
    }

    // Archive locks dataset grants before applications. Serialize manual runs
    // with it before taking either lock. Events already hold the application.
    let initiator: DatasetViewer | undefined;
    if (input.triggerKind === "manual") {
      await lockTenantMembership(client, tenantId);
      const userId = input.initiatedByUserId;
      if (!userId || (input.viewer && input.viewer.userId !== userId)) {
        throw new ApplicationDomainError(403, "forbidden", "A manual run requires the member who requested it.");
      }
      const role = await currentRole(client, tenantId, { userId, securityVersion: input.viewer?.securityVersion });
      const overridesSchedule = input.referenceTime !== undefined || input.timezone !== undefined;
      if (!role || (overridesSchedule && !isManager(role))) {
        throw new ApplicationDomainError(
          403,
          "forbidden",
          "Your account cannot start this run. Sign in again if your account changed."
        );
      }
      initiator = { userId, role };
    }

    const appRes = await client.query<Record<string, unknown>>(
      `SELECT * FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE`,
      [tenantId, applicationId]
    );
    if (appRes.rowCount === 0) {
      throw new ApplicationDomainError(404, "application_not_found", "Application not found.");
    }
    // A slow API clock must not date a new run before the last resume.
    // Explicit historical runs keep the reference time the manager selected.
    const resumedAt = appRes.rows[0]!.report_resumed_at as Date | null;
    const referenceTime = input.referenceTime ?? new Date(Math.max(Date.now(), resumedAt?.getTime() ?? 0));
    if (initiator) requireDecision(applicationAccess(appRes.rows[0]!, initiator), "run");
    if (input.internalOnly && !appRes.rows[0]!.builder_dataset_id)
      throw new ApplicationDomainError(400, "invalid_validation_run", "Internal validation requires a CSV report.");
    // Preserve the user's validation intent even if a concurrent resume wins the lock.
    const held = input.internalOnly || appRes.rows[0]!.report_state === "paused" || appRes.rows[0]!.report_state === "retired";
    if (held && input.triggerKind !== "manual")
      throw new ApplicationDomainError(409, "report_paused", "Automatic report delivery stopped.");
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
    if (input.viewer || (initiator && !manager(initiator.role))) {
      await assertReadableDatasetsInTx(
        client,
        tenantId,
        rel.manifest.inputs.map((i) => i.datasetId),
        input.viewer ?? initiator,
        { action: "run_enqueue", applicationId, releaseId: rel.releaseId }
      );
    }
    if (rel.status !== "approved" || rel.mandateVersion !== app.mandateVersion) {
      throw new ApplicationDomainError(
        409,
        "release_not_valid",
        "Active release is no longer valid for the current mandate."
      );
    }

    const kind = rel.manifest.executor ?? "e2b_duckdb";
    this.assertExecutorConfigured(kind);
    if (this.capacity && !this.supportsRelease(rel, this.capacity.configured)) {
      throw new ApplicationDomainError(503, "executor_not_configured", "The runtime pinned to this release is unavailable.");
    }
    if (input.workers && !input.workers.includes(kind)) {
      throw new ApplicationDomainError(
        503,
        "application_worker_unavailable",
        "No worker is available for this release. Try again later."
      );
    }

    const activeQueueRes = await client.query<{ active_count: string }>(
      `SELECT COUNT(*)::text AS active_count
       FROM application_runs
       WHERE tenant_id = $1 AND application_id = $2 AND status IN ('queued', 'running')
         AND release_id=$3 AND mandate_version=$4`,
      [tenantId, applicationId, rel.releaseId, app.mandateVersion]
    );
    if (Number(activeQueueRes.rows[0]?.active_count ?? 0) >= 20) {
      throw new ApplicationDomainError(429, "application_run_queue_full", "Too many queued or running executions for this application.");
    }

    if (input.retryRunId) {
      // A retry is a new manual execution. Never replay old pins or let a
      // stale page queue a duplicate after a handover or recovery.
      const problem = initiator && (await refreshProblems(client, tenantId, initiator, this.coolingOffMs, applicationId))[0];
      if (problem?.runId !== input.retryRunId || problem.retrying || held || input.referenceTime || input.timezone) {
        throw new ApplicationDomainError(409, "refresh_changed", "Refresh the page and check the latest run.");
      }
      const contract = (await client.query(latestApprovalSql("$2"), [tenantId, applicationId])).rows[0];
      if (!contract || !(await deliveryContract(client, tenantId, applicationId, contract.contract_id, this.coolingOffMs))) {
        throw new ApplicationDomainError(409, "review_required", "The publication needs a new review before retrying.");
      }
    }
    const prePinned = await resolveLatestPinnedInputsInTx(client, tenantId, rel.manifest.inputs, referenceTime, Boolean(app.builderDatasetId));
    const ins = await client.query<Record<string, unknown>>(
      `INSERT INTO application_runs (
         tenant_id, run_id, application_id, release_id, mandate_version,
         trigger_kind, human_presence, initiated_by_user_id, reference_time, timezone,
         pinned_inputs_json, trigger_event_id, publication_contract_id, refresh_retry, report_held, publication_blocked, status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, CASE WHEN $10=$13 THEN (${latestApprovalSql()}) END, $14, $15, $15, 'queued')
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
        input.triggerEventId ?? null, app.scheduleTimezone, Boolean(input.retryRunId), held
      ]
    );
    const queued = mapRun(ins.rows[0]!, app.builderDatasetId);
    await ApplicationStore.recordRunEventInTx(client, {
      tenantId,
      runId,
      eventType: "run.queued",
      attributes: {
        applicationId,
        releaseId: rel.releaseId,
        mandateVersion: app.mandateVersion,
        triggerKind: input.triggerKind,
        ...(queued.internalOnly && { internalOnly: true }),
        ...(input.triggerEventId ? { triggerEventId: input.triggerEventId } : {}),
        ...(input.retryRunId ? { retryRunId: input.retryRunId } : {}),
        referenceTime: referenceTime.toISOString(),
        snapshotsPinned: Boolean(prePinned)
      }
    });
    await AuditEventStore.createInTransaction(client, {
      tenantId,
      sessionId: null,
      userId: input.initiatedByUserId,
      type: "application.run_queued",
      payload: { applicationId, runId, releaseId: rel.releaseId, triggerKind: input.triggerKind, ...(queued.internalOnly && { internalOnly: true }) }
    });
    return queued;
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
           AND report_state='active'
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

      if (this.capacity && !this.supportsRelease(rel, this.capacity.configured)) return null;

      const slotAt = new Date(app.nextRunAt);
      const referenceAt = new Date(Math.max(Date.now(), slotAt.getTime()));
      const nextAt = computeNextCronRunAt(app.scheduleCron, app.scheduleTimezone, referenceAt);

      await client.query(
        `UPDATE applications SET next_run_at = $3, updated_at = now()
         WHERE tenant_id = $1 AND application_id = $2`,
        [tenantId, applicationId, nextAt]
      );

      const runId = uuidv7();
      const prePinned = await resolveLatestPinnedInputsInTx(client, tenantId, rel.manifest.inputs, referenceAt, Boolean(app.builderDatasetId));
      const ins = await client.query<Record<string, unknown>>(
        `INSERT INTO application_runs (
           tenant_id, run_id, application_id, release_id, mandate_version,
           trigger_kind, human_presence, initiated_by_user_id, reference_time, timezone,
           schedule_slot_at, pinned_inputs_json, publication_contract_id, status
         )
         VALUES ($1, $2, $3, $4, $5, 'schedule', false, NULL, $6, $7, $8, $9::jsonb, (${latestApprovalSql()}), 'queued')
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

      const queued = mapRun(ins.rows[0]!, app.builderDatasetId);
      await ApplicationStore.recordRunEventInTx(client, {
        tenantId,
        runId,
        eventType: "run.queued",
        attributes: {
          applicationId,
          releaseId: rel.releaseId,
          mandateVersion: app.mandateVersion,
          triggerKind: "schedule",
          ...(queued.internalOnly && { internalOnly: true }),
          scheduleSlotAt: slotAt.toISOString(),
          referenceTime: referenceAt.toISOString()
        }
      });
      await AuditEventStore.createInTransaction(client, {
        tenantId,
        sessionId: null,
        userId: null,
        type: "application.run_queued",
        payload: { applicationId, runId, releaseId: rel.releaseId, triggerKind: "schedule", ...(queued.internalOnly && { internalOnly: true }) }
      });
      return queued;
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
      await lockTenantMembership(client, tenantId);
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

      // A changed approval can only downgrade this run to internal use.
      // Preserve the original audience for status reads. The block survives
      // retries, even if the original contract becomes valid again.
      const contractId = rawRun.publication_blocked ? null : rawRun.publication_contract_id as string | null;
      if (contractId && !(await deliveryContract(client, tenantId, run.applicationId, contractId, this.coolingOffMs))) {
        await client.query(
          `UPDATE application_runs SET publication_blocked = true WHERE tenant_id = $1 AND run_id = $2`,
          [tenantId, runId]
        );
        rawRun.publication_blocked = true;
      }

      // Reserve worst-case executor timeout against unified daily budget atomically (H9, H2).
      const reserveMs = release.manifest.limits.timeoutMs;
      if (application.maxExecutorMsPerDay != null) {
        const usedAndReservedMs = await this.getDailyUsedAndReservedMsInTx(client, tenantId, application.applicationId);
        if (usedAndReservedMs + reserveMs > application.maxExecutorMsPerDay) {
          await client.query(
            `UPDATE application_runs
             SET status = 'refused', finished_at = clock_timestamp(), error_code = 'daily_budget_exceeded',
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
            attributes: {
              usedAndReservedMs,
              requestedReserveMs: reserveMs,
              limitMs: application.maxExecutorMsPerDay,
              ...(internalCalculation(rawRun, application.builderDatasetId) && { internalOnly: true })
            }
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

      const claimed = mapRun(updatedRunRes.rows[0]!, application.builderDatasetId);
      await ApplicationStore.recordRunEventInTx(client, {
        tenantId,
        runId,
        attemptId,
        eventType: "attempt.claimed",
        attributes: { attemptNumber, fencingToken, workerOwnerId, ...(claimed.internalOnly && { internalOnly: true }) }
      });

      const pinnedInputs =
        rawRun.pinned_inputs_json && typeof rawRun.pinned_inputs_json === "object"
          ? (rawRun.pinned_inputs_json as Record<string, PinnedInputSnapshot>)
          : null;

      return {
        run: claimed,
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

  // The caller holds the application and run locks and has fenced the attempt.
  // A failed sandbox start leaves the retry budget intact. Attempt numbers and
  // fencing tokens still increase because they come from the attempt ledger.
  private async retryInterruptedRun(
    client: PoolClient, run: ApplicationRunRecord, held: boolean, reason: "lease_expired" | "startup_failed"
  ) {
    const { tenantId, runId } = run;
    const startupFailed = reason === "startup_failed";
    const current = await client.query(
      `SELECT active_release_id FROM applications WHERE tenant_id=$1 AND application_id=$2`,
      [tenantId, run.applicationId]
    );
    const retired = current.rows[0]?.active_release_id !== run.releaseId;
    const stopped = held && run.triggerKind !== "manual";
    const canRetry = !retired && !stopped && (startupFailed || run.attemptCount < run.maxAttempts);
    if (retired) {
      await client.query(
        `UPDATE application_runs SET status='cancelled', current_attempt_id=NULL, finished_at=clock_timestamp(),
          error_code='mandate_or_release_changed' WHERE tenant_id=$1 AND run_id=$2`, [tenantId, runId]);
    } else if (stopped) {
      await client.query(
        `UPDATE application_runs SET status='cancelled', current_attempt_id=NULL, finished_at=clock_timestamp(),
           error_code='report_paused', error_message='Automatic report delivery stopped.'
         WHERE tenant_id=$1 AND run_id=$2`,
        [tenantId, runId]
      );
    } else if (canRetry) {
      await client.query(
        `UPDATE application_runs
         SET status = 'queued', current_attempt_id = NULL, attempt_count = attempt_count - $3
         WHERE tenant_id = $1 AND run_id = $2`,
        [tenantId, runId, startupFailed ? 1 : 0]
      );
    } else {
      await client.query(
        `UPDATE application_runs
         SET status = 'failed', current_attempt_id = NULL, finished_at = clock_timestamp(),
             error_code = 'attempt_lease_expired', error_message = 'Application execution timed out after maximum retry attempts.'
         WHERE tenant_id = $1 AND run_id = $2`,
        [tenantId, runId]
      );
    }
    return canRetry;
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
             finished_at = COALESCE(finished_at, clock_timestamp()),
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

      const canRetry = await this.retryInterruptedRun(client, run, Boolean(rawRun.report_held), "lease_expired");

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
      // Membership and source changes precede policy and application locks.
      // Shared locks let concurrent publications proceed while still blocking
      // concurrent membership, tenant-setting, or policy-rule mutations.
      await lockTenantMembershipShared(client, input.tenantId);
      await lockTenantSettingsShared(client, input.tenantId);
      await lockPolicyRulesShared(client, input.tenantId);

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
      const run = mapRun(runRes.rows[0]!, app.builderDatasetId);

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

      const mandateChanged = app.status !== "active" || app.mandateVersion !== run.mandateVersion ||
        app.activeReleaseId !== run.releaseId || release.status !== "approved" || release.mandateVersion !== run.mandateVersion;
      // Preserve the cancellation reason without changing a settled run on replay.
      if (mandateChanged && run.status === "cancelled") {
        return { published: false, output: null, reason: "mandate_or_release_changed" };
      }
      if (attempt.runId !== run.runId || attempt.fencingToken !== input.fencingToken) {
        return { published: false, output: null, reason: "fenced_by_newer_attempt" };
      }
      const fenceAttempt = async (reason: "attempt_lease_expired" | "fenced_by_newer_attempt") => {
        await client.query(
          `UPDATE application_run_attempts SET status = 'fenced', finished_at = clock_timestamp(), error_code = $8, ${settleMetricsSql}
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
        return { published: false as const, output: null, reason };
      };
      if (run.status !== "running" || run.currentAttemptId !== input.attemptId || attempt.status !== "running" || !attRow.lease_valid)
        return fenceAttempt(!attRow.lease_valid ? "attempt_lease_expired" : "fenced_by_newer_attempt");

      if (mandateChanged) {
        await client.query(
          `UPDATE application_run_attempts SET status = 'fenced', finished_at = clock_timestamp(), error_code = 'mandate_or_release_changed', ${settleMetricsSql}
           WHERE tenant_id = $1 AND attempt_id = $2`,
          [input.tenantId, input.attemptId, ...settleMetricsParams]
        );
        await client.query(
          `UPDATE application_runs SET status = 'cancelled', finished_at = COALESCE(finished_at, clock_timestamp()),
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
          `UPDATE application_run_attempts SET status = 'refused', finished_at = clock_timestamp(), error_code = 'runtime_version_mismatch', ${settleMetricsSql}
           WHERE tenant_id = $1 AND attempt_id = $2`,
          [input.tenantId, input.attemptId, ...settleMetricsParams]
        );
        await client.query(
          `UPDATE application_runs SET status = 'refused', finished_at = clock_timestamp(), error_code = 'runtime_version_mismatch', error_message = 'Execution runtime does not match approved release.'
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
          `UPDATE application_run_attempts SET status = 'refused', finished_at = clock_timestamp(), error_code = 'policy_kill_switch', ${settleMetricsSql}
           WHERE tenant_id = $1 AND attempt_id = $2`,
          [input.tenantId, input.attemptId, ...settleMetricsParams]
        );
        await client.query(
          `UPDATE application_runs SET status = 'refused', finished_at = clock_timestamp(), error_code = 'policy_kill_switch', error_message = 'Blocked by Policy Center kill-switch rule.'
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

      const rawRun = runRes.rows[0]!;
      // A held manual run checks the pinned approval, but can never publish.
      const validateOnly = rawRun.report_held === true && run.triggerKind === "manual";
      const contractId = rawRun.publication_blocked && !validateOnly ? null : rawRun.publication_contract_id as string | null;
      const contract = contractId
        ? await deliveryContract(client, input.tenantId, run.applicationId, contractId, this.coolingOffMs)
        : null;
      // A changed approval, release or timezone leaves only the calculation
      // to check. Keep that distinction visible on the saved internal output.
      const checkApproval = validateOnly
        ? contract?.candidate.releaseId === run.releaseId && contract.candidate.timezone === run.timezone
        : Boolean(contractId);
      let projection: Awaited<ReturnType<typeof projectResult>> | undefined;
      // Validate output schema and caps strictly against the approved manifest (C1).
      try {
        validateExecutionOutputAgainstManifest(input.columns, input.previewRows, release.manifest);
        if (checkApproval) {
          const result = await projectResult(client, run, release, contract,
            rawRun.pinned_inputs_json as Record<string, PinnedInputSnapshot> | null, input);
          if (!rawRun.publication_blocked && !rawRun.report_held) projection = result;
        }
      } catch (err) {
        if (!(err instanceof ApplicationOutputContractError)) throw err;
        const message = err.message;
        const code = checkApproval && !contract ? "publication_review_required" : "output_contract_mismatch";
        const failed = await client.query(
          `UPDATE application_run_attempts SET status = 'failed', finished_at = clock_timestamp(), error_code = $9, error_message = $8, ${settleMetricsSql}
           WHERE tenant_id = $1 AND attempt_id = $2 AND lease_expires_at > clock_timestamp()`,
          [input.tenantId, input.attemptId, ...settleMetricsParams, message, code]
        );
        if (!failed.rowCount) return fenceAttempt("attempt_lease_expired");
        await client.query(
          `UPDATE application_runs SET status = 'failed', finished_at = clock_timestamp(), error_code = $4, error_message = $3
           WHERE tenant_id = $1 AND run_id = $2`,
          [input.tenantId, input.runId, message, code]
        );
        await ApplicationStore.recordRunEventInTx(client, {
          tenantId: input.tenantId,
          runId: input.runId,
          attemptId: input.attemptId,
          eventType: "run.failed",
          severity: "error",
          errorClass: code
        });
        return { published: false, output: null, reason: code };
      }

      // Ensure an older or backdated run never replaces a newer enterprise report output (Principle 5, H12).
      // A held validation can stay current for the maintainer without
      // superseding delivery. Still fence against newer non-held work,
      // even if a later validation replaced its current-output marker.
      const nonHeldReport = Boolean(app.builderDatasetId && !rawRun.report_held);
      const newerPublished = await client.query<{ report_held: boolean }>(
        `SELECT r.report_held
         FROM application_run_outputs o
         JOIN application_runs r ON r.tenant_id = o.tenant_id AND r.run_id = o.run_id
         WHERE o.tenant_id = $1
           AND o.application_id = $2
           AND (o.is_current OR ($6 AND NOT r.report_held))
           AND (r.created_at > $3 OR (r.created_at = $3 AND r.run_id > $4) OR o.reference_time > $5)
         ORDER BY r.report_held LIMIT 1`,
        [input.tenantId, run.applicationId, run.createdAt, run.runId, run.referenceTime, nonHeldReport]
      );
      const keepValidation = Boolean(nonHeldReport && newerPublished.rows[0]?.report_held);
      if (newerPublished.rowCount && !keepValidation) {
        await client.query(
          `UPDATE application_run_attempts SET status = 'fenced', finished_at = clock_timestamp(), error_code = 'superseded_by_newer_run', ${settleMetricsSql}
           WHERE tenant_id = $1 AND attempt_id = $2`,
          [input.tenantId, input.attemptId, ...settleMetricsParams]
        );
        await client.query(
          `UPDATE application_runs SET status = 'cancelled', finished_at = clock_timestamp(), error_code = 'superseded_by_newer_run' WHERE tenant_id = $1 AND run_id = $2`,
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

      const settled = await client.query(
        `UPDATE application_run_attempts
         SET status = 'succeeded',
             reserved_ms = 0,
             executor_start_ms = $3,
             executor_duration_ms = $4,
             input_bytes = $5,
             output_bytes = $6,
             estimated_cost_microusd = $7,
             finished_at = clock_timestamp()
         WHERE tenant_id = $1 AND attempt_id = $2 AND lease_expires_at > clock_timestamp()`,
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

      if (!settled.rowCount) return fenceAttempt("attempt_lease_expired");

      if (!keepValidation) await client.query(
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
         VALUES ($1, $2, $3, $4, $5, $6, $16, $7::jsonb, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14, $15)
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
          input.outputChecksumSha256 ?? null,
          !keepValidation
        ]
      );

      const output = mapOutput({
        ...outRes.rows[0]!,
        report_held: rawRun.report_held,
        publication_blocked: rawRun.publication_blocked,
        publication_contract_id: rawRun.publication_contract_id,
        builder_dataset_id: app.builderDatasetId,
        approval_checked: validateOnly ? checkApproval : undefined
      });
      if (projection) await deliverResult(client, output, projection);

      // The report is current from here. Only the external action can wait.
      const runStatus = await stageRunActionInTx(client, {
        internalOnly: output.internalOnly,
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
             finished_at = CASE WHEN $5 = 'succeeded' THEN clock_timestamp() END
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
          ...(output.internalOnly && { internalOnly: true }),
          ...(validateOnly && { approvalChecked: checkApproval }),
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
          ...(output.internalOnly && { internalOnly: true }),
          applicationId: run.applicationId,
          releaseId: run.releaseId,
          runId: input.runId,
          outputId,
          rowCount: input.totalRowCount
        }
      });

      return { published: true, output };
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
         SET status = 'succeeded', reserved_ms = 0, finished_at = clock_timestamp(),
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
         SET status = 'cancelled', finished_at = clock_timestamp(), winning_attempt_id = $3, error_code = 'event_condition_not_met',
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

      const startupFailed = input.errorCode === "executor_unavailable";
      if (startupFailed && (run.status !== "running" || run.currentAttemptId !== input.attemptId)) return;
      const attStatus = input.status === "refused" ? "refused" : "failed";
      const attUpd = await client.query(
        `UPDATE application_run_attempts
         SET status = $5,
             reserved_ms = 0,
             finished_at = clock_timestamp(),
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
          startupFailed ? 0 : input.executorDurationMs ?? null,
          input.fencingToken
        ]
      );
      if (attUpd.rowCount === 0) return;

      if (startupFailed) {
        const requeued = await this.retryInterruptedRun(client, run, Boolean(rawRun.report_held), "startup_failed");
        await ApplicationStore.recordRunEventInTx(client, {
          tenantId: input.tenantId, runId: input.runId, attemptId: input.attemptId,
          eventType: "attempt.executor_unavailable", severity: "warn", errorClass: input.errorCode,
          attributes: { requeued }
        });
        return;
      }

      await client.query(
        `UPDATE application_runs
         SET status = $3, finished_at = clock_timestamp(), error_code = $4, error_message = $5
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
        `SELECT r.*, a.builder_dataset_id FROM application_runs r JOIN applications a USING (tenant_id, application_id)
         WHERE r.tenant_id = $1 AND r.application_id = $2 AND r.run_id = $3`,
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
        `${outputSql} WHERE o.tenant_id = $1 AND o.application_id = $2 AND o.run_id = $3`,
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
      if (viewer) {
        const actor = await liveActor(client, tenantId, actorUserId, viewer.securityVersion);
        const lookup = await client.query(applicationProjection + " AND a.application_id=$3", [
          tenantId,
          actorUserId,
          applicationId
        ]);
        if (!lookup.rows[0] || !scopedVisible(lookup.rows[0], actor))
          throw new ApplicationDomainError(404, "application_not_found", "Application not found.");
      }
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
    return getDailyUsedAndReservedMsInTx(client, tenantId, applicationId);
  }

  reserveTestCaseExecution(
    tenantId: string,
    input: Parameters<ApplicationTestStore["reserveTestCaseExecution"]>[1]
  ): ReturnType<ApplicationTestStore["reserveTestCaseExecution"]> {
    return this.tests.reserveTestCaseExecution(tenantId, input);
  }

  attachTestSandbox(tenantId: string, executionId: string, sandboxId: string): Promise<void> {
    return this.tests.attachTestSandbox(tenantId, executionId, sandboxId);
  }

  completeTestExecution(
    tenantId: string,
    executionId: string,
    status: "completed" | "failed",
    durationMs: number
  ): Promise<void> {
    return this.tests.completeTestExecution(tenantId, executionId, status, durationMs);
  }

  getRelease(
    tenantId: string,
    applicationId: string,
    releaseId: string
  ): Promise<ApplicationReleaseRecord | null> {
    return this.tests.getRelease(tenantId, applicationId, releaseId);
  }

  listTestCases(tenantId: string, applicationId: string): Promise<ApplicationTestCaseRecord[]> {
    return this.tests.listTestCases(tenantId, applicationId);
  }

  createTestCase(
    tenantId: string,
    applicationId: string,
    input: Parameters<ApplicationTestStore["createTestCase"]>[2],
    actorUserId: string,
    viewer?: DatasetViewer
  ): Promise<ApplicationTestCaseRecord> {
    return this.tests.createTestCase(tenantId, applicationId, input, actorUserId, viewer);
  }

  convertErrorReportToTestCase(
    tenantId: string,
    applicationId: string,
    reportId: string,
    input: Parameters<ApplicationTestStore["convertErrorReportToTestCase"]>[3],
    actorUserId: string,
    viewer?: DatasetViewer
  ): Promise<ApplicationTestCaseRecord> {
    return this.tests.convertErrorReportToTestCase(tenantId, applicationId, reportId, input, actorUserId, viewer);
  }

  eraseTestFixture(
    tenantId: string,
    applicationId: string,
    testCaseId: string,
    actorUserId: string,
    viewer?: DatasetViewer
  ): Promise<ApplicationTestCaseRecord> {
    return this.tests.eraseTestFixture(tenantId, applicationId, testCaseId, actorUserId, viewer);
  }

  recordTestResult(
    tenantId: string,
    input: Parameters<ApplicationTestStore["recordTestResult"]>[1]
  ): Promise<ApplicationTestResultRecord> {
    return this.tests.recordTestResult(tenantId, input);
  }
}
