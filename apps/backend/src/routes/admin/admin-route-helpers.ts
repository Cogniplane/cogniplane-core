import type { FastifyReply } from "fastify";

import { apiError } from "../../lib/http-errors.js";
import { AdminConfigError } from "../../services/admin-config-error.js";

export { AdminIdSchema as adminIdSchema } from "@cogniplane/shared-types";

export function configError(message: string) {
  return apiError("invalid_config", message);
}

function conflictError(message: string) {
  return apiError("conflict", message);
}

function isUniqueViolation(error: unknown): error is { code: string; constraint?: string } {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "23505"
  );
}

export function respondAdminMutationError(reply: FastifyReply, error: unknown, fallback: string) {
  if (isUniqueViolation(error)) {
    reply.code(409);
    return conflictError(error.constraint ? `${fallback} (${error.constraint}).` : fallback);
  }

  if (error instanceof AdminConfigError) {
    reply.code(400);
    return configError(error.message);
  }

  // Unexpected error (Postgres, SDK, fs, ...): rethrow so the global error
  // handler logs the real cause and returns an opaque 500. Raw internal
  // error strings must not reach the client.
  throw error;
}
