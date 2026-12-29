import cookie from "@fastify/cookie";
import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, test, vi } from "vitest";

import type { AppConfig } from "../config.js";
import { signRefreshToken } from "../lib/jwt.js";
import { issueRefreshJti } from "../lib/refresh-token-store.js";
import type { LocalAuth } from "../services/auth/local-auth.js";
import { InMemoryLoginThrottle } from "../services/auth/login-throttle.js";
import { RefreshTokenRotationService } from "../services/auth/refresh-token-rotation-service.js";
import { IntegrationRegistry } from "../services/integrations/integration-registry.js";
import { RedisRequestLimits } from "../services/redis-request-limits.js";
import { RequestLimits, type RequestLimitsInterface } from "../services/request-limits.js";
import { PrivilegedAuthStateLookup } from "../services/tenant-member-store.js";
import { FakeLimitRedis } from "../test-helpers/fake-limit-redis.js";
import { FakePool } from "../test-helpers/fake-pool.js";
import { FakeRefreshTokenRedis } from "../test-helpers/fake-refresh-token-redis.js";
import { InMemoryAuditEventStore } from "../test-helpers/in-memory-audit-events.js";
import { createTestConfig } from "../test-helpers/test-config.js";
import { registerAuthRoutes } from "./auth.js";

// Which auth routes each mode registers, and the limits that sign-in and
// session routes share. routes/auth-session.test.ts covers refresh, sign-out
// and /auth/me; routes/auth-local.test.ts covers sign-in.

const JWT_CONFIG = createTestConfig({ AUTH_MODE: "jwt" });
const SECURITY_VERSION = 1;

type HarnessOptions = {
  limits?: RequestLimitsInterface;
  /** Fastify's `trustProxy`, as a TRUST_PROXY IP/CIDR list. Default: trust nothing. */
  trustProxy?: string;
  integrationDescriptors?: IntegrationRegistry;
};

async function buildHarness(config: AppConfig = JWT_CONFIG, opts: HarnessOptions = {}) {
  const redis = new FakeRefreshTokenRedis();
  const pool = new FakePool()
    .onQuery(/SELECT public.installation_open/, () => ({ rows: [{ open: false }], rowCount: 1 }))
    .onQuery(/SELECT tm\.role, li\.status AS account_status/, () => ({
      rows: [{ role: "member", account_status: "active", security_version: SECURITY_VERSION }], rowCount: 1
    }))
    .onQuery(/SELECT email FROM users/, () => ({ rows: [{ email: "person@example.com" }], rowCount: 1 }));
  const signInWithPassword = vi.fn(async (email: string) => ({
    tenantId: "tenant-1", userId: "user-1", role: "member", email, displayName: "Person", securityVersion: SECURITY_VERSION
  }));

  const app = Fastify(opts.trustProxy ? { trustProxy: opts.trustProxy } : {});
  app.decorate("redis", redis.asAppRedis());
  await app.register(cookie);
  const routes = await registerAuthRoutes(app, {
    db: pool.asPool(),
    appDb: pool.asPool(),
    authStates: new PrivilegedAuthStateLookup(pool.asPool()),
    localAuth: {
      accounts: { signInWithPassword },
      mfa: { factorState: async () => ({ totpEnabled: false, passkeyCount: 0, recoveryCodesRemaining: 0, mfaRequired: false }) },
      throttle: new InMemoryLoginThrottle(),
      refreshTokens: new RefreshTokenRotationService(redis, 60),
      passkeys: null
    } as unknown as LocalAuth,
    config,
    auditEvents: new InMemoryAuditEventStore() as never,
    limits: opts.limits,
    integrationDescriptors: opts.integrationDescriptors ?? new IntegrationRegistry()
  });
  return { app, redis, routes, signInWithPassword };
}

type Harness = Awaited<ReturnType<typeof buildHarness>>;

