import { intersectCapabilities } from "./capability-selection.js";

import { z } from "zod";
import { type Pool, withTenantScope, withTransaction } from "../lib/db.js";
import { requireSessionUploadAccess } from "./session-upload-access.js";
import { projectRoleSql, requireProjectAccess } from "./project-access.js";
import { SessionExecutionError, sessionBusySql, sessionExecutionBusySql } from "./session-execution-store.js";
import type { PoolClient } from "pg";
import { sessionReadAccessSql, sessionTrashAccessSql } from "./session-access.js";
import type { ArtifactStorage } from "./artifacts/artifact-storage.js";
import {
  type ArtifactObjectGcRow,
  claimArtifactObjectGc,
  collectArtifactObject,
  enqueueSessionStorageGc,
} from "./storage/storage-gc.js";
import { AuditEventStore, type AuditEventInput } from "./audit-event-store.js";
import { uuidv7 } from "../lib/uuid.js";
import { isoTimestamp, utcMicrosText } from "../lib/db-mappers.js";
import {
  SESSION_TRASH_RETENTION_DAYS,
  SessionCapabilitySelectionSchema,
  type SessionCapabilitySelection,
  type SessionCapabilitiesUpdate,
  type TranscriptFormat
} from "@cogniplane/shared-types";
import { hasUnavailableAdditions } from "./capability-selection.js";

export type SessionRecord = {
  sessionId: string;
  projectId: string | null;
  userId: string;
  sessionName: string;
  status: "active" | "archived" | "deleted";
  archivedAt?: string;
  deletedAt?: string;
  canEdit?: boolean;
  // Coarse UI bucket; "skill_improvement" lets the chat shell render an
  // improver-specific banner. Defaults to "normal" everywhere it isn't set.
  // Optional so test fakes constructing partial SessionRecord values keep
  // compiling — production rows always carry a value because the column has
  // a NOT NULL DEFAULT 'normal'.
  purpose?: string;
  createdAt: string;
  updatedAt: string;
  hasPendingApprovals?: boolean;
  isRunning?: boolean;
  activeTurnStartedAt?: string;
  latestTurnId?: string;
  latestTurnSequence?: number;
  hasTurnFailed?: boolean;
  transcriptFormat: TranscriptFormat;
};

// The history format that this version writes and converts
// (sessions.transcript_format, migration 064). The column default gives it to
// every new session.
export const CURRENT_TRANSCRIPT_FORMAT = 2;

// The columns that mapSession reads. Every query that returns a session
// selects them through SESSION_COLUMNS or sessionColumns(alias).
const SESSION_COLUMN_NAMES = [
  "session_id", "user_id", "session_name", "status", "archived_at", "deleted_at",
  "purpose", "project_id", "transcript_format", "created_at", "updated_at"
] as const;
const SESSION_COLUMNS = SESSION_COLUMN_NAMES.join(", ");

function sessionColumns(alias: string): string {
  return SESSION_COLUMN_NAMES.map((column) => `${alias}.${column}`).join(", ");
}

// NULL marks a session from before the format column. Any other value than
// the current one is a format that this version cannot read.
function transcriptFormat(value: unknown): TranscriptFormat {
  if (value === null) return "legacy";
  return Number(value) === CURRENT_TRANSCRIPT_FORMAT ? "current" : "unsupported";
}

export const SessionListCursorSchema = z.object({
  updatedAt: z.string().datetime({ offset: true }),
  sessionId: z.string().min(1).max(200)
});

export type SessionListOptions = {
  purposes?: string[] | "all";
  status?: "active" | "archived" | "deleted";
  projectId?: string;
  search?: string;
  ids?: string[];
  personalOnly?: boolean;
};
export type SessionPageOptions = SessionListOptions & {
  limit?: number;
  cursor?: z.infer<typeof SessionListCursorSchema>;
};

export type SessionTrashCleanupOptions = {
  batchSize?: number;
  purgeRuntime?: (input: { tenantId: string; sessionId: string; userId: string }) => Promise<void>;
  /**
   * Kills a sandbox that a purged row still named. It runs after the commit, once the
   * row is gone, and must not throw: nothing tries again (see SessionStore.remove).
   */
  destroySandbox?: (input: { tenantId: string; sessionId: string; sandboxId: string }) => Promise<void>;
};

export type ScheduledSessionCleanupOptions = SessionTrashCleanupOptions & {
  /** Days after the last activity of a scheduled session. At least 1: see scheduledSessionExpiredSql. */
  retentionDays: number;
};

export type SessionCleanupResult = { deletedSessions: number; deletedObjects: number; purgedRuntimes: number };

/**
 * Archive and delete take the saved sandbox of the session (`sessions.sandbox_id`).
 * The caller kills `releasedSandboxId` after the commit; null means there is nothing to kill.
 */
export type SessionSandboxRelease = { releasedSandboxId: string | null };

/**
 * A status change of archive, restore, delete or restore from the trash.
 * `previousStatus` is the status read under the session row lock.
 */
export type SessionLifecycleTransition = {
  previousStatus: SessionRecord["status"];
  status: SessionRecord["status"];
  purpose: string;
};

/**
 * Builds the audit event of a lifecycle transition. The store calls it only when
 * the status changes, and writes the event in the transaction of the change: when
 * the event fails, the status, the saved sandbox and the execution lease stay as
 * they were.
 */
export type SessionLifecycleAudit = (transition: SessionLifecycleTransition) => AuditEventInput;

