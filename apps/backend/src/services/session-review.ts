import { randomUUID } from "node:crypto";
import type { ReviewCommandSchema, RotateCredentialSchema } from "@cogniplane/shared-types";
import { withTenantScope, type Pool } from "../lib/db.js";
import { liveActor, manager } from "./applications/work-access.js";
import { AuditEventStore } from "./audit-event-store.js";
import type { McpServerStore } from "./mcp-server-store.js";
import type { MailOutbox } from "./mail/mail-outbox.js";
import { ProjectAccessError } from "./project-access.js";
import type { WorkActor } from "./work-store.js";

export function reviewSql(session: string, user: string) {
  return `(${reviewExpirySql(session, user)}) IS NOT NULL`;
}

export function reviewExpirySql(session: string, user: string) {
  return `SELECT max(review.expires_at) FROM session_reviews review JOIN accounts reviewer USING(tenant_id,user_id)
  JOIN tenant_memberships member USING(tenant_id,user_id)
  WHERE review.tenant_id=${session}.tenant_id AND review.session_id=${session}.session_id AND review.user_id=${user}
   AND reviewer.status='active' AND member.role IN ('admin','owner') AND reviewer.security_version=review.security_version
   AND review.state='approved' AND review.expires_at>clock_timestamp()`;
}

function denied(): never {
  throw new ProjectAccessError(
    "review_unavailable",
    "This operation is unavailable. Check your permissions and try again.",
    403
  );
}
export class SessionReview {
  constructor(private readonly db: Pool) {}
  list(tenantId: string, actor: WorkActor) {
    return withTenantScope(this.db, tenantId, async (db) => {
      const viewer = await liveActor(db, tenantId, actor.userId, actor.securityVersion, true);
      if (!manager(viewer.role)) denied();
      return (
        await db.query(
          `SELECT r.review_id AS id,r.session_id AS "sessionId",coalesce(u.email,u.display_name,r.user_id) AS who,
      r.user_id=$2 AS mine,r.purpose,r.state,r.expires_at AS until FROM session_reviews r JOIN users u USING(user_id)
      JOIN accounts a USING(tenant_id,user_id) JOIN tenant_memberships m USING(tenant_id,user_id)
      WHERE r.tenant_id=$1 AND r.expires_at>clock_timestamp() AND r.state IN ('pending','approved')
      AND a.status='active' AND a.security_version=r.security_version AND m.role IN ('owner','admin') ORDER BY r.expires_at`,
          [tenantId, actor.userId]
        )
      ).rows.map((r) => ({ ...r, until: r.until.toISOString() }));
    });
  }
  change(tenantId: string, actor: WorkActor, command: ReturnType<typeof ReviewCommandSchema.parse>) {
    return withTenantScope(this.db, tenantId, async (db) => {
      const { userId, securityVersion } = actor;
      const viewer = await liveActor(db, tenantId, userId, securityVersion);
      if (!manager(viewer.role) || securityVersion === undefined) denied();
      const id = "id" in command ? command.id : randomUUID();
      let state: string;
      if ("sessionId" in command) {
        const independent = (
          await db.query(
            `SELECT FROM tenant_memberships JOIN accounts USING(tenant_id,user_id)
        WHERE tenant_id=$1 AND user_id<>$2 AND role IN ('owner','admin') AND status='active'`,
            [tenantId, userId]
          )
        ).rowCount;
        state = independent ? "pending" : "approved";
        const inserted = await db.query(
          `INSERT INTO session_reviews(tenant_id,review_id,session_id,user_id,security_version,purpose,state)
        SELECT $1,$2,$3,$4,$5,$6,$7 FROM sessions s WHERE s.tenant_id=$1 AND s.session_id=$3 AND NOT EXISTS(
          SELECT FROM session_reviews WHERE tenant_id=$1 AND session_id=$3 AND user_id=$4 AND state IN ('pending','approved')
          AND security_version=$5 AND expires_at>clock_timestamp())`,
          [tenantId, id, command.sessionId, userId, securityVersion, command.purpose, state]
        );
        if (!inserted.rowCount) denied();
      } else {
        state = command.decision === "approve" ? "approved" : command.decision === "decline" ? "declined" : "closed";
        const updated = await db.query(
          `UPDATE session_reviews r SET state=$4 WHERE tenant_id=$1 AND review_id=$2 AND expires_at>clock_timestamp()
        AND ((state='pending' AND user_id<>$3 AND $4 IN ('approved','declined')) OR ($4='closed' AND state IN ('pending','approved')))
        AND EXISTS(SELECT FROM accounts a JOIN tenant_memberships m USING(tenant_id,user_id) WHERE a.user_id=r.user_id
          AND a.tenant_id=r.tenant_id AND a.status='active' AND a.security_version=r.security_version AND m.role IN ('owner','admin'))`,
          [tenantId, id, userId, state]
        );
        if (!updated.rowCount) denied();
      }
      await AuditEventStore.createInTransaction(db, {
        tenantId,
        userId,
        sessionId: null,
        type: "admin.session_review",
        payload: { id, state, ...command }
      });
      return { id };
    });
  }
}

export async function rotateCredential(
  servers: McpServerStore,
  mail: MailOutbox | null,
  tenantId: string,
  actor: WorkActor,
  input: ReturnType<typeof RotateCredentialSchema.parse>
) {
  return servers.withTransaction(tenantId, async (db) => {
    await liveActor(db, tenantId, actor.userId, actor.securityVersion);
    const { serverId, version, upstreamAuthSecret } = input;
    if (
      !(
        await db.query(
          `SELECT FROM admin_mcp_servers s JOIN team_assignments ta ON ta.team_id=s.managing_team_id AND ta.tenant_id=s.tenant_id
    WHERE s.tenant_id=$1 AND s.server_id=$2 AND ta.user_id=$3 AND ta.duty='manager' AND s.version=$4
      AND s.credential_scope='organization' AND s.upstream_auth_type<>'none' FOR UPDATE OF s`,
          [tenantId, serverId, actor.userId, version]
        )
      ).rowCount
    )
      denied();
    const server = await servers.getAdminMcpServer(tenantId, serverId, db);
    if (!server || server.mode !== "proxy" || server.credentialScope !== "organization") denied();
    const { serverName, description, transportKind, mode, routePath, enabled } = server;
    if (
      !(await servers.updateMcpServer(
        tenantId,
        {
          serverId,
          serverName,
          description,
          transportKind,
          mode,
          routePath,
          enabled,
          upstreamAuthSecret,
          expectedVersion: version
        },
        db
      ))
    )
      denied();
    await mail?.queueOwnerNotice(db, tenantId, {
      actorUserId: actor.userId,
      change: { setting: "mcp_server", serverId, created: false }
    });
    await AuditEventStore.createInTransaction(db, {
      tenantId,
      userId: actor.userId,
      sessionId: null,
      type: "admin.mcp_server.updated",
      payload: { serverId, version, rotation: true }
    });
    return { id: serverId };
  });
}
