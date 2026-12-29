import type { PoolClient } from "pg";
import { HAS_SECOND_FACTOR_SQL } from "./auth/account-store.js";

// Called under the tenant membership and target account locks, after strong
// proof. A second owner repeats the proposed change to countersign it.
export async function reviewOwnership(client: PoolClient, tenantId: string, actorId: string, targetId: string, retiring: boolean) {
  const { rows } = await client.query<{
    user_id: string; security_version: number; role: string; ready: boolean;
    proposer: string | null; proposer_version: number; target_version: number;
  }>(`SELECT m.user_id,li.security_version,m.role,
      CASE WHEN m.ownership_request_at>clock_timestamp()-interval '24 hours' THEN m.ownership_request_by END AS proposer,
      m.ownership_request_version AS proposer_version, m.ownership_target_version AS target_version,
      (${HAS_SECOND_FACTOR_SQL} AND EXISTS (SELECT FROM user_recovery_codes r
        WHERE r.tenant_id=m.tenant_id AND r.user_id=m.user_id AND r.used_at IS NULL)) AS ready
    FROM tenant_memberships m JOIN accounts li USING (tenant_id,user_id)
    WHERE m.tenant_id=$1 AND li.status='active' AND (m.role='owner' OR m.user_id=$2)
    ORDER BY m.user_id FOR SHARE OF m,li`, [tenantId,targetId]);
  const target = rows.find(r => r.user_id === targetId);
  const owners = rows.filter(r => r.role === "owner");
  const actor = owners.find(r => r.user_id === actorId);
  if (!actor || !target || retiring !== (target.role === "owner")) return "invalid";
  const proposer = owners.find(r => r.user_id === target.proposer && r.security_version === target.proposer_version &&
    target.security_version === target.target_version);
  if (retiring) {
    if (!owners.some(r => r.user_id !== targetId && r.ready)) return "last_owner";
    if (actorId !== targetId) return proposer === target && actor.ready ? "approved" : "invalid";
  } else {
    if (!target.ready) return "recovery_required";
    if (owners.length === 1) return "approved";
    if (proposer && proposer !== actor) return "approved";
    if (proposer === actor) return "pending";
  }
  await client.query(`UPDATE tenant_memberships SET ownership_request_by=$3,ownership_request_at=clock_timestamp(),
      ownership_request_version=$4,ownership_target_version=$5 WHERE tenant_id=$1 AND user_id=$2`,
    [tenantId,targetId,actorId,actor.security_version,target.security_version]);
  return "requested";
}
