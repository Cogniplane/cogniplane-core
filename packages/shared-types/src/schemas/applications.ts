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

/** `awaiting_approval`: the report is published, and its external action waits for a person. */
export const APPLICATION_RUN_STATUSES = [
  "queued",
  "running",
  "awaiting_approval",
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

export const APPLICATION_EXECUTOR_KINDS = ["e2b_duckdb", "local_duckdb"] as const;
export const ApplicationExecutorKindSchema = z.enum(APPLICATION_EXECUTOR_KINDS);
export type ApplicationExecutorKind = (typeof APPLICATION_EXECUTOR_KINDS)[number];

export const DATASET_SOURCE_KINDS = ["csv_upload", "proxy_mcp"] as const;
export const DatasetSourceKindSchema = z.enum(DATASET_SOURCE_KINDS);
export type DatasetSourceKind = (typeof DATASET_SOURCE_KINDS)[number];

export const DATASET_SENSITIVITIES = ["standard", "restricted"] as const;
export const DatasetSensitivitySchema = z.enum(DATASET_SENSITIVITIES);
export type DatasetSensitivity = (typeof DATASET_SENSITIVITIES)[number];

export const DATASET_QUALITY_TIERS = ["unclassified", "bronze", "silver", "gold"] as const;
export const DatasetQualityTierSchema = z.enum(DATASET_QUALITY_TIERS);
export type DatasetQualityTier = (typeof DATASET_QUALITY_TIERS)[number];

export const DATASET_SYNC_STATUSES = ["idle", "running", "succeeded", "failed", "revoked"] as const;
export const DatasetSyncStatusSchema = z.enum(DATASET_SYNC_STATUSES);
export type DatasetSyncStatus = (typeof DATASET_SYNC_STATUSES)[number];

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

export const DatasetProxyMcpSourceConfigSchema = z
  .object({
    serverId: z.string().trim().min(1),
    toolName: z.string().trim().min(1).max(160),
    cursorParam: z.string().trim().min(1).max(64).default("cursor"),
    limitParam: z.string().trim().min(1).max(64).default("limit"),
    pageSize: z.number().int().min(1).max(1000).default(200),
    idColumn: z.string().trim().min(1).max(120),
    deletedColumn: z.string().trim().min(1).max(120).nullable().optional(),
    staticArguments: z.record(z.string(), z.unknown()).default({}),
    syncIntervalSeconds: z.number().int().min(60).max(86_400).default(300)
  })
  .superRefine((value, ctx) => {
    if (value.cursorParam === value.limitParam) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["limitParam"],
        message: "cursorParam and limitParam must differ."
      });
    }
    if (value.deletedColumn && value.deletedColumn === value.idColumn) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["deletedColumn"],
        message: "deletedColumn must differ from idColumn."
      });
    }
  });
export type DatasetProxyMcpSourceConfig = z.infer<typeof DatasetProxyMcpSourceConfigSchema>;

export const WorkResourceSchema = z.object({
  tenantId: z.string().min(1),
  kind: z.enum(["dataset", "application", "project", "file", "artifact", "conversation", "job", "skill", "connection"]),
  projectId: z.string().optional(),
  id: z.string().min(1)
});
export const WorkActionSchema = z.enum(["manage_grants", "upload_csv", "create_application", "open", "draft", "submit", "run", "offer", "accept", "edit", "share", "manage"]);
export const WorkAccessSchema = z.object({
  resource: WorkResourceSchema,
  decisions: z.array(z.object({
    action: WorkActionSchema,
    via: z.enum(["manager", "data_owner", "grant", "builder", "maintainer", "offer", "membership", "preset", "personal", "project", "organization", "team", "owner", "temporary"])
  }))
});
export type WorkAccess = z.infer<typeof WorkAccessSchema>;
export type WorkAction = z.infer<typeof WorkActionSchema>;

export function permits(access: WorkAccess | undefined, action: WorkAction): boolean {
  return access?.decisions.some(d => d.action === action) ?? false;
}

export const MaintenanceChangeSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("offer"), userId: z.string().min(1), version: z.number().int().positive() }).strict(),
  z.object({ action: z.literal("cancel"), version: z.number().int().positive() }).strict(),
  z.object({ action: z.literal("accept"), version: z.number().int().positive() }).strict()
]);
export type MaintenanceChange = z.infer<typeof MaintenanceChangeSchema>;
export const GrantCandidatesSchema = z.object({
  members: z.array(z.object({ userId: z.string(), name: z.string() }))
});

