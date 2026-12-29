import type { Readable } from "node:stream";

import type { FastifyBaseLogger } from "fastify";

import { StoredFileCommitUnknownError } from "../storage/stored-file-transaction.js";
import type { SessionStore } from "../session-store.js";
import { assertValidArtifactFilename } from "./artifact-filename.js";
import { buildArtifactStorageKey } from "./artifact-storage-key.js";
import type { ArtifactStorage } from "./artifact-storage.js";
import type { ArtifactDetail, ArtifactRecord, ArtifactStore } from "./artifact-store.js";

// Proof that `begin` checked upload access. Only `begin` makes one, so an
// entry point cannot call `admit` without the check.
export type UploadTicket = {
  readonly tenantId: string;
  readonly sessionId: string;
  readonly userId: string;
  readonly expectedProjectId: string | null;
  readonly brand: unique symbol;
};

/**
 * The one path that turns user-supplied bytes into a session artifact. Every
 * entry point (direct upload, overlay import, import tool) must use it, so
 * access checks, file name validation and the audit event stay the same.
 */
export class UploadAdmission {
  constructor(
    private readonly deps: {
      sessions: Pick<SessionStore, "requireUploadAccess">;
      artifacts: Pick<ArtifactStore, "createUpload"> & Partial<Pick<ArtifactStore, "enqueuePendingUploadGc">>;
      storage: Pick<ArtifactStorage, "put" | "delete">;
      logger?: Pick<FastifyBaseLogger, "error">;
    }
  ) {}

  /** Check current upload access. Call it before fetching or storing any bytes. */
  async begin({ tenantId, sessionId, userId }: { tenantId: string; sessionId: string; userId: string }): Promise<UploadTicket> {
    const expectedProjectId = await this.deps.sessions.requireUploadAccess(tenantId, sessionId, userId);
    return { tenantId, sessionId, userId, expectedProjectId } as UploadTicket;
  }

  async admit(
    ticket: UploadTicket,
    input: {
      artifactName: string;
      mimeType: string;
      createdByType?: ArtifactRecord["createdByType"];
      createdByRef?: string | null;
      detail?: ArtifactDetail;
      auditPayload?: Record<string, unknown>;
    } & ({ stream: Readable; openStream?: never } | { openStream: () => Promise<Readable>; stream?: never })
  ): Promise<ArtifactRecord> {
    const { tenantId, sessionId, userId } = ticket;
    // Last line of defence for every entry point: refuse a bad name before any
    // bytes are stored or a row is inserted. Entry points that can answer sooner
    // (the upload route) check earlier. Release the caller's source stream, as
    // nothing will read it.
    try {
      assertValidArtifactFilename(input.artifactName);
    } catch (error) {
      input.stream?.destroy();
      throw error;
    }
    const storageKey = buildArtifactStorageKey({ tenantId, userId, sessionId, artifactName: input.artifactName });
    // Guard an already-open stream with an early error listener before awaiting
    // the database so a connection reset during enqueue never triggers an
    // unhandled 'error' event.
    let earlyStreamError: unknown = null;
    const onEarlyStreamError = (err: unknown) => {
      earlyStreamError = err;
    };
    if (input.stream) {
      input.stream.pause();
      input.stream.once("error", onEarlyStreamError);
    }
    const hasPendingGc = typeof this.deps.artifacts.enqueuePendingUploadGc === "function";
    try {
      await this.deps.artifacts.enqueuePendingUploadGc?.({ tenantId, sessionId, storageKey });
    } catch (error) {
      input.stream?.off("error", onEarlyStreamError);
      input.stream?.destroy();
      throw error;
    }
    if (input.stream) {
      input.stream.off("error", onEarlyStreamError);
      if (earlyStreamError) {
        input.stream.destroy();
        throw earlyStreamError;
      }
    }
    const stream = input.stream ?? (await input.openStream());
    const stored = await this.deps.storage.put({
      storageKey,
      stream
    });

    try {
      // Access is checked again under lock: it can change while bytes stream.
      // The audit event commits with the row, or neither commits.
      return await this.deps.artifacts.createUpload({
        expectedProjectId: ticket.expectedProjectId,
        tenantId,
        sessionId,
        userId,
        artifactName: input.artifactName,
        mimeType: input.mimeType,
        storageBackend: stored.storageBackend,
        storageKey: stored.storageKey,
        fileSizeBytes: stored.fileSizeBytes,
        checksumSha256: stored.checksumSha256,
        createdByType: input.createdByType,
        createdByRef: input.createdByRef ?? null,
        detail: input.detail,
        ...(hasPendingGc ? { requirePendingGcClaim: true } : {})
      }, (created) => ({
        tenantId,
        sessionId,
        userId,
        type: "artifact_uploaded",
        payload: {
          artifactId: created.artifactId,
          artifactType: created.artifactType,
          artifactName: created.artifactName,
          mimeType: created.mimeType,
          fileSizeBytes: created.fileSizeBytes,
          ...input.auditPayload
        }
      }));
    } catch (error) {
      if (error instanceof StoredFileCommitUnknownError) throw error;
      // Keep the access or audit error if cleanup also fails.
      try {
        await this.deps.storage.delete(stored.storageKey);
      } catch (cleanupError) {
        this.deps.logger?.error(
          { err: cleanupError, tenantId, sessionId, storageKey: stored.storageKey },
          "Failed to delete rejected artifact upload"
        );
      }
      throw error;
    }
  }
}
