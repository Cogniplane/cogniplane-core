import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { ProjectAudience, ShareChange, ShareRequestSchema } from "@cogniplane/shared-types";
import type { z } from "zod";
import { withTenantScope, type Pool } from "../lib/db.js";
import { liveActor, manager } from "./applications/work-access.js";
import {
  ProjectAccessError,
  teamTreeSql,
  projectRoleSql,
  requireProjectAccess,
  type ProjectActor
} from "./project-access.js";
import { AuditEventStore } from "./audit-event-store.js";

type Actor = ProjectActor & { securityVersion?: number };
function stale(): never {
  throw new ProjectAccessError("access_changed", "Access changed. Check the audience again.", 409);
}
function invalid(): never {
  throw new ProjectAccessError("invalid_share", "Choose an eligible person, role and future end date.", 400);
}
async function audience(db: PoolClient, actor: Actor, write: boolean): Promise<ProjectAudience> {
  const { tenantId, projectId, userId } = actor;
  const viewer = await liveActor(db, tenantId, userId, actor.securityVersion, !write);
  const current = await requireProjectAccess(db, actor, "owner", { lock: write });
  const { rows: people } = await db.query<ProjectAudience["people"][number]>(
    `SELECT m.user_id AS id,
    COALESCE(NULLIF(u.display_name,'')||' · '||u.email,u.email,u.display_name,m.user_id) AS name,
    d.role AS direct,${projectRoleSql("p", "m.user_id")} AS effective
    FROM tenant_memberships m JOIN accounts a USING(tenant_id,user_id) JOIN users u USING(user_id)
    JOIN projects p ON p.tenant_id=m.tenant_id AND p.project_id=$2
    LEFT JOIN project_memberships d ON d.tenant_id=m.tenant_id AND d.project_id=p.project_id AND d.user_id=m.user_id
    WHERE m.tenant_id=$1 AND a.status='active' ORDER BY name,m.user_id`,
    [tenantId, projectId]
  );
  const { rows: teams } = await db.query<ProjectAudience["teams"][number]>(
    `SELECT t.team_id AS id,t.name,
    ARRAY(SELECT ta.user_id FROM team_assignments ta WHERE ta.tenant_id=t.tenant_id AND ta.team_id=t.team_id
      AND ta.duty='member' AND NOT ta.pending ORDER BY ta.user_id) AS members,
    ARRAY(SELECT DISTINCT ta.user_id FROM team_assignments ta WHERE ta.tenant_id=t.tenant_id AND ta.duty='member'
      AND NOT ta.pending AND ta.team_id IN (${teamTreeSql("t.tenant_id", "t.team_id")}) ORDER BY ta.user_id) AS descendants
    FROM teams t WHERE t.tenant_id=$1 ORDER BY t.name,t.team_id`,
    [tenantId]
  );
  const { rows: shares } = await db.query<ProjectAudience["shares"][number]>(
    `SELECT share_id AS id,user_id AS "userId",team_id AS "teamId",include_children AS recursive,
    CASE WHEN expires_at<=clock_timestamp() AND state IN ('pending','granted') THEN 'expired' ELSE state END AS state,
    role,expires_at AS until,reason FROM project_shares WHERE tenant_id=$1 AND project_id=$2 ORDER BY created_at DESC,share_id`,
    [tenantId, projectId]
  );
  const canInvite =
    manager(viewer.role) ||
    !!(
      await db.query("SELECT FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2 AND can_invite", [
        tenantId,
        userId
      ])
    ).rowCount;
  const offers = canInvite
    ? (
        await db.query(
          `SELECT invitation_id AS "invitationId",revision,email,expires_at FROM invitations
     WHERE tenant_id=$1 AND project_id=$2 AND issuer_id=$3 AND token_hash IS NOT NULL ORDER BY invitation_id`,
          [tenantId, projectId, userId]
        )
      ).rows
    : [];
  const data = {
    canInvite,
    invitations: offers.map(({ expires_at, ...item }) => ({ ...item, expiresAt: expires_at.toISOString() })),
    people,
    teams,
    shares: shares.map((s) => ({ ...s, until: s.until ? new Date(s.until).toISOString() : null })),
    organization: current.visibility === "organization" ? current.organizationRole : null
  };
  return {
    ...data,
    version: createHash("sha256")
      .update(JSON.stringify([actor, current, data]))
      .digest("hex")
  };
}

async function record(db: PoolClient, actor: Actor, id: string, change: string, role?: string, until?: string | null) {
  await AuditEventStore.createInTransaction(db, {
    tenantId: actor.tenantId,
    userId: actor.userId,
    sessionId: null,
    type: "project_sharing_changed",
    payload: { projectId: actor.projectId, id, change, role, until }
  });
  return { id };
}

