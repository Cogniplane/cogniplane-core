import { lockTenantMembership } from "./member-authority.js";
import { createHash } from "node:crypto";
import { escapeLikePattern, type Pool, withTenantScope } from "../lib/db.js";
import { AuditEventStore } from "./audit-event-store.js";
import { uuidv7 } from "../lib/uuid.js";
import { isoTimestamp, isUtcMicrosText, utcMicrosText } from "../lib/db-mappers.js";
import { ProjectAccessError, projectRoleSql, requireProjectAccess } from "./project-access.js";
import type { PoolClient } from "pg";
import { ProjectApprovalModeSchema, SessionCapabilitySelectionSchema, type SessionCapabilitySelection, type Project, type ProjectAgentFileMode, type ProjectApprovalMode, type ProjectCapabilitiesUpdate } from "@cogniplane/shared-types";
import { hasUnavailableAdditions } from "./capability-selection.js";
import { projectBusySql, sessionBusySql } from "./session-execution-store.js";

export const projectCapabilityIdleSql = `NOT ${projectBusySql("p.tenant_id", "p.project_id")}`;

// Session changes and new files count as project activity, without touching
// a project row on every message or scan-progress write. A new file in a
// project session sets `artifact_activity_at` (`ArtifactStore.insert`). The
// newest session time is the last entry of `sessions_project_updated_idx`
// (migration 105). So the value costs one index read for each project, not a
// read of all its sessions and files.
const activity = `GREATEST(p.updated_at, p.artifact_activity_at,
  (SELECT MAX(s.updated_at) FROM sessions s WHERE s.tenant_id = p.tenant_id AND s.project_id = p.project_id))`;
const projection = `p.project_id, p.name, p.instructions, p.instructions_revision, p.approval_mode, p.agent_file_mode, p.archived_at, p.created_at, ${activity} AS updated_at, r.session_id AS reference_session_id`;
const referenceJoin = `JOIN sessions r ON r.project_id = p.project_id AND r.tenant_id = p.tenant_id
  AND r.user_id = p.user_id AND r.purpose = 'project_reference'`;
function map(row: Record<string, unknown>): Project {
  const approvalMode = ProjectApprovalModeSchema.safeParse(row.approval_mode);
  return {
    projectId: String(row.project_id),
    name: String(row.name),
    instructions: String(row.instructions ?? ""),
    instructionsRevision: Number(row.instructions_revision ?? 0),
    approvalMode: approvalMode.success ? approvalMode.data : "organization_default",
    agentFileMode: row.agent_file_mode === "create-only" || row.agent_file_mode === "read-write"
      ? row.agent_file_mode
      : "read-only",
    archivedAt: row.archived_at ? isoTimestamp(row.archived_at) : null,
    referenceSessionId: String(row.reference_session_id),
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at)
  };
}
/** Position after the last project of a page, in (activity DESC, project id) order. */
export type ProjectListCursor = {
  /** Activity as UTC text with microseconds. A JS Date would drop the microseconds. */
  at: string;
  projectId: string;
  /** Fingerprint of the filters. The route refuses a cursor of other filters. */
  filter: string;
};
export type ProjectListOptions = {
  archived?: boolean;
  /** Only the projects where the member is an editor or owner. Default: every readable project. */
  editable?: boolean;
  q?: string;
  limit?: number;
  cursor?: ProjectListCursor | null;
};
export const PROJECT_LIST_DEFAULT_LIMIT = 100;
export const PROJECT_LIST_MAX_LIMIT = 200;

export function projectListFilter(options: { archived?: boolean; q?: string; editable?: boolean }): string {
  return createHash("sha256")
    // `editable` is in the text only when it is set, so the cursors of the
    // lists without it stay valid.
    .update(JSON.stringify({
      archived: options.archived ?? false, q: options.q?.trim() ?? "", ...(options.editable ? { editable: true } : {})
    }))
    .digest("hex").slice(0, 24);
}
export function encodeProjectListCursor(cursor: ProjectListCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}
const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;
// A cursor is client input that goes into `$n::timestamptz`. A value that
// JavaScript accepts and PostgreSQL refuses would fail the query with a 500,
// so the check accepts only the text that this file writes.
export function decodeProjectListCursor(raw: string): ProjectListCursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<ProjectListCursor> | null;
    if (
      !parsed || typeof parsed !== "object" ||
      !isUtcMicrosText(parsed.at) ||
      typeof parsed.projectId !== "string" || !PROJECT_ID_PATTERN.test(parsed.projectId) ||
      typeof parsed.filter !== "string" || !/^[a-f0-9]{24}$/.test(parsed.filter)
    ) return null;
    return { at: parsed.at, projectId: parsed.projectId, filter: parsed.filter };
  } catch {
    return null;
  }
}