export const ReportStateSchema = z.enum(["active","paused","retired"]);
export const DatasetSchema = z.object({
  governedReports: z.array(z.object({
    applicationId:z.string(),title:z.string(),revision:z.number().int().positive(),
    state:ReportStateSchema, applicationStatus:ApplicationStatusSchema, audience:z.enum(["fixed","open","closed"]), replaced:z.boolean(),
    lastDeliveredAt:z.iso.datetime().nullable(), sourceWithdrawn:z.boolean()
  })).optional(),
  continuingReports: z.array(z.object({ applicationId: z.string(), title: z.string(), closed: z.boolean() })).optional(),
  access: WorkAccessSchema.optional(),
  datasetId: z.string(),
  tenantId: z.string(),
  name: z.string(),
  description: z.string(),
  sourceKind: DatasetSourceKindSchema,
  sensitivity: DatasetSensitivitySchema.optional(),
  sourceConfig: DatasetProxyMcpSourceConfigSchema.nullable().optional(),
  syncEnabled: z.boolean().optional(),
  syncIntervalSeconds: z.number().int().positive().nullable().optional(),
  nextSyncAt: IsoDateSchema.nullable().optional(),
  lastCursor: z.string().nullable().optional(),
  lastSyncedAt: IsoDateSchema.nullable().optional(),
  lastSyncStatus: DatasetSyncStatusSchema.optional(),
  lastSyncError: z.string().nullable().optional(),
  syncConsecutiveFailures: z.number().int().min(0).optional(),
  /** The snapshot that a later sync found unchanged, and the source time of that check. */
  verifiedSnapshotId: z.string().nullable().optional(),
  sourceVerifiedAt: IsoDateSchema.nullable().optional(),
  maxFreshnessSeconds: z.number().int().positive().nullable(),
  createdByUserId: z.string().nullable(),
  createdAt: IsoDateSchema,
  updatedAt: IsoDateSchema,
  latestSnapshot: z
    .object({
      snapshotId: z.string(),
      version: z.number().int().min(1),
      sourceFormat: z.enum(["parquet", "csv"]),
      qualityTier: DatasetQualityTierSchema.optional(),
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
  qualityTier: DatasetQualityTierSchema.optional(),
  syncRunId: z.string().nullable().optional(),
  checksumSha256: z.string(),
  rowCount: z.number().int().min(0),
  fileSizeBytes: z.number().int().min(0),
  schema: z.array(DatasetColumnSchema),
  sourceSnapshotAt: IsoDateSchema,
  uploadedByUserId: z.string().nullable(),
  createdAt: IsoDateSchema,
  /** When retention deleted the stored file. The record stays. */
  storageReleasedAt: IsoDateSchema.nullable().optional()
});
export type DatasetSnapshotRecord = z.infer<typeof DatasetSnapshotSchema>;

const csvPermissions = {
  allowPresets: z.boolean().optional(),
  canReview: z.boolean().optional(),
  canUpload: z.boolean().optional(),
  canBuild: z.boolean().optional(),
  canSubmit: z.boolean().optional()
};

export const DatasetAccessGrantSchema = z.object({
  ...csvPermissions,
  tenantId: z.string(),
  datasetId: z.string(),
  userId: z.string(),
  role: z.enum(["data_owner", "reader"]),
  grantedByUserId: z.string().nullable(),
  createdAt: IsoDateSchema,
  updatedAt: IsoDateSchema
});
export type DatasetAccessGrantRecord = z.infer<typeof DatasetAccessGrantSchema>;

export const DatasetSyncRunSchema = z.object({
  syncRunId: z.string(),
  tenantId: z.string(),
  datasetId: z.string(),
  sourceKind: z.literal("proxy_mcp"),
  status: z.enum(["running", "succeeded", "failed", "revoked"]),
  fencingToken: z.number().int().min(1).optional(),
  leaseExpiresAt: IsoDateSchema.nullable().optional(),
  cursorBefore: z.string().nullable(),
  cursorAfter: z.string().nullable(),
  rowsUpserted: z.number().int().min(0),
  rowsDeleted: z.number().int().min(0),
  snapshotId: z.string().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  startedAt: IsoDateSchema,
  finishedAt: IsoDateSchema.nullable()
});
export type DatasetSyncRunRecord = z.infer<typeof DatasetSyncRunSchema>;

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

/** The boolean column that an event condition must return. */
export const APPLICATION_EVENT_CONDITION_COLUMN = "should_run";

/**
 * A query over the release inputs. A run that a data event started continues
 * only when the query returns one row whose `should_run` is TRUE.
 */
export const ApplicationEventConditionSchema = z
  .object({ sqlQuery: z.string().trim().min(1).max(20_000) })
  .strict();

export const APPLICATION_ACTION_KINDS = ["email"] as const;
export const ApplicationActionKindSchema = z.enum(APPLICATION_ACTION_KINDS);
export type ApplicationActionKind = (typeof APPLICATION_ACTION_KINDS)[number];

/**
 * One external action of a release. The email holds the text below, the row
 * count and the report time. It never holds report rows.
 */
export const ApplicationEmailActionSchema = z
  .object({
    key: z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/),
    kind: z.literal("email"),
    /** Members of the organization. */
    recipientUserIds: z
      .array(z.string().min(1).max(200))
      .min(1)
      .max(20)
      .refine((ids) => new Set(ids).size === ids.length, "Recipients must be unique."),
    subject: z.string().trim().min(1).max(150).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u, "Subject must be one line."),
    message: z.string().trim().max(2000).default(""),
    onlyWhenRows: z.boolean().default(true),
    requiresApproval: z.boolean().default(true),
    approvalTtlMinutes: z.number().int().min(5).max(10_080).default(1_440)
  })
  .strict();
