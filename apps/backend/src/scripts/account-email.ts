import type { Pool } from "../lib/db.js";
import { parseEmail } from "../lib/email-address.js";
import { AuditEventStore } from "../services/audit-event-store.js";
import { reserveEmail } from "../services/auth/account-store.js";
import { auditInput, bumpSecurityVersion, cancelOpenLinks, LocalAccountError, lockIdentity } from "../services/auth/local-account-service.js";
import { type AfterSecurityChange, withSecurityChange } from "../services/auth/security-change.js";
import type { SecurityNoticeQueue } from "../services/mail/mail-outbox.js";
import { lockTenantMembership } from "../services/member-authority.js";

export type EmailOperation = {
  tenantId: string;
  userId: string;
  expectedVersion: number;
  currentEmail: string;
} & (
  | { action: "verify"; verifiedEmail: string }
  | { action: "release" }
  | { action: "reclaim"; verifiedEmail: string }
);

/**
 * Operator pool only. Verification requires independent proof of the person
 * and control of the destination mailbox, checked by the operator out of band.
 * No tenant route can change global profiles or delete an email claim.
 */
export async function applyOperatorEmail(
  db: Pool, input: EmailOperation, afterCommit: AfterSecurityChange, notices?: SecurityNoticeQueue
): Promise<number> {
  const { tenantId, userId } = input;
  const current = parseEmail(input.currentEmail);
  const next = input.action !== "release" ? parseEmail(input.verifiedEmail) : null;
  const reclaim = input.action === "reclaim";
  if ((!current && !reclaim) || (input.action !== "release" && !next)) throw new LocalAccountError("email_invalid");

  return withSecurityChange(db, tenantId, afterCommit, async (client, change) => {
    await lockTenantMembership(client, tenantId);
    const account = await lockIdentity(client, tenantId, userId);
    if (!account || (reclaim ? account.email !== null || account.email_key !== null : !account.email_key || parseEmail(account.email) !== current) ||
        account.security_version !== input.expectedVersion) throw new LocalAccountError("concurrent_change");
    // FOR UPDATE on the global profile also refuses either runtime pool,
    // including when the operator is only verifying the existing address.
    await client.query("SELECT 1 FROM users WHERE user_id = $1 FOR UPDATE", [userId]);
    const release = input.action === "release";
    if (release || reclaim ? account.status !== "removed" || account.role !== null : account.status !== "active" || !account.role) {
      throw new LocalAccountError("account_state_conflict");
    }
    if (next && next !== current && !await reserveEmail(client, next)) throw new LocalAccountError("email_in_use");

    if (next !== current) {
      // Never redirect in-flight mail. A removed account must also have
      // finished retiring its outstanding proofs before reuse.
      const outstanding = await client.query(
        `SELECT 1 FROM email_outbox WHERE tenant_id = $1 AND user_id = $2 AND status IN ('queued','sending')
         UNION ALL SELECT 1 FROM invitations i LEFT JOIN email_outbox o USING (tenant_id,email_id)
           WHERE i.tenant_id=$1 AND i.return_user_id=$2 AND
             ((i.token_hash IS NOT NULL AND i.expires_at>now()) OR o.status IN ('queued','sending'))
         UNION ALL SELECT 1 FROM auth_action_tokens WHERE $3 AND tenant_id = $1 AND user_id = $2
           AND used_at IS NULL AND expires_at > now() LIMIT 1`,
        [tenantId, userId, release]
      );
      if (outstanding.rowCount) throw new LocalAccountError("account_state_conflict");
      if (account.mailbox_verified && !release) await notices?.queue(client, tenantId, userId, { kind: "email_changed" });
      await client.query("DELETE FROM account_email_claims WHERE tenant_id = $1 AND user_id = $2", [tenantId, userId]);
      const changed = await client.query(
        "UPDATE users SET email = $3, updated_at = now() WHERE user_id = $1 AND email_key IS NOT DISTINCT FROM $2",
        [userId, account.email_key, next]
      );
      if (!changed.rowCount) throw new LocalAccountError("concurrent_change");
    }
    if (!release) {
      await client.query(
        `INSERT INTO account_email_claims (tenant_id, user_id, email_key, proof, proved_at)
         SELECT $1, user_id, email_key, 'mailbox_verified', now() FROM users WHERE user_id = $2
         ON CONFLICT (tenant_id, user_id) DO UPDATE SET proof = 'mailbox_verified', proved_at = now()`,
        [tenantId, userId]
      );
    }
    await cancelOpenLinks(client, tenantId, userId);
    const version = await bumpSecurityVersion(change, userId, account.security_version);
    const event = release ? "auth.email_released" : next === current ? "auth.email_verified" : "auth.email_changed";
    await AuditEventStore.createInTransaction(client, auditInput(tenantId, null, event, {
      targetUserId: userId, actor: "operator", securityVersion: version
    }, { ipAddress: null, userAgent: null }));
    return version;
  });
}
