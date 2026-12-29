import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { z } from "zod";

import { ensureUser } from "../../lib/db.js";
import { apiError, notFoundError } from "../../lib/http-errors.js";
import { parseRequestInput } from "../../lib/route-validation.js";
import { serialize } from "../../lib/serialize-response.js";
import {
  ConnectionConfirmError,
  connectionConfirmErrorStatus,
  connectionSaverVersion
} from "../auth/security-change.js";
import type { RequestLimitsInterface } from "../request-limits.js";
import {
  buildIntegrationRedirectUrl,
  mapOAuthProviderError,
  takeOAuthBrowserNonce,
  type OAuthBrowserBindingCookie
} from "./integration-oauth-helpers.js";
import type { IntegrationOAuthProvider } from "./integration-oauth-state-store.js";
import { enforceOAuthCallbackRateLimit } from "./oauth-callback-rate-limit.js";

export type OAuthCallbackHandlerSpec = {
  provider: IntegrationOAuthProvider;
  settingsPath: string;
  authQueryParam: string;
  completeAuthorization: (input: {
    code?: string | null;
    state?: string | null;
    browserNonce?: string | null;
  }) => Promise<string>;
  limits?: Pick<RequestLimitsInterface, "consumeRateLimit">;
};

/**
 * Builds the Fastify handler for a public OAuth callback GET route
 * (rate-limited, browser-nonce validated, fixed reason codes). Callers keep
 * literal `app.get("/...", handler)` declarations so static route indexing
 * sees every endpoint.
 */
export function createIntegrationOAuthCallbackHandler(
  app: FastifyInstance,
  spec: OAuthCallbackHandlerSpec
) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (await enforceOAuthCallbackRateLimit(request, reply, spec.limits)) return reply;
    const browserNonce = takeOAuthBrowserNonce(request, reply, spec.provider);
    const query = request.query as {
      code?: string;
      state?: string;
      error?: string;
      error_description?: string;
    };
    if (query.error) {
      // Redirect to the frontend origin with a fixed reason code. The provider's
      // own text is never reflected into the URL.
      return reply.redirect(
        buildIntegrationRedirectUrl(app.config, spec.settingsPath, {
          [spec.authQueryParam]: "error",
          reason: mapOAuthProviderError(query.error)
        })
      );
    }
    const redirectUrl = await spec.completeAuthorization({
      code: query.code ?? null,
      state: query.state ?? null,
      browserNonce
    });
    return reply.redirect(redirectUrl);
  };
}

export type UserOAuthConnectionHandlersSpec<
  TStatus extends Record<string, unknown>,
  TConfirmBody,
  TUserConnection
> = {
  integrationId: string;
  errorPrefix: string;
  statusSchema: z.ZodTypeAny;
  confirmRequestSchema: z.ZodType<TConfirmBody>;
  userConnectionSchema: z.ZodTypeAny;
  isNotConfiguredError: (error: unknown) => boolean;
  loadIntegrationEnablement: (tenantId: string, integrationId: string) => Promise<Record<string, unknown>>;
  getConnectionStatus: (tenantId: string, userId: string) => Promise<TStatus>;
  getAuthorizationUrl: (input: {
    tenantId: string;
    userId: string;
    ownerSecurityVersion: number | null;
  }) => Promise<{ url: string; browserBinding: OAuthBrowserBindingCookie }>;
  confirm: (
    tenantId: string,
    userId: string,
    body: TConfirmBody,
    ownerSecurityVersion: number | null
  ) => Promise<TUserConnection>;
  disconnect: (tenantId: string, userId: string) => Promise<boolean>;
};

/**
 * Builds the four standard member connection handlers shared by all user-level
 * OAuth integrations: status, authorize, confirm, disconnect. Callers register
 * them on literal paths so static route indexing sees every endpoint.
 */
export function createUserOAuthConnectionHandlers<
  TStatus extends Record<string, unknown>,
  TConfirmBody,
  TUserConnection
>(
  app: FastifyInstance,
  spec: UserOAuthConnectionHandlersSpec<TStatus, TConfirmBody, TUserConnection>
) {
  return {
    status: async (request: FastifyRequest) => {
      const { userId, tenantId } = request.auth;
      await ensureUser(app.db, userId);
      const [status, enablement] = await Promise.all([
        spec.getConnectionStatus(tenantId, userId),
        spec.loadIntegrationEnablement(tenantId, spec.integrationId)
      ]);
      return serialize(spec.statusSchema, { ...status, ...enablement });
    },

    authorize: async (request: FastifyRequest, reply: FastifyReply) => {
      const { userId, tenantId } = request.auth;
      await ensureUser(app.db, userId);

      try {
        const { url, browserBinding } = await spec.getAuthorizationUrl({
          tenantId,
          userId,
          ownerSecurityVersion: await connectionSaverVersion(request, app)
        });
        reply.setCookie(browserBinding.name, browserBinding.value, browserBinding.options);
        return { url };
      } catch (error) {
        if (spec.isNotConfiguredError(error)) {
          reply.code(503);
          return notFoundError(`${spec.errorPrefix}_integration_not_configured`);
        }
        throw error;
      }
    },

    confirm: async (request: FastifyRequest, reply: FastifyReply) => {
      const { userId, tenantId } = request.auth;
      await ensureUser(app.db, userId);
      const body = parseRequestInput(reply, spec.confirmRequestSchema, request.body);
      if (!body.ok) return body.response;
      try {
        const userConnection = await spec.confirm(
          tenantId,
          userId,
          body.value,
          await connectionSaverVersion(request, app)
        );
        return { userConnection: serialize(spec.userConnectionSchema, userConnection) };
      } catch (error) {
        if (error instanceof ConnectionConfirmError) {
          reply.code(connectionConfirmErrorStatus(error));
          return apiError(`${spec.errorPrefix}_${error.code}`, error.message);
        }
        throw error;
      }
    },

    disconnect: async (request: FastifyRequest, reply: FastifyReply) => {
      const { userId, tenantId } = request.auth;
      await ensureUser(app.db, userId);
      const removed = await spec.disconnect(tenantId, userId);
      if (!removed) {
        reply.code(404);
        return notFoundError(`${spec.errorPrefix}_connection_not_found`);
      }
      reply.code(204);
      return null;
    }
  };
}
