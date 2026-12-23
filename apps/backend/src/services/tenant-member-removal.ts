import type { FastifyBaseLogger } from "fastify";

import { markLocalIdentityRemoved } from "./auth/local-account-service.js";
import type { SecurityChange } from "./auth/security-change.js";
import type { IntegrationRegistry } from "./integrations/integration-registry.js";

/**
 * The writes of a member removal, in the caller's security change
 * (`withSecurityChange`). The caller holds the tenant's membership lock, the
 * lock of the identity row, the locks of the member's chats
 * (`lockChatsBeforeMembership`) and the lock of the membership row, in that
 * order, and has made its authorization checks. See
 * docs/architecture/auth.md#roles.
 *
 * - Disables the member's scheduled jobs, first: the update locks the job
 *   rows, so a claim of a due job (`UserSettingsStore.claimJob`) waits and
 *   then finds the job disabled, and writes no run for it.
 * - Ends the account for good. An account has no other tenant. The identity
 *   row stays, marked removed, for audit references, and no later sign-in
 *   can bring the member back.
 * - Deletes the member's explicit project roles. A project that loses its
 *   last owner is listed in Admin > Project owners.
 * - Deletes the membership.
 * - After the commit, the member's active work stops, and the sandboxes of
 *   the member's chats are killed (services/auth/security-change.ts).
 *
 * Returns the number of project roles deleted, for the caller's audit event.
 */
export async function removeTenantMember(
  change: SecurityChange,
  userId: string
): Promise<{ projectRolesRemoved: number }> {
  const { client, tenantId } = change;
  await client.query(
    `UPDATE scheduled_jobs
     SET enabled = FALSE, next_run_at = NULL, paused_reason = 'security_change', updated_at = NOW()
     WHERE tenant_id = $1 AND user_id = $2`,
    [tenantId, userId]
  );
  await markLocalIdentityRemoved(change, userId);
  const projectRoles = await client.query(
    `DELETE FROM project_memberships WHERE tenant_id = $1 AND user_id = $2`,
    [tenantId, userId]
  );
  await client.query(
    `DELETE FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2`,
    [tenantId, userId]
  );
  return { projectRolesRemoved: projectRoles.rowCount ?? 0 };
}

/**
 * Revokes the stored connections of a removed member, for each integration
 * that has a connection probe. Call it after the removal commits: each
 * connection service opens its own `withTenantScope` and writes an audit
 * event, so it cannot join the removal transaction. A crash in the gap leaves
 * connection rows for a user who is no longer a member. They are unreachable:
 * the membership is gone and the account has ended.
 *
 * The integration registry drives the list, so the integrations of a private
 * overlay are covered too. One failing integration does not stop the others;
 * the failure is logged.
 */
export async function revokeMemberConnections(
  integrations: Pick<IntegrationRegistry, "list">,
  input: { tenantId: string; userId: string },
  log: Pick<FastifyBaseLogger, "error">
): Promise<void> {
  for (const descriptor of integrations.list()) {
    const revoke = descriptor.connectionProbe?.deleteConnection;
    if (!revoke) continue;
    try {
      await revoke.call(descriptor.connectionProbe, input.tenantId, input.userId);
    } catch (error) {
      log.error(
        { err: error, integrationId: descriptor.id, tenantId: input.tenantId, userId: input.userId },
        "member removal: failed to revoke integration connection"
      );
    }
  }
}
