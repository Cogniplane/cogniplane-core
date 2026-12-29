import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import {
  resolveDestination, type CreateLocalMemberRequest, type CreateLocalMemberResponse,
  type InvitationRevision, type Invitation
} from "@cogniplane/shared-types";
import { type Pool, withTenantScope } from "../../lib/db.js";
import { parseEmail } from "../../lib/email-address.js";
import { uuidv7 } from "../../lib/uuid.js";
import { AuditEventStore } from "../audit-event-store.js";
import { lockTenantMembership, mayAssignRole } from "../member-authority.js";
import type { MailOutbox } from "../mail/mail-outbox.js";
import { retireStoredConnections } from "../tenant-member-removal.js";
import { reserveEmail } from "./account-store.js";
import { auditInput, hashActionToken, LocalAccountError, lockIdentity, type RequestMeta } from "./local-account-service.js";

type Actor = { tenantId: string; actorUserId: string; actorVersion?: number; meta: RequestMeta };
type Offer = {
  project_id:string|null;
  return_user_id: string | null; return_version: number | null; attested_at: Date | null;
  invitation_id: string; revision: number; issuer_id: string; issuer_version: number;
  role: "admin" | "member"; email: string; email_id: string | null;
  display_name: string | null; destination: string; tenant_name: string;
};

async function authority(client: PoolClient, tenantId: string, userId: string, version?: number) {
  const result = await client.query<{ role: "owner" | "admin"; security_version: number; tenant_name: string }>(
    `SELECT m.role, a.security_version, t.tenant_name
       FROM accounts a JOIN tenant_memberships m USING (tenant_id,user_id) JOIN tenants t USING (tenant_id)
      WHERE a.tenant_id=$1 AND a.user_id=$2 AND a.status='active' AND m.role IN ('admin','owner')
        AND ($3::int IS NULL OR a.security_version=$3)
      FOR SHARE OF a,m,t`, [tenantId, userId, version]);
  return result.rows[0];
}

// A delegate can issue only a new member invitation to a project they own.
async function projectIssuer(client:PoolClient,tenantId:string,userId:string,version:number|undefined,projectId:string){
  const row=(await client.query(`SELECT a.security_version,t.tenant_name FROM tenant_memberships m
    JOIN accounts a USING(tenant_id,user_id) JOIN tenants t USING(tenant_id)
    JOIN project_memberships pm USING(tenant_id,user_id) JOIN projects p USING(tenant_id,project_id)
    WHERE m.tenant_id=$1 AND m.user_id=$2 AND pm.project_id=$3 AND pm.role='owner' AND p.archived_at IS NULL
      AND a.status='active' AND (m.role IN ('owner','admin') OR m.can_invite)
      AND ($4::int IS NULL OR a.security_version=$4) FOR SHARE OF a,m,pm,p`,[tenantId,userId,projectId,version])).rows[0];
  if(!row)throw new LocalAccountError("link_invalid");
  return {security_version:Number(row.security_version),tenant_name:String(row.tenant_name)};
}

export class Invitations {
  constructor(private readonly deps: { db: Pool; lookupDb: Pool; origin: string; mail: MailOutbox | null }) {}

