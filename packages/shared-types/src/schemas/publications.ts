import { z } from "zod";
import { ApplicationManifestOutputColumnSchema, ReportStateSchema } from "./applications.js";

const person = z.object({ userId: z.string(), name: z.string() });
const axis = z.enum(["calculation", "audience", "solo"]);
const policy = z.enum(["independent", "sole_owner_self_only"]);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const label = z.string().trim().min(1).max(100);
const teamSelection = z
  .object({ teamId: z.string().min(1), rosterHash: digest, mode: z.enum(["continuing", "subteams"]).optional() })
  .strict();
const team = teamSelection.extend({ name: label });
export const reportClasses = ["internal", "confidential", "restricted", "highly_restricted"] as const;
export const reportUses = ["export", "inbox", "questions", "project"] as const;
export type ReportUse = (typeof reportUses)[number];
export const reportClassLabels = {
  internal: "Internal",
  confidential: "Confidential",
  restricted: "Restricted",
  highly_restricted: "Highly restricted"
};
export const reportUseLabels = {
  export: "Download CSV",
  inbox: "Deliver links to Inbox",
  questions: "Ask privately with the installation model",
  project: "Share a result link in a project"
};
export const allowedReportUses: Record<(typeof reportClasses)[number], readonly ReportUse[]> = {
  internal: reportUses,
  confidential: ["inbox", "project"],
  restricted: ["inbox"],
  highly_restricted: []
};
const uses = z
  .array(z.enum(reportUses))
  .min(1)
  .max(reportUses.length)
  .refine((v) => new Set(v).size === v.length);
const terms = z.object({
  title: label,
  definition: z.string().trim().min(1).max(2000),
  labels: z.array(label).min(1).max(50),
  classification: z.enum(reportClasses),
  permissions: uses.optional(),
  policy
});
export const SubmitPublicationSchema = terms
  .extend({
    releaseId: z.string().min(1),
    candidateHash: digest,
    expectedRevision: z.number().int().nonnegative(),
    team: teamSelection.optional(),
    readerIds: z.array(z.string().min(1)).min(1).max(100)
  })
  .strict()
  .refine(
    (v) =>
      !v.permissions ||
      (v.policy === "independent" && v.permissions.every((p) => allowedReportUses[v.classification].includes(p)))
  )
  .refine((v) => !v.team || v.policy === "independent")
  .refine((v) => new Set(v.readerIds).size === v.readerIds.length && new Set(v.labels).size === v.labels.length);
export type SubmitPublication = z.infer<typeof SubmitPublicationSchema>;

export const DecidePublicationSchema = z
  .object({
    contractId: z.string().min(1),
    revision: z.number().int().positive(),
    kind: axis,
    confirmDistribution: z.literal(true).optional(),
    outcome: z.enum(["approve", "request_changes"]),
    reason: z.string().trim().min(1).max(1000)
  })
  .strict();
export type DecidePublication = z.infer<typeof DecidePublicationSchema>;

const evidence = z.object({
  testCaseId: z.string(),
  resultId: z.string(),
  name: z.string(),
  testedAt: z.string(),
  referenceTime: z.string(),
  timezone: z.string(),
  row: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
});
export const PublicationCandidateSchema = z.object({
  releaseId: z.string(),
  releaseVersion: z.number(),
  revisionHash: digest,
  mandateVersion: z.number(),
  datasetId: z.string(),
  sourceName: z.string(),
  sourceClassification: z.string(),
  sql: z.string(),
  metric: z.string(),
  columns: z.array(ApplicationManifestOutputColumnSchema),
  schedule: z.string().nullable(),
  timezone: z.string(),
  maxAgeSeconds: z.number().nullable(),
  evidence: z.array(evidence).min(1),
  candidateHash: digest
});
export type PublicationCandidate = z.infer<typeof PublicationCandidateSchema>;

export const PublicationContractSchema = terms.extend({
  contractId: z.string(),
  revision: z.number().int().positive(),
  candidate: PublicationCandidateSchema,
  submittedBy: person,
  submittedAt: z.string(),
  readers: z.array(person),
  team: team.optional(),
  use: z.enum(["view_only", "reviewed"]),
  rowLimit: z.literal(1)
});
export type PublicationContract = z.infer<typeof PublicationContractSchema>;

