import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type { ArchiveRequest, Departure } from "@cogniplane/shared-types";

import { projectSharesSql } from "./project-access.js";
import { notWithdrawnSql, readerGrantsSql } from "./applications/publication-delivery.js";
import { sourcePresetsSql, validOfferSql } from "./applications/work-access.js";
import { approvedContractSql, readerEligibleSql, sourceNotRetiredSql, teamReadersByContract } from "./applications/publication-audience.js";

type Resource = Departure["resources"][number];
type Candidate = Departure["candidates"][number];

// Hold the tenant membership lock first. On commit, lock the affected parents
// before reading their grants and lock the accounts that determine eligibility.
// Include row versions so replacing a grant or job with the same name is stale.
export async function departure(client: PoolClient, tenantId: string, userId: string, commit = false): Promise<Departure | null> {
  const args = [tenantId, userId];
  const members = await client.query<Candidate & {
    status: string; version: number; testAccess: boolean; platform: boolean; grant: string
  }>(`SELECT m.user_id AS "userId", m.role, m.xmin::text AS grant, a.status, a.security_version AS version,
            m.is_beta_tester AS "testAccess", COALESCE(u.display_name,u.email,m.user_id) AS name,
            CASE WHEN m.user_id=$2 THEN public.has_platform_assignment($2) ELSE false END AS platform
       FROM tenant_memberships m JOIN accounts a USING (tenant_id,user_id) JOIN users u USING (user_id)
      WHERE m.tenant_id=$1 ORDER BY m.user_id ${commit ? "FOR SHARE OF a,m" : ""}`, args);
  const target = members.rows.find(m => m.userId === userId);
  if (!target) return null;
  const candidates = members.rows.filter(m => m.status === "active" && m !== target)
    .map(({ userId, name, role }) => ({ userId, name, role }));
  const eligible = new Set(candidates.map(c => c.userId));
  if (commit) {
    await client.query(`SELECT job_id FROM scheduled_jobs WHERE tenant_id=$1 AND user_id=$2 ORDER BY job_id FOR UPDATE`, args);
    await client.query(`SELECT p.project_id FROM projects p JOIN project_memberships g USING (tenant_id,project_id)
      WHERE p.tenant_id=$1 AND g.user_id=$2 ORDER BY p.project_id FOR UPDATE OF p`, args);
    await client.query(`SELECT d.dataset_id FROM datasets d JOIN dataset_access_grants g USING (tenant_id,dataset_id)
      WHERE d.tenant_id=$1 AND g.user_id=$2 ORDER BY d.dataset_id FOR UPDATE OF d`, args);
  }
  const projects = await client.query(`SELECT p.project_id AS id,p.name,g.role,g.user_id,g.xmin::text AS version
    FROM projects p JOIN project_memberships g USING (tenant_id,project_id)
    WHERE p.tenant_id=$1 AND EXISTS (SELECT FROM project_memberships x
      WHERE x.tenant_id=$1 AND x.user_id=$2 AND x.project_id=p.project_id)
    ORDER BY p.project_id,g.user_id ${commit ? "FOR UPDATE OF g" : ""}`, args);
  // A person can hold a direct membership and several personal or team
  // shares. Show one assignment, but bind every live grant to the preview.
  const shares = await client.query(`SELECT p.project_id AS id,p.name,s.role,s.share_id,s.version
    FROM projects p CROSS JOIN LATERAL (${projectSharesSql("p", "$2", "revision")}) s
    WHERE p.tenant_id=$1 ORDER BY p.project_id,s.share_id`, args);
  const assigned = new Map(projects.rows.filter(g => g.user_id === userId).map(g => [g.id, g]));
  for (const share of shares.rows) {
    const current = assigned.get(share.id);
    if (!current || (current.role === "viewer" && share.role === "editor")) {
      assigned.set(share.id, { ...share, user_id: userId });
    }
  }
  const projectGrants = [...projects.rows.filter(g => g.user_id !== userId), ...assigned.values()];
  const datasets = await client.query(`SELECT d.dataset_id AS id,d.name,g.role,g.user_id,g.xmin::text AS version,
    d.sensitivity='restricted' AS restricted,d.sync_enabled AS scheduled
    FROM datasets d JOIN dataset_access_grants g USING (tenant_id,dataset_id)
    WHERE d.tenant_id=$1 AND EXISTS (SELECT FROM dataset_access_grants x
      WHERE x.tenant_id=$1 AND x.user_id=$2 AND x.dataset_id=d.dataset_id)
    ORDER BY d.dataset_id,g.user_id ${commit ? "FOR UPDATE OF g" : ""}`, args);
  const applications = await client.query(`SELECT application_id AS id,name,status='active' AND report_state='active' AND schedule_cron IS NOT NULL AS scheduled,
    xmin::text AS version FROM applications WHERE tenant_id=$1 AND maintainer_user_id=$2
    ORDER BY application_id ${commit ? "FOR UPDATE" : ""}`, args);
  const resources: Resource[] = [];
  for (const [kind, grants, owner] of [
    ["project", projectGrants, "owner"], ["dataset", datasets.rows, "data_owner"]
  ] as const) {
    const shared = new Set(grants.filter(g => g.role === owner && eligible.has(g.user_id)).map(g => g.id));
    for (const grant of grants) {
      if (grant.user_id !== userId) continue;
      resources.push({ kind, id: grant.id, name: grant.name, role: grant.role, restricted: !!grant.restricted,
        scheduled: !!grant.scheduled, needsSuccessor: grant.role === owner && !shared.has(grant.id) });
    }
  }
  // Managers must be able to read every release and the current output.
  // Lock the same parent rows as grant changes before taking a fresh grant snapshot.
  const inputs = applications.rows.length ? (await client.query<{
    application_id: string; dataset_id: string; version: string
  }>(`SELECT r.application_id, entry->>'datasetId' AS dataset_id, r.xmin::text AS version
       FROM application_releases r CROSS JOIN LATERAL jsonb_array_elements(r.manifest_json->'inputs') entry
       WHERE r.tenant_id=$1 AND r.application_id=ANY($2::text[])
     UNION ALL SELECT o.application_id,s.dataset_id,o.xmin::text FROM application_run_outputs o
       CROSS JOIN LATERAL jsonb_each_text(o.input_snapshot_ids) entry
       JOIN dataset_snapshots s ON s.tenant_id=o.tenant_id AND s.snapshot_id=entry.value
       WHERE o.tenant_id=$1 AND o.application_id=ANY($2::text[]) AND o.is_current
     UNION ALL SELECT application_id,builder_dataset_id,xmin::text FROM applications
       WHERE tenant_id=$1 AND application_id=ANY($2::text[]) AND builder_dataset_id IS NOT NULL
     ORDER BY 1,2,3`,
    [tenantId, applications.rows.map(a => a.id)])).rows : [];
  const datasetIds = [...new Set(inputs.map(i => i.dataset_id))];
  const dependencies = datasetIds.length ? (await client.query(
    `SELECT d.dataset_id,d.sensitivity,d.xmin::text AS version FROM datasets d
       WHERE d.tenant_id=$1 AND d.dataset_id=ANY($2::text[]) ORDER BY d.dataset_id ${commit ? "FOR SHARE" : ""}`,
    [tenantId,datasetIds])).rows : [];
  const grants = datasetIds.length ? (await client.query(
    `SELECT dataset_id,user_id,xmin::text AS version FROM dataset_access_grants
       WHERE tenant_id=$1 AND dataset_id=ANY($2::text[]) ORDER BY dataset_id,user_id ${commit ? "FOR SHARE" : ""}`,
    [tenantId,datasetIds])).rows : [];
  const transferable = new Set(resources.filter(r => r.kind === "dataset" && r.needsSuccessor).map(r => r.id));
  for (const app of applications.rows) {
    const restricted = dependencies.filter(d => d.sensitivity === "restricted" &&
      inputs.some(i => i.application_id === app.id && i.dataset_id === d.dataset_id));
    const maintainers = candidates.filter(c => c.role !== "member").flatMap(({ userId }) => {
      const requiredTransfers = restricted.filter(d => !grants.some(g =>
        g.user_id === userId && g.dataset_id === d.dataset_id)).map(d => d.dataset_id as string);
      return requiredTransfers.every(id => transferable.has(id)) ? [{ userId, requiredTransfers }] : [];
    });
    resources.push({ kind: "application", id: app.id, name: app.name,
      role: "maintainer", restricted: false, scheduled: app.scheduled, needsSuccessor: true, maintainers });
  }
  // A completed decision stays attached to its original signer. Transferring
  // maintenance never transfers approval, upload permission or reader access.
  // Review writes and source grants share the membership lock with archive.
  const publications = await client.query(`WITH grants AS (${readerGrantsSql})
    SELECT a.name,a.application_id,c.contract_id,c.revision,
      a.responsibility_version,a.report_state='retired' AS retired,a.status<>'active' AS "historyOnly",
      a.status='active' AND a.report_state='active' AND a.schedule_cron IS NOT NULL AS scheduled,
      a.maintainer_user_id IS NOT DISTINCT FROM $2 AS maintains,
      c.submitted_by_user_id=$2 AS submitted, c.reviews,(c.reads AND NOT c.source_withdrawn) AS reads,c.team,c.open,c.source_withdrawn,c.pending AS "pendingReview",c.signatures,
      offer.pending AS "pendingHandover",
      access.uploads, access.other AS "otherUploader"
    FROM applications a JOIN datasets ds ON ds.tenant_id=a.tenant_id AND ds.dataset_id=a.builder_dataset_id
    CROSS JOIN LATERAL (
      SELECT (a.offered_to IS NOT DISTINCT FROM $2 OR a.offered_by IS NOT DISTINCT FROM $2)
        AND ${validOfferSql} AS pending
    ) offer
    JOIN LATERAL (
      SELECT c.contract_id,c.revision,c.submitted_by_user_id,c.release_id,
        NOT (${sourceNotRetiredSql}) AS source_withdrawn,
        c.terms ? 'team' AS team,
        (c.terms->'team'->>'mode' IS NOT NULL AND NOT EXISTS (
          SELECT FROM application_audience_closures cl WHERE cl.tenant_id=c.tenant_id AND cl.contract_id=c.contract_id
        )) AS open, NOT (${approvedContractSql}) AS pending,
        ARRAY(SELECT d.kind FROM application_publication_decisions d WHERE d.tenant_id=c.tenant_id
          AND d.contract_id=c.contract_id ORDER BY d.kind) AS signatures,
        EXISTS (SELECT FROM application_publication_decisions d WHERE d.tenant_id=c.tenant_id
          AND d.contract_id=c.contract_id AND d.actor_user_id=$2) AS reviews,
        EXISTS (SELECT FROM tenant_memberships m JOIN accounts a USING (tenant_id,user_id)
          WHERE m.tenant_id=c.tenant_id AND m.user_id=$2 AND ${readerEligibleSql}) AS reads
      FROM application_publication_contracts c
      WHERE c.tenant_id=a.tenant_id AND c.application_id=a.application_id AND (
        c.contract_id=(SELECT c.contract_id FROM application_publication_contracts c
          WHERE c.tenant_id=a.tenant_id AND c.application_id=a.application_id AND ${approvedContractSql}
          ORDER BY c.revision DESC LIMIT 1)
        OR (a.report_state<>'retired' AND ${sourceNotRetiredSql} AND c.release_id=a.active_release_id AND c.revision=(SELECT max(x.revision) FROM application_publication_contracts x
          WHERE x.tenant_id=a.tenant_id AND x.application_id=a.application_id)
          AND NOT EXISTS (SELECT FROM application_audience_closures cl
            JOIN application_publication_contracts signed USING(tenant_id,contract_id)
            WHERE cl.tenant_id=c.tenant_id AND signed.application_id=c.application_id AND cl.through_revision>=c.revision)
          AND NOT EXISTS (SELECT FROM application_publication_decisions d WHERE d.tenant_id=c.tenant_id
            AND d.contract_id=c.contract_id AND d.outcome='request_changes')))
    ) c ON true
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE m.user_id=$2)>0 AS uploads,
        count(*) FILTER (WHERE m.user_id<>$2 AND ac.status='active')>0 AS other
      FROM tenant_memberships m JOIN accounts ac USING (tenant_id,user_id)
      LEFT JOIN dataset_access_grants g ON g.tenant_id=m.tenant_id AND g.user_id=m.user_id AND g.dataset_id=ds.dataset_id
      WHERE m.tenant_id=a.tenant_id AND (g.can_upload OR 'contributor'=ANY(${sourcePresetsSql("g")}) OR m.role IN ('owner','admin'))
        AND (ds.sensitivity<>'restricted' OR g.user_id IS NOT NULL)
    ) access
    WHERE a.tenant_id=$1 AND (
      (a.status='active' AND ($2 IN (a.maintainer_user_id,c.submitted_by_user_id) OR offer.pending
        OR c.reviews OR (c.reads AND NOT c.source_withdrawn) OR access.uploads))
      OR (a.status<>'active' AND NOT c.pending AND c.reads AND NOT c.source_withdrawn AND EXISTS (
        SELECT FROM grants g JOIN application_publications p USING (tenant_id,application_id,contract_id)
        WHERE g.tenant_id=a.tenant_id AND g.application_id=a.application_id AND g.visible AND ${notWithdrawnSql}
      )))
    ORDER BY a.application_id,c.revision ${commit ? "FOR UPDATE OF a" : ""}`, [tenantId,userId,null]);
  // Count eligible people, including overlapping seats, under the same
  // rules as delivery. Bind the result to the departure confirmation.
  const teams = await teamReadersByContract(client, tenantId, publications.rows
    .filter(r => r.reads && r.team && !r.historyOnly && !r.source_withdrawn && !r.retired && !r.pendingReview).map(r => r.contract_id));
  for (const report of publications.rows) {
    if (!report.reads || report.historyOnly || report.source_withdrawn || report.retired || report.pendingReview) continue;
    report.readerImpact = !report.team ? "named"
      : teams.get(report.contract_id)?.some(id => id !== userId) ? "team_remaining"
      : report.open ? "open_empty" : "team_empty";
  }
  const activity = await client.query(`
    SELECT 'job' AS kind,job_id AS id,xmin::text AS version FROM scheduled_jobs WHERE tenant_id=$1 AND user_id=$2
    UNION ALL SELECT 'review',approval_id,xmin::text FROM approvals WHERE tenant_id=$1 AND user_id=$2 AND status='pending'
    UNION ALL SELECT 'review',release_id,xmin::text FROM application_releases
      WHERE tenant_id=$1 AND submitted_by_user_id=$2 AND status='pending_approval'
    UNION ALL SELECT 'review',submission_id::text,xmin::text FROM organization_skill_submissions
      WHERE tenant_id=$1 AND author_user_id=$2 AND status IN ('pending','changes_requested')
    UNION ALL SELECT 'invitation',invitation_id,xmin::text FROM invitations WHERE tenant_id=$1 AND issuer_id=$2 AND token_hash IS NOT NULL
    UNION ALL SELECT 'team',t.name || ' · ' || CASE WHEN ta.pending THEN 'pending member' ELSE ta.duty END,ta.xmin::text
      FROM team_assignments ta JOIN teams t USING (tenant_id,team_id) WHERE ta.tenant_id=$1 AND ta.user_id=$2
    UNION ALL SELECT 'team','Personal · ' || unnest(work_presets),xmin::text
      FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2
    UNION ALL SELECT 'connection','GitHub',xmin::text FROM user_github_connections WHERE tenant_id=$1 AND user_id=$2
    UNION ALL SELECT 'connection','Microsoft',xmin::text FROM user_microsoft_connections WHERE tenant_id=$1 AND user_id=$2
    UNION ALL SELECT 'connection','Notion',xmin::text FROM user_notion_connections WHERE tenant_id=$1 AND user_id=$2
    UNION ALL SELECT 'connection','Jira',xmin::text FROM user_jira_connections WHERE tenant_id=$1 AND user_id=$2
    UNION ALL SELECT 'connection','MCP '||server_id,xmin::text FROM member_mcp_credentials
      WHERE tenant_id=$1 AND user_id=$2 AND secret_encrypted IS NOT NULL ORDER BY 1,2,3`, args);
  const ids = (kind: string) => activity.rows.filter(r => r.kind === kind).map(r => r.id);
  const revision = createHash("sha256").update(JSON.stringify([tenantId, userId, members.rows,
    projects.rows, shares.rows, datasets.rows, applications.rows, inputs, dependencies, grants, publications.rows, activity.rows])).digest("hex");
  const impact = publications.rows.map(({ name,revision,scheduled,retired,historyOnly,source_withdrawn,maintains,submitted,reviews,reads,readerImpact,uploads,otherUploader,pendingHandover,pendingReview }) =>
    ({ name,revision,scheduled,...(historyOnly && { historyOnly: true }),...(source_withdrawn && { sourceWithdrawn: true }),...(retired && { retired: true }),maintains,submitted,reviews,reads,readerImpact,uploads,otherUploader,pendingHandover,pendingReview }));
  return { revision, resources, candidates, ...(ids("team").length ? { teamAssignments: ids("team") } : {}), ...(impact.length ? { publications: impact } : {}), role: target.role, status: target.status, platform: target.platform,
    testAccess: target.testAccess, jobs: ids("job").length, reviews: ids("review").length,
    connections: ids("connection"), invitations: ids("invitation").length };
}

