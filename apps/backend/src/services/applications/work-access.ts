import type { ApplicationManifest, WorkAccess, WorkAction } from "@cogniplane/shared-types";
import { permits } from "@cogniplane/shared-types";
import type { PoolClient } from "pg";
import { currentRole, lockTenantMembership, TENANT_MEMBERSHIP_READ_LOCK_SQL } from "../member-authority.js";
import { ApplicationDomainError } from "./application-errors.js";

type Actor = { userId: string; role: string; securityVersion?: number };
type Row = Record<string, unknown>;

export function manager(role: string) {
  return role === "owner" || role === "admin";
}

export async function liveActor(
  client: PoolClient,
  tenantId: string,
  userId: string,
  securityVersion?: number,
  readOnly = false
): Promise<Actor> {
  if (readOnly) await client.query(TENANT_MEMBERSHIP_READ_LOCK_SQL, [tenantId]);
  else await lockTenantMembership(client, tenantId);
  const role = await currentRole(client, tenantId, { userId, securityVersion });
  if (!role) throw new ApplicationDomainError(403, "forbidden", "An active membership and a current session are required.");
  return { userId, role, securityVersion };
}

export function requireDecision(access: WorkAccess, action: WorkAction) {
  if (!permits(access, action))
    throw new ApplicationDomainError(403, "forbidden", "You do not have permission for this operation.");
}

// Only an explicit source grant can opt into presets. This projection is
// shared by the directory, writes, recovery tasks and departure preview.
export function sourcePresetsSql(grant: "g" | "grant_row") {
  return `CASE WHEN ${grant}.allow_presets THEN ARRAY(
    SELECT unnest(person.work_presets) FROM tenant_memberships person
      WHERE person.tenant_id=${grant}.tenant_id AND person.user_id=${grant}.user_id
    UNION SELECT team.preset FROM team_assignments ta JOIN teams team USING (tenant_id,team_id)
      WHERE ta.tenant_id=${grant}.tenant_id AND ta.user_id=${grant}.user_id
        AND ta.duty='member' AND NOT ta.pending
  ) ELSE ARRAY[]::text[] END`;
}

function hasPreset(row: Row, preset: "builder" | "contributor") {
  return Array.isArray(row.work_presets) && row.work_presets.includes(preset);
}

export function datasetAccess(row: Row, role: string): WorkAccess {
  const decisions: WorkAccess["decisions"] = [];
  const admin = manager(role);
  const owner = row.grant_role === "data_owner";
  if (owner || (admin && row.sensitivity !== "restricted")) {
    decisions.push({ action: "manage_grants", via: owner ? "data_owner" : "manager" });
  }
  if (row.source_kind === "csv_upload" && (row.sensitivity !== "restricted" || row.grant_role)) {
    if (admin || row.can_upload) decisions.push({ action: "upload_csv", via: admin ? "manager" : "grant" });
    else if (hasPreset(row, "contributor")) decisions.push({ action: "upload_csv", via: "preset" });
    if (admin || row.can_build) decisions.push({ action: "create_application", via: admin ? "manager" : "grant" });
    else if (hasPreset(row, "builder")) decisions.push({ action: "create_application", via: "preset" });
  }
  return { resource: { tenantId: String(row.tenant_id), kind: "dataset", id: String(row.dataset_id) }, decisions };
}

// The membership lock serializes these reads with grant changes and departure.
export async function checkSource(
  client: PoolClient,
  tenantId: string,
  datasetId: string,
  actor: Actor,
  action: "upload_csv" | "create_application" | "manage_grants"
) {
  const result = await client.query(
    `SELECT d.tenant_id,d.dataset_id,d.sensitivity,d.source_kind,g.role AS grant_role,g.can_upload,g.can_build,
              ${sourcePresetsSql("g")} AS work_presets
       FROM datasets d LEFT JOIN dataset_access_grants g
         ON g.tenant_id=d.tenant_id AND g.dataset_id=d.dataset_id AND g.user_id=$3
       WHERE d.tenant_id=$1 AND d.dataset_id=$2`,
    [tenantId, datasetId, actor.userId]
  );
  if (!result.rows[0]) throw new ApplicationDomainError(403, "forbidden", "This source is unavailable.");
  requireDecision(datasetAccess(result.rows[0], actor.role), action);
}

export function applicationAccess(row: Row, actor: Actor): WorkAccess {
  const decisions: WorkAccess["decisions"] = [];
  const admin = manager(actor.role);
  const builder = row.builder_user_id === actor.userId && (row.can_build === true || hasPreset(row, "builder"));
  if (admin) decisions.push({ action: "offer", via: "manager" });
  if (row.offered_to === actor.userId && row.valid_offer !== false) decisions.push({ action: "accept", via: "offer" });
  const resource = { tenantId: String(row.tenant_id), kind: "application" as const, id: String(row.application_id) };
  const maintainer = row.maintainer_user_id === actor.userId;
  if (row.builder_dataset_id) {
    if (row.source_denied || !(admin || builder || maintainer)) return { resource, decisions };
    decisions.push({ action: "open", via: admin ? "manager" : builder ? "builder" : "maintainer" });
  } else {
    decisions.push({ action: "open", via: "membership" });
  }
  if (admin || builder) {
    decisions.push({ action: "draft", via: admin ? "manager" : row.can_build ? "builder" : "preset" });
    if (admin || row.can_submit) decisions.push({ action: "submit", via: admin ? "manager" : "builder" });
  }
  if (admin || maintainer) {
    decisions.push({ action: "run", via: admin ? "manager" : "maintainer" });
  }
  return { resource, decisions };
}

