import { sessionReadAccessSql, sessionContentReadAccessSql, artifactReadAccessSql } from "../session-access.js";
import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import {
  ARTIFACT_PII_ELIGIBLE_STATUSES, ARTIFACT_RELATIONSHIPS_PAGE_SIZE, isArtifactPiiEligible,
  type ArtifactRelationshipsResponse
} from "@cogniplane/shared-types";
import { parseArtifactMetadata } from "./artifact-helpers.js";
import { requireSessionUploadAccess, sessionUploadAccessSql, SessionUploadAccessError } from "../session-upload-access.js";
import { uuidv7 } from "../../lib/uuid.js";

import {
  escapeLikePattern, type Pool, withAdminAggregateScope, withTenantScope, withTransaction
} from "../../lib/db.js";
import { withStoredFileTransaction } from "../storage/stored-file-transaction.js";
import { isoTimestamp, isUtcMicrosText, utcMicrosText } from "../../lib/db-mappers.js";
import { AuditEventStore, type AuditEventInput } from "../audit-event-store.js";
import { enqueueSessionStorageGc } from "../storage/storage-gc.js";

// Persisted metadata key shared by copy creation and scan completion.
export const PROJECT_COPY_SOURCE_KEY = "reusedFromArtifactId";
export const UPLOAD_SCAN_PENDING_KEY = "awaitingUploadScan";

// The eligibility rule and its list of PII verdicts are in
// `@cogniplane/shared-types` (schemas/artifact.ts), so the frontend shows the
// same rule that the backend applies. Chat context, runtime workspaces,
// downloads (token issue and redemption), previews and project library
// imports use it. A detect-only verdict (`scanned`, even with findings) stays
// eligible. A block on a record that is already `ready` leaves `status`
// unchanged (see `setPiiDetail`) and must still deny.
export { isArtifactPiiEligible };

// SQL twin of `isArtifactPiiEligible` for an `artifacts` row aliased `alias`,
// built from the same list. A missing verdict is eligible, as in the TS
// predicate.
export function artifactPiiEligibleSql(alias: string): string {
  const eligible = ARTIFACT_PII_ELIGIBLE_STATUSES.map((status) => `'${status}'`).join(", ");
  return `(${alias}.status = 'ready'
    AND COALESCE(${alias}.detail_json->'pii'->>'status' IN (${eligible}), TRUE))`;
}

export type ArtifactPiiDetail = {
  status?: "pending" | "scanning" | "scanned" | "blocked" | "transformed" | "failed";
  /**
   * Before a terminal success, or on failure, the value is the planned
   * (queued) mode. After a terminal success, it is the mode that the scan
   * applied.
   */
  modeApplied?: "off" | "detect" | "block" | "transform";
  /** The PII settings revision that the scan read. Queued, synchronous upload, and chat prompt scans set it. */
  policyRevision?: number;
  scanRunId?: string;
  summaryText?: string;
  findingsCount?: number;
  blockReason?: string;
  /** The scan did not read all of the file's page images (a PDF). See the shared `ArtifactPiiDetailSchema`. */
  imagesNotScanned?: boolean;
  /** Set when OCR ran on a PDF. Only `complete` covers the page images. */
  imageScan?: "complete" | "partial" | "failed";
  imagePagesScanned?: number;
  imagePageCount?: number;
};

// Each PII detail write states the coverage of its own scan, so a write
// removes the coverage of an earlier scan before it merges.
const PII_COVERAGE_KEYS = ["imagesNotScanned", "imageScan", "imagePagesScanned", "imagePageCount"] as const;

export type ArtifactDetail = {
  pii?: ArtifactPiiDetail;
  [key: string]: unknown;
};

export type ArtifactRecord = {
  id: number;
  artifactId: string;
  sessionId: string;
  userId: string;
  artifactType: "upload" | "derived" | "generated";
  sourceArtifactId: string | null;
  artifactName: string;
  tags: string[];
  description: string;
  mimeType: string;
  storageBackend: "local" | "bucket";
  storageKey: string;
  fileSizeBytes: number;
  checksumSha256: string;
  status: "pending" | "processing" | "ready" | "failed" | "deleted";
  createdByType: "user" | "tool" | "job" | "system";
  createdByRef: string | null;
  detail: ArtifactDetail;
  createdAt: string;
  updatedAt: string;
};

export type ArtifactDownloadTokenRecord = {
  token: string;
  tenantId: string;
  artifactId: string;
  sessionId: string;
  userId: string;
  /** Admin who minted the token for the owner; null when the user minted it. */
  issuedByUserId: string | null;
  /** The project of the file's session when the row was read. Null for a personal chat. */
  projectId: string | null;
  storageBackend: "local" | "bucket";
  storageKey: string;
  fileName: string;
  contentType: string;
  expiresAt: string;
  createdAt: string;
};

function mapArtifact(row: Record<string, unknown>): ArtifactRecord {
  return {
    id: Number(row.id),
    artifactId: String(row.artifact_id),
    sessionId: String(row.session_id),
    userId: String(row.user_id),
    artifactType:
      row.artifact_type === "derived" || row.artifact_type === "generated"
        ? row.artifact_type
        : "upload",
    sourceArtifactId: row.source_artifact_id ? String(row.source_artifact_id) : null,
    artifactName: String(row.artifact_name),
    tags: (row.tags ?? []) as string[],
    description: String(row.description ?? ""),
    mimeType: String(row.mime_type),
    storageBackend: row.storage_backend === "bucket" ? "bucket" : "local",
    storageKey: String(row.storage_key),
    fileSizeBytes: Number(row.file_size_bytes ?? 0),
    checksumSha256: String(row.checksum_sha256 ?? ""),
    status:
      row.status === "processing" ||
      row.status === "ready" ||
      row.status === "failed" ||
      row.status === "deleted"
        ? row.status
        : "pending",
    createdByType:
      row.created_by_type === "tool" ||
      row.created_by_type === "job" ||
      row.created_by_type === "system"
        ? row.created_by_type
        : "user",
    createdByRef: row.created_by_ref ? String(row.created_by_ref) : null,
    detail:
      row.detail_json && typeof row.detail_json === "object"
        ? (row.detail_json as ArtifactDetail)
        : {},
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at)
  };
}

