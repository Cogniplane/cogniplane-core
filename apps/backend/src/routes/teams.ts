import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { TeamChangeSchema, TeamCommitSchema, TeamDirectorySchema, TeamPreviewSchema } from "@cogniplane/shared-types";
import { apiError } from "../lib/http-errors.js";
import { parseRequestInput } from "../lib/route-validation.js";
import { serialize } from "../lib/serialize-response.js";
import { TeamError, type TeamStore } from "../services/team-store.js";
import { ApplicationDomainError } from "../services/applications/application-errors.js";

export function registerTeamRoutes(
  app: FastifyInstance,
  teams: TeamStore,
  confirm: (request: FastifyRequest, reply: FastifyReply) => Promise<boolean>
) {
  const actor = (request: FastifyRequest) => ({
    userId: request.auth.userId,
    securityVersion: request.auth.session?.securityVersion
  });
  async function respond(reply: FastifyReply, operation: () => Promise<unknown>) {
    reply.header("Cache-Control", "private, no-store");
    try {
      return reply.send(await operation());
    } catch (error) {
      if (error instanceof TeamError) return reply.code(error.status).send(apiError(error.code, error.message));
      if (error instanceof ApplicationDomainError)
        return reply.code(error.statusCode).send(apiError(error.code, error.message));
      throw error;
    }
  }
  app.get("/teams", async (request, reply) =>
    respond(reply, async () =>
      serialize(TeamDirectorySchema, await teams.directory(request.auth.tenantId, actor(request)))
    )
  );
  app.post("/teams/preview", async (request, reply) => {
    const parsed = parseRequestInput(reply, TeamChangeSchema, request.body);
    if (!parsed.ok) return parsed.response;
    return respond(reply, async () =>
      serialize(TeamPreviewSchema, await teams.preview(request.auth.tenantId, actor(request), parsed.value))
    );
  });
  app.post("/teams/changes", async (request, reply) => {
    const parsed = parseRequestInput(reply, TeamCommitSchema, request.body);
    if (!parsed.ok) return parsed.response;
    if (!(await confirm(request, reply))) return reply;
    const { change, version } = parsed.value;
    return respond(reply, async () =>
      serialize(TeamPreviewSchema, await teams.commit(request.auth.tenantId, actor(request), change, version))
    );
  });
}
