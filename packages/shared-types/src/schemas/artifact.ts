import { z } from "zod";

import { IsoDateSchema } from "./_helpers.js";
import { MIME_CLASSES } from "../mime-class.js";

// `detail` is an untyped JSONB bag: each handler stores what it needs (MIME
// hints, processor diagnostics).
const ArtifactDetailSchema = z.record(z.string(), z.unknown());

export const ARTIFACT_MAX_TAGS = 12;
export const ARTIFACT_MAX_TAG_LENGTH = 40;
export const ARTIFACT_MAX_DESCRIPTION_LENGTH = 1000;

export const ArtifactTagSchema = z.string().trim().toLowerCase().min(1).max(ARTIFACT_MAX_TAG_LENGTH)
  .regex(/^[^\p{Cc}\p{Cs}]+$/u, "Tags must contain valid text without control characters.");

export const ArtifactMetadataSchema = z.object({
  tags: z.array(ArtifactTagSchema).max(ARTIFACT_MAX_TAGS)
    .refine(tags => new Set(tags).size === tags.length, "Each tag must be unique.").optional(),
  description: z.string().trim().max(ARTIFACT_MAX_DESCRIPTION_LENGTH)
    .refine(text => !text.includes("\0") && !/\p{Cs}/u.test(text), "Description must contain valid text.").optional()
});

export const ArtifactSchema = z.object({
  ...ArtifactMetadataSchema.shape,
  artifactId: z.string(),
  sessionId: z.string(),
  userId: z.string(),
  artifactType: z.enum(["upload", "derived", "generated"]),
  sourceArtifactId: z.string().nullable(),
  artifactName: z.string(),
  mimeType: z.string(),
  storageBackend: z.enum(["local", "bucket"]),
  storageKey: z.string(),
  fileSizeBytes: z.number(),
  checksumSha256: z.string(),
  status: z.enum(["ready", "failed", "deleted"]),
  createdByType: z.enum(["user", "tool", "job", "system"]),
  createdByRef: z.string().nullable(),
  detail: ArtifactDetailSchema,
  createdAt: IsoDateSchema,
  updatedAt: IsoDateSchema
}).passthrough();
export type Artifact = z.infer<typeof ArtifactSchema>;

export const ARTIFACT_RELATIONSHIPS_PAGE_SIZE = 25;

const relatedFileSchema = z.object({
  artifactId: z.string(),
  artifactName: z.string()
});

export const ArtifactRelationshipsResponseSchema = z.object({
  artifact: relatedFileSchema.extend({
    mimeType: z.string(),
    fileSizeBytes: z.number(),
    canReadContent: z.boolean()
  }),
  source: relatedFileSchema.nullable(),
  derived: z.array(relatedFileSchema).max(ARTIFACT_RELATIONSHIPS_PAGE_SIZE),
  nextCursor: z.string().nullable()
});
export type ArtifactRelationshipsResponse = z.infer<typeof ArtifactRelationshipsResponseSchema>;

export const ArtifactEnvelopeSchema = z.object({
  artifact: ArtifactSchema
}).passthrough();
export type ArtifactEnvelope = z.infer<typeof ArtifactEnvelopeSchema>;

export const DownloadHandleSchema = z.object({
  token: z.string(),
  url: z.string(),
  expiresAt: IsoDateSchema
}).passthrough();
export type DownloadHandle = z.infer<typeof DownloadHandleSchema>;

export const DownloadHandleEnvelopeSchema = z.object({
  download: DownloadHandleSchema
}).passthrough();
export type DownloadHandleEnvelope = z.infer<typeof DownloadHandleEnvelopeSchema>;

export const ArtifactsListResponseSchema = z.object({
  artifacts: z.array(ArtifactSchema)
}).passthrough();
export type ArtifactsListResponse = z.infer<typeof ArtifactsListResponseSchema>;

export const ArtifactPreviewTextResponseSchema = z.object({
  text: z.string()
}).passthrough();
export type ArtifactPreviewTextResponse = z.infer<typeof ArtifactPreviewTextResponseSchema>;

/** The pages of a PDF that the preview can show as images. */
export const PdfPreviewInfoSchema = z.object({
  /** Pages in the document. */
  pageCount: z.number().int().positive(),
  /** Pages that the preview renders. Smaller than `pageCount` for a long document. */
  previewPageCount: z.number().int().positive()
}).passthrough();
export type PdfPreviewInfo = z.infer<typeof PdfPreviewInfoSchema>;

export const DOCX_MIME_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const XLSX_MIME_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** Office formats that have a read-only preview. PPTX has none. */
export const OFFICE_PREVIEW_MIME_TYPES: ReadonlySet<string> = new Set([DOCX_MIME_TYPE, XLSX_MIME_TYPE]);

export function isOfficePreviewMimeType(mimeType: string): boolean {
  return OFFICE_PREVIEW_MIME_TYPES.has(mimeType);
}

const OfficeTableRowsSchema = z.array(z.array(z.string()));

/**
 * One part of the body of a DOCX file, in document order. The preview keeps
 * the text and its structure only: no styles, images, or page layout.
 */