export const ClosePublicationAudienceSchema = z
  .object({
    contractId: z.string().min(1),
    version: digest,
    reason: z.string().trim().min(1).max(1000)
  })
  .strict();
export type ClosePublicationAudience = z.infer<typeof ClosePublicationAudienceSchema>;

const lifecycleAction = z.enum(["pause", "resume", "retire", "replace"]);
const targetReport = z.object({ applicationId: z.string(), contractId: z.string(), title: label });
const lifecycleInput = z
  .object({
    version: digest,
    reason: z.string().trim().min(1).max(1000)
  })
  .strict();
export const ReportLifecycleChangeSchema = z.discriminatedUnion("action", [
  lifecycleInput.extend({ action: z.enum(["pause", "resume", "retire"]) }),
  lifecycleInput.extend({
    action: z.literal("replace"),
    successorId: z.string().min(1),
    successorContractId: z.string().min(1)
  })
]);
export type ReportLifecycleChange = z.infer<typeof ReportLifecycleChangeSchema>;
export const PublicationReviewSchema = z.object({
  lifecycle: z
    .object({
      state: ReportStateSchema,
      version: digest.optional(),
      successorId: z.string().nullable(),
      resumeBlocked: z.string().optional(),
      successorTitle: label.optional(),
      targets: z.array(targetReport).optional(),
      events: z
        .array(
          z.object({
            action: z.union([lifecycleAction, z.literal("close")]),
            revision: z.number(),
            changedAt: z.iso.datetime(),
            actor: z.string(),
            reason: z.string(),
            successorId: z.string().nullable()
          })
        )
        .optional()
    })
    .optional(),
  applicationId: z.string(),
  name: z.string(),
  candidate: PublicationCandidateSchema.nullable(),
  canSubmit: z.boolean(),
  soloAvailable: z.boolean(),
  members: z.array(person),
  teams: z.array(team.extend({ readerIds: z.array(z.string()) })),
  deliveries: z
    .array(
      z.object({
        publicationId: z.string(),
        revision: z.number(),
        releaseVersion: z.number(),
        snapshotVersion: z.number(),
        snapshotId: z.string(),
        sourceVerifiedAt: z.iso.datetime(),
        referenceTime: z.iso.datetime(),
        publishedAt: z.iso.datetime(),
        outputId: z.string(),
        runId: z.string(),
        recipients: z.number(),
        exports: z.number(),
        withdrawn: z.boolean(),
        trigger: z.string(),
        classification: terms.shape.classification
      })
    )
    .optional(),
  audienceClosure: z
    .object({
      contractId: z.string(),
      closedAt: z.iso.datetime().nullable(),
      // Only a data owner receives a confirmation version.
      version: digest.optional()
    })
    .optional(),
  liveReaders: z.array(person).optional(),
  activeTeamReaderIds: z.array(z.string()).optional(),
  current: PublicationContractSchema.nullable(),
  abandonedRevision: z.number().int().optional(),
  previous: PublicationContractSchema.nullable(),
  approvedRevision: z.number().int().positive().nullable(),
  decisions: z.array(DecidePublicationSchema.extend({ actor: person, decidedAt: z.string() })),
  status: z.enum(["unsubmitted", "calculation", "audience", "solo", "ready", "changes_requested", "stale", "retired"]),
  canDecide: axis.nullable(),
  explanation: z.string().nullable()
});
export type PublicationReview = z.infer<typeof PublicationReviewSchema>;

export const PublicationTasksSchema = z.array(
  z.object({ applicationId: z.string(), name: z.string(), kind: axis.or(z.literal("resubmit")) })
);

// Reader responses have no application, source, reviewer or executor records.
export const PublishedResultSchema = z
  .object({
    publicationId: z.string(),
    title: label,
    definition: terms.shape.definition,
    classification: terms.shape.classification,
    permissions: uses.optional(),
    use: z.enum(["view_only", "reviewed"]),
    fields: z
      .array(
        z
          .object({
            label,
            type: z.enum(["integer", "number", "boolean", "timestamp"]),
            value: z.union([z.number(), z.boolean(), z.string(), z.null()])
          })
          .strict()
      )
      .min(1)
      .max(50),
    sourceVerifiedAt: z.iso.datetime(),
    referenceTime: z.iso.datetime(),
    executedAt: z.iso.datetime(),
    publishedAt: z.iso.datetime()
  })
  .strict();
