"use client";

import {
  WithdrawalImpactSchema,
  type WithdrawalScope,
  type WithdrawPublication,
  GrantCandidatesSchema,
  PublicationReviewSchema,
  PublicationTasksSchema,
  ReportTasksSchema,
  type ReportLifecycleChange,
  type ClosePublicationAudience,
  type SubmitPublication,
  type DecidePublication,
  type MaintenanceChange,
  type DatasetGrantInput,
  ApplicationActionRecordSchema,
  ApplicationActionsResponseSchema,
  ApplicationDetailResponseSchema,
  ApplicationErrorReportSchema,
  ApplicationEventDetailSchema,
  ApplicationReleaseSchema,
  ApplicationRunEventSchema,
  ApplicationRunSchema,
  ApplicationSchema,
  ApplicationTestCaseSchema,
  ApplicationTriggerSchema,
  ApplicationTriggersResponseSchema,
  ApplicationTriggerWithSecretResponseSchema,
  AuthorApplicationFromSessionResponseSchema,
  DatasetAccessGrantSchema,
  DatasetDetailResponseSchema,
  DatasetSchema,
  DatasetSnapshotSchema,
  DatasetSyncResponseSchema,
  RunApplicationReleaseTestsResponseSchema,
  z,
  type ApplicationActionRecord,
  type ApplicationDetailResponse,
  type ApplicationErrorReportRecord,
  type ApplicationEventDetail,
  type ApplicationManifest,
  type ApplicationRecord,
  type ApplicationReleaseRecord,
  type ApplicationRunEventRecord,
  type ApplicationRunRecord,
  type ApplicationTestCaseRecord,
  type ApplicationTestFixtureInput,
  type ApplicationTestResultRecord,
  type ApplicationTriggerRecord,
  type ApplicationTriggersResponse,
  type ApplicationTriggerWithSecretResponse,
  type AuthorApplicationCreated,
  type AuthorApplicationFromSessionRequest,
  type AuthorApplicationPreview,
  type CreateApplicationTriggerRequest,
  type DatasetAccessGrantRecord,
  type DatasetColumn,
  type DatasetDetailResponse,
  type DatasetProxyMcpSourceConfig,
  type DatasetRecord,
  type DatasetSensitivity,
  type DatasetSnapshotRecord,
  type DatasetSourceKind,
  type DatasetSyncRunRecord
} from "@cogniplane/shared-types";

import { API_URL, requestEmpty, requestJson } from "./api-client";

const ApplicationsListSchema = z.object({ applications: z.array(ApplicationSchema) });
const DatasetsListSchema = z.object({ datasets: z.array(DatasetSchema) });
const RunEventsListSchema = z.object({ events: z.array(ApplicationRunEventSchema) });

export async function listApplications(signal?: AbortSignal): Promise<ApplicationRecord[]> {
  const res = await requestJson("/applications", ApplicationsListSchema, { signal, cache: "no-store" });
  return res.applications;
}

export async function listDatasets(signal?: AbortSignal): Promise<DatasetRecord[]> {
  const res = await requestJson("/datasets", DatasetsListSchema, { signal, cache: "no-store" });
  return res.datasets;
}

export async function getDatasetDetail(datasetId: string): Promise<DatasetDetailResponse> {
  return requestJson(`/datasets/${encodeURIComponent(datasetId)}`, DatasetDetailResponseSchema, { cache: "no-store" });
}

export async function createDataset(input: {
  name: string;
  description?: string;
  sourceKind?: DatasetSourceKind;
  sensitivity?: DatasetSensitivity;
  sourceConfig?: DatasetProxyMcpSourceConfig | null;
  syncEnabled?: boolean;
  maxFreshnessSeconds?: number | null;
}): Promise<DatasetRecord> {
  return requestJson("/datasets", DatasetSchema, {
    method: "POST",
    body: JSON.stringify(input)
  });
}

export async function syncProxyMcpDataset(
  datasetId: string
): Promise<{ syncRun: DatasetSyncRunRecord; snapshot: DatasetSnapshotRecord | null }> {
  return requestJson(`/datasets/${encodeURIComponent(datasetId)}/sync`, DatasetSyncResponseSchema, {
    method: "POST",
    body: JSON.stringify({})
  });
}

export async function setDatasetSyncEnabled(datasetId: string, syncEnabled: boolean): Promise<DatasetRecord> {
  return requestJson(`/datasets/${encodeURIComponent(datasetId)}/sync-schedule`, DatasetSchema, {
    method: "PUT",
    body: JSON.stringify({ syncEnabled })
  });
}