  async list(tenantId: string, page?: { history: boolean; offset: number; search: string }): Promise<Invitation[]> {
    return withTenantScope(this.deps.db, tenantId, async client => {
      const rows = await client.query(
        `SELECT i.invitation_id AS "invitationId", i.revision, i.email, i.display_name AS "displayName",
                i.role, i.destination, i.project_id AS "projectId", i.expires_at, i.return_user_id AS "returnUserId",
                CASE WHEN i.accepted_at IS NOT NULL THEN 'accepted' WHEN i.revoked_at < i.expires_at THEN 'revoked'
                     WHEN i.expires_at <= clock_timestamp() THEN 'expired' ELSE 'pending' END AS status,
                CASE WHEN i.return_user_id IS NOT NULL AND i.attested_at IS NULL THEN 'operator' WHEN i.email_id IS NULL THEN 'manual' ELSE COALESCE(o.status,'unknown') END AS delivery
           FROM invitations i LEFT JOIN email_outbox o USING (tenant_id,email_id)
          WHERE i.tenant_id=$1 AND ($2::boolean IS NULL OR (i.token_hash IS NULL)=$2)
            AND (strpos(lower(i.email),lower($3))>0 OR strpos(lower(i.display_name),lower($3))>0)
          ORDER BY i.issued_at DESC,i.invitation_id LIMIT $4 OFFSET $5`,
        [tenantId, page?.history, page?.search ?? "", page ? 26 : null, page?.offset ?? 0]);
      return rows.rows.map(({ expires_at, ...row }) => ({ ...row, expiresAt: expires_at.toISOString() }));
    });
  }

  private async previous(client: PoolClient, tenantId: string, expected: InvitationRevision, role: "owner" | "admin") {
    const row = (await client.query<Offer>(
      `SELECT * FROM invitations WHERE tenant_id=$1 AND invitation_id=$2 AND revision=$3
        AND accepted_at IS NULL FOR UPDATE`, [tenantId, expected.invitationId, expected.revision])).rows[0];
    if (!row) throw new LocalAccountError("concurrent_change");
    if (row.return_user_id && role !== "owner") throw new LocalAccountError("not_a_manager");
    const refusal = mayAssignRole(role, row.role);
    if (refusal) throw new LocalAccountError(refusal);
    return row;
  }

  async revoke(actor: Actor, expected: InvitationRevision, projectId?: string) {
    const { tenantId, actorUserId, actorVersion, meta } = actor;
    return withTenantScope(this.deps.db, tenantId, async client => {
      await lockTenantMembership(client, tenantId);
      if (projectId) {
        await projectIssuer(client, tenantId, actorUserId, actorVersion, projectId);
        const offer = await this.previous(client, tenantId, expected, "admin");
        if (offer.project_id !== projectId || offer.issuer_id !== actorUserId) throw new LocalAccountError("not_a_manager");
      } else {
        const manager = await authority(client, tenantId, actorUserId, actorVersion);
        if (!manager) throw new LocalAccountError("not_a_manager");
        await this.previous(client, tenantId, expected, manager.role);
      }
      const result = await client.query(
        `UPDATE invitations SET token_hash=NULL, revoked_at=clock_timestamp(), revision=revision+1
          WHERE tenant_id=$1 AND invitation_id=$2 AND token_hash IS NOT NULL`, [tenantId, expected.invitationId]);
      if (!result.rowCount) throw new LocalAccountError("concurrent_change");
      await AuditEventStore.createInTransaction(client, auditInput(tenantId, actorUserId, "auth.invitation_revoked", expected, meta));
    });
  }

