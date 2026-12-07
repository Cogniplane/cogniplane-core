import { canBrowseSessionContent } from "../services/session-access.js";
import { Readable } from "node:stream";
import { z } from "zod";
import {
  ArtifactListQuerySchema,
  ArtifactRelationshipsResponseSchema,
  isOfficePreviewMimeType,
  OfficePreviewSchema,
  PdfPreviewInfoSchema
} from "@cogniplane/shared-types";
import { attachmentContentDisposition, validateArtifactFilename } from "../services/artifacts/artifact-filename.js";
import { toArtifactResponse } from "../services/artifacts/artifact-response.js";
import { ArtifactCursorError, isArtifactPiiEligible } from "../services/artifacts/artifact-store.js";
import { ProjectAccessError } from "../services/project-access.js";
import { SessionUploadAccessError } from "../services/session-upload-access.js";
import { UploadAdmission } from "../services/artifacts/upload-admission.js";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { AppDependencies } from "../app-dependencies.js";
import type { SessionStore } from "../services/session-store.js";
import type { ArtifactStore } from "../services/artifacts/artifact-store.js";
import type { ArtifactStorage } from "../services/artifacts/artifact-storage.js";
import type { ArtifactProcessor } from "../services/artifacts/artifact-processor.js";
import type { OfficePreviewer } from "../services/artifacts/office-previewer.js";
import type { PdfPagePreviewer, PdfPreviewContext } from "../services/artifacts/pdf-page-previewer.js";
import type { PiiArtifactScanEnqueuer } from "../services/pii/pii-artifact-scan-enqueuer.js";
import type { RequestLimitsInterface } from "../services/request-limits.js";
import { ensureUser } from "../lib/db.js";
import { apiError, notFoundError, requestError } from "../lib/http-errors.js";
import { isFileTooLargeError } from "../lib/multipart-errors.js";
import { parseRequestInput } from "../lib/route-validation.js";
import { serialize } from "../lib/serialize-response.js";
import { callerClosedSignal } from "../lib/caller-closed-signal.js";
import { consumePdfPagePreview, consumeResourceRead } from "../lib/resource-read-limit.js";
import { artifactIdParams, sessionIdParams } from "../lib/route-schemas.js";
import { ALLOWED_ARTIFACT_MIME_TYPES } from "../lib/allowed-mime-types.js";
import { PERMANENT_PII_ERROR_CODES } from "../services/pii/pii-scan-job-handler.js";
import {
  PDF_PREVIEW_NOT_A_PDF_MESSAGE,
  pdfPageNumberSchema,
  pdfPreviewFailure,
  sendPdfPageImage
} from "./pdf-preview-responses.js";
import { OFFICE_PREVIEW_UNSUPPORTED_MESSAGE, officePreviewFailure } from "./office-preview-responses.js";

const downloadParamsSchema = z.object({
  token: z.string().trim().min(1)
});

const previewPageParams = artifactIdParams.extend({ pageNumber: pdfPageNumberSchema });

const relationshipsQuerySchema = z.object({ cursor: z.string().uuid().optional() });

const uploadFieldsSchema = z.object({
  sessionId: z.string().uuid(),
  name: z.string().trim().min(1).max(255).optional()
});


function getUploadFields(
  file: Awaited<ReturnType<import("fastify").FastifyRequest["file"]>>
): Record<string, string | undefined> {
  const fields = file?.fields ?? {};
  const values: Record<string, string | undefined> = {};

  for (const [key, field] of Object.entries(fields)) {
    const value = Array.isArray(field) ? field[0] : field;
    if (value && "value" in value && typeof value.value === "string") {
      values[key] = value.value;
    }
  }

  return values;
}

function respondArtifactUploadError(reply: FastifyReply, error: unknown) {
  if (isFileTooLargeError(error)) {
    reply.code(413);
    return apiError("artifact_too_large", "This file exceeds the upload size limit.");
  }
  // Busboy gives these malformed-body errors no status code. Classify only
  // its fixed parser messages, so unexpected stream failures remain opaque.
  if (error instanceof Error && (
    error.message === "Unexpected end of multipart data" ||
    error.message === "Multipart: Boundary not found"
  )) {
    reply.code(400);
    return apiError("invalid_multipart", "The multipart upload is malformed.");
  }
  throw error;
}

