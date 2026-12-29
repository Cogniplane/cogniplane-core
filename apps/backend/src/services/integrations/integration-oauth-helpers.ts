import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import type {} from "@fastify/cookie";
import type { FastifyReply, FastifyRequest } from "fastify";
import { SignJWT, jwtVerify } from "jose";

import type { AppConfig } from "../../config.js";
import { getJwtSigningKey, resolveJwtVerificationKey } from "../../lib/jwt.js";
import { uuidv7 } from "../../lib/uuid.js";
import {
  assertIntegrationOAuthProvider,
  type IntegrationOAuthProvider,
  type IntegrationOAuthStateStore
} from "./integration-oauth-state-store.js";

/**
 * OAuth plumbing shared by the integration connection services (GitHub,
 * Notion, …). Security-relevant token handling belongs here, so a fix reaches
 * every service.
 */

/** Key for signing/verifying the OAuth `state` JWT. */
type IntegrationJwtConfig = Pick<
  AppConfig,
  "JWT_SECRET" | "JWT_KEY_ID" | "JWT_VERIFICATION_KEYS"
>;

export function getSecretKey(config: IntegrationJwtConfig): Uint8Array {
  return getJwtSigningKey(config);
}

export function getVerificationKey(config: IntegrationJwtConfig, kid: unknown): Uint8Array {
  // During a rolling deployment, accept a state JWT without a kid under the
  // active key. Such a state lives only ten minutes.
  return resolveJwtVerificationKey(config, kid, { allowMissingKid: true });
}

/** Absolute expiry timestamp from a provider's `expires_in` seconds field. */
export function toIsoFromNow(seconds: number | undefined): string | null {
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
    ? new Date(Date.now() + seconds * 1000).toISOString()
    : null;
}