type SessionRuntimeGcRow = {
  tenant_id: string;
  session_id: string;
  user_id: string;
};

type SessionPurgeCandidate = SessionRuntimeGcRow;

type CommittedSessionPurge = {
  deletedSessions: number;
  releasedSandboxes: Array<{ tenantId: string; sessionId: string; sandboxId: string }>;
  storageGc: ArtifactObjectGcRow[];
  runtimeGc: SessionRuntimeGcRow[];
};

/**
 * An active scheduled chat whose last activity is older than `days` days, and
 * in which nothing runs.
 *
 * Last activity is the latest of: the session row (`created_at`, and
 * `updated_at`, which a rename changes), a write to one of its messages, and
 * the end of one of its runs. A follow-up turn of the owner writes messages,
 * so it starts the window again. A session with no run row (its job was
 * deleted, or the run row was never written) has no run term.
 *
 * Live work keeps the session at any age: a run that did not end, an
 * execution lease that is not stopped (also after its expiry, until the lease
 * sweeper stops it), or a pending approval. Trash and archive keep it too:
 * Trash retention owns a deleted session, and the owner chose to keep an
 * archived one.
 */
function scheduledSessionExpiredSql(session: string, days: string): string {
  const cutoff = `NOW() - (${days} * INTERVAL '1 day')`;
  return `${session}.purpose = 'scheduled' AND ${session}.status = 'active' AND ${session}.project_id IS NULL
    AND ${session}.created_at <= ${cutoff} AND ${session}.updated_at <= ${cutoff}
    AND NOT EXISTS (SELECT 1 FROM scheduled_job_runs r
      WHERE r.tenant_id = ${session}.tenant_id AND r.session_id = ${session}.session_id
        AND (r.status NOT IN ('completed', 'failed') OR COALESCE(r.completed_at, r.started_at) > ${cutoff}))
    AND NOT EXISTS (SELECT 1 FROM messages m
      WHERE m.tenant_id = ${session}.tenant_id AND m.session_id = ${session}.session_id
        AND m.updated_at > ${cutoff})
    AND NOT EXISTS (SELECT 1 FROM session_executions e
      WHERE e.tenant_id = ${session}.tenant_id AND e.session_id = ${session}.session_id
        AND e.status IN ('active', 'stopping'))
    AND NOT EXISTS (SELECT 1 FROM approvals a
      WHERE a.tenant_id = ${session}.tenant_id AND a.session_id = ${session}.session_id AND a.status = 'pending')`;
}

function sessionDefaults(row: Record<string, unknown>) {
  const source = row.project_id ? "project" : row.purpose === "normal" ? "personal" : "organization";
  const raw = source === "project" ? row.project_selection : source === "personal" ? row.personal_selection : null;
  return { source, selection: SessionCapabilitySelectionSchema.nullable().parse(raw ?? null) } as const;
}

function mapSession(row: Record<string, unknown>): SessionRecord {
  const status = row.status;
  if (status !== "active" && status !== "archived" && status !== "deleted") {
    throw new Error("Invalid session status in database");
  }
  // A projection without the column would make every session look legacy.
  if (!Object.hasOwn(row, "transcript_format")) {
    throw new Error("Session projection lacks transcript_format");
  }
  const record: SessionRecord = {
    sessionId: String(row.session_id),
    projectId: row.project_id ? String(row.project_id) : null,
    userId: String(row.user_id),
    sessionName: String(row.session_name),
    status,
    purpose: row.purpose ? String(row.purpose) : "normal",
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at),
    transcriptFormat: transcriptFormat(row.transcript_format)
  };
  if (row.archived_at) record.archivedAt = isoTimestamp(row.archived_at);
  if (row.deleted_at) record.deletedAt = isoTimestamp(row.deleted_at);
  if (row.can_edit !== undefined) record.canEdit = Boolean(row.can_edit);
  if (row.has_pending_approvals !== undefined) {
    record.hasPendingApprovals = Boolean(row.has_pending_approvals);
  }
  if (row.is_running !== undefined) record.isRunning = Boolean(row.is_running);
  if (row.active_turn_started_at) record.activeTurnStartedAt = isoTimestamp(row.active_turn_started_at);
  if (row.latest_turn_id != null) {
    record.latestTurnId = String(row.latest_turn_id);
    record.latestTurnSequence = Number(row.latest_turn_sequence);
    record.hasTurnFailed = row.latest_turn_status === "error";
  }
  return record;
}

function sessionLifecycleAccessSql(session: string, user: string) {
  return `((${session}.project_id IS NULL AND ${session}.user_id=${user}) OR EXISTS (
    SELECT 1 FROM projects lifecycle_project WHERE lifecycle_project.tenant_id=${session}.tenant_id
      AND lifecycle_project.project_id=${session}.project_id AND lifecycle_project.archived_at IS NULL
      AND ${projectRoleSql("lifecycle_project", user)} IN ('owner','editor')
  ))`;
}

export class SessionStore {
  constructor(
    private readonly db: Pool,
    private readonly maintenanceDb: Pool = db,
    options: { retentionDays?: number } = {},
  ) {
    this.retentionDays = Math.max(0, Math.trunc(options.retentionDays ?? SESSION_TRASH_RETENTION_DAYS));
  }

  private readonly retentionDays: number;

  getRetentionDays(): number {
    return this.retentionDays;
  }