export type ApplicationEmailAction = z.infer<typeof ApplicationEmailActionSchema>;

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
  executor: ApplicationExecutorKindSchema.default("e2b_duckdb"),
  // Optional with no default: a manifest without them keeps its revision hash.
  eventCondition: ApplicationEventConditionSchema.optional(),
  actions: z.array(ApplicationEmailActionSchema).max(1).optional()
});
export type ApplicationManifest = z.infer<typeof ApplicationManifestSchema>;

export const ApplicationSchema = z.object({
  access: WorkAccessSchema.optional(),
  builderDatasetId: z.string().nullable().optional(),
  maintainerUserId: z.string().nullable().optional(),
  maintainerName: z.string().nullable().optional(),
  responsibilityVersion: z.number().int().positive().optional(),
  offeredTo: z.string().nullable().optional(),
  offerBlocked: z.literal(true).optional(),
  applicationId: z.string(),
  tenantId: z.string(),
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  status: ApplicationStatusSchema,
  mandateVersion: z.number().int().min(1),
  activeReleaseId: z.string().nullable(),
  reportState: ReportStateSchema.optional(),
  scheduleCron: z.string().nullable(),
  scheduleTimezone: z.string(),
  nextRunAt: IsoDateSchema.nullable(),
  maxExecutorMsPerDay: z.number().int().positive().nullable(),
  createdByUserId: z.string().nullable(),
  createdAt: IsoDateSchema,
  updatedAt: IsoDateSchema
});
export type ApplicationRecord = z.infer<typeof ApplicationSchema>;

export const ApplicationSqlAstAnalysisSchema = z.object({
  readOnly: z.boolean(),
  ordered: z.boolean(),
  deterministic: z.boolean(),
  hasJoins: z.boolean(),
  hasCtes: z.boolean(),
  hasSubqueries: z.boolean(),
  inputsUsed: z.array(z.string()),
  columnsByInput: z.record(z.string(), z.array(z.string())),
  cteNames: z.array(z.string()),
  projectedColumns: z.array(z.string())
});
export type ApplicationSqlAstAnalysis = z.infer<typeof ApplicationSqlAstAnalysisSchema>;

export const ApplicationTestFixtureInputSchema = z.object({
  alias: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/),
  format: z.enum(["csv"]).default("csv"),
  csvText: z.string().min(1).max(200_000)
});
export type ApplicationTestFixtureInput = z.infer<typeof ApplicationTestFixtureInputSchema>;

