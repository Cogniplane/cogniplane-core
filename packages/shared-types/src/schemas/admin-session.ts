import { z } from "zod";

import { IsoDateSchema } from "./_helpers.js";

export const AdminSessionAlertKindSchema = z.enum([
  "pii-blocked",
  "pii-transformed",
  "pii-detected",
  "approval-rejected",
  "approval-pending",
  "errored"
]);
export type AdminSessionAlertKind = z.infer<typeof AdminSessionAlertKindSchema>;

export const AdminSessionAlertSchema = z.object({
  kind: AdminSessionAlertKindSchema,
  count: z.number()
}).passthrough();
export type AdminSessionAlert = z.infer<typeof AdminSessionAlertSchema>;

// Null when the session never started a runtime.
const RuntimeProviderNullableSchema = z.literal("deep-agents").nullable();

export const AdminSessionRowSchema = z.object({
  sessionId: z.string(),
  userId: z.string(),
  userEmail: z.string().nullable(),
  createdAt: IsoDateSchema,
  lastActivityAt: IsoDateSchema,
  messageCount: z.number(),
  runtimeProvider: RuntimeProviderNullableSchema,
  modelName: z.string().nullable(),
  status: z.enum(["active", "errored"]),
  alerts: z.array(AdminSessionAlertSchema),
  skillsUsedCount: z.number(),
  mcpServersUsedCount: z.number()
}).passthrough();
export type AdminSessionRow = z.infer<typeof AdminSessionRowSchema>;

export const AdminSessionsListResponseSchema = z.object({
  items: z.array(AdminSessionRowSchema),
  nextCursor: z.string().nullable()
}).passthrough();
export type AdminSessionsListResponse = z.infer<typeof AdminSessionsListResponseSchema>;

export const AdminSessionDetailOverviewSchema = z.object({
  sessionId: z.string(),
  userId: z.string(),
  userEmail: z.string().nullable(),
  tenantId: z.string(),
  sessionName: z.string(),
  status: z.enum(["active", "errored"]),
  // True when the session is in Trash (`sessions.status = 'deleted'`). An
  // admin can still open it until the retention job removes it. `status`
  // stays "active" or "errored" for a frontend that does not know this field.
  // Both fields have a default, so the response of an older backend parses.
  trashed: z.boolean().default(false),
  // When the session went to Trash. Null for a session that is not in Trash,
  // and for an old Trash row with no stored time.
  trashedAt: IsoDateSchema.nullable().default(null),
  // The project of the session. Null for a personal chat. An owner or admin
  // reads the session with or without a role in this project. Both fields
  // have a default, so the response of an older backend parses.
  projectId: z.string().nullable().default(null),
  projectName: z.string().nullable().default(null),
  runtimeProvider: RuntimeProviderNullableSchema,
  createdAt: IsoDateSchema,
  lastActivityAt: IsoDateSchema,
  messageCount: z.number(),
  totalCostUsd: z.number(),
  totalTokens: z.number()
}).passthrough();
export type AdminSessionDetailOverview = z.infer<typeof AdminSessionDetailOverviewSchema>;

export const AdminSessionDetailMessageSchema = z.object({
  messageId: z.string(),
  role: z.string(),
  status: z.string(),
  contentText: z.string(),
  reasoningContent: z.string(),
  planContent: z.string(),
  modelName: z.string().nullable(),
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  totalTokens: z.number().nullable(),
  costUsd: z.number().nullable(),
  detailJson: z.unknown(),
  createdAt: IsoDateSchema
}).passthrough();
export type AdminSessionDetailMessage = z.infer<typeof AdminSessionDetailMessageSchema>;

export const AdminSessionDetailApprovalSchema = z.object({
  approvalId: z.string(),
  turnId: z.string(),
  itemId: z.string(),
  requestMethod: z.string(),
  kind: z.string(),
  title: z.string(),
  summary: z.string(),
  status: z.string(),
  decision: z.string().nullable(),
  requestPayload: z.unknown(),
  createdAt: IsoDateSchema,
  resolvedAt: IsoDateSchema.nullable()
}).passthrough();
export type AdminSessionDetailApproval = z.infer<typeof AdminSessionDetailApprovalSchema>;

export const AdminSessionDetailPiiRunSchema = z.object({
  scanRunId: z.string(),
  subjectType: z.enum(["message", "artifact", "project_instructions"]),
  subjectId: z.string(),
  instructionsRevision: z.number().int().nonnegative().nullable().optional(),
  sourceUserId: z.string().nullable(),
  mode: z.string(),
  providerType: z.string().nullable(),
  providerModel: z.string().nullable(),
  status: z.string(),
  findings: z.array(z.unknown()),
  summaryText: z.string().nullable(),
  actionTaken: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: IsoDateSchema,
  completedAt: IsoDateSchema.nullable()
}).passthrough();
export type AdminSessionDetailPiiRun = z.infer<typeof AdminSessionDetailPiiRunSchema>;