  private async lockLifecycleSession(
    client: PoolClient,
    tenantId: string,
    sessionId: string,
    userId: string,
    options: { checkBusy?: boolean; active?: boolean } = {}
  ) {
    const initial = await client.query("SELECT project_id, user_id FROM sessions WHERE tenant_id=$1 AND session_id=$2", [tenantId, sessionId]);
    if (!initial.rows[0]) return false;
    const projectId = initial.rows[0].project_id as string | null;
    if (projectId) await requireProjectAccess(client, { tenantId, projectId, userId }, "editor", { lock: true, active: options.active ?? true });
    else if (initial.rows[0].user_id !== userId) return false;
    // Admission and assignment also lock project before session.
    const current = await client.query("SELECT project_id, status, purpose, user_id, capability_selection, capability_version, sandbox_id FROM sessions WHERE tenant_id=$1 AND session_id=$2 FOR UPDATE", [tenantId, sessionId]);
    if (!current.rows[0] || current.rows[0].project_id !== projectId) return false;
    // Deleting a personal chat stops its turn (trigger `session_execution_revocation`).
    if (projectId && options.checkBusy !== false) await this.requireIdleSession(client, tenantId, sessionId);
    return { projectId, status: current.rows[0].status as SessionRecord["status"],
      purpose: current.rows[0].purpose as string, ownerId: current.rows[0].user_id as string,
      capabilitySelection: current.rows[0].capability_selection as unknown,
      capabilityVersion: current.rows[0].capability_version as unknown,
      sandboxId: current.rows[0].sandbox_id as string | null };
  }

  /** Call under the session row lock: turn admission takes the same lock. */
  private async requireIdleSession(client: PoolClient, tenantId: string, sessionId: string): Promise<void> {
    const busy = await client.query(`SELECT 1 WHERE ${sessionBusySql("$1", "$2")}`, [tenantId, sessionId]);
    if (busy.rowCount) throw new SessionExecutionError("session_busy", 409);
  }

  // Capability selection is readable project metadata, including for viewers.
  // Runtime admission separately requires an active editor execution; this read
  // grants no execution authority and skips the UI's pending-work probes.
  async getCapabilitySelection(tenantId: string, sessionId: string, userId: string) {
    return (await this.getRuntimeCapabilities(tenantId, sessionId, userId)).selection;
  }

