import { z } from "zod";
import { WorkActionSchema, WorkResourceSchema } from "./applications.js";

export const WorkPresetSchema = z.enum(["consumer", "contributor", "builder"]);
export type WorkPreset = z.infer<typeof WorkPresetSchema>;
const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\p{Cc}]+$/u);
const duty = z.enum(["manager", "member"]);
const assignment = z.object({ userId: id, duty, pending: z.boolean(), needsRenewal: z.literal(true).optional() });
export const TeamDirectorySchema = z.object({
  admin: z.boolean(),
  owner: z.boolean().optional(),
  mine: z.array(z.object({ team: z.string().nullable(), preset: WorkPresetSchema, pending: z.boolean() })),
  people: z.array(
    z.object({
      userId: id,
      name: z.string(),
      canInvite: z.boolean().optional(),
      active: z.boolean(),
      presets: z.array(WorkPresetSchema)
    })
  ),
  connections: z
    .array(z.object({ id, name: z.string(), version: z.number(), teamId: id.nullable(), canRotate: z.boolean() }))
    .optional(),
  teams: z.array(
    z.object({
      teamId: id,
      parentId: id.nullable().optional(),
      name: z.string(),
      preset: WorkPresetSchema,
      assignments: z.array(assignment)
    })
  )
});
export type TeamDirectory = z.infer<typeof TeamDirectorySchema>;

export const TeamChangeSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("create"),
      name: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .regex(/^[^\p{Cc}]+$/u),
      preset: WorkPresetSchema
    })
    .strict(),
  z.object({ kind: z.literal("parent"), teamId: id, parentId: id.nullable() }).strict(),
  z.object({ kind: z.literal("connection"), serverId: id, teamId: id.nullable() }).strict(),
  z.object({ kind: z.literal("invite"), userId: id, action: z.enum(["add", "remove"]) }).strict(),
  z.object({ kind: z.literal("delete"), teamId: id }).strict(),
  z
    .object({ kind: z.literal("roster"), teamId: id, userId: id, duty, action: z.enum(["add", "remove", "approve"]) })
    .strict(),
  z
    .object({ kind: z.literal("personal"), userId: id, preset: WorkPresetSchema, action: z.enum(["add", "remove"]) })
    .strict()
]);
export type TeamChange = z.infer<typeof TeamChangeSchema>;
export const TeamCommitSchema = z
  .object({ change: TeamChangeSchema, version: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();

export const TeamPreviewSchema = z.object({
  version: z.string(),
  pending: z.boolean(),
  team: z.string().nullable(),
  person: z.string().nullable(),
  preset: WorkPresetSchema,
  retainedBy: z.array(z.string()),
  continuing: z.array(z.object({ person: z.string(), gained: z.number().int(), lost: z.number().int(), historiesLost: z.number().int().positive().optional() })).optional(),
  reportsLost: z.number().int().positive().optional(),
  reportHistoriesLost: z.number().int().positive().optional(),
  resources: z.array(
    z.object({
      name: z.string().nullable(),
      kind: WorkResourceSchema.shape.kind,
      gained: z.array(WorkActionSchema),
      lost: z.array(WorkActionSchema),
      retained: z.array(WorkActionSchema)
    })
  )
});
export type TeamPreview = z.infer<typeof TeamPreviewSchema>;