const ARTIFACT_COLUMN_NAMES = [
  "id", "artifact_id", "session_id", "user_id", "artifact_type", "source_artifact_id",
  "artifact_name", "tags", "description", "mime_type", "storage_backend", "storage_key", "file_size_bytes",
  "checksum_sha256", "status", "created_by_type", "created_by_ref", "detail_json",
  "created_at", "updated_at"
];
const ARTIFACT_COLUMNS = ARTIFACT_COLUMN_NAMES.join(", ");

function readerArtifactColumns(alias: string, user: string): string {
  return ARTIFACT_COLUMN_NAMES.map(column => {
    if (column !== "source_artifact_id") return `${alias}.${column}`;
    return `(SELECT source.artifact_id FROM artifacts source
      WHERE source.tenant_id = ${alias}.tenant_id AND source.artifact_id = ${alias}.source_artifact_id
        AND source.status <> 'deleted' AND ${artifactReadAccessSql("source", user)}) AS source_artifact_id`;
  }).join(", ");
}

// Columns projected by the insert, peek and consume download-token queries.
// The token row is aliased `download`.
const DOWNLOAD_TOKEN_COLUMNS = `
  download.token,
  download.tenant_id,
  download.artifact_id,
  download.session_id,
  download.user_id,
  download.issued_by_user_id,
  (SELECT token_project.project_id FROM sessions token_project
    WHERE token_project.tenant_id = download.tenant_id
      AND token_project.session_id = download.session_id) AS project_id,
  download.storage_backend,
  download.storage_key,
  download.file_name,
  download.content_type,
  download.expires_at,
  download.created_at
`.trim();

// Identity + artifact-state gating shared by peek and consume so the two
// paths can never diverge. Placeholder: $1 token. Deliberately does NOT filter
// on `expires_at` — expiry is surfaced to the caller as a distinct 410 rather
// than collapsed into a 404, and an expired token must never be consumed (so
// the 410 stays repeatable).
//
// The token is the credential: GET /downloads/:token is fetched by browser
// navigations and <img> tags, which cannot send the Bearer header. Identity
// comes from the token row, so the gate repeats what the auth hook would
// check: the holder must still be a tenant member. That is the token user,
// or for an admin-minted token the issuing admin, who must still be an owner
// or admin.
//
// A member's token also needs the token user's current read access to the
// session. An admin-minted token does not: an owner or admin reads the files
// of each session of the tenant, personal or project, also in Trash
// (docs/architecture/auth.md, "Admin access to session content"). The role
// check above is its access check, and the session must still be in the
// token's tenant.
//
// The artifact must also be download-eligible NOW, not only when the token was
// minted: a PII block that lands after issuance denies an outstanding token.
const DOWNLOAD_TOKEN_GATING = `
  download.token = $1
  AND EXISTS (SELECT 1 FROM tenant_memberships holder
    WHERE holder.tenant_id = download.tenant_id
      AND holder.user_id = COALESCE(download.issued_by_user_id, download.user_id)
      AND (download.issued_by_user_id IS NULL OR holder.role IN ('owner', 'admin')))
  AND EXISTS (SELECT 1 FROM sessions token_session
    WHERE token_session.tenant_id = artifact.tenant_id
      AND token_session.session_id = artifact.session_id
      AND CASE
        WHEN download.issued_by_user_id IS NOT NULL THEN TRUE
        WHEN token_session.project_id IS NULL THEN token_session.user_id = download.user_id
        ELSE ${sessionReadAccessSql("token_session", "download.user_id")}
      END)
  AND download.consumed_at IS NULL
  AND artifact.tenant_id   = download.tenant_id
  AND artifact.artifact_id = download.artifact_id
  AND artifact.session_id  = download.session_id
  AND artifact.storage_key = download.storage_key
  AND artifact.storage_backend = download.storage_backend
  AND ${artifactPiiEligibleSql("artifact")}
`.trim();

function mapDownloadToken(row: Record<string, unknown>): ArtifactDownloadTokenRecord {
  return {
    token: String(row.token),
    tenantId: String(row.tenant_id),
    artifactId: String(row.artifact_id),
    sessionId: String(row.session_id),
    userId: String(row.user_id),
    issuedByUserId: row.issued_by_user_id ? String(row.issued_by_user_id) : null,
    projectId: row.project_id ? String(row.project_id) : null,
    storageBackend: row.storage_backend === "bucket" ? "bucket" : "local",
    storageKey: String(row.storage_key),
    fileName: String(row.file_name),
    contentType: String(row.content_type),
    expiresAt: isoTimestamp(row.expires_at),
    createdAt: isoTimestamp(row.created_at)
  };
}

export type ArtifactSortKey =
  | "created_desc"
  | "created_asc"
  | "name_asc"
  | "name_desc"
  | "size_desc"
  | "size_asc";

export type ArtifactMimeClass = "image" | "pdf" | "text" | "code" | "other";

export type ArtifactListOptions = {
  q?: string;
  tag?: string;
  artifactType?: ("upload" | "generated")[];
  status?: ("pending" | "processing" | "ready" | "failed")[];
  mimeClass?: ArtifactMimeClass[];
  sort?: ArtifactSortKey;
  limit?: number;
  cursor?: string;
};

/** The admin index adds one filter: the member who owns the files. */
export type AdminArtifactListOptions = ArtifactListOptions & { userId?: string };

/** One file of the admin index, with the names that an admin reads. */
export type AdminArtifactIndexRecord = {
  artifact: ArtifactRecord;
  userEmail: string | null;
  sessionName: string;
  /** The project of the file's session. Null for a personal chat. */
  projectId: string | null;
  projectName: string | null;
};

export class ArtifactCursorError extends Error {
  constructor(public readonly reason: "malformed_cursor" | "cursor_sort_filter_mismatch") {
    super(reason);
    this.name = "ArtifactCursorError";
  }
}

type ArtifactCursor = { k: string | number; id: number; sort: ArtifactSortKey; fv: string };