export async function upsertDatasetGrant(
  datasetId: string,
  input: DatasetGrantInput
): Promise<DatasetAccessGrantRecord> {
  return requestJson(`/datasets/${encodeURIComponent(datasetId)}/grants`, DatasetAccessGrantSchema, {
    method: "POST",
    body: JSON.stringify(input)
  });
}

export async function deleteDatasetGrant(datasetId: string, userId: string): Promise<{ deleted: boolean }> {
  return requestJson(
    `/datasets/${encodeURIComponent(datasetId)}/grants/${encodeURIComponent(userId)}`,
    z.object({ deleted: z.boolean() }),
    { method: "DELETE" }
  );
}

export async function grantCandidates(datasetId: string) {
  return (await requestJson(`/datasets/${encodeURIComponent(datasetId)}/grant-candidates`, GrantCandidatesSchema, { cache: "no-store" })).members;
}

export function createCsvApplication(input: { name: string; slug: string; builderDatasetId: string; scheduleCron: string | null }) {
  return requestJson("/applications", ApplicationSchema, { method: "POST", body: JSON.stringify(input) });
}

export function updateMaintenance(applicationId: string, change: MaintenanceChange) {
  return requestEmpty(`/applications/${encodeURIComponent(applicationId)}/maintenance`, {
    method: "POST", body: JSON.stringify(change)
  });
}

export function reportTasks(signal: AbortSignal) {
  return requestJson("/report-tasks", ReportTasksSchema, { signal, cache: "no-store" });
}

export function previewWithdrawal(datasetId:string, scope:WithdrawalScope, signal: AbortSignal) {
  return requestJson("/datasets/"+encodeURIComponent(datasetId)+"/withdrawals/preview", WithdrawalImpactSchema, {
    method:"POST",body:JSON.stringify(scope),cache:"no-store",signal
  });
}

export function withdrawResults(datasetId:string, change:WithdrawPublication) {
  return requestEmpty("/datasets/"+encodeURIComponent(datasetId)+"/withdrawals", {
    method:"POST",body:JSON.stringify(change)
  });
}

export function publicationTasks(signal: AbortSignal) {
  return requestJson("/publication-reviews", PublicationTasksSchema, { signal, cache: "no-store" });
}

function publicationPath(applicationId: string) {
  return `/applications/${encodeURIComponent(applicationId)}/publication`;
}

export function getPublication(applicationId: string, signal: AbortSignal) {
  return requestJson(publicationPath(applicationId), PublicationReviewSchema, { signal, cache: "no-store" });
}

export function submitPublication(applicationId: string, input: SubmitPublication) {
  return requestEmpty(publicationPath(applicationId), { method: "POST", body: JSON.stringify(input) });
}

export function changeReportLifecycle(applicationId: string, input: ReportLifecycleChange) {
  return requestEmpty(publicationPath(applicationId) + "/lifecycle", {method:"POST",body:JSON.stringify(input)});
}

export function closePublicationAudience(applicationId: string, input: ClosePublicationAudience) {
  return requestEmpty(publicationPath(applicationId) + "/close-audience", { method: "POST", body: JSON.stringify(input) });
}

export function decidePublication(applicationId: string, input: DecidePublication) {
  return requestEmpty(publicationPath(applicationId) + "/decisions", { method: "POST", body: JSON.stringify(input) });
}

export async function seedPilotApplication(): Promise<ApplicationDetailResponse> {
  return requestJson("/applications/pilot-seed", ApplicationDetailResponseSchema, {
    method: "POST",
    body: JSON.stringify({})
  });
}

export async function uploadDatasetCsvSnapshot(
  datasetId: string,
  csv: string | File,
  sourceSnapshotAt?: string
): Promise<DatasetSnapshotRecord> {
  const path = `/datasets/${encodeURIComponent(datasetId)}/snapshots/csv`;
  if (typeof csv === "string") {
    return requestJson(path, DatasetSnapshotSchema, {
      method: "POST", body: JSON.stringify({ csvText: csv, sourceSnapshotAt })
    });
  }
  const body = new FormData();
  if (sourceSnapshotAt) body.append("sourceSnapshotAt", sourceSnapshotAt);
  body.append("file", csv);
  return requestJson(path, DatasetSnapshotSchema, { method: "POST", body });
}

