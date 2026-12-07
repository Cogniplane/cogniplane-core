import { randomBytes } from "node:crypto";

import type { FastifyInstance } from "fastify";

import {
  AdminArtifactListQuerySchema,
  AdminArtifactsListResponseSchema,
  DownloadHandleEnvelopeSchema
} from "@cogniplane/shared-types";

import type { AppDependencies } from "../../app-dependencies.js";

import { withTenantScope } from "../../lib/db.js";
import { apiError, notFoundError } from "../../lib/http-errors.js";
import { artifactIdParams } from "../../lib/route-schemas.js";
import { parseRequestInput } from "../../lib/route-validation.js";
import { serialize } from "../../lib/serialize-response.js";
import { toAdminArtifactRow } from "../../services/artifacts/artifact-response.js";
import { ArtifactCursorError, isArtifactPiiEligible, type ArtifactStore } from "../../services/artifacts/artifact-store.js";
import { AuditEventStore } from "../../services/audit-event-store.js";
import { adminAuditEvent, withAdmin } from "../../lib/admin-guard.js";

export type AdminArtifactRouteStores = {
  artifacts: Pick<ArtifactStore, "listForAdmin">;
};

export function buildAdminArtifactRouteStores(deps: Pick<AppDependencies, "artifacts">): AdminArtifactRouteStores {
  return { artifacts: deps.artifacts };
}

export async function registerAdminArtifactRoutes(
  app: FastifyInstance,
  stores: AdminArtifactRouteStores
): Promise<void> {
  // The admin file index: the files of every session of the caller's tenant,
  // personal and project. An owner or admin needs no project role
  // (docs/architecture/auth.md, "Admin access to session content").
  // Read-only. The store owns the scope (the tenant) and the list rules; a
  // download goes through the token route below, which checks the file again
  // and writes the audit event.
  app.get(
    "/admin/artifacts",
    withAdmin(app, async (request, reply) => {
      const queryResult = parseRequestInput(reply, AdminArtifactListQuerySchema, request.query);
      if (!queryResult.ok) {
        return queryResult.response;
      }

      const query = queryResult.value;
      try {
        const { items, nextCursor } = await stores.artifacts.listForAdmin(request.auth.tenantId, {
          userId: query.userId,
          q: query.q,
          tag: query.tag,
          artifactType: query.type,
          status: query.status,
          mimeClass: query.mimeClass,
          sort: query.sort,
          limit: query.limit,
          cursor: query.cursor
        });
        reply.header("cache-control", "private, no-store");
        return serialize(AdminArtifactsListResponseSchema, { items: items.map(toAdminArtifactRow), nextCursor });
      } catch (error) {
        if (error instanceof ArtifactCursorError) {
          reply.code(400);
          return apiError(error.reason, "Invalid pagination cursor for the requested sort/filter.");
        }
        throw error;
      }
    })
  );

  app.post(
    "/admin/artifacts/:artifactId/download-token",
    withAdmin(app, async (request, reply) => {
      const paramsResult = parseRequestInput(reply, artifactIdParams, request.params);
      if (!paramsResult.ok) {
        return paramsResult.response;
      }

      const { artifactId } = paramsResult.value;
      const { tenantId } = request.auth;
      const tokenValue = randomBytes(24).toString("hex");
      const ttlMs = app.config.ARTIFACT_DOWNLOAD_TTL_MS;

      const result = await withTenantScope(app.db, tenantId, async (client) => {
        const artifactRow = await client.query(
          `
            SELECT a.artifact_id, a.session_id, a.user_id, a.artifact_type,
              a.artifact_name, a.mime_type, a.storage_backend, a.storage_key, a.status,
              a.detail_json, s.project_id
            FROM artifacts a
            JOIN sessions s ON s.tenant_id = a.tenant_id AND s.session_id = a.session_id
            WHERE a.tenant_id = $1 AND a.artifact_id = $2
            LIMIT 1 FOR SHARE OF s
          `,
          [tenantId, artifactId]
        );

        const artifact = artifactRow.rows[0];
        if (!artifact || artifact.status === "deleted") {
          return { kind: "not_found" as const };
        }

        // Same rule as user minting and token redemption: a blocked or
        // unscanned artifact is not downloadable, even when status is ready.
        if (!isArtifactPiiEligible({ status: artifact.status, detail: artifact.detail_json ?? {} })) {
          return { kind: "not_ready" as const };
        }

        // The file of a personal or of a project session: the owner or admin
        // role is the access check, not a project role. The token names the
        // artifact owner as its user and the admin as its issuer. The session
        // lock keeps the project of the audit event true until the commit: a
        // move into a project waits for it.
        const insert = await client.query(
          `
            INSERT INTO artifact_download_tokens (
              token, tenant_id, artifact_id, session_id, user_id,
              storage_backend, storage_key, file_name, content_type,
              expires_at, issued_by_user_id
            )
            VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8, $9,
              NOW() + ($10::text || ' milliseconds')::interval, $11
            )
            RETURNING token, expires_at
          `,
          [
            tokenValue,
            tenantId,
            artifact.artifact_id,
            artifact.session_id,
            artifact.user_id,
            artifact.storage_backend,
            artifact.storage_key,
            artifact.artifact_name,
            artifact.mime_type,
            String(ttlMs),
            request.auth.userId
          ]
        );

        const row = insert.rows[0];
        // The mint's audit event commits with the token, so no token exists
        // without its event.
        await AuditEventStore.createInTransaction(client, adminAuditEvent(request,
          "admin.artifact.download_token_minted", {
            artifactId,
            actorUserId: request.auth.userId,
            ownerUserId: String(artifact.user_id),
            sessionId: String(artifact.session_id),
            projectId: artifact.project_id == null ? null : String(artifact.project_id)
          }));
        return {
          kind: "ok" as const,
          token: String(row.token),
          expiresAt: new Date(row.expires_at).toISOString(),
          ownerUserId: String(artifact.user_id)
        };
      });

      if (result.kind === "not_found") {
        reply.code(404);
        return notFoundError("artifact_not_found");
      }
      if (result.kind === "not_ready") {
        reply.code(409);
        return apiError("artifact_not_ready");
      }

      return serialize(DownloadHandleEnvelopeSchema, {
        download: {
          token: result.token,
          url: `/downloads/${result.token}`,
          expiresAt: result.expiresAt
        }
      });
    })
  );
}
