import Fastify from "fastify";
import { describe, expect, test } from "vitest";

import { registerSecurityHeaders, STATIC_SECURITY_HEADERS } from "./security-headers.js";

describe("registerSecurityHeaders", () => {
  test("applies static security headers and X-Request-Id by default", async () => {
    const app = Fastify();
    await registerSecurityHeaders(app);
    app.get("/ping", async () => ({ ok: true }));

    const res = await app.inject({ method: "GET", url: "/ping" });
    expect(res.statusCode).toBe(200);
    for (const [name, value] of STATIC_SECURITY_HEADERS) {
      expect(res.headers[name.toLowerCase()]).toBe(value);
    }
    expect(res.headers["x-request-id"]).toBeTruthy();
    await app.close();
  });

  test("preserves stricter route-level headers such as Referrer-Policy: no-referrer", async () => {
    const app = Fastify();
    await registerSecurityHeaders(app);
    app.get("/downloads/secret-token", async (_request, reply) => {
      reply.header("referrer-policy", "no-referrer");
      return "ok";
    });

    const res = await app.inject({ method: "GET", url: "/downloads/secret-token" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    await app.close();
  });
});
