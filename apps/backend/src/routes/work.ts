import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { parseRequestInput } from "../lib/route-validation.js";
import type { McpServerStore } from "../services/mcp-server-store.js";
import { type SessionReview, rotateCredential } from "../services/session-review.js";
import { type LocalAuth, isStrongProof, requireStepUp } from "../services/auth/local-auth.js";
import type { SharingStore } from "../services/sharing-store.js";
import {
  ReviewCommandSchema,
  ReviewListSchema,
  RotateCredentialSchema,
  InboxSchema,
  ShareRequestSchema,
  ShareChangeSchema,
  ProjectAudienceSchema,
  WorkResultSchema,
  WorkListSchema
} from "@cogniplane/shared-types";
import type { WorkStore } from "../services/work-store.js";
import { ApplicationDomainError } from "../services/applications/application-errors.js";
import { ProjectAccessError } from "../services/project-access.js";
import { apiError } from "../lib/http-errors.js";
import { serialize } from "../lib/serialize-response.js";

export function registerWorkRoutes(
  app: FastifyInstance,
  work: WorkStore,
  sharing: SharingStore,
  auth: LocalAuth | null | undefined,
  reviews: SessionReview,
  servers?: McpServerStore
) {
  const actor = (r: FastifyRequest) => ({ userId: r.auth.userId, securityVersion: r.auth.session?.securityVersion });
  async function respond(reply: FastifyReply, read: () => Promise<unknown>) {
    reply.header("Cache-Control", "private, no-store");
    try {
      return reply.send(await read());
    } catch (error) {
      if (error instanceof ApplicationDomainError || error instanceof ProjectAccessError)
        return reply
          .code(error instanceof ApplicationDomainError ? error.statusCode : error.status)
          .send(apiError(error.code, error.message));
      throw error;
    }
  }
  app.get("/work/reviews", async (request, reply) =>
    respond(reply, async () => serialize(ReviewListSchema, await reviews.list(request.auth.tenantId, actor(request))))
  );
  app.post("/work/reviews", async (request, reply) => {
    const parsed = parseRequestInput(reply, ReviewCommandSchema, request.body);
    if (!parsed.ok) return parsed.response;
    if (!auth) return reply.code(403).send({ error: "step_up_required" });
    const proof = await requireStepUp(request, reply, auth, "POST /work/reviews");
    if (!proof) return reply;
    if (!isStrongProof(proof)) return reply.code(403).send({ error: "strong_step_up_required" });
    return respond(reply, async () =>
      serialize(WorkResultSchema, await reviews.change(request.auth.tenantId, actor(request), parsed.value))
    );
  });
  app.post("/work/credentials", async (request, reply) => {
    const parsed = parseRequestInput(reply, RotateCredentialSchema, request.body);
    if (!parsed.ok) return parsed.response;
    if (!auth) return reply.code(403).send({ error: "step_up_required" });
    const proof = await requireStepUp(request, reply, auth, "POST /work/credentials");
    if (!proof) return reply;
    if (!servers || !isStrongProof(proof)) return reply.code(403).send({ error: "strong_step_up_required" });
    return respond(reply, async () =>
      serialize(
        WorkResultSchema,
        await rotateCredential(servers, auth.mail, request.auth.tenantId, actor(request), parsed.value)
      )
    );
  });
  app.get("/work/audience", async (request, reply) => {
    const parsed = parseRequestInput(reply, z.object({ projectId: z.string().min(1).max(256) }), request.query);
    if (!parsed.ok) return parsed.response;
    return respond(reply, async () =>
      serialize(
        ProjectAudienceSchema,
        await sharing.audience({ ...actor(request), tenantId: request.auth.tenantId, ...parsed.value })
      )
    );
  });
  app.post("/work/requests", async (request, reply) => {
    const parsed = parseRequestInput(reply, ShareRequestSchema, request.body);
    if (!parsed.ok) return parsed.response;
    return respond(reply, async () =>
      serialize(
        WorkResultSchema,
        await sharing.request(
          { ...actor(request), tenantId: request.auth.tenantId, projectId: parsed.value.projectId },
          parsed.value
        )
      )
    );
  });
  app.post("/work/changes", async (request, reply) => {
    const parsed = parseRequestInput(reply, ShareChangeSchema, request.body);
    if (!parsed.ok) return parsed.response;
    if (!auth) return reply.code(403).send({ error: "step_up_required" });
    if (!(await requireStepUp(request, reply, auth, "POST /work/changes"))) return reply;
    const { projectId, version, change } = parsed.value;
    return respond(reply, async () =>
      serialize(
        WorkResultSchema,
        await sharing.change({ ...actor(request), tenantId: request.auth.tenantId, projectId }, version, change)
      )
    );
  });
  app.get("/work/inbox", async (request, reply) =>
    respond(reply, async () => serialize(InboxSchema, await work.inbox(request.auth.tenantId, actor(request))))
  );
  app.get("/work", async (request, reply) =>
    respond(reply, async () => serialize(WorkListSchema, await work.list(request.auth.tenantId, actor(request))))
  );
}
