import { randomBytes } from "node:crypto";
import { type Pool, withTenantScope } from "../lib/db.js";
import { parseEmail } from "../lib/email-address.js";
import { AuditEventStore } from "../services/audit-event-store.js";
import { auditInput, hashActionToken, LocalAccountError, lockIdentity } from "../services/auth/local-account-service.js";
import type { MailOutbox } from "../services/mail/mail-outbox.js";
import { lockTenantMembership } from "../services/member-authority.js";

// Only an operator who independently identified the original person can
// deliver a return invitation. The requesting owner never sees this secret.
export async function attestReturn(db: Pool, input: {
  tenantId: string; userId: string; email: string; invitationId: string; revision: number; origin: string;
}, mail?: MailOutbox) {
  const { tenantId, userId, invitationId, revision } = input;
  const email = parseEmail(input.email);
  return withTenantScope(db, tenantId, async client => {
    await lockTenantMembership(client, tenantId);
    // The global profile lock requires the operator role.
    await client.query("SELECT user_id FROM users WHERE user_id=$1 FOR UPDATE", [userId]);
    const account = await lockIdentity(client, tenantId, userId);
    if (!email || account?.status !== "removed" || account.role || account.email_key !== email) {
      throw new LocalAccountError("account_state_conflict");
    }
    const invitation = (await client.query(
      `SELECT i.issuer_id,i.expires_at,t.tenant_name FROM invitations i JOIN tenants t USING (tenant_id)
        JOIN tenant_memberships m ON m.tenant_id=i.tenant_id AND m.user_id=i.issuer_id
        JOIN accounts a ON a.tenant_id=i.tenant_id AND a.user_id=i.issuer_id
        WHERE i.tenant_id=$1 AND i.invitation_id=$2 AND i.revision=$3 AND i.return_user_id=$4
          AND i.return_version=$5 AND i.email_key=$6 AND i.token_hash IS NOT NULL AND i.attested_at IS NULL
          AND i.expires_at>clock_timestamp() AND a.status='active' AND a.security_version=i.issuer_version
          AND m.role='owner' FOR UPDATE OF i FOR SHARE OF a,m`,
      [tenantId,invitationId,revision,userId,account.security_version,email])).rows[0];
    if (!invitation) throw new LocalAccountError("concurrent_change");
    const token = randomBytes(32).toString("base64url");
    const url = input.origin + "/auth/invite#token=" + token;
    const emailId = await mail?.queueInvitation(client, tenantId, invitation.issuer_id, {
      to: email, organization: invitation.tenant_name, url, expiresAt: invitation.expires_at
    });
    await client.query(`UPDATE invitations SET token_hash=$3,attested_at=now(),email_id=$4,revision=revision+1
      WHERE tenant_id=$1 AND invitation_id=$2`, [tenantId,invitationId,hashActionToken(token),emailId]);
    await AuditEventStore.createInTransaction(client, auditInput(tenantId, null, "auth.return_attested", {
      actor: "operator", targetUserId: userId, invitationId, revision, delivery: emailId ? "email" : "manual"
    }, { ipAddress: null, userAgent: null }));
    return emailId ? null : url;
  });
}
