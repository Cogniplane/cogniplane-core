import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { TeamChange, TeamDirectory, TeamPreview, WorkAccess, WorkPreset } from "@cogniplane/shared-types";
import { withTenantScope } from "../lib/db.js";
import { projectRoleSql, teamTreeSql } from "./project-access.js";
import { roleDecisions } from "@cogniplane/shared-types";
import { AuditEventStore } from "./audit-event-store.js";
import { removeDepartedSeats } from "./applications/publication-audience.js";
import { deliveryContract } from "./applications/publication-review.js";
import { teamReportLosses, continuingRoster } from "./applications/publication-delivery.js";
import { applicationAccess, datasetAccess, liveActor, manager } from "./applications/work-access.js";

type Actor = { userId: string; securityVersion?: number };
type Team = TeamDirectory["teams"][number];
type Seat = Team["assignments"][number] & { teamId: string; version: string };
type Person = TeamDirectory["people"][number] & { role: string; version: string };

export class TeamError extends Error {
  constructor(
    readonly status: 403 | 409,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

function denied(): never {
  throw new TeamError(403, "team_forbidden", "You cannot make this team change.");
}
function stale(): never {
  throw new TeamError(409, "team_changed", "Access changed. Review the current assignments and try again.");
}

function diff(before: WorkAccess, after: WorkAccess, name: string | null) {
  const previous = before.decisions.map((d) => d.action);
  const next = after.decisions.map((d) => d.action);
  return {
    name,
    kind: before.resource.kind,
    gained: next.filter((a) => !previous.includes(a)),
    lost: previous.filter((a) => !next.includes(a)),
    retained: previous.filter((a) => next.includes(a))
  };
}

// Resolve the same grants and authoring decisions as a live operation.
// A manager without source access gets the effect but no restricted names or IDs.
async function impact(
  client: PoolClient,
  tenantId: string,
  actorId: string,
  admin: boolean,
  person: Person,
  before: WorkPreset[],
  after: WorkPreset[]
) {
  const { rows } = await client.query(
    `SELECT d.tenant_id,d.dataset_id,d.name,d.sensitivity,d.source_kind,g.role AS grant_role,
       g.can_upload,g.can_build,g.can_submit,g.xmin::text AS grant_version,
       (d.sensitivity <> 'restricted' OR viewer.user_id IS NOT NULL) AS visible,
       a.application_id,a.name AS application_name,a.builder_user_id,a.builder_dataset_id,a.maintainer_user_id
     FROM dataset_access_grants g JOIN datasets d USING (tenant_id,dataset_id)
     LEFT JOIN dataset_access_grants viewer ON viewer.tenant_id=d.tenant_id
       AND viewer.dataset_id=d.dataset_id AND viewer.user_id=$3
     LEFT JOIN applications a ON a.tenant_id=d.tenant_id AND a.builder_dataset_id=d.dataset_id
       AND a.builder_user_id=g.user_id
     WHERE g.tenant_id=$1 AND g.user_id=$2 AND g.allow_presets AND d.source_kind='csv_upload'
     ORDER BY d.dataset_id,a.application_id`,
    [tenantId, person.userId, actorId]
  );
  const resources: TeamPreview["resources"] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const old = { ...row, work_presets: before };
    const next = { ...row, work_presets: after };
    if (!seen.has(row.dataset_id)) {
      seen.add(row.dataset_id);
      resources.push(
        diff(datasetAccess(old, person.role), datasetAccess(next, person.role), row.visible ? row.name : null)
      );
    }
    if (row.application_id) {
      const visible = row.visible && (admin || row.maintainer_user_id === actorId);
      resources.push(
        diff(applicationAccess(old, person), applicationAccess(next, person), visible ? row.application_name : null)
      );
    }
  }
  return { resources, rows };
}

// Capture effective roles through the same evaluator as live project reads.
// Hidden project names stay out of delegated previews.
async function projectImpact(
  client: PoolClient,
  tenantId: string,
  teamId: string,
  userId: string | null,
  viewer: string
) {
  return (
    await client.query(
      `SELECT p.project_id,m.user_id,coalesce(u.email,u.display_name,m.user_id) AS person,
    CASE WHEN ${projectRoleSql("p", "$4")} IS NOT NULL THEN p.name END AS name,
    ${projectRoleSql("p", "m.user_id")} AS role,p.archived_at IS NOT NULL AS archived
    FROM projects p JOIN tenant_memberships m USING(tenant_id) JOIN users u ON u.user_id=m.user_id
    WHERE p.tenant_id=$1 AND ($3::text IS NOT NULL AND m.user_id=$3 OR $3 IS NULL AND EXISTS(
      SELECT FROM team_assignments ta WHERE ta.tenant_id=$1 AND ta.user_id=m.user_id AND ta.duty='member' AND NOT ta.pending
        AND ta.team_id IN (${teamTreeSql("$1", "$2")})))
    AND EXISTS(SELECT FROM project_shares ps WHERE ps.tenant_id=$1 AND ps.project_id=p.project_id AND ps.team_id IS NOT NULL
      AND ps.state='granted' AND (ps.expires_at IS NULL OR ps.expires_at>clock_timestamp()))
    ORDER BY p.project_id,m.user_id`,
      [tenantId, teamId, userId, viewer]
    )
  ).rows;
}
export class TeamStore {
  constructor(private readonly db: Pool, private readonly coolingOffMs = 86_400_000) {}