export type PublishedResult = z.infer<typeof PublishedResultSchema>;
export const PublicationHistorySchema = z.array(PublishedResultSchema);

export const WithdrawalScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("publication"), publicationId: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("source") }).strict()
]);
export type WithdrawalScope = z.infer<typeof WithdrawalScopeSchema>;
export const WithdrawalImpactSchema = z.object({
  scope: WithdrawalScopeSchema,
  throughVersion: z.number().int().nullable(),
  affectedReports: z.array(
    z.object({
      applicationId: z.string(),
      latestRevision: z.number().int(),
      approvedRevision: z.number().int().nullable()
    })
  ),
  publications: z.array(
    z.object({
      publicationId: z.string(),
      title: label.optional(),
      referenceTime: z.iso.datetime().optional(),
      outputId: z.string(),
      exportedBy: z.array(z.string()).optional(),
      additionalReaders: z.array(z.string()).optional(),
      readerIds: z.array(z.string())
    })
  ),
  externalCopiesRecallable: z.literal(false),
  impactHash: digest
});
export const WithdrawPublicationSchema = z
  .object({
    scope: WithdrawalScopeSchema,
    impactHash: digest,
    reason: z.string().trim().min(1).max(1000)
  })
  .strict();
export type WithdrawPublication = z.infer<typeof WithdrawPublicationSchema>;

// Only presentation data crosses the reader boundary. In particular, a
// withdrawn edition carries no title, dates, history or contact details.
const reportTiming = z
  .object({
    state: z.enum(["current", "skipped", "late", "failed", "paused", "unscheduled", "latest_withdrawn", "waiting", "retired"]),
    latestWithdrawn: z.literal(true).optional(),
    missedAt: z.iso.datetime().nullable(),
    nextUpdateAt: z.iso.datetime().nullable(),
    timezone: z.string()
  })
  .strict();
export type ReportTiming = z.infer<typeof reportTiming>;
const contact = z.object({ name: z.string().nullable(), email: z.string().nullable() }).strict().nullable();
export const SharedReportsSchema = z.array(
  z
    .object({
      reportId: z.string(),
      timing: reportTiming,
      latest: PublishedResultSchema.nullable(),
      title: label.optional()
    })
    .strict()
);
export type SharedReport = z.infer<typeof SharedReportsSchema>[number];

const replacement = z.object({ reportId: z.string(), title: label }).strict();
const successor = replacement.optional();
export const ReaderReportSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("withdrawn") }).strict(),
  z.object({ status: z.literal("replaced"), withdrawn: z.boolean(), successor: replacement }).strict(),
  z.object({ status: z.literal("empty"), title: label, timing: reportTiming, contact, successor }).strict(),
  z
    .object({
      status: z.literal("available"),
      timing: reportTiming,
      contact,
      successor,
      periods: PublicationHistorySchema.min(1),
      selectedId: z.string()
    })
    .strict()
]);
export type ReaderReport = z.infer<typeof ReaderReportSchema>;

export const ReportQuestionSchema = z.object({ question: z.string().trim().min(1).max(500) }).strict();
export const ReportAnswerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("field"), index: z.number().int().nonnegative() }).strict(),
  z.object({ kind: z.literal("definition") }).strict(),
  z.object({ kind: z.literal("unavailable") }).strict(),
  z.object({ kind: z.literal("offline") }).strict()
]);
export const LinkReportSchema = z.object({ projectId: z.string().min(1), version: digest }).strict();
export const ReportTargetsSchema = z.array(
  LinkReportSchema.extend({ name: z.string(), visibility: z.enum(["organization", "private"]) })
);
export const ProjectReportsSchema = z.array(
  z
    .object({
      reportId: z.string(),
      publicationId: z.string(),
      title: label,
      classification: terms.shape.classification,
      referenceTime: z.iso.datetime()
    })
    .strict()
);
