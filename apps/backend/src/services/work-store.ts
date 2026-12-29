import {
  type InboxItem,
  type AccessOrigin,
  type WorkItem,
  type ResourceKind,
  type WorkAccess,
  roleDecisions,
  permits
} from "@cogniplane/shared-types";
import {readerGrantsSql,notWithdrawnSql} from "./applications/publication-delivery.js";
import { type Pool, withTenantScope } from "../lib/db.js";
import { teamTreeSql, projectSharesSql, projectRoleSql, type ProjectRole } from "./project-access.js";
import { sessionReadAccessSql, artifactReadAccessSql } from "./session-access.js";
import {
  applicationAccess,
  applicationProjection,
  datasetAccess,
  liveActor,
  sourcePresetsSql
} from "./applications/work-access.js";
import { AuditEventStore } from "./audit-event-store.js";

export type WorkActor = { userId: string; securityVersion?: number };
type Entry = {
  kind: ResourceKind;
  id: string;
  name: string;
  project_id: string | null;
  role: ProjectRole | null;
  direct: ProjectRole | null;
  org: ProjectRole | null;
  grants: { name: string | null; through: string[]; team: boolean; role: ProjectRole; until: string | null }[] | null;
  archived: boolean;
  personal: boolean;
};

// Select identifiers and labels only. Do not join content, job inputs, secrets or skill instructions.
const related = `WITH visible AS MATERIALIZED (
  SELECT p.project_id,p.name,p.archived_at IS NOT NULL AS archived,
         ${projectRoleSql("p", "$2")} AS role,direct.role AS direct,
         CASE WHEN p.visibility='organization' THEN p.organization_role END AS org,
         (SELECT json_agg(json_build_object('name',(SELECT t.name FROM teams t WHERE t.tenant_id=gr.tenant_id AND t.team_id=gr.team_id),'team',gr.team_id IS NOT NULL,'role',gr.role,'until',gr.expires_at,
          'through',ARRAY(SELECT t.name FROM teams t JOIN team_assignments ta USING(tenant_id,team_id)
           WHERE t.tenant_id=gr.tenant_id AND ta.user_id=$2 AND ta.duty='member' AND NOT ta.pending
             AND t.team_id IN (${teamTreeSql("gr.tenant_id", "gr.team_id", "gr.include_children")}) ORDER BY t.name)))
          FROM (${projectSharesSql("p", "$2")}) gr) AS grants
  FROM projects p LEFT JOIN project_memberships direct
    ON direct.tenant_id=p.tenant_id AND direct.project_id=p.project_id AND direct.user_id=$2
  WHERE p.tenant_id=$1
), items(kind,id,name,project_id,personal) AS (
  SELECT 'project',project_id,name,project_id,false FROM visible
  UNION ALL SELECT 'file',file_id,name,project_id,false FROM project_files
    WHERE tenant_id=$1 AND trashed_at IS NULL AND kind IN ('published','draft')
  UNION ALL SELECT 'skill',s.skill_id,r.name,s.project_id,false FROM project_skills s
    JOIN project_skill_revisions r USING(tenant_id,project_id,skill_id)
    WHERE s.tenant_id=$1 AND r.revision=s.latest_revision
  UNION ALL SELECT 'conversation',s.session_id,s.session_name,s.project_id,s.project_id IS NULL
    FROM sessions s WHERE s.tenant_id=$1 AND s.purpose='normal' AND s.status='active' AND ${sessionReadAccessSql("s", "$2")}
  UNION ALL SELECT 'artifact',a.artifact_id,a.artifact_name,s.project_id,s.project_id IS NULL
    FROM artifacts a JOIN sessions s USING(tenant_id,session_id)
    WHERE a.tenant_id=$1 AND a.status='ready' AND a.user_id=$2 AND ${artifactReadAccessSql("a", "$2")}
  UNION ALL SELECT 'skill',s.skill_id,r.name,NULL,true FROM personal_skills s
    JOIN personal_skill_revisions r USING(tenant_id,user_id,skill_id)
    WHERE s.tenant_id=$1 AND s.user_id=$2 AND r.revision=s.latest_revision
  UNION ALL SELECT 'job',job_id,job_name,NULL,true FROM scheduled_jobs WHERE tenant_id=$1 AND user_id=$2
  UNION ALL SELECT 'connection','mcp/'||server_id,server_id,NULL,true FROM member_mcp_credentials
    WHERE tenant_id=$1 AND user_id=$2 AND secret_encrypted IS NOT NULL
  UNION ALL SELECT 'connection','github','GitHub',NULL,true FROM user_github_connections WHERE tenant_id=$1 AND user_id=$2
  UNION ALL SELECT 'connection','notion','Notion',NULL,true FROM user_notion_connections WHERE tenant_id=$1 AND user_id=$2
  UNION ALL SELECT 'connection','jira','Jira',NULL,true FROM user_jira_connections WHERE tenant_id=$1 AND user_id=$2
  UNION ALL SELECT 'connection','microsoft','Microsoft',NULL,true FROM user_microsoft_connections WHERE tenant_id=$1 AND user_id=$2
  UNION ALL SELECT 'connection','org/'||server_id,server_name,NULL,false FROM admin_mcp_servers WHERE tenant_id=$1 AND $3
  UNION ALL SELECT 'skill','org/'||skill_id,skill_name,NULL,false FROM admin_skills WHERE tenant_id=$1 AND $3
)
SELECT items.*,v.role,v.direct,v.archived,v.org,v.grants FROM items LEFT JOIN visible v USING(project_id)
WHERE items.project_id IS NULL OR v.role IS NOT NULL`;

