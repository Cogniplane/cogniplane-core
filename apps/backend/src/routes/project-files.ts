import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  ProjectFileCreateSchema,
  ProjectFileLocationSchema,
  ProjectEntryNameSchema,
  ProjectFileSchema,
  ProjectLibrarySchema,
  ProjectFolderSchema,
  PROJECT_FILE_HISTORY_MAX_LIMIT,
  ProjectFileHistorySchema,
  ProjectFileHistoryPageSchema,
  ProjectFileHistoryQuerySchema,
  ProjectLibraryFilesQuerySchema,
  ProjectLibraryFilesPageSchema,
  ProjectFilePickerQuerySchema,
  ProjectFilePickerPageSchema,
  ProjectFilePickerSelectionQuerySchema,
  ProjectFilePickerSelectionSchema,
  ProjectFolderListQuerySchema,
  ProjectFolderPageSchema,
  ProjectFolderDetailSchema,
  PdfPreviewInfoSchema,
  isOfficePreviewMimeType,
  OfficePreviewSchema,
} from "@cogniplane/shared-types";
import { attachmentContentDisposition } from "../services/artifacts/artifact-filename.js";
import { ProjectAccessError } from "../services/project-access.js";
import type { AppDependencies } from "../app-dependencies.js";
import { ProjectFileError } from "../services/project-file-store.js";
import { parseRequestInput } from "../lib/route-validation.js";
import { callerClosedSignal } from "../lib/caller-closed-signal.js";
import { consumePdfPagePreview, consumeResourceRead } from "../lib/resource-read-limit.js";
import { apiError } from "../lib/http-errors.js";
import { RequestLimitsUnavailableError } from "../services/redis-request-limits.js";
import { serialize } from "../lib/serialize-response.js";
import type { PdfPreviewContext } from "../services/artifacts/pdf-page-previewer.js";
import {
  PDF_PREVIEW_NOT_A_PDF_MESSAGE,
  pdfPageNumberSchema,
  pdfPreviewFailure,
  sendPdfPageImage,
} from "./pdf-preview-responses.js";
import { OFFICE_PREVIEW_UNSUPPORTED_MESSAGE, officePreviewFailure } from "./office-preview-responses.js";

const projectParams = z.object({ projectId: z.string().uuid() });
const fileParams = projectParams.extend({ fileId: z.string().uuid() });
const versionParams = fileParams.extend({ versionId: z.string().uuid() });
const versionPageParams = versionParams.extend({ pageNumber: pdfPageNumberSchema });
const folderParams = projectParams.extend({ folderId: z.string().uuid() });
export type ProjectFileRouteStores = Pick<
  AppDependencies,
  "artifactStorage" | "artifactProcessor" | "pdfPagePreviewer" | "officePreviewer" | "limits" | "projectFiles"
>;

