import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import {
  ARTIFACT_MAX_DESCRIPTION_LENGTH, ARTIFACT_MAX_TAG_LENGTH, ARTIFACT_MAX_TAGS
} from "@cogniplane/shared-types";

import type { ArtifactStorage } from "../artifacts/artifact-storage.js";
import type { ArtifactStore } from "../artifacts/artifact-store.js";
import { ToolCallError } from "../../lib/tool-call-error.js";
import { validateArtifactFilename } from "../artifacts/artifact-filename.js";
import { parseArtifactMetadata } from "../artifacts/artifact-helpers.js";
import { buildArtifactStorageKey } from "../artifacts/artifact-storage-key.js";
import { StoredFileCommitUnknownError } from "../storage/stored-file-transaction.js";
import { strictObjectSchema, withManagedToolErrorSchema, type ManagedToolDefinition } from "./types.js";

type WriteArtifactDeps = {
  artifacts: Pick<ArtifactStore, "createGenerated">;
  storage: Pick<ArtifactStorage, "put" | "openReadStream" | "delete">;
  readRuntimeFile?: (sessionId: string, runtimeId: string, filePath: string) => Promise<Uint8Array>;
  statRuntimeFile?: (
    sessionId: string,
    runtimeId: string,
    filePath: string
  ) => Promise<{ sizeBytes: number }>;
  artifactMaxBytes: number;
};

const MIME_BY_EXTENSION: Record<string, string> = {
  ".py":   "text/x-python",
  ".js":   "text/javascript",
  ".ts":   "text/x-typescript",
  ".jsx":  "text/javascript",
  ".tsx":  "text/x-typescript",
  ".html": "text/html",
  ".htm":  "text/html",
  ".css":  "text/css",
  ".md":   "text/markdown",
  ".txt":  "text/plain",
  ".csv":  "text/csv",
  ".tsv":  "text/tab-separated-values",
  ".json": "application/json",
  ".sh":   "application/x-sh",
  ".yaml": "application/yaml",
  ".yml":  "application/yaml",
  ".sql":  "application/sql",
  ".xml":  "application/xml",
  ".png":  "image/png",
  ".jpg":  "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif":  "image/gif",
  ".webp": "image/webp"
};

export function inferMimeType(filename: string): string {
  const dot = filename.lastIndexOf(".");
  if (dot < 0) return "text/plain";
  return MIME_BY_EXTENSION[filename.slice(dot).toLowerCase()] ?? "text/plain";
}

export const WRITE_ARTIFACT_CATALOG: ReadonlyArray<{
  name: string;
  description: string;
  readOnly: boolean;
  inputSchema: Record<string, unknown>;
}> = [
  {
    name: "write_artifact",
    description:
      "Save a file as a session artifact so the user can view and download it from the Artifacts panel. Call this for every file you create. To add the file to a project library, call project_write_file. Provide either content (inline text) or filePath (workspace path to read the file from the sandbox).",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        toolContextId: { type: "string" },
        name: { type: "string", description: "Filename with extension (e.g. report.py, analysis.csv)" },
        tags: {
          type: "array",
          items: { type: "string", minLength: 1, maxLength: ARTIFACT_MAX_TAG_LENGTH },
          maxItems: ARTIFACT_MAX_TAGS,
          description: "Tags for the artifact browser. Each tag must be distinct after trimming and conversion to lowercase."
        },
        description: { type: "string", maxLength: ARTIFACT_MAX_DESCRIPTION_LENGTH, description: "A short description of the file." },
        content: {
          type: "string",
          description: "Complete file content as text. Use this OR filePath, not both."
        },
        filePath: {
          type: "string",
          description:
            "Workspace path to the file (e.g. ./output.png). The server reads the file directly from the sandbox. Use this OR content, not both."
        },
        mimeType: { type: "string", description: "MIME type. Inferred from extension if omitted." }
      },
      required: ["toolContextId", "name"],
      additionalProperties: false
    }
  }
];

