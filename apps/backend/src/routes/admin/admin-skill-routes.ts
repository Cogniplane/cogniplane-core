import { parseRequestInput } from "../../lib/route-validation.js";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";

import {
  AdminSkillEnvelopeSchema,
  AdminSkillReleaseImpactRequestSchema,
  AdminSkillReleaseImpactResponseSchema,
  AdminSkillReleaseSnapshotRequestSchema,
  AdminSkillsListResponseSchema,
  SkillMarketplaceResponseSchema
} from "@cogniplane/shared-types";

import { apiError, requestError } from "../../lib/http-errors.js";
import { isFileTooLargeError } from "../../lib/multipart-errors.js";
import { serialize } from "../../lib/serialize-response.js";
import {
  activateSkillRevisionBodySchema,
  cleanupSkillRevisionsBodySchema,
  githubImportBodySchema,
  inlineSkillImportBodySchema,
  skillRevisionParamsSchema
} from "./admin-route-schemas.js";
import { adminAuditEvent, respondAdminNotFound, withAdmin } from "../../lib/admin-guard.js";
import { adminIdSchema, configError, respondAdminMutationError } from "./admin-route-helpers.js";
import type { ActivationTracker } from "../../services/activation-tracker.js";
import { AdminConfigError } from "../../services/admin-config-error.js";
import type { AuditEventStore } from "../../services/audit-event-store.js";
import type { DynamicConfigService } from "../../services/dynamic-config-service.js";
import type { DataRouteControl } from "../../services/data-route-control.js";
import {
  GithubConnectionNotConfiguredError,
  type GithubConnectionService
} from "../../services/integrations/github/github-connection-service.js";
import type { SkillMarketplaceService } from "../../services/skills/skill-marketplace-service.js";
import type { SkillBundleStorage } from "../../services/skills/skill-bundle-storage.js";
import { SkillLifecycleService } from "../../services/skills/skill-lifecycle-service.js";
import { SkillReleaseImpactNotFoundError, SkillReleaseSnapshotConflictError,
  type SkillReleaseImpactStore } from "../../services/skills/skill-release-impact-store.js";
import {
  SKILL_FILE_PREVIEW_LIMIT_BYTES,
  readSkillRevisionFile
} from "../../services/skills/skill-revision-file-reader.js";
import type { AppDependencies } from "../../app-dependencies.js";
const skillIdParamsSchema = z.object({ skillId: adminIdSchema });
const skillRevisionFileQuerySchema = z.object({
  path: z.string().min(1).max(1024)
});

function respondSkillConfigError(reply: FastifyReply, error: unknown) {
  if (error instanceof SkillReleaseSnapshotConflictError) {
    return reply.code(409).send(apiError("skill_release_conflict",error.message));
  }
  if (error instanceof AdminConfigError) {
    reply.code(400);
    return configError(error.message);
  }

  // Unexpected error: rethrow so the global error handler logs it and
  // returns an opaque 500 instead of leaking the raw message.
  throw error;
}

function respondSkillUploadTooLarge(reply: FastifyReply) {
  reply.code(413);
  return apiError("skill_import_too_large", "Skill import exceeds size limit.");
}

export type AdminSkillRouteStores = {
    skillReleaseImpact?: Pick<SkillReleaseImpactStore,"preview">;
    dynamicConfig: Pick<
      DynamicConfigService,
      | "listSkills"
      | "disableSkill"
      | "setSkillPublished"
      | "listSkillRevisions"
      | "getSkillRevision"
      | "importSkillBundleFromZip"
      | "importSkillBundleFromGithub"
      | "importSkillBundleFromInline"
      | "activateSkillRevision"
      | "cleanupInactiveSkillRevisions"
    >;
    skillMarketplace: Pick<SkillMarketplaceService, "getCatalog">;
    auditEvents: Pick<AuditEventStore, "create">;
    skillBundleStorage: Pick<SkillBundleStorage, "materializeBundle">;
    githubConnections?: Pick<GithubConnectionService, "getRuntimeCredentials">;
    tenantSettings?: {
      getMarketplaceManifestUrl(tenantId: string): Promise<string | null>;
    };
    // Optional: when present, the skill list is decorated with adoption
    // counts (last 30 days) per skill. Failures are swallowed — counts are
    // decorative. Tests that don't supply it just get skills with no counts.
    activations?: Pick<ActivationTracker, "countSkillActivations">;
    /**
     * Step-up and owner notice of a release (activate a revision, publish):
     * a released skill gives its instructions to users' agents, and it stays
     * after the victim of a stolen token signs out.
     */
    dataRoutes: Pick<DataRouteControl, "requireStepUp" | "ownerNotice">;
};