  async issue(input: Actor & CreateLocalMemberRequest): Promise<CreateLocalMemberResponse> {
    const { tenantId, actorUserId, actorVersion, role, replace, meta } = input;
    const email = parseEmail(input.email);
    if (!email) throw new LocalAccountError("email_invalid");
    if (role === "owner") throw new LocalAccountError("account_not_active");
    const projectId=input.projectId;
    if(projectId && (!input.history || role!=="member"||input.returnUserId))throw new LocalAccountError("not_a_manager");
    const destination = projectId?"/projects?project="+encodeURIComponent(projectId):resolveDestination(input.destination);
    return withTenantScope(this.deps.db, tenantId, async client => {
      await lockTenantMembership(client, tenantId);
      const manager = projectId ? {...await projectIssuer(client,tenantId,actorUserId,actorVersion,projectId),role:"admin" as const}
        : await authority(client, tenantId, actorUserId, actorVersion);
      if (!manager) throw new LocalAccountError("not_a_manager");
      const refusal = mayAssignRole(manager.role, role);
      if (refusal) throw new LocalAccountError(refusal);
      const old = replace && await this.previous(client, tenantId, replace, manager.role);
      // Only the original project owner can reissue the same viewer offer.
      if (old && (old.project_id !== (projectId ?? null) ||
          (projectId && (old.issuer_id !== actorUserId || old.email !== email)))) {
        throw new LocalAccountError("concurrent_change");
      }
      const returning = input.returnUserId;
      if (old && old.return_user_id !== (returning ?? null)) throw new LocalAccountError("concurrent_change");
      let version: number | null = null;
      if (returning) {
        if (manager.role !== "owner" || role !== "member") throw new LocalAccountError("not_a_manager");
        const account = await lockIdentity(client, tenantId, returning);
        if (account?.status !== "removed" || account.role || account.email_key !== email) {
          throw new LocalAccountError("account_state_conflict");
        }
        // Older archives could commit before their disconnects completed.
        await retireStoredConnections(client, tenantId, returning);
        version = account.security_version;
      } else if (!await reserveEmail(client, email)) throw new LocalAccountError("email_in_use");
      const invitationId = old?.invitation_id ?? uuidv7();
      const revision = (old?.revision ?? 0) + 1;
      // The open-offer index cannot depend on the clock. Retire an expired
      // digest before reserving this address, including a released return.
      await client.query(
        `UPDATE invitations SET token_hash=NULL, revoked_at=clock_timestamp(), revision=revision+1
          WHERE tenant_id=$1 AND email_key=lower(btrim($2)) AND invitation_id<>$3
            AND token_hash IS NOT NULL AND expires_at<=clock_timestamp()`, [tenantId, email, invitationId]);
      const conflict = await client.query(
        `SELECT 1 FROM invitations WHERE tenant_id=$1 AND email_key=lower(btrim($2))
          AND invitation_id<>$3 AND token_hash IS NOT NULL`, [tenantId, email, invitationId]);
      if (conflict.rowCount) throw new LocalAccountError("invitation_exists");
      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(Date.now() + 72 * 3600_000);
      const url = this.deps.origin + "/auth/invite#token=" + token;
      const emailId = returning ? null : await this.deps.mail?.queueInvitation(client, tenantId, actorUserId, {
        to: email, organization: manager.tenant_name, url, expiresAt
      });
      await client.query(
        `INSERT INTO invitations (tenant_id,invitation_id,issuer_id,issuer_version,email,display_name,role,
           destination,revision,token_hash,email_id,expires_at,return_user_id,return_version,project_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         ON CONFLICT (tenant_id,invitation_id) DO UPDATE SET
           issuer_id=$3,issuer_version=$4,email=$5,display_name=$6,role=$7,destination=$8,revision=$9,
           token_hash=$10,email_id=$11,expires_at=$12,issued_at=clock_timestamp(),revoked_at=NULL,return_version=$14,project_id=$15,attested_at=NULL`,
        [tenantId, invitationId, actorUserId, manager.security_version, email, input.displayName || null,
          role, destination, revision, hashActionToken(token), emailId, expiresAt, returning, version,projectId]);
      await AuditEventStore.createInTransaction(client, auditInput(tenantId, actorUserId,
        "auth.invitation_issued", { invitationId, revision, role, projectId, returnUserId: returning, delivery: returning ? "operator" : emailId ? "email" : "manual" }, meta));
      if (returning) return { invitationId, revision, operatorRequired: true, link: null, email: null };
      const details = { purpose: "account_setup" as const, expiresAt: expiresAt.toISOString() };
      return { invitationId, revision, link: emailId ? null : { ...details, url }, email: emailId ? { ...details, to: email } : null };
    });
  }