function relatedItem(tenantId: string, row: Entry): WorkItem {
  const { id, kind, project_id: projectId, role } = row;
  const via: AccessOrigin =
    role === "owner"
      ? "owner"
      : role
        ? row.direct === role
          ? "project"
          : row.org === role
            ? "organization"
            : row.grants?.some((g) => g.role === role && g.team)
              ? "team"
              : row.grants?.some((g) => g.role === role && !g.until) ? "grant" : "temporary"
        : row.personal
          ? "personal"
          : "manager";
  const decisions: WorkAccess["decisions"] = role
    ? roleDecisions(role, row.archived, via, kind)
    : [{ action: "open", via }];
  if (!role && ["job", "skill", "connection"].includes(kind)) decisions.push({ action: "manage", via });
  return {
    name: row.name,
    assignments: row.grants?.map((g) => ({
      role: g.role,
      team: g.name,
      through: g.through,
      via: g.team ? "team" : "person",
      until: g.until
    })),
    archived: !!row.archived,
    access: { resource: { tenantId, kind, id, ...(projectId ? { projectId } : {}) }, decisions }
  };
}

export class WorkStore {
  constructor(private readonly db: Pool) {}
  inbox(tenantId: string, viewer: WorkActor) {
    return withTenantScope(this.db, tenantId, async (client) => {
      const actor = await liveActor(client, tenantId, viewer.userId, viewer.securityVersion, true);
      const result = await client.query<InboxItem>(
        `
        SELECT s.share_id AS id,'project' AS kind,p.name AS title,p.project_id AS target,s.expires_at AS until
        FROM project_shares s JOIN projects p USING(tenant_id,project_id)
        JOIN accounts a ON a.tenant_id=s.tenant_id AND a.user_id=s.user_id
        WHERE p.tenant_id=$1 AND s.state='pending' AND p.archived_at IS NULL AND a.status='active'
          AND s.user_id<>$2 AND (s.expires_at IS NULL OR s.expires_at>clock_timestamp()) AND ${projectRoleSql("p", "$2")}='owner'
        UNION ALL SELECT t.team_id,'team',t.name,t.team_id,NULL FROM teams t WHERE t.tenant_id=$1 AND $3 AND EXISTS(
          SELECT FROM team_assignments ta WHERE ta.tenant_id=t.tenant_id AND ta.team_id=t.team_id AND ta.pending)
        UNION ALL SELECT a.approval_id,'tool',s.session_name,s.session_id,a.expires_at FROM approvals a JOIN sessions s USING(tenant_id,session_id)
          WHERE a.tenant_id=$1 AND a.user_id=$2 AND a.status='pending' AND a.expires_at>clock_timestamp()
          AND s.status='active' AND ${sessionReadAccessSql("s", "$2")}
        UNION ALL SELECT g.share_id,CASE WHEN state.current='pending' THEN 'pending' ELSE 'notice' END,
          CASE WHEN state.visible THEN p.name ELSE 'Project' END || ' · ' || g.role || ' · ' || state.current ||
            CASE WHEN state.visible AND state.current='granted' AND g.reason IS NOT NULL THEN ' · '||g.reason ELSE '' END,
          CASE WHEN state.visible OR state.current='pending' THEN g.project_id ELSE '' END, g.expires_at
          FROM project_shares g JOIN projects p USING(tenant_id,project_id)
          CROSS JOIN LATERAL (SELECT ${projectRoleSql("p", "$2")} IS NOT NULL AS visible,
            CASE WHEN g.state IN ('pending','granted') AND g.expires_at<=clock_timestamp() THEN 'expired' ELSE g.state END AS current) state
          WHERE g.tenant_id=$1 AND g.user_id=$2 AND (state.current='pending' OR
            CASE WHEN state.current='expired' THEN g.expires_at ELSE g.changed_at END > now()-interval '30 days')
        UNION ALL SELECT r.review_id,'notice','Session review · '||r.purpose||' · '||
            CASE WHEN r.state IN ('approved','pending') AND r.expires_at<=clock_timestamp() THEN 'expired'
              WHEN r.state IN ('approved','pending') AND (a.security_version<>r.security_version OR a.status<>'active' OR m.role='member')
                THEN 'closed' ELSE r.state END,'',r.expires_at
          FROM session_reviews r JOIN sessions subject ON subject.tenant_id=r.tenant_id AND subject.session_id=r.session_id
          JOIN accounts a ON a.tenant_id=r.tenant_id AND a.user_id=r.user_id
          JOIN tenant_memberships m ON m.tenant_id=r.tenant_id AND m.user_id=r.user_id
          WHERE r.tenant_id=$1 AND (subject.user_id=$2 OR (r.user_id=$2 AND r.state IN ('declined','closed')))
            AND r.requested_at>now()-interval '30 days'
        UNION ALL SELECT r.review_id,'review','Review exceptional access · '||r.purpose,'',r.expires_at FROM session_reviews r
          JOIN accounts a USING(tenant_id,user_id) JOIN tenant_memberships m USING(tenant_id,user_id)
          WHERE r.tenant_id=$1 AND $3 AND r.state='pending' AND r.user_id<>$2 AND r.expires_at>clock_timestamp()
            AND a.status='active' AND a.security_version=r.security_version AND m.role IN ('owner','admin')
        ORDER BY until NULLS LAST,title,id`,
        [tenantId, actor.userId, actor.role === "admin" || actor.role === "owner"]
      );
      const reports=await client.query<InboxItem>(`WITH grants AS (${readerGrantsSql})
        SELECT p.publication_id AS id,'report' AS kind,g.title || ' · Reference time ' || to_char(p.reference_time AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI "UTC"') AS title,
          g.application_id AS target,NULL AS until
        FROM application_publications p JOIN grants g USING(tenant_id,application_id,contract_id)
        WHERE p.tenant_id=$1 AND p.published_at>now()-interval '30 days' AND g.visible
          AND 'inbox'=ANY(g.permissions) AND (p.team_reader_ids IS NULL OR $2=ANY(p.team_reader_ids))
          AND ${notWithdrawnSql}
        ORDER BY p.published_at DESC,p.publication_id LIMIT 30`,[tenantId,actor.userId,null]);
      return [...result.rows,...reports.rows].map((r) => ({ ...r, until: r.until ? new Date(r.until).toISOString() : null }));
    });
  }
  list(tenantId: string, viewer: WorkActor): Promise<WorkItem[]> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const actor = await liveActor(client, tenantId, viewer.userId, viewer.securityVersion, true);
      const args = [tenantId, actor.userId];
      const base = await client.query<Entry>(related, [...args, actor.role === "admin" || actor.role === "owner"]);
      const items = base.rows.map((row) => relatedItem(tenantId, row));
      const sources = await client.query(
        `SELECT d.tenant_id,d.dataset_id,d.name,d.sensitivity,d.source_kind,
        g.role AS grant_role,g.can_upload,g.can_build,${sourcePresetsSql("g")} AS work_presets
        FROM datasets d LEFT JOIN dataset_access_grants g ON g.tenant_id=d.tenant_id AND g.dataset_id=d.dataset_id AND g.user_id=$2
        WHERE d.tenant_id=$1 AND (d.sensitivity<>'restricted' OR g.user_id IS NOT NULL)`,
        args
      );
      const restricted: string[] = [];
      for (const row of sources.rows) {
        const access = datasetAccess(row, actor.role);
        access.decisions.unshift({ action: "open", via: row.sensitivity === "restricted" ? "grant" : "membership" });
        items.push({ name: row.name, access });
        if (row.sensitivity === "restricted") restricted.push(row.dataset_id);
      }
      if (restricted.length)
        await AuditEventStore.createInTransaction(client, {
          tenantId,
          userId: actor.userId,
          sessionId: null,
          type: "application.restricted_dataset_accessed",
          payload: { action: "work_access", datasetIds: restricted }
        });
      const apps = await client.query(applicationProjection, args);
      for (const row of apps.rows) {
        const access = applicationAccess(row, actor);
        if (permits(access, "open")) items.push({ name: row.name, access });
      }
      return items.sort((a, b) => a.name.localeCompare(b.name));
    });
  }
}