// Per-sort SQL: which column the keyset seeks on, the tuple comparator, the
// full ORDER BY (column then id, same direction, total order), and how the
// bound key param is cast so the row-tuple comparison is type-correct.
const ARTIFACT_SORT_ORDER: Record<
  ArtifactSortKey,
  { column: string; comparator: "<" | ">"; orderBy: string; castKey: (param: string) => string }
> = {
  created_desc: {
    column: "created_at",
    comparator: "<",
    orderBy: "created_at DESC, id DESC",
    castKey: (p) => `${p}::timestamptz`
  },
  created_asc: {
    column: "created_at",
    comparator: ">",
    orderBy: "created_at ASC, id ASC",
    castKey: (p) => `${p}::timestamptz`
  },
  name_asc: {
    column: "artifact_name",
    comparator: ">",
    orderBy: "artifact_name ASC, id ASC",
    castKey: (p) => `${p}::text`
  },
  name_desc: {
    column: "artifact_name",
    comparator: "<",
    orderBy: "artifact_name DESC, id DESC",
    castKey: (p) => `${p}::text`
  },
  size_desc: {
    column: "file_size_bytes",
    comparator: "<",
    orderBy: "file_size_bytes DESC, id DESC",
    castKey: (p) => `${p}::bigint`
  },
  size_asc: {
    column: "file_size_bytes",
    comparator: ">",
    orderBy: "file_size_bytes ASC, id ASC",
    castKey: (p) => `${p}::bigint`
  }
};

// The created_* sorts seek on the microsecond text of created_at
// (`cursor_created_at`, written by `utcMicrosText`). ArtifactRecord.createdAt
// is an ISO string with milliseconds only, so rows that differ by microseconds
// would be skipped or repeated between pages.
function cursorKeyForRow(sort: ArtifactSortKey, row: ArtifactRecord, cursorCreatedAt: unknown): string | number {
  switch (sort) {
    case "created_desc":
    case "created_asc":
      return String(cursorCreatedAt);
    case "name_asc":
    case "name_desc":
      return row.artifactName;
    case "size_desc":
    case "size_asc":
      return row.fileSizeBytes;
  }
}

function encodeArtifactCursor(cursor: ArtifactCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

// Before the cursor held `utcMicrosText`, it held `created_at::text`: the time
// in the time zone of the database session, without the zeros at the end of
// the fraction (`2026-12-06 17:15:30.4+00`, `2026-12-06 22:45:30.4+05:30`). A
// list that a browser loaded before that change still sends such a cursor for
// its next page.
const LEGACY_CREATED_AT_TEXT = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?([+-])(\d{2})(?::(\d{2}))?$/;

/** The time of a cursor in the format of `utcMicrosText`, or null. */
function cursorCreatedAtText(k: string): string | null {
  const legacy = LEGACY_CREATED_AT_TEXT.exec(k);
  if (!legacy) return isUtcMicrosText(k) ? k : null;

  const [, date, time, fraction = "", sign, hours, minutes = "00"] = legacy;
  const micros = fraction.padEnd(6, "0");
  // The local time must be a real time before the offset moves it to UTC.
  const local = `${date}T${time}.${micros}Z`;
  if (!isUtcMicrosText(local)) return null;
  const offsetMinutes = (sign === "-" ? -1 : 1) * (Number(hours) * 60 + Number(minutes));
  const utc = new Date(Date.parse(`${date}T${time}Z`) - offsetMinutes * 60_000);
  if (Number.isNaN(utc.getTime())) return null;
  const text = `${utc.toISOString().slice(0, 19)}.${micros}Z`;
  return isUtcMicrosText(text) ? text : null;
}

/**
 * The key `k` of a cursor as the query takes it, or null. A cursor is client
 * input and the key goes into a cast (`ARTIFACT_SORT_ORDER.castKey`). A value
 * that PostgreSQL refuses there would fail the query with a 500, so this
 * accepts only the forms that `cursorKeyForRow` writes or wrote.
 */
function cursorKeyForSort(sort: ArtifactSortKey, k: unknown): string | number | null {
  switch (sort) {
    case "created_desc":
    case "created_asc":
      return typeof k === "string" ? cursorCreatedAtText(k) : null;
    case "size_desc":
    case "size_asc":
      return isCursorInteger(k) ? k : null;
    case "name_asc":
    case "name_desc":
      // PostgreSQL text cannot hold the NUL character.
      return typeof k === "string" && !k.includes("\u0000") ? k : null;
  }
}

// `::bigint` refuses the text of a larger number (`1e+30`). A safe integer
// has plain digits as its text.
function isCursorInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function decodeArtifactCursor(raw: string): ArtifactCursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    const c = parsed as Record<string, unknown>;
    if (
      !isCursorInteger(c.id) ||
      typeof c.sort !== "string" ||
      typeof c.fv !== "string" ||
      !Object.hasOwn(ARTIFACT_SORT_ORDER, c.sort)
    ) {
      return null;
    }
    const sort = c.sort as ArtifactSortKey;
    const k = cursorKeyForSort(sort, c.k);
    if (k === null) {
      return null;
    }
    return { k, id: c.id, sort, fv: c.fv };
  } catch {
    return null;
  }
}

// Stable fingerprint of the FILTER set (not sort/limit/cursor). A cursor is
// only valid against the same filters that produced it; this binds them.
// `scope` adds the filters of one list (the admin index), so a cursor of one
// list does not page another.
function computeFilterFingerprint(opts: ArtifactListOptions, scope: Record<string, string | null> = {}): string {
  const norm = {
    q: opts.q ?? null,
    tag: opts.tag,
    type: opts.artifactType ? [...opts.artifactType].sort() : null,
    status: opts.status ? [...opts.status].sort() : null,
    mimeClass: opts.mimeClass ? [...opts.mimeClass].sort() : null,
    ...scope
  };
  return Buffer.from(JSON.stringify(norm), "utf8").toString("base64url");
}

// SQL clauses for one mime class. MUST mirror classifyMimeClass() in
// @cogniplane/shared-types exactly: code = an explicit allowlist; text =
// any other text/*; other = none of the known classes. Pushes bound params
// onto `values` and returns the OR-able clause fragments.
const CODE_MIME_TYPES = [
  "application/json",
  "text/javascript",
  "text/x-python",
  "text/x-typescript",
  "application/x-sh",
  "text/html"
];

