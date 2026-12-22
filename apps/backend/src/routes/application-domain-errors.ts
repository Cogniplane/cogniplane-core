import type { FastifyReply } from "fastify";

import { apiError } from "../lib/http-errors.js";
import { ApplicationDomainError } from "../services/applications/application-errors.js";
import { ApplicationSqlValidationError } from "../services/applications/application-sql.js";
import { DatasetIngestionError } from "../services/applications/dataset-ingestion.js";
import { DatasetPiiBlockedError } from "../services/applications/dataset-pii.js";
import {
  CsvValidationError,
  DatasetAccessDeniedError,
  DatasetNotFoundError,
  DatasetValidationError
} from "../services/applications/dataset-store.js";
import { PiiProtectionServiceError } from "../services/pii/pii-protection-service.js";

/** Answers a domain error of the application and dataset routes. Any other error goes on. */
export function handleDomainError(reply: FastifyReply, error: unknown): unknown {
  if (error instanceof ApplicationDomainError) {
    return reply.code(error.statusCode).send(apiError(error.code, error.message));
  }
  if (error instanceof ApplicationSqlValidationError) {
    return reply.code(400).send(apiError(error.code, error.message));
  }
  if (error instanceof CsvValidationError) {
    return reply.code(400).send(apiError(error.code, error.message));
  }
  if (error instanceof DatasetValidationError) {
    return reply.code(400).send(apiError(error.code, error.message));
  }
  if (error instanceof DatasetAccessDeniedError) {
    return reply.code(403).send(apiError(error.code, error.message));
  }
  if (error instanceof DatasetPiiBlockedError) {
    return reply.code(422).send(apiError(error.code, error.blockReason));
  }
  if (error instanceof PiiProtectionServiceError) {
    const status =
      error.code === "file_too_large"
        ? 413
        : error.code === "pii_transform_incomplete"
          ? 422
          : 503;
    const publicMessage =
      error.code === "file_too_large"
        ? "Dataset CSV exceeds maximum PII scan size limit."
        : error.code === "pii_transform_incomplete"
          ? "Dataset CSV contains PII that cannot be completely redacted within bounded transform limits."
          : "PII protection service is temporarily unavailable.";
    return reply.code(status).send(apiError(error.code, publicMessage));
  }
  if (error instanceof DatasetIngestionError) {
    const status =
      error.code === "source_revoked" || error.code === "tool_not_read_only"
        ? 403
        : error.code === "invalid_source_config" ||
            error.code === "invalid_source_server" ||
            error.code === "invalid_sync_payload" ||
            error.code === "invalid_sync_cursor"
          ? 400
          : 502;
    return reply.code(status).send(apiError(error.code, error.message));
  }
  if (error instanceof DatasetNotFoundError) {
    return reply.code(404).send(apiError(error.code, error.message));
  }
  throw error;
}