describe("GET /auth/config", () => {
  const mail = { SMTP_URL: "smtps://smtp.example.test", MAIL_FROM: "no-reply@example.test" };

  test.each([
    ["dev-headers", createTestConfig(), { mode: "dev-headers", passwordRecovery: false, passkeys: false }],
    ["jwt", JWT_CONFIG, { mode: "jwt", passwordRecovery: false, passkeys: false }],
    ["jwt with email", createTestConfig({ AUTH_MODE: "jwt", ...mail }), { mode: "jwt", passwordRecovery: true, passkeys: false }],
    ["jwt with a relying-party id", createTestConfig({ AUTH_MODE: "jwt", WEBAUTHN_RP_ID: "localhost" }), { mode: "jwt", passwordRecovery: false, passkeys: true }]
  ])("tells the login page what %s offers", async (_case, config, expected) => {
    const { app } = await buildHarness(config);
    const res = await app.inject({ method: "GET", url: "/auth/config" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(expected);
  });
});

describe("registerAuthRoutes", () => {
  const SESSION_AND_SIGN_IN = [
    ["POST", "/auth/refresh"], ["POST", "/auth/logout"], ["GET", "/auth/me"], ["POST", "/auth/local/login"], ["POST", "/auth/step-up"]
  ] as const;

  test.each(["verify", "start", "enroll", "claim"])("first setup %s requires JWT mode, a trusted origin and JSON", async step => {
    const url = "/auth/installation/" + step;
    const { app } = await buildHarness();
    expect((await buildHarness(createTestConfig())).app.hasRoute({ method: "POST", url })).toBe(false);
    const refused = await app.inject({ method: "POST", url, payload: {}, headers: { origin: "https://other.test" } });
    expect(refused.statusCode).toBe(403);
    expect(refused.headers["cache-control"]).toBe("no-store");
    expect((await app.inject({ method: "POST", url, payload: "secret", headers: { origin: JWT_CONFIG.API_ORIGIN } })).statusCode).toBe(415);
    const invalid = await app.inject({ method: "POST", url, payload: { setupSecret: "not-the-secret" }, headers: { origin: JWT_CONFIG.API_ORIGIN } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).not.toContain("not-the-secret");
    expect(invalid.headers["set-cookie"]).toBeUndefined();
  });

  test("jwt mode registers the session and sign-in routes", async () => {
    const { app } = await buildHarness();
    expect(SESSION_AND_SIGN_IN.filter(([method, url]) => !app.hasRoute({ method, url }))).toEqual([]);
  });

  test("dev-headers mode has no session and no sign-in", async () => {
    const { app, routes } = await buildHarness(createTestConfig());
    expect(SESSION_AND_SIGN_IN.filter(([method, url]) => app.hasRoute({ method, url }))).toEqual([]);
    expect(routes).toEqual({ passwordResets: null });
  });

  test.each(["localAuth", "appDb"] as const)("jwt mode does not start without %s", async (missing) => {
    const pool = new FakePool().asPool();
    const app = Fastify();
    app.decorate("redis", new FakeRefreshTokenRedis().asAppRedis());
    await expect(registerAuthRoutes(app, {
      db: pool,
      appDb: pool,
      localAuth: {} as LocalAuth,
      authStates: new PrivilegedAuthStateLookup(pool),
      config: JWT_CONFIG,
      auditEvents: new InMemoryAuditEventStore() as never,
      integrationDescriptors: new IntegrationRegistry(),
      [missing]: undefined
    })).rejects.toThrow("AUTH_MODE=jwt needs the local account services.");
  });

  test.each([["jwt", JWT_CONFIG], ["dev-headers", createTestConfig()]])("registers the OAuth routes of the connectors in %s mode", async (_mode, config) => {
    const register = async (app: FastifyInstance) => {
      app.get("/auth/fake/callback", async () => ({ ok: true }));
    };
    const { app } = await buildHarness(config, {
      integrationDescriptors: { list: () => [{ id: "no-oauth" }, { id: "fake", oauthRoutes: { register } }] } as unknown as IntegrationRegistry
    });
    expect((await app.inject({ method: "GET", url: "/auth/fake/callback" })).json()).toEqual({ ok: true });
  });
});

// Issue #47. These tests use the real limiters, not a mock that refuses
// everything. Many people can be behind one NAT or one proxy, so one IP.
describe("sign-in and session limits, with the real limiter", () => {
  type Response = Awaited<ReturnType<FastifyInstance["inject"]>>;

  /** Sends until the first 429. Fails when no refusal comes. */
  async function untilRefused(send: () => Promise<Response>): Promise<Response> {
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const res = await send();
      if (res.statusCode === 429) return res;
    }
    throw new Error("the limit never refused a request");
  }

  function post(h: Harness, url: string, options: Record<string, unknown> = {}) {
    return h.app.inject({
      method: "POST", url, ...options,
      headers: { origin: JWT_CONFIG.API_ORIGIN, ...(options.headers as Record<string, string> | undefined) }
    });
  }

  function login(h: Harness, options: Record<string, unknown> = {}) {
    return post(h, "/auth/local/login", { payload: { email: "person@example.com", password: "a long passphrase here" }, ...options });
  }

  /** The refresh cookie of an open session with its own family. */
  async function session(h: Harness, userId: string, familyId: string) {
    const jti = `jti-${familyId}`;
    await issueRefreshJti(h.redis, { jti, familyId, ttlSeconds: 60 });
    const token = await signRefreshToken(JWT_CONFIG, { sub: userId, tid: "tenant-1", jti, fid: familyId, sv: SECURITY_VERSION });
    return { cookies: { cogniplane_refresh: token } };
  }

  test("exhausting public sign-in on one IP does not block refresh or sign-out of the people behind it", async () => {
    const h = await buildHarness(JWT_CONFIG, { limits: RequestLimits.fromAppConfig(JWT_CONFIG) });
    const refused = await untilRefused(() => login(h));
    const checks = h.signInWithPassword.mock.calls.length;
    const claim = await post(h, "/auth/installation/claim", { payload: { claimToken: "invalid", codesSaved: true } });
    expect(claim.statusCode).toBe(429);
    const setupRefused = await post(h, "/auth/local/setup", { payload: { token: "t".repeat(43), password: "a long passphrase here" } });

    const alice = await post(h, "/auth/refresh", await session(h, "user-alice", "fid-alice"));
    const bob = await post(h, "/auth/refresh", await session(h, "user-bob", "fid-bob"));
    const carolOut = await post(h, "/auth/logout", await session(h, "user-carol", "fid-carol"));

    expect(alice.statusCode).toBe(200);
    expect(bob.statusCode).toBe(200);
    expect(carolOut.statusCode).toBe(200);
    expect(h.redis.store.get("refresh_family:fid-carol")).toBe("revoked");
    expect(refused.json()).toMatchObject({ error: "limit_exceeded", resource: "auth_sign_in", scope: "user", limit: 20 });
    expect(checks).toBe(20);
    expect(setupRefused.statusCode).toBe(429);
  });

  test("the Redis limiter keys sign-in on the IP and refresh on the verified family, in the configured window", async () => {
    const fake = new FakeLimitRedis();
    const config = createTestConfig({ ...JWT_CONFIG, RATE_LIMIT_WINDOW_MS: 45_000 });
    const h = await buildHarness(JWT_CONFIG, { limits: RedisRequestLimits.fromAppConfig(fake.asRedis(), config) });

    expect((await login(h)).statusCode).toBe(200);
    expect((await post(h, "/auth/refresh", await session(h, "user-alice", "fid-redis"))).statusCode).toBe(200);
    expect((await post(h, "/auth/refresh", { cookies: { cogniplane_refresh: "not-a-real-jwt" } })).statusCode).toBe(401);

    expect([...fake.counters.keys()]).toEqual([
      "rl:auth_sign_in:user:127.0.0.1",
      "rl:auth_refresh:user:family:fid-redis",
      "rl:auth_refresh:user:ip:127.0.0.1"
    ]);
    for (const key of fake.counters.keys()) {
      expect(fake.windowOf(key)).toBeGreaterThan(44_000);
      expect(fake.windowOf(key)).toBeLessThanOrEqual(45_000);
    }
  });

  describe("behind a proxy", () => {
    const viaProxy = (client: string) => ({ remoteAddress: "10.0.0.5", headers: { "x-forwarded-for": client } });

    test("with TRUST_PROXY set to the proxy, sign-in counts per client, and a forged X-Forwarded-For counts against its sender", async () => {
      const h = await buildHarness(JWT_CONFIG, { limits: RequestLimits.fromAppConfig(JWT_CONFIG), trustProxy: "10.0.0.0/8" });

      await untilRefused(() => login(h, viaProxy("203.0.113.7")));
      expect((await login(h, viaProxy("203.0.113.8"))).statusCode).toBe(200);

      // A direct client outside the list cannot choose the IP of its bucket.
      await untilRefused(() => login(h, { remoteAddress: "198.51.100.9", headers: { "x-forwarded-for": "203.0.113.8" } }));
      expect((await login(h, viaProxy("203.0.113.8"))).statusCode).toBe(200);
    });

    test("with TRUST_PROXY=false behind a proxy, sign-in shares the proxy's bucket, but refresh stays per family", async () => {
      const h = await buildHarness(JWT_CONFIG, { limits: RequestLimits.fromAppConfig(JWT_CONFIG) });

      await untilRefused(() => login(h, viaProxy("203.0.113.7")));
      const neighbour = await login(h, viaProxy("203.0.113.8"));
      const neighbourRefresh = await post(h, "/auth/refresh", { ...(await session(h, "user-bob", "fid-bob")), ...viaProxy("203.0.113.8") });

      // The misconfiguration that the TRUST_PROXY boot warning names.
      expect(neighbour.statusCode).toBe(429);
      expect(neighbourRefresh.statusCode).toBe(200);
    });
  });
});