export class ProjectStore {
  constructor(private readonly db: Pool) {}

  async getCapabilities(tenantId: string, userId: string, projectId: string) {
    return withTenantScope(this.db, tenantId, async (db) => {
      const result = await db.query(
        `SELECT p.capability_selection, p.capability_version,
          (${projectRoleSql("p", "$2")} = 'owner' AND p.archived_at IS NULL AND ${projectCapabilityIdleSql}) AS can_edit
         FROM projects p WHERE p.tenant_id=$1 AND p.project_id=$3
           AND ${projectRoleSql("p", "$2")} IS NOT NULL`,
        [tenantId, userId, projectId]
      );
      const row = result.rows[0];
      if (!row) throw new ProjectAccessError("project_not_found", "This project is unavailable.", 404);
      return {
        selection: SessionCapabilitySelectionSchema.nullable().parse(row.capability_selection),
        version: Number(row.capability_version),
        canEdit: row.can_edit === true
      };
    });
  }

  async setCapabilities(tenantId: string, userId: string, projectId: string, input: ProjectCapabilitiesUpdate,
    available?: SessionCapabilitySelection) {
    return withTenantScope(this.db, tenantId, async (db) => {
      await this.authorize(db, tenantId, userId, projectId, "owner", true);
      const current = await db.query(
        "SELECT capability_selection, capability_version FROM projects WHERE tenant_id=$1 AND project_id=$2",
        [tenantId, projectId]
      );
      if (Number(current.rows[0]?.capability_version) !== input.version) return false;
      const saved = SessionCapabilitySelectionSchema.nullable().parse(current.rows[0].capability_selection);
      if (available && hasUnavailableAdditions(input.selection, saved, available)) return false;
      const result = await db.query(
        `UPDATE projects p SET capability_selection=$4::jsonb, capability_version=capability_version+1
         WHERE p.tenant_id=$1 AND p.project_id=$3 AND ${projectRoleSql("p", "$2")} = 'owner'
           AND p.archived_at IS NULL AND p.capability_version=$5 AND ${projectCapabilityIdleSql}
         RETURNING p.capability_version`,
        [tenantId, userId, projectId, input.selection === null ? null : JSON.stringify(input.selection), input.version]
      );
      if (!result.rowCount) {
        await requireProjectAccess(db, { tenantId, userId, projectId }, "owner", { active: true });
        return false;
      }
      await AuditEventStore.createInTransaction(db, {
        tenantId, userId, sessionId: null, type: "project_capabilities_changed",
        payload: { projectId, selection: input.selection, version: Number(result.rows[0].capability_version) }
      });
      return true;
    });
  }

  private async authorize(db: PoolClient, tenantId: string, userId: string,
    projectId: string, minimum: "owner" | "editor", active = true) {
    // The project lock serializes archive and explicit role changes. Organization
    // departure can still delete tenant_memberships. The SQL role predicates below
    // also catch a departure committed after this check.
    return requireProjectAccess(db, { tenantId, userId, projectId }, minimum, { lock: true, active });
  }

  private async assertNoActiveTurns(db: PoolClient, tenantId: string, projectId: string, message: string) {
    const running = await db.query(`SELECT 1 WHERE ${projectBusySql("$1", "$2")}`, [tenantId, projectId]);
    if (running.rowCount) throw new ProjectAccessError("project_busy", message, 409);
  }