export function checkBuilderManifest(source: string, manifest: ApplicationManifest) {
  if (
    manifest.inputs.length !== 1 ||
    manifest.inputs[0]?.datasetId !== source ||
    manifest.executor !== "e2b_duckdb" ||
    manifest.actions?.length ||
    manifest.declaredActions.length ||
    manifest.eventCondition
  ) {
    throw new ApplicationDomainError(
      403,
      "forbidden",
      "This application can only report on its assigned CSV using E2B without external actions."
    );
  }
}

/** SQL: the member `m` can read every restricted dataset among `datasetIds` (a text[] parameter). */
export function readsAllDatasets(member: string, datasetIds: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM datasets d
    WHERE d.tenant_id = ${member}.tenant_id AND d.dataset_id = ANY(${datasetIds}::text[]) AND d.sensitivity = 'restricted'
      AND NOT EXISTS (
        SELECT 1 FROM dataset_access_grants g
        WHERE g.tenant_id = d.tenant_id AND g.dataset_id = d.dataset_id AND g.user_id = ${member}.user_id
      )
  )`;
}

// Directory, tasks and acceptance use the same restricted sources, including
// drafts and the inputs of the current output from an earlier release.
export const readsMaintenanceInputsSql = readsAllDatasets("recipient", `ARRAY(
  SELECT a.builder_dataset_id
  UNION ALL SELECT entry->>'datasetId' FROM application_releases r,
    LATERAL jsonb_array_elements(r.manifest_json->'inputs') entry
    WHERE r.tenant_id=a.tenant_id AND r.application_id=a.application_id
  UNION ALL SELECT s.dataset_id FROM application_run_outputs o
    CROSS JOIN LATERAL jsonb_each_text(o.input_snapshot_ids) entry
    JOIN dataset_snapshots s ON s.tenant_id=o.tenant_id AND s.snapshot_id=entry.value
    WHERE o.tenant_id=a.tenant_id AND o.application_id=a.application_id AND o.is_current
)`);

// A stale offer remains cancellable by a manager. Do not ask the recipient
// to accept a handover that the version checks would reject.
export const validOfferSql = `EXISTS (
    SELECT FROM accounts recipient
    JOIN accounts issuer ON issuer.tenant_id=recipient.tenant_id AND issuer.user_id=a.offered_by
    JOIN tenant_memberships manager ON manager.tenant_id=issuer.tenant_id AND manager.user_id=issuer.user_id
    WHERE recipient.tenant_id=a.tenant_id AND recipient.user_id=a.offered_to
      AND recipient.status='active' AND issuer.status='active' AND manager.role IN ('admin','owner')
      AND issuer.security_version=a.offered_by_version AND recipient.security_version=a.offered_to_version
      AND a.status<>'archived' AND a.offered_to IS DISTINCT FROM a.maintainer_user_id
      AND ${readsMaintenanceInputsSql}
  )`;

// Keep the same projection for directory, detail and write authorization.
export const applicationProjection = `SELECT a.*,g.can_build,g.can_submit,${sourcePresetsSql("g")} AS work_presets,${validOfferSql} AS valid_offer,
    COALESCE(u.display_name,u.email) AS maintainer_name,
    (d.sensitivity='restricted' AND g.user_id IS NULL) AS source_denied
  FROM applications a
  LEFT JOIN users u ON u.user_id=a.maintainer_user_id
  LEFT JOIN datasets d ON d.tenant_id=a.tenant_id AND d.dataset_id=a.builder_dataset_id
  LEFT JOIN dataset_access_grants g ON g.tenant_id=a.tenant_id AND g.dataset_id=a.builder_dataset_id AND g.user_id=$2
  WHERE a.tenant_id=$1`;

export function scopedVisible(row: Row, actor: Actor) {
  return permits(applicationAccess(row, actor), "open");
}

export async function checkBuilder(
  client: PoolClient,
  tenantId: string,
  applicationId: string,
  actor: Actor,
  action: "draft" | "submit"
) {
  const result = await client.query(applicationProjection + " AND a.application_id=$3", [
    tenantId,
    actor.userId,
    applicationId
  ]);
  const row = result.rows[0];
  if (!row || !scopedVisible(row, actor))
    throw new ApplicationDomainError(403, "forbidden", "This application is unavailable.");
  requireDecision(applicationAccess(row, actor), action);
}