export class SharingStore {
  constructor(private readonly pool: Pool) {}
  audience(actor: Actor) {
    return withTenantScope(this.pool, actor.tenantId, (db) => audience(db, actor, false));
  }
  request(actor: Actor, input: z.infer<typeof ShareRequestSchema>) {
    return withTenantScope(this.pool, actor.tenantId, async (db) => {
      const { tenantId, projectId, userId } = actor;
      await liveActor(db, tenantId, userId, actor.securityVersion);
      if ("withdraw" in input) {
        const result = await db.query(
          `UPDATE project_shares SET state='withdrawn',changed_at=clock_timestamp()
           WHERE tenant_id=$1 AND project_id=$2 AND user_id=$3 AND share_id=$4
             AND state='pending' AND (expires_at IS NULL OR expires_at>clock_timestamp())`,
          [tenantId, projectId, userId, input.withdraw]
        );
        if (!result.rowCount) stale();
        return record(db, actor, input.withdraw, "withdraw");
      }
      await requireProjectAccess(db, actor, "viewer", { lock: true, active: true });
      if (input.until && Date.parse(input.until) <= Date.now()) invalid();
      await db.query(
        `UPDATE project_shares SET state='revoked' WHERE tenant_id=$1 AND project_id=$2 AND user_id=$3
        AND state='pending' AND expires_at<=clock_timestamp()`,
        [tenantId, projectId, userId]
      );
      const id = randomUUID();
      const result = await db.query(
        `INSERT INTO project_shares(tenant_id,project_id,user_id,share_id,state,role,expires_at,reason)
        VALUES($1,$2,$3,$4,'pending',$5,$6,$7) ON CONFLICT DO NOTHING`,
        [tenantId, projectId, userId, id, input.role, input.until, input.reason]
      );
      if (!result.rowCount)
        throw new ProjectAccessError("request_pending", "Review your pending request in Inbox.", 409);
      return record(db, actor, id, "request", input.role, input.until);
    });
  }
  change(actor: Actor, version: string, change: ShareChange) {
    return withTenantScope(this.pool, actor.tenantId, async (db) => {
      const { tenantId, projectId, userId } = actor;
      const view = await audience(db, actor, true);
      if (view.version !== version) stale();
      if (change.kind !== "revoke" && change.kind !== "decline")
        await requireProjectAccess(db, actor, "owner", { active: true });
      const person = (id: string | null) => view.people.some((p) => p.id === id);
      if ("until" in change && change.until && Date.parse(change.until) <= Date.now()) invalid();
      if (change.kind === "grant") {
        if (change.target === "person" ? !person(change.id) : !view.teams.some((t) => t.id === change.id)) invalid();
        if (change.recursive && change.target !== "team") invalid();
        const id = randomUUID();
        await db.query(
          `INSERT INTO project_shares(tenant_id,project_id,share_id,user_id,team_id,role,state,expires_at,reason,include_children)
          VALUES($1,$2,$3,$4,$5,$6,'granted',$7,$8,$9)`,
          [
            tenantId,
            projectId,
            id,
            change.target === "person" ? change.id : null,
            change.target === "team" ? change.id : null,
            change.role,
            change.until,
            change.message || null,
            change.recursive ?? false
          ]
        );
        return record(db, actor, id, "grant", change.role, change.until);
      }
      if (change.kind === "transfer") {
        if (!person(change.id) || change.id === userId) invalid();
        await db.query(
          `INSERT INTO project_memberships(tenant_id,project_id,user_id,role) VALUES($1,$2,$3,'owner')
          ON CONFLICT(tenant_id,project_id,user_id) DO UPDATE SET role='owner',updated_at=now()`,
          [tenantId, projectId, change.id]
        );
        await db.query(
          "UPDATE project_memberships SET role='editor',updated_at=now() WHERE tenant_id=$1 AND project_id=$2 AND user_id=$3",
          [tenantId, projectId, userId]
        );
        return record(db, actor, change.id, "transfer", "owner");
      }
      const share = view.shares.find((s) => s.id === change.id);
      if (!share || share.state !== (change.kind === "revoke" ? "granted" : "pending")) stale();
      if (change.kind === "approve") {
        if (
          !person(share.userId) ||
          share.userId === userId ||
          (share.role === "viewer" && change.role !== "viewer") ||
          (share.until && (!change.until || Date.parse(change.until) > Date.parse(share.until)))
        )
          invalid();
        const result = await db.query(
          `UPDATE project_shares SET state='granted',changed_at=clock_timestamp(),role=$4,expires_at=$5 WHERE tenant_id=$1 AND project_id=$2
          AND share_id=$3 AND ($5::timestamptz IS NULL OR $5>clock_timestamp())`,
          [tenantId, projectId, share.id, change.role, change.until]
        );
        if (!result.rowCount) stale();
        return record(db, actor, share.id, "approve", change.role, change.until);
      }
      await db.query(
        "UPDATE project_shares SET state=$4,changed_at=clock_timestamp() WHERE tenant_id=$1 AND project_id=$2 AND share_id=$3",
        [tenantId, projectId, change.id, change.kind === "revoke" ? "revoked" : "declined"]
      );
      return record(db, actor, change.id, change.kind);
    });
  }
}
