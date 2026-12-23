import cookie from "@fastify/cookie";
import Fastify, { type FastifyInstance } from "fastify";
import { decodeJwt } from "jose";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { handleAppError } from "../app.js";
import { type RefreshTokenPayload, signRefreshToken } from "../lib/jwt.js";
import { issueRefreshJti } from "../lib/refresh-token-store.js";
import { RefreshTokenRotationService } from "../services/auth/refresh-token-rotation-service.js";
import { RequestLimitsUnavailableError } from "../services/redis-request-limits.js";
import {
  RequestLimits,
  type LimitExceededErrorPayload,
  type RequestLimitsInterface
} from "../services/request-limits.js";
import { PrivilegedAuthStateLookup } from "../services/tenant-member-store.js";
import { FakePool } from "../test-helpers/fake-pool.js";
import { FakeRefreshTokenRedis } from "../test-helpers/fake-refresh-token-redis.js";
import { InMemoryAuditEventStore } from "../test-helpers/in-memory-audit-events.js";
import { createTestConfig } from "../test-helpers/test-config.js";
import { registerSessionRoutes } from "./auth-session.js";

// Refresh, sign-out and /auth/me. Each test builds its own app, so cookie and
// Redis state stays isolated.

const CONFIG = createTestConfig({ AUTH_MODE: "jwt" });
const SECURITY_VERSION = 1;

type AuthStateRow = { role: string; account_status: string; security_version: number };
const ACTIVE_MEMBER: AuthStateRow = { role: "member", account_status: "active", security_version: SECURITY_VERSION };

/** A refresh token of a session that started at the account's current security version. */
function signRefresh(claims: RefreshTokenPayload, config = CONFIG): Promise<string> {
  return signRefreshToken(config, { sv: SECURITY_VERSION, ...claims });
}

type Harness = {
  app: FastifyInstance;
  /**
   * `app.inject` without the default frontend Origin, for the CSRF cases.
   * `app.inject` itself adds `Origin: API_ORIGIN` when a test sends none.
   */
  rawInject: FastifyInstance["inject"];
  /** What the membership lookup of refresh returns. null = not a member. */
  authState: { current: AuthStateRow | null; fail?: boolean };
  pool: FakePool;
  redis: FakeRefreshTokenRedis;
  auditEvents: InMemoryAuditEventStore;
};

async function buildHarness(opts: {
  /** Sets `request.auth`, as the auth middleware does on a signed-in request. */
  authPreHandler?: (request: { auth?: { userId: string; tenantId: string; isAdmin: boolean; role: "owner" | "admin" | "member" } }) => void;
  limits?: RequestLimitsInterface;
  /** Receives every log line at warn level or higher. */
  logLines?: Array<{ level: number; msg: string } & Record<string, unknown>>;
} = {}): Promise<Harness> {
  const pool = new FakePool();
  const redis = new FakeRefreshTokenRedis();
  const auditEvents = new InMemoryAuditEventStore();
  const authState: Harness["authState"] = { current: ACTIVE_MEMBER };
  pool.onQuery(/SELECT tm\.role, li\.status AS account_status/, () => {
    if (authState.fail) throw new Error("connection terminated unexpectedly");
    return authState.current ? { rows: [authState.current], rowCount: 1 } : { rows: [], rowCount: 0 };
  });

  const logLines = opts.logLines;
  const app = Fastify(
    logLines ? { logger: { level: "warn", stream: { write: (line: string) => { logLines.push(JSON.parse(line)); } } } } : {}
  );
  // The production error handler, so the tests see the status and body that
  // a client gets for an error the route does not handle.
  app.setErrorHandler(handleAppError);
  await app.register(cookie);
  if (opts.authPreHandler) {
    app.addHook("preHandler", async (request) => {
      opts.authPreHandler!(request as never);
    });
  }

  await registerSessionRoutes(app, {
    db: pool.asPool(),
    authStates: new PrivilegedAuthStateLookup(pool.asPool()),
    config: CONFIG,
    auditEvents: auditEvents as never,
    limits: opts.limits,
    refreshTokens: new RefreshTokenRotationService(redis, 60)
  });

  // Browsers send Origin on every POST; most tests are the real frontend.
  const rawInject = app.inject.bind(app) as FastifyInstance["inject"];
  (app as { inject: unknown }).inject = (opts: Record<string, unknown>) =>
    rawInject({
      ...opts,
      headers: { origin: CONFIG.API_ORIGIN, ...(opts.headers as Record<string, string> | undefined) }
    } as never);

  return { app, rawInject, authState, pool, redis, auditEvents };
}

function parseSetCookie(header: string | string[] | undefined, name: string): {
  value: string;
  attrs: Record<string, string | true>;
} | null {
  if (!header) return null;
  const headers = Array.isArray(header) ? header : [header];
  for (const raw of headers) {
    const [first, ...rest] = raw.split(";");
    if (!first) continue;
    const eq = first.indexOf("=");
    if (eq === -1) continue;
    const cookieName = first.slice(0, eq).trim();
    if (cookieName !== name) continue;
    const value = first.slice(eq + 1).trim();
    const attrs: Record<string, string | true> = {};
    for (const part of rest) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const idx = trimmed.indexOf("=");
      if (idx === -1) {
        attrs[trimmed.toLowerCase()] = true;
      } else {
        attrs[trimmed.slice(0, idx).toLowerCase()] = trimmed.slice(idx + 1).trim();
      }
    }
    return { value, attrs };
  }
  return null;
}

// A deletion only works cross-site with the attributes the cookie was set
// with: a browser ignores a cross-site Set-Cookie without SameSite=None; Secure.
function expectRefreshCookieCleared(header: string | string[] | undefined) {
  const cleared = parseSetCookie(header, "cogniplane_refresh");
  expect(cleared).not.toBeNull();
  expect(cleared!.value).toBe("");
  expect(cleared!.attrs).toMatchObject({ path: "/auth", httponly: true, secure: true });
  expect(String(cleared!.attrs.samesite).toLowerCase()).toBe("none");
  expect(cleared!.attrs["max-age"] === "0" || cleared!.attrs.expires !== undefined).toBe(true);
}

// A refusal of /auth/refresh keeps the refresh cookie: the browser can hold a
// newer cookie from another tab when the answer arrives (auth-session.ts).
function expectRefreshCookieKept(header: string | string[] | undefined) {
  expect(parseSetCookie(header, "cogniplane_refresh")).toBeNull();
}