export const ApplicationTestCaseSchema = z.object({
  testCaseId: z.string(),
  tenantId: z.string(),
  applicationId: z.string(),
  name: z.string(),
  description: z.string(),
  status: z.enum(["active", "archived", "unavailable"]),
  sourceErrorReportId: z.string().nullable(),
  fixtureId: z.string().nullable(),
  fixtureStatus: z.enum(["present", "erased"]),
  referenceTime: IsoDateSchema,
  timezone: z.string(),
  fixtureInputs: z.array(ApplicationTestFixtureInputSchema),
  expectedColumns: z.array(ApplicationManifestOutputColumnSchema),
  expectedRows: z.array(z.record(z.string(), z.unknown())),
  createdByUserId: z.string().nullable(),
  reviewedByUserId: z.string().nullable(),
  reviewedAt: IsoDateSchema.nullable(),
  createdAt: IsoDateSchema,
  updatedAt: IsoDateSchema
});
export type ApplicationTestCaseRecord = z.infer<typeof ApplicationTestCaseSchema>;

export const ApplicationTestResultSchema = z.object({
  resultId: z.string(),
  tenantId: z.string(),
  applicationId: z.string(),
  releaseId: z.string(),
  testCaseId: z.string(),
  revisionHash: z.string(),
  passed: z.boolean(),
  actualRowCount: z.number().int().min(0),
  actualRows: z.array(z.record(z.string(), z.unknown())),
  diffSummary: z.string(),
  durationMs: z.number().int().min(0),
  errorMessage: z.string().nullable(),
  executedAt: IsoDateSchema
});
export type ApplicationTestResultRecord = z.infer<typeof ApplicationTestResultSchema>;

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
  astAnalysis: ApplicationSqlAstAnalysisSchema.optional(),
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
  /** When a sync last found this snapshot unchanged at its source. */
  sourceVerifiedAt: IsoDateSchema.nullable().optional(),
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
  internalOnly: z.literal(true).optional(),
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
  internalOnly: z.literal(true).optional(),
  approvalChecked: z.boolean().optional(),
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
  sourceKind: DatasetSourceKindSchema.default("csv_upload"),
  sensitivity: DatasetSensitivitySchema.default("standard"),
  sourceConfig: DatasetProxyMcpSourceConfigSchema.nullable().optional(),
  syncEnabled: z.boolean().default(false),
  maxFreshnessSeconds: z.number().int().positive().max(31_536_000).nullable().optional()
}).superRefine((value, ctx) => {
  if (value.sourceKind === "proxy_mcp" && !value.sourceConfig) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["sourceConfig"],
      message: "sourceConfig is required for proxy_mcp datasets."
    });
  }
  if (value.sourceKind === "csv_upload" && value.sourceConfig) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["sourceConfig"],
      message: "sourceConfig is only allowed for proxy_mcp datasets."
    });
  }
});

export const UpdateDatasetSyncScheduleRequestSchema = z.object({ syncEnabled: z.boolean() }).strict();

export const UpsertDatasetGrantRequestSchema = z.object({
  ...csvPermissions,
  userId: z.string().trim().min(1),
  role: z.enum(["data_owner", "reader"]).default("reader")
}).refine(input => !input.canSubmit || input.canBuild, { message: "Submission needs Builder access." });
export type DatasetGrantInput = z.infer<typeof UpsertDatasetGrantRequestSchema>;

export const DatasetDetailResponseSchema = z.object({
  dataset: DatasetSchema,
  snapshots: z.array(DatasetSnapshotSchema),
  grants: z.array(DatasetAccessGrantSchema),
  syncRuns: z.array(DatasetSyncRunSchema)
});
export type DatasetDetailResponse = z.infer<typeof DatasetDetailResponseSchema>;

export const DatasetSyncResponseSchema = z.object({
  syncRun: DatasetSyncRunSchema,
  snapshot: DatasetSnapshotSchema.nullable()
});
export type DatasetSyncResponse = z.infer<typeof DatasetSyncResponseSchema>;

export const CreateApplicationRequestSchema = z.object({
  builderDatasetId: z.string().min(1).optional(),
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
  internalOnly: z.literal(true).optional(),
  retryRunId: z.string().min(1).optional(),
  referenceTime: IsoDateSchema.optional(),
  timezone: z.string().trim().min(1).max(64).optional()
});

export const ReportApplicationErrorRequestSchema = z.object({
  runId: z.string().min(1),
  outputId: z.string().min(1).nullable().optional(),
  summary: z.string().trim().min(3).max(1000),
  expectedBehavior: z.string().trim().max(2000).default("")
});

