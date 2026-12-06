import type { FastifyInstance } from "fastify";

import { AdminSessionsListResponseSchema } from "@cogniplane/shared-types";

import { withAdminAggregateScope } from "../../lib/db.js";
import { isUtcMicrosText, utcMicrosText } from "../../lib/db-mappers.js";
import { apiError } from "../../lib/http-errors.js";
import { parseRequestInput } from "../../lib/route-validation.js";
import { serialize } from "../../lib/serialize-response.js";
import {
  deriveSessionAlerts,
  type AdminSessionAlert,
  type AdminSessionAlertKind
} from "../../services/admin-session-alerts.js";
import { adminSessionsListQuerySchema } from "./admin-route-schemas.js";
import { withAdmin } from "../../lib/admin-guard.js";

export type { AdminSessionAlert, AdminSessionAlertKind };

export type AdminSessionRow = {
  sessionId: string;
  userId: string;
  userEmail: string | null;
  createdAt: string;
  lastActivityAt: string;
  messageCount: number;
  runtimeProvider: "deep-agents" | null;
  modelName: string | null;
  status: "active" | "completed" | "errored";
  alerts: AdminSessionAlert[];
  skillsUsedCount: number;
  mcpServersUsedCount: number;
};

type CursorPayload = {
  lastActivityAt: string;
  sessionId: string;
};

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(raw: string): CursorPayload | null {
  try {
    const json = Buffer.from(raw, "base64url").toString("utf8");
    const parsed = JSON.parse(json) as Partial<CursorPayload>;
    // The time goes into `$6::timestamptz`: accept only the text that
    // encodeCursor writes (see isUtcMicrosText).
    if (!isUtcMicrosText(parsed.lastActivityAt) || typeof parsed.sessionId !== "string") {
      return null;
    }
    return { lastActivityAt: parsed.lastActivityAt, sessionId: parsed.sessionId };
  } catch {
    return null;
  }
}