const RATE_LIMIT_PAYLOAD: LimitExceededErrorPayload = {
  error: "limit_exceeded",
  limitType: "rate_limit",
  resource: "auth_refresh",
  scope: "user",
  limit: 20,
  retryAfterMs: 30_000,
  resetAt: "2026-06-10T00:00:00.000Z",
  message: "User auth refresh rate limit exceeded."
};

function createThrottledLimits(): RequestLimitsInterface {
  return { consumeRateLimit: async () => RATE_LIMIT_PAYLOAD } as unknown as RequestLimitsInterface;
}

function expectRateLimited(res: { statusCode: number; headers: Record<string, unknown>; json(): unknown }) {
  expect(res.statusCode).toBe(429);
  expect(res.headers["retry-after"]).toBe("30");
  expect(res.json()).toEqual(RATE_LIMIT_PAYLOAD);
}

describe("POST /auth/refresh", () => {
  let harness: Harness;
  beforeEach(async () => {
    harness = await buildHarness();
  });

  test("rejects when the refresh cookie is missing (401)", async () => {
    const res = await harness.app.inject({ method: "POST", url: "/auth/refresh" });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "missing_refresh_token" });
  });

  test("rate-limits before any store read or rotation of the refresh token", async () => {
    const throttled = await buildHarness({ limits: createThrottledLimits() });

    const res = await throttled.app.inject({
      method: "POST",
      url: "/auth/refresh",
      cookies: { cogniplane_refresh: "not-a-real-jwt" }
    });

    expectRateLimited(res);
    expect(throttled.redis.store.size).toBe(0);
  });

  test("valid refresh: rotates jti, issues new access + cookie, keeps family active", async () => {
    const familyId = "fid-1";
    const oldJti = "jti-old";
    const refreshToken = await signRefresh({
      sub: "user-1",
      tid: "tenant-1",
      jti: oldJti,
      fid: familyId
    });
    await issueRefreshJti(harness.redis, { jti: oldJti, familyId, ttlSeconds: 60 });

    harness.pool
      .onQuery(/SELECT email FROM users/, () => ({
        rows: [{ email: "alice@example.com" }],
        rowCount: 1
      }));

    const res = await harness.app.inject({
      method: "POST",
      url: "/auth/refresh",
      cookies: { cogniplane_refresh: refreshToken }
    });

    expect(res.statusCode).toBe(200);
    expect((res.json() as { accessToken: string }).accessToken.length).toBeGreaterThan(0);

    // Old jti consumed.
    expect(harness.redis.store.has(`refresh_jti:${oldJti}`)).toBe(false);
    // New jti issued, same family, still active.
    const newJtiKeys = [...harness.redis.store.keys()].filter(
      (k) => k.startsWith("refresh_jti:") && k !== `refresh_jti:${oldJti}`
    );
    expect(newJtiKeys).toHaveLength(1);
    expect(harness.redis.store.get(`refresh_family:${familyId}`)).toBe("active");

    // New refresh cookie set with the same scoping as a sign-in.
    const cookieHeader = parseSetCookie(res.headers["set-cookie"], "cogniplane_refresh");
    expect(cookieHeader).not.toBeNull();
    expect(cookieHeader!.attrs.httponly).toBe(true);
    expect(cookieHeader!.attrs.secure).toBe(true);
    expect(String(cookieHeader!.attrs.samesite).toLowerCase()).toBe("none");
    expect(cookieHeader!.attrs.path).toBe("/auth");
  });

  test("concurrent refreshes return the same successor without revoking the family", async () => {
    const familyId = "fid-concurrent";
    const oldJti = "jti-concurrent";
    const refreshToken = await signRefresh({
      sub: "user-concurrent",
      tid: "tenant-concurrent",
      jti: oldJti,
      fid: familyId
    });
    await issueRefreshJti(harness.redis, { jti: oldJti, familyId, ttlSeconds: 60 });

    harness.pool
      .onQuery(/SELECT email FROM users/, () => ({
        rows: [{ email: "concurrent@example.com" }],
        rowCount: 1
      }));

    const request = () =>
      harness.app.inject({
        method: "POST",
        url: "/auth/refresh",
        cookies: { cogniplane_refresh: refreshToken }
      });
    const [first, second] = await Promise.all([request(), request()]);

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(first.json()).toEqual(second.json());
    expect(parseSetCookie(first.headers["set-cookie"], "cogniplane_refresh")?.value).toBe(
      parseSetCookie(second.headers["set-cookie"], "cogniplane_refresh")?.value
    );
    expect(harness.redis.store.get(`refresh_family:${familyId}`)).toBe("active");
    expect(
      harness.auditEvents.events.filter((event) =>
        event.type === "auth.refresh_token_reuse_detected"
      )
    ).toHaveLength(0);
  });

  test("replay of an already-consumed jti revokes the family, emits audit, keeps the cookie, returns 401", async () => {
    const familyId = "fid-replay";
    const jti = "jti-replayed";
    const refreshToken = await signRefresh({
      sub: "user-2",
      tid: "tenant-2",
      jti,
      fid: familyId
    });
    // Issue THEN consume — the second presentation of this jti is the replay.
    await issueRefreshJti(harness.redis, { jti, familyId, ttlSeconds: 60 });
    await harness.redis.getdel(`refresh_jti:${jti}`);
    // Family still marked active until this request.
    expect(harness.redis.store.get(`refresh_family:${familyId}`)).toBe("active");

    const res = await harness.app.inject({
      method: "POST",
      url: "/auth/refresh",
      cookies: { cogniplane_refresh: refreshToken }
    });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "token_revoked" });

    // Family flipped to revoked.
    expect(harness.redis.store.get(`refresh_family:${familyId}`)).toBe("revoked");

    // Audit event recorded with the family id.
    const reuseAudits = harness.auditEvents.events.filter(
      (e) => e.type === "auth.refresh_token_reuse_detected"
    );
    expect(reuseAudits).toHaveLength(1);
    expect(reuseAudits[0]!.payload).toEqual({ familyId });
    expect(reuseAudits[0]!.userId).toBe("user-2");

    // The cookie stays: the browser can hold a newer one from another tab.
    expectRefreshCookieKept(res.headers["set-cookie"]);

    // The kept cookie is dead: it gets 401 again, with no loop and no second audit.
    const again = await harness.app.inject({
      method: "POST",
      url: "/auth/refresh",
      cookies: { cogniplane_refresh: refreshToken }
    });
    expect(again.statusCode).toBe(401);
    expect(again.json()).toEqual({ error: "token_revoked" });
    expect(
      harness.auditEvents.events.filter((e) => e.type === "auth.refresh_token_reuse_detected")
    ).toHaveLength(1);
  });

  // The theft event must not depend on the database at the moment of the
  // detection. A 503 would be lost: the client's retry finds the family revoked,
  // and a revoked family does not detect reuse again.
  describe("a reuse detection whose audit write fails", () => {
    type LogLine = { level: number; msg: string } & Record<string, unknown>;
    const ERROR = 50;

    async function replayHarness(tag: string) {
      const logLines: LogLine[] = [];
      const h = await buildHarness({ logLines });
      const familyId = `fid-${tag}`;
      const jti = `jti-${tag}`;
      const refreshToken = await signRefresh({ sub: "user-t", tid: "tenant-t", jti, fid: familyId });
      // Issue, then consume: the next presentation of this jti is a replay.
      await issueRefreshJti(h.redis, { jti, familyId, ttlSeconds: 60 });
      await h.redis.getdel(`refresh_jti:${jti}`);
      const send = () => h.app.inject({
        method: "POST",
        url: "/auth/refresh",
        headers: { "user-agent": "thief-agent" },
        cookies: { cogniplane_refresh: refreshToken }
      });
      const reuseEvents = () => h.auditEvents.events.filter((e) => e.type === "auth.refresh_token_reuse_detected");
      const marker = () => h.redis.store.get(`refresh_reuse_unaudited:${familyId}`);
      return { ...h, logLines, familyId, send, reuseEvents, marker };
    }

    test("still answers 401 with the family revoked, logs an error, and keeps a marker", async () => {
      const h = await replayHarness("audit-down");
      vi.spyOn(h.auditEvents, "create").mockRejectedValueOnce(new Error("connection terminated unexpectedly"));

      const res = await h.send();

      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: "token_revoked" });
      expect(h.redis.store.get(`refresh_family:${h.familyId}`)).toBe("revoked");
      expectRefreshCookieKept(res.headers["set-cookie"]);
      expect(h.reuseEvents()).toEqual([]);
      const errors = h.logLines.filter((line) => line.level >= ERROR);
      expect(errors.map((line) => line.msg)).toEqual([
        "auth refresh: SECURITY: the audit event of a refresh-token reuse failed; the family is revoked"
      ]);
      expect(errors[0]).toMatchObject({ userId: "user-t", tenantId: "tenant-t", familyId: h.familyId });
      expect(JSON.parse(h.marker()!)).toMatchObject({ tenantId: "tenant-t", userId: "user-t", userAgent: "thief-agent" });
      // The marker lives as long as the revoked family state.
      expect(h.redis.setCalls.find((call) => call.key === `refresh_reuse_unaudited:${h.familyId}`)?.ttlSeconds)
        .toBe(h.redis.setCalls.find((call) => call.key === `refresh_family:${h.familyId}` && call.value === "revoked")?.ttlSeconds);
    });

    test("the next refusal of the family writes the event once, with the time of the detection", async () => {
      const h = await replayHarness("audit-late");
      vi.spyOn(h.auditEvents, "create").mockRejectedValueOnce(new Error("connection terminated unexpectedly"));
      await h.send();
      const { detectedAt } = JSON.parse(h.marker()!) as { detectedAt: string };

      const retried = await h.send();

      expect(retried.statusCode).toBe(401);
      expect(retried.json()).toEqual({ error: "token_revoked" });
      expect(h.reuseEvents()).toHaveLength(1);
      expect(h.reuseEvents()[0]).toMatchObject({ userId: "user-t", payload: { familyId: h.familyId, detectedAt } });
      expect(h.marker()).toBeUndefined();

      // A later refusal writes no second event.
      const again = await h.send();
      expect(again.statusCode).toBe(401);
      expect(h.reuseEvents()).toHaveLength(1);
    });

    test("a late write that fails again keeps the marker for the next refusal", async () => {
      const h = await replayHarness("audit-down-twice");
      vi.spyOn(h.auditEvents, "create")
        .mockRejectedValueOnce(new Error("connection terminated unexpectedly"))
        .mockRejectedValueOnce(new Error("connection terminated unexpectedly"));
      await h.send();

      const retried = await h.send();

      expect(retried.statusCode).toBe(401);
      expect(retried.json()).toEqual({ error: "token_revoked" });
      expect(h.reuseEvents()).toEqual([]);
      expect(h.marker()).toBeDefined();
      expect(h.logLines.filter((line) => line.level >= ERROR).map((line) => line.msg)).toContain(
        "auth refresh: SECURITY: the late audit event of a refresh-token reuse failed again; the marker stays"
      );

      await h.send();
      expect(h.reuseEvents()).toHaveLength(1);
      expect(h.marker()).toBeUndefined();
    });

    test("answers 401 and logs the detection when the marker cannot be written either", async () => {
      const h = await replayHarness("audit-and-marker-down");
      vi.spyOn(h.auditEvents, "create").mockRejectedValueOnce(new Error("connection terminated unexpectedly"));
      const set = h.redis.set.bind(h.redis);
      vi.spyOn(h.redis, "set").mockImplementation(async (key, value, mode, ttl) => {
        if (key.startsWith("refresh_reuse_unaudited:")) throw new Error("redis unavailable");
        return set(key, value, mode, ttl);
      });

      const res = await h.send();

      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: "token_revoked" });
      expect(h.redis.store.get(`refresh_family:${h.familyId}`)).toBe("revoked");
      const errors = h.logLines.filter((line) => line.level >= ERROR);
      expect(errors.map((line) => line.msg)).toEqual([
        "auth refresh: SECURITY: the audit event of a refresh-token reuse failed; the family is revoked",
        "auth refresh: SECURITY: a refresh-token reuse has no audit event and no marker; this log is the only record"
      ]);
      expect(errors[1]).toMatchObject({ userId: "user-t", tenantId: "tenant-t", familyId: h.familyId });
    });

    test("a failed revoke answers 503 with the family active, and the retry revokes and audits", async () => {
      const h = await replayHarness("revoke-down");
      vi.spyOn(h.redis, "set").mockRejectedValueOnce(new Error("redis unavailable"));

      const failed = await h.send();

      expect(failed.statusCode).toBe(503);
      expect(failed.json()).toEqual({ error: "refresh_unavailable" });
      expect(h.redis.store.get(`refresh_family:${h.familyId}`)).toBe("active");
      expect(h.reuseEvents()).toEqual([]);

      const retried = await h.send();

      expect(retried.statusCode).toBe(401);
      expect(h.redis.store.get(`refresh_family:${h.familyId}`)).toBe("revoked");
      expect(h.reuseEvents()).toHaveLength(1);
      expect(h.reuseEvents()[0]!.payload).toEqual({ familyId: h.familyId });
    });
  });

  test("refresh against a revoked family returns 401 without re-revoking", async () => {
    const familyId = "fid-already-revoked";
    const jti = "jti-x";
    const refreshToken = await signRefresh({
      sub: "user-3",
      tid: "tenant-3",
      jti,
      fid: familyId
    });
    await issueRefreshJti(harness.redis, { jti, familyId, ttlSeconds: 60 });
    // Pre-revoke the family.
    harness.redis.store.set(`refresh_family:${familyId}`, "revoked");

    const res = await harness.app.inject({
      method: "POST",
      url: "/auth/refresh",
      cookies: { cogniplane_refresh: refreshToken }
    });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "token_revoked" });
    // No reuse-detected audit on an already-revoked family.
    expect(
      harness.auditEvents.events.filter((e) => e.type === "auth.refresh_token_reuse_detected")
    ).toHaveLength(0);
    expectRefreshCookieKept(res.headers["set-cookie"]);
  });

  test("refresh past the absolute session lifetime revokes the family and keeps the cookie", async () => {
    const familyId = "fid-absolute-expiry";
    const jti = "jti-absolute-expiry";
    const refreshToken = await signRefresh({
      sub: "user-expired",
      tid: "tenant-expired",
      jti,
      fid: familyId
    });
    await issueRefreshJti(harness.redis, {
      jti,
      familyId,
      ttlSeconds: 60,
      loginAtEpochSeconds: 0
    });

    const res = await harness.app.inject({
      method: "POST",
      url: "/auth/refresh",
      cookies: { cogniplane_refresh: refreshToken }
    });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "session_expired" });
    expect(harness.redis.store.get(`refresh_family:${familyId}`)).toBe("revoked");
    expectRefreshCookieKept(res.headers["set-cookie"]);

    // The kept cookie is dead: the next refresh gets 401 token_revoked.
    const again = await harness.app.inject({
      method: "POST",
      url: "/auth/refresh",
      cookies: { cogniplane_refresh: refreshToken }
    });
    expect(again.statusCode).toBe(401);
    expect(again.json()).toEqual({ error: "token_revoked" });
  });

  test("returns 403 when the user is no longer a tenant member", async () => {
    const familyId = "fid-no-member";
    const jti = "jti-no-member";
    const refreshToken = await signRefresh({
      sub: "user-4",
      tid: "tenant-4",
      jti,
      fid: familyId
    });
    await issueRefreshJti(harness.redis, { jti, familyId, ttlSeconds: 60 });

    harness.authState.current = null;

    const res = await harness.app.inject({
      method: "POST",
      url: "/auth/refresh",
      cookies: { cogniplane_refresh: refreshToken }
    });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "not_a_member" });
    // The session ends for good: the family is revoked, so the token cannot
    // work again if the membership comes back. The cookie stays.
    expect(harness.redis.store.get(`refresh_family:${familyId}`)).toBe("revoked");
    expectRefreshCookieKept(res.headers["set-cookie"]);
  });

  // If the revoke itself fails, the family is still active. A final 403 would
  // then be false: the same token would work again once the membership came
  // back. The route answers a retryable 503 and keeps the cookie instead.
  test("a failed family revoke after a refused membership is retryable, not final", async () => {
    const familyId = "fid-revoke-fails";
    const jti = "jti-revoke-fails";
    const refreshToken = await signRefresh({ sub: "user-r", tid: "tenant-r", jti, fid: familyId });
    await issueRefreshJti(harness.redis, { jti, familyId, ttlSeconds: 60 });
    harness.authState.current = null;
    vi.spyOn(harness.redis, "set").mockRejectedValueOnce(new Error("redis unavailable"));

    const failed = await harness.app.inject({ method: "POST", url: "/auth/refresh", cookies: { cogniplane_refresh: refreshToken } });

    expect(failed.statusCode).toBe(503);
    expect(failed.json()).toEqual({ error: "refresh_unavailable" });
    expect(failed.headers["retry-after"]).toBe("1");
    expect(parseSetCookie(failed.headers["set-cookie"], "cogniplane_refresh")).toBeNull();
    expect(harness.redis.store.get(`refresh_family:${familyId}`)).toBe("active");

    const retried = await harness.app.inject({ method: "POST", url: "/auth/refresh", cookies: { cogniplane_refresh: refreshToken } });

    expect(retried.statusCode).toBe(403);
    expect(harness.redis.store.get(`refresh_family:${familyId}`)).toBe("revoked");
    expectRefreshCookieKept(retried.headers["set-cookie"]);
  });

  // A transient failure AFTER the jti is claimed is the dangerous case: the
  // token is already spent, so a naive 401 both drops the session for a blip
  // and sets up the client's retry to look like a replay and revoke the family.
  test("a DB failure after the claim restores the jti and returns a retryable 503", async () => {
    const familyId = "fid-transient";
    const jti = "jti-transient";
    const refreshToken = await signRefresh({
      sub: "user-transient",
      tid: "tenant-transient",
      jti,
      fid: familyId
    });
    await issueRefreshJti(harness.redis, { jti, familyId, ttlSeconds: 60 });

    // The email read is the database call after the claim; the membership
    // lookup runs before the claim.
    let failEmailLookup = true;
    harness.pool.onQuery(/SELECT email FROM users/, () => {
      if (failEmailLookup) throw new Error("connection terminated unexpectedly");
      return { rows: [{ email: "alice@example.com" }], rowCount: 1 };
    });

    const failed = await harness.app.inject({
      method: "POST",
      url: "/auth/refresh",
      cookies: { cogniplane_refresh: refreshToken }
    });

    // 503 + Retry-After, not 401: the frontend clears auth state on any non-2xx,
    // so a 401 here logs the user out mid-conversation over a blip.
    expect(failed.statusCode).toBe(503);
    expect(failed.json()).toEqual({ error: "refresh_unavailable" });
    expect(failed.headers["retry-after"]).toBe("1");

    // The claim was undone, so the same cookie is usable again.
    expect(harness.redis.store.get(`refresh_jti:${jti}`)).toBe(familyId);
    expect(harness.redis.store.has(`refresh_rotation:${jti}`)).toBe(false);
    expect(harness.redis.store.get(`refresh_family:${familyId}`)).toBe("active");

    // The retry succeeds rather than tripping replay detection.
    failEmailLookup = false;
    const retried = await harness.app.inject({
      method: "POST",
      url: "/auth/refresh",
      cookies: { cogniplane_refresh: refreshToken }
    });

    expect(retried.statusCode).toBe(200);
    expect(harness.redis.store.get(`refresh_family:${familyId}`)).toBe("active");
  });

  test("rejects a malformed/invalid refresh token (401)", async () => {
    const res = await harness.app.inject({
      method: "POST",
      url: "/auth/refresh",
      cookies: { cogniplane_refresh: "not-a-real-jwt" }
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "invalid_refresh_token" });
  });

  test("rejects a cross-site Origin before touching the refresh token (403)", async () => {
    const consumeRateLimit = vi.fn(async () => null);
    harness = await buildHarness({
      limits: { consumeRateLimit } as unknown as RequestLimitsInterface
    });
    const familyId = "fid-csrf";
    const jti = "jti-csrf";
    const refreshToken = await signRefresh({
      sub: "user-csrf",
      tid: "tenant-csrf",
      jti,
      fid: familyId
    });
    await issueRefreshJti(harness.redis, { jti, familyId, ttlSeconds: 60 });

    const res = await harness.app.inject({
      method: "POST",
      url: "/auth/refresh",
      headers: { origin: "https://evil.example" },
      cookies: { cogniplane_refresh: refreshToken }
    });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "csrf_origin_mismatch" });
    // The jti must NOT have been consumed — the guard runs first.
    expect(harness.redis.store.has(`refresh_jti:${jti}`)).toBe(true);
    expect(consumeRateLimit).not.toHaveBeenCalled();
  });

  // Browsers send Origin on every POST, so a request without one is not the
  // frontend. A request with neither header must not get through.
  test.each([
    ["no Origin and a cross-site Referer", { referer: "https://evil.example/attack" }],
    ["no Origin and a same-site Referer", { referer: "http://localhost:3000/chat" }],
    ["neither Origin nor Referer", {}],
    ["Origin null", { origin: "null" }]
  ])("rejects a request with %s (403)", async (_case, headers) => {
    const res = await harness.rawInject({
      method: "POST",
      url: "/auth/refresh",
      headers,
      cookies: { cogniplane_refresh: "anything" }
    });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "csrf_origin_mismatch" });
  });

  // A form post from a hostile page has a form body type. Bodyless calls and
  // JSON stay allowed while older frontends still send no body.
  // text/plain is a body type a hostile page can send without a preflight,
  // and Fastify parses it, so this is the guard's own refusal. (Fastify itself
  // refuses a form body type before the route runs.)
  test("rejects a non-JSON body type, accepts no body and JSON", async () => {
    const text = await harness.app.inject({
      method: "POST",
      url: "/auth/refresh",
      headers: { "content-type": "text/plain" },
      payload: "a=1"
    });
    expect(text.statusCode).toBe(415);
    expect(text.json()).toEqual({ error: "unsupported_media_type" });

    for (const call of [{}, { payload: {} }]) {
      const res = await harness.app.inject({ method: "POST", url: "/auth/refresh", ...call });
      expect(res.json()).toEqual({ error: "missing_refresh_token" });
    }
  });

  // See docs/architecture/auth.md: the membership decides
  // before every answer, also the cached successor of a concurrent rotation,
  // which returns before any other database read.
  test.each([
    ["the membership is gone", null, "not_a_member"],
    ["the account is disabled", { ...ACTIVE_MEMBER, account_status: "disabled" }, "session_revoked"],
    ["the security version changed", { ...ACTIVE_MEMBER, security_version: SECURITY_VERSION + 1 }, "session_revoked"]
  ])("does not return a cached rotation result after %s", async (_case, state, error) => {
    const familyId = "fid-cached";
    const jti = "jti-cached";
    const refreshToken = await signRefresh({ sub: "user-c", tid: "tenant-c", jti, fid: familyId });
    await issueRefreshJti(harness.redis, { jti, familyId, ttlSeconds: 60 });
    harness.pool.onQuery(/SELECT email FROM users/, () => ({ rows: [{ email: "c@example.com" }], rowCount: 1 }));

    const first = await harness.app.inject({ method: "POST", url: "/auth/refresh", cookies: { cogniplane_refresh: refreshToken } });
    expect(first.statusCode).toBe(200);

    // The same token again, inside the grace window, would get the cached
    // result. The change came in between.
    harness.authState.current = state;
    const second = await harness.app.inject({ method: "POST", url: "/auth/refresh", cookies: { cogniplane_refresh: refreshToken } });

    expect(second.statusCode).toBe(403);
    expect(second.json()).toEqual({ error });
    expect(harness.redis.store.get(`refresh_family:${familyId}`)).toBe("revoked");
    expectRefreshCookieKept(second.headers["set-cookie"]);
  });

  test.each(["pending_setup", "disabled", "removed"])("ends the session of a member whose account is %s (403)", async (status) => {
    const refreshToken = await signRefresh({ sub: "user-m", tid: "tenant-m", jti: "jti-m", fid: "fid-m" });
    await issueRefreshJti(harness.redis, { jti: "jti-m", familyId: "fid-m", ttlSeconds: 60 });
    harness.authState.current = { ...ACTIVE_MEMBER, account_status: status };

    const res = await harness.app.inject({ method: "POST", url: "/auth/refresh", cookies: { cogniplane_refresh: refreshToken } });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "session_revoked" });
    expect(harness.redis.store.get("refresh_family:fid-m")).toBe("revoked");
    expectRefreshCookieKept(res.headers["set-cookie"]);
  });

  // The token is untouched before the claim, so a database failure there is a
  // retryable 503 and the same cookie still works afterwards.
  test("a membership lookup failure answers 503 without consuming the token", async () => {
    const refreshToken = await signRefresh({ sub: "user-f", tid: "tenant-f", jti: "jti-f", fid: "fid-f" });
    await issueRefreshJti(harness.redis, { jti: "jti-f", familyId: "fid-f", ttlSeconds: 60 });
    harness.pool.onQuery(/SELECT email FROM users/, () => ({ rows: [{ email: "f@example.com" }], rowCount: 1 }));
    harness.authState.fail = true;

    const failed = await harness.app.inject({ method: "POST", url: "/auth/refresh", cookies: { cogniplane_refresh: refreshToken } });

    expect(failed.statusCode).toBe(503);
    expect(failed.json()).toEqual({ error: "refresh_unavailable" });
    expect(failed.headers["retry-after"]).toBe("1");
    expect(harness.redis.store.get("refresh_jti:jti-f")).toBe("fid-f");

    harness.authState.fail = false;
    const retried = await harness.app.inject({ method: "POST", url: "/auth/refresh", cookies: { cogniplane_refresh: refreshToken } });
    expect(retried.statusCode).toBe(200);
  });

  test("keeps the sign-in methods, time and security version of the session it renews", async () => {
    const authTime = Math.floor(Date.now() / 1000) - 3600;
    const refreshToken = await signRefresh({
      sub: "user-s", tid: "tenant-s", jti: "jti-s", fid: "fid-s", amr: ["pwd", "otp"], auth_time: authTime
    });
    await issueRefreshJti(harness.redis, { jti: "jti-s", familyId: "fid-s", ttlSeconds: 60 });
    harness.pool.onQuery(/SELECT email FROM users/, () => ({ rows: [{ email: "s@example.com" }], rowCount: 1 }));

    const res = await harness.app.inject({ method: "POST", url: "/auth/refresh", cookies: { cogniplane_refresh: refreshToken } });

    expect(res.statusCode).toBe(200);
    const access = decodeJwt((res.json() as { accessToken: string }).accessToken);
    const refresh = decodeJwt(parseSetCookie(res.headers["set-cookie"], "cogniplane_refresh")!.value);
    for (const claims of [access, refresh]) {
      expect(claims.amr).toEqual(["pwd", "otp"]);
      expect(claims.sv).toBe(SECURITY_VERSION);
      // A refresh never moves auth_time forward.
      expect(claims.auth_time).toBe(authTime);
    }
  });

  test("allows a same-origin Origin matching API_ORIGIN", async () => {
    const familyId = "fid-same-origin";
    const oldJti = "jti-same-origin";
    const refreshToken = await signRefresh({
      sub: "user-1",
      tid: "tenant-1",
      jti: oldJti,
      fid: familyId
    });
    await issueRefreshJti(harness.redis, { jti: oldJti, familyId, ttlSeconds: 60 });

    harness.pool
      .onQuery(/SELECT email FROM users/, () => ({
        rows: [{ email: "alice@example.com" }],
        rowCount: 1
      }));

    const res = await harness.app.inject({
      method: "POST",
      url: "/auth/refresh",
      headers: { origin: "http://localhost:3000" },
      cookies: { cogniplane_refresh: refreshToken }
    });

    expect(res.statusCode).toBe(200);
    expect((res.json() as { accessToken: string }).accessToken.length).toBeGreaterThan(0);
  });

  // The membership read is one statement on the privileged pool, with no
  // BEGIN, set_config or COMMIT. The email read follows it.
  test("reads the membership with one statement, outside a transaction", async () => {
    const refreshToken = await signRefresh({ sub: "user-1", tid: "tenant-1", jti: "jti-statements", fid: "fid-statements" });
    await issueRefreshJti(harness.redis, { jti: "jti-statements", familyId: "fid-statements", ttlSeconds: 60 });
    harness.pool.onQuery(/SELECT email FROM users/, () => ({ rows: [{ email: "person@example.test" }], rowCount: 1 }));

    const res = await harness.app.inject({ method: "POST", url: "/auth/refresh", cookies: { cogniplane_refresh: refreshToken } });

    expect(res.statusCode).toBe(200);
    expect(harness.pool.queries.map(({ text, values }) => [text.trim().split("\n")[0], values])).toEqual([
      ["SELECT tm.role, li.status AS account_status, li.security_version", ["tenant-1", "user-1"]],
      ["SELECT email FROM users WHERE user_id = $1 LIMIT 1", ["user-1"]]
    ]);
  });

  // An enrolment, a password change, or a sign-out everywhere ended the
  // session. Another tab can have the newer cookie when this answer arrives:
  // for example, the enrolment that increased the security version. A
  // deletion here would delete that cookie too.
  test("refuses a session of an older security version each time, revokes its family and keeps the cookie", async () => {
    const refreshToken = await signRefresh({ sub: "user-1", tid: "tenant-1", jti: "jti-stale", fid: "fid-stale" });
    await issueRefreshJti(harness.redis, { jti: "jti-stale", familyId: "fid-stale", ttlSeconds: 60 });
    harness.authState.current = { ...ACTIVE_MEMBER, security_version: SECURITY_VERSION + 1 };

    for (const attempt of ["first", "second"]) {
      const res = await harness.app.inject({ method: "POST", url: "/auth/refresh", cookies: { cogniplane_refresh: refreshToken } });

      expect(res.statusCode, attempt).toBe(403);
      expect(res.json()).toEqual({ error: "session_revoked" });
      expect(harness.redis.store.get("refresh_family:fid-stale")).toBe("revoked");
      expectRefreshCookieKept(res.headers["set-cookie"]);
    }
  });

  test("refuses a token without a security version (403)", async () => {
    const refreshToken = await signRefresh({ sub: "user-1", tid: "tenant-1", jti: "jti-no-sv", fid: "fid-no-sv", sv: undefined });
    await issueRefreshJti(harness.redis, { jti: "jti-no-sv", familyId: "fid-no-sv", ttlSeconds: 60 });

    const res = await harness.app.inject({ method: "POST", url: "/auth/refresh", cookies: { cogniplane_refresh: refreshToken } });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "session_revoked" });
  });
});

