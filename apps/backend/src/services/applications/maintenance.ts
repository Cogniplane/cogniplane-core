import type { MaintenanceChange } from "@cogniplane/shared-types";
import type { PoolClient } from "pg";
import { AuditEventStore } from "../audit-event-store.js";
import { currentRole, isManager } from "../member-authority.js";
import { ApplicationDomainError } from "./application-errors.js";
import type { DatasetViewer } from "./dataset-store.js";
import { applicationAccess, liveActor, readsMaintenanceInputsSql, requireDecision } from "./work-access.js";

// The successor needs independent access to the source, including releases
// that are still drafts and the snapshots behind the last successful result.
async function eligibleSuccessor(client: PoolClient, tenantId: string, applicationId: string, userId: string) {
  const result = await client.query<{ security_version: number }>(
    `SELECT recipient.security_version FROM applications a
     JOIN tenant_memberships m ON m.tenant_id=a.tenant_id AND m.user_id=$3
     JOIN accounts recipient ON recipient.tenant_id=m.tenant_id AND recipient.user_id=m.user_id
     WHERE a.tenant_id=$1 AND a.application_id=$2 AND recipient.status='active'
       AND ${readsMaintenanceInputsSql} FOR SHARE OF recipient`,
    [tenantId, applicationId, userId]
  );
  if (!result.rowCount)
    throw new ApplicationDomainError(
      409,
      "successor_unavailable",
      "Choose an active member with access to every restricted source."
    );
  return result.rows[0]!.security_version;
}

export async function changeMaintenance(
  client: PoolClient,
  tenantId: string,
  applicationId: string,
  viewer: DatasetViewer,
  change: MaintenanceChange
) {
  const actor = await liveActor(client, tenantId, viewer.userId, viewer.securityVersion);
  const result = await client.query("SELECT * FROM applications WHERE tenant_id=$1 AND application_id=$2 FOR UPDATE", [
    tenantId,
    applicationId
  ]);
  const app = result.rows[0];
  if (!app) throw new ApplicationDomainError(404, "application_not_found", "Application not found.");
  requireDecision(applicationAccess(app, actor), change.action === "accept" ? "accept" : "offer");
  const stale = new ApplicationDomainError(
    409,
    "maintenance_changed",
    "The handover has changed. Refresh and review it again."
  );
  if (app.responsibility_version !== change.version || app.status === "archived") throw stale;
  const target = change.action === "offer" ? change.userId : app.offered_to;
  if (!target || target === app.maintainer_user_id) throw stale;
  if (change.action === "offer") {
    const version = await eligibleSuccessor(client, tenantId, applicationId, target);
    await client.query(
      `UPDATE applications SET offered_to=$3,offered_by=$4,offered_by_version=a.security_version,
         offered_to_version=$5, updated_at=now()
       FROM accounts a WHERE applications.tenant_id=$1 AND application_id=$2
         AND a.tenant_id=$1 AND a.user_id=$4`,
      [tenantId, applicationId, target, actor.userId, version]
    );
  } else if (change.action === "accept") {
    if (
      !app.offered_by ||
      !isManager(await currentRole(client, tenantId, { userId: app.offered_by, securityVersion: app.offered_by_version }))
    )
      throw stale;
    if ((await eligibleSuccessor(client, tenantId, applicationId, target)) !== app.offered_to_version) throw stale;
    await client.query(
      "UPDATE applications SET maintainer_user_id=$3, updated_at=now() WHERE tenant_id=$1 AND application_id=$2",
      [tenantId, applicationId, target]
    );
  } else {
    await client.query(
      "UPDATE applications SET offered_to=NULL, updated_at=now() WHERE tenant_id=$1 AND application_id=$2",
      [tenantId, applicationId]
    );
  }
  await AuditEventStore.createInTransaction(client, {
    tenantId,
    sessionId: null,
    userId: actor.userId,
    type:
      change.action === "offer"
        ? "application.maintenance_offered"
        : change.action === "cancel"
          ? "application.maintenance_cancelled"
          : "application.maintenance_accepted",
    payload: { applicationId, previousMaintainer: app.maintainer_user_id, targetUserId: target, version: change.version }
  });
}