export async function registerProjectFileRoutes(
  app: FastifyInstance,
  stores: ProjectFileRouteStores,
) {
  // Use the app's store: it has the PII service and the maintenance pool.
  const files = stores.projectFiles;
  // Scope the error handler to this plugin; existing project routes keep theirs.
  await app.register(async (routes) => {
    routes.setErrorHandler((error, request, reply) => {
      if (error instanceof ProjectFileError || error instanceof ProjectAccessError)
        return reply
          .code(error.status)
          .send(apiError(error.code, error.message));
      // The app error handler answers a limit store outage with 503 and Retry-After.
      if (error instanceof RequestLimitsUnavailableError) throw error;
      request.log.error({ err: error }, "Project file request failed");
      return reply
        .code(500)
        .send(
          apiError(
            "project_file_error",
            "The file operation failed. Try again.",
          ),
        );
    });
    routes.get("/projects/:projectId/library", async (request, reply) => {
      const params = parseRequestInput(reply, projectParams, request.params);
      if (!params.ok) return params.response;
      const legacy = await files.list({ ...request.auth, ...params.value });
      reply.header("cache-control", "private, no-store");
      reply.header("x-library-truncated", legacy.truncated ? "true" : "false");
      return serialize(
        ProjectLibrarySchema,
        legacy,
      );
    });
    routes.get("/projects/:projectId/library/files", async (request, reply) => {
      const params = parseRequestInput(reply, projectParams, request.params);
      if (!params.ok) return params.response;
      const query = parseRequestInput(reply, ProjectLibraryFilesQuerySchema, request.query);
      if (!query.ok) return query.response;
      reply.header("cache-control", "private, no-store");
      return serialize(ProjectLibraryFilesPageSchema,
        await files.listFilesPage({ ...request.auth, ...params.value }, query.value));
    });
    routes.get("/projects/:projectId/library/picker", async (request, reply) => {
      const params = parseRequestInput(reply, projectParams, request.params);
      if (!params.ok) return params.response;
      const query = parseRequestInput(reply, ProjectFilePickerQuerySchema, request.query);
      if (!query.ok) return query.response;
      reply.header("cache-control", "private, no-store");
      return serialize(ProjectFilePickerPageSchema,
        await files.pickerPage({ ...request.auth, ...params.value }, query.value));
    });
    routes.get("/projects/:projectId/library/picker/selection", async (request, reply) => {
      const params = parseRequestInput(reply, projectParams, request.params);
      if (!params.ok) return params.response;
      const query = parseRequestInput(reply, ProjectFilePickerSelectionQuerySchema, request.query);
      if (!query.ok) return query.response;
      reply.header("cache-control", "private, no-store");
      return serialize(ProjectFilePickerSelectionSchema, {
        items: await files.pickerSelection({ ...request.auth, ...params.value }, query.value.ids),
      });
    });
    routes.get("/projects/:projectId/library/folders", async (request, reply) => {
      const params = parseRequestInput(reply, projectParams, request.params);
      if (!params.ok) return params.response;
      const query = parseRequestInput(reply, ProjectFolderListQuerySchema, request.query);
      if (!query.ok) return query.response;
      reply.header("cache-control", "private, no-store");
      return serialize(ProjectFolderPageSchema,
        await files.listFolders({ ...request.auth, ...params.value }, query.value));
    });
    routes.get("/projects/:projectId/library/folders/:folderId", async (request, reply) => {
      const params = parseRequestInput(reply, folderParams, request.params);
      if (!params.ok) return params.response;
      reply.header("cache-control", "private, no-store");
      return serialize(ProjectFolderDetailSchema,
        await files.getFolder({ ...request.auth, ...params.value }, params.value.folderId));
    });
    routes.post(
      "/projects/:projectId/library/files",
      async (request, reply) => {
        const params = parseRequestInput(reply, projectParams, request.params);
        if (!params.ok) return params.response;
        const body = parseRequestInput(
          reply,
          ProjectFileCreateSchema,
          request.body,
        );
        if (!body.ok) return body.response;
        // Limit attempts before storage I/O, including retries that encounter a conflict.
        const limited = await stores.limits.consumeRateLimit({
          ...request.auth,
          resource: "artifact_upload",
        });
        if (limited)
          return reply
            .header(
              "retry-after",
              Math.max(1, Math.ceil(limited.retryAfterMs / 1000)),
            )
            .code(429)
            .send(limited);
        const file = await files.createFromArtifact(
          { ...request.auth, ...params.value },
          body.value,
          stores.artifactStorage,
          app.config.ARTIFACT_MAX_UPLOAD_BYTES,
        );
        return reply.code(201).send(serialize(ProjectFileSchema, file));
      },
    );
    routes.post(
      "/projects/:projectId/library/folders",
      async (request, reply) => {
        const params = parseRequestInput(reply, projectParams, request.params);
        if (!params.ok) return params.response;
        const body = parseRequestInput(
          reply,
          z
            .object({
              name: ProjectEntryNameSchema,
              parentId: z.string().uuid().nullable().default(null),
            })
            .strict(),
          request.body,
        );
        if (!body.ok) return body.response;
        return reply
          .code(201)
          .send(
            serialize(
              ProjectFolderSchema,
              await files.createFolder(
                { ...request.auth, ...params.value },
                body.value.name,
                body.value.parentId,
              ),
            ),
          );
      },
    );
    routes.put(
      "/projects/:projectId/library/folders/:folderId",
      async (request, reply) => {
        const params = parseRequestInput(reply, folderParams, request.params);
        if (!params.ok) return params.response;
        const body = parseRequestInput(
          reply,
          z.object({ name: ProjectEntryNameSchema }).strict(),
          request.body,
        );
        if (!body.ok) return body.response;
        await files.renameFolder(
          { ...request.auth, ...params.value },
          params.value.folderId,
          body.value.name,
        );
        return reply.code(204).send();
      },
    );
    routes.delete(
      "/projects/:projectId/library/folders/:folderId",
      async (request, reply) => {
        const params = parseRequestInput(reply, folderParams, request.params);
        if (!params.ok) return params.response;
        await files.removeFolder(
          { ...request.auth, ...params.value },
          params.value.folderId,
        );
        return reply.code(204).send();
      },
    );
    routes.put(
      "/projects/:projectId/library/files/:fileId/location",
      async (request, reply) => {
        const params = parseRequestInput(reply, fileParams, request.params);
        if (!params.ok) return params.response;
        const body = parseRequestInput(
          reply,
          ProjectFileLocationSchema,
          request.body,
        );
        if (!body.ok) return body.response;
        await files.relocate(
          { ...request.auth, ...params.value },
          params.value.fileId,
          body.value.name,
          body.value.folderId,
        );
        return reply.code(204).send();
      },
    );
    routes.put(
      "/projects/:projectId/library/files/:fileId/restore",
      async (request, reply) => {
        const params = parseRequestInput(reply, fileParams, request.params);
        if (!params.ok) return params.response;
        const body = parseRequestInput(
          reply,
          ProjectFileLocationSchema,
          request.body,
        );
        if (!body.ok) return body.response;
        await files.restoreTrash(
          { ...request.auth, ...params.value },
          params.value.fileId,
          body.value.name,
          body.value.folderId,
        );
        return reply.code(204).send();
      },
    );
    routes.put(
      "/projects/:projectId/library/files/:fileId/save-as-new",
      async (request, reply) => {
        const params = parseRequestInput(reply, fileParams, request.params);
        if (!params.ok) return params.response;
        const body = parseRequestInput(
          reply,
          ProjectFileLocationSchema,
          request.body,
        );
        if (!body.ok) return body.response;
        await files.saveDraftAsNew(
          { ...request.auth, ...params.value },
          params.value.fileId,
          body.value.name,
          body.value.folderId,
        );
        return reply.code(204).send();
      },
    );
    routes.post(
      "/projects/:projectId/library/files/:fileId/promote",
      async (request, reply) => {
        const params = parseRequestInput(reply, fileParams, request.params);
        if (!params.ok) return params.response;
        return serialize(
          ProjectFileSchema,
          await files.promote(
            { ...request.auth, ...params.value },
            params.value.fileId,
          ),
        );
      },
    );
    routes.delete(
      "/projects/:projectId/library/files/:fileId",
      async (request, reply) => {
        const params = parseRequestInput(reply, fileParams, request.params);
        if (!params.ok) return params.response;
        await files.trash(
          { ...request.auth, ...params.value },
          params.value.fileId,
        );
        return reply.code(204).send();
      },
    );
    routes.delete(
      "/projects/:projectId/library/trash/:fileId",
      async (request, reply) => {
        const params = parseRequestInput(reply, fileParams, request.params);
        if (!params.ok) return params.response;
        await files.permanentlyDelete({ ...request.auth, ...params.value }, params.value.fileId);
        return reply.code(204).send();
      },
    );
    routes.get(
      "/projects/:projectId/library/files/:fileId/versions",
      async (request, reply) => {
        const params = parseRequestInput(reply, fileParams, request.params);
        if (!params.ok) return params.response;
        const query = parseRequestInput(reply, ProjectFileHistoryQuerySchema, request.query);
        if (!query.ok) return query.response;
        const { limit, cursor } = query.value;
        const actor = { ...request.auth, ...params.value };
        // A client that sends no `limit` and no `cursor` is older than paging
        // and reads an array: it gets the newest versions only.
        if (limit === undefined && cursor === undefined) {
          const page = await files.history(actor, params.value.fileId, { limit: PROJECT_FILE_HISTORY_MAX_LIMIT });
          return serialize(ProjectFileHistorySchema, page.versions);
        }
        return serialize(
          ProjectFileHistoryPageSchema,
          await files.history(actor, params.value.fileId, { limit: limit ?? 50, cursor }),
        );
      },
    );
    routes.post(
      "/projects/:projectId/library/files/:fileId/versions/:versionId/restore",
      async (request, reply) => {
        const params = parseRequestInput(reply, versionParams, request.params);
        if (!params.ok) return params.response;
        const body = parseRequestInput(
          reply,
          z.object({ expectedVersionId: z.string().uuid() }).strict(),
          request.body,
        );
        if (!body.ok) return body.response;
        return serialize(
          ProjectFileSchema,
          await files.restoreVersion(
            { ...request.auth, ...params.value },
            params.value.fileId,
            params.value.versionId,
            body.value.expectedVersionId,
          ),
        );
      },
    );
    routes.get(
      "/projects/:projectId/library/files/:fileId/versions/:versionId/content",
      async (request, reply) => {
        const params = parseRequestInput(reply, versionParams, request.params);
        if (!params.ok) return params.response;
        const content = await files.content(
          { ...request.auth, ...params.value },
          params.value.fileId,
          params.value.versionId,
        );
        const handle = await stores.artifactStorage.openReadStream(
          content.storageKey,
        );
        reply.header("cache-control", "private, no-store");
        reply.header("x-content-type-options", "nosniff");
        reply.header(
          "content-disposition",
          attachmentContentDisposition(content.name),
        );
        return reply.type(content.mimeType).send(handle.stream);
      },
    );
    routes.get(
      "/projects/:projectId/library/files/:fileId/versions/:versionId/preview-text",
      async (request, reply) => {
        const params = parseRequestInput(reply, versionParams, request.params);
        if (!params.ok) return params.response;
        const limited = await consumeResourceRead(stores.limits, request, reply);
        if (limited) return limited;
        const content = await files.content(
          { ...request.auth, ...params.value },
          params.value.fileId,
          params.value.versionId,
        );
        if (content.mimeType !== "application/pdf")
          return reply
            .code(422)
            .send(
              apiError(
                "not_a_pdf",
                "Text preview is only available for PDF files.",
              ),
            );
        const text = await stores.artifactProcessor.extractArtifactText({
          ...content,
          status: "ready",
        });
        // Extraction can be slow. Check access and the version again before
        // the text is returned, as the artifact preview does.
        const current = await files.content(
          { ...request.auth, ...params.value },
          params.value.fileId,
          params.value.versionId,
        );
        if (current.storageKey !== content.storageKey)
          return reply.code(409).send(apiError("project_file_changed", "The file changed. Load the preview again."));
        if (text === null)
          return reply
            .code(422)
            .send(
              apiError(
                "pdf_extraction_failed",
                "This PDF could not be previewed. Download it to view its contents.",
              ),
            );
        reply.header("cache-control", "private, no-store");
        return { text };
      },
    );
    // Runs one page preview call on a PDF version that the caller can read.
    // `files.content` applies the access rule of the content route. It runs
    // again after the call, because the tool can be slow.
    async function previewPdf<T>(
      request: FastifyRequest,
      reply: FastifyReply,
      params: z.infer<typeof versionParams>,
      read: (source: { storageKey: string }, context: PdfPreviewContext) => Promise<T>,
    ): Promise<{ ok: true; value: T } | { ok: false; response: unknown }> {
      const actor = { ...request.auth, projectId: params.projectId };
      const content = await files.content(actor, params.fileId, params.versionId);
      if (content.mimeType !== "application/pdf") {
        reply.code(422);
        return { ok: false, response: apiError("not_a_pdf", PDF_PREVIEW_NOT_A_PDF_MESSAGE) };
      }
      const callerClosed = callerClosedSignal(reply);
      let value: T;
      try {
        value = await read(content, { tenantId: request.auth.tenantId, signal: callerClosed });
      } catch (error) {
        return { ok: false, response: pdfPreviewFailure(reply, error, callerClosed) };
      }
      const current = await files.content(actor, params.fileId, params.versionId);
      if (current.storageKey !== content.storageKey) {
        reply.code(409);
        return {
          ok: false,
          response: apiError("project_file_changed", "The file changed. Load the preview again."),
        };
      }
      return { ok: true, value };
    }
    routes.get(
      "/projects/:projectId/library/files/:fileId/versions/:versionId/preview-pages",
      async (request, reply) => {
        const params = parseRequestInput(reply, versionParams, request.params);
        if (!params.ok) return params.response;
        const limited = await consumePdfPagePreview(stores.limits, request, reply);
        if (limited) return limited;
        const result = await previewPdf(request, reply, params.value, (source, context) =>
          stores.pdfPagePreviewer.getInfo(source, context),
        );
        if (!result.ok) return result.response;
        reply.header("cache-control", "private, no-store");
        return serialize(PdfPreviewInfoSchema, result.value);
      },
    );
    routes.get(
      "/projects/:projectId/library/files/:fileId/versions/:versionId/preview-pages/:pageNumber",
      async (request, reply) => {
        const params = parseRequestInput(reply, versionPageParams, request.params);
        if (!params.ok) return params.response;
        const limited = await consumePdfPagePreview(stores.limits, request, reply);
        if (limited) return limited;
        const { pageNumber, ...version } = params.value;
        const result = await previewPdf(request, reply, version, (source, context) =>
          stores.pdfPagePreviewer.renderPage(source, pageNumber, context),
        );
        if (!result.ok) return result.response;
        return sendPdfPageImage(reply, result.value);
      },
    );
    // A read-only preview of a DOCX or XLSX version: its text and tables as
    // JSON. `files.content` applies the access rule of the content route. It
    // runs again after the extraction, as for the PDF previews.
    routes.get(
      "/projects/:projectId/library/files/:fileId/versions/:versionId/preview-office",
      async (request, reply) => {
        const params = parseRequestInput(reply, versionParams, request.params);
        if (!params.ok) return params.response;
        const limited = await consumeResourceRead(stores.limits, request, reply);
        if (limited) return limited;
        const { fileId, versionId } = params.value;
        const actor = { ...request.auth, ...params.value };
        const content = await files.content(actor, fileId, versionId);
        if (!isOfficePreviewMimeType(content.mimeType))
          return reply.code(422).send(apiError("office_preview_unsupported", OFFICE_PREVIEW_UNSUPPORTED_MESSAGE));
        const callerClosed = callerClosedSignal(reply);
        let preview;
        try {
          preview = await stores.officePreviewer.preview(content, {
            tenantId: request.auth.tenantId,
            signal: callerClosed,
          });
        } catch (error) {
          return officePreviewFailure(reply, error, callerClosed);
        }
        const current = await files.content(actor, fileId, versionId);
        if (current.storageKey !== content.storageKey)
          return reply.code(409).send(apiError("project_file_changed", "The file changed. Load the preview again."));
        reply.header("cache-control", "private, no-store");
        return serialize(OfficePreviewSchema, preview);
      },
    );
  });
}