export async function handOver(client: PoolClient, tenantId: string, actor: string, actorRole: string,
  inventory: Departure, request: ArchiveRequest) {
  const required = inventory.resources.filter(r => r.needsSuccessor);
  if (request.revision !== inventory.revision || request.successors.length !== required.length) return false;
  // Validate the whole plan before the first write. A restricted dataset
  // permits only the organization's owner to recover its last assignment.
  for (const resource of required) {
    const pick = request.successors.find(s => s.kind === resource.kind && s.id === resource.id);
    const candidate = inventory.candidates.find(c => c.userId === pick?.userId);
    if (!candidate || (resource.restricted && actorRole !== "owner")) return false;
    if (resource.kind === "application") {
      const maintainer = resource.maintainers?.find(m => m.userId === candidate.userId);
      if (!maintainer || !maintainer.requiredTransfers.every(id =>
        request.successors.some(s => s.kind === "dataset" && s.id === id && s.userId === candidate.userId))) return false;
    }
  }
  for (const { kind, id, userId } of request.successors) {
    if (kind === "project") {
      await client.query(`INSERT INTO project_memberships(tenant_id,project_id,user_id,role) VALUES ($1,$2,$3,'owner')
        ON CONFLICT (tenant_id,project_id,user_id) DO UPDATE SET role='owner',updated_at=now()`, [tenantId,id,userId]);
    } else if (kind === "dataset") {
      await client.query(`INSERT INTO dataset_access_grants(tenant_id,dataset_id,user_id,role,granted_by_user_id)
        VALUES ($1,$2,$3,'data_owner',$4) ON CONFLICT (tenant_id,dataset_id,user_id)
        DO UPDATE SET role='data_owner',granted_by_user_id=$4,updated_at=now()`, [tenantId,id,userId,actor]);
    } else {
      await client.query(`UPDATE applications SET maintainer_user_id=$3,updated_at=now()
        WHERE tenant_id=$1 AND application_id=$2`, [tenantId,id,userId]);
    }
  }
  return true;
}

export async function cancelPendingReviews(client: PoolClient, tenantId: string, userId: string) {
  const args = [tenantId,userId];
  await client.query(`UPDATE approvals SET status='expired',resolved_at=now(),updated_at=now()
    WHERE tenant_id=$1 AND user_id=$2 AND status='pending'`, args);
  await client.query(`UPDATE application_releases SET status='rejected',approval_note='Submitter archived'
    WHERE tenant_id=$1 AND submitted_by_user_id=$2 AND status='pending_approval'`, args);
  await client.query(`WITH withdrawn AS (
    UPDATE organization_skill_submissions SET status='withdrawn',version=version+1,updated_at=now()
    WHERE tenant_id=$1 AND author_user_id=$2 AND status IN ('pending','changes_requested')
    RETURNING tenant_id,submission_id,latest_attempt)
    UPDATE organization_skill_submission_attempts a SET status='withdrawn',decided_at=now()
      FROM withdrawn w WHERE a.tenant_id=w.tenant_id AND a.submission_id=w.submission_id AND a.attempt=w.latest_attempt`, args);
}