export function createWriteArtifactTool(deps: WriteArtifactDeps): ManagedToolDefinition[] {
  return [
    {
      ...WRITE_ARTIFACT_CATALOG[0], // write_artifact
      outputSchema: withManagedToolErrorSchema(
        strictObjectSchema({
          artifactId: { type: "string" },
          artifactName: { type: "string" },
          mimeType: { type: "string" },
          fileSizeBytes: { type: "number" },
          status: { type: "string" }
        }, [
          "artifactId",
          "artifactName",
          "mimeType",
          "fileSizeBytes",
          "status"
        ])
      ),
      handler: async ({ context, arguments: args }) => {
        const name = String(args.name ?? "").trim();
        if (!name) throw new ToolCallError("name is required.");
        // Refuse before any bytes are read or stored. The message reaches the model.
        const nameProblem = validateArtifactFilename(name);
        if (nameProblem) throw new ToolCallError(`${nameProblem} Use a plain file name such as report.csv.`);

        const metadata = parseArtifactMetadata(args);

        const hasContent = args.content != null && String(args.content) !== "";
        const hasFilePath = args.filePath != null && String(args.filePath).trim() !== "";
        if (!hasContent && !hasFilePath) throw new ToolCallError("Either content or filePath is required.");
        if (hasContent && hasFilePath) throw new ToolCallError("Provide content or filePath, not both.");

        let contentBuffer: Buffer;
        if (hasFilePath) {
          if (!deps.readRuntimeFile) throw new ToolCallError("filePath is not supported on this runtime backend.");
          const filePath = String(args.filePath).trim();
          // Probe the size BEFORE buffering the file into backend memory —
          // an oversized sandbox file must not be read just to be rejected.
          if (deps.statRuntimeFile) {
            const { sizeBytes } = await deps.statRuntimeFile(context.sessionId, context.runtimeId, filePath);
            if (sizeBytes > deps.artifactMaxBytes) {
              throw new ToolCallError(`File too large (${sizeBytes} bytes). Maximum is ${deps.artifactMaxBytes} bytes.`);
            }
          }
          const bytes = await deps.readRuntimeFile(context.sessionId, context.runtimeId, filePath);
          contentBuffer = Buffer.from(bytes);
        } else {
          contentBuffer = Buffer.from(String(args.content), "utf-8");
        }

        if (contentBuffer.length === 0) throw new ToolCallError("File is empty.");
        if (contentBuffer.length > deps.artifactMaxBytes) {
          throw new ToolCallError(`File too large (${contentBuffer.length} bytes). Maximum is ${deps.artifactMaxBytes} bytes.`);
        }

        const mimeType = args.mimeType ? String(args.mimeType) : inferMimeType(name);
        const checksumSha256 = createHash("sha256").update(contentBuffer).digest("hex");
        const storageKey = buildArtifactStorageKey({
          tenantId: context.tenantId,
          userId: context.userId,
          sessionId: context.sessionId,
          artifactName: name
        });

        const stored = await deps.storage.put({ storageKey, stream: Readable.from([contentBuffer]) });

        let artifact;
        try {
          // The `artifact_generated` event commits with the row, so a
          // failed event reports a failure with no artifact left behind.
          artifact = await deps.artifacts.createGenerated({
            tenantId: context.tenantId,
            artifactType: "generated",
            sessionId: context.sessionId,
            userId: context.userId,
            artifactName: name,
            ...metadata,
            mimeType,
            storageBackend: stored.storageBackend,
            storageKey: stored.storageKey,
            fileSizeBytes: stored.fileSizeBytes,
            checksumSha256,
            status: "ready",
            createdByType: "tool",
            createdByRef: context.messageId,
            detail: { source: "write_artifact" }
          }, (created) => ({
            tenantId: context.tenantId,
            sessionId: context.sessionId,
            userId: context.userId,
            type: "artifact_generated",
            payload: {
              artifactId: created.artifactId,
              artifactType: created.artifactType,
              artifactName: created.artifactName,
              mimeType: created.mimeType,
              fileSizeBytes: created.fileSizeBytes,
              ...(metadata.tags === undefined ? {} : { tagCount: created.tags.length }),
              ...(metadata.description === undefined ? {} : { hasDescription: Boolean(created.description) }),
              source: "write_artifact"
            }
          }));
        } catch (error) {
          if (error instanceof StoredFileCommitUnknownError) throw error;
          // The object is not recoverable by artifact GC until its database row
          // exists. Remove it when the transaction rejects, preserving the
          // original authorization/database error for the caller.
          await deps.storage.delete(stored.storageKey).catch(() => undefined);
          throw error;
        }

        return {
          artifactId: artifact.artifactId,
          artifactName: artifact.artifactName,
          mimeType: artifact.mimeType,
          fileSizeBytes: artifact.fileSizeBytes,
          status: artifact.status
        };
      }
    }
  ];
}