export const CreateApplicationTestCaseRequestSchema = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(1000).default(""),
  referenceTime: IsoDateSchema,
  timezone: z.string().trim().min(1).max(64).default("UTC"),
  fixtureInputs: z.array(ApplicationTestFixtureInputSchema).min(1).max(10),
  expectedColumns: z.array(ApplicationManifestOutputColumnSchema).min(1),
  expectedRows: z.array(z.record(z.string(), z.unknown())).max(1000)
});

export const ConvertErrorReportToTestCaseRequestSchema = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(1000).default(""),
  referenceTime: IsoDateSchema,
  timezone: z.string().trim().min(1).max(64).default("UTC"),
  fixtureInputs: z.array(ApplicationTestFixtureInputSchema).min(1).max(10),
  expectedColumns: z.array(ApplicationManifestOutputColumnSchema).min(1),
  expectedRows: z.array(z.record(z.string(), z.unknown())).max(1000)
});

export const AuthorApplicationTestCaseProposalSchema = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(1000).default(""),
  referenceTime: IsoDateSchema,
  timezone: z.string().trim().min(1).max(64).default("UTC"),
  fixtureInputs: z.array(ApplicationTestFixtureInputSchema).min(1).max(10),
  expectedColumns: z.array(ApplicationManifestOutputColumnSchema).min(1),
  expectedRows: z.array(z.record(z.string(), z.unknown())).max(1000)
});
export type AuthorApplicationTestCaseProposal = z.infer<typeof AuthorApplicationTestCaseProposalSchema>;

export const AuthorApplicationFromSessionRequestSchema = z.object({
  sessionId: z.string().min(1),
  datasetId: z.string().min(1).optional(),
  datasetName: z.string().trim().min(1).max(120).optional(),
  slug: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/).optional(),
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).optional(),
  scheduleCron: z.string().trim().min(1).max(100).nullable().optional(),
  scheduleTimezone: z.string().trim().min(1).max(64).default("UTC"),
  sqlQuery: z.string().trim().min(1).max(20_000).optional(),
  manifest: ApplicationManifestSchema.optional(),
  metricDefinition: z.string().trim().max(2000).optional(),
  testCases: z.array(AuthorApplicationTestCaseProposalSchema).max(20).optional(),
  submitForApproval: z.boolean().default(false),
  previewOnly: z.boolean().default(false)
});
export type AuthorApplicationFromSessionRequest = z.infer<typeof AuthorApplicationFromSessionRequestSchema>;

export const AuthorApplicationPreviewSchema = z.object({
  previewOnly: z.literal(true),
  sessionId: z.string(),
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  datasetId: z.string().nullable(),
  datasetName: z.string(),
  scheduleCron: z.string().nullable(),
  scheduleTimezone: z.string(),
  sqlQuery: z.string(),
  manifest: ApplicationManifestSchema,
  metricDefinition: z.string(),
  astAnalysis: ApplicationSqlAstAnalysisSchema,
  testCases: z.array(AuthorApplicationTestCaseProposalSchema),
  synthesisSource: z.enum(["llm", "deterministic"])
});
export type AuthorApplicationPreview = z.infer<typeof AuthorApplicationPreviewSchema>;

export const AuthorApplicationCreatedSchema = z.object({
  previewOnly: z.literal(false),
  sessionId: z.string(),
  dataset: DatasetSchema,
  application: ApplicationSchema,
  release: ApplicationReleaseSchema,
  astAnalysis: ApplicationSqlAstAnalysisSchema,
  testCases: z.array(ApplicationTestCaseSchema),
  synthesisSource: z.enum(["llm", "deterministic"])
});
export type AuthorApplicationCreated = z.infer<typeof AuthorApplicationCreatedSchema>;

export const AuthorApplicationFromSessionResponseSchema = z.discriminatedUnion("previewOnly", [
  AuthorApplicationPreviewSchema,
  AuthorApplicationCreatedSchema
]);

export const RunApplicationReleaseTestsResponseSchema = z.object({
  releaseId: z.string(),
  revisionHash: z.string(),
  results: z.array(ApplicationTestResultSchema)
});