export function mimeClassSqlClauses(cls: ArtifactMimeClass, values: unknown[]): string[] {
  switch (cls) {
    case "image":
      return ["mime_type ILIKE 'image/%'"];
    case "pdf":
      return ["mime_type = 'application/pdf'"];
    case "code": {
      values.push(CODE_MIME_TYPES);
      return [`mime_type = ANY($${values.length}::text[])`];
    }
    case "text": {
      // text/* that is NOT one of the code allowlist entries.
      values.push(CODE_MIME_TYPES);
      return [`(mime_type ILIKE 'text/%' AND mime_type <> ALL($${values.length}::text[]))`];
    }
    case "other": {
      // Anything that is not image/*, not pdf, and not text/* (code is a
      // subset of text/* or the json/sh extras, all caught below).
      values.push([...CODE_MIME_TYPES]);
      return [
        `(mime_type NOT ILIKE 'image/%' AND mime_type <> 'application/pdf' ` +
          `AND mime_type NOT ILIKE 'text/%' AND mime_type <> ALL($${values.length}::text[]))`
      ];
    }
  }
}

/**
 * One keyset page of an artifact list (NOT offset, so deep pages stay cheap).
 * The caller gives the columns and its access conditions with their values.
 * This adds the list filters, the keyset predicate and the order. Every name
 * without an alias is a column of `artifacts`, the only table in FROM, so a
 * caller reads other tables in subqueries.
 *
 * Throws `ArtifactCursorError` before any database call.
 */
function artifactPageQuery(opts: ArtifactListOptions, scope: {
  columns: string;
  values: unknown[];
  conditions: string[];
  filterFingerprint: string;
}) {
  const limit = Math.min(100, Math.max(1, opts.limit ?? 50));
  const sort: ArtifactSortKey = opts.sort ?? "created_desc";
  const { filterFingerprint } = scope;

  const cursor = opts.cursor ? decodeArtifactCursor(opts.cursor) : null;
  if (opts.cursor && !cursor) {
    throw new ArtifactCursorError("malformed_cursor");
  }
  if (cursor && (cursor.sort !== sort || cursor.fv !== filterFingerprint)) {
    // A cursor minted under a different sort/filter set must not silently
    // page a mismatched query — the keyset predicate would be meaningless.
    throw new ArtifactCursorError("cursor_sort_filter_mismatch");
  }

  const values: unknown[] = [...scope.values];
  // The library shows derived records through Related files.
  const conditions: string[] = [...scope.conditions, "status <> 'deleted'", "artifact_type <> 'derived'"];

  if (opts.q) {
    values.push(`%${escapeLikePattern(opts.q)}%`);
    conditions.push(`(artifact_name ILIKE $${values.length} OR description ILIKE $${values.length})`);
  }
  if (opts.tag) {
    values.push(opts.tag);
    conditions.push(`$${values.length} = ANY(tags)`);
  }
  if (opts.artifactType && opts.artifactType.length > 0) {
    values.push(opts.artifactType);
    conditions.push(`artifact_type = ANY($${values.length}::text[])`);
  }
  if (opts.status && opts.status.length > 0) {
    values.push(opts.status);
    conditions.push(`status = ANY($${values.length}::text[])`);
  }
  if (opts.mimeClass && opts.mimeClass.length > 0) {
    const clauses: string[] = [];
    for (const cls of opts.mimeClass) {
      clauses.push(...mimeClassSqlClauses(cls, values));
    }
    if (clauses.length > 0) {
      conditions.push(`(${clauses.join(" OR ")})`);
    }
  }

  const order = ARTIFACT_SORT_ORDER[sort];
  if (cursor) {
    // Keyset predicate: (sortCol, id) <comparator> (cursorKey, cursorId).
    // The row tuple comparison gives a clean, index-friendly seek.
    values.push(cursor.k, cursor.id);
    const keyParam = `$${values.length - 1}`;
    const idParam = `$${values.length}`;
    conditions.push(
      `(${order.column}, id) ${order.comparator} (${order.castKey(keyParam)}, ${idParam}::bigint)`
    );
  }

  return {
    text: `
          SELECT ${scope.columns}, ${utcMicrosText("created_at")} AS cursor_created_at
          FROM artifacts
          WHERE ${conditions.join(" AND ")}
          ORDER BY ${order.orderBy}
          LIMIT $${values.length + 1}
        `,
    values: [...values, limit + 1],
    /** The rows of the page (the extra row removed), mapped, and the cursor of the next page. */
    page(rows: Record<string, unknown>[]) {
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const items = pageRows.map(mapArtifact);
      const last = items[items.length - 1];
      const nextCursor =
        hasMore && last
          ? encodeArtifactCursor({
              k: cursorKeyForRow(sort, last, pageRows[pageRows.length - 1]!.cursor_created_at),
              id: last.id,
              sort,
              fv: filterFingerprint
            })
          : null;
      return { rows: pageRows, items, nextCursor };
    }
  };
}

export class ArtifactStore {
  constructor(
    private readonly db: Pool,
    private readonly privilegedDb: Pool = db
  ) {}

  async create(input: {
    tenantId: string;
    artifactType: ArtifactRecord["artifactType"];
    sessionId: string;
    userId: string;
    sourceArtifactId?: string | null;
    artifactName: string;
    tags?: string[];
    description?: string;
    mimeType: string;
    storageBackend: ArtifactRecord["storageBackend"];
    storageKey: string;
    fileSizeBytes: number;
    checksumSha256: string;
    status: ArtifactRecord["status"];
    createdByType: ArtifactRecord["createdByType"];
    createdByRef?: string | null;
    detail?: ArtifactDetail;
  }): Promise<ArtifactRecord> {
    return withTenantScope(this.db, input.tenantId, client => this.insert(client, input));
  }

