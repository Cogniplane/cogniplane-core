import { timingSafeEqual } from "node:crypto";

import type { FastifyInstance } from "fastify";
import { OauthException, type WorkOS } from "@workos-inc/node";
import { z } from "zod";

import { type AppConfig, arePasskeysEnabled, isLoginTypeEnabled, isPasswordRecoveryEnabled } from "../config.js";
import { requireBrowserAuthOrigin } from "../lib/browser-auth-origin.js";
import { type Pool, withTenantScope } from "../lib/db.js";
import { apiError } from "../lib/http-errors.js";
import type { AuditEventStore } from "../services/audit-event-store.js";
import type { RefreshTokenRotationService } from "../services/auth/refresh-token-rotation-service.js";
import {
  hasOwnerNoticePendingColumn,
  provisionTenantIdentity,
  resolveWorkOsOrganization,
  WorkOsEmailConflictError,
  WorkOsOwnerBootstrapError,
  WrongLoginTypeError
} from "../services/auth/workos-tenant-provisioning.js";
import type { IntegrationRegistry } from "../services/integrations/integration-registry.js";
import { MemberRemovedError } from "../services/tenant-member-removal.js";
import { clientIpKey, enforceRateLimit } from "../services/rate-limit-reply.js";
import type { LocalAuth } from "../services/auth/local-auth.js";
import type { OwnerNoticeQueue } from "../services/mail/mail-outbox.js";
import type { RequestLimitsInterface } from "../services/request-limits.js";
import type { PrivilegedAuthStateLookup } from "../services/tenant-member-store.js";
import type { WorkOsMembershipRevalidation } from "../services/auth/workos-membership-revalidation.js";
import { type LocalAuthRoutes, registerLocalAuthRoutes } from "./auth-local.js";
import {
  createRefreshTokenRotationService,
  issueSession,
  REFRESH_COOKIE_PATH,
  registerSessionRoutes
} from "./auth-session.js";

const OAUTH_STATE_COOKIE = "cogniplane_oauth_state";
const OAUTH_PKCE_COOKIE = "cogniplane_oauth_pkce";
const OAUTH_STATE_TTL_S = 600;
const OAUTH_PARAM_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
// The WorkOS examples show codes of 25 and 26 characters. The bound keeps
// larger input out of the token request.
const OAUTH_CODE_MAX_LENGTH = 512;
const MEMBERSHIP_REMOVED_MESSAGE =
  "An owner or admin removed you from this organization. Ask them if you need access again.";

// The schema checks only the field types and the code size. The checks in the
// route give the specific errors, and OAUTH_PARAM_PATTERN bounds the state.
const CallbackBodySchema = z.object({
  code: z.string().max(OAUTH_CODE_MAX_LENGTH).optional(),
  state: z.string().optional()
});

/**
 * Classifies HTTP 400 `invalid_grant` from the code exchange as a refused
 * authorization code. Network failures, WorkOS 5xx or 429 answers and refused
 * client configuration remain server errors.
 */
function isRefusedAuthorizationCode(error: unknown): boolean {
  return error instanceof OauthException && error.status === 400 && error.error === "invalid_grant";
}

