import Fastify from "fastify";
import { describe, expect, onTestFinished, test, vi } from "vitest";

import { signWebhook } from "../services/applications/webhook-signature.js";
import { PiiProtectionServiceError } from "../services/pii/pii-protection-service.js";
import type { RateLimitKey } from "../services/rate-limit-reply.js";
import { type ApplicationWebhookRouteDeps, registerApplicationWebhookRoutes, WEBHOOK_BODY_LIMIT_BYTES } from "./application-webhooks.js";

const SECRET = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
const ENDPOINT = { triggerId: "trg-1", applicationId: "app-1", applicationActive: true, secrets: [SECRET] };
type Triggers = ApplicationWebhookRouteDeps["triggers"];

async function build(over: { triggers?: Partial<Triggers>; evaluateText?: unknown; limited?: string } = {}) {
  const order: string[] = [];
  const triggers = {
    getWebhookEndpoint: vi.fn(async () => { order.push("endpoint"); return ENDPOINT; }),
    hasEvent: vi.fn(async () => { order.push("duplicate"); return false; }),
    storeWebhookEvent: vi.fn<Triggers["storeWebhookEvent"]>(async () => { order.push("store"); return "stored" as const; }),
    recordBlockedWebhook: vi.fn(async () => undefined),
    ...over.triggers
  };
  const consumeRateLimit = vi.fn(async (key: RateLimitKey) => {
    order.push(`limit:${key.resource}`);
    return key.resource === over.limited
      ? { type: "rate_limit", scope: "user", resource: key.resource, limit: 1, retryAfterSeconds: 5, message: "Too many" } as never
      : null;
  });
  const evaluateText = over.evaluateText as never ?? vi.fn(async () => { order.push("pii"); return { action: "allow", findings: [] }; });
  const app = Fastify();
  onTestFinished(() => app.close());
  await registerApplicationWebhookRoutes(app, { triggers, piiProtection: { evaluateText }, limits: { consumeRateLimit } });
  const send = (body: string | Buffer = '{"a":1}', headers: Record<string, string> = {}, url = "/webhooks/tenant-1/trg-1") => {
    const at = Math.floor(Date.now() / 1000);
    return app.inject({
      method: "POST", url, payload: body,
      headers: {
        "content-type": "application/json", "webhook-id": "msg-1", "webhook-timestamp": String(at),
        "webhook-signature": signWebhook(SECRET, "msg-1", at, Buffer.from(body)), ...headers
      }
    });
  };
  return { triggers, order, send, consumeRateLimit };
}