export async function getApplicationDetail(applicationId: string, signal?: AbortSignal): Promise<ApplicationDetailResponse> {
  return requestJson(`/applications/${encodeURIComponent(applicationId)}`, ApplicationDetailResponseSchema, { signal, cache: "no-store" });
}

export async function submitApplicationRelease(
  applicationId: string,
  releaseId: string
): Promise<ApplicationReleaseRecord> {
  return requestJson(
    `/applications/${encodeURIComponent(applicationId)}/releases/${encodeURIComponent(releaseId)}/submit`,
    ApplicationReleaseSchema,
    { method: "POST", body: JSON.stringify({}) }
  );
}

export async function approveApplicationRelease(
  applicationId: string,
  releaseId: string,
  note?: string,
  expectedRevisionHash?: string
): Promise<ApplicationReleaseRecord> {
  return requestJson(
    `/applications/${encodeURIComponent(applicationId)}/releases/${encodeURIComponent(releaseId)}/approve`,
    ApplicationReleaseSchema,
    {
      method: "POST",
      body: JSON.stringify({
        note: note ?? null,
        expectedRevisionHash: expectedRevisionHash ?? ""
      })
    }
  );
}

export async function rollbackApplicationRelease(
  applicationId: string,
  releaseId: string
): Promise<ApplicationReleaseRecord> {
  return requestJson(
    `/applications/${encodeURIComponent(applicationId)}/releases/${encodeURIComponent(releaseId)}/rollback`,
    ApplicationReleaseSchema,
    { method: "POST", body: JSON.stringify({}) }
  );
}

export async function revokeApplicationMandate(applicationId: string): Promise<ApplicationRecord> {
  return requestJson(
    `/applications/${encodeURIComponent(applicationId)}/revoke-mandate`,
    ApplicationSchema,
    { method: "POST", body: JSON.stringify({}) }
  );
}

export async function triggerApplicationRun(applicationId: string, retryRunId?: string, internalOnly?: true): Promise<ApplicationRunRecord> {
  return requestJson(
    `/applications/${encodeURIComponent(applicationId)}/runs`,
    ApplicationRunSchema,
    { method: "POST", body: JSON.stringify({ retryRunId, internalOnly }) }
  );
}

export async function listApplicationRunEvents(
  applicationId: string,
  runId: string,
  signal?: AbortSignal
): Promise<ApplicationRunEventRecord[]> {
  const res = await requestJson(
    `/applications/${encodeURIComponent(applicationId)}/runs/${encodeURIComponent(runId)}/events`,
    RunEventsListSchema, { signal, cache: "no-store" }
  );
  return res.events;
}

export async function reportApplicationError(
  applicationId: string,
  input: { runId: string; outputId?: string | null; summary: string; expectedBehavior?: string }
): Promise<ApplicationErrorReportRecord> {
  return requestJson(
    `/applications/${encodeURIComponent(applicationId)}/error-reports`,
    ApplicationErrorReportSchema,
    { method: "POST", body: JSON.stringify(input) }
  );
}

export async function authorApplicationFromSession(
  input: AuthorApplicationFromSessionRequest & { previewOnly: true }
): Promise<AuthorApplicationPreview>;
export async function authorApplicationFromSession(
  input: AuthorApplicationFromSessionRequest & { previewOnly?: false }
): Promise<AuthorApplicationCreated>;
export async function authorApplicationFromSession(
  input: AuthorApplicationFromSessionRequest
): Promise<AuthorApplicationPreview | AuthorApplicationCreated> {
  return requestJson("/applications/from-session", AuthorApplicationFromSessionResponseSchema, {
    method: "POST",
    body: JSON.stringify(input)
  });
}

export async function createApplicationTestCase(
  applicationId: string,
  input: {
    name: string;
    description?: string;
    referenceTime: string;
    timezone?: string;
    fixtureInputs: ApplicationTestFixtureInput[];
    expectedColumns: ApplicationManifest["outputColumns"];
    expectedRows: Array<Record<string, unknown>>;
  }
): Promise<ApplicationTestCaseRecord> {
  return requestJson(`/applications/${encodeURIComponent(applicationId)}/test-cases`, ApplicationTestCaseSchema, {
    method: "POST",
    body: JSON.stringify(input)
  });
}

export async function eraseApplicationTestFixture(
  applicationId: string,
  testCaseId: string
): Promise<ApplicationTestCaseRecord> {
  return requestJson(
    `/applications/${encodeURIComponent(applicationId)}/test-cases/${encodeURIComponent(testCaseId)}/erase-fixture`,
    ApplicationTestCaseSchema,
    { method: "POST", body: JSON.stringify({}) }
  );
}