  async inspect(secret: string, address: string) {
    const proof = hashActionToken(secret);
    // The tenant is unknown before proof. Only the digest lookup uses the maintenance pool.
    const tenantId = (await this.deps.lookupDb.query("SELECT tenant_id FROM invitations WHERE token_hash=$1", [proof])).rows[0]?.tenant_id;
    if (!tenantId) throw new LocalAccountError("link_invalid");
    return withTenantScope(this.deps.db, tenantId, async client => {
      const offer = await this.lock(client, tenantId, proof, address);
      return { tenantId, proof, offer };
    });
  }

  async lock(client: PoolClient, tenantId: string, proof: string, address: string) {
    await lockTenantMembership(client, tenantId);
    // Account changes retire offers. Take the issuer lock first, in the
    // same order as that trigger, then recheck the digest and expiry.
    const issuer = (await client.query(
      "SELECT issuer_id,issuer_version FROM invitations WHERE tenant_id=$1 AND token_hash=$2",
      [tenantId, proof])).rows[0];
    if (!issuer) throw new LocalAccountError("link_invalid");
    const actor = await authority(client, tenantId, issuer.issuer_id, issuer.issuer_version);
    const offer = (await client.query<Offer>(
      `SELECT i.*, t.tenant_name FROM invitations i JOIN tenants t USING (tenant_id)
       WHERE i.tenant_id=$1 AND i.token_hash=$2 AND i.expires_at>clock_timestamp() FOR UPDATE OF i`,
      [tenantId, proof])).rows[0];
    if (!offer || offer.email !== parseEmail(address)) throw new LocalAccountError("link_invalid");
    if (offer.issuer_id !== issuer.issuer_id || offer.issuer_version !== issuer.issuer_version) throw new LocalAccountError("link_invalid");
    if(offer.project_id){
      if(offer.role!=="member"||offer.return_user_id)throw new LocalAccountError("link_invalid");
      await projectIssuer(client,tenantId,offer.issuer_id,offer.issuer_version,offer.project_id);
      return offer;
    }
    if (!actor || mayAssignRole(actor.role, offer.role)) throw new LocalAccountError("link_invalid");
    if (offer.return_user_id) {
      const account = await lockIdentity(client, tenantId, offer.return_user_id);
      if (actor.role !== "owner" || !offer.attested_at || account?.status !== "removed" || account.role ||
          account.email_key !== offer.email || account.security_version !== offer.return_version) {
        throw new LocalAccountError("link_invalid");
      }
    }
    return offer;
  }

  async consume(client: PoolClient, tenantId: string, offer: Offer, userId: string, meta: RequestMeta) {
    const accepted = await client.query(
      `UPDATE invitations SET token_hash=NULL,accepted_at=clock_timestamp(),accepted_by=$4
        WHERE tenant_id=$1 AND invitation_id=$2 AND revision=$3 AND expires_at>clock_timestamp()
          AND token_hash IS NOT NULL`, [tenantId, offer.invitation_id, offer.revision, userId]);
    if (!accepted.rowCount) throw new LocalAccountError("link_invalid");
    if(offer.project_id)await client.query(`INSERT INTO project_memberships(tenant_id,project_id,user_id,role) VALUES($1,$2,$3,'viewer')`,[tenantId,offer.project_id,userId]);
    if (offer.email_id) {
      await client.query(`UPDATE account_email_claims SET proof='mailbox_verified', proved_at=now()
        WHERE tenant_id=$1 AND user_id=$2 AND email_key=lower(btrim($3))`, [tenantId, userId, offer.email]);
    }
    await AuditEventStore.createInTransaction(client, auditInput(tenantId, userId, "auth.invitation_accepted", {
      invitationId: offer.invitation_id, revision: offer.revision, issuerId: offer.issuer_id, projectId:offer.project_id??undefined, role: offer.role, reinstated: !!offer.return_user_id
    }, meta));
    if (offer.role === "admin") await this.deps.mail?.queueOwnerNotice(client, tenantId, {
      actorUserId: offer.issuer_id, change: { setting: "member_role", targetUserId: userId, previousRole: "none", role: offer.role }
    });
  }
}
