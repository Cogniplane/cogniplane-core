import type { FastifyReply, FastifyRequest } from "fastify";

import type { LimitExceededErrorPayload, RequestLimitsInterface } from "../services/request-limits.js";

type Limits = Pick<RequestLimitsInterface, "consumeRateLimit">;

/**
 * Count one call to a member read that does heavy work on each call: a PDF
 * text preview or an MCP App resource. All these routes use
 * the same `resource_read` counters for the authenticated user and tenant, so
 * a client cannot get more calls by moving between routes. Call it after input
 * validation and before any lookup.
 *
 * Over the limit, it sets status 429 and `retry-after` and returns the payload;
 * the caller returns it to Fastify. Otherwise it returns null. When the limit
 * store is down, `RequestLimitsUnavailableError` propagates to `handleAppError`,
 * which sends a 503.
 */
export function consumeResourceRead(
  limits: Limits,
  request: FastifyRequest,
  reply: FastifyReply
): Promise<LimitExceededErrorPayload | null> {
  return consume(limits, request, reply, "resource_read");
}

/**
 * Count one call of the PDF page preview: a page count or a rendered page. The
 * artifact routes and the project file version routes share the
 * `pdf_page_preview` counters. The result is the same as for
 * `consumeResourceRead`.
 */
export function consumePdfPagePreview(
  limits: Limits,
  request: FastifyRequest,
  reply: FastifyReply
): Promise<LimitExceededErrorPayload | null> {
  return consume(limits, request, reply, "pdf_page_preview");
}

async function consume(
  limits: Limits,
  request: FastifyRequest,
  reply: FastifyReply,
  resource: "resource_read" | "pdf_page_preview"
): Promise<LimitExceededErrorPayload | null> {
  const { userId, tenantId } = request.auth;
  const limited = await limits.consumeRateLimit({ resource, userId, tenantId });
  if (limited) {
    reply.code(429);
    reply.header("retry-after", Math.max(1, Math.ceil(limited.retryAfterMs / 1000)));
  }
  return limited;
}