describe("POST /auth/logout", () => {
  let harness: Harness;
  beforeEach(async () => {
    harness = await buildHarness();
  });

  test("revokes the family and clears the refresh cookie", async () => {
    const familyId = "fid-logout";
    const jti = "jti-logout";
    const refreshToken = await signRefresh({
      sub: "user-l",
      tid: "tenant-l",
      jti,
      fid: familyId
    });
    await issueRefreshJti(harness.redis, { jti, familyId, ttlSeconds: 60 });

    const res = await harness.app.inject({
      method: "POST",
      url: "/auth/logout",
      cookies: { cogniplane_refresh: refreshToken }
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(harness.redis.store.get(`refresh_family:${familyId}`)).toBe("revoked");
    expectRefreshCookieCleared(res.headers["set-cookie"]);
  });

  test("tolerates an absent refresh cookie (no Redis writes, 200)", async () => {
    const res = await harness.app.inject({ method: "POST", url: "/auth/logout" });
    expect(res.statusCode).toBe(200);
    expect(harness.redis.store.size).toBe(0);
  });

  test.each(["invalid", "expired"])("treats an %s refresh token as signed out (no Redis writes, 200)", async (kind) => {
    let refreshToken = "not-a-real-jwt";
    if (kind === "expired") {
      // Sign the token 8 days ago: past its 7-day lifetime.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() - 8 * 24 * 60 * 60 * 1000);
      try {
        refreshToken = await signRefresh({ sub: "user-l", tid: "tenant-l", jti: "jti-old", fid: "fid-old" });
      } finally {
        vi.useRealTimers();
      }
    }

    const res = await harness.app.inject({
      method: "POST",
      url: "/auth/logout",
      cookies: { cogniplane_refresh: refreshToken }
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expectRefreshCookieCleared(res.headers["set-cookie"]);
    expect(harness.redis.setCalls).toEqual([]);
  });

  // A failed revocation leaves the family active. A 200 would tell the person
  // that the sign-out succeeded while a copy of the token still works.
  test("answers 503 and keeps the cookie when the revocation fails, and a retry revokes the family", async () => {
    const logLines: Array<{ level: number; msg: string } & Record<string, unknown>> = [];
    const h = await buildHarness({ logLines });
    const familyId = "fid-logout-redis-down";
    const jti = "jti-logout-redis-down";
    const refreshToken = await signRefresh({ sub: "user-l", tid: "tenant-l", jti, fid: familyId });
    await issueRefreshJti(h.redis, { jti, familyId, ttlSeconds: 60 });
    const logout = () => h.app.inject({ method: "POST", url: "/auth/logout", cookies: { cogniplane_refresh: refreshToken } });
    vi.spyOn(h.redis, "set").mockRejectedValueOnce(new Error("READONLY You can't write against a read only replica."));

    const failed = await logout();

    expect(failed.statusCode).toBe(503);
    expect(failed.json()).toEqual({ error: "logout_unavailable" });
    expect(failed.headers["retry-after"]).toBe("1");
    expect(failed.body).not.toContain("READONLY");
    expectRefreshCookieKept(failed.headers["set-cookie"]);
    expect(h.redis.store.get(`refresh_family:${familyId}`)).toBe("active");
    expect(logLines.filter((line) => line.level >= 50).map((line) => line.msg)).toEqual([
      "auth logout: refresh-family revocation failed"
    ]);

    const retried = await logout();

    expect(retried.statusCode).toBe(200);
    expect(retried.json()).toEqual({ ok: true });
    expectRefreshCookieCleared(retried.headers["set-cookie"]);
    expect(h.redis.store.get(`refresh_family:${familyId}`)).toBe("revoked");

    // A copy of the old refresh token cannot continue the session.
    const copied = await h.app.inject({
      method: "POST",
      url: "/auth/refresh",
      cookies: { cogniplane_refresh: refreshToken }
    });
    expect(copied.statusCode).toBe(401);
    expect(copied.json()).toEqual({ error: "token_revoked" });
    expect(parseSetCookie(copied.headers["set-cookie"], "cogniplane_refresh")).toBeNull();
  });

  test("rate-limits before revoking the refresh-token family", async () => {
    const throttled = await buildHarness({ limits: createThrottledLimits() });
    const familyId = "fid-throttled-logout";
    const jti = "jti-throttled-logout";
    const refreshToken = await signRefresh({
      sub: "user-l",
      tid: "tenant-l",
      jti,
      fid: familyId
    });
    await issueRefreshJti(throttled.redis, { jti, familyId, ttlSeconds: 60 });

    const res = await throttled.app.inject({
      method: "POST",
      url: "/auth/logout",
      cookies: { cogniplane_refresh: refreshToken }
    });

    expectRateLimited(res);
    expect(throttled.redis.store.get(`refresh_family:${familyId}`)).toBe("active");
    expect(parseSetCookie(res.headers["set-cookie"], "cogniplane_refresh")).toBeNull();
  });

  test("rejects a cross-site Origin before revoking the family (403)", async () => {
    const consumeRateLimit = vi.fn(async () => null);
    harness = await buildHarness({
      limits: { consumeRateLimit } as unknown as RequestLimitsInterface
    });
    const familyId = "fid-logout-csrf";
    const jti = "jti-logout-csrf";
    const refreshToken = await signRefresh({
      sub: "user-l",
      tid: "tenant-l",
      jti,
      fid: familyId
    });
    await issueRefreshJti(harness.redis, { jti, familyId, ttlSeconds: 60 });

    const res = await harness.app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: { origin: "https://evil.example" },
      cookies: { cogniplane_refresh: refreshToken }
    });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "csrf_origin_mismatch" });
    // The family must still be active — a forged logout cannot revoke it.
    expect(harness.redis.store.get(`refresh_family:${familyId}`)).toBe("active");
    expect(consumeRateLimit).not.toHaveBeenCalled();
  });
});

