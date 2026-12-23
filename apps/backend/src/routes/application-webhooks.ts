import { Buffer } from "node:buffer";
import { ApplicationWebhookAcceptedResponseSchema } from "@cogniplane/shared-types";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { apiError } from "../lib/http-errors.js";
import { redactSecrets } from "../lib/redact-secrets.js";
import { parseRequestInput } from "../lib/route-validation.js";
import { serialize } from "../lib/serialize-response.js";
import type { ApplicationTriggerStore } from "../services/applications/application-trigger-store.js";
import { parseWebhookHeaders, verifyWebhook } from "../services/applications/webhook-signature.js";
import { clientIpKey, enforceRateLimit } from "../services/rate-limit-reply.js";
import type { RequestLimitsInterface } from "../services/request-limits.js";

// The public entry of application webhooks (Standard Webhooks). No session: the
// signature over the raw body is the proof, and the tenant of the path is only
// a scope to look the endpoint up in. The order matters:
//   1. IP rate limit, headers, endpoint and signature. An unknown endpoint and
//      a bad signature get the same answer.
//   2. Rate limit of the endpoint and the tenant, then the duplicate check.
//   3. Credentials are removed, then the event is stored. Only then the sender gets a 202.
// Any other answer tells the sender to deliver again.

export const WEBHOOK_BODY_LIMIT_BYTES = 256 * 1024;

// PostgreSQL refuses a NUL in text, and anybody can call this route.
const pathId = z.string().min(1).max(200).regex(/^\P{Cc}+$/u);
const webhookParams = z.object({ tenantId: pathId, triggerId: pathId });

export type ApplicationWebhookRouteDeps = {
  triggers: Pick<ApplicationTriggerStore, "getWebhookEndpoint" | "hasEvent" | "storeWebhookEvent">;
  limits: Pick<RequestLimitsInterface, "consumeRateLimit"> | undefined;
};

/** Digits that a JavaScript number keeps exactly. */
const EXACT_DIGITS = 15;

/**
 * The payload to keep, without credentials. The rules on field names work only
 * on the parsed value. A long number becomes a string, because a JavaScript
 * number would change an ID. Null for a body that is not JSON, or that nests
 * too deep to read.
 */
function readPayload(body: Buffer): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(body);
    const value: unknown = JSON.parse(text, (_key, item: unknown, context?: { source?: string }) =>
      typeof item === "number" && (context?.source ?? "").replace(/\D/g, "").length > EXACT_DIGITS ? context!.source : item
    );
    // The second pass also reads the field names.
    return redactSecrets(JSON.stringify(redactSecrets(value)));
  } catch {
    return null;
  }
}

export async function registerApplicationWebhookRoutes(
  app: FastifyInstance,
  deps: ApplicationWebhookRouteDeps
): Promise<void> {
  // Own scope: the signature covers the exact bytes, so this route must not
  // use the JSON parser of the app.
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => done(null, body));

    scope.post("/webhooks/:tenantId/:triggerId", { bodyLimit: WEBHOOK_BODY_LIMIT_BYTES }, async (request, reply) => {
      const limited = await enforceRateLimit(
        request,
        reply,
        deps.limits,
        clientIpKey("application_webhook_source", request),
        { failClosed: true }
      );
      if (limited) return reply;
      const params = parseRequestInput(reply, webhookParams, request.params);
      if (!params.ok) return params.response;
      const { tenantId, triggerId } = params.value;
      const headers = parseWebhookHeaders(request.headers);
      if (!headers) {
        return reply.code(400).send(apiError("invalid_webhook_headers", "The webhook headers are missing or malformed."));
      }
      const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      const endpoint = await deps.triggers.getWebhookEndpoint(tenantId, triggerId);
      const signedWith = endpoint?.secrets.find((secret) => verifyWebhook(headers, body, [secret]));
      if (!endpoint || !signedWith) {
        return reply.code(401).send(apiError("invalid_signature", "The webhook signature is not valid."));
      }

      const overLimit = await enforceRateLimit(
        request,
        reply,
        deps.limits,
        { resource: "application_webhook", userId: triggerId, tenantId },
        { failClosed: true }
      );
      if (overLimit) return reply;
      const accepted = (duplicate: boolean) =>
        reply.code(202).send(serialize(ApplicationWebhookAcceptedResponseSchema, { accepted: true, duplicate }));
      if (await deps.triggers.hasEvent(tenantId, triggerId, headers.webhookId)) return accepted(true);
      if (!endpoint.applicationActive) {
        return reply.code(409).send(apiError("application_not_active", "The application cannot run now."));
      }
      const payloadText = readPayload(body);
      if (payloadText === null) {
        return reply.code(400).send(apiError("invalid_webhook_payload", "The payload must be JSON text."));
      }

      const outcome = await deps.triggers.storeWebhookEvent({
        tenantId,
        triggerId,
        webhookId: headers.webhookId,
        signedWith,
        payloadText,
        payloadBytes: body.byteLength
      });
      switch (outcome) {
        case "stored":
          return accepted(false);
        case "duplicate":
          return accepted(true);
        case "backlog_full":
          return reply
            .code(429)
            .header("retry-after", "60")
            .send(apiError("event_backlog_full", "Too many events of this webhook wait for a run."));
        case "disabled":
          return reply.code(401).send(apiError("invalid_signature", "The webhook signature is not valid."));
      }
    });
  });
}