export async function registerAdminSkillRoutes(
  app: FastifyInstance,
  stores: AdminSkillRouteStores
): Promise<void> {
  const ACTIVATION_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
  const skillLifecycle = new SkillLifecycleService(stores.dynamicConfig, stores.auditEvents);

  app.post("/admin/skills/:skillId/release-impact", withAdmin(app, async (request,reply) => {
    const params=parseRequestInput(reply,skillIdParamsSchema,request.params);
    if (!params.ok) return params.response;
    const body=parseRequestInput(reply,AdminSkillReleaseImpactRequestSchema,request.body);
    if (!body.ok) return body.response;
    if (!stores.skillReleaseImpact) throw new Error("Skill release impact store is unavailable.");
    try {
      const impact=await stores.skillReleaseImpact.preview(request.auth.tenantId,params.value.skillId,body.value);
      reply.header("cache-control","private, no-store");
      return serialize(AdminSkillReleaseImpactResponseSchema,impact);
    } catch(error) {
      if (error instanceof SkillReleaseImpactNotFoundError) return reply.code(404).send(apiError("skill_not_found",error.message));
      if (error instanceof SkillReleaseSnapshotConflictError) return reply.code(409).send(apiError("skill_release_conflict",error.message));
      throw error;
    }
  }));

  app.get("/admin/skills", withAdmin(app, async (request) => {
    const skills = await stores.dynamicConfig.listSkills(request.auth.tenantId, true);
    if (!stores.activations) {
      return serialize(AdminSkillsListResponseSchema, { skills });
    }
    let counts:
      | Awaited<ReturnType<ActivationTracker["countSkillActivations"]>>
      | null = null;
    try {
      counts = await stores.activations.countSkillActivations(
        request.auth.tenantId,
        ACTIVATION_WINDOW_MS
      );
    } catch (err) {
      // Counts are decorative. If the activations table errored, log and
      // serve skills without counts rather than failing the whole list.
      app.log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "admin-skill-routes: failed to read activation counts; returning skills without counts"
      );
    }
    if (!counts) {
      return serialize(AdminSkillsListResponseSchema, { skills });
    }
    return serialize(AdminSkillsListResponseSchema, {
      skills: skills.map((skill) => {
        const entry = counts!.get(skill.skillId);
        return {
          ...skill,
          invokedSessions30d: entry?.invokedSessions ?? 0,
          materializedSessions30d: entry?.materializedSessions ?? 0
        };
      })
    });
  }));

  app.get("/admin/skills/marketplace", withAdmin(app, async (request) => {
    const tenantId = request.auth.tenantId;

    const [orgManifestUrl, githubToken] = await Promise.all([
      stores.tenantSettings?.getMarketplaceManifestUrl(tenantId).catch(() => null) ?? Promise.resolve(null),
      stores.githubConnections
        ? stores.githubConnections.getRuntimeCredentials(tenantId, request.auth.userId)
            .then((creds) => creds?.token ?? null)
            .catch((err) => {
              if (err instanceof GithubConnectionNotConfiguredError) return null;
              app.log.warn({ err }, "Failed to get GitHub user token for marketplace; proceeding without auth");
              return null;
            })
        : Promise.resolve(null)
    ]);

    const catalog = await stores.skillMarketplace.getCatalog(
      orgManifestUrl ? { manifestUrl: orgManifestUrl, githubToken: githubToken ?? undefined } : undefined
    );

    return serialize(SkillMarketplaceResponseSchema, { marketplace: catalog });
  }));

  app.post("/admin/skills/:skillId/disable", withAdmin(app, async (request, reply) => {
    const paramsResult = parseRequestInput(reply, skillIdParamsSchema, request.params);
    if (!paramsResult.ok) {
      return paramsResult.response;
    }
    const bodyResult=parseRequestInput(reply,AdminSkillReleaseSnapshotRequestSchema,request.body ?? {});
    if (!bodyResult.ok) return bodyResult.response;

    try {
      const skill = await stores.dynamicConfig.disableSkill(request.auth.tenantId, paramsResult.value.skillId,
        bodyResult.value.expectedSnapshot, {
          audit: (disabled) => adminAuditEvent(request, "admin.skill.disabled",
            { skillId: disabled.skillId, version: disabled.version })
        });
      if (!skill) {
        return respondAdminNotFound(reply, "skill_not_found");
      }

      return serialize(AdminSkillEnvelopeSchema, { skill });
    } catch (error) {
      if (error instanceof SkillReleaseSnapshotConflictError) return respondSkillConfigError(reply,error);
      return respondAdminMutationError(reply, error, "Skill cannot be disabled.");
    }
  }));

  app.post("/admin/skills/import/zip", withAdmin(app, async (request, reply) => {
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
      if (isFileTooLargeError(error)) {
        return respondSkillUploadTooLarge(reply);
      }
      throw error;
    }

    if (!file) {
      reply.code(400);
      return configError("A zip file upload is required.");
    }

    const fileName = file.filename ?? "skill.zip";
    // toBuffer() rejects when the stream exceeds the multipart fileSize limit
    // while buffering — that's a 413, not an internal error. Anything else
    // (malformed multipart, stream failure) rethrows to the global handler.
    let archiveBuffer: Buffer;
    try {
      archiveBuffer = await file.toBuffer();
    } catch (error) {
      if (isFileTooLargeError(error)) {
        return respondSkillUploadTooLarge(reply);
      }
      throw error;
    }

    try {
      const imported = await skillLifecycle.importSkillBundleFromZip(request.auth.tenantId, {
        archiveBuffer,
        originalFileName: fileName,
        actorUserId: request.auth.userId
      });

      reply.code(201);
      return imported;
    } catch (error) {
      return respondSkillConfigError(reply, error);
    }
  }));

  app.post("/admin/skills/import/github", withAdmin(app, async (request, reply) => {
    const bodyResult = parseRequestInput(reply, githubImportBodySchema, request.body);
    if (!bodyResult.ok) {
      return bodyResult.response;
    }

    const githubToken = stores.githubConnections
      ? await stores.githubConnections
          .getRuntimeCredentials(request.auth.tenantId, request.auth.userId)
          .then((creds) => creds?.token ?? undefined)
          .catch((err) => {
            if (err instanceof GithubConnectionNotConfiguredError) return undefined;
            app.log.warn({ err }, "Failed to get GitHub user token; proceeding without auth");
            return undefined;
          })
      : undefined;

    try {
      const imported = await skillLifecycle.importSkillBundleFromGithub(request.auth.tenantId, {
        githubUrl: bodyResult.value.githubUrl,
        ref: bodyResult.value.ref,
        subdirectory: bodyResult.value.subdirectory,
        actorUserId: request.auth.userId,
        githubToken
      });

      reply.code(201);
      return imported;
    } catch (error) {
      return respondSkillConfigError(reply, error);
    }
  }));

  app.post("/admin/skills/import/inline", withAdmin(app, async (request, reply) => {
    const bodyResult = parseRequestInput(reply, inlineSkillImportBodySchema, request.body);
    if (!bodyResult.ok) {
      return bodyResult.response;
    }

    try {
      const imported = await skillLifecycle.importSkillBundleFromInline(request.auth.tenantId, {
        skillId: bodyResult.value.skillId,
        skillName: bodyResult.value.skillName,
        description: bodyResult.value.description,
        instructions: bodyResult.value.instructions,
        actorUserId: request.auth.userId
      });

      reply.code(201);
      return imported;
    } catch (error) {
      return respondSkillConfigError(reply, error);
    }
  }));

  app.get("/admin/skills/:skillId/revisions", withAdmin(app, async (request, reply) => {
    const paramsResult = parseRequestInput(reply, skillIdParamsSchema, request.params);
    if (!paramsResult.ok) {
      return paramsResult.response;
    }

    return {
      revisions: await stores.dynamicConfig.listSkillRevisions(request.auth.tenantId, paramsResult.value.skillId)
    };
  }));

  app.get(
    "/admin/skills/:skillId/revisions/:skillRevisionId/files",
    withAdmin(app, async (request, reply) => {
      const paramsResult = parseRequestInput(reply, skillRevisionParamsSchema, request.params);
      if (!paramsResult.ok) {
        return paramsResult.response;
      }

      const queryParse = skillRevisionFileQuerySchema.safeParse(request.query);
      if (!queryParse.success) {
        reply.code(400);
        return requestError(
          queryParse.error.issues.map((issue) => ({
            path: issue.path.join(".") || "path",
            message: issue.message
          }))
        );
      }

      const revision = await stores.dynamicConfig.getSkillRevision(
        request.auth.tenantId,
        paramsResult.value.skillId,
        paramsResult.value.skillRevisionId
      );
      if (!revision) {
        return respondAdminNotFound(reply, "skill_revision_not_found");
      }

      const preview = await readSkillRevisionFile({
        revision,
        requestedPath: queryParse.data.path,
        skillBundleStorage: stores.skillBundleStorage
      });

      if (preview.kind === "not_found") {
        return respondAdminNotFound(reply, "skill_revision_file_not_found");
      }

      if (preview.kind === "too_large") {
        reply.code(413);
        return {
          ...apiError(
            "skill_revision_file_too_large",
            `File is ${preview.sizeBytes} bytes, exceeds ${preview.limitBytes}-byte preview limit.`
          ),
          sizeBytes: preview.sizeBytes,
          limitBytes: preview.limitBytes
        };
      }

      return {
        file: {
          path: preview.filePath,
          sizeBytes: preview.sizeBytes,
          encoding: preview.encoding,
          contentType: preview.contentType,
          content: preview.content
        },
        limitBytes: SKILL_FILE_PREVIEW_LIMIT_BYTES
      };
    })
  );

  app.post(
    "/admin/skills/:skillId/revisions/:skillRevisionId/activate",
    withAdmin(app, async (request, reply) => {
      const paramsResult = parseRequestInput(reply, skillRevisionParamsSchema, request.params);
      if (!paramsResult.ok) {
        return paramsResult.response;
      }

      const bodyResult = parseRequestInput(reply, activateSkillRevisionBodySchema, request.body ?? {});
      if (!bodyResult.ok) {
        return bodyResult.response;
      }
      const { skillId } = paramsResult.value;
      if (!(await stores.dataRoutes.requireStepUp(request, reply, "POST /admin/skills/:skillId/revisions/:skillRevisionId/activate"))) {
        return reply;
      }

      try {
        // The owner notice commits with the release.
        const activated = await skillLifecycle.activateSkillRevision(request.auth.tenantId, {
          skillId,
          skillRevisionId: paramsResult.value.skillRevisionId,
          actorUserId: request.auth.userId,
          reviewNotes: bodyResult.value.reviewNotes ?? null,
          audience: bodyResult.value.audience,
          expectedSnapshot: bodyResult.value.expectedSnapshot,
          alsoInTransaction: stores.dataRoutes.ownerNotice(request, {
            setting: "skill_release", skillId, change: "revision_activated", audience: bodyResult.value.audience ?? null
          })
        });

        if (!activated) {
          return respondAdminNotFound(reply, "skill_revision_not_found");
        }

        return activated;
      } catch (error) {
        return respondSkillConfigError(reply, error);
      }
    })
  );

  app.post("/admin/skills/:skillId/publish", withAdmin(app, async (request, reply) => {
    const paramsResult = parseRequestInput(reply, skillIdParamsSchema, request.params);
    if (!paramsResult.ok) {
      return paramsResult.response;
    }
    const bodyResult=parseRequestInput(reply,AdminSkillReleaseSnapshotRequestSchema,request.body ?? {});
    if (!bodyResult.ok) return bodyResult.response;
    const { skillId } = paramsResult.value;
    if (!(await stores.dataRoutes.requireStepUp(request, reply, "POST /admin/skills/:skillId/publish"))) return reply;

    try {
      // The owner notice commits with the release.
      const skill = await stores.dynamicConfig.setSkillPublished(request.auth.tenantId, skillId, true,
        bodyResult.value.expectedSnapshot, {
          audit: (published) => adminAuditEvent(request, "admin.skill.published",
            { skillId: published.skillId, version: published.version }),
          alsoInTransaction: stores.dataRoutes.ownerNotice(request, { setting: "skill_release", skillId, change: "published", audience: "members" })
        });
      if (!skill) {
        return respondAdminNotFound(reply, "skill_not_found");
      }

      return serialize(AdminSkillEnvelopeSchema, { skill });
    } catch (error) {
      if (error instanceof SkillReleaseSnapshotConflictError) return respondSkillConfigError(reply,error);
      return respondAdminMutationError(reply, error, "Skill cannot be published.");
    }
  }));

  app.post("/admin/skills/:skillId/unpublish", withAdmin(app, async (request, reply) => {
    const paramsResult = parseRequestInput(reply, skillIdParamsSchema, request.params);
    if (!paramsResult.ok) {
      return paramsResult.response;
    }
    const bodyResult=parseRequestInput(reply,AdminSkillReleaseSnapshotRequestSchema,request.body ?? {});
    if (!bodyResult.ok) return bodyResult.response;

    try {
      const skill = await stores.dynamicConfig.setSkillPublished(request.auth.tenantId, paramsResult.value.skillId, false,
        bodyResult.value.expectedSnapshot, {
          audit: (unpublished) => adminAuditEvent(request, "admin.skill.unpublished",
            { skillId: unpublished.skillId, version: unpublished.version })
        });
      if (!skill) {
        return respondAdminNotFound(reply, "skill_not_found");
      }

      return serialize(AdminSkillEnvelopeSchema, { skill });
    } catch (error) {
      if (error instanceof SkillReleaseSnapshotConflictError) return respondSkillConfigError(reply,error);
      return respondAdminMutationError(reply, error, "Skill cannot be unpublished.");
    }
  }));

  app.post("/admin/skills/revisions/cleanup", withAdmin(app, async (request, reply) => {
    const bodyResult = parseRequestInput(reply, cleanupSkillRevisionsBodySchema, request.body);
    if (!bodyResult.ok) {
      return bodyResult.response;
    }

    try {
      const report = await skillLifecycle.cleanupInactiveSkillRevisions(request.auth.tenantId, {
        actorUserId: request.auth.userId,
        dryRun: bodyResult.value?.dryRun ?? false
      });

      return { report };
    } catch (error) {
      return respondSkillConfigError(reply, error);
    }
  }));

}

/** The skill routes' dependencies, taken from the app dependencies they use. */
export function buildAdminSkillRouteStores(
  deps: Pick<
    AppDependencies,
    | "dynamicConfig"
    | "skillReleaseImpact"
    | "skillMarketplace"
    | "auditEvents"
    | "skillBundleStorage"
    | "githubConnectionService"
    | "tenantOrgSettings"
    | "activationTracker"
  >,
  controls: Pick<AdminSkillRouteStores, "dataRoutes">
): AdminSkillRouteStores {
  return {
    dynamicConfig: deps.dynamicConfig,
    skillReleaseImpact: deps.skillReleaseImpact,
    skillMarketplace: deps.skillMarketplace,
    auditEvents: deps.auditEvents,
    skillBundleStorage: deps.skillBundleStorage,
    githubConnections: deps.githubConnectionService,
    tenantSettings: {
      async getMarketplaceManifestUrl(tenantId: string): Promise<string | null> {
        return (await deps.tenantOrgSettings.get(tenantId)).skillMarketplaceManifestUrl;
      }
    },
    activations: deps.activationTracker,
    dataRoutes: controls.dataRoutes
  };
}