export const ReleaseTestSummarySchema = z.object({
  totalActiveCases: z.number().int().min(0),
  passedCount: z.number().int().min(0),
  failedCount: z.number().int().min(0),
  unexecutedCount: z.number().int().min(0),
  allPassedForRevision: z.boolean()
});
export type ReleaseTestSummary = z.infer<typeof ReleaseTestSummarySchema>;

export const RefreshProblemSchema = z.object({
  applicationId: z.string(),
  name: z.string(),
  runId: z.string().nullable(),
  referenceTime: IsoDateSchema.nullable(),
  sourceVerifiedAt: IsoDateSchema.nullable(),
  cause: z.enum(["access", "stale", "input", "review", "failed", "overdue"]),
  sourceName: z.string().nullable(),
  sourceOwner: z.string().nullable(),
  canUpload: z.boolean(),
  inputIssue: z.string().max(256).optional(),
  failureAdvice: z.string().max(256).optional(),
  needsReview: z.boolean().optional(),
  retrying: z.boolean()
}).strict();
export type RefreshProblem = z.infer<typeof RefreshProblemSchema>;

export const ReportTasksSchema = z.object({
  assignments: z.array(ApplicationSchema.pick({
    applicationId:true, name:true, reportState:true, scheduleCron:true, scheduleTimezone:true,
    maintainerName:true, maintainerUserId:true, offeredTo:true, offerBlocked:true, responsibilityVersion:true, access:true
  }).strict()),
  refreshes: z.array(RefreshProblemSchema)
}).strict();
export type ReportTasks = z.infer<typeof ReportTasksSchema>;

export const ApplicationDetailResponseSchema = z.object({
  refreshProblem: RefreshProblemSchema.optional(),
  executionAvailable: z.boolean().optional(),
  application: ApplicationSchema,
  activeRelease: ApplicationReleaseSchema.nullable(),
  releases: z.array(ApplicationReleaseSchema),
  currentOutput: ApplicationOutputSchema.nullable(),
  currentPublicationId: z.string().optional(),
  recentRuns: z.array(ApplicationRunSchema),
  errorReports: z.array(ApplicationErrorReportSchema),
  testCases: z.array(ApplicationTestCaseSchema).default([]),
  testResults: z.array(ApplicationTestResultSchema).default([]),
  releaseTestSummaries: z.record(z.string(), ReleaseTestSummarySchema).optional()
});
export type ApplicationDetailResponse = z.infer<typeof ApplicationDetailResponseSchema>;

export const APPLICATION_EVENT_TRIGGER_KINDS = ["dataset_refresh", "webhook"] as const;
export const ApplicationEventTriggerKindSchema = z.enum(APPLICATION_EVENT_TRIGGER_KINDS);
export type ApplicationEventTriggerKind = (typeof APPLICATION_EVENT_TRIGGER_KINDS)[number];

/**
 * `pending`: not yet turned into a run. `run_created`: `runId` is its one run.
 * `superseded`: a newer refresh of the same dataset has the run.
 * `discarded`: no run, `errorCode` says why.
 */
export const APPLICATION_EVENT_STATUSES = ["pending", "run_created", "superseded", "discarded"] as const;
export const ApplicationEventStatusSchema = z.enum(APPLICATION_EVENT_STATUSES);
export type ApplicationEventStatus = (typeof APPLICATION_EVENT_STATUSES)[number];

export const ApplicationTriggerSchema = z.object({
  triggerId: z.string(),
  tenantId: z.string(),
  applicationId: z.string(),
  kind: ApplicationEventTriggerKindSchema,
  name: z.string(),
  enabled: z.boolean(),
  datasetId: z.string().nullable(),
  /** The path of a webhook trigger on the backend. */
  webhookPath: z.string().nullable(),
  /** Until when the secret from before the last rotation still works. */
  previousSecretExpiresAt: IsoDateSchema.nullable(),
  createdByUserId: z.string().nullable(),
  createdAt: IsoDateSchema,
  updatedAt: IsoDateSchema
});
export type ApplicationTriggerRecord = z.infer<typeof ApplicationTriggerSchema>;