  /**
   * One page of the projects that the member can read, newest activity first.
   * To sort, the query computes the activity of each readable project (one
   * index read each, see `activity`). It returns `limit` rows and a cursor
   * when more rows follow.
   */
  async list(tenantId: string, userId: string, options: ProjectListOptions = {}) {
    const query = options.q?.trim();
    const limit = Math.min(Math.max(options.limit ?? PROJECT_LIST_DEFAULT_LIMIT, 1), PROJECT_LIST_MAX_LIMIT);
    return withTenantScope(this.db, tenantId, async (db) => {
      const values: unknown[] = [tenantId, userId, options.archived ?? false];
      const search = query ? `$${values.push(`%${escapeLikePattern(query)}%`)}` : "";
      let after = "";
      if (options.cursor) {
        const at = `$${values.push(options.cursor.at)}::timestamptz`;
        const id = `$${values.push(options.cursor.projectId)}`;
        after = `WHERE page.updated_at < ${at} OR (page.updated_at = ${at} AND page.project_id > ${id})`;
      }
      // The cursor text is computed after the LIMIT, for the page rows only.
      const rows = await db.query(
        `SELECT ranked.*, ${utcMicrosText("ranked.updated_at")} AS cursor_at FROM (
          SELECT page.* FROM (
            SELECT ${projection} FROM projects p ${referenceJoin}
            WHERE p.tenant_id = $1 AND ${projectRoleSql("p", "$2")} ${options.editable ? "IN ('owner','editor')" : "IS NOT NULL"}
              AND (p.archived_at IS NOT NULL) = $3
              ${query ? `AND (p.name ILIKE ${search} OR EXISTS (
                SELECT 1 FROM artifacts a JOIN sessions s ON s.session_id = a.session_id
                  AND s.tenant_id = a.tenant_id
                WHERE s.project_id = p.project_id AND s.tenant_id = $1
                  AND s.status <> 'deleted' AND a.status <> 'deleted' AND a.artifact_type <> 'derived'
                  AND a.artifact_name ILIKE ${search}))` : ""}
          ) page
          ${after}
          ORDER BY page.updated_at DESC, page.project_id
          LIMIT $${values.push(limit + 1)}
        ) ranked
        ORDER BY ranked.updated_at DESC, ranked.project_id`,
        values
      );
      const pageRows = rows.rows.slice(0, limit);
      const last = pageRows.at(-1);
      return {
        projects: pageRows.map(map),
        nextCursor: rows.rows.length > limit && last
          ? encodeProjectListCursor({
            at: String(last.cursor_at), projectId: String(last.project_id), filter: projectListFilter(options)
          })
          : null
      };
    });
  }
  async getInstructionsStatus(tenantId: string, userId: string, projectId: string) {
    return withTenantScope(this.db, tenantId, async (db) => {
      const result = await db.query(
        `SELECT project_id, instructions <> '' AS has_instructions, instructions_revision
         FROM projects p WHERE tenant_id = $1 AND ${projectRoleSql("p", "$2")} IS NOT NULL AND project_id = $3`,
        [tenantId, userId, projectId]
      );
      const row = result.rows[0];
      return row ? { projectId: String(row.project_id), hasInstructions: Boolean(row.has_instructions),
        instructionsRevision: Number(row.instructions_revision) } : null;
    });
  }
  async getReadable(tenantId: string, userId: string, projectId: string): Promise<(Project & { canManage: boolean; canEdit: boolean }) | null> {
    return withTenantScope(this.db, tenantId, async (db) => {
      const result = await db.query(
        `SELECT ${projection}, (${projectRoleSql("p", "$2")} = 'owner') AS can_manage,
          (${projectRoleSql("p", "$2")} IN ('owner', 'editor')) AS can_edit
         FROM projects p ${referenceJoin}
         WHERE p.tenant_id = $1 AND ${projectRoleSql("p", "$2")} IS NOT NULL AND p.project_id = $3`,
        [tenantId, userId, projectId]
      );
      return result.rows[0]
        ? {
          ...map(result.rows[0]),
          canManage: result.rows[0].can_manage === true,
          canEdit: result.rows[0].can_edit === true,
        }
        : null;
    });
  }

