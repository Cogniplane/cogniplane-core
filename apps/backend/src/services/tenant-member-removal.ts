import { AuditEventStore } from "./audit-event-store.js";
import type { PoolClient } from "pg";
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
 * - Archives the account and retires credentials. Its ID remains for
 *   attribution and a separately verified return to the same organization.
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
  await retireStoredConnections(client, tenantId, userId);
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

// These stores disconnect locally. The security change already stops the
// member's runtimes. Retire credentials even if an overlay is no longer installed.
export async function retireStoredConnections(client: PoolClient, tenantId: string, userId: string) {
  const removed = await client.query<{
    event: "user.github.disconnected" | "user.microsoft.disconnected" | "user.notion.disconnected";
    payload: Record<string, unknown>;
  }>(`WITH github AS (
        DELETE FROM user_github_connections WHERE tenant_id=$1 AND user_id=$2 RETURNING github_login,github_user_id
      ), microsoft AS (
        DELETE FROM user_microsoft_connections WHERE tenant_id=$1 AND user_id=$2 RETURNING microsoft_user_id,microsoft_email
      ), notion AS (
        DELETE FROM user_notion_connections WHERE tenant_id=$1 AND user_id=$2 RETURNING notion_user_id,notion_workspace_id
      )
      SELECT 'user.github.disconnected' AS event,jsonb_build_object('githubLogin',github_login,'githubUserId',github_user_id) AS payload FROM github
      UNION ALL SELECT 'user.microsoft.disconnected',jsonb_build_object('microsoftUserId',microsoft_user_id,'microsoftEmail',microsoft_email) FROM microsoft
      UNION ALL SELECT 'user.notion.disconnected',jsonb_build_object('notionUserId',notion_user_id,'notionWorkspaceId',notion_workspace_id) FROM notion`,
    [tenantId,userId]);
  for (const row of removed.rows) {
    await AuditEventStore.createInTransaction(client, { tenantId, userId, sessionId: null, type: row.event, payload: row.payload });
  }
}

// Other overlays can provide post-commit cleanup. A failure in one must
// not stop cleanup for the others.
export async function revokeMemberConnections(
  integrations: Pick<IntegrationRegistry, "list">,
  input: { tenantId: string; userId: string },
  log: Pick<FastifyBaseLogger, "error">
): Promise<void> {
  for (const descriptor of integrations.list()) {
    if (["github", "microsoft", "notion"].includes(descriptor.id)) continue;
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