export function buildArtifactRouteStores(deps: AppDependencies) {
  return {
    sessions: deps.sessions,
    artifacts: deps.artifacts,
    storage: deps.artifactStorage,
    processor: deps.artifactProcessor,
    pdfPages: deps.pdfPagePreviewer,
    office: deps.officePreviewer,
    piiScanEnqueuer: deps.piiScanEnqueuer,
    limits: deps.limits
  };
}

export type ArtifactRouteStores = {
  sessions: Pick<SessionStore, "requireUploadAccess" | "getReadable">;
  artifacts: Pick<
    ArtifactStore,
    | "deleteOwned"
    | "listForUser"
    | "getRelationships"
    | "listBySession"
    | "createUpload"
    | "update"
    | "getReadable"
    | "createDownloadToken"
    | "peekDownloadToken"
    | "consumeDownloadToken"
  >;
  storage: Pick<ArtifactStorage, "put" | "openReadStream" | "delete">;
  processor: Pick<ArtifactProcessor, "extractArtifactText">;
  pdfPages: Pick<PdfPagePreviewer, "getInfo" | "renderPage">;
  office: Pick<OfficePreviewer, "preview">;
  piiScanEnqueuer: Pick<PiiArtifactScanEnqueuer, "plan" | "enqueue">;
  limits: Pick<RequestLimitsInterface, "consumeRateLimit">;
};