  async directory(tenantId: string, actor: Actor): Promise<TeamDirectory> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const viewer = await liveActor(client, tenantId, actor.userId, actor.securityVersion, true);
      const admin = manager(viewer.role);
      const { rows: mine } = await client.query<TeamDirectory["mine"][number]>(
        `SELECT t.name AS team,t.preset,ta.pending FROM team_assignments ta JOIN teams t USING (tenant_id,team_id)
         WHERE ta.tenant_id=$1 AND ta.user_id=$2 AND ta.duty='member'
         UNION ALL SELECT NULL,unnest(work_presets),false FROM tenant_memberships
           WHERE tenant_id=$1 AND user_id=$2 ORDER BY team,preset`,
        [tenantId, actor.userId]
      );
      const { rows: teams } = await client.query<Team>(
        `SELECT t.team_id AS "teamId",t.name,t.preset,CASE WHEN $2 THEN t.parent_id END AS "parentId" FROM teams t
         WHERE t.tenant_id=$1 AND ($2 OR EXISTS (
           SELECT FROM team_assignments ta WHERE ta.tenant_id=t.tenant_id AND ta.team_id=t.team_id
           AND ta.user_id=$3 AND ta.duty='manager'))
         ORDER BY lower(t.name),t.team_id`,
        [tenantId, admin, actor.userId]
      );
      if (!admin && !teams.length) return { admin, mine, teams: [], people: [] };
      const { rows: seats } = await client.query<Omit<Seat,"needsRenewal"> & {needsRenewal:boolean}>(
        `SELECT team_id AS "teamId",user_id AS "userId",duty,pending,
         (duty='member' AND NOT pending AND a.status='active' AND report_epoch<>a.audience_epoch) AS "needsRenewal"
         FROM team_assignments JOIN accounts a USING(tenant_id,user_id)
         WHERE tenant_id=$1 AND team_id=ANY($2::text[]) ORDER BY team_id,duty,user_id`,
        [tenantId, teams.map((t) => t.teamId)]
      );
      const { rows: people } = await client.query<TeamDirectory["people"][number]>(
        `SELECT m.user_id AS "userId",COALESCE(NULLIF(u.display_name,'') || ' · ' || u.email,u.email,u.display_name,m.user_id) AS name,
           a.status='active' AS active,($2 AND m.can_invite) AS "canInvite",CASE WHEN $2 THEN m.work_presets ELSE '{}' END AS presets
         FROM tenant_memberships m JOIN accounts a USING (tenant_id,user_id) JOIN users u USING (user_id)
         WHERE m.tenant_id=$1 AND ($2 OR a.status='active' OR m.user_id=ANY($3::text[]))
         ORDER BY lower(COALESCE(u.display_name,u.email)),m.user_id`,
        [tenantId, admin, seats.map((s) => s.userId)]
      );
      const byId = new Map(teams.map((t) => [t.teamId, { ...t, assignments: [] as Team["assignments"] }]));
      for (const { teamId, userId, duty, pending,needsRenewal } of seats)
        byId.get(teamId)!.assignments.push({ userId, duty, pending,...(needsRenewal && {needsRenewal:true as const}) });
      const connections = (
        await client.query(
          `SELECT s.server_id AS id,s.server_name AS name,s.version::int AS version,s.managing_team_id AS "teamId",
        EXISTS(SELECT FROM team_assignments ta WHERE ta.tenant_id=$1 AND ta.team_id=s.managing_team_id AND ta.user_id=$2 AND ta.duty='manager') AS "canRotate"
        FROM admin_mcp_servers s WHERE s.tenant_id=$1 AND s.credential_scope='organization' AND s.upstream_auth_type<>'none' AND
        ($3 OR s.managing_team_id=ANY($4::text[])) ORDER BY s.server_name`,
          [tenantId, actor.userId, viewer.role === "owner", teams.map((t) => t.teamId)]
        )
      ).rows;
      return { admin, connections, owner: viewer.role === "owner", mine, people, teams: [...byId.values()] };
    });
  }

  preview(tenantId: string, actor: Actor, change: TeamChange) {
    return this.evaluate(tenantId, actor, change);
  }

  commit(tenantId: string, actor: Actor, change: TeamChange, version: string) {
    return this.evaluate(tenantId, actor, change, version);
  }

  private evaluate(tenantId: string, actor: Actor, change: TeamChange, version?: string): Promise<TeamPreview> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const viewer = await liveActor(client, tenantId, actor.userId, actor.securityVersion, version === undefined);
      const admin = manager(viewer.role);
      if (!admin && (change.kind !== "roster" || change.duty !== "member" || change.action === "approve")) denied();
      let teamId = "teamId" in change ? change.teamId : null;
      const team = teamId
        ? (
            await client.query<{ name: string; preset: WorkPreset; version: string; manages: boolean; empty: boolean }>(
              `SELECT name,preset,t.xmin::text AS version,
          EXISTS(SELECT FROM team_assignments WHERE tenant_id=$1 AND team_id=$2 AND user_id=$3 AND duty='manager') AS manages,
          NOT EXISTS(SELECT FROM team_assignments WHERE tenant_id=$1 AND team_id=$2)
          AND NOT EXISTS(SELECT FROM teams WHERE tenant_id=$1 AND parent_id=$2)
          AND NOT EXISTS(SELECT FROM admin_mcp_servers WHERE tenant_id=$1 AND managing_team_id=$2)
          AND NOT EXISTS(SELECT FROM project_shares WHERE tenant_id=$1 AND team_id=$2 AND state='granted' AND (expires_at IS NULL OR expires_at>clock_timestamp())) AS empty
         FROM teams t WHERE tenant_id=$1 AND team_id=$2`,
              [tenantId, teamId, actor.userId]
            )
          ).rows[0]
        : null;
      if (teamId && (!team || (!admin && !team.manages))) denied();
      if (change.kind === "delete" && !team?.empty)
        throw new TeamError(
          409,
          "team_in_use",
          "Remove assignments, child teams, managed connections and active project grants first."
        );
      if (
        change.kind === "create" &&
        (await client.query("SELECT FROM teams WHERE tenant_id=$1 AND lower(name)=lower($2)", [tenantId, change.name]))
          .rowCount
      )
        throw new TeamError(409, "team_name_taken", "This team name is already in use.");
      const preset =
        change.kind === "invite" || change.kind === "connection"
          ? "consumer"
          : "preset" in change
            ? change.preset
            : team!.preset;
      const affected =
        change.kind === "roster" && change.duty === "member"
          ? (
              await client.query(
                `SELECT share_id,project_id,role FROM project_shares ps WHERE tenant_id=$1 AND $2 IN (${teamTreeSql("$1", "ps.team_id", "ps.include_children")}) AND state='granted'
         AND (expires_at IS NULL OR expires_at>clock_timestamp()) ORDER BY share_id`,
                [tenantId, teamId]
              )
            ).rows
          : [];
      let pending =
        !admin && change.kind === "roster" && change.action === "add" && (preset !== "consumer" || affected.length > 0);
      let impactedProjects: string[] = [];
      const preview: TeamPreview = {
        version: "",
        pending,
        preset,
        person: null,
        team: change.kind === "create" ? change.name : (team?.name ?? null),
        retainedBy: [],
        resources: []
      };
      const historyChanges: { contractId: string; userId: string; action: "gained" | "lost"; historyOnly?: true }[] = [];
      const admissions = new Map<string, string>();
      async function checkAdmissions(lock: boolean, coolingOffMs: number) {
        for (const [contractId, applicationId] of admissions) {
          if (!await deliveryContract(client, tenantId, applicationId, contractId, coolingOffMs, lock))
            throw new TeamError(409, "team_report_stale", "A continuing report needs a new review before adding readers.");
        }
      }
      const evidence: unknown[] = [tenantId, viewer, change, team, affected];
      if (change.kind === "roster" && change.duty === "manager") {
        const managed = (
          await client.query(
            "SELECT server_id,server_name,version FROM admin_mcp_servers WHERE tenant_id=$1 AND managing_team_id=$2 ORDER BY server_id",
            [tenantId, teamId]
          )
        ).rows;
        if (managed.length && viewer.role !== "owner" && change.action === "add") denied();
        evidence.push(managed);
        for (const server of managed)
          preview.resources.push({
            name: server.server_name,
            kind: "connection",
            gained: change.action === "add" ? ["manage"] : [],
            lost: change.action === "remove" ? ["manage"] : [],
            retained: []
          });
      }
      if (change.kind === "connection") {
        if (viewer.role !== "owner") denied();
        const server = (
          await client.query(
            `SELECT server_name,version,managing_team_id FROM admin_mcp_servers
          WHERE tenant_id=$1 AND server_id=$2 AND credential_scope='organization' AND upstream_auth_type<>'none' FOR UPDATE`,
            [tenantId, change.serverId]
          )
        ).rows[0];
        if (!server) denied();
        preview.person = server.server_name;
        const managers = (
          await client.query(
            `
          SELECT ta.user_id, coalesce(u.email,u.display_name,ta.user_id) AS name, a.status,
            bool_or(ta.team_id=$2) AS previous, bool_or(ta.team_id=$3) AS selected
          FROM team_assignments ta JOIN accounts a USING(tenant_id,user_id) JOIN users u USING(user_id)
          WHERE ta.tenant_id=$1 AND ta.duty='manager' AND ta.team_id IN ($2,$3)
          GROUP BY ta.user_id,u.email,u.display_name,a.status ORDER BY ta.user_id`,
            [tenantId, server.managing_team_id, teamId]
          )
        ).rows;
        evidence.push(server, managers);
        for (const person of managers)
          preview.resources.push({
            kind: "connection",
            name: person.name + (person.status === "active" ? "" : " (inactive)"),
            gained: person.selected && !person.previous ? ["manage"] : [],
            lost: person.previous && !person.selected ? ["manage"] : [],
            retained: person.selected && person.previous ? ["manage"] : []
          });
      }
      if (change.kind === "invite") {
        if (viewer.role !== "owner") denied();
        const person = (
          await client.query(
            `SELECT m.user_id,coalesce(u.email,u.display_name,m.user_id) AS name,m.can_invite,m.xmin::text AS version
          FROM tenant_memberships m JOIN accounts a USING(tenant_id,user_id) JOIN users u USING(user_id)
          WHERE m.tenant_id=$1 AND m.user_id=$2 AND m.role='member' AND (a.status='active' OR $3)`,
            [tenantId, change.userId, change.action === "remove"]
          )
        ).rows[0];
        if (!person || person.can_invite === (change.action === "add")) stale();
        preview.person = person.name;
        evidence.push(person);
      }
      if (change.kind === "roster" || change.kind === "personal") {
        const { userId, action } = change;
        const person = (
          await client.query<Person>(
            `SELECT m.user_id AS "userId",m.role,m.work_presets AS presets,a.status='active' AS active,
              a.audience_epoch AS "audienceEpoch",
              COALESCE(NULLIF(u.display_name,'') || ' · ' || u.email,u.email,u.display_name,m.user_id) AS name,m.xmin::text AS version
           FROM tenant_memberships m JOIN accounts a USING (tenant_id,user_id) JOIN users u USING (user_id)
           WHERE m.tenant_id=$1 AND m.user_id=$2 FOR SHARE OF a`,
            [tenantId, userId]
          )
        ).rows[0];
        if (!person || (!person.active && action !== "remove")) denied();
        preview.person = person.name;
        const { rows: seats } = await client.query<Seat & { preset: WorkPreset; name: string }>(
          `SELECT ta.team_id AS "teamId",ta.duty,ta.pending,ta.xmin::text AS version,t.name,t.preset
           FROM team_assignments ta JOIN teams t USING (tenant_id,team_id)
           WHERE ta.tenant_id=$1 AND ta.user_id=$2 ORDER BY ta.team_id,ta.duty`,
          [tenantId, userId]
        );
        evidence.push(person, seats);
        const seat = change.kind === "roster" ? seats.find((s) => s.teamId === teamId && s.duty === change.duty) : null;
        const exists = change.kind === "personal" ? person.presets.includes(preset) : !!seat;
        if (action === "add" ? exists : !exists || (action === "approve" && !seat?.pending)) stale();
        if (change.kind === "roster" && change.duty === "member" && action === "remove" && !seat?.pending) {
          const losses = await teamReportLosses(client, tenantId, userId, change.teamId);
          const current = losses.filter((r) => r.current).length;
          if (current) preview.reportsLost = current;
          if (losses.length > current) preview.reportHistoriesLost = losses.length - current;
          evidence.push(losses);
        }
        if (change.kind === "personal" || (change.duty === "member" && !(seat?.pending && action === "remove"))) {
          const active = seats.filter((s) => !s.pending && s.duty === "member");
          const before = [...person.presets, ...active.map((s) => s.preset)];
          const keep = active.filter((s) => s !== seat);
          const direct = person.presets.filter((p) => change.kind !== "personal" || p !== preset);
          const after = [...direct, ...keep.map((s) => s.preset)];
          if (action !== "remove") after.push(preset);
          if (direct.includes(preset)) preview.retainedBy.push("Personal assignment");
          for (const s of keep.filter((s) => s.preset === preset))
            preview.retainedBy.push(admin ? s.name : "Another team");
          if (preset !== "consumer" && person.active) {
            const effect = await impact(client, tenantId, actor.userId, admin, person, before, after);
            preview.resources = effect.resources;
            evidence.push(effect.rows);
          }
        }
      }
      if (change.kind === "parent" || (change.kind === "roster" && change.duty === "member")) {
        if (change.kind === "parent") {
          const parent = change.parentId;
          if (
            parent &&
            !(
              await client.query(
                `SELECT FROM teams WHERE tenant_id=$1 AND team_id=$3 AND team_id NOT IN (${teamTreeSql("$1", "$2")})`,
                [tenantId, change.teamId, parent]
              )
            ).rowCount
          )
            denied();
          const tree = (
            await client.query("SELECT team_id,name,parent_id FROM teams WHERE tenant_id=$1 ORDER BY team_id", [
              tenantId
            ])
          ).rows;
          preview.person = tree.find((t) => t.team_id === parent)?.name ?? "No parent";
          evidence.push(tree);
        }
        const user = change.kind === "roster" ? change.userId : null;
        const snapshot = () => user && !affected.length ? [] : projectImpact(client, tenantId, change.teamId, user, actor.userId);
        const prior = await continuingRoster(client,tenantId);
        const before = await snapshot();
        await client.query("SAVEPOINT team_preview");
        if (change.kind === "parent")
          await client.query("UPDATE teams SET parent_id=$3 WHERE tenant_id=$1 AND team_id=$2", [
            tenantId,
            teamId,
            change.parentId
          ]);
        else if (change.action === "remove")
          await client.query(
            "DELETE FROM team_assignments WHERE tenant_id=$1 AND team_id=$2 AND user_id=$3 AND duty='member'",
            [tenantId, teamId, user]
          );
        else
          await client.query(
            `INSERT INTO team_assignments(tenant_id,team_id,user_id,duty,report_epoch) SELECT $1,$2,$3,'member',audience_epoch FROM accounts WHERE tenant_id=$1 AND user_id=$3
          ON CONFLICT(tenant_id,team_id,user_id,duty) DO UPDATE SET pending=false,report_epoch=excluded.report_epoch`,
            [tenantId, teamId, user]
          );
        const after = await snapshot();
        const future = await continuingRoster(client,tenantId);
        const changes = new Map<string,NonNullable<TeamPreview["continuing"]>[number]>();
        const key = (r:typeof prior[number])=>JSON.stringify([r.contract_id,r.user_id]);
        const previous = new Set(prior.map(key)), next = new Set(future.map(key));
        const counts = new Map<string,number>();
        for(const row of future) counts.set(row.contract_id,(counts.get(row.contract_id)??0)+1);
        for (const [rows,other,action] of [[prior,next,"lost"],[future,previous,"gained"]] as const) {
          for(const row of rows) if(!other.has(key(row))) {
            const entry=changes.get(row.user_id)??{person:row.person,gained:0,lost:0};
            historyChanges.push({contractId: row.contract_id, userId: row.user_id, action});
            if (action === "gained") admissions.set(row.contract_id, row.application_id);
            entry[action]++;
            changes.set(row.user_id,entry);
            if(action==="gained" && counts.get(row.contract_id)!>100)
              throw new TeamError(409,"team_report_limit","A continuing report would exceed 100 readers. Review its audience first.");
          }
        }
        // A second assignment can keep the latest approval while removal of
        // the original seat ends access to editions under a closed approval.
        const retained = new Map(future.map(row => [key(row), row]));
        for (const row of prior) {
          const remaining = retained.get(key(row));
          if (!remaining) continue;
          const lost = row.history.filter(id => !remaining.history.includes(id));
          if (!lost.length) continue;
          const entry = changes.get(row.user_id) ?? { person: row.person, gained: 0, lost: 0 };
          entry.historiesLost = (entry.historiesLost ?? 0) + 1;
          changes.set(row.user_id, entry);
          for (const contractId of lost)
            historyChanges.push({ contractId, userId: row.user_id, action: "lost", historyOnly: true });
          evidence.push(row, remaining);
        }
        // Check the prospective roster so a valid empty team can resume.
        // Commit checks the real seats below, outside this savepoint.
        if (version === undefined) await checkAdmissions(false, this.coolingOffMs);
        await client.query("ROLLBACK TO SAVEPOINT team_preview");
        if(changes.size) {
          preview.continuing=[...changes.values()];
          if (change.kind === "parent") {
            // The same people can rejoin the moved branch on new seats.
            // Bind their identities and suspension history to this preview.
            const seats = await client.query(
              `SELECT ta.user_id,ta.assignment_id,a.audience_epoch
               FROM team_assignments ta JOIN accounts a USING (tenant_id,user_id)
               WHERE ta.tenant_id=$1 AND ta.team_id IN (${teamTreeSql("$1","$2")})
                 AND ta.duty='member' AND NOT ta.pending AND ta.user_id=ANY($3::text[])
               ORDER BY ta.user_id,ta.assignment_id`,
              [tenantId, teamId, [...changes.keys()]]
            );
            evidence.push(seats.rows);
          }
          evidence.push(prior.filter(r=>!next.has(key(r))),future.filter(r=>!previous.has(key(r))));
          if(!admin && change.kind==="roster" && change.action==="add") pending=preview.pending=true;
        }
        evidence.push(before, after);
        if (version !== undefined) {
          impactedProjects = [...new Set<string>(before.map(s => s.project_id))];
          await client.query(
            "SELECT project_id FROM projects WHERE tenant_id=$1 AND project_id=ANY($2::text[]) ORDER BY project_id FOR UPDATE",
            [tenantId, impactedProjects]
          );
        }
        for (const [index, row] of before.entries()) {
          const next = after[index];
          if (!next || row.user_id !== next.user_id || row.project_id !== next.project_id) stale();
          if (!row.role && !next.role) continue;
          const access = (role: typeof row.role): WorkAccess => ({
            resource: { tenantId, kind: "project", id: row.project_id },
            decisions: role ? roleDecisions(role, row.archived, "team", "project") : []
          });
          preview.resources.push(
            diff(access(row.role), access(next.role), [row.name ?? "Shared project", row.person].join(" · "))
          );
        }
      }
      preview.version = createHash("sha256")
        .update(JSON.stringify([evidence, preview]))
        .digest("hex");
      if (version === undefined) return preview;
      if (version !== preview.version) stale();
      // Turn admission holds the same project locks. Fence expired access
      // before granting a new seat and lost access after the actual change.
      const fenceTurns = async () => {
        if (impactedProjects.length) await client.query(
          "SELECT public.fence_project_executions($1, id) FROM unnest($2::text[]) AS p(id)",
          [tenantId, impactedProjects]
        );
      };
      await fenceTurns();
      if (change.kind === "create") {
        teamId = randomUUID();
        await client.query("INSERT INTO teams (tenant_id,team_id,name,preset) VALUES ($1,$2,$3,$4)", [
          tenantId,
          teamId,
          change.name,
          preset
        ]);
      } else if (change.kind === "delete") {
        await client.query("DELETE FROM teams WHERE tenant_id=$1 AND team_id=$2", [tenantId, teamId]);
      } else if (change.kind === "parent") {
        await client.query("UPDATE teams SET parent_id=$3 WHERE tenant_id=$1 AND team_id=$2", [
          tenantId,
          teamId,
          change.parentId
        ]);
        await removeDepartedSeats(client, tenantId, change.teamId);
      } else if (change.kind === "connection") {
        await client.query(
          "UPDATE admin_mcp_servers SET managing_team_id=$3,version=version+1 WHERE tenant_id=$1 AND server_id=$2",
          [tenantId, change.serverId, teamId]
        );
      } else if (change.kind === "invite") {
        await client.query("UPDATE tenant_memberships SET can_invite=$3 WHERE tenant_id=$1 AND user_id=$2", [
          tenantId,
          change.userId,
          change.action === "add"
        ]);
        if (change.action === "remove")
          await client.query(
            "UPDATE invitations SET token_hash=NULL,revoked_at=now(),revision=revision+1 WHERE tenant_id=$1 AND issuer_id=$2 AND project_id IS NOT NULL AND token_hash IS NOT NULL",
            [tenantId, change.userId]
          );
      } else if (change.kind === "personal") {
        await client.query(
          `UPDATE tenant_memberships SET work_presets=CASE WHEN $3
          THEN array_append(work_presets,$4) ELSE array_remove(work_presets,$4) END
          WHERE tenant_id=$1 AND user_id=$2`,
          [tenantId, change.userId, change.action === "add", preset]
        );
      } else {
        const args = [tenantId, teamId, change.userId, change.duty];
        if (change.action === "add")
          await client.query(
            "INSERT INTO team_assignments (tenant_id,team_id,user_id,duty,pending,report_epoch) SELECT $1,$2,$3,$4,$5,audience_epoch FROM accounts WHERE tenant_id=$1 AND user_id=$3",
            [...args, pending]
          );
        else if (change.action === "approve")
          await client.query(
            "UPDATE team_assignments SET pending=false,report_epoch=(SELECT audience_epoch FROM accounts WHERE tenant_id=$1 AND user_id=$3) WHERE tenant_id=$1 AND team_id=$2 AND user_id=$3 AND duty=$4",
            args
          );
        else
          await client.query(
            "DELETE FROM team_assignments WHERE tenant_id=$1 AND team_id=$2 AND user_id=$3 AND duty=$4",
            args
          );
      }
      await fenceTurns();
      if (!pending) await checkAdmissions(true, this.coolingOffMs);
      await AuditEventStore.createInTransaction(client, {
        tenantId,
        userId: actor.userId,
        sessionId: null,
        type: "tenant.team_changed",
        payload: {
          teamId,
          preset,
          version,
          pending,
          ...(!pending && historyChanges.length ? { historyChanges } : {}),
          change: pending ? "request" : "action" in change ? change.action : change.kind,
          duty: change.kind === "roster" ? change.duty : change.kind,
          ...(change.kind === "parent"
            ? { parentId: change.parentId }
            : change.kind === "connection"
              ? { serverId: change.serverId }
              : {}),
          targetUserId: "userId" in change ? change.userId : null
        }
      });
      return preview;
    });
  }
}