export const ApplicationEventSchema = z.object({
  eventId: z.string(),
  tenantId: z.string(),
  applicationId: z.string(),
  triggerId: z.string(),
  kind: ApplicationEventTriggerKindSchema,
  /** The sender's `webhook-id`, or the snapshot ID of a dataset refresh. */
  dedupKey: z.string(),
  status: ApplicationEventStatusSchema,
  runId: z.string().nullable(),
  errorCode: z.string().nullable(),
  payloadBytes: z.number().int().min(0).nullable(),
  receivedAt: IsoDateSchema,
  processedAt: IsoDateSchema.nullable()
});
export type ApplicationEventRecord = z.infer<typeof ApplicationEventSchema>;

/** `payloadText` is null when it was deleted after its retention time. */
export const ApplicationEventDetailSchema = ApplicationEventSchema.extend({ payloadText: z.string().nullable() });
export type ApplicationEventDetail = z.infer<typeof ApplicationEventDetailSchema>;

export const CreateApplicationTriggerRequestSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("dataset_refresh"), name: z.string().trim().min(1).max(120), datasetId: z.string().min(1) })
    .strict(),
  z.object({ kind: z.literal("webhook"), name: z.string().trim().min(1).max(120) }).strict()
]);
export type CreateApplicationTriggerRequest = z.infer<typeof CreateApplicationTriggerRequestSchema>;

export const UpdateApplicationTriggerRequestSchema = z.object({ enabled: z.boolean() }).strict();

/** `revokePrevious`: the old secret stops now, not after the overlap time. */
export const RotateApplicationWebhookSecretRequestSchema = z.object({ revokePrevious: z.boolean().default(false) }).strict();

/** `secret` is shown once, in this response only. */
export const ApplicationTriggerWithSecretResponseSchema = z.object({
  trigger: ApplicationTriggerSchema,
  secret: z.string().nullable()
});
export type ApplicationTriggerWithSecretResponse = z.infer<typeof ApplicationTriggerWithSecretResponseSchema>;

export const ApplicationTriggersResponseSchema = z.object({
  triggers: z.array(ApplicationTriggerSchema),
  recentEvents: z.array(ApplicationEventSchema)
});
export type ApplicationTriggersResponse = z.infer<typeof ApplicationTriggersResponseSchema>;

export const ApplicationWebhookAcceptedResponseSchema = z.object({
  accepted: z.literal(true),
  /** True when this `webhook-id` was already stored: it starts no second run. */
  duplicate: z.boolean()
});

/** `dispatched`: the emails are in the outbox. `failed`: nothing was sent, `errorCode` says why. */
export const APPLICATION_ACTION_STATUSES = [
  "pending_approval",
  "dispatched",
  "rejected",
  "expired",
  "cancelled",
  "failed"
] as const;
export const ApplicationActionStatusSchema = z.enum(APPLICATION_ACTION_STATUSES);
export type ApplicationActionStatus = (typeof APPLICATION_ACTION_STATUSES)[number];

export const ApplicationActionRecordSchema = z.object({
  actionId: z.string(),
  tenantId: z.string(),
  applicationId: z.string(),
  applicationName: z.string(),
  releaseId: z.string(),
  releaseVersion: z.number().int().min(1),
  runId: z.string(),
  actionKey: z.string(),
  kind: ApplicationActionKindSchema,
  status: ApplicationActionStatusSchema,
  subject: z.string(),
  message: z.string(),
  recipients: z.array(
    z.object({ userId: z.string(), displayName: z.string().nullable(), email: z.string().nullable() })
  ),
  rowCount: z.number().int().min(0),
  referenceTime: IsoDateSchema,
  createdAt: IsoDateSchema,
  expiresAt: IsoDateSchema.nullable(),
  decidedByUserId: z.string().nullable(),
  decidedAt: IsoDateSchema.nullable(),
  decisionNote: z.string().nullable(),
  errorCode: z.string().nullable(),
  /** Outbox state of the emails. Finished outbox rows are deleted after their retention time. */
  deliveries: z.object({
    queued: z.number().int().min(0),
    sent: z.number().int().min(0),
    failed: z.number().int().min(0)
  })
});
export type ApplicationActionRecord = z.infer<typeof ApplicationActionRecordSchema>;

export const ApplicationActionsResponseSchema = z.object({ actions: z.array(ApplicationActionRecordSchema) });

export const DecideApplicationActionRequestSchema = z
  .object({ decision: z.enum(["approve", "reject"]), note: z.string().trim().max(500).nullable().optional() })
  .strict();