  // projectId is set only when the acting member can currently execute in the
  // project. Viewers keep read access to the selection but get no project skills.
  // personalAuthority is false for every session in a project, whatever the
  // member's role (services/personal-authority.ts).
  async getRuntimeCapabilities(tenantId: string, sessionId: string, userId: string): Promise<{
    selection: SessionCapabilitySelection | null;
    personalUserId: string | null;
    projectId: string | null;
    personalAuthority: boolean;
  }> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const result = await client.query(
        `SELECT s.capability_selection, s.project_id, s.purpose, s.user_id,
           p.capability_selection AS project_selection, d.capability_selection AS personal_selection,
           ${projectRoleSql("p", "$3")} AS project_role
         FROM sessions s LEFT JOIN projects p ON p.tenant_id=s.tenant_id AND p.project_id=s.project_id
           LEFT JOIN personal_capability_defaults d ON d.tenant_id=s.tenant_id AND d.user_id=s.user_id
         WHERE s.tenant_id = $1 AND s.session_id = $2 AND ${sessionReadAccessSql("s", "$3")}`,
        [tenantId, sessionId, userId]
      );
      if (!result.rows[0]) throw new Error("Session not found while resolving capabilities");
      const selection = SessionCapabilitySelectionSchema.nullable().parse(result.rows[0].capability_selection);
      const row = result.rows[0];
      return {
        selection: intersectCapabilities(selection, sessionDefaults(row).selection),
        personalUserId: row.project_id === null && row.purpose === "normal" && row.user_id === userId
          ? userId : null,
        // The chat of a project schedule run (purpose `scheduled`) gets the
        // project's skills, as a normal project chat does.
        projectId: row.project_id !== null && (row.purpose === "normal" || row.purpose === "scheduled") &&
          (row.project_role === "owner" || row.project_role === "editor") ? String(row.project_id) : null,
        personalAuthority: row.project_id === null
      };
    });
  }

  async getCapabilities(tenantId: string, sessionId: string, userId: string): Promise<SessionCapabilitiesUpdate & {
    canEdit: boolean;
    defaultsSource: "organization" | "project" | "personal";
    defaultsSelection: SessionCapabilitySelection | null;
    personalUserId: string | null;
    projectId: string | null;
  }> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const result = await client.query(
        `SELECT s.capability_selection, s.capability_version, s.project_id, s.purpose, s.user_id,
           p.capability_selection AS project_selection, d.capability_selection AS personal_selection,
           (${sessionLifecycleAccessSql("s", "$3")} AND s.status = 'active'
            AND NOT ${sessionBusySql("s.tenant_id", "s.session_id")}) AS can_edit
         FROM sessions s LEFT JOIN projects p ON p.tenant_id=s.tenant_id AND p.project_id=s.project_id
           LEFT JOIN personal_capability_defaults d ON d.tenant_id=s.tenant_id AND d.user_id=s.user_id
         WHERE s.tenant_id = $1 AND s.session_id = $2 AND ${sessionReadAccessSql("s", "$3")}`,
        [tenantId, sessionId, userId]
      );
      if (!result.rows[0]) throw Object.assign(new Error("Session not found while resolving capabilities"), { statusCode: 404 });
      const defaults = sessionDefaults(result.rows[0]);
      return {
        selection: SessionCapabilitySelectionSchema.nullable().parse(result.rows[0].capability_selection),
        version: Number(result.rows[0].capability_version),
        canEdit: Boolean(result.rows[0].can_edit),
        defaultsSource: defaults.source,
        defaultsSelection: defaults.selection,
        personalUserId: result.rows[0].project_id === null && result.rows[0].purpose === "normal" &&
          result.rows[0].user_id === userId ? userId : null,
        // Catalog context only. Runtime execution rechecks the member's current role.
        projectId: result.rows[0].project_id !== null &&
          (result.rows[0].purpose === "normal" || result.rows[0].purpose === "scheduled")
          ? String(result.rows[0].project_id) : null
      };
    });
  }

  async setCapabilities(
    tenantId: string, sessionId: string, userId: string, input: SessionCapabilitiesUpdate,
    available?: SessionCapabilitySelection
  ): Promise<boolean> {
    // Preferences do not change conversation recency or move the sidebar row.
    // capability_version tracks these changes independently of updated_at.
    return withTenantScope(this.db, tenantId, async (client) => {
      const locked = await this.lockLifecycleSession(client, tenantId, sessionId, userId);
      if (!locked) return false;
      if (Number(locked.capabilityVersion) !== input.version) return false;
      const saved = SessionCapabilitySelectionSchema.nullable().parse(locked.capabilitySelection);
      if (available && hasUnavailableAdditions(input.selection, saved, available)) return false;
      if (input.selection) {
        let limit: SessionCapabilitySelection | null = null;
        if (locked.projectId) {
          const project = await client.query(
            "SELECT capability_selection FROM projects WHERE tenant_id=$1 AND project_id=$2",
            [tenantId, locked.projectId]
          );
          limit = SessionCapabilitySelectionSchema.nullable().parse(project.rows[0]?.capability_selection ?? null);
        } else if (locked.purpose === "normal") {
          const personal = await client.query(
            "SELECT capability_selection FROM personal_capability_defaults WHERE tenant_id=$1 AND user_id=$2",
            [tenantId, locked.ownerId]
          );
          limit = SessionCapabilitySelectionSchema.nullable().parse(personal.rows[0]?.capability_selection ?? null);
        }
        if (limit && hasUnavailableAdditions(input.selection, saved, limit)) return false;
      }
      const result = await client.query(
        `UPDATE sessions s SET capability_selection = $4::jsonb,
           capability_version = capability_version + 1
         WHERE s.tenant_id = $1 AND s.session_id = $2 AND ${sessionLifecycleAccessSql("s", "$3")}
           AND s.status = 'active' AND s.capability_version = $5
           AND NOT ${sessionBusySql("s.tenant_id", "s.session_id")}`,
        [tenantId, sessionId, userId, input.selection === null ? null : JSON.stringify(input.selection), input.version]
      );
      return (result.rowCount ?? 0) > 0;
    });
  }

  /**
   * Lists active sessions by default, or archived sessions with `status`.
   * By default only `purpose = 'normal'`
   * sessions are returned — improver runs (`skill_improvement`) and any
   * future special-purpose sessions are hidden from the main chat sidebar
   * unless the caller opts in via `purposes`.
   *
   * Pass `purposes: 'all'` (or an explicit list) to include them. Empty
   * list = same as default.
   */
  async listPage(tenantId: string, userId: string, options: SessionPageOptions = {}) {
    const limit = Math.max(1, Math.min(100, options.limit ?? 50));
    const purposes = options.purposes;
    const includeAll = purposes === "all";
    const purposeList = includeAll
      ? null
      : Array.isArray(purposes) && purposes.length > 0
        ? purposes
        : ["normal"];

    return withTenantScope(this.db, tenantId, async (client) => {
      const params: unknown[] = [tenantId, userId, options.status ?? "active"];
      let purposeClause = "";
      if (purposeList) {
        params.push(purposeList);
        purposeClause = `AND s.purpose = ANY($${params.length}::text[])`;
      }
      let projectClause = "";
      if (options.projectId) {
        params.push(options.projectId);
        projectClause = `AND s.project_id = $${params.length}`;
      }
      const filters: string[] = [];
      if (options.personalOnly) filters.push("s.project_id IS NULL");
      if (options.ids) {
        params.push(options.ids);
        filters.push(`s.session_id = ANY($${params.length}::text[])`);
      }
      if (options.search) {
        params.push(options.search);
        const searchParam = `$${params.length}`;
        // Literal substring search, including percent and underscore characters.
        filters.push(`(strpos(lower(s.session_name), lower(${searchParam})) > 0 OR EXISTS (
          SELECT 1 FROM projects p WHERE p.tenant_id=s.tenant_id AND p.project_id=s.project_id
            AND strpos(lower(p.name), lower(${searchParam})) > 0
        ))`);
      }
      if (options.cursor) {
        params.push(options.cursor.updatedAt, options.cursor.sessionId);
        filters.push(`(s.updated_at, s.session_id) < ($${params.length - 1}::timestamptz, $${params.length}::text)`);
      }
      params.push(limit + 1);
      const limitClause = `LIMIT $${params.length}`;
      const sessionRows = await client.query(
        `
          SELECT
            ${sessionColumns("s")},
            ${utcMicrosText("s.updated_at")} AS cursor_updated_at,
            latest_turn.message_id AS latest_turn_id,
            latest_turn.id AS latest_turn_sequence,
            latest_turn.status AS latest_turn_status,
            EXISTS (
              SELECT 1
              FROM approvals a
              WHERE a.tenant_id = s.tenant_id
                AND a.session_id = s.session_id
                AND a.status = 'pending'
            ) AS has_pending_approvals
            , (${sessionLifecycleAccessSql("s", "$2")}) AS can_edit
            , ${sessionExecutionBusySql("s.tenant_id", "s.session_id")} AS is_running
            , (SELECT MIN(e.started_at) FROM session_executions e
               WHERE e.tenant_id=s.tenant_id AND e.session_id=s.session_id
                 AND e.status IN ('active','stopping')) AS active_turn_started_at
          FROM (
            SELECT s.* FROM sessions s
            WHERE s.tenant_id = $1 AND ${options.status === "deleted"
              ? sessionTrashAccessSql("s", "$2")
              : sessionReadAccessSql("s", "$2")} AND s.status = $3
              ${purposeClause}
              ${projectClause}
              ${filters.map((filter) => `AND ${filter}`).join("\n")}
            ORDER BY s.updated_at DESC, s.session_id DESC
            ${limitClause}
          ) s
          LEFT JOIN LATERAL (
            SELECT m.message_id, m.id, m.status
            FROM messages m
            WHERE m.tenant_id = s.tenant_id AND m.session_id = s.session_id
              AND m.role = 'assistant'
            ORDER BY m.id DESC
            LIMIT 1
          ) latest_turn ON TRUE
          ORDER BY s.updated_at DESC, s.session_id DESC
        `,
        params
      );
      const hasMore = sessionRows.rows.length > limit;
      const rows = hasMore ? sessionRows.rows.slice(0, limit) : sessionRows.rows;
      const last = rows.at(-1);
      return {
        sessions: rows.map(mapSession),
        nextCursor: hasMore && last ? Buffer.from(JSON.stringify({
          updatedAt: last.cursor_updated_at, sessionId: last.session_id
        })).toString("base64url") : null
      };
    });
  }

  async create(
    tenantId: string,
    userId: string,
    sessionName: string,
    options: { purpose?: string } = {}
  ): Promise<SessionRecord> {
    const sessionId = uuidv7();
    const purpose = options.purpose ?? "normal";
    return withTenantScope(this.db, tenantId, async (client) => {
      const insertedSession = await client.query(
        `
          INSERT INTO sessions (session_id, tenant_id, user_id, session_name, purpose)
          VALUES ($1, $2, $3, $4, $5)
          RETURNING ${SESSION_COLUMNS}
        `,
        [sessionId, tenantId, userId, sessionName, purpose]
      );
      return mapSession(insertedSession.rows[0]);
    });
  }

  async getReadable(tenantId: string, sessionId: string, userId: string): Promise<SessionRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const result = await client.query(
        `SELECT ${sessionColumns("s")},
                (${sessionLifecycleAccessSql("s", "$3")}) AS can_edit FROM sessions s
         WHERE s.tenant_id = $1 AND s.session_id = $2 AND ${sessionReadAccessSql("s", "$3")}`,
        [tenantId, sessionId, userId]
      );
      return result.rows[0] ? mapSession(result.rows[0]) : null;
    });
  }

  async requireUploadAccess(tenantId: string, sessionId: string, userId: string): Promise<string | null> {
    return withTenantScope(this.db, tenantId, client =>
      requireSessionUploadAccess(client, { tenantId, sessionId, userId }));
  }

  async getOwned(tenantId: string, sessionId: string, userId: string): Promise<SessionRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const sessionRows = await client.query(
        `
          SELECT ${SESSION_COLUMNS},
                 TRUE AS can_edit
          FROM sessions
          WHERE tenant_id = $1 AND session_id = $2 AND user_id = $3
          LIMIT 1
        `,
        [tenantId, sessionId, userId]
      );
      return sessionRows.rows[0] ? mapSession(sessionRows.rows[0]) : null;
    });
  }

  async rename(tenantId: string, sessionId: string, userId: string, sessionName: string): Promise<SessionRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const renamedSession = await client.query(
        `
          UPDATE sessions s
          SET session_name = $4, updated_at = NOW()
          WHERE tenant_id = $1 AND session_id = $2 AND ${sessionLifecycleAccessSql("s", "$3")} AND status = 'active'
          RETURNING ${SESSION_COLUMNS}
        `,
        [tenantId, sessionId, userId, sessionName]
      );
      return renamedSession.rows[0] ? mapSession(renamedSession.rows[0]) : null;
    });
  }

  async renameIfCurrent(
    tenantId: string,
    sessionId: string,
    userId: string,
    expectedCurrentName: string,
    newName: string
  ): Promise<SessionRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const renamedSession = await client.query(
        `
          UPDATE sessions s
          SET session_name = $5, updated_at = NOW()
          WHERE tenant_id = $1 AND session_id = $2 AND ${sessionLifecycleAccessSql("s", "$3")} AND status = 'active'
            AND session_name = $4
          RETURNING ${SESSION_COLUMNS}
        `,
        [tenantId, sessionId, userId, expectedCurrentName, newName]
      );
      return renamedSession.rows[0] ? mapSession(renamedSession.rows[0]) : null;
    });
  }

  /**
   * Archive or restore. Archive also takes the saved sandbox, as `remove` does: a
   * restored session starts a new sandbox at its next shell or file call.
   */
  async setArchived(
    tenantId: string, sessionId: string, userId: string, archived: boolean, audit?: SessionLifecycleAudit
  ): Promise<({ session: SessionRecord } & SessionSandboxRelease) | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const locked = await this.lockLifecycleSession(client, tenantId, sessionId, userId, { checkBusy: false, active: false });
      if (!locked) return null;
      const targetStatus = archived ? "archived" : "active";
      if (locked.status === targetStatus) {
        const current = await client.query(
          `SELECT ${SESSION_COLUMNS}
           FROM sessions WHERE tenant_id=$1 AND session_id=$2`,
          [tenantId, sessionId]
        );
        return current.rows[0] ? { session: mapSession(current.rows[0]), releasedSandboxId: null } : null;
      }
      if (locked.projectId) {
        await requireProjectAccess(client, { tenantId, projectId: locked.projectId, userId }, "editor", { active: true });
      }
      // Every session, also a personal one: the turn can run on another replica.
      await this.requireIdleSession(client, tenantId, sessionId);
      const result = await client.query(
        `UPDATE sessions s
         SET status = $4, archived_at = CASE WHEN $4 = 'archived' THEN NOW() ELSE NULL END,
             deleted_at = NULL, updated_at = NOW(),
             sandbox_id = CASE WHEN $4 = 'archived' THEN NULL ELSE s.sandbox_id END,
             sandbox_network_policy = CASE WHEN $4 = 'archived' THEN NULL ELSE s.sandbox_network_policy END
         WHERE s.tenant_id = $1 AND s.session_id = $2 AND ${sessionLifecycleAccessSql("s", "$3")}
           AND s.status = $5 AND s.purpose <> 'project_reference'
           AND ($4 <> 'archived' OR NOT ${sessionBusySql("s.tenant_id", "s.session_id")})
         RETURNING ${SESSION_COLUMNS}`,
        [tenantId, sessionId, userId, archived ? "archived" : "active", archived ? "active" : "archived"]
      );
      if (!result.rows[0]) return null;
      const session = mapSession(result.rows[0]);
      if (audit) {
        await AuditEventStore.createInTransaction(client,
          audit({ previousStatus: locked.status, status: session.status, purpose: session.purpose ?? "normal" }));
      }
      return { session, releasedSandboxId: archived ? locked.sandboxId : null };
    });
  }

  /**
   * Move the session to the trash, and take its saved sandbox. The id is read under
   * the session row lock and cleared in the same UPDATE that changes the status, and
   * that change stops the execution lease (trigger `session_execution_revocation`).
   * After the commit no runtime can load the sandbox or write a record over it, so the
   * caller kills it with no lease check. Only a normal chat saves a sandbox
   * (`SessionExecutionStore.bindSandboxId`). A project chat has none, except a chat that
   * moved into a project: it keeps the sandbox of its normal chat, and no project turn loads it.
   */
  async remove(
    tenantId: string, sessionId: string, userId: string, audit?: SessionLifecycleAudit
  ): Promise<SessionSandboxRelease | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const locked = await this.lockLifecycleSession(client, tenantId, sessionId, userId);
      if (!locked) return null;
      const removalUpdate = await client.query(
        `
          UPDATE sessions s
          SET status = 'deleted', deleted_at = NOW(), updated_at = NOW(),
              sandbox_id = NULL, sandbox_network_policy = NULL
          WHERE tenant_id = $1 AND session_id = $2 AND ${sessionLifecycleAccessSql("s", "$3")}
            AND status IN ('active', 'archived') AND purpose <> 'project_reference'
        `,
        [tenantId, sessionId, userId]
      );
      if ((removalUpdate.rowCount ?? 0) === 0) return null;
      if (audit) {
        await AuditEventStore.createInTransaction(client,
          audit({ previousStatus: locked.status, status: "deleted", purpose: locked.purpose }));
      }
      return { releasedSandboxId: locked.sandboxId };
    });
  }

  async restoreDeleted(
    tenantId: string, sessionId: string, userId: string, audit?: SessionLifecycleAudit
  ): Promise<SessionRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      if (this.retentionDays === 0) return null;
      const locked = await this.lockLifecycleSession(client, tenantId, sessionId, userId, {
        checkBusy: false,
        active: true,
      });
      if (!locked || locked.status !== "deleted") return null;
      const restored = await client.query(
        `UPDATE sessions SET status=CASE WHEN archived_at IS NULL THEN 'active' ELSE 'archived' END,
             deleted_at=NULL, updated_at=NOW()
         WHERE tenant_id=$1 AND session_id=$2 AND status='deleted'
           AND deleted_at > NOW() - ($3 * INTERVAL '1 day')
         RETURNING ${SESSION_COLUMNS}`,
        [tenantId, sessionId, this.retentionDays],
      );
      if (!restored.rows[0]) return null;
      const session = mapSession(restored.rows[0]);
      if (audit) {
        await AuditEventStore.createInTransaction(client,
          audit({ previousStatus: locked.status, status: session.status, purpose: session.purpose ?? "normal" }));
      }
      return session;
    });
  }

  async cleanupExpired(
    storage: Pick<ArtifactStorage, "delete">,
    options: SessionTrashCleanupOptions = {},
  ): Promise<SessionCleanupResult> {
    const limit = options.batchSize ?? 100;
    const committed = await withTransaction(this.maintenanceDb, async (db) => {
      const candidates = await db.query<SessionPurgeCandidate>(
        `SELECT tenant_id, session_id, user_id
         FROM sessions
         WHERE status='deleted' AND deleted_at <= NOW() - ($2 * INTERVAL '1 day')
         ORDER BY deleted_at, session_id
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [limit, this.retentionDays],
      );
      const purged = await this.purgeLockedSessions(db, candidates.rows,
        "status='deleted' AND deleted_at <= NOW() - ($3 * INTERVAL '1 day')", [this.retentionDays]);
      return { ...purged, ...(await this.claimSessionGc(db, limit)) };
    });
    return this.finishSessionPurge(storage, committed, options);
  }

  /**
   * Deletes the scheduled chats that `scheduledSessionExpiredSql` selects, in
   * every tenant, the same way as a Trash purge. The run rows stay: their
   * foreign key sets `session_id` to NULL, and the run status and summary stay.
   */
  async cleanupExpiredScheduled(
    storage: Pick<ArtifactStorage, "delete">,
    options: ScheduledSessionCleanupOptions,
  ): Promise<SessionCleanupResult> {
    const { retentionDays } = options;
    // A shorter window could delete a new session before its run writes the run row.
    if (!Number.isInteger(retentionDays) || retentionDays < 1) {
      throw new Error("Scheduled session retention must be at least 1 day.");
    }
    const limit = options.batchSize ?? 100;
    const committed = await withTransaction(this.maintenanceDb, async (db) => {
      const locked = await db.query<SessionPurgeCandidate>(
        `SELECT s.tenant_id, s.session_id, s.user_id
         FROM sessions s
         WHERE ${scheduledSessionExpiredSql("s", "$2")}
         ORDER BY s.created_at, s.session_id
         LIMIT $1
         FOR UPDATE OF s SKIP LOCKED`,
        [limit, retentionDays],
      );
      // Turn admission locks the session row before it writes the lease
      // (SessionExecutionStore.acquire). A lease that committed after the
      // snapshot of the statement above is not in its result. This statement
      // starts after the locks, so it sees that lease, and no new one can
      // commit until this transaction ends.
      const candidates = locked.rows.length === 0 ? [] : (await db.query<SessionPurgeCandidate>(
        `SELECT s.tenant_id, s.session_id, s.user_id
         FROM sessions s
         JOIN unnest($1::text[], $2::text[]) AS locked(tenant_id, session_id)
           ON s.tenant_id = locked.tenant_id AND s.session_id = locked.session_id
         WHERE ${scheduledSessionExpiredSql("s", "$3")}
         ORDER BY s.created_at, s.session_id`,
        [locked.rows.map((row) => row.tenant_id), locked.rows.map((row) => row.session_id), retentionDays],
      )).rows;
      const purged = await this.purgeLockedSessions(db, candidates, "purpose='scheduled' AND status='active'", []);
      return { ...purged, ...(await this.claimSessionGc(db, limit)) };
    });
    return this.finishSessionPurge(storage, committed, options);
  }

  /**
   * Deletes the chat that a run of a project schedule created, when the run
   * saved nothing in it: the run was refused before its first message (a
   * turn limit, an unavailable PII check, a lost project role). Without the
   * delete, each refused slot would leave an empty chat in the project, and
   * scheduled session retention does not delete project chats.
   *
   * Only a chat with all of these: purpose `scheduled`, in a project, created
   * by `userId`, active, with no message and no file, and with no turn or
   * pending approval that holds it. Returns true when this call deleted it.
   * A run row that named the chat keeps its outcome; its `session_id` becomes
   * NULL (foreign key). The chat has no checkpoint thread and no stored
   * object, so no cleanup queue gets a row.
   *
   * Runs on the maintenance pool as the purges do: `app_user` cannot delete a
   * session. The `tenant_id` predicate is in every statement. Turn admission
   * locks the session row first (SessionExecutionStore.acquire), so the
   * second statement, which starts after this lock, sees a lease or a message
   * that committed before it.
   */
  async discardUnusedProjectRunChat(tenantId: string, sessionId: string, userId: string): Promise<boolean> {
    const runChat = `s.tenant_id=$1 AND s.session_id=$2 AND s.user_id=$3
      AND s.purpose='scheduled' AND s.project_id IS NOT NULL AND s.status='active'`;
    return withTransaction(this.maintenanceDb, async (db) => {
      const locked = await db.query(`SELECT s.session_id FROM sessions s WHERE ${runChat} FOR UPDATE OF s`,
        [tenantId, sessionId, userId]);
      if (!locked.rows[0]) return false;
      const unused = await db.query(
        `SELECT s.session_id FROM sessions s WHERE ${runChat}
           AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.tenant_id=s.tenant_id AND m.session_id=s.session_id)
           AND NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.tenant_id=s.tenant_id AND a.session_id=s.session_id)
           AND NOT ${sessionBusySql("s.tenant_id", "s.session_id")}`,
        [tenantId, sessionId, userId]);
      if (!unused.rows[0]) return false;
      // As in purgeLockedSessions: these foreign keys do not follow the session delete.
      await db.query("DELETE FROM runtime_sessions WHERE tenant_id=$1 AND session_id=$2", [tenantId, sessionId]);
      await db.query("DELETE FROM session_executions WHERE tenant_id=$1 AND session_id=$2", [tenantId, sessionId]);
      const deleted = await db.query(
        `DELETE FROM sessions s WHERE ${runChat}`, [tenantId, sessionId, userId]);
      return (deleted.rowCount ?? 0) > 0;
    });
  }

  /**
   * Deletes sessions that the caller locked, children first, and queues their
   * storage objects and checkpoint threads for the GC passes. `deleteGuard`
   * repeats the caller's row condition on the session DELETE; its parameters
   * start at $3.
   */
  private async purgeLockedSessions(
    db: PoolClient,
    candidates: SessionPurgeCandidate[],
    deleteGuard: string,
    guardParams: unknown[],
  ): Promise<Pick<CommittedSessionPurge, "deletedSessions" | "releasedSandboxes">> {
    let deletedSessions = 0;
    // A Trash delete takes the sandbox, but a row that an earlier version trashed can
    // still name one. A scheduled chat names one after a follow-up turn of its owner.
    const releasedSandboxes: CommittedSessionPurge["releasedSandboxes"] = [];
    for (const candidate of candidates) {
      const artifacts = await db.query<{ storage_key: string }>(
        `SELECT DISTINCT storage_key FROM artifacts
         WHERE tenant_id=$1 AND session_id=$2 AND storage_key IS NOT NULL`,
        [candidate.tenant_id, candidate.session_id],
      );
      for (const artifact of artifacts.rows) {
        await enqueueSessionStorageGc(db, {
          tenantId: candidate.tenant_id,
          sessionId: candidate.session_id,
          storageKey: artifact.storage_key,
        });
      }
      await db.query(
        `INSERT INTO session_runtime_gc (tenant_id, session_id, user_id)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [candidate.tenant_id, candidate.session_id, candidate.user_id],
      );

      // These legacy foreign keys do not follow the session cascade rules.
      // Remove their rows explicitly before deleting the session.
      await db.query(
        `DELETE FROM messages WHERE tenant_id=$1 AND session_id=$2`,
        [candidate.tenant_id, candidate.session_id],
      );
      await db.query(
        `DELETE FROM runtime_sessions WHERE tenant_id=$1 AND session_id=$2`,
        [candidate.tenant_id, candidate.session_id],
      );
      await db.query(
        `DELETE FROM session_executions WHERE tenant_id=$1 AND session_id=$2`,
        [candidate.tenant_id, candidate.session_id],
      );
      const deleted = await db.query<{ sandbox_id: string | null }>(
        `DELETE FROM sessions
         WHERE tenant_id=$1 AND session_id=$2 AND ${deleteGuard}
         RETURNING sandbox_id`,
        [candidate.tenant_id, candidate.session_id, ...guardParams],
      );
      deletedSessions += deleted.rowCount ?? 0;
      const sandboxId = deleted.rows[0]?.sandbox_id;
      if (sandboxId) releasedSandboxes.push({ tenantId: candidate.tenant_id, sessionId: candidate.session_id, sandboxId });
    }
    return { deletedSessions, releasedSandboxes };
  }

  /** Leases due GC rows for this pass, so a concurrent pass skips them. */
  private async claimSessionGc(
    db: PoolClient,
    limit: number,
  ): Promise<Pick<CommittedSessionPurge, "storageGc" | "runtimeGc">> {
    const storageGc = await claimArtifactObjectGc(db, "session_storage_gc", limit);
    const runtimeGc = await db.query<SessionRuntimeGcRow>(
      `WITH candidates AS (
         SELECT tenant_id, session_id, user_id
         FROM session_runtime_gc
         WHERE next_attempt_at <= NOW()
         ORDER BY next_attempt_at, created_at, tenant_id, session_id
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE session_runtime_gc AS gc
       SET attempts=gc.attempts+1, next_attempt_at=NOW() + INTERVAL '1 hour'
       FROM candidates
       WHERE gc.tenant_id=candidates.tenant_id AND gc.session_id=candidates.session_id
       RETURNING gc.tenant_id, gc.session_id, gc.user_id`,
      [limit],
    );
    return { storageGc, runtimeGc: runtimeGc.rows };
  }

  /** After the commit: deletes the leased objects and threads, then kills the released sandboxes. */
  private async finishSessionPurge(
    storage: Pick<ArtifactStorage, "delete">,
    committed: CommittedSessionPurge,
    options: SessionTrashCleanupOptions,
  ): Promise<SessionCleanupResult> {
    let deletedObjects = 0;
    // The reference check reads every tenant: one object can have
    // references in more than one tenant (storage-references.ts).
    for (const pending of committed.storageGc) {
      if (await collectArtifactObject(this.maintenanceDb, storage, pending) === "deleted") deletedObjects += 1;
    }

    let purgedRuntimes = 0;
    if (options.purgeRuntime) {
      for (const pending of committed.runtimeGc) {
        try {
          await options.purgeRuntime({
            tenantId: pending.tenant_id,
            sessionId: pending.session_id,
            userId: pending.user_id,
          });
          const removed = await this.maintenanceDb.query(
            `DELETE FROM session_runtime_gc WHERE tenant_id=$1 AND session_id=$2`,
            [pending.tenant_id, pending.session_id],
          );
          purgedRuntimes += removed.rowCount ?? 0;
        } catch (error) {
          await this.maintenanceDb.query(
            `UPDATE session_runtime_gc
             SET next_attempt_at=NOW() + LEAST(INTERVAL '1 hour', INTERVAL '1 minute' * power(2, LEAST(attempts, 6))),
                 last_error=$3
             WHERE tenant_id=$1 AND session_id=$2`,
            [pending.tenant_id, pending.session_id, error instanceof Error ? error.message : String(error)],
          );
        }
      }
    }

    // Last, so that a kill that hangs to its deadline does not hold the GC work above.
    if (options.destroySandbox) {
      for (const released of committed.releasedSandboxes) await options.destroySandbox(released);
    }
    return { deletedSessions: committed.deletedSessions, deletedObjects, purgedRuntimes };
  }
}
