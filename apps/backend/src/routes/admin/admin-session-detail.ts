import type { FastifyInstance } from "fastify";

import { AdminSessionDetailResponseSchema } from "@cogniplane/shared-types";

import { withAdminAggregateScope } from "../../lib/db.js";
import { notFoundError } from "../../lib/http-errors.js";
import { parseRequestInput } from "../../lib/route-validation.js";
import { sessionIdParams } from "../../lib/route-schemas.js";
import { serialize } from "../../lib/serialize-response.js";
import { withAdmin } from "../../lib/admin-guard.js";
import { adminSessionDetailQuerySchema } from "./admin-route-schemas.js";
import {
  ADMIN_SESSION_READ_SUBJECT_COLUMNS,
  recordAdminSessionRead,
  toAdminSessionReadSubject
} from "./admin-session-read-audit.js";
import {
  readSessionMessagesPage,
  readSessionToolEventsPage,
  readSessionToolResultsPage,
  toIso,
  toJson,
  type AdminSessionDetailMessage,
  type AdminSessionDetailMessageToolResult,
  type AdminSessionDetailToolEvent
} from "./admin-session-timeline.js";

export type {
  AdminSessionDetailMessage,
  AdminSessionDetailMessageToolResult,
  AdminSessionDetailToolEvent
} from "./admin-session-timeline.js";

export type AdminSessionDetailOverview = {
  sessionId: string;
  userId: string;
  userEmail: string | null;
  tenantId: string;
  sessionName: string;
  status: "active" | "completed" | "errored";
  /** True when the session is in Trash. `status` does not show it. */
  trashed: boolean;
  trashedAt: string | null;
  /** The project of the session. Null for a personal chat. */
  projectId: string | null;
  projectName: string | null;
  runtimeProvider: "deep-agents" | null;
  createdAt: string;
  lastActivityAt: string;
  messageCount: number;
  totalCostUsd: number;
  totalTokens: number;
};

export type AdminSessionDetailApproval = {
  approvalId: string;
  turnId: string;
  itemId: string;
  requestMethod: string;
  kind: string;
  title: string;
  summary: string;
  status: string;
  decision: string | null;
  requestPayload: unknown;
  createdAt: string;
  resolvedAt: string | null;
};

export type AdminSessionDetailPiiRun = {
  scanRunId: string;
  subjectType: "message" | "artifact" | "project_instructions";
  instructionsRevision?: number | null;
  subjectId: string;
  sourceUserId: string | null;
  mode: string;
  providerType: string | null;
  providerModel: string | null;
  status: string;
  findings: unknown[];
  summaryText: string | null;
  actionTaken: string | null;
  errorMessage: string | null;
  createdAt: string;
  completedAt: string | null;
};

export type AdminSessionDetailAuditEvent = {
  eventType: string;
  userId: string;
  approvalId: string | null;
  payload: unknown;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: string;
};

export type AdminSessionDetailArtifact = {
  artifactId: string;
  artifactType: string;
  artifactName: string;
  mimeType: string;
  fileSizeBytes: number;
  status: string;
  createdAt: string;
};

export type AdminSessionDetailResourceUsage = {
  resourceId: string;
  name: string;
  materialized: boolean;
  invokedCount: number;
};

export type AdminSessionDetailResponse = {
  overview: AdminSessionDetailOverview;
  messages: AdminSessionDetailMessage[];
  approvals: AdminSessionDetailApproval[];
  piiRuns: AdminSessionDetailPiiRun[];
  auditEvents: AdminSessionDetailAuditEvent[];
  toolEvents: AdminSessionDetailToolEvent[];
  messageToolResults: AdminSessionDetailMessageToolResult[];
  artifacts: AdminSessionDetailArtifact[];
  skills: AdminSessionDetailResourceUsage[];
  mcpServers: AdminSessionDetailResourceUsage[];
  /** Null when the list is complete. See admin-session-timeline.ts. */
  nextCursors: {
    messages: string | null;
    messageToolResults: string | null;
    toolEvents: string | null;
  };
};