// Issue #47. These tests use the real limiters, not a mock that refuses
// everything. Every injected request comes from 127.0.0.1, as when many
// people are behind one NAT or one proxy.
describe("refresh and sign-out limits, with the real limiter", () => {
  type Response = Awaited<ReturnType<Harness["app"]["inject"]>>;

  /** Sends until the first 429. Fails when no refusal comes. */
  async function untilRefused(send: () => Promise<Response>): Promise<Response> {
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const res = await send();
      if (res.statusCode === 429) return res;
    }
    throw new Error("the limit never refused a request");
  }

  async function signIn(h: Harness, userId: string, familyId: string): Promise<string> {
    const jti = `jti-${familyId}`;
    await issueRefreshJti(h.redis, { jti, familyId, ttlSeconds: 60 });
    return signRefresh({ sub: userId, tid: "tenant-1", jti, fid: familyId });
  }

  function refresh(h: Harness, token?: string) {
    return h.app.inject({
      method: "POST",
      url: "/auth/refresh",
      ...(token === undefined ? {} : { cookies: { cogniplane_refresh: token } })
    });
  }

  function logout(h: Harness, token?: string) {
    return h.app.inject({
      method: "POST",
      url: "/auth/logout",
      ...(token === undefined ? {} : { cookies: { cogniplane_refresh: token } })
    });
  }

  async function harnessWith(limits: RequestLimitsInterface, opts: Parameters<typeof buildHarness>[0] = {}) {
    const h = await buildHarness({ ...opts, limits });
    h.pool.onQuery(/SELECT email FROM users/, () => ({ rows: [{ email: "person@example.com" }], rowCount: 1 }));
    return h;
  }

  /** Records the subject of each limiter call, then asks the real limiter. */
  function recording(limits: RequestLimitsInterface) {
    const subjects: string[] = [];
    const wrapped = {
      consumeRateLimit: (input: Parameters<RequestLimitsInterface["consumeRateLimit"]>[0]) => {
        subjects.push(`${input.resource} ${input.userId}`);
        return limits.consumeRateLimit(input);
      }
    } as unknown as RequestLimitsInterface;
    return { subjects, limits: wrapped };
  }

  test("a revoked family that reaches its limit does not block another family of the same person", async () => {
    const h = await harnessWith(RequestLimits.fromAppConfig(CONFIG));
    const stolen = await signIn(h, "user-alice", "fid-stolen");
    h.redis.store.set("refresh_family:fid-stolen", "revoked");

    const refused = await untilRefused(() => refresh(h, stolen));
    const current = await refresh(h, await signIn(h, "user-alice", "fid-current"));
    expect(current.statusCode).toBe(200);
    const rotated = parseSetCookie(current.headers["set-cookie"], "cogniplane_refresh")!.value;
    const signedOut = await logout(h, rotated);

    expect(signedOut.statusCode).toBe(200);
    expect(h.redis.store.get("refresh_family:fid-current")).toBe("revoked");
    expect(refused.json()).toMatchObject({ error: "limit_exceeded", resource: "auth_refresh", scope: "user", limit: 60 });
    const retryAfter = Number(refused.headers["retry-after"]);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(retryAfter).toBe(Math.max(1, Math.ceil(refused.json().retryAfterMs / 1000)));
    // The abused family stays refused, for refresh and for sign-out.
    expect((await logout(h, stolen)).statusCode).toBe(429);
  });

  test("a forged or expired refresh token counts per IP and cannot use or exhaust a family's limit", async () => {
    const { limits, subjects } = recording(RequestLimits.fromAppConfig(CONFIG));
    const h = await harnessWith(limits);
    const victim = await signIn(h, "user-victim", "fid-victim");
    const claims = { sub: "user-victim", tid: "tenant-1", jti: "jti-forged", fid: "fid-victim" };
    const otherKey = await signRefresh(claims, { ...CONFIG, JWT_SECRET: "a-secret-that-is-not-the-server-one!!" });
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${encode({ alg: "none", kid: CONFIG.JWT_KEY_ID })}.${encode({ ...claims, iss: "cogniplane", aud: "cogniplane-refresh" })}.`;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() - 8 * 24 * 60 * 60 * 1000);
    let expired: string;
    try {
      expired = await signRefresh(claims);
    } finally {
      vi.useRealTimers();
    }

    const refused = await untilRefused(async () => {
      for (const token of [otherKey, unsigned, expired]) {
        const res = await refresh(h, token);
        if (res.statusCode === 429) return res;
        expect(res.statusCode).toBe(401);
      }
      return logout(h, otherKey);
    });
    const victimRefresh = await refresh(h, victim);

    expect(victimRefresh.statusCode).toBe(200);
    expect(refused.json()).toMatchObject({ resource: "auth_refresh", scope: "user" });
    expect(new Set(subjects.slice(0, -1))).toEqual(new Set(["auth_refresh ip:127.0.0.1"]));
    expect(subjects.at(-1)).toBe("auth_refresh family:fid-victim");
  });

  test("refresh and sign-out without a cookie count per IP, apart from signed-in families", async () => {
    const h = await harnessWith(RequestLimits.fromAppConfig(CONFIG));

    const refused = await untilRefused(() => refresh(h));
    const outRefused = await logout(h);
    const signedIn = await refresh(h, await signIn(h, "user-alice", "fid-alice"));

    expect(signedIn.statusCode).toBe(200);
    expect(refused.json()).toMatchObject({ resource: "auth_refresh", scope: "user", limit: 60 });
    expect(outRefused.statusCode).toBe(429);
    expect(outRefused.headers["retry-after"]).toMatch(/^[1-9]\d*$/);
  });

  test("a limiter outage lets a valid refresh and sign-out through, and logs no token", async () => {
    const logLines: Array<{ level: number; msg: string } & Record<string, unknown>> = [];
    const limits = {
      consumeRateLimit: async () => { throw new RequestLimitsUnavailableError(new Error("connect ECONNREFUSED 10.1.2.3:6379")); }
    } as unknown as RequestLimitsInterface;
    const h = await harnessWith(limits, { logLines });
    const token = await signIn(h, "user-alice", "fid-outage");

    const refreshed = await refresh(h, token);
    const rotated = parseSetCookie(refreshed.headers["set-cookie"], "cogniplane_refresh")!.value;
    const signedOut = await logout(h, rotated);

    expect(refreshed.statusCode).toBe(200);
    expect(signedOut.statusCode).toBe(200);
    expect(h.redis.store.get("refresh_family:fid-outage")).toBe("revoked");
    expect(logLines.filter((line) => line.level === 40).map((line) => [line.msg, line.resource])).toEqual([
      ["rate limiter unavailable", "auth_refresh"],
      ["rate limiter unavailable", "auth_refresh"]
    ]);
    const logged = JSON.stringify(logLines);
    expect(logged).not.toContain(token);
    expect(logged).not.toContain(rotated);
    expect(logged).not.toContain("fid-outage");
  });
});

describe("GET /auth/me", () => {
  test("returns 401 when request.auth is missing", async () => {
    const harness = await buildHarness();
    const res = await harness.app.inject({ method: "GET", url: "/auth/me" });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "unauthorized" });
  });

  test("returns 404 when the user row cannot be found", async () => {
    const harness = await buildHarness({
      authPreHandler: (request) => {
        request.auth = {
          userId: "missing-user",
          tenantId: "tenant-x",
          isAdmin: false,
          role: "member"
        };
      }
    });
    harness.pool.onQuery(/FROM users u/, () => ({ rows: [], rowCount: 0 }));

    const res = await harness.app.inject({ method: "GET", url: "/auth/me" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "user_not_found" });
  });

  test("returns the user, tenant, and role on success", async () => {
    const harness = await buildHarness({
      authPreHandler: (request) => {
        request.auth = {
          userId: "user-1",
          tenantId: "tenant-1",
          isAdmin: true,
          role: "admin"
        };
      }
    });
    harness.pool.onQuery(/FROM users u/, () => ({
      rows: [
        {
          user_id: "user-1",
          email: "alice@example.com",
          display_name: "Alice",
          tenant_id: "tenant-1",
          tenant_name: "Acme",
          slug: "acme",
          role: "admin"
        }
      ],
      rowCount: 1
    }));

    const res = await harness.app.inject({ method: "GET", url: "/auth/me" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      userId: "user-1",
      email: "alice@example.com",
      displayName: "Alice",
      tenantId: "tenant-1",
      tenantName: "Acme",
      tenantSlug: "acme",
      role: "admin"
    });
  });
});