export async function registerArtifactRoutes(
  app: FastifyInstance,
  stores: ArtifactRouteStores
): Promise<void> {
  const admission = new UploadAdmission({ ...stores, logger: app.log });

  // Cross-session artifact browser for the authenticated user. Read-only,
  // no role gate (own artifacts only); user isolation lives in the store's
  // `user_id` predicate. Keyset-paginated via an opaque `cursor`.
  app.get("/artifacts", async (request, reply) => {
    const queryResult = parseRequestInput(reply, ArtifactListQuerySchema, request.query);
    if (!queryResult.ok) {
      return queryResult.response;
    }

    const { userId, tenantId } = request.auth;
    const query = queryResult.value;

    try {
      const { items, nextCursor } = await stores.artifacts.listForUser(tenantId, userId, {
        q: query.q,
        tag: query.tag,
        artifactType: query.type,
        status: query.status,
        mimeClass: query.mimeClass,
        sort: query.sort,
        limit: query.limit,
        cursor: query.cursor
      });
      return { items: items.map(toArtifactResponse), nextCursor };
    } catch (error) {
      if (error instanceof ArtifactCursorError) {
        reply.code(400);
        return apiError(error.reason, "Invalid pagination cursor for the requested sort/filter.");
      }
      throw error;
    }
  });

  app.get("/artifacts/:artifactId/relationships", async (request, reply) => {
    const params = parseRequestInput(reply, artifactIdParams, request.params);
    if (!params.ok) return params.response;
    const query = parseRequestInput(reply, relationshipsQuerySchema, request.query);
    if (!query.ok) return query.response;

    const { userId, tenantId } = request.auth;
    reply.header("cache-control", "private, no-store");
    const relationships = await stores.artifacts.getRelationships(
      tenantId, params.value.artifactId, userId, query.value.cursor
    );
    if (!relationships) return reply.code(404).send(notFoundError("artifact_not_found"));
    return serialize(ArtifactRelationshipsResponseSchema, relationships);
  });

  app.get("/sessions/:sessionId/artifacts", async (request, reply) => {
    const paramsResult = parseRequestInput(reply, sessionIdParams, request.params);
    if (!paramsResult.ok) {
      return paramsResult.response;
    }

    const { userId, tenantId } = request.auth;
    const { sessionId } = paramsResult.value;
    const session = await stores.sessions.getReadable(tenantId, sessionId, userId);
    if (!session || !canBrowseSessionContent(session)) {
      reply.code(404);
      return notFoundError("session_not_found");
    }

    reply.header("cache-control", "private, no-store");
    return {
      session,
      artifacts: (await stores.artifacts.listBySession(tenantId, sessionId, userId))
        .filter((artifact) => artifact.artifactType !== "derived")
        .map(toArtifactResponse)
    };
  });

  app.post("/artifacts", {
    errorHandler(error, _request, reply) {
      if (error instanceof ProjectAccessError || error instanceof SessionUploadAccessError)
        return reply.code(error.status).send(apiError(error.code, error.message));
      throw error;
    },
  }, async (request, reply) => {
    const { userId, tenantId } = request.auth;

    // Throttle BEFORE buffering the upload so an abusive client can't burn
    // bandwidth/CPU/storage faster than the limit allows.
    const rateLimitError = await stores.limits.consumeRateLimit({
      resource: "artifact_upload",
      userId,
      tenantId
    });
    if (rateLimitError) {
      reply.code(429);
      reply.header("retry-after", Math.max(1, Math.ceil(rateLimitError.retryAfterMs / 1000)));
      return rateLimitError;
    }

    await ensureUser(app.db, userId);

    if (!request.isMultipart()) {
      reply.code(400);
      return requestError([
        {
          path: "body",
          message: "Expected multipart/form-data payload."
        }
      ]);
    }

    let file;
    try {
      file = await request.file({
        limits: {
          files: 1,
          fileSize: app.config.ARTIFACT_MAX_UPLOAD_BYTES
        }
      });
    } catch (error) {
      return respondArtifactUploadError(reply, error);
    }

    if (!file) {
      reply.code(400);
      return requestError([
        {
          path: "file",
          message: "A file upload is required."
        }
      ]);
    }

    if (!ALLOWED_ARTIFACT_MIME_TYPES.has(file.mimetype)) {
      reply.code(415);
      return apiError("unsupported_media_type", `Unsupported artifact MIME type: ${file.mimetype}`);
    }

    // Buffer now so magic bytes are available for MIME verification before storage.
    // toBuffer() respects the fileSize limit set on request.file() above.
    let buffer: Buffer;
    try {
      buffer = await file.toBuffer();
    } catch (error) {
      return respondArtifactUploadError(reply, error);
    }

    const { fileTypeFromBuffer } = await import("file-type");
    const detected = await fileTypeFromBuffer(buffer);
    if (detected && detected.mime !== file.mimetype) {
      reply.code(415);
      return apiError(
        "mime_type_mismatch",
        `File content does not match declared MIME type (detected: ${detected.mime}, declared: ${file.mimetype}).`
      );
    }

    const fieldsResult = parseRequestInput(reply, uploadFieldsSchema, getUploadFields(file));
    if (!fieldsResult.ok) {
      return fieldsResult.response;
    }

    const fields = fieldsResult.value;
    // The file is already drained above, so refusing the name here leaves the
    // request cleanly consumed. Nothing is stored or inserted before this check.
    const artifactName = fields.name ?? file.filename ?? "upload.bin";
    const nameProblem = validateArtifactFilename(artifactName);
    if (nameProblem) {
      reply.code(400);
      return apiError("invalid_filename", nameProblem);
    }
    const ticket = await admission.begin({ tenantId, sessionId: fields.sessionId, userId });
    const result = await admission.admit(ticket, {
      artifactName,
      mimeType: file.mimetype,
      stream: Readable.from([buffer]),
      source: "upload",
      detail: {
        fieldName: file.fieldname,
        encoding: file.encoding
      }
    });
    if (result.kind === "blocked") {
      reply.code(422);
      return apiError("pii_block", `Upload blocked by organization policy (${result.blockReason}).`);
    }
    if (result.kind === "scan_failed") {
      // Permanent client-side errors (oversize, unsupported MIME, missing
      // artifact) should NOT use 503 — that signals a transient provider
      // problem. Use 422 so the client knows retrying won't help.
      const isClientError = PERMANENT_PII_ERROR_CODES.has(result.errorCode);
      reply.code(isClientError ? 422 : 503);
      return apiError(result.errorCode, result.errorMessage);
    }
    reply.code(201);
    reply.header("cache-control", "private, no-store");
    return { artifact: toArtifactResponse(result.artifact) };
  });

  app.delete("/artifacts/:artifactId", async (request, reply) => {
    const params = parseRequestInput(reply, artifactIdParams, request.params);
    if (!params.ok) return params.response;
    const { tenantId, userId } = request.auth;
    try {
      const result = await stores.artifacts.deleteOwned(tenantId, params.value.artifactId, userId);
      if (result === "unavailable") return reply.code(404).send(notFoundError("artifact_not_found"));
      if (result === "busy") return reply.code(409).send(apiError("artifact_busy", "Wait for processing to finish."));
      return reply.code(204).send();
    } catch (error) {
      if (error instanceof SessionUploadAccessError || error instanceof ProjectAccessError) {
        if (error.status === 404) return reply.code(404).send(notFoundError("artifact_not_found"));
        return reply.code(error.status).send(apiError(error.code, "The artifact cannot be deleted from this session."));
      }
      throw error;
    }
  });

  app.post("/artifacts/:artifactId/download-token", async (request, reply) => {
    const paramsResult = parseRequestInput(reply, artifactIdParams, request.params);
    if (!paramsResult.ok) {
      return paramsResult.response;
    }

    const { userId, tenantId } = request.auth;
    const artifact = await stores.artifacts.getReadable(tenantId, paramsResult.value.artifactId, userId);
    if (!artifact) {
      reply.code(404);
      return notFoundError("artifact_not_found");
    }

    // An upload stays pending until its PII scan completes, and a blocked
    // verdict can sit on a record that is already ready. Its raw bytes must not
    // leave the store in either case.
    if (!isArtifactPiiEligible(artifact)) {
      reply.code(409);
      return apiError("artifact_not_ready");
    }

    const token = await stores.artifacts.createDownloadToken({
      tenantId,
      artifactId: artifact.artifactId,
      sessionId: artifact.sessionId,
      userId,
      storageBackend: artifact.storageBackend,
      storageKey: artifact.storageKey,
      fileName: artifact.artifactName,
      contentType: artifact.mimeType,
      ttlMs: app.config.ARTIFACT_DOWNLOAD_TTL_MS
    });

    return {
      download: {
        token: token.token,
        url: `/downloads/${token.token}`,
        expiresAt: token.expiresAt
      }
    };
  });

  app.get("/artifacts/:artifactId/preview-text", async (request, reply) => {
    const { userId, tenantId } = request.auth;
    const paramsResult = parseRequestInput(reply, artifactIdParams, request.params);
    if (!paramsResult.ok) {
      return paramsResult.response;
    }
    const limited = await consumeResourceRead(stores.limits, request, reply);
    if (limited) return limited;

    const artifact = await stores.artifacts.getReadable(tenantId, paramsResult.value.artifactId, userId);
    if (!artifact) {
      reply.code(404);
      return notFoundError("artifact_not_found");
    }
    if (artifact.mimeType !== "application/pdf") {
      reply.code(422);
      return apiError("not_a_pdf");
    }
    // Extracted text is the file's content: apply the download rule, so a
    // blocked or unscanned verdict on a ready record withholds it too.
    if (!isArtifactPiiEligible(artifact)) {
      reply.code(422);
      return apiError("artifact_not_ready");
    }

    const text = await stores.processor.extractArtifactText(artifact);
    if (text === null) {
      reply.code(422);
      return apiError("pdf_extraction_failed");
    }

    const current = await stores.artifacts.getReadable(tenantId, artifact.artifactId, userId);
    if (!current) return reply.code(404).send(notFoundError("artifact_not_found"));
    // A block can land while the text is being extracted.
    if (!isArtifactPiiEligible(current)) return reply.code(422).send(apiError("artifact_not_ready"));
    reply.header("cache-control", "private, no-store");
    return { text };
  });

  // Runs one page preview call on a PDF artifact that the caller can read.
  // Page images and the page count are content of the file, so the download
  // rule applies before the call and again after it: access can end, or a
  // block can land, while the tool runs.
  async function previewPdf<T>(
    request: FastifyRequest,
    reply: FastifyReply,
    artifactId: string,
    read: (source: { storageKey: string }, context: PdfPreviewContext) => Promise<T>
  ): Promise<{ ok: true; value: T } | { ok: false; response: unknown }> {
    const { userId, tenantId } = request.auth;
    const artifact = await stores.artifacts.getReadable(tenantId, artifactId, userId);
    if (!artifact) {
      reply.code(404);
      return { ok: false, response: notFoundError("artifact_not_found") };
    }
    if (artifact.mimeType !== "application/pdf") {
      reply.code(422);
      return { ok: false, response: apiError("not_a_pdf", PDF_PREVIEW_NOT_A_PDF_MESSAGE) };
    }
    if (!isArtifactPiiEligible(artifact)) {
      reply.code(422);
      return { ok: false, response: apiError("artifact_not_ready") };
    }

    const callerClosed = callerClosedSignal(reply);
    let value: T;
    try {
      value = await read(artifact, { tenantId, signal: callerClosed });
    } catch (error) {
      return { ok: false, response: pdfPreviewFailure(reply, error, callerClosed) };
    }

    const current = await stores.artifacts.getReadable(tenantId, artifactId, userId);
    if (!current) {
      reply.code(404);
      return { ok: false, response: notFoundError("artifact_not_found") };
    }
    if (!isArtifactPiiEligible(current)) {
      reply.code(422);
      return { ok: false, response: apiError("artifact_not_ready") };
    }
    return { ok: true, value };
  }

  app.get("/artifacts/:artifactId/preview-pages", async (request, reply) => {
    const paramsResult = parseRequestInput(reply, artifactIdParams, request.params);
    if (!paramsResult.ok) {
      return paramsResult.response;
    }
    const limited = await consumePdfPagePreview(stores.limits, request, reply);
    if (limited) return limited;

    const result = await previewPdf(request, reply, paramsResult.value.artifactId, (source, context) =>
      stores.pdfPages.getInfo(source, context)
    );
    if (!result.ok) return result.response;
    reply.header("cache-control", "private, no-store");
    return serialize(PdfPreviewInfoSchema, result.value);
  });

  app.get("/artifacts/:artifactId/preview-pages/:pageNumber", async (request, reply) => {
    const paramsResult = parseRequestInput(reply, previewPageParams, request.params);
    if (!paramsResult.ok) {
      return paramsResult.response;
    }
    const limited = await consumePdfPagePreview(stores.limits, request, reply);
    if (limited) return limited;

    const { artifactId, pageNumber } = paramsResult.value;
    const result = await previewPdf(request, reply, artifactId, (source, context) =>
      stores.pdfPages.renderPage(source, pageNumber, context)
    );
    if (!result.ok) return result.response;
    return sendPdfPageImage(reply, result.value);
  });

  // A read-only preview of a DOCX or XLSX artifact: its text and tables as
  // JSON. The preview is content of the file, so the download rule applies
  // before the extraction and again after it.
  app.get("/artifacts/:artifactId/preview-office", async (request, reply) => {
    const { userId, tenantId } = request.auth;
    const paramsResult = parseRequestInput(reply, artifactIdParams, request.params);
    if (!paramsResult.ok) {
      return paramsResult.response;
    }
    const limited = await consumeResourceRead(stores.limits, request, reply);
    if (limited) return limited;

    const { artifactId } = paramsResult.value;
    const artifact = await stores.artifacts.getReadable(tenantId, artifactId, userId);
    if (!artifact) {
      reply.code(404);
      return notFoundError("artifact_not_found");
    }
    if (!isOfficePreviewMimeType(artifact.mimeType)) {
      reply.code(422);
      return apiError("office_preview_unsupported", OFFICE_PREVIEW_UNSUPPORTED_MESSAGE);
    }
    if (!isArtifactPiiEligible(artifact)) {
      reply.code(422);
      return apiError("artifact_not_ready");
    }

    const callerClosed = callerClosedSignal(reply);
    let preview;
    try {
      preview = await stores.office.preview(artifact, { tenantId, signal: callerClosed });
    } catch (error) {
      return officePreviewFailure(reply, error, callerClosed);
    }

    const current = await stores.artifacts.getReadable(tenantId, artifactId, userId);
    if (!current) {
      reply.code(404);
      return notFoundError("artifact_not_found");
    }
    // A block can land while the file is read.
    if (!isArtifactPiiEligible(current)) {
      reply.code(422);
      return apiError("artifact_not_ready");
    }
    reply.header("cache-control", "private, no-store");
    return serialize(OfficePreviewSchema, preview);
  });

  app.get("/downloads/:token", async (request, reply) => {
    const paramsResult = parseRequestInput(reply, downloadParamsSchema, request.params);
    if (!paramsResult.ok) {
      return paramsResult.response;
    }

    // Public in every auth mode: the token is the credential (see
    // lib/auth-public-paths.ts), so identity comes from the token row, never
    // from `request.auth`. Single-use download, ordered so a transient storage
    // error can't burn the token. At both steps SQL checks the token user's
    // current session access, or for a token of the admin route the issuer's
    // current owner or admin role (DOWNLOAD_TOKEN_GATING).
    //
    // 1. `peekDownloadToken` validates without consuming. Unknown token,
    //    already-consumed, lost access, or unreadable artifact all return
    //    null → 404.
    // 2. Expiry → 410. The peek does NOT consume, so the 410 is repeatable
    //    and an expired token is never spent.
    // 3. Open the storage stream BEFORE consuming. A failure here propagates
    //    (500) with the token still unconsumed, so the client can retry.
    // 4. `consumeDownloadToken` flips `consumed_at` atomically and only then,
    //    and writes the `artifact_downloaded` event in the same transaction.
    //    A lost race (concurrent request consumed it first) returns null → 404.
    //    When the event cannot be written, nothing commits: the file is not
    //    sent, the token stays unconsumed, and the client can retry.
    const token = await stores.artifacts.peekDownloadToken({ token: paramsResult.value.token });
    if (!token) {
      reply.code(404);
      return notFoundError("download_not_found");
    }

    if (new Date(token.expiresAt).getTime() <= Date.now()) {
      reply.code(410);
      return apiError("download_expired");
    }

    const streamHandle = await stores.storage.openReadStream(token.storageKey);
    // We optimistically opened the storage stream before consuming; destroy it
    // when no file goes out, so an S3/HTTP-backed body/connection isn't left
    // dangling until timeout under replay or double-click.
    const closeStream = () => {
      const closable = streamHandle.stream as { destroy?: () => void };
      if (typeof closable.destroy === "function") {
        closable.destroy();
      }
    };

    let consumed: Awaited<ReturnType<typeof stores.artifacts.consumeDownloadToken>>;
    try {
      consumed = await stores.artifacts.consumeDownloadToken({
        token: paramsResult.value.token,
        audit: (row) => ({
          tenantId: row.tenantId,
          sessionId: row.sessionId,
          // An admin-minted token downloads as the issuing admin. Its event
          // names the owner, the session and the project of the session at
          // the time of the download (null for a personal chat). The session
          // id is in the payload too: the column is set to null when the
          // session is deleted. `ownerUserId` marks an admin download; the
          // project activity list leaves these events out
          // (AuditEventStore.listProjectActivity).
          userId: row.issuedByUserId ?? row.userId,
          type: "artifact_downloaded",
          payload: {
            artifactId: row.artifactId,
            fileName: row.fileName,
            ...(row.issuedByUserId
              ? { ownerUserId: row.userId, sessionId: row.sessionId, projectId: row.projectId }
              : {})
          },
          ipAddress: request.ip,
          userAgent: request.headers["user-agent"] ?? null
        })
      });
    } catch (error) {
      closeStream();
      throw error;
    }
    if (!consumed) {
      // Lost the single-use race (a concurrent request consumed the token first).
      closeStream();
      reply.code(404);
      return notFoundError("download_not_found");
    }

    reply.header("cache-control", "private, no-store");
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    reply.header("content-type", token.contentType);
    reply.header("content-disposition", attachmentContentDisposition(token.fileName));
    reply.header("content-length", String(streamHandle.fileSizeBytes));
    return reply.send(streamHandle.stream);
  });
}
