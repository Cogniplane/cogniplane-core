import { z } from "zod";

import { IsoDateSchema } from "./_helpers.js";

export const APPLICATION_STATUSES = ["active", "suspended", "archived"] as const;
export const ApplicationStatusSchema = z.enum(APPLICATION_STATUSES);
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

export const APPLICATION_RELEASE_STATUSES = [
  "draft",
  "pending_approval",
  "approved",
  "rejected",
  "superseded",
  "revoked"
] as const;
export const ApplicationReleaseStatusSchema = z.enum(APPLICATION_RELEASE_STATUSES);
export type ApplicationReleaseStatus = (typeof APPLICATION_RELEASE_STATUSES)[number];

export const APPLICATION_TRIGGER_KINDS = [
  "manual",
  "schedule",
  "webhook",
  "data_event",
  "agent_call"
] as const;
export const ApplicationTriggerKindSchema = z.enum(APPLICATION_TRIGGER_KINDS);
export type ApplicationTriggerKind = (typeof APPLICATION_TRIGGER_KINDS)[number];

export const APPLICATION_RUN_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "refused",
  "cancelled"
] as const;
export const ApplicationRunStatusSchema = z.enum(APPLICATION_RUN_STATUSES);
export type ApplicationRunStatus = (typeof APPLICATION_RUN_STATUSES)[number];

export const APPLICATION_ATTEMPT_STATUSES = [
  "claimed",
  "running",
  "succeeded",
  "failed",
  "refused",
  "fenced",
  "cancelled",
  "expired"
] as const;
export const ApplicationAttemptStatusSchema = z.enum(APPLICATION_ATTEMPT_STATUSES);
export type ApplicationAttemptStatus = (typeof APPLICATION_ATTEMPT_STATUSES)[number];

export const APPLICATION_EXECUTOR_KINDS = ["e2b_duckdb"] as const;
export const ApplicationExecutorKindSchema = z.enum(APPLICATION_EXECUTOR_KINDS);
export type ApplicationExecutorKind = (typeof APPLICATION_EXECUTOR_KINDS)[number];

export const APPLICATION_PRINCIPAL_TYPES = ["member", "application"] as const;
export const ApplicationPrincipalTypeSchema = z.enum(APPLICATION_PRINCIPAL_TYPES);
export type ApplicationPrincipalType = (typeof APPLICATION_PRINCIPAL_TYPES)[number];

export const EXECUTION_CONTEXT_TYPES = ["session", "run"] as const;
export const ExecutionContextTypeSchema = z.enum(EXECUTION_CONTEXT_TYPES);
export type ExecutionContextType = (typeof EXECUTION_CONTEXT_TYPES)[number];

export const DatasetColumnSchema = z.object({
  name: z.string().min(1),
  type: z.enum(["text", "integer", "number", "boolean", "timestamp", "unknown"])
});
export type DatasetColumn = z.infer<typeof DatasetColumnSchema>;

export const DatasetSchema = z.object({
  datasetId: z.string(),
  tenantId: z.string(),
  name: z.string(),
  description: z.string(),
  sourceKind: z.enum(["csv_upload"]),
  maxFreshnessSeconds: z.number().int().positive().nullable(),
  createdByUserId: z.string().nullable(),
  createdAt: IsoDateSchema,
  updatedAt: IsoDateSchema,
  latestSnapshot: z
    .object({
      snapshotId: z.string(),
      version: z.number().int().min(1),
      sourceFormat: z.enum(["parquet", "csv"]),
      rowCount: z.number().int().min(0),
      fileSizeBytes: z.number().int().min(0),
      checksumSha256: z.string(),
      schema: z.array(DatasetColumnSchema),
      sourceSnapshotAt: IsoDateSchema,
      createdAt: IsoDateSchema
    })
    .nullable()
});
export type DatasetRecord = z.infer<typeof DatasetSchema>;

export const DatasetSnapshotSchema = z.object({
  snapshotId: z.string(),
  tenantId: z.string(),
  datasetId: z.string(),
  version: z.number().int().min(1),
  storageBackend: z.enum(["local", "bucket"]),
  storageKey: z.string(),
  sourceFormat: z.enum(["parquet", "csv"]),
  checksumSha256: z.string(),
  rowCount: z.number().int().min(0),
  fileSizeBytes: z.number().int().min(0),
  schema: z.array(DatasetColumnSchema),
  sourceSnapshotAt: IsoDateSchema,
  uploadedByUserId: z.string().nullable(),
  createdAt: IsoDateSchema
});
export type DatasetSnapshotRecord = z.infer<typeof DatasetSnapshotSchema>;