  /**
   * Create an artifact produced by an active runtime turn. Unlike the generic
   * fixture/import path above, tool output must re-check session upload access
   * while holding the session/project locks so a revocation cannot race the
   * insert after runtime admission has already succeeded.
   */
  async createGenerated(input: Parameters<ArtifactStore["create"]>[0],
    audit: (artifact: ArtifactRecord) => AuditEventInput): Promise<ArtifactRecord> {
    return withStoredFileTransaction(this.db, input.tenantId, async client => {
      await requireSessionUploadAccess(client, input, true);
      const artifact = await this.insert(client, input);
      // The event commits with the row. When it fails, no row commits, so the
      // caller can delete the stored bytes.
      await AuditEventStore.createInTransaction(client, audit(artifact));
      return artifact;
    });
  }

  /**
   * Create an upload and write its audit event in one transaction, under the
   * session/project lock of the access check. When the event cannot be
   * written, no row commits, so the caller can delete the stored bytes.
   *
   * `awaitingScan` (the default) creates the row `pending` with the
   * `awaitingUploadScan` marker; the PII verdict makes it `ready` or `failed`.
   * When no scan applies, the row is `ready` at once, so no later write can
   * leave it pending.
   */
  async createUpload(
    input: Omit<Parameters<ArtifactStore["create"]>[0], "artifactType" | "createdByType" | "status"> & {
      expectedProjectId: string | null;
      createdByType?: ArtifactRecord["createdByType"];
      awaitingScan?: boolean;
    },
    audit: (artifact: ArtifactRecord) => AuditEventInput,
  ): Promise<ArtifactRecord> {
    const { awaitingScan = true, ...row } = input;
    return withStoredFileTransaction(this.db, input.tenantId, async client => {
      const projectId = await requireSessionUploadAccess(client, row, true);
      if (projectId !== row.expectedProjectId) throw new SessionUploadAccessError("session_changed", 409);
      const artifact = await this.insert(client, {
        ...row, artifactType: "upload", createdByType: row.createdByType ?? "user",
        status: awaitingScan ? "pending" : "ready",
        detail: awaitingScan ? { ...row.detail, [UPLOAD_SCAN_PENDING_KEY]: true } : row.detail,
      }, true);
      await AuditEventStore.createInTransaction(client, audit(artifact));
      return artifact;
    });
  }

  private async insert(
    client: PoolClient,
    input: Parameters<ArtifactStore["create"]>[0],
    upload = false,
  ): Promise<ArtifactRecord> {
    const artifactId = uuidv7();
    const { tags, description } = parseArtifactMetadata(input);
    const insertedArtifact = await client.query(
      `
        INSERT INTO artifacts (
          artifact_id,
          tenant_id,
          session_id,
          user_id,
          artifact_type,
          source_artifact_id,
          artifact_name,
          mime_type,
          storage_backend,
          storage_key,
          file_size_bytes,
          checksum_sha256,
          status,
          created_by_type,
          created_by_ref,
          detail_json,
          tags,
          description
        )
        SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17, $18
        ${upload ? `WHERE EXISTS (SELECT 1 FROM sessions s
          WHERE s.tenant_id=$2 AND s.session_id=$3 AND ${sessionUploadAccessSql("s", "$4")})` : ""}
        RETURNING ${ARTIFACT_COLUMNS}
      `,
      [
        artifactId,
        input.tenantId,
        input.sessionId,
        input.userId,
        input.artifactType,
        input.sourceArtifactId ?? null,
        input.artifactName,
        input.mimeType,
        input.storageBackend,
        input.storageKey,
        input.fileSizeBytes,
        input.checksumSha256,
        input.status,
        input.createdByType,
        input.createdByRef ?? null,
        JSON.stringify(input.detail ?? {}),
        tags ?? [],
        description ?? ""
      ]
    );
    if (!insertedArtifact.rows[0]) throw new SessionUploadAccessError();
    // A new file in a project session is project activity (the project list
    // sorts by it, `services/project-store.ts`). NOW() is the `created_at` of
    // the row above: both use the transaction time. `createUpload` and
    // `createGenerated` already lock this project row (FOR UPDATE), so this
    // write waits for no other lock in those paths. `create` takes no project
    // lock first: the INSERT locks the session (foreign key), then this write
    // locks the project, the reverse of the order elsewhere. Only tests and
    // fixtures call `create`; a production path must lock the project first.
    await client.query(
      `UPDATE projects p SET artifact_activity_at = NOW()
       FROM sessions s
       WHERE s.tenant_id = $1 AND s.session_id = $2
         AND p.tenant_id = s.tenant_id AND p.project_id = s.project_id
         AND (p.artifact_activity_at IS NULL OR p.artifact_activity_at < NOW())`,
      [input.tenantId, input.sessionId]
    );
    return mapArtifact(insertedArtifact.rows[0]);
  }