/** Settings-page redirect carrying the connect outcome query params. */
export function buildIntegrationRedirectUrl(
  config: Pick<AppConfig, "API_ORIGIN">,
  pathname: string,
  params: Record<string, string>
): string {
  const url = new URL(pathname, config.API_ORIGIN);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

export function mapOAuthProviderError(error: unknown): string {
  if (error === "access_denied") return "access_denied";
  if (error === "server_error" || error === "temporarily_unavailable") {
    return "provider_unavailable";
  }
  return "provider_error";
}

/**
 * Browser binding for the connect flow. The callback is public and the signed
 * `state` names the user who started the flow. Without a binding, an attacker
 * can start a connect and send the provider URL to a victim; the victim's
 * token is then stored on the attacker's account. Authorize sets a random
 * nonce in an httpOnly cookie and puts its SHA-256 in the state. The callback
 * requires the cookie and compares the two.
 */
export type OAuthBrowserBindingCookie = {
  name: string;
  value: string;
  options: {
    httpOnly: true;
    secure: boolean;
    sameSite: "none" | "lax";
    path: string;
    maxAge: number;
  };
};

export function oauthBrowserBindingCookieName(provider: IntegrationOAuthProvider): string {
  assertIntegrationOAuthProvider(provider);
  return `cogniplane_oauth_bind_${provider}`;
}

function hashBrowserNonce(nonce: string): Buffer {
  return createHash("sha256").update(nonce).digest();
}

export function createOAuthBrowserBinding(
  provider: IntegrationOAuthProvider,
  redirectUri: string,
  ttlSeconds: number
): { nonceHash: string; cookie: OAuthBrowserBindingCookie } {
  const nonce = randomBytes(32).toString("base64url");
  const callback = new URL(redirectUri);
  const secure = callback.protocol === "https:";
  return {
    nonceHash: hashBrowserNonce(nonce).toString("base64url"),
    cookie: {
      name: oauthBrowserBindingCookieName(provider),
      value: nonce,
      options: {
        httpOnly: true,
        // Authorize is a credentialed fetch from the frontend origin. When the
        // frontend and the API are different sites, the browser stores a cookie
        // from that response only with SameSite=None, which requires Secure
        // (same as the refresh cookie). The provider then
        // sends the browser to the callback with a top-level GET, which carries
        // the cookie. Plain-http local dev is same-site on localhost, so Lax is
        // sufficient there and Secure is not possible.
        secure,
        sameSite: secure ? "none" : "lax",
        path: callback.pathname,
        maxAge: ttlSeconds
      }
    }
  };
}

/** Constant-time check of the callback cookie against the state's nonce hash. */
export function oauthBrowserBindingMatches(
  nonceHash: unknown,
  browserNonce: string | null | undefined
): boolean {
  if (typeof nonceHash !== "string" || !browserNonce) return false;
  const expected = Buffer.from(nonceHash, "base64url");
  const actual = hashBrowserNonce(browserNonce);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/**
 * Reads the binding nonce in a callback and clears the cookie. The cookie is
 * single-use, so clear it on every outcome. Authorize scopes it to the
 * redirect URI path, which is the path of this callback request.
 */
export function takeOAuthBrowserNonce(
  request: FastifyRequest,
  reply: FastifyReply,
  provider: IntegrationOAuthProvider
): string | null {
  const name = oauthBrowserBindingCookieName(provider);
  const nonce = request.cookies?.[name];
  reply.clearCookie(name, { path: request.url.split("?")[0] });
  return nonce || null;
}

export const OAUTH_STATE_ISSUER = "cogniplane";
export const OAUTH_STATE_TTL_SECONDS = 10 * 60;
export const DEFAULT_TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000;

export type OAuthStatePayload = {
  tid: string;
  sub: string;
  jti: string;
  /** SHA-256 of the browser-binding cookie nonce. */
  bnh: string;
  /** Security version of the session that started authorization. */
  sv?: number;
};

/**
 * Issues a single-use OAuth state JWT and matching browser-binding cookie.
 */
export async function issueOAuthState(input: {
  config: IntegrationJwtConfig;
  provider: IntegrationOAuthProvider;
  audience: string;
  redirectUri: string;
  tenantId: string;
  userId: string;
  ownerSecurityVersion: number | null;
  oauthStates: Pick<IntegrationOAuthStateStore, "issue">;
  ttlSeconds?: number;
}): Promise<{ state: string; browserBinding: OAuthBrowserBindingCookie }> {
  const ttlSeconds = input.ttlSeconds ?? OAUTH_STATE_TTL_SECONDS;
  const jti = uuidv7();
  const binding = createOAuthBrowserBinding(input.provider, input.redirectUri, ttlSeconds);
  await input.oauthStates.issue(input.provider, jti, ttlSeconds);
  const state = await new SignJWT({
    tid: input.tenantId,
    sub: input.userId,
    jti,
    bnh: binding.nonceHash,
    ...(input.ownerSecurityVersion === null ? {} : { sv: input.ownerSecurityVersion })
  } satisfies OAuthStatePayload)
    .setProtectedHeader({ alg: "HS256", kid: input.config.JWT_KEY_ID })
    .setIssuer(OAUTH_STATE_ISSUER)
    .setAudience(input.audience)
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .sign(getSecretKey(input.config));
  return { state, browserBinding: binding.cookie };
}

/**
 * Verifies an OAuth state JWT, checks browser binding before consuming the
 * single-use JTI, and returns the validated claims or null.
 */
export async function consumeOAuthState(input: {
  config: IntegrationJwtConfig;
  provider: IntegrationOAuthProvider;
  audience: string;
  state: string;
  browserNonce?: string | null;
  oauthStates: Pick<IntegrationOAuthStateStore, "consume">;
}): Promise<OAuthStatePayload | null> {
  try {
    const verified = await jwtVerify(
      input.state,
      (protectedHeader) => getVerificationKey(input.config, protectedHeader.kid),
      {
        issuer: OAUTH_STATE_ISSUER,
        audience: input.audience,
        algorithms: ["HS256"]
      }
    );
    const payload = verified.payload as Partial<OAuthStatePayload>;
    if (
      typeof payload.tid !== "string" ||
      typeof payload.sub !== "string" ||
      typeof payload.jti !== "string" ||
      typeof payload.bnh !== "string"
    ) {
      return null;
    }
    // Check browser binding before spending the state so a callback from
    // another browser cannot burn it.
    if (!oauthBrowserBindingMatches(payload.bnh, input.browserNonce)) {
      return null;
    }
    if (!(await input.oauthStates.consume(input.provider, payload.jti))) {
      return null;
    }
    return {
      tid: payload.tid,
      sub: payload.sub,
      jti: payload.jti,
      bnh: payload.bnh,
      ...(typeof payload.sv === "number" && Number.isInteger(payload.sv) ? { sv: payload.sv } : {})
    };
  } catch {
    return null;
  }
}

/** Splits an OAuth scope header into trimmed non-empty scope names. */
export function parseOAuthScopes(scope: string | undefined, separator: string | RegExp = " "): string[] {
  return scope
    ? scope
        .split(separator)
        .map((entry) => entry.trim())
        .filter(Boolean)
    : [];
}

/** True only when the expiry is in the past; null expiry is treated as non-expiring. */
export function isOAuthTokenExpired(value: string | null): boolean {
  if (!value) return false;
  const expiresAt = new Date(value).getTime();
  return Number.isFinite(expiresAt) && expiresAt <= Date.now();
}

/** True when the expiry is within the refresh skew window; null expiry skips refresh. */
export function shouldRefreshOAuthToken(
  value: string | null,
  skewMs: number = DEFAULT_TOKEN_REFRESH_SKEW_MS
): boolean {
  if (!value) return false;
  const expiresAt = new Date(value).getTime();
  return Number.isFinite(expiresAt) && expiresAt - Date.now() <= skewMs;
}

/**
 * Coalesces concurrent OAuth token refreshes for the same key onto one
 * in-flight promise so single-use refresh tokens are redeemed at most once
 * per process.
 */
export class SingleFlightRefresher<T> {
  private readonly inFlight = new Map<string, Promise<T>>();

  run(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const promise = fn().finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, promise);
    return promise;
  }
}
