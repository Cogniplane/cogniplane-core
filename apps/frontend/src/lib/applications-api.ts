"use client";

import {
  ApplicationDetailResponseSchema,
  ApplicationErrorReportSchema,
  ApplicationReleaseSchema,
  ApplicationRunEventSchema,
  ApplicationRunSchema,
  ApplicationSchema,
  DatasetSchema,
  DatasetSnapshotSchema,
  z,
  type ApplicationDetailResponse,
  type ApplicationErrorReportRecord,
  type ApplicationRecord,
  type ApplicationReleaseRecord,
  type ApplicationRunEventRecord,
  type ApplicationRunRecord,
  type DatasetRecord,
  type DatasetSnapshotRecord
} from "@cogniplane/shared-types";

import { requestJson } from "./api-client";

const ApplicationsListSchema = z.object({ applications: z.array(ApplicationSchema) });
const DatasetsListSchema = z.object({ datasets: z.array(DatasetSchema) });
const RunEventsListSchema = z.object({ events: z.array(ApplicationRunEventSchema) });

export async function listApplications(): Promise<ApplicationRecord[]> {
  const res = await requestJson("/applications", ApplicationsListSchema);
  return res.applications;
}

export async function listDatasets(): Promise<DatasetRecord[]> {
  const res = await requestJson("/datasets", DatasetsListSchema);
  return res.datasets;
}

export async function seedPilotApplication(): Promise<ApplicationDetailResponse> {
  return requestJson("/applications/pilot-seed", ApplicationDetailResponseSchema, {
    method: "POST",
    body: JSON.stringify({})
  });
}

export async function uploadDatasetCsvSnapshot(
  datasetId: string,
  csvText: string,
  sourceSnapshotAt?: string
): Promise<DatasetSnapshotRecord> {
  return requestJson(`/datasets/${encodeURIComponent(datasetId)}/snapshots/csv`, DatasetSnapshotSchema, {
    method: "POST",
    body: JSON.stringify({ csvText, ...(sourceSnapshotAt ? { sourceSnapshotAt } : {}) })
  });
}

export async function getApplicationDetail(applicationId: string): Promise<ApplicationDetailResponse> {
  return requestJson(`/applications/${encodeURIComponent(applicationId)}`, ApplicationDetailResponseSchema);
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

export async function triggerApplicationRun(applicationId: string): Promise<ApplicationRunRecord> {
  return requestJson(
    `/applications/${encodeURIComponent(applicationId)}/runs`,
    ApplicationRunSchema,
    { method: "POST", body: JSON.stringify({}) }
  );
}

export async function listApplicationRunEvents(
  applicationId: string,
  runId: string
): Promise<ApplicationRunEventRecord[]> {
  const res = await requestJson(
    `/applications/${encodeURIComponent(applicationId)}/runs/${encodeURIComponent(runId)}/events`,
    RunEventsListSchema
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