  async getOwned(tenantId: string, userId: string, projectId: string) {
    return withTenantScope(this.db, tenantId, async (db) => {
      const rows = await db.query(
        `SELECT ${projection} FROM projects p ${referenceJoin}
        WHERE p.tenant_id = $1 AND ${projectRoleSql("p", "$2")} = 'owner' AND p.project_id = $3`,
        [tenantId, userId, projectId]
      );
      return rows.rows[0] ? map(rows.rows[0]) : null;
    });
  }
  async getEditable(tenantId: string, userId: string, projectId: string): Promise<Project | null> {
    return withTenantScope(this.db, tenantId, async db => {
      const rows = await db.query(`SELECT ${projection} FROM projects p ${referenceJoin}
        WHERE p.tenant_id=$1 AND p.project_id=$3 AND ${projectRoleSql("p", "$2")} IN ('owner','editor')`,
      [tenantId, userId, projectId]);
      return rows.rows[0] ? map(rows.rows[0]) : null;
    });
  }
  async create(tenantId: string, userId: string, name: string, version?: number) {
    return withTenantScope(this.db, tenantId, async (db) => {
      await lockTenantMembership(db, tenantId);
      const creator = await db.query(
        `SELECT a.user_id FROM accounts a JOIN tenant_memberships m USING (tenant_id,user_id)
         WHERE a.tenant_id=$1 AND a.user_id=$2 AND a.status='active'
           AND ($3::int IS NULL OR a.security_version=$3) FOR SHARE OF a,m`, [tenantId,userId,version]);
      if (!creator.rowCount) throw new ProjectAccessError("session_changed", "Sign in again to create a project.", 401);
      const projectId = uuidv7();
      const referenceSessionId = uuidv7();
      const result = await db.query(
        `INSERT INTO projects (tenant_id, user_id, project_id, name)
        VALUES ($1, $2, $3, $4) RETURNING *`,
        [tenantId, userId, projectId, name]
      );
      await db.query(
        `INSERT INTO project_memberships (tenant_id, project_id, user_id, role) VALUES ($1,$2,$3,'owner')`,
        [tenantId, projectId, userId]
      );
      await db.query(
        `INSERT INTO sessions (tenant_id, user_id, session_id, session_name, purpose, project_id)
        VALUES ($1, $2, $3, $4, 'project_reference', $5)`,
        [tenantId, userId, referenceSessionId, name, projectId]
      );
      return map({ ...result.rows[0], reference_session_id: referenceSessionId });
    });
  }
  async updateInstructions(tenantId: string, userId: string, projectId: string,
    instructions: string, expectedRevision: number) {
    return withTenantScope(this.db, tenantId, async (db) => {
      await this.authorize(db, tenantId, userId, projectId, "owner", true);
      const result = await db.query(
        `UPDATE projects p SET instructions = $4,
          instructions_revision = instructions_revision + 1, updated_at = NOW()
         WHERE tenant_id = $1 AND ${projectRoleSql("p", "$2")} = 'owner' AND project_id = $3 AND instructions_revision = $5
         RETURNING instructions_revision`,
        [tenantId, userId, projectId, instructions, expectedRevision]
      );
      if (result.rowCount !== 1) {
        // The owner may have left the organization since the first access check.
        await requireProjectAccess(db, { tenantId, userId, projectId }, "owner", { active: true });
        return false;
      }
      await AuditEventStore.createInTransaction(db, {
        tenantId, userId, sessionId: null, type: "project_instructions_changed",
        payload: {
          projectId,
          instructionsRevision: Number(result.rows[0].instructions_revision),
          instructionsSha256: createHash("sha256").update(instructions).digest("hex")
        }
      });
      return true;
    });
  }
  async setApprovalMode(
    tenantId: string,
    userId: string,
    projectId: string,
    approvalMode: ProjectApprovalMode
  ): Promise<boolean> {
    return withTenantScope(this.db, tenantId, async (db) => {
      await this.authorize(db, tenantId, userId, projectId, "owner", true);
      const result = await db.query(
        `UPDATE projects p SET approval_mode = $4, updated_at = NOW()
         WHERE tenant_id = $1 AND ${projectRoleSql("p", "$2")} = 'owner' AND project_id = $3
         RETURNING p.project_id`,
        [tenantId, userId, projectId, approvalMode]
      );
      if (result.rowCount === 1) {
        await AuditEventStore.createInTransaction(db, {
          tenantId,
          userId,
          sessionId: null,
          type: "project_approval_mode_changed",
          payload: { projectId, approvalMode },
        });
      }
      return result.rowCount === 1;
    });
  }
  async setAgentFileMode(
    tenantId: string,
    userId: string,
    projectId: string,
    agentFileMode: ProjectAgentFileMode
  ): Promise<boolean> {
    return withTenantScope(this.db, tenantId, async (db) => {
      await this.authorize(db, tenantId, userId, projectId, "owner", true);
      const result = await db.query(
        `UPDATE projects p SET agent_file_mode = $4, updated_at = NOW()
         WHERE tenant_id = $1 AND ${projectRoleSql("p", "$2")} = 'owner' AND project_id = $3
         RETURNING p.project_id`,
        [tenantId, userId, projectId, agentFileMode]
      );
      if (result.rowCount === 1) {
        await AuditEventStore.createInTransaction(db, {
          tenantId,
          userId,
          sessionId: null,
          type: "project_agent_file_mode_changed",
          payload: { projectId, agentFileMode },
        });
      }
      return result.rowCount === 1;
    });
  }
  async setArchived(tenantId: string, userId: string, projectId: string, archived: boolean) {
    return withTenantScope(this.db, tenantId, async (db) => {
      await this.authorize(db, tenantId, userId, projectId, "owner", false);
      if (archived) {
        await this.assertNoActiveTurns(db, tenantId, projectId,
          "Finish or cancel active turns before archiving this project.");
      }
      const result = await db.query(
        `UPDATE projects p SET archived_at = CASE WHEN $4 THEN COALESCE(archived_at, NOW()) ELSE NULL END,
          updated_at = NOW() WHERE tenant_id = $1 AND ${projectRoleSql("p", "$2")} = 'owner' AND project_id = $3
          RETURNING project_id`,
        [tenantId, userId, projectId, archived]
      );
      if (result.rowCount !== 1) return false;
      await AuditEventStore.createInTransaction(db, {
        tenantId, userId, sessionId: null,
        type: archived ? "project_archived" : "project_restored",
        payload: { projectId },
      });
      return true;
    });
  }