export async function convertErrorReportToTestCase(
  applicationId: string,
  reportId: string,
  input: {
    name: string;
    description?: string;
    referenceTime: string;
    timezone?: string;
    fixtureInputs: ApplicationTestFixtureInput[];
    expectedColumns: Array<{ name: string; type: DatasetColumn["type"] }>;
    expectedRows: Array<Record<string, unknown>>;
  }
): Promise<ApplicationTestCaseRecord> {
  return requestJson(
    `/applications/${encodeURIComponent(applicationId)}/error-reports/${encodeURIComponent(reportId)}/convert-to-test-case`,
    ApplicationTestCaseSchema,
    { method: "POST", body: JSON.stringify(input) }
  );
}

export async function runApplicationReleaseTests(
  applicationId: string,
  releaseId: string
): Promise<{ releaseId: string; revisionHash: string; results: ApplicationTestResultRecord[] }> {
  return requestJson(
    `/applications/${encodeURIComponent(applicationId)}/releases/${encodeURIComponent(releaseId)}/run-tests`,
    RunApplicationReleaseTestsResponseSchema,
    { method: "POST", body: JSON.stringify({}) }
  );
}

export async function createApplicationReleaseDraft(
  applicationId: string,
  input: { sqlQuery: string; manifest: ApplicationManifest; metricDefinition?: string }
): Promise<ApplicationReleaseRecord> {
  return requestJson(`/applications/${encodeURIComponent(applicationId)}/releases`, ApplicationReleaseSchema, {
    method: "POST",
    body: JSON.stringify(input)
  });
}

export async function listApplicationActions(filter: {
  view: "pending" | "recent";
  applicationId?: string;
}): Promise<ApplicationActionRecord[]> {
  const query = new URLSearchParams({ view: filter.view, ...(filter.applicationId ? { applicationId: filter.applicationId } : {}) });
  return (await requestJson(`/application-actions?${query}`, ApplicationActionsResponseSchema)).actions;
}

export async function decideApplicationAction(
  actionId: string,
  input: { decision: "approve" | "reject"; note?: string | null }
): Promise<ApplicationActionRecord> {
  return requestJson(`/application-actions/${encodeURIComponent(actionId)}/decision`, ApplicationActionRecordSchema, {
    method: "POST",
    body: JSON.stringify(input)
  });
}

const triggersPath = (applicationId: string) => `/applications/${encodeURIComponent(applicationId)}/triggers`;

export async function listApplicationTriggers(applicationId: string): Promise<ApplicationTriggersResponse> {
  return requestJson(triggersPath(applicationId), ApplicationTriggersResponseSchema);
}

/** The answer holds the webhook secret. The backend never shows it again. */
export async function createApplicationTrigger(
  applicationId: string,
  input: CreateApplicationTriggerRequest
): Promise<ApplicationTriggerWithSecretResponse> {
  return requestJson(triggersPath(applicationId), ApplicationTriggerWithSecretResponseSchema, {
    method: "POST",
    body: JSON.stringify(input)
  });
}

export async function setApplicationTriggerEnabled(
  applicationId: string,
  triggerId: string,
  enabled: boolean
): Promise<ApplicationTriggerRecord> {
  return requestJson(`${triggersPath(applicationId)}/${encodeURIComponent(triggerId)}`, ApplicationTriggerSchema, {
    method: "PUT",
    body: JSON.stringify({ enabled })
  });
}

export async function rotateApplicationWebhookSecret(
  applicationId: string,
  triggerId: string,
  revokePrevious: boolean
): Promise<ApplicationTriggerWithSecretResponse> {
  return requestJson(
    `${triggersPath(applicationId)}/${encodeURIComponent(triggerId)}/rotate-secret`,
    ApplicationTriggerWithSecretResponseSchema,
    { method: "POST", body: JSON.stringify({ revokePrevious }) }
  );
}

export async function getApplicationTriggerEvent(applicationId: string, eventId: string): Promise<ApplicationEventDetail> {
  return requestJson(
    `/applications/${encodeURIComponent(applicationId)}/trigger-events/${encodeURIComponent(eventId)}`,
    ApplicationEventDetailSchema
  );
}

/** The address that a sender uses: the public address of the backend. */
export function webhookUrl(webhookPath: string): string {
  return new URL(webhookPath, API_URL).toString();
}