export const AdminSessionDetailAuditEventSchema = z.object({
  eventType: z.string(),
  userId: z.string(),
  approvalId: z.string().nullable(),
  payload: z.unknown(),
  ipAddress: z.string().nullable(),
  userAgent: z.string().nullable(),
  createdAt: IsoDateSchema
}).passthrough();
export type AdminSessionDetailAuditEvent = z.infer<typeof AdminSessionDetailAuditEventSchema>;

export const AdminSessionDetailToolEventSchema = z.object({
  toolCallId: z.string(),
  messageId: z.string().nullable(),
  approvalId: z.string().nullable(),
  kind: z.string(),
  title: z.string(),
  phase: z.string(),
  status: z.string(),
  durationMs: z.number().nullable(),
  payload: z.unknown(),
  createdAt: IsoDateSchema
}).passthrough();
export type AdminSessionDetailToolEvent = z.infer<typeof AdminSessionDetailToolEventSchema>;

export const AdminSessionDetailMessageToolResultSchema = z.object({
  toolResultId: z.string(),
  messageId: z.string(),
  // Status of the message that owns the call. Tool results are paged apart
  // from messages, so the row carries it (see displayedToolStatus). A backend
  // older than this field does not send it: the stored status is then shown.
  messageStatus: z.string().nullable().default(null),
  kind: z.string(),
  title: z.string(),
  status: z.string(),
  serverName: z.string(),
  toolName: z.string(),
  commandText: z.string(),
  inputText: z.string(),
  cwd: z.string(),
  outputText: z.string(),
  exitCode: z.number().nullable(),
  durationMs: z.number().nullable(),
  createdAt: IsoDateSchema
}).passthrough();
export type AdminSessionDetailMessageToolResult = z.infer<typeof AdminSessionDetailMessageToolResultSchema>;

export const AdminSessionDetailArtifactSchema = z.object({
  artifactId: z.string(),
  artifactType: z.string(),
  artifactName: z.string(),
  mimeType: z.string(),
  fileSizeBytes: z.number(),
  status: z.string(),
  createdAt: IsoDateSchema
}).passthrough();
export type AdminSessionDetailArtifact = z.infer<typeof AdminSessionDetailArtifactSchema>;

export const AdminSessionDetailResourceUsageSchema = z.object({
  resourceId: z.string(),
  name: z.string(),
  materialized: z.boolean(),
  invokedCount: z.number()
}).passthrough();
export type AdminSessionDetailResourceUsage = z.infer<typeof AdminSessionDetailResourceUsageSchema>;

// The detail response holds the first page of each of these lists. A cursor
// that is not null reads the next page from the list's own route.
export const AdminSessionDetailNextCursorsSchema = z.object({
  messages: z.string().nullable(),
  messageToolResults: z.string().nullable(),
  toolEvents: z.string().nullable()
}).passthrough();
export type AdminSessionDetailNextCursors = z.infer<typeof AdminSessionDetailNextCursorsSchema>;

export const AdminSessionMessagesPageSchema = z.object({
  items: z.array(AdminSessionDetailMessageSchema),
  nextCursor: z.string().nullable()
}).passthrough();
export type AdminSessionMessagesPage = z.infer<typeof AdminSessionMessagesPageSchema>;

export const AdminSessionToolResultsPageSchema = z.object({
  items: z.array(AdminSessionDetailMessageToolResultSchema),
  nextCursor: z.string().nullable()
}).passthrough();
export type AdminSessionToolResultsPage = z.infer<typeof AdminSessionToolResultsPageSchema>;

export const AdminSessionToolEventsPageSchema = z.object({
  items: z.array(AdminSessionDetailToolEventSchema),
  nextCursor: z.string().nullable()
}).passthrough();
export type AdminSessionToolEventsPage = z.infer<typeof AdminSessionToolEventsPageSchema>;

export const AdminSessionDetailResponseSchema = z.object({
  overview: AdminSessionDetailOverviewSchema,
  messages: z.array(AdminSessionDetailMessageSchema),
  approvals: z.array(AdminSessionDetailApprovalSchema),
  piiRuns: z.array(AdminSessionDetailPiiRunSchema),
  auditEvents: z.array(AdminSessionDetailAuditEventSchema),
  toolEvents: z.array(AdminSessionDetailToolEventSchema),
  messageToolResults: z.array(AdminSessionDetailMessageToolResultSchema),
  artifacts: z.array(AdminSessionDetailArtifactSchema),
  skills: z.array(AdminSessionDetailResourceUsageSchema),
  mcpServers: z.array(AdminSessionDetailResourceUsageSchema),
  // A backend older than this field returns all rows of each list, so the
  // default says that no list has a next page.
  nextCursors: AdminSessionDetailNextCursorsSchema.default({
    messages: null,
    messageToolResults: null,
    toolEvents: null
  })
}).passthrough();
export type AdminSessionDetailResponse = z.infer<typeof AdminSessionDetailResponseSchema>;

// Request-shape (query params); kept here for symmetry with the response.
export type AdminSessionsListParams = {
  userId?: string;
  from?: string;
  to?: string;
  status?: AdminSessionRow["status"];
  alert?: AdminSessionAlertKind[];
  cursor?: string;
  limit?: number;
};
