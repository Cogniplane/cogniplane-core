import { toArtifactResponse } from "../services/artifacts/artifact-response.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  ProjectNameSchema,
  ProjectInstructionsUpdateSchema,
  ProjectInstructionsStatusSchema,
  ProjectSchema,
  ProjectApprovalModeUpdateSchema,
  ProjectAgentFileModeUpdateSchema,
  ArtifactsListResponseSchema,
  ProjectsResponseSchema,
  ProjectDetailSchema,
  SESSION_TRASH_RETENTION_DAYS,
  SessionEnvelopeSchema,
  SessionsListResponseSchema
} from "@cogniplane/shared-types";
import { ProjectAccessError } from "../services/project-access.js";
import {
  decodeProjectListCursor,
  PROJECT_LIST_DEFAULT_LIMIT,
  PROJECT_LIST_MAX_LIMIT,
  projectListFilter
} from "../services/project-store.js";
import { SessionListCursorSchema } from "../services/session-store.js";
import type { AppDependencies } from "../app-dependencies.js";
import { ensureUser } from "../lib/db.js";
import { parseRequestInput } from "../lib/route-validation.js";
import { serialize } from "../lib/serialize-response.js";
import { apiError, notFoundError } from "../lib/http-errors.js";

export type ProjectRouteStores = Pick<
  AppDependencies,
  | "projects"
  | "sessions"
  | "artifacts"
  | "activeTurns"
  | "runtimeAdapter"
  | "limits"
  | "auditEvents"
>;
// The chats that a project lists: normal chats, and the chats of the runs of
// a project schedule (docs/architecture/runtime.md#project-schedules), so the
// members read each run and an editor can stop or delete it.
const PROJECT_CHAT_PURPOSES = ["normal", "scheduled"];
const projectParams = z.object({ projectId: z.string().uuid() });
const projectSessionsQuery = z.object({
  status: z.enum(["active", "archived", "deleted"]).default("active"),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(1000).transform((value, ctx) => {
    try {
      return SessionListCursorSchema.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
    } catch {
      ctx.addIssue({ code: "custom", message: "Invalid session cursor" });
      return z.NEVER;
    }
  }).optional()
}).strict();
const sessionBody = z
  .object({
    sessionId: z.string().uuid(),
    // Accept the legacy flag only to return an explicit detachment error.
    attach: z.boolean().optional(),
    confirmAudience: z.boolean().default(false)
  })
  .strict();
export async function registerProjectRoutes(app: FastifyInstance, stores: ProjectRouteStores) {
  await app.register(async (routes) => {
    routes.setErrorHandler((error, _request, reply) => {
      if (error instanceof ProjectAccessError)
        return reply.code(error.status).send(apiError(error.code, error.message));
      throw error;
    });
    await registerScopedProjectRoutes(routes, stores);
  });
}