  // Whole-project deletion is intentionally not part of the current product
  // surface. Projects can be archived; individual sessions and files use
  // their own recovery and retention flows.
  async rename(tenantId: string, userId: string, projectId: string, name: string) {
    return withTenantScope(this.db, tenantId, async (db) => {
      await this.authorize(db, tenantId, userId, projectId, "owner", true);
      const result = await db.query(
        `UPDATE projects p SET name = $4, updated_at = NOW()
        FROM sessions r WHERE p.tenant_id = $1 AND ${projectRoleSql("p", "$2")} = 'owner' AND p.project_id = $3
          AND r.project_id = p.project_id AND r.tenant_id = p.tenant_id AND r.user_id = p.user_id
          AND r.purpose = 'project_reference'
        RETURNING p.project_id, p.name, p.instructions, p.instructions_revision, p.approval_mode, p.agent_file_mode, p.archived_at, p.created_at, p.updated_at, r.session_id AS reference_session_id`,
        [tenantId, userId, projectId, name]
      );
      return result.rows[0] ? map(result.rows[0]) : null;
    });
  }
  async setSession(
    tenantId: string,
    userId: string,
    projectId: string,
    sessionId: string
  ) {
    return withTenantScope(this.db, tenantId, async (db) => {
      await this.authorize(db, tenantId, userId, projectId, "editor");
      const previous = await db.query(
        `SELECT project_id FROM sessions
         WHERE tenant_id = $1 AND user_id = $2 AND session_id = $3
           AND status = 'active' AND purpose = 'normal' FOR UPDATE`,
        [tenantId, userId, sessionId]
      );
      if (!previous.rows[0]) return false;
      // Repeating the same assignment is harmless; moving or detaching is forbidden.
      if (previous.rows[0].project_id !== null) {
        return previous.rows[0].project_id === projectId;
      }
      // The route's busy check sees only this process. A turn on another replica
      // holds an execution row, and a paused turn holds a pending approval.
      const busy = await db.query(`SELECT 1 WHERE ${sessionBusySql("$1", "$2")}`, [tenantId, sessionId]);
      if (busy.rowCount) return "busy" as const;
      const result = await db.query(
        `UPDATE sessions SET project_id = $3
         WHERE tenant_id = $1 AND user_id = $2 AND session_id = $4
           AND project_id IS NULL`,
        [tenantId, userId, projectId, sessionId]
      );
      if (result.rowCount === 1) {
        await db.query(
          `UPDATE projects SET updated_at = NOW() WHERE tenant_id = $1 AND project_id = $2`,
          [tenantId, projectId]
        );
      }
      return result.rowCount === 1;
    });
  }

  /**
   * Creates a chat in the project for an editor or owner of the active
   * project (throws ProjectAccessError). `purpose: "scheduled"` is the chat
   * of one run of a project schedule (services/scheduler-worker.ts); the
   * default is a normal chat.
   */
  async createSession(
    tenantId: string, userId: string, projectId: string, name: string,
    options: { purpose?: "normal" | "scheduled" } = {}
  ) {
    return withTenantScope(this.db, tenantId, async (db) => {
      await this.authorize(db, tenantId, userId, projectId, "editor", true);
      const sessionId = uuidv7();
      const result = await db.query(
        `INSERT INTO sessions (tenant_id, user_id, session_id, session_name, project_id, purpose)
        SELECT $1, $2, $4, $5, p.project_id, $6 FROM projects p
        WHERE p.tenant_id = $1 AND ${projectRoleSql("p", "$2")} IN ('owner','editor') AND p.project_id = $3 RETURNING session_id`,
        [tenantId, userId, projectId, sessionId, name, options.purpose ?? "normal"]
      );
      return result.rows[0] ? sessionId : null;
    });
  }
}