describe("POST /webhooks/:tenantId/:triggerId", () => {
  test("checks the signature first, then PII, then stores, and only then answers 202", async () => {
    const { order, send, triggers } = await build();
    const credential = "sk-live-" + "abcdefgh".repeat(4);
    const res = await send(JSON.stringify({ note: credential }));
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json()).toEqual({ accepted: true, duplicate: false });
    expect(order).toEqual(["limit:application_webhook_source", "endpoint", "limit:application_webhook", "duplicate", "pii", "store"]);
    expect(triggers.storeWebhookEvent).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "tenant-1", triggerId: "trg-1", webhookId: "msg-1" }));
    // A credential in the payload is not kept.
    expect(JSON.stringify(vi.mocked(triggers.storeWebhookEvent).mock.calls)).not.toContain(credential);
  });

  test("a bad signature stops before the limits of the endpoint, PII and the store", async () => {
    const { order, send } = await build();
    const res = await send(undefined, { "webhook-signature": "v1,AAAA" });
    expect(res.statusCode).toBe(401);
    expect(order).toEqual(["limit:application_webhook_source", "endpoint"]);
    const unknown = await (await build({ triggers: { getWebhookEndpoint: async () => null } })).send();
    expect([unknown.statusCode, unknown.json()]).toEqual([401, res.json()]);
  });

  test("a credential under a field name is not kept or sent to the PII check, and a long ID keeps its digits", async () => {
    const evaluateText = vi.fn(async () => ({ action: "allow", findings: [] }));
    const { send, triggers } = await build({ evaluateText });
    const res = await send('{"user":{"password":"plain-value","apiKey":"other-value"},"list":[{"client_secret":"third-value"}],"id":12345678901234567890,"n":1.5}');
    expect(res.statusCode).toBe(202);
    const stored = vi.mocked(triggers.storeWebhookEvent).mock.calls[0]![0].payloadText;
    expect(stored).not.toMatch(/plain-value|other-value|third-value/);
    expect(JSON.parse(stored)).toMatchObject({ id: "12345678901234567890", n: 1.5 });
    expect(evaluateText).toHaveBeenCalledWith(expect.objectContaining({ text: stored }));
  });

  test("a payload that nests too deep answers 400", async () => {
    const { send, triggers } = await build();
    expect((await send("[".repeat(100_000) + "]".repeat(100_000))).statusCode).toBe(400);
    expect(triggers.storeWebhookEvent).not.toHaveBeenCalled();
  });

  test.each(["/webhooks/a%00b/trg-1", "/webhooks/tenant-1/a%00b"])("the path %s answers 400 before any query", async (url) => {
    const { send, triggers } = await build();
    expect((await send(undefined, {}, url)).statusCode).toBe(400);
    expect(triggers.getWebhookEndpoint).not.toHaveBeenCalled();
  });

  test("a duplicate gets 202 with no second PII check, also when the application is paused", async () => {
    const { send, order } = await build({
      triggers: { hasEvent: async () => true, getWebhookEndpoint: async () => ({ ...ENDPOINT, applicationActive: false }) }
    });
    const res = await send();
    expect([res.statusCode, res.json()]).toEqual([202, { accepted: true, duplicate: true }]);
    expect(order).not.toContain("pii");
  });

  test.each<[string, number, string, Partial<Triggers>, string | undefined, Record<string, string>]>([
    ["missing headers", 400, "invalid_webhook_headers", {}, undefined, { "webhook-id": "" }],
    ["a payload that is not JSON", 400, "invalid_webhook_payload", {}, "not json", {}],
    ["a paused application", 409, "application_not_active", { getWebhookEndpoint: async () => ({ ...ENDPOINT, applicationActive: false }) }, undefined, {}],
    ["a full backlog", 429, "event_backlog_full", { storeWebhookEvent: async () => "backlog_full" }, undefined, {}],
    ["a webhook turned off during the request", 401, "invalid_signature", { storeWebhookEvent: async () => "disabled" }, undefined, {}]
  ])("%s answers %i", async (_name, status, code, triggers, body, headers) => {
    const { send } = await build({ triggers });
    const res = await send(body, headers);
    expect(res.statusCode, res.body).toBe(status);
    expect(res.json().error).toBe(code);
  });

  test("bytes that are not UTF-8, and a body over the limit, are refused", async () => {
    const { send, triggers } = await build();
    expect((await send(Buffer.from([0x22, 0xff, 0x22]))).statusCode).toBe(400);
    expect((await send(JSON.stringify("x".repeat(WEBHOOK_BODY_LIMIT_BYTES)))).statusCode).toBe(413);
    expect(triggers.storeWebhookEvent).not.toHaveBeenCalled();
  });

  test.each(["application_webhook_source", "application_webhook"])("the limit %s answers 429 and stores nothing", async (limited) => {
    const { send, triggers } = await build({ limited });
    expect((await send()).statusCode).toBe(429);
    expect(triggers.storeWebhookEvent).not.toHaveBeenCalled();
  });

  test("a rate limiter that fails closes the entry", async () => {
    const { send, consumeRateLimit, triggers } = await build();
    consumeRateLimit.mockRejectedValue(new Error("redis down"));
    expect((await send()).statusCode).toBe(503);
    expect(triggers.getWebhookEndpoint).not.toHaveBeenCalled();
  });

  test("a PII block stores no event and audits the block without the payload", async () => {
    const { send, triggers } = await build({ evaluateText: async () => ({ action: "block", findings: [{ entity: "EMAIL" }, { entity: "EMAIL" }] }) });
    const res = await send('{"email":"a@example.test"}');
    expect([res.statusCode, res.json().error]).toEqual([422, "pii_blocked"]);
    expect(triggers.storeWebhookEvent).not.toHaveBeenCalled();
    expect(triggers.recordBlockedWebhook).toHaveBeenCalledWith({ tenantId: "tenant-1", applicationId: "app-1", triggerId: "trg-1", findingsCount: 2 });
  });

  test("a PII transform stores the changed text", async () => {
    const { send, triggers } = await build({
      evaluateText: async () => ({ action: "transform", findings: [], transformedText: '{"email":"[EMAIL]"}' })
    });
    expect((await send('{"email":"a@example.test"}')).statusCode).toBe(202);
    expect(triggers.storeWebhookEvent).toHaveBeenCalledWith(expect.objectContaining({ payloadText: '{"email":"[EMAIL]"}', piiAction: "transform" }));
  });

  test.each([["pii_provider_unavailable", 503], ["file_too_large", 422]])("the PII failure %s answers %i and stores nothing", async (code, status) => {
    const { send, triggers } = await build({
      evaluateText: async () => { throw new PiiProtectionServiceError(code as never, "provider detail"); }
    });
    const res = await send();
    expect([res.statusCode, res.json().error]).toEqual([status, "pii_check_failed"]);
    expect(res.body).not.toContain("provider detail");
    expect(triggers.storeWebhookEvent).not.toHaveBeenCalled();
  });
});