async function registerScopedProjectRoutes(app: FastifyInstance, stores: ProjectRouteStores) {
  const owned = async (request: FastifyRequest, reply: FastifyReply, active = false, editor = false) => {
    const parsed = parseRequestInput(reply, projectParams, request.params);
    if (!parsed.ok) {
      reply.send(parsed.response);
      return null;
    }
    const { tenantId, userId } = request.auth;
    const project = await (editor ? stores.projects.getEditable : stores.projects.getOwned)
      .call(stores.projects, tenantId, userId, parsed.value.projectId);
    if (!project) {
      // A member who can read the project lacks the role; anyone else must not
      // learn that the project exists.
      if (await stores.projects.getReadable(tenantId, userId, parsed.value.projectId)) {
        reply.code(403).send(apiError("project_role_required", "Your project role does not allow this action."));
      } else {
        reply.code(404).send(notFoundError("project_not_found"));
      }
      return null;
    }
    if (active && project.archivedAt) {
      reply.code(409).send(apiError("project_archived", "Restore the project before changing it."));
      return null;
    }
    return { tenantId, userId, project };
  };
  const limited = async (
    request: FastifyRequest,
    reply: FastifyReply,
    resource: "session_create" | "artifact_upload"
  ) => {
    const error = await stores.limits.consumeRateLimit({ ...request.auth, resource });
    if (!error) return false;
    reply
      .header("retry-after", Math.max(1, Math.ceil(error.retryAfterMs / 1000)))
      .code(429)
      .send(error);
    return true;
  };
  app.get("/projects", async (request, reply) => {
    const query = parseRequestInput(
      reply,
      z
        .object({
          archived: z.enum(["true", "false"]).optional(),
          // Only the projects where the member is an editor or owner: the
          // projects that a scheduled job of the member can run in.
          editable: z.enum(["true", "false"]).optional(),
          q: z.string().trim().max(200).optional(),
          limit: z.coerce.number().int().min(1).max(PROJECT_LIST_MAX_LIMIT).default(PROJECT_LIST_DEFAULT_LIMIT),
          cursor: z.string().min(1).max(1000).optional()
        })
        .strict(),
      request.query
    );
    if (!query.ok) return query.response;
    const filters = {
      archived: query.value.archived === "true", q: query.value.q,
      ...(query.value.editable === "true" ? { editable: true } : {})
    };
    const cursor = query.value.cursor ? decodeProjectListCursor(query.value.cursor) : null;
    if (query.value.cursor && (!cursor || cursor.filter !== projectListFilter(filters))) {
      return reply.code(400).send(apiError("invalid_cursor", "Reload the project list and try again."));
    }
    reply.header("cache-control", "private, no-store");
    return serialize(ProjectsResponseSchema, await stores.projects.list(
      request.auth.tenantId, request.auth.userId, { ...filters, limit: query.value.limit, cursor }
    ));
  });
  app.get("/projects/:projectId/instructions/status", async (request, reply) => {
    const params = parseRequestInput(reply, projectParams, request.params);
    if (!params.ok) return params.response;
    const status = await stores.projects.getInstructionsStatus(
      request.auth.tenantId, request.auth.userId, params.value.projectId);
    if (!status) return reply.code(404).send(notFoundError("project_not_found"));
    return serialize(ProjectInstructionsStatusSchema, status);
  });
  app.put("/projects/:projectId/instructions", async (request, reply) => {
    const body = parseRequestInput(reply, ProjectInstructionsUpdateSchema, request.body);
    if (!body.ok) return body.response;
    const context = await owned(request, reply, true);
    if (!context) return reply;
    const { tenantId, userId, project } = context;
    if (!await stores.projects.updateInstructions(tenantId, userId, project.projectId,
      body.value.instructions, body.value.expectedRevision)) {
      return reply.code(409).send(apiError("project_instructions_conflict",
        "Instructions changed in another tab. Reload the saved version before trying again."));
    }
    // Ownership can be revoked between the update and this read.
    const updated = await stores.projects.getOwned(tenantId, userId, project.projectId);
    if (!updated) return reply.code(404).send(notFoundError("project_not_found"));
    return serialize(ProjectSchema, updated);
  });
  app.put("/projects/:projectId/approval-mode", async (request, reply) => {
    const body = parseRequestInput(reply, ProjectApprovalModeUpdateSchema, request.body);
    if (!body.ok) return body.response;
    const context = await owned(request, reply, true);
    if (!context) return reply;
    const changed = await stores.projects.setApprovalMode(
      context.tenantId,
      context.userId,
      context.project.projectId,
      body.value.approvalMode
    );
    if (!changed) return reply.code(404).send(notFoundError("project_not_found"));
    const updated = await stores.projects.getOwned(
      context.tenantId,
      context.userId,
      context.project.projectId
    );
    if (!updated) return reply.code(404).send(notFoundError("project_not_found"));
    return serialize(ProjectSchema, updated);
  });
  app.put("/projects/:projectId/agent-file-mode", async (request, reply) => {
    const body = parseRequestInput(reply, ProjectAgentFileModeUpdateSchema, request.body);
    if (!body.ok) return body.response;
    const context = await owned(request, reply, true);
    if (!context) return reply;
    const changed = await stores.projects.setAgentFileMode(
      context.tenantId,
      context.userId,
      context.project.projectId,
      body.value.agentFileMode
    );
    if (!changed) return reply.code(404).send(notFoundError("project_not_found"));
    const updated = await stores.projects.getOwned(
      context.tenantId,
      context.userId,
      context.project.projectId
    );
    if (!updated) return reply.code(404).send(notFoundError("project_not_found"));
    return serialize(ProjectSchema, updated);
  });
  app.put("/projects/:projectId/archive", async (request, reply) => {
    const context = await owned(request, reply);
    if (!context) return reply;
    const body = parseRequestInput(
      reply,
      z.object({ archived: z.boolean() }).strict(),
      request.body
    );
    if (!body.ok) return body.response;
    const changed = await stores.projects.setArchived(
      context.tenantId,
      context.userId,
      context.project.projectId,
      body.value.archived
    );
    if (!changed) return reply.code(404).send(notFoundError("project_not_found"));
    return reply.code(204).send();
  });
  app.post("/projects", async (request, reply) => {
    const body = parseRequestInput(reply, ProjectNameSchema, request.body);
    if (!body.ok) return body.response;
    if (await limited(request, reply, "session_create")) return reply;
    await ensureUser(app.db, request.auth.userId);
    const project = await stores.projects.create(
      request.auth.tenantId,
      request.auth.userId,
      body.value.name,
      request.auth.session?.securityVersion
    );
    reply.code(201);
    return serialize(ProjectSchema, project);
  });
  app.get("/projects/:projectId/sessions", async (request, reply) => {
    const params = parseRequestInput(reply, projectParams, request.params);
    if (!params.ok) return params.response;
    const query = parseRequestInput(reply, projectSessionsQuery, request.query);
    if (!query.ok) return query.response;
    const { tenantId, userId } = request.auth;
    const project = await stores.projects.getReadable(tenantId, userId, params.value.projectId);
    if (!project) return reply.code(404).send(notFoundError("project_not_found"));
    if (query.value.status === "deleted" && !project.canEdit) {
      return reply.code(403).send(apiError("project_edit_required", "Project editor access is required."));
    }
    const trashRetentionDays = stores.sessions.getRetentionDays?.() ?? SESSION_TRASH_RETENTION_DAYS;
    const page = query.value.status === "deleted" && trashRetentionDays === 0
      ? { sessions: [], nextCursor: null }
      : await stores.sessions.listPage(tenantId, userId, {
        ...query.value, projectId: project.projectId, purposes: PROJECT_CHAT_PURPOSES
      });
    reply.header("cache-control", "private, no-store");
    return serialize(SessionsListResponseSchema, { ...page, trashRetentionDays });
  });
  app.get("/projects/:projectId/artifacts", async (request, reply) => {
    const params = parseRequestInput(reply, projectParams, request.params);
    if (!params.ok) return params.response;
    const { tenantId, userId } = request.auth;
    const project = await stores.projects.getReadable(tenantId, userId, params.value.projectId);
    if (!project) return reply.code(404).send(notFoundError("project_not_found"));
    reply.header("cache-control", "private, no-store");
    return serialize(ArtifactsListResponseSchema, {
      artifacts: (await stores.artifacts.listByProject(tenantId, userId, project.projectId)).map(toArtifactResponse)
    });
  });
  app.get("/projects/:projectId", async (request, reply) => {
    const params = parseRequestInput(reply, projectParams, request.params);
    if (!params.ok) return params.response;
    const { tenantId, userId } = request.auth;
    const project = await stores.projects.getReadable(tenantId, userId, params.value.projectId);
    if (!project) return reply.code(404).send(notFoundError("project_not_found"));
    const [activeSessions, archivedSessions, files] = await Promise.all([
      stores.sessions.listPage(tenantId, userId, {
        purposes: PROJECT_CHAT_PURPOSES,
        projectId: project.projectId
      }),
      stores.sessions.listPage(tenantId, userId, {
        purposes: PROJECT_CHAT_PURPOSES,
        status: "archived",
        projectId: project.projectId
      }),
      stores.artifacts.listByProject(tenantId, userId, project.projectId)
    ]);
    const trashRetentionDays = stores.sessions.getRetentionDays?.() ?? SESSION_TRASH_RETENTION_DAYS;
    const trash = project.canEdit && trashRetentionDays > 0
      ? await stores.sessions.listPage(tenantId, userId, {
        purposes: PROJECT_CHAT_PURPOSES,
        status: "deleted",
        projectId: project.projectId,
      })
      : { sessions: [], nextCursor: null };
    const activity = stores.auditEvents.listProjectActivity
      ? await stores.auditEvents.listProjectActivity(tenantId, project.projectId)
      : [];
    reply.header("cache-control", "private, no-store");
    return serialize(ProjectDetailSchema, {
      project,
      sessions: [...activeSessions.sessions, ...archivedSessions.sessions],
      sessionCursors: { active: activeSessions.nextCursor, archived: archivedSessions.nextCursor },
      files,
      canManage: project.canManage,
      canEdit: project.canEdit,
      trash: { ...trash, retentionDays: trashRetentionDays },
      activity
    });
  });
  app.put("/projects/:projectId", async (request, reply) => {
    const body = parseRequestInput(reply, ProjectNameSchema, request.body);
    if (!body.ok) return body.response;
    const context = await owned(request, reply, true);
    if (!context) return reply;
    const project = await stores.projects.rename(
      context.tenantId,
      context.userId,
      context.project.projectId,
      body.value.name
    );
    if (!project) {
      reply.code(404);
      return notFoundError("project_not_found");
    }
    return serialize(ProjectSchema, project);
  });
  app.post("/projects/:projectId/sessions", async (request, reply) => {
    const context = await owned(request, reply, true, true);
    if (!context) return reply;
    const body = parseRequestInput(reply, ProjectNameSchema, request.body);
    if (!body.ok) return body.response;
    if (await limited(request, reply, "session_create")) return reply;
    const { tenantId, userId, project } = context;
    await ensureUser(app.db, userId);
    const id = await stores.projects.createSession(
      tenantId,
      userId,
      project.projectId,
      body.value.name
    );
    if (!id) {
      reply.code(404);
      return notFoundError("project_not_found");
    }
    reply.code(201);
    return serialize(SessionEnvelopeSchema, {
      session: await stores.sessions.getOwned(tenantId, id, userId)
    });
  });
  app.put("/projects/:projectId/sessions", async (request, reply) => {
    const context = await owned(request, reply, false, true);
    if (!context) return reply;
    const body = parseRequestInput(reply, sessionBody, request.body);
    if (!body.ok) return body.response;
    const { tenantId, userId, project } = context;
    const session = await stores.sessions.getOwned(tenantId, body.value.sessionId, userId);
    if (!session || session.status !== "active" || session.purpose !== "normal") {
      reply.code(404);
      return notFoundError("session_not_found");
    }
    if (body.value.attach === false) {
      return reply.code(409).send(apiError("project_session_detach_forbidden",
        "Sessions cannot be removed from their project."));
    }
    if (session.projectId && session.projectId !== project.projectId) {
      return reply.code(409).send(apiError("project_session_move_forbidden",
        "Sessions cannot move between projects."));
    }
    if (project.archivedAt) {
      return reply.code(409).send(apiError("project_archived",
        "Restore the project before adding a session."));
    }
    if (!session.projectId && !body.value.confirmAudience) {
      return reply.code(409).send(apiError("project_audience_confirmation_required",
        "Confirm that this conversation and its attachments will follow project access. The session cannot be moved or detached afterward."));
    }
    const release = stores.runtimeAdapter.hasActiveTurn(session.sessionId)
      ? null
      : stores.activeTurns.reserveMutation(session.sessionId);
    if (!release) {
      reply.code(409);
      return apiError("session_busy", "Finish the current turn before adding this session to a project.");
    }
    try {
      const attached = await stores.projects.setSession(tenantId, userId, project.projectId, session.sessionId);
      if (attached === "busy") {
        reply.code(409);
        return apiError("session_busy", "Finish the current turn before adding this session to a project.");
      }
      if (!attached) {
        reply.code(409);
        return apiError("project_conflict", "The session changed. Reload and try again.");
      }
      return reply.code(204).send();
    } finally {
      release();
    }
  });
}
