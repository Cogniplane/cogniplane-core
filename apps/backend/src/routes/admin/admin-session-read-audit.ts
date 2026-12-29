import {reviewSql} from "../../services/session-review.js";
import type { FastifyRequest } from "fastify";
import type { PoolClient } from "pg";

import { adminAuditEvent } from "../../lib/admin-guard.js";
import { AuditEventStore } from "../../services/audit-event-store.js";

// The audit record of an admin read of a session transcript.
//
// `GET /admin/sessions/:sessionId` and its three page routes return message
// text, reasoning and tool payloads of any member of the tenant. Each request
// to one of them writes one `admin.session.viewed` event, in the transaction
// that reads the rows. So a read that returns content always has its event,
// and a failed event write fails the read.
//
// The page routes write an event too. If only the detail route did, a caller
// could read a full transcript through the page routes with no record.
//
// The event has no `session_id` column value: the session id is in the
// payload. So the event stays complete after the retention job deletes the
// session, and the events of admin reads do not add rows to the audit list of
// the session detail, which has no page limit.

/** The part of the session that the route returns. */
export type AdminSessionReadPart = "detail" | "messages" | "tool_results" | "tool_events";

/**
 * Where the returned page starts: the position of the row before it (a time
 * and a row id, no content). Null for the first page of a list, and for the
 * detail route, which returns the first page of each list.
 */
export type AdminSessionReadPosition = { createdAt: string; id: string } | null;

export type AdminSessionReadSubject = {
  sessionId: string;
  ownerUserId: string;
  /** Null for a personal session. */
  projectId: string | null;
  /** True when the session is in Trash (`sessions.status = 'deleted'`). */
  trashed: boolean;
  trashedAt: Date | null;
};

/** The fields of a `sessions` row that `toAdminSessionReadSubject` needs, on alias `s`. */
export const ADMIN_SESSION_READ_SUBJECT_COLUMNS =
  "s.session_id, s.user_id, s.project_id, s.status AS session_status, s.deleted_at";

export function toAdminSessionReadSubject(row: Record<string, unknown>): AdminSessionReadSubject {
  return {
    sessionId: String(row.session_id),
    ownerUserId: String(row.user_id),
    projectId: row.project_id == null ? null : String(row.project_id),
    trashed: String(row.session_status) === "deleted",
    trashedAt: row.deleted_at == null ? null : new Date(row.deleted_at as string | Date)
  };
}

/**
 * Finds a session of the tenant by id for an admin read. A session in Trash
 * is found: an admin can open it until the retention job deletes it. Null
 * when the tenant has no such session.
 */
export async function findAdminSessionReadSubject(
  client: Pick<PoolClient, "query">,
  tenantId: string,
  sessionId: string,userId:string
): Promise<AdminSessionReadSubject | null> {
  const result = await client.query(
    `SELECT ${ADMIN_SESSION_READ_SUBJECT_COLUMNS} FROM sessions s WHERE s.tenant_id = $1 AND s.session_id = $2 AND ${reviewSql("s","$3")}`,
    [tenantId, sessionId,userId]
  );
  const row = result.rows[0];
  return row ? toAdminSessionReadSubject(row) : null;
}

/**
 * Writes the event of one admin read. Call it in the transaction that reads
 * the content, after the session is found and before the content is read.
 */
export async function recordAdminSessionRead(
  client: PoolClient,
  request: FastifyRequest,
  part: AdminSessionReadPart,
  subject: AdminSessionReadSubject,
  after: AdminSessionReadPosition = null
): Promise<void> {
  await AuditEventStore.createInTransaction(client, adminAuditEvent(request, "admin.session.viewed", {
    sessionId: subject.sessionId,
    actorUserId: request.auth.userId,
    ownerUserId: subject.ownerUserId,
    projectId: subject.projectId,
    part,
    after,
    trashed: subject.trashed
  }));
}
