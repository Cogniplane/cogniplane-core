import type { PoolClient } from "pg";

import { redactSecrets } from "../../lib/redact-secrets.js";
import { uuidv7 } from "../../lib/uuid.js";

export type RunEventInput = {
  tenantId: string;
  runId: string;
  attemptId?: string | null;
  traceId?: string;
  spanId?: string;
  parentSpanId?: string | null;
  eventType: string;
  severity?: "debug" | "info" | "warn" | "error";
  attributes?: Record<string, unknown>;
  durationMs?: number | null;
  errorClass?: string | null;
};

/** Appends one row to the run event ledger in the caller's transaction. */
export async function recordRunEventInTx(client: PoolClient, input: RunEventInput): Promise<void> {
  const eventId = uuidv7();
  await client.query(
    `INSERT INTO application_run_events (
       tenant_id, event_id, run_id, attempt_id, trace_id, span_id, parent_span_id,
       event_type, severity, attributes_json, duration_ms, error_class
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12)`,
    [
      input.tenantId,
      eventId,
      input.runId,
      input.attemptId ?? null,
      input.traceId ?? input.runId,
      input.spanId ?? eventId,
      input.parentSpanId ?? null,
      input.eventType,
      input.severity ?? "info",
      JSON.stringify(redactSecrets(input.attributes ?? {})),
      input.durationMs ?? null,
      input.errorClass ?? null
    ]
  );
}