  async listByProject(tenantId: string, userId: string, projectId: string): Promise<ArtifactRecord[]> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const rows = await client.query(`SELECT ${readerArtifactColumns("a", "$2")} FROM artifacts a
        JOIN sessions s ON s.tenant_id = a.tenant_id AND s.session_id = a.session_id
        WHERE a.tenant_id = $1 AND ${sessionReadAccessSql("s", "$2")} AND s.project_id = $3
          AND a.status <> 'deleted' AND a.artifact_type <> 'derived'
        ORDER BY a.created_at DESC, a.id DESC`, [tenantId, userId, projectId]);
      return rows.rows.map(mapArtifact);
    });
  }

  async listBySession(tenantId: string, sessionId: string, userId: string): Promise<ArtifactRecord[]> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const artifactRows = await client.query(
        `
          SELECT ${readerArtifactColumns("artifacts", "$3")}
          FROM artifacts
          WHERE tenant_id = $1 AND session_id = $2 AND ${sessionContentReadAccessSql("artifacts", "$3")} AND status <> 'deleted'
          ORDER BY created_at ASC, id ASC
        `,
        [tenantId, sessionId, userId]
      );
      return artifactRows.rows.map(mapArtifact);
    });
  }

  // Cross-session, single-user artifact listing for the artifact browser.
  // User isolation is by the explicit `user_id = $2` predicate — RLS here is
  // tenant-only.
  async listForUser(
    tenantId: string,
    userId: string,
    opts: ArtifactListOptions
  ): Promise<{ items: ArtifactRecord[]; nextCursor: string | null }> {
    const query = artifactPageQuery(opts, {
      columns: readerArtifactColumns("artifacts", "$2"),
      values: [tenantId, userId],
      conditions: ["tenant_id = $1", "user_id = $2", artifactReadAccessSql("artifacts", "$2")],
      filterFingerprint: computeFilterFingerprint(opts)
    });

    return withTenantScope(this.db, tenantId, async (client) => {
      const rows = await client.query(query.text, query.values);
      const { items, nextCursor } = query.page(rows.rows);
      return { items, nextCursor };
    });
  }

  /**
   * Tenant-wide listing for the admin index: the files of every session of
   * the tenant, personal and project, with the filters and keyset pages of
   * `listForUser`. The caller must be an owner or admin (`withAdmin`); this
   * method checks no role and no project role. The tenant is the caller's
   * own: a cursor holds a position only, never a tenant or a member, and the
   * tenant predicate and RLS apply to every page.
   *
   * A row of a project session names its project. Deleted files and derived records are not listed. Files that cannot be
   * downloaded (pending, processing, failed, held by a PII verdict) are
   * listed with their state.
   */
  async listForAdmin(
    tenantId: string,
    opts: AdminArtifactListOptions
  ): Promise<{ items: AdminArtifactIndexRecord[]; nextCursor: string | null }> {
    const values: unknown[] = [tenantId];
    // The tenant is the scope. No session condition: the admin download route
    // and the token gate accept each file that this list shows.
    const conditions = ["tenant_id = $1"];
    if (opts.userId) {
      values.push(opts.userId);
      conditions.push(`user_id = $${values.length}`);
    }
    const query = artifactPageQuery(opts, {
      columns: `${ARTIFACT_COLUMNS},
            (SELECT owner.email FROM users owner WHERE owner.user_id = artifacts.user_id) AS user_email,
            (SELECT named_session.session_name FROM sessions named_session
              WHERE named_session.tenant_id = artifacts.tenant_id
                AND named_session.session_id = artifacts.session_id) AS session_name,
            (SELECT project_session.project_id FROM sessions project_session
              WHERE project_session.tenant_id = artifacts.tenant_id
                AND project_session.session_id = artifacts.session_id) AS session_project_id,
            (SELECT file_project.name FROM sessions project_session
              JOIN projects file_project
                ON file_project.tenant_id = project_session.tenant_id
               AND file_project.project_id = project_session.project_id
              WHERE project_session.tenant_id = artifacts.tenant_id
                AND project_session.session_id = artifacts.session_id) AS session_project_name`,
      values,
      conditions,
      filterFingerprint: computeFilterFingerprint(opts, { list: "admin", userId: opts.userId ?? null })
    });

    return withAdminAggregateScope(this.db, tenantId, async (client) => {
      const result = await client.query(query.text, query.values);
      const { rows, items, nextCursor } = query.page(result.rows);
      return {
        items: items.map((artifact, index) => ({
          artifact,
          userEmail: rows[index]!.user_email == null ? null : String(rows[index]!.user_email),
          sessionName: String(rows[index]!.session_name ?? ""),
          projectId: rows[index]!.session_project_id == null ? null : String(rows[index]!.session_project_id),
          projectName:
            rows[index]!.session_project_name == null ? null : String(rows[index]!.session_project_name)
        })),
        nextCursor
      };
    });
  }

  async getRelationships(
    tenantId: string, artifactId: string, userId: string, cursor?: string
  ): Promise<ArtifactRelationshipsResponse | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      // All three lookups see the same access rules and database snapshot.
      // Each click follows one link, so even a cycle needs no recursive query.
      const result = await client.query<Omit<ArtifactRelationshipsResponse, "nextCursor">>(
        `WITH readable AS NOT MATERIALIZED (
           SELECT a.* FROM artifacts a
           WHERE a.tenant_id = $1 AND a.status <> 'deleted' AND ${artifactReadAccessSql("a", "$3")}
         )
         SELECT json_build_object(
                  'artifactId', current.artifact_id, 'artifactName', current.artifact_name,
                  'mimeType', current.mime_type, 'fileSizeBytes', current.file_size_bytes,
                  'canReadContent', ${artifactPiiEligibleSql("current")}
                ) AS artifact,
                CASE WHEN source.artifact_id IS NOT NULL THEN json_build_object(
                  'artifactId', source.artifact_id, 'artifactName', source.artifact_name
                ) END AS source,
                ARRAY(
                  SELECT json_build_object('artifactId', child.artifact_id, 'artifactName', child.artifact_name)
                  FROM readable child
                  WHERE child.source_artifact_id = current.artifact_id AND child.artifact_id <> current.artifact_id
                    AND child.artifact_id > $4
                  ORDER BY child.artifact_id LIMIT $5
                ) AS derived
         FROM readable current
         LEFT JOIN readable source ON source.artifact_id = current.source_artifact_id
           AND source.artifact_id <> current.artifact_id
         WHERE current.artifact_id = $2`,
        [tenantId, artifactId, userId, cursor ?? "", ARTIFACT_RELATIONSHIPS_PAGE_SIZE + 1]
      );
      const row = result.rows[0];
      if (!row) return null;
      const derived = row.derived.slice(0, ARTIFACT_RELATIONSHIPS_PAGE_SIZE);
      const nextCursor = row.derived.length > derived.length ? derived[derived.length - 1]!.artifactId : null;
      return { artifact: row.artifact, source: row.source, derived, nextCursor };
    });
  }

  async getReadable(tenantId: string, artifactId: string, userId: string): Promise<ArtifactRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const result = await client.query(
        `SELECT ${ARTIFACT_COLUMNS} FROM artifacts
         WHERE tenant_id = $1 AND artifact_id = $2 AND status <> 'deleted'
           AND ${artifactReadAccessSql("artifacts", "$3")}`,
        [tenantId, artifactId, userId]
      );
      return result.rows[0] ? mapArtifact(result.rows[0]) : null;
    });
  }

  async deleteOwned(tenantId: string, artifactId: string, userId: string): Promise<"deleted" | "busy" | "unavailable"> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const values = [tenantId, artifactId, userId];
      const member = await client.query(
        "SELECT user_id FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2 FOR SHARE", [tenantId, userId]);
      if (!member.rowCount) return "unavailable";
      const owner = await client.query<{ session_id: string }>(
        `SELECT session_id FROM artifacts WHERE tenant_id=$1 AND artifact_id=$2
           AND user_id=$3 AND artifact_type IN ('upload', 'generated')`, values);
      const sessionId = owner.rows[0]?.session_id;
      if (!sessionId) return "unavailable";
      await requireSessionUploadAccess(client, { tenantId, sessionId, userId }, true);

      const current = await client.query<{ status: ArtifactRecord["status"] }>(
        `SELECT status FROM artifacts
         WHERE tenant_id=$1 AND artifact_id=$2 AND user_id=$3 AND session_id=$4
           AND artifact_type IN ('upload', 'generated') FOR UPDATE`, [...values, sessionId]);
      const row = current.rows[0];
      if (!row) return "unavailable";
      if (row.status === "deleted") return "deleted";
      if (row.status !== "ready" && row.status !== "failed") return "busy";

      await client.query(
        `WITH RECURSIVE family(artifact_id) AS (
           SELECT $2::text
           UNION
           SELECT a.artifact_id FROM artifacts a JOIN family ON a.source_artifact_id=family.artifact_id
           WHERE a.tenant_id=$1 AND a.session_id=$3 AND a.artifact_type='derived'
         ), removed AS (
           UPDATE artifacts SET status='deleted', updated_at=NOW()
           WHERE tenant_id=$1 AND session_id=$3 AND artifact_id IN (SELECT artifact_id FROM family)
             AND status <> 'deleted'
           RETURNING tenant_id, session_id, storage_key
         )
         INSERT INTO session_storage_gc (tenant_id, session_id, storage_key)
         SELECT tenant_id, session_id, storage_key FROM removed ON CONFLICT DO NOTHING`,
        [tenantId, artifactId, sessionId]);
      await AuditEventStore.createInTransaction(client, {
        tenantId, sessionId, userId, type: "artifact.deleted", payload: { artifactId }
      });
      return "deleted";
    });
  }

  async getOwned(tenantId: string, artifactId: string, userId: string): Promise<ArtifactRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const artifactRows = await client.query(
        `
          SELECT ${ARTIFACT_COLUMNS}
          FROM artifacts
          WHERE tenant_id = $1 AND artifact_id = $2 AND user_id = $3
          LIMIT 1
        `,
        [tenantId, artifactId, userId]
      );
      return artifactRows.rows[0] ? mapArtifact(artifactRows.rows[0]) : null;
    });
  }

  /**
   * Retrieves an artifact by ID within a tenant scope.
   * Intended for background processing paths that already know the tenant.
   */
  async get(tenantId: string, artifactId: string): Promise<ArtifactRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const artifactRows = await client.query(
        `SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE tenant_id = $1 AND artifact_id = $2 LIMIT 1`,
        [tenantId, artifactId]
      );
      return artifactRows.rows[0] ? mapArtifact(artifactRows.rows[0]) : null;
    });
  }

  async findLatestReadableDerived(
    tenantId: string,
    sourceArtifactId: string,
    userId: string
  ): Promise<ArtifactRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const derivedRows = await client.query(
        `
          SELECT ${ARTIFACT_COLUMNS}
          FROM artifacts
          WHERE
            tenant_id = $1
            AND source_artifact_id = $2
            AND ${artifactReadAccessSql("artifacts", "$3")}
            AND ${artifactPiiEligibleSql("artifacts")}
            AND mime_type LIKE 'text/%'
          ORDER BY created_at DESC, id DESC
          LIMIT 1
        `,
        [tenantId, sourceArtifactId, userId]
      );
      return derivedRows.rows[0] ? mapArtifact(derivedRows.rows[0]) : null;
    });
  }

  // Status is the only mutable column here; `detail_json` is owned exclusively
  // by setPiiDetail() (which merges, rather than clobbering, the JSONB).
  async update(
    tenantId: string,
    artifactId: string,
    input: { status: ArtifactRecord["status"] }
  ): Promise<ArtifactRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const updatedArtifact = await client.query(
        `
          UPDATE artifacts
          SET status = $3, updated_at = NOW()
          WHERE tenant_id = $1 AND artifact_id = $2 AND status <> 'deleted'
          RETURNING ${ARTIFACT_COLUMNS}
        `,
        [tenantId, artifactId, input.status]
      );
      return updatedArtifact.rows[0] ? mapArtifact(updatedArtifact.rows[0]) : null;
    });
  }

  async setPiiDetail(
    tenantId: string,
    artifactId: string,
    pii: ArtifactPiiDetail
  ): Promise<void> {
    await withTenantScope(this.db, tenantId, (client) => writeArtifactPiiDetail(client, tenantId, artifactId, pii));
  }

  /**
   * A PII rejection that gives up the stored object (a block, or a permanent
   * scan error), in one tenant transaction:
   *
   * - writes the PII detail, and `status` when given;
   * - marks the row released (`storage_released_at`): the row keeps its
   *   verdict, but it no longer keeps the object
   *   (`storage/storage-references.ts`);
   * - queues the key that the row holds now in `session_storage_gc`, with a
   *   lease for the caller.
   *
   * The caller deletes the object after the commit (`StorageGc`). A failed
   * delete stays queued for the worker. Returns the queued key, or null when
   * the row is gone or deleted (session purge owns its objects).
   */
  async rejectStoredObject(
    tenantId: string,
    artifactId: string,
    input: { pii: ArtifactPiiDetail; status?: "failed" }
  ): Promise<{ sessionId: string; storageKey: string } | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      // Read the key in this transaction, not from a job payload: a change of
      // the row must not queue an object that the row no longer holds.
      const current = await client.query<{ session_id: string; storage_key: string }>(
        `SELECT session_id, storage_key FROM artifacts
         WHERE tenant_id = $1 AND artifact_id = $2 AND status <> 'deleted'
         FOR UPDATE`,
        [tenantId, artifactId]
      );
      const row = current.rows[0];
      if (!row) return null;
      await writeArtifactPiiDetail(client, tenantId, artifactId, input.pii);
      await client.query(
        `UPDATE artifacts
         SET status = COALESCE($3, status),
             storage_released_at = COALESCE(storage_released_at, NOW()),
             updated_at = NOW()
         WHERE tenant_id = $1 AND artifact_id = $2`,
        [tenantId, artifactId, input.status ?? null]
      );
      const released = { sessionId: String(row.session_id), storageKey: String(row.storage_key) };
      await enqueueSessionStorageGc(client, { tenantId, ...released, leased: true });
      return released;
    });
  }

  async createDownloadToken(input: {
    tenantId: string;
    artifactId: string;
    sessionId: string;
    userId: string;
    storageBackend: ArtifactRecord["storageBackend"];
    storageKey: string;
    fileName: string;
    contentType: string;
    ttlMs: number;
  }): Promise<ArtifactDownloadTokenRecord> {
    const token = randomBytes(24).toString("hex");
    return withTenantScope(this.db, input.tenantId, async (client) => {
      const insertedToken = await client.query(
        `
          INSERT INTO artifact_download_tokens AS download (
            token,
            tenant_id,
            artifact_id,
            session_id,
            user_id,
            storage_backend,
            storage_key,
            file_name,
            content_type,
            expires_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW() + ($10::text || ' milliseconds')::interval)
          RETURNING ${DOWNLOAD_TOKEN_COLUMNS}
        `,
        [
          token,
          input.tenantId,
          input.artifactId,
          input.sessionId,
          input.userId,
          input.storageBackend,
          input.storageKey,
          input.fileName,
          input.contentType,
          String(input.ttlMs)
        ]
      );
      return mapDownloadToken(insertedToken.rows[0]);
    });
  }

  // Non-consuming lookup used by GET /downloads/:token to validate the token
  // and open the storage stream BEFORE committing the single-use consume.
  // This keeps a transient storage read failure from permanently burning the
  // token (the consume only happens once the stream is in hand), and lets the
  // route distinguish expired-but-unconsumed (→ 410, repeatable) from
  // not-found (→ 404). Returns null on the same conditions as consume:
  // unknown token, already-consumed, lost session access, or unreadable
  // artifact. Does NOT filter on expiry — an expired token still resolves here
  // so the route can answer 410.
  //
  // A member's project token requires the token user's current access. A
  // token of the /admin/artifacts/:artifactId/download-token route has the
  // artifact owner as the token user and the admin as the issuer; it requires
  // the issuer's current owner or admin role, for a personal and for a
  // project session.
  async peekDownloadToken(input: { token: string }): Promise<ArtifactDownloadTokenRecord | null> {
    const tokenRows = await this.privilegedDb.query(
      `
        SELECT ${DOWNLOAD_TOKEN_COLUMNS}
          FROM artifact_download_tokens AS download
          JOIN artifacts AS artifact
            ON artifact.tenant_id = download.tenant_id
         WHERE ${DOWNLOAD_TOKEN_GATING}
      `,
      [input.token]
    );
    return tokenRows.rows[0] ? mapDownloadToken(tokenRows.rows[0]) : null;
  }

  // Single-use: flips `consumed_at` atomically so a leaked token cannot be
  // replayed for the full TTL. The first call wins and returns the row;
  // subsequent calls match no rows and return null. The `expires_at > NOW()`
  // predicate means an expired token is never consumed — the route surfaces
  // expiry via peek (→ 410) before reaching here.
  //
  // Gating is identical to `peekDownloadToken`, so a refused request never
  // burns the token.
  //
  // The download's audit event, built from the token row by `audit`, commits
  // in the consume's transaction. When the event cannot be written, the token
  // stays unconsumed and the error goes to the caller, which must not send
  // the file. The token's tenant is not known before the lookup, so this runs
  // on the privileged pool; the event takes its tenant from the token row.
  async consumeDownloadToken(input: {
    token: string;
    audit: (token: ArtifactDownloadTokenRecord) => AuditEventInput;
  }): Promise<ArtifactDownloadTokenRecord | null> {
    return withTransaction(this.privilegedDb, async (client) => {
      const tokenRows = await client.query(
        `
          UPDATE artifact_download_tokens AS download
             SET consumed_at = NOW()
            FROM artifacts AS artifact
           WHERE ${DOWNLOAD_TOKEN_GATING}
             AND download.expires_at > NOW()
          RETURNING ${DOWNLOAD_TOKEN_COLUMNS}
        `,
        [input.token]
      );
      if (!tokenRows.rows[0]) return null;
      const token = mapDownloadToken(tokenRows.rows[0]);
      const event = input.audit(token);
      if (event.tenantId !== token.tenantId) throw new Error("A download audit event must name the token's tenant.");
      await AuditEventStore.createInTransaction(client, event);
      return token;
    });
  }
}