export const OfficeDocumentBlockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("heading"), level: z.number().int().min(1).max(6), text: z.string() }),
  z.object({ type: z.literal("paragraph"), text: z.string() }),
  /** `level` 0 is the outermost list level. */
  z.object({ type: z.literal("listItem"), level: z.number().int().min(0).max(8), text: z.string() }),
  z.object({ type: z.literal("table"), rows: OfficeTableRowsSchema })
]);
export type OfficeDocumentBlock = z.infer<typeof OfficeDocumentBlockSchema>;

/**
 * One worksheet of an XLSX file. `rows[r][c]` is the value shown in row
 * `r + 1`, column `c + 1`, from cell A1. A cell shows its stored value: the
 * cached result of a formula, a date as an ISO date.
 */
export const OfficeSheetSchema = z.object({
  name: z.string(),
  hidden: z.boolean(),
  rows: OfficeTableRowsSchema,
  /** Rows or columns past the preview limits are not in `rows`. */
  truncated: z.boolean()
});
export type OfficeSheet = z.infer<typeof OfficeSheetSchema>;

/** The read-only preview of an Office file that the backend extracts. */
export const OfficePreviewSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("document"),
    blocks: z.array(OfficeDocumentBlockSchema),
    /** The document is longer than the preview limits. */
    truncated: z.boolean()
  }),
  z.object({
    kind: z.literal("spreadsheet"),
    sheets: z.array(OfficeSheetSchema),
    /** Some sheets or cells are not in the preview. */
    truncated: z.boolean()
  })
]);
export type OfficePreview = z.infer<typeof OfficePreviewSchema>;

export const ArtifactSortSchema = z.enum([
  "created_desc",
  "created_asc",
  "name_asc",
  "name_desc",
  "size_desc",
  "size_asc"
]);
export type ArtifactSort = z.infer<typeof ArtifactSortSchema>;

// Types in the main library list. Related files can also show derived records.
export const ArtifactBrowseTypeSchema = z.enum(["upload", "generated"]);
export type ArtifactBrowseType = z.infer<typeof ArtifactBrowseTypeSchema>;

export const ArtifactBrowseStatusSchema = z.enum([
  "ready",
  "failed"
]);
export type ArtifactBrowseStatus = z.infer<typeof ArtifactBrowseStatusSchema>;

// Repeated query params (`?type=upload&type=generated`) may arrive as a single
// string or an array; normalize both to an array. An absent param → undefined
// (matches anything). Empty values are dropped.
function multiEnum<T extends z.ZodTypeAny>(schema: T) {
  return z
    .union([schema, z.array(schema)])
    .optional()
    .transform((v) => (v === undefined ? undefined : Array.isArray(v) ? v : [v]));
}

export const ArtifactListQuerySchema = z.object({
  q: z.string().trim().min(1).max(255).optional(),
  tag: ArtifactTagSchema.optional(),
  type: multiEnum(ArtifactBrowseTypeSchema),
  status: multiEnum(ArtifactBrowseStatusSchema),
  mimeClass: multiEnum(z.enum(MIME_CLASSES)),
  sort: ArtifactSortSchema.default("created_desc"),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).optional()
});
export type ArtifactListQuery = z.infer<typeof ArtifactListQuerySchema>;

export const ArtifactBrowseResponseSchema = z.object({
  items: z.array(ArtifactSchema),
  nextCursor: z.string().nullable()
}).passthrough();
export type ArtifactBrowseResponse = z.infer<typeof ArtifactBrowseResponseSchema>;

// The admin index (`GET /admin/artifacts`) takes the filters of the member
// browser and one more: the member who owns the files.
export const AdminArtifactListQuerySchema = ArtifactListQuerySchema.extend({
  userId: z.string().trim().min(1).max(120).optional()
});
export type AdminArtifactListQuery = z.infer<typeof AdminArtifactListQuerySchema>;

/**
 * One file in the admin index. It has no storage fields. `projectId` and
 * `projectName` name the project of the file's session; they are null for a
 * personal chat, and they have a default, so the response of an older backend
 * parses. `canDownload` is the
 * result of the download rule (`status` is `ready`) when the page was
 * read; the download route applies the rule again.
 */
export const AdminArtifactRowSchema = z.object({
  artifactId: z.string(),
  sessionId: z.string(),
  sessionName: z.string(),
  projectId: z.string().nullable().default(null),
  projectName: z.string().nullable().default(null),
  userId: z.string(),
  userEmail: z.string().nullable(),
  artifactType: ArtifactBrowseTypeSchema,
  artifactName: z.string(),
  tags: z.array(z.string()),
  description: z.string(),
  mimeType: z.string(),
  fileSizeBytes: z.number(),
  status: ArtifactBrowseStatusSchema,
  canDownload: z.boolean(),
  createdAt: IsoDateSchema,
  updatedAt: IsoDateSchema
}).passthrough();
export type AdminArtifactRow = z.infer<typeof AdminArtifactRowSchema>;

export const AdminArtifactsListResponseSchema = z.object({
  items: z.array(AdminArtifactRowSchema),
  nextCursor: z.string().nullable()
}).passthrough();
export type AdminArtifactsListResponse = z.infer<typeof AdminArtifactsListResponseSchema>;
