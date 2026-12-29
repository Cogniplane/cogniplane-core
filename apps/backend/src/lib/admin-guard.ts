import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { ensureUser } from "./db.js";
import { apiError, notFoundError } from "./http-errors.js";
import type { AuditEventInput, AuditEventStore } from "../services/audit-event-store.js";
import type { AuditEventType } from "../services/audit-event-types.js";

export async function requireAdmin(
  app: FastifyInstance,
  request: FastifyRequest,
  reply: FastifyReply
): Promise<boolean> {
  if (!request.auth.isAdmin) {
    reply.code(403).send(apiError("admin_required"));
    return false;
  }
  await ensureUser(app.db, request.auth.userId);

  return true;
}

export function withAdmin(
  app: FastifyInstance,
  handler: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>
) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await requireAdmin(app, request, reply))) {
      return;
    }

    return handler(request, reply);
  };
}

export function respondAdminNotFound(reply: FastifyReply, errorCode: string) {
  reply.code(404);
  return notFoundError(errorCode);
}

/**
 * The audit event of an admin change, for a store that writes it in the
 * change's transaction: the acting admin, the request's address and agent,
 * and no session.
 */
export function adminAuditEvent(
  request: FastifyRequest,
  type: AuditEventType,
  payload: Record<string, unknown>,
  extra?: Pick<AuditEventInput, "alsoInTransaction">
): AuditEventInput {
  return {
    tenantId: request.auth.tenantId,
    sessionId: null,
    userId: request.auth.userId,
    type,
    payload,
    ipAddress: request.ip,
    userAgent: request.headers["user-agent"] ?? null,
    ...(extra?.alsoInTransaction ? { alsoInTransaction: extra.alsoInTransaction } : {})
  };
}

/**
 * Writes an admin audit event in a transaction of its own. Only for an admin
 * action with no database change to join, such as a runtime teardown:
 * `audit-event-sites.test.ts` lists each call.
 */
export async function createAdminAuditEvent(
  auditEvents: Pick<AuditEventStore, "create">,
  input: {
    tenantId: string;
    userId: string;
    type: AuditEventType;
    payload: Record<string, unknown>;
    ipAddress?: string | null;
    userAgent?: string | null;
  }
) {
  await auditEvents.create({
    tenantId: input.tenantId,
    sessionId: null,
    userId: input.userId,
    type: input.type,
    payload: input.payload,
    ipAddress: input.ipAddress,
    userAgent: input.userAgent
  });
}