export async function registerAdminSessionRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/admin/sessions",
    withAdmin(app, async (request, reply) => {
      const parsed = parseRequestInput(reply, adminSessionsListQuerySchema, request.query);
      if (!parsed.ok) {
        return parsed.response;
      }

      const { userId, from, to, status, alert, cursor, limit } = parsed.value;

      const cursorPayload = cursor ? decodeCursor(cursor) : null;
      if (cursor && !cursorPayload) {
        reply.code(400);
        return apiError("invalid_cursor", "The pagination cursor is malformed.");
      }

      const { tenantId } = request.auth;

      const { rows, alerts, usage } = await withAdminAggregateScope(app.db, tenantId, async (client) => {
        const alertKinds = alert ?? [];
        // Two steps, so that the cost follows the number of sessions and not
        // the number of messages of the tenant (plans:
        // docs/architecture/data.md#admin-session-queries).
        //   1. `page` selects the sessions of the page. For each candidate
        //      session it reads one index entry: the newest message time
        //      (messages_session_timeline_idx). The error filter reads
        //      messages_session_error_idx.
        //   2. The outer query aggregates the messages of the page rows only.
        const result = await client.query(
          `
            WITH page AS (
              SELECT
                s.session_id,
                s.user_id,
                s.created_at,
                COALESCE(la.created_at, s.created_at) AS last_activity_at
              FROM sessions s
              LEFT JOIN LATERAL (
                SELECT created_at
                FROM messages
                WHERE tenant_id = $1
                  AND session_id = s.session_id
                ORDER BY created_at DESC
                LIMIT 1
              ) la ON TRUE
              WHERE s.tenant_id = $1
                AND s.status <> 'deleted'
                AND ($2::text        IS NULL OR s.user_id = $2)
                AND ($3::timestamptz IS NULL OR s.created_at >= $3)
                AND ($4::timestamptz IS NULL OR s.created_at <= $4)
                AND (
                  $5::text IS NULL
                  OR ($5 = 'errored') = EXISTS (
                    SELECT 1 FROM messages me
                    WHERE me.tenant_id = $1
                      AND me.session_id = s.session_id
                      AND me.status IN ('failed', 'error')
                  )
                )
                AND (
                  $6::timestamptz IS NULL
                  OR (COALESCE(la.created_at, s.created_at), s.session_id)
                     < ($6::timestamptz, $7::text)
                )
                AND (
                  COALESCE(array_length($9::text[], 1), 0) = 0
                  OR (
                    ('pii-blocked' = ANY($9::text[]) AND EXISTS (
                      SELECT 1 FROM pii_scan_runs psr
                      WHERE psr.tenant_id = $1
                        AND psr.source_session_id = s.session_id
                        AND psr.status = 'blocked'
                    ))
                    OR ('pii-transformed' = ANY($9::text[]) AND EXISTS (
                      SELECT 1 FROM pii_scan_runs psr
                      WHERE psr.tenant_id = $1
                        AND psr.source_session_id = s.session_id
                        AND psr.status = 'transformed'
                    ))
                    OR ('pii-detected' = ANY($9::text[]) AND EXISTS (
                      SELECT 1 FROM pii_scan_runs psr
                      WHERE psr.tenant_id = $1
                        AND psr.source_session_id = s.session_id
                        AND psr.status = 'completed'
                        AND jsonb_array_length(psr.findings_json) > 0
                    ))
                    OR ('approval-rejected' = ANY($9::text[]) AND EXISTS (
                      SELECT 1 FROM approvals a
                      WHERE a.tenant_id = $1
                        AND a.session_id = s.session_id
                        AND a.status = 'rejected'
                    ))
                    OR ('approval-pending' = ANY($9::text[]) AND EXISTS (
                      SELECT 1 FROM approvals a
                      WHERE a.tenant_id = $1
                        AND a.session_id = s.session_id
                        AND a.status = 'pending'
                    ))
                    OR ('errored' = ANY($9::text[]) AND EXISTS (
                      SELECT 1 FROM messages me
                      WHERE me.tenant_id = $1
                        AND me.session_id = s.session_id
                        AND me.status IN ('failed', 'error')
                    ))
                  )
                )
              ORDER BY last_activity_at DESC, s.session_id DESC
              LIMIT $8
            )
            SELECT
              p.session_id,
              p.user_id,
              u.email AS user_email,
              p.created_at,
              CASE
                WHEN COALESCE(m.has_error, FALSE) THEN 'errored'
                ELSE 'active'
              END AS admin_status,
              p.last_activity_at,
              ${utcMicrosText("p.last_activity_at")} AS cursor_last_activity_at,
              COALESCE(m.message_count, 0)::int AS message_count,
              rs.runtime_provider,
              m.last_model_name
            FROM page p
            LEFT JOIN users u ON u.user_id = p.user_id
            LEFT JOIN LATERAL (
              SELECT
                COUNT(*) AS message_count,
                BOOL_OR(status IN ('failed', 'error')) AS has_error,
                (ARRAY_AGG(model_name ORDER BY created_at DESC)
                  FILTER (WHERE model_name IS NOT NULL))[1] AS last_model_name
              FROM messages
              WHERE tenant_id = $1
                AND session_id = p.session_id
            ) m ON TRUE
            LEFT JOIN LATERAL (
              SELECT runtime_provider
              FROM runtime_sessions
              WHERE session_id = p.session_id
              ORDER BY created_at DESC, id DESC
              LIMIT 1
            ) rs ON TRUE
            ORDER BY p.last_activity_at DESC, p.session_id DESC
          `,
          [
            tenantId,
            userId ?? null,
            from ?? null,
            to ?? null,
            status ?? null,
            cursorPayload?.lastActivityAt ?? null,
            cursorPayload?.sessionId ?? null,
            limit + 1,
            alertKinds
          ]
        );
        const fetchedSessionIds = result.rows
          .slice(0, limit)
          .map((row) => String(row.session_id));
        const alertMap = await deriveSessionAlerts(client, tenantId, fetchedSessionIds);

        const usageMap = new Map<
          string,
          { skillsUsedCount: number; mcpServersUsedCount: number }
        >();
        if (fetchedSessionIds.length > 0) {
          const usageResult = await client.query<{
            session_id: string;
            resource_type: string;
            distinct_invoked: string;
          }>(
            `
              SELECT
                session_id,
                resource_type,
                COUNT(DISTINCT resource_id) AS distinct_invoked
              FROM resource_activations
              WHERE tenant_id = $1
                AND session_id = ANY($2::text[])
                AND event_type = 'invoked'
                AND resource_type IN ('skill', 'mcp_server')
              GROUP BY session_id, resource_type
            `,
            [tenantId, fetchedSessionIds]
          );
          for (const row of usageResult.rows) {
            const sessionId = String(row.session_id);
            const entry = usageMap.get(sessionId) ?? {
              skillsUsedCount: 0,
              mcpServersUsedCount: 0
            };
            const count = Number(row.distinct_invoked ?? 0);
            if (row.resource_type === "skill") {
              entry.skillsUsedCount = count;
            } else if (row.resource_type === "mcp_server") {
              entry.mcpServersUsedCount = count;
            }
            usageMap.set(sessionId, entry);
          }
        }

        return { rows: result.rows, alerts: alertMap, usage: usageMap };
      });

      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;

      const items: AdminSessionRow[] = pageRows.map((row) => {
        const sessionId = String(row.session_id);
        const usageEntry = usage.get(sessionId);
        return {
          sessionId,
          userId: String(row.user_id),
          userEmail: row.user_email == null ? null : String(row.user_email),
          createdAt: new Date(row.created_at).toISOString(),
          lastActivityAt: new Date(row.last_activity_at).toISOString(),
          messageCount: Number(row.message_count ?? 0),
          runtimeProvider: row.runtime_provider == null ? null : (String(row.runtime_provider) as AdminSessionRow["runtimeProvider"]),
          modelName: row.last_model_name == null ? null : String(row.last_model_name),
          status: String(row.admin_status) as AdminSessionRow["status"],
          alerts: alerts.get(sessionId) ?? [],
          skillsUsedCount: usageEntry?.skillsUsedCount ?? 0,
          mcpServersUsedCount: usageEntry?.mcpServersUsedCount ?? 0
        };
      });

      const nextCursor = hasMore && items.length > 0
        ? encodeCursor({
            lastActivityAt: String(pageRows[pageRows.length - 1].cursor_last_activity_at),
            sessionId: items[items.length - 1].sessionId
          })
        : null;

      return serialize(AdminSessionsListResponseSchema, { items, nextCursor });
    })
  );
}