function toIsoOrNull(value: unknown): string | null {
  if (value == null) return null;
  return toIso(value);
}

export async function registerAdminSessionDetailRoute(app: FastifyInstance): Promise<void> {
  app.get(
    "/admin/sessions/:sessionId",
    withAdmin(app, async (request, reply) => {
      const paramsResult = parseRequestInput(reply, sessionIdParams, request.params);
      if (!paramsResult.ok) {
        return paramsResult.response;
      }

      const queryResult = parseRequestInput(reply, adminSessionDetailQuerySchema, request.query);
      if (!queryResult.ok) {
        return queryResult.response;
      }

      const { sessionId } = paramsResult.value;
      const { tenantId } = request.auth;
      const firstPage = { tenantId, sessionId, cursor: null, limit: queryResult.value.limit };

      const detail = await withAdminAggregateScope(app.db, tenantId, async (client) => {
        const headerResult = await client.query(
          `
            SELECT
              ${ADMIN_SESSION_READ_SUBJECT_COLUMNS},
              u.email AS user_email,
              p.name AS project_name,
              s.tenant_id,
              s.session_name,
              CASE
                WHEN COALESCE(m.has_error, FALSE) THEN 'errored'
                ELSE 'active'
              END AS admin_status,
              s.created_at,
              rs.runtime_provider,
              COALESCE(m.last_activity_at, s.created_at) AS last_activity_at,
              COALESCE(m.message_count, 0)::int          AS message_count,
              COALESCE(m.total_cost_usd, 0)::float       AS total_cost_usd,
              COALESCE(m.total_tokens, 0)::bigint        AS total_tokens
            FROM sessions s
            LEFT JOIN users u ON u.user_id = s.user_id
            LEFT JOIN projects p ON p.tenant_id = s.tenant_id AND p.project_id = s.project_id
            LEFT JOIN LATERAL (
              SELECT runtime_provider
              FROM runtime_sessions
              WHERE session_id = s.session_id
              ORDER BY created_at DESC, id DESC
              LIMIT 1
            ) rs ON TRUE
            -- The aggregate names the session, so that it reads the messages
            -- of this session only and does not depend on the planner to
            -- push the session id into a tenant-wide GROUP BY.
            LEFT JOIN LATERAL (
              SELECT
                MAX(created_at)                  AS last_activity_at,
                COUNT(*)                         AS message_count,
                COALESCE(SUM(cost_usd), 0)       AS total_cost_usd,
                COALESCE(SUM(total_tokens), 0)   AS total_tokens,
                BOOL_OR(status IN ('failed', 'error')) AS has_error
              FROM messages
              WHERE tenant_id = $1
                AND session_id = s.session_id
            ) m ON TRUE
            -- No filter on s.status: an admin can open a session in Trash
            -- until the retention job deletes it. The response says that it
            -- is in Trash (overview.trashed).
            -- No filter on the project and no project role: an owner or
            -- admin reads the sessions of each project of the tenant
            -- (docs/architecture/auth.md, "Admin access to session content").
            -- The response and the audit event name the project.
            WHERE s.tenant_id = $1
              AND s.session_id = $2
            LIMIT 1
          `,
          [tenantId, sessionId]
        );

        if (headerResult.rows.length === 0) {
          return null;
        }

        // Before the content is read: a failed write ends the request with
        // no content.
        const subject = toAdminSessionReadSubject(headerResult.rows[0]);
        await recordAdminSessionRead(client, request, "detail", subject);

        const [
          messagesPage,
          approvalsResult,
          piiResult,
          auditResult,
          toolEventsPage,
          messageToolResultsPage,
          artifactsResult,
          skillUsageResult,
          mcpUsageResult
        ] = await Promise.all([
          readSessionMessagesPage(client, firstPage),
          client.query(
            `
              SELECT
                approval_id, turn_id, item_id, request_method, kind, title,
                summary, status, decision, request_payload,
                created_at, resolved_at
              FROM approvals
              WHERE tenant_id = $1 AND session_id = $2
              ORDER BY created_at ASC, id ASC
            `,
            [tenantId, sessionId]
          ),
          client.query(
            `
              SELECT
                scan_run_id, subject_type, subject_id, instructions_revision, source_user_id, mode,
                provider_type, provider_model, status, findings_json,
                summary_text, action_taken, error_message,
                created_at, completed_at
              FROM pii_scan_runs
              WHERE tenant_id = $1 AND source_session_id = $2
              ORDER BY created_at ASC
            `,
            [tenantId, sessionId]
          ),
          client.query(
            `
              SELECT
                event_type, user_id, approval_id, payload,
                ip_address::text AS ip_address, user_agent, created_at
              FROM audit_events
              WHERE tenant_id = $1 AND session_id = $2
              ORDER BY created_at ASC, id ASC
            `,
            [tenantId, sessionId]
          ),
          readSessionToolEventsPage(client, firstPage),
          readSessionToolResultsPage(client, firstPage),
          client.query(
            `
              SELECT
                artifact_id, artifact_type, artifact_name, mime_type,
                file_size_bytes, status, created_at
              FROM artifacts
              WHERE tenant_id = $1 AND session_id = $2
              ORDER BY created_at ASC, id ASC
            `,
            [tenantId, sessionId]
          ),
          client.query(
            `
              SELECT
                ra.resource_id,
                COALESCE(s.skill_name, ra.resource_id) AS name,
                BOOL_OR(ra.event_type = 'materialized')                       AS materialized,
                COUNT(*) FILTER (WHERE ra.event_type = 'invoked')::int        AS invoked_count
              FROM resource_activations ra
              LEFT JOIN admin_skills s
                ON s.tenant_id = ra.tenant_id AND s.skill_id = ra.resource_id
              WHERE ra.tenant_id = $1
                AND ra.session_id = $2
                AND ra.resource_type = 'skill'
              GROUP BY ra.resource_id, s.skill_name
              ORDER BY name ASC
            `,
            [tenantId, sessionId]
          ),
          client.query(
            `
              SELECT
                ra.resource_id,
                COALESCE(m.server_name, ra.resource_id) AS name,
                BOOL_OR(ra.event_type = 'materialized')                       AS materialized,
                COUNT(*) FILTER (WHERE ra.event_type = 'invoked')::int        AS invoked_count
              FROM resource_activations ra
              LEFT JOIN admin_mcp_servers m
                ON m.tenant_id = ra.tenant_id AND m.server_id = ra.resource_id
              WHERE ra.tenant_id = $1
                AND ra.session_id = $2
                AND ra.resource_type = 'mcp_server'
              GROUP BY ra.resource_id, m.server_name
              ORDER BY name ASC
            `,
            [tenantId, sessionId]
          )
        ]);

        const headerRow = headerResult.rows[0];

        const overview: AdminSessionDetailOverview = {
          sessionId: String(headerRow.session_id),
          userId: String(headerRow.user_id),
          userEmail: headerRow.user_email == null ? null : String(headerRow.user_email),
          tenantId: String(headerRow.tenant_id),
          sessionName: String(headerRow.session_name ?? ""),
          status: String(headerRow.admin_status) as AdminSessionDetailOverview["status"],
          trashed: subject.trashed,
          trashedAt: subject.trashedAt ? subject.trashedAt.toISOString() : null,
          projectId: subject.projectId,
          projectName: headerRow.project_name == null ? null : String(headerRow.project_name),
          runtimeProvider:
            headerRow.runtime_provider == null
              ? null
              : (String(headerRow.runtime_provider) as AdminSessionDetailOverview["runtimeProvider"]),
          createdAt: toIso(headerRow.created_at),
          lastActivityAt: toIso(headerRow.last_activity_at),
          messageCount: Number(headerRow.message_count ?? 0),
          totalCostUsd: Number(headerRow.total_cost_usd ?? 0),
          totalTokens: Number(headerRow.total_tokens ?? 0)
        };

        const approvals: AdminSessionDetailApproval[] = approvalsResult.rows.map((row) => ({
          approvalId: String(row.approval_id),
          turnId: String(row.turn_id),
          itemId: String(row.item_id),
          requestMethod: String(row.request_method),
          kind: String(row.kind),
          title: String(row.title),
          summary: String(row.summary),
          status: String(row.status),
          decision: row.decision == null ? null : String(row.decision),
          requestPayload: toJson(row.request_payload),
          createdAt: toIso(row.created_at),
          resolvedAt: toIsoOrNull(row.resolved_at)
        }));

        const piiRuns: AdminSessionDetailPiiRun[] = piiResult.rows.map((row) => {
          const parsed = toJson(row.findings_json);
          const findings = Array.isArray(parsed) ? (parsed as unknown[]) : [];
          return {
            scanRunId: String(row.scan_run_id),
            subjectType: String(row.subject_type) as AdminSessionDetailPiiRun["subjectType"],
            subjectId: String(row.subject_id),
            instructionsRevision: row.instructions_revision == null ? null : Number(row.instructions_revision),
            sourceUserId: row.source_user_id == null ? null : String(row.source_user_id),
            mode: String(row.mode),
            providerType: row.provider_type == null ? null : String(row.provider_type),
            providerModel: row.provider_model == null ? null : String(row.provider_model),
            status: String(row.status),
            findings,
            summaryText: row.summary_text == null ? null : String(row.summary_text),
            actionTaken: row.action_taken == null ? null : String(row.action_taken),
            errorMessage: row.error_message == null ? null : String(row.error_message),
            createdAt: toIso(row.created_at),
            completedAt: toIsoOrNull(row.completed_at)
          };
        });

        const auditEvents: AdminSessionDetailAuditEvent[] = auditResult.rows.map((row) => ({
          eventType: String(row.event_type),
          userId: String(row.user_id),
          approvalId: row.approval_id == null ? null : String(row.approval_id),
          payload: toJson(row.payload),
          ipAddress: row.ip_address == null ? null : String(row.ip_address),
          userAgent: row.user_agent == null ? null : String(row.user_agent),
          createdAt: toIso(row.created_at)
        }));

        const artifacts: AdminSessionDetailArtifact[] = artifactsResult.rows.map((row) => ({
          artifactId: String(row.artifact_id),
          artifactType: String(row.artifact_type),
          artifactName: String(row.artifact_name),
          mimeType: String(row.mime_type),
          fileSizeBytes: Number(row.file_size_bytes ?? 0),
          status: String(row.status),
          createdAt: toIso(row.created_at)
        }));

        const mapResourceUsage = (rows: Array<Record<string, unknown>>): AdminSessionDetailResourceUsage[] =>
          rows.map((row) => ({
            resourceId: String(row.resource_id),
            name: String(row.name ?? row.resource_id),
            materialized: Boolean(row.materialized),
            invokedCount: Number(row.invoked_count ?? 0)
          }));

        const skills = mapResourceUsage(skillUsageResult.rows);
        const mcpServers = mapResourceUsage(mcpUsageResult.rows);

        const response: AdminSessionDetailResponse = {
          overview,
          messages: messagesPage.items,
          approvals,
          piiRuns,
          auditEvents,
          toolEvents: toolEventsPage.items,
          messageToolResults: messageToolResultsPage.items,
          artifacts,
          skills,
          mcpServers,
          nextCursors: {
            messages: messagesPage.nextCursor,
            messageToolResults: messageToolResultsPage.nextCursor,
            toolEvents: toolEventsPage.nextCursor
          }
        };
        return response;
      });

      if (!detail) {
        reply.code(404);
        return notFoundError("session_not_found");
      }

      return serialize(AdminSessionDetailResponseSchema, detail);
    })
  );
}
