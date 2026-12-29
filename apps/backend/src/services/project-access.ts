import {roleDecisions} from "@cogniplane/shared-types";
import type { PoolClient } from "pg";

export type ProjectRole = "owner" | "editor" | "viewer";
export type ProjectActor = { tenantId: string; projectId: string; userId: string };

export class ProjectAccessError extends Error {
  constructor(readonly code: string, message: string, readonly status = 403) {
    super(message);
  }
}

// Arguments are SQL expressions supplied by stores, never request values.
export function teamTreeSql(tenant:string,root:string,recursive="true"){
  return `WITH RECURSIVE branch(id) AS (
    SELECT ${root}::text UNION SELECT child.team_id FROM teams child JOIN branch ON child.parent_id=branch.id
    WHERE child.tenant_id=${tenant} AND ${recursive}
  ) SELECT id FROM branch`;
}

export function projectSharesSql(project: string, user: string, projection: "access" | "revision" = "access") {
  // Approval and download checks use the maintenance role, which can read
  // only the access columns. Only the archive preview needs row versions.
  const columns = projection === "revision"
    ? "ps.role,ps.share_id,ps.xmin::text AS version"
    : "ps.tenant_id,ps.team_id,ps.role,ps.expires_at,ps.include_children";
  return `SELECT ${columns}
      FROM project_shares ps WHERE ps.tenant_id=${project}.tenant_id
      AND ps.project_id=${project}.project_id AND ps.state='granted'
      AND (ps.expires_at IS NULL OR ps.expires_at>clock_timestamp())
      AND (ps.user_id=${user} OR EXISTS(SELECT FROM team_assignments seat
        WHERE seat.tenant_id=ps.tenant_id AND seat.team_id IN (${teamTreeSql("ps.tenant_id","ps.team_id","ps.include_children")}) AND seat.user_id=${user}
        AND seat.duty='member' AND NOT seat.pending))`;
}

export function projectRoleSql(project: string, user: string): string {
  return `public.effective_project_role(${project}.tenant_id, ${project}.project_id, ${user},
    ${project}.visibility, ${project}.organization_role)`;
}

export async function requireProjectAccess(
  db: PoolClient, actor: ProjectActor,
  minimum: ProjectRole = "viewer", options: { lock?: boolean; active?: boolean } = {},
) {
  // Lock before reading membership. A separate statement gets a fresh snapshot
  // after waiting for a concurrent membership change to commit.
  if (options.lock) await db.query(
    `SELECT project_id FROM projects WHERE tenant_id=$1 AND project_id=$2 FOR UPDATE`,
    [actor.tenantId, actor.projectId],
  );
  const result = await db.query(
    `SELECT p.archived_at, p.visibility, p.organization_role, ${projectRoleSql("p", "$3")} AS role
     FROM projects p WHERE p.tenant_id=$1 AND p.project_id=$2`,
    [actor.tenantId, actor.projectId, actor.userId],
  );
  const row = result.rows[0];
  if (!row?.role) throw new ProjectAccessError("project_not_found", "This project is unavailable.", 404);
  const role = row.role as ProjectRole;
  // Check the role separately from archive state so callers can still restore or remove access.
  const required = minimum === "owner" ? "share" : minimum === "editor" ? "edit" : "open";
  if (!roleDecisions(role, false, "project", "project").some(d => d.action === required))
    throw new ProjectAccessError("project_role_required", "Your project role does not allow this action.");
  if (options.active && row.archived_at)
    throw new ProjectAccessError("project_archived", "Restore the project before changing it.", 409);
  return { role, archivedAt: row.archived_at, visibility: row.visibility as "private" | "organization",
    organizationRole: row.organization_role as "viewer" | "editor" };
}