export const ApplicationManifestInputSchema = z.object({
  alias: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/),
  datasetId: z.string().min(1),
  requiredColumns: z.array(z.string().min(1)).min(1),
  requiredNonNullColumns: z.array(z.string().min(1)).optional(),
  columnTypes: z.record(z.string().min(1), DatasetColumnSchema.shape.type).optional(),
  maxAgeSeconds: z.number().int().positive().nullable().optional()
});
export type ApplicationManifestInput = z.infer<typeof ApplicationManifestInputSchema>;

export const ApplicationManifestOutputColumnSchema = z.object({
  name: z.string().min(1),
  type: z.enum(["text", "integer", "number", "boolean", "timestamp", "unknown"])
});

export const ApplicationManifestSchema = z.object({
  inputs: z.array(ApplicationManifestInputSchema).min(1),
  outputColumns: z.array(ApplicationManifestOutputColumnSchema).min(1),
  maxOutputRows: z.number().int().min(1).max(10_000).default(1000),
  declaredActions: z.array(z.string().min(1)).default([]),
  limits: z.object({
    timeoutMs: z.number().int().min(1000).max(300_000).default(60_000),
    memoryMb: z.number().int().min(64).max(4096).default(512),
    threads: z.number().int().min(1).max(8).default(2)
  }),
  executor: ApplicationExecutorKindSchema.default("e2b_duckdb")
});
export type ApplicationManifest = z.infer<typeof ApplicationManifestSchema>;

export const ApplicationSchema = z.object({
  applicationId: z.string(),
  tenantId: z.string(),
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  status: ApplicationStatusSchema,
  mandateVersion: z.number().int().min(1),
  activeReleaseId: z.string().nullable(),
  scheduleCron: z.string().nullable(),
  scheduleTimezone: z.string(),
  nextRunAt: IsoDateSchema.nullable(),
  maxExecutorMsPerDay: z.number().int().positive().nullable(),
  createdByUserId: z.string().nullable(),
  createdAt: IsoDateSchema,
  updatedAt: IsoDateSchema
});
export type ApplicationRecord = z.infer<typeof ApplicationSchema>;

export const ApplicationReleaseSchema = z.object({
  releaseId: z.string(),
  tenantId: z.string(),
  applicationId: z.string(),
  version: z.number().int().min(1),
  status: ApplicationReleaseStatusSchema,
  revisionHash: z.string(),
  mandateVersion: z.number().int().min(1),
  sqlQuery: z.string(),
  manifest: ApplicationManifestSchema,
  metricDefinition: z.string(),
  engineVersion: z.string(),
  templateVersion: z.string(),
  createdByUserId: z.string().nullable(),
  submittedByUserId: z.string().nullable(),
  submittedAt: IsoDateSchema.nullable(),
  approvedByUserId: z.string().nullable(),
  approvedByRole: z.string().nullable(),
  approvedAt: IsoDateSchema.nullable(),
  approvalNote: z.string().nullable(),
  createdAt: IsoDateSchema
});
export type ApplicationReleaseRecord = z.infer<typeof ApplicationReleaseSchema>;

export const PinnedInputSnapshotSchema = z.object({
  snapshotId: z.string(),
  datasetId: z.string(),
  version: z.number().int().min(1),
  checksumSha256: z.string(),
  sourceFormat: z.enum(["parquet", "csv"]),
  sourceSnapshotAt: IsoDateSchema,
  schema: z.array(DatasetColumnSchema)
});
export type PinnedInputSnapshot = z.infer<typeof PinnedInputSnapshotSchema>;

export const ApplicationRunSchema = z.object({
  runId: z.string(),
  tenantId: z.string(),
  applicationId: z.string(),
  releaseId: z.string(),
  mandateVersion: z.number().int().min(1),
  triggerKind: ApplicationTriggerKindSchema,
  humanPresence: z.boolean(),
  initiatedByUserId: z.string().nullable(),
  referenceTime: IsoDateSchema,
  timezone: z.string(),
  status: ApplicationRunStatusSchema,
  attemptCount: z.number().int().min(0).default(0),
  maxAttempts: z.number().int().min(1).default(3),
  currentAttemptId: z.string().nullable(),
  winningAttemptId: z.string().nullable(),
  sourceSnapshotAt: IsoDateSchema.nullable(),
  startedAt: IsoDateSchema.nullable(),
  finishedAt: IsoDateSchema.nullable(),
  publishedAt: IsoDateSchema.nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: IsoDateSchema
});
export type ApplicationRunRecord = z.infer<typeof ApplicationRunSchema>;

