import { z } from "zod";
import {
  AdminMcpServerCreateRequestSchema,
  AdminMcpServerUpdateRequestSchema,
  AdminSkillReleaseSnapshotSchema
} from "@cogniplane/shared-types";

import { httpsUrlSchema, mcpUpstreamUrlSchema, mcpUpstreamUrlSchemaForPolicy } from "../../lib/url-validation.js";

import { adminIdSchema } from "./admin-route-helpers.js";

export const createMcpCreateBodySchema = (allowPrivateAddresses = false) => AdminMcpServerCreateRequestSchema.extend({
  upstreamUrl: mcpUpstreamUrlSchemaForPolicy(allowPrivateAddresses).nullable().optional()
}).refine((body) => body.mode === "proxy" || !body.upstreamUrl, {
  path: ["upstreamUrl"],
  message: "Managed MCP servers cannot configure an upstreamUrl"
});

export const MCP_UPSTREAM_ADDRESS_MESSAGE = "MCP upstream URL must not point to a private or reserved address";

/** The deployment's address policy for one upstream URL of a request body. */
export function isPermittedMcpUpstreamUrl(upstreamUrl: string | null | undefined, allowPrivateAddresses: boolean): boolean {
  return !upstreamUrl || mcpUpstreamUrlSchemaForPolicy(allowPrivateAddresses).safeParse(upstreamUrl).success;
}

// An update that leaves the server off can keep a saved address that the
// policy now refuses, so that an admin can retire the server (the rule and
// its check against the saved row are in McpServerStore.updateMcpServer).
// `leavesServerOff` reads that from the body; the setup route reads `audience`.
export const createMcpUpdateBodySchema = (
  allowPrivateAddresses = false,
  leavesServerOff: (body: { enabled: boolean }) => boolean = (body) => body.enabled === false
) => AdminMcpServerUpdateRequestSchema.extend({
  upstreamUrl: mcpUpstreamUrlSchema.nullable().optional()
}).refine((body) => body.mode === "proxy" || !body.upstreamUrl, {
  path: ["upstreamUrl"],
  message: "Managed MCP servers cannot configure an upstreamUrl"
}).refine((body) => leavesServerOff(body) || isPermittedMcpUpstreamUrl(body.upstreamUrl, allowPrivateAddresses), {
  path: ["upstreamUrl"],
  message: MCP_UPSTREAM_ADDRESS_MESSAGE
});

export const mcpCreateBodySchema = createMcpCreateBodySchema();
export const mcpUpdateBodySchema = createMcpUpdateBodySchema();

// The request schema lives in shared-types, so the frontend sends the same
// shape. This name stays for the route and its tests.
export { TenantSettingsUpdateRequestSchema as tenantSettingsBodySchema } from "@cogniplane/shared-types/tenant-settings-request";

export const githubImportBodySchema = z.object({
  githubUrl: httpsUrlSchema,
  ref: z.string().trim().min(1).max(200).optional(),
  subdirectory: z.string().trim().min(1).max(300).optional()
});

// Display name for an inline skill. Allows human-readable text (letters,
// digits, spaces, common punctuation) but forbids path separators and control
// characters as defense-in-depth — even though workspace filenames now key on
// the validated skillId, the name should never be able to carry a `/` or a
// traversal sequence into any downstream filesystem path.
const inlineSkillNameSchema = z
  .string()
  .trim()
  .min(1)
  // Matches the SKILL.md name limit and organization_skill_author_updates.skill_name.
  .max(64)
  // Forbid path separators (`/`, `\\`) and control characters (NUL, newlines,
  // etc.). Spaces and ordinary punctuation stay allowed so a name like
  // "PDF Processing" remains valid.
  // eslint-disable-next-line no-control-regex
  .regex(/^[^/\\\u0000-\u001f]+$/, {
    message: "skillName must not contain path separators or control characters."
  });

export const inlineSkillImportBodySchema = z.object({
  skillId: adminIdSchema,
  skillName: inlineSkillNameSchema,
  description: z.string().trim().min(1).max(1024),
  instructions: z.string().min(1).max(200_000)
});

export const skillRevisionParamsSchema = z.object({
  skillId: adminIdSchema,
  skillRevisionId: z.coerce.number().int().positive()
});

export const cleanupSkillRevisionsBodySchema = z
  .object({
    dryRun: z.boolean().optional()
  })
  .optional();

export const activateSkillRevisionBodySchema = z.object({
  audience: z.enum(["test-users", "members"]).optional(),
  reviewNotes: z.string().trim().max(1000).nullable().optional(),
  expectedSnapshot: AdminSkillReleaseSnapshotSchema
});

export const rolloutBodySchema = z.object({
  action: z.enum(["drain_idle", "refresh_idle"])
});

const sessionStatusSchema = z.enum(["active", "errored"]);

const sessionAlertSchema = z.enum([
  "pii-blocked",
  "pii-transformed",
  "pii-detected",
  "approval-rejected",
  "approval-pending",
  "errored"
]);

const optionalIsoDate = z
  .string()
  .trim()
  .min(1)
  .refine(
    (value) => !Number.isNaN(Date.parse(value)),
    { message: "Must be a valid ISO-8601 timestamp." }
  )
  .optional();

const commaSeparatedAlerts = z
  .string()
  .trim()
  .min(1)
  .transform((value, ctx) => {
    const parts = value
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (parts.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "alert must be non-empty." });
      return z.NEVER;
    }
    const validated: z.infer<typeof sessionAlertSchema>[] = [];
    for (const part of parts) {
      const result = sessionAlertSchema.safeParse(part);
      if (!result.success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Unknown alert kind: ${part}`
        });
        return z.NEVER;
      }
      validated.push(result.data);
    }
    return Array.from(new Set(validated));
  })
  .optional();

const limitSchema = z
  .string()
  .optional()
  .transform((value) => {
    const parsed = parseInt(value ?? "50", 10);
    if (!Number.isFinite(parsed)) return 50;
    return Math.min(Math.max(parsed, 1), 200);
  });

/** Rows of one page of an admin session detail list when the request gives no `limit`. */
export const ADMIN_SESSION_TIMELINE_DEFAULT_LIMIT = 100;
/** Largest `limit` that a request can ask for. */
export const ADMIN_SESSION_TIMELINE_MAX_LIMIT = 200;

const timelineLimitSchema = z
  .string()
  .optional()
  .transform((value) => {
    const parsed = parseInt(value ?? "", 10);
    if (!Number.isFinite(parsed)) return ADMIN_SESSION_TIMELINE_DEFAULT_LIMIT;
    return Math.min(Math.max(parsed, 1), ADMIN_SESSION_TIMELINE_MAX_LIMIT);
  });

export const adminSessionTimelineQuerySchema = z.object({
  cursor: z.string().trim().min(1).max(512).optional(),
  limit: timelineLimitSchema
});

/** `GET /admin/sessions/:sessionId`: `limit` sets the first page of each list. */
export const adminSessionDetailQuerySchema = z.object({
  limit: timelineLimitSchema
});

export const adminSessionsListQuerySchema = z.object({
  userId: z.string().trim().min(1).max(120).optional(),
  from: optionalIsoDate,
  to: optionalIsoDate,
  status: sessionStatusSchema.optional(),
  alert: commaSeparatedAlerts,
  cursor: z.string().trim().min(1).optional(),
  limit: limitSchema
});
