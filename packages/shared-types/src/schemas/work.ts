import { z } from "zod";
import { WorkAccessSchema, type WorkAccess, type WorkAction } from "./applications.js";

export type ResourceKind = WorkAccess["resource"]["kind"];
export type AccessOrigin = WorkAccess["decisions"][number]["via"];
export const WorkItemSchema = z.object({
  assignments: z
    .array(
      z.object({
        role: z.string(),
        via: z.enum(["team", "person"]),
        team: z.string().nullable().optional(),
        through: z.array(z.string()).optional(),
        until: z.string().nullable()
      })
    )
    .optional(),
  name: z.string(),
  access: WorkAccessSchema,
  archived: z.boolean().optional()
});
export type WorkItem = z.infer<typeof WorkItemSchema>;
export const WorkListSchema = z.array(WorkItemSchema);

export const actionNames: Record<WorkAction, string> = {
  open: "Open",
  edit: "Edit",
  share: "Share",
  manage: "Manage",
  manage_grants: "Manage source access",
  upload_csv: "Upload CSV",
  create_application: "Create applications",
  draft: "Write drafts",
  submit: "Submit for review",
  run: "Run",
  offer: "Offer maintenance",
  accept: "Accept maintenance"
};
export const originNames: Record<AccessOrigin, string> = {
  manager: "organization administrator",
  data_owner: "data owner",
  grant: "direct grant",
  builder: "assigned Builder",
  maintainer: "current maintainer",
  offer: "handover offer",
  membership: "organization member",
  preset: "enabled preset",
  personal: "personal work",
  project: "project role",
  organization: "organization sharing",
  team: "team membership",
  owner: "project owner",
  temporary: "temporary assignment"
};
export function explainWork(access: WorkAccess) {
  return access.decisions.map(({ action, via }) => actionNames[action] + " · " + originNames[via]);
}

export function roleDecisions(
  role: "owner" | "editor" | "viewer",
  archived: boolean,
  via: AccessOrigin,
  kind: ResourceKind
) {
  const decisions: WorkAccess["decisions"] = [{ action: "open", via }];
  if (kind === "project" && role === "owner") decisions.push({ action: "share", via });
  if (
    !archived &&
    (role === "owner" || (role === "editor" && kind !== "skill")) &&
    ["project", "file", "skill"].includes(kind)
  )
    decisions.push({ action: "edit", via });
  return decisions;
}

const key = z.string().min(1).max(256);
const level = z.enum(["viewer", "editor"]);
const grant = { role: level, until: z.string().datetime().nullable() };
export const ShareRequestSchema = z.union([
  z.object({ projectId: key, reason: z.string().trim().min(1).max(500), ...grant }).strict(),
  z.object({ projectId: key, withdraw: key }).strict()
]);
export const ShareChangeSchema = z
  .object({
    projectId: key,
    version: key,
    change: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("grant"),
          target: z.enum(["person", "team"]),
          recursive: z.boolean().optional(),
          id: key,
          ...grant,
          history: z.literal(true),
          message: z.string().trim().max(500).optional()
        })
        .strict(),
      z.object({ kind: z.literal("approve"), id: key, ...grant, history: z.literal(true) }).strict(),
      z.object({ kind: z.enum(["revoke", "decline"]), id: key }).strict(),
      z.object({ kind: z.literal("transfer"), id: key, history: z.literal(true) }).strict()
    ])
  })
  .strict();
export type ShareChange = z.infer<typeof ShareChangeSchema>["change"];
export const ProjectAudienceSchema = z.object({
  version: key,
  canInvite: z.boolean(),
  invitations: z
    .array(z.object({ invitationId: key, revision: z.number(), email: z.string(), expiresAt: z.string() }))
    .optional(),
  organization: level.nullable(),
  people: z.array(
    z.object({ id: key, name: z.string(), direct: z.string().nullable(), effective: z.string().nullable() })
  ),
  teams: z.array(z.object({ id: key, name: z.string(), members: z.array(key), descendants: z.array(key) })),
  shares: z.array(
    z.object({
      id: key,
      userId: key.nullable(),
      teamId: key.nullable(),
      recursive: z.boolean(),
      state: z.string(),
      role: level,
      until: z.string().nullable(),
      reason: z.string().nullable()
    })
  )
});
export type ProjectAudience = z.infer<typeof ProjectAudienceSchema>;
export const WorkResultSchema = z.object({ id: key });

export const InboxSchema = z.array(
  z.object({
    id: key,
    kind: z.enum(["project", "team", "tool", "review", "notice", "pending", "report"]),
    title: z.string(),
    target: z.string(),
    until: z.string().nullable()
  })
);
export type InboxItem = z.infer<typeof InboxSchema>[number];

export const ReviewCommandSchema = z.union([
  z.object({ sessionId: z.string().uuid(), purpose: z.enum(["incident", "recovery", "compliance"]) }).strict(),
  z.object({ id: z.string().uuid(), decision: z.enum(["approve", "decline", "close"]) }).strict()
]);
export const ReviewListSchema = z.array(
  z.object({
    id: key,
    sessionId: key,
    who: z.string(),
    mine: z.boolean(),
    purpose: z.string(),
    state: z.string(),
    until: z.string()
  })
);
export const RotateCredentialSchema = z
  .object({
    serverId: key,
    version: z.number().int().positive(),
    upstreamAuthSecret: z.string().trim().min(1).max(8192)
  })
  .strict();