export const ApplicationRunAttemptSchema = z.object({
  attemptId: z.string(),
  tenantId: z.string(),
  runId: z.string(),
  attemptNumber: z.number().int().min(1),
  fencingToken: z.number().int().min(1),
  workerOwnerId: z.string(),
  leaseExpiresAt: IsoDateSchema,
  status: ApplicationAttemptStatusSchema,
  sandboxId: z.string().nullable(),
  executorStartMs: z.number().int().nullable(),
  executorDurationMs: z.number().int().nullable(),
  inputBytes: z.number().int().nullable(),
  outputBytes: z.number().int().nullable(),
  estimatedCostMicrousd: z.number().int().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  startedAt: IsoDateSchema,
  finishedAt: IsoDateSchema.nullable()
});
export type ApplicationRunAttemptRecord = z.infer<typeof ApplicationRunAttemptSchema>;

export const ApplicationOutputSchema = z.object({
  outputId: z.string(),
  tenantId: z.string(),
  applicationId: z.string(),
  releaseId: z.string(),
  runId: z.string(),
  attemptId: z.string(),
  isCurrent: z.boolean(),
  inputSnapshotIds: z.record(z.string(), z.string()),
  sourceSnapshotAt: IsoDateSchema,
  referenceTime: IsoDateSchema,
  executedAt: IsoDateSchema.nullable().optional(),
  rowCount: z.number().int().min(0),
  columns: z.array(ApplicationManifestOutputColumnSchema),
  previewRows: z.array(z.record(z.string(), z.unknown())),
  outputStorageKey: z.string().nullable(),
  outputChecksumSha256: z.string().nullable(),
  publishedAt: IsoDateSchema
});
export type ApplicationOutputRecord = z.infer<typeof ApplicationOutputSchema>;

export const ApplicationRunEventSchema = z.object({
  eventId: z.string(),
  tenantId: z.string(),
  runId: z.string(),
  attemptId: z.string().nullable(),
  traceId: z.string(),
  spanId: z.string(),
  parentSpanId: z.string().nullable(),
  eventType: z.string(),
  severity: z.enum(["debug", "info", "warn", "error"]),
  attributes: z.record(z.string(), z.unknown()),
  durationMs: z.number().int().nullable(),
  errorClass: z.string().nullable(),
  occurredAt: IsoDateSchema
});
export type ApplicationRunEventRecord = z.infer<typeof ApplicationRunEventSchema>;

export const ApplicationErrorReportSchema = z.object({
  reportId: z.string(),
  tenantId: z.string(),
  applicationId: z.string(),
  releaseId: z.string(),
  runId: z.string(),
  outputId: z.string().nullable(),
  reportedByUserId: z.string().nullable(),
  summary: z.string(),
  expectedBehavior: z.string(),
  status: z.enum(["open", "triaged", "resolved", "dismissed"]),
  createdAt: IsoDateSchema
});
export type ApplicationErrorReportRecord = z.infer<typeof ApplicationErrorReportSchema>;

const PG_INT4_MAX = 2_147_483_647;

export const CreateDatasetRequestSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).default(""),
  maxFreshnessSeconds: z.number().int().positive().max(31_536_000).nullable().optional()
});

export const CreateApplicationRequestSchema = z.object({
  slug: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).default(""),
  scheduleCron: z.string().trim().min(1).max(100).nullable().optional(),
  scheduleTimezone: z.string().trim().min(1).max(64).default("UTC"),
  maxExecutorMsPerDay: z.number().int().positive().max(PG_INT4_MAX).nullable().optional()
});

export const CreateApplicationReleaseRequestSchema = z.object({
  sqlQuery: z.string().trim().min(1).max(20_000),
  manifest: ApplicationManifestSchema,
  metricDefinition: z.string().trim().max(2000).default("")
});

export const ApproveApplicationReleaseRequestSchema = z.object({
  note: z.string().trim().max(500).nullable().optional(),
  expectedRevisionHash: z.string().regex(/^[0-9a-f]{64}$/)
});

export const TriggerApplicationRunRequestSchema = z.object({
  referenceTime: IsoDateSchema.optional(),
  timezone: z.string().trim().min(1).max(64).optional()
});

export const ReportApplicationErrorRequestSchema = z.object({
  runId: z.string().min(1),
  outputId: z.string().min(1).nullable().optional(),
  summary: z.string().trim().min(3).max(1000),
  expectedBehavior: z.string().trim().max(2000).default("")
});

export const ApplicationDetailResponseSchema = z.object({
  application: ApplicationSchema,
  activeRelease: ApplicationReleaseSchema.nullable(),
  releases: z.array(ApplicationReleaseSchema),
  currentOutput: ApplicationOutputSchema.nullable(),
  recentRuns: z.array(ApplicationRunSchema),
  errorReports: z.array(ApplicationErrorReportSchema)
});
export type ApplicationDetailResponse = z.infer<typeof ApplicationDetailResponseSchema>;