export function timingSafeEqualString(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

type AuthRouteDeps = {
  /** Privileged pool in jwt mode: session routes run before tenant context. */
  db: Pool;
  /** app_user pool, for the tenant-scoped work of local accounts. */
  appDb?: Pool;
  /** Required when local login is enabled. */
  localAuth?: LocalAuth;
  authStates: Pick<PrivilegedAuthStateLookup, "getAuthState">;
  config: AppConfig;
  auditEvents: AuditEventStore;
  limits?: RequestLimitsInterface;
  ownerNotices?: Pick<OwnerNoticeQueue, "queueOwnerNotice"> | null;
  integrationDescriptors: IntegrationRegistry;
  workosAuth?: {
    client: WorkOS;
    memberships: Pick<WorkOsMembershipRevalidation, "revalidate">;
  };
};

/** Work of the auth routes for the app lifecycle; see LocalAuthRoutes. */
export type AuthRoutes = LocalAuthRoutes;

export async function registerAuthRoutes(app: FastifyInstance, deps: AuthRouteDeps): Promise<AuthRoutes> {
  const { config, integrationDescriptors } = deps;

  // Register callbacks from this app's integration services.
  for (const descriptor of integrationDescriptors.list()) {
    if (descriptor.oauthRoutes) {
      await descriptor.oauthRoutes.register(app);
    }
  }

  // Public in every mode: the login page reads it before anyone signs in.
  app.get("/auth/config", async () => ({
    mode: config.AUTH_MODE,
    loginTypes: [...config.AUTH_LOGIN_TYPES],
    // Self-service recovery sends a link by email.
    passwordRecovery: isPasswordRecoveryEnabled(config),
    passkeys: arePasskeysEnabled(config)
  }));

  switch (config.AUTH_MODE) {
    case "dev-headers":
      // Identity comes from request headers; there is no session to manage.
      return { passwordResets: null };
    case "jwt": {
      const refreshTokens = createRefreshTokenRotationService(app);
      await registerSessionRoutes(app, { ...deps, refreshTokens, workosMemberships: deps.workosAuth?.memberships });
      if (isLoginTypeEnabled(config, "workos")) {
        if (!deps.workosAuth) throw new Error("WorkOS login is enabled but its services are not wired.");
        registerWorkosAuthRoutes(app, { ...deps, refreshTokens, workos: deps.workosAuth.client });
      }
      if (isLoginTypeEnabled(config, "local")) {
        if (!deps.localAuth || !deps.appDb) throw new Error("Local login is enabled but its services are not wired.");
        return registerLocalAuthRoutes(app, {
          db: deps.appDb,
          config,
          auditEvents: deps.auditEvents,
          limits: deps.limits,
          localAuth: deps.localAuth
        });
      }
      return { passwordResets: null };
    }
    default: {
      const unknownMode: never = config.AUTH_MODE;
      throw new Error(`Unknown AUTH_MODE: ${String(unknownMode)}`);
    }
  }
}

function registerWorkosAuthRoutes(
  app: FastifyInstance,
  {
    db,
    appDb,
    config,
    auditEvents,
    limits,
    ownerNotices,
    refreshTokens,
    workos
  }: AuthRouteDeps & { refreshTokens: RefreshTokenRotationService; workos: WorkOS }
): void {
  // Sign-in steps count per client IP (`auth_sign_in`). A limiter outage lets
  // them through, as before; the state and PKCE checks still run.
  app.get("/auth/login", async (request, reply) => {
    if (await enforceRateLimit(request, reply, limits, clientIpKey("auth_sign_in", request))) return reply;

    const { organization, connection } = request.query as Record<string, string | undefined>;

    if (organization !== undefined && !OAUTH_PARAM_PATTERN.test(organization)) {
      return reply.code(400).send({ error: "invalid_oauth_param", field: "organization" });
    }
    if (connection !== undefined && !OAUTH_PARAM_PATTERN.test(connection)) {
      return reply.code(400).send({ error: "invalid_oauth_param", field: "connection" });
    }

    const { url: authorizationUrl, state, codeVerifier } =
      await workos.userManagement.getAuthorizationUrlWithPKCE({
        provider: "authkit",
        clientId: config.WORKOS_CLIENT_ID!,
        redirectUri: config.WORKOS_REDIRECT_URI!,
        ...(organization ? { organizationId: organization, prompt: "login" } : {}),
        ...(connection ? { connectionId: connection } : {})
      });

    reply.setCookie(OAUTH_STATE_COOKIE, state, {
      httpOnly: true,
      secure: true,
      sameSite: "none",
      path: "/",
      maxAge: OAUTH_STATE_TTL_S
    });
    reply.setCookie(OAUTH_PKCE_COOKIE, codeVerifier, {
      httpOnly: true,
      secure: true,
      sameSite: "none",
      path: REFRESH_COOKIE_PATH,
      maxAge: OAUTH_STATE_TTL_S
    });

    return reply.send({ url: authorizationUrl });
  });

  app.post("/auth/callback", async (request, reply) => {
    // This route creates a session, so a hostile page must not be able to
    // post a code of its own and sign the victim in as someone else.
    if (!requireBrowserAuthOrigin(request, reply, config.API_ORIGIN, { requireJson: true })) {
      return reply;
    }
    if (await enforceRateLimit(request, reply, limits, clientIpKey("auth_sign_in", request))) return reply;

    const body = CallbackBodySchema.safeParse(request.body);
    const cookieState = (request.cookies as Record<string, string>)?.[OAUTH_STATE_COOKIE];
    const codeVerifier = (request.cookies as Record<string, string>)?.[OAUTH_PKCE_COOKIE];
    // Always clear the flow cookies — both are single-use regardless of outcome.
    reply.clearCookie(OAUTH_STATE_COOKIE, { path: "/" });
    reply.clearCookie(OAUTH_PKCE_COOKIE, { path: REFRESH_COOKIE_PATH });

    if (!body.success) {
      return reply.code(400).send(apiError("invalid_request"));
    }
    const { code, state } = body.data;

    if (!code) {
      return reply.code(400).send({ error: "missing_code" });
    }

    if (
      !state ||
      !cookieState ||
      !OAUTH_PARAM_PATTERN.test(state) ||
      !timingSafeEqualString(state, cookieState)
    ) {
      return reply.code(400).send({ error: "invalid_state" });
    }

    if (!codeVerifier || !PKCE_VERIFIER_PATTERN.test(codeVerifier)) {
      return reply.code(400).send({ error: "invalid_pkce_verifier" });
    }

    const authResponse = await workos.userManagement
      .authenticateWithCode({
        code,
        clientId: config.WORKOS_CLIENT_ID!,
        codeVerifier
      })
      .catch((error: unknown) => {
        if (isRefusedAuthorizationCode(error)) return null;
        throw error;
      });
    if (!authResponse) {
      // The WorkOS answer can name the code, so it is not logged.
      request.log.warn("auth callback 401: WorkOS refused the authorization code");
      return reply.code(401).send(apiError("invalid_code"));
    }

    const workosUser = authResponse.user;

    // WorkOS types email as string | null; guard before inserting into DB.
    if (!workosUser.email) {
      return reply.code(403).send({ error: "email_required" });
    }

    const organization = await resolveWorkOsOrganization(workos, {
      workosUserId: workosUser.id,
      organizationIdHint: authResponse.organizationId
    });

    if (organization.status === "selection_required") {
      return reply.code(409).send({
        error: "organization_selection_required",
        organizations: organization.organizations
      });
    }

    if (organization.status === "no_organization") {
      return reply.code(403).send({ error: "no_organization" });
    }

    const displayName = `${workosUser.firstName ?? ""} ${workosUser.lastName ?? ""}`.trim();
    let identity: Awaited<ReturnType<typeof provisionTenantIdentity>>;
    try {
      identity = await provisionTenantIdentity(db, {
        organizationId: organization.organizationId,
        organizationName: organization.organizationName,
        workosUserId: workosUser.id,
        email: workosUser.email,
        displayName,
        workosRoleSlug: organization.roleSlug
      });
    } catch (error) {
      if (error instanceof WorkOsOwnerBootstrapError) {
        return reply.code(403).send(apiError("owner_bootstrap_required", "A WorkOS organization admin must sign in first to create this tenant."));
      }
      // The tenant removed this user. The removal lasts whatever WorkOS says
      // (services/tenant-member-removal.ts); nothing was written.
      if (error instanceof MemberRemovedError) {
        request.log.warn(
          { tenantId: error.tenantId, workosUserId: workosUser.id },
          "auth callback 403: the tenant removed this member"
        );
        return reply.code(403).send(apiError("membership_removed", MEMBERSHIP_REMOVED_MESSAGE));
      }
      if (error instanceof WrongLoginTypeError) {
        request.log.warn(
          { organizationId: organization.organizationId },
          "auth callback 403: the organization's tenant does not use WorkOS login"
        );
        return reply.code(403).send({ error: "wrong_login_type" });
      }
      // The email belongs to a different WorkOS identity. Answer 409 rather
      // than letting the unique violation surface as a 500. Both the typed
      // error and a raw 23505 are handled: a concurrent login can still lose
      // the race on the email constraint after our check.
      const isEmailConflict =
        error instanceof WorkOsEmailConflictError ||
        (error as { code?: string })?.code === "23505";
      if (!isEmailConflict) throw error;
      request.log.warn(
        { workosUserId: workosUser.id },
        "auth callback 409: email already bound to a different WorkOS identity"
      );
      return reply.code(409).send({ error: "email_in_use" });
    }

    // Queue pending owner notice under app_user (`email_outbox` forbids maintenance INSERT)
    // and clear `owner_notice_pending` atomically so any outage retries on next login.
    if (ownerNotices && identity.needsOwnerNotice) {
      await withTenantScope(appDb ?? db, identity.tenantId, async (client) => {
        await ownerNotices.queueOwnerNotice(client, identity.tenantId, {
          actorUserId: identity.userId,
          change: {
            setting: "member_role",
            targetUserId: identity.userId,
            previousRole: "none",
            role: identity.role
          }
        });
        if (await hasOwnerNoticePendingColumn(client)) {
          await client.query(
            `UPDATE tenant_memberships
             SET owner_notice_pending = false
             WHERE tenant_id = $1 AND user_id = $2`,
            [identity.tenantId, identity.userId]
          );
        }
      });
    }

    if (identity.previousRole !== undefined && identity.previousRole !== identity.role) {
      await auditEvents.create({
        tenantId: identity.tenantId,
        sessionId: null,
        userId: identity.userId,
        type: "role_changed",
        payload: { from: identity.previousRole, to: identity.role },
        ipAddress: request.ip,
        userAgent: request.headers["user-agent"] ?? null
      });
    }

    // App RBAC is authoritative after provisioning (see
    // resolveTenantMembershipRole), so a WorkOS-side role change does not
    // propagate — including a revocation. Record the divergence so an
    // IdP-demoted user who still holds an elevated app role is visible in
    // the audit trail instead of silent. Owners are excluded: owner is an
    // app-level role WorkOS has no slug for.
    const idpRole = organization.roleSlug === "admin" ? "admin" : "member";
    if (identity.previousRole !== undefined && identity.role !== "owner" && identity.role !== idpRole) {
      await auditEvents.create({
        tenantId: identity.tenantId,
        sessionId: null,
        userId: identity.userId,
        type: "role_sync_divergence",
        payload: { appRole: identity.role, workosRoleSlug: organization.roleSlug ?? null },
        ipAddress: request.ip,
        userAgent: request.headers["user-agent"] ?? null
      });
    }

    const accessToken = await issueSession(reply, config, refreshTokens, {
      userId: identity.userId,
      tenantId: identity.tenantId,
      role: identity.role,
      email: workosUser.email,
      amr: ["workos"]
    });

    return reply.send({
      accessToken,
      user: {
        userId: identity.userId,
        email: workosUser.email,
        displayName,
        tenantId: identity.tenantId,
        role: identity.role
      }
    });
  });

  app.get("/auth/organizations", async (request, reply) => {
    if (!request.auth?.userId) {
      return reply.code(401).send({ error: "unauthorized" });
    }

    // One WorkOS API call per membership below — unlimited, an authenticated
    // user can amplify backend→WorkOS traffic until WorkOS throttles the
    // whole deployment.
    if (limits) {
      const limitError = await limits.consumeRateLimit({
        resource: "auth_organizations",
        userId: request.auth.userId,
        tenantId: request.auth.tenantId
      });
      if (limitError) {
        reply.code(429);
        reply.header("retry-after", Math.max(1, Math.ceil(limitError.retryAfterMs / 1000)));
        return reply.send(limitError);
      }
    }

    const userResult = await db.query(
      `SELECT workos_user_id, auth_source FROM users WHERE user_id = $1 LIMIT 1`,
      [request.auth.userId]
    );
    // A user of another login path has no WorkOS organizations to list, and
    // must not make this route call WorkOS at all.
    if (userResult.rows[0]?.auth_source === "local") {
      return reply.code(403).send({ error: "login_type_not_allowed" });
    }
    const workosUserId = userResult.rows[0]?.workos_user_id as string | undefined;
    if (!workosUserId) {
      return reply.send({ organizations: [] });
    }

    const memberships = await workos.userManagement.listOrganizationMemberships({
      userId: workosUserId
    });
    const orgs = await Promise.all(
      memberships.data.map(async (m) => {
        const org = await workos.organizations.getOrganization(m.organizationId);
        return { id: org.id, name: org.name };
      })
    );

    return reply.send({ organizations: orgs });
  });
}