/**
 * Merges `pii` into an artifact's PII detail in the caller's tenant
 * transaction. Uploads and project copies opt into pending-until-scanned
 * status, so the verdict and the status change commit together.
 */
export async function writeArtifactPiiDetail(
  client: PoolClient,
  tenantId: string,
  artifactId: string,
  pii: ArtifactPiiDetail
): Promise<void> {
  await client.query(
    `
      UPDATE artifacts
      SET detail_json = jsonb_set(
            COALESCE(detail_json, '{}'::jsonb),
            '{pii}',
            (COALESCE(detail_json->'pii', '{}'::jsonb) - $4::text[]) || $3::jsonb,
            true
          ),
          status = CASE WHEN status = 'pending' AND
            (detail_json ? '${PROJECT_COPY_SOURCE_KEY}' OR detail_json ? '${UPLOAD_SCAN_PENDING_KEY}')
            THEN CASE $3::jsonb->>'status'
              WHEN 'scanned' THEN 'ready' WHEN 'transformed' THEN 'ready'
              WHEN 'blocked' THEN 'failed' WHEN 'failed' THEN 'failed'
              ELSE status END
            ELSE status END,
          updated_at = NOW()
      WHERE tenant_id = $1 AND artifact_id = $2 AND status <> 'deleted'
    `,
    [tenantId, artifactId, JSON.stringify(pii), PII_COVERAGE_KEYS]
  );
}
