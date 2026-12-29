import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import {
  PublishedResultSchema,
  reportClasses,
  reportUses,
  type ApplicationOutputRecord,
  type ApplicationRunRecord,
  type ApplicationReleaseRecord,
  type PinnedInputSnapshot,
  type PublicationContract,
  type WithdrawalScope,
  type WithdrawPublication
} from "@cogniplane/shared-types";
import { uuidv7 } from "../../lib/uuid.js";
import { AuditEventStore } from "../audit-event-store.js";
import { ApplicationDomainError } from "./application-errors.js";
import { ApplicationOutputContractError } from "./application-sql.js";
import { type DatasetViewer } from "./dataset-store.js";
import {
  approvedContractSql,
  continuingReadersSql,
  historyScopeSql,
  readerEligibleSql,
  sourceNotRetiredSql
} from "./publication-audience.js";
import { freshnessLimit } from "./input-contract.js";
import { liveActor } from "./work-access.js";

const unavailable = () => new ApplicationDomainError(404, "publication_unavailable", "The result is unavailable.");

// The internal report may have a larger export than its preview. Require
// exactly one actual row and use only the reviewed labels in the projection.
export async function projectResult(
  client: PoolClient,
  run: ApplicationRunRecord,
  release: ApplicationReleaseRecord,
  contract: PublicationContract | null,
  pinned: Record<string, PinnedInputSnapshot> | null,
  input: Pick<ApplicationOutputRecord, "inputSnapshotIds" | "previewRows"> & {
    totalRowCount: number;
    sourceSnapshotAt: Date;
  }
) {
  const spec = release.manifest.inputs[0]!;
  const pin = pinned?.[spec.alias];
  if (
    !contract ||
    contract.candidate.releaseId !== run.releaseId ||
    contract.candidate.timezone !== run.timezone ||
    !pin ||
    pin.datasetId !== spec.datasetId ||
    input.inputSnapshotIds[spec.alias] !== pin.snapshotId ||
    Object.keys(input.inputSnapshotIds).length !== 1 ||
    pin.sourceFormat !== "csv" ||
    input.sourceSnapshotAt.getTime() !== Date.parse(pin.sourceSnapshotAt)
  )
    throw new ApplicationOutputContractError("Publication approval or input binding changed.");
  const { rows } = await client.query(
    `SELECT s.source_snapshot_at,d.max_freshness_seconds
     FROM dataset_snapshots s JOIN datasets d USING (tenant_id,dataset_id)
     WHERE s.tenant_id=$1 AND s.dataset_id=$2 AND s.snapshot_id=$3 AND s.version=$4 AND s.checksum_sha256=$5
       AND s.source_format='csv' AND s.storage_released_at IS NULL
       AND NOT EXISTS (SELECT FROM application_publication_withdrawals w
         WHERE w.tenant_id=s.tenant_id AND w.dataset_id=s.dataset_id AND w.through_version>=s.version)`,
    [run.tenantId, pin.datasetId, pin.snapshotId, pin.version, pin.checksumSha256]
  );
  const verifiedAt = input.sourceSnapshotAt; // CSV uploads have no later connector verification.
  const age = Date.parse(run.referenceTime) - verifiedAt.getTime();
  const maxAge = freshnessLimit(spec.maxAgeSeconds, rows[0]?.max_freshness_seconds) ?? Infinity;
  if (rows[0]?.source_snapshot_at.getTime() !== verifiedAt.getTime() || age < 0 || age > maxAge * 1000)
    throw new ApplicationOutputContractError("Publication input is no longer available or fresh.");
  if (input.totalRowCount !== 1 || input.previewRows.length !== 1)
    throw new ApplicationOutputContractError("The publication requires exactly one result row.");
  const row = input.previewRows[0]!;
  const fields = contract.candidate.columns.map((column, i) => {
    const value = row[column.name];
    if (
      column.type === "text" ||
      column.type === "unknown" ||
      (column.type === "timestamp" &&
        value !== null &&
        (typeof value !== "string" ||
          !/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(value)))
    )
      throw new ApplicationOutputContractError("The publication contains an unsupported field.");
    return { label: contract.labels[i], type: column.type, value };
  });
  return { contract, pin, verifiedAt, fields };
}

export async function deliverResult(
  client: PoolClient,
  output: ApplicationOutputRecord,
  result: Awaited<ReturnType<typeof projectResult>>
) {
  const { contract, pin, verifiedAt, fields } = result;
  const publicationId = uuidv7();
  await client.query(
    `INSERT INTO application_publications
       (tenant_id,publication_id,application_id,contract_id,run_id,output_id,dataset_id,snapshot_id,snapshot_version,
        source_verified_at,reference_time,executed_at,fields,team_reader_ids)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [
      output.tenantId,
      publicationId,
      output.applicationId,
      contract.contractId,
      output.runId,
      output.outputId,
      pin.datasetId,
      pin.snapshotId,
      pin.version,
      verifiedAt,
      output.referenceTime,
      output.executedAt,
      JSON.stringify(fields),
      contract.team ? contract.readers.map((r) => r.userId) : null
    ]
  );
  await AuditEventStore.createInTransaction(client, {
    tenantId: output.tenantId,
    userId: null,
    sessionId: null,
    type: "application.publication_delivered",
    payload: {
      publicationId,
      contractId: contract.contractId,
      runId: output.runId,
      outputId: output.outputId,
      readerCount: contract.readers.length
    }
  });
}

// A withdrawal revokes access to a value. It does not undo delivery
// or reopen a failed run that a later publication already resolved.
// Both reader and maintainer queries join the last delivery as delivered.
export function missedRefreshSql(schedule: "c.schedule" | "a.schedule_cron") {
  // A manual run matters on a weekly report only if a reader had no
  // live history when it failed. Use clock_timestamp() when writing
  // finished_at so a lock wait cannot backdate a run to before a withdrawal.
  const scheduled = "(r.trigger_kind='schedule' OR r.refresh_retry)";
  const covered = (alias: string) => `(${alias}.reference_time>r.reference_time
    OR (${alias}.reference_time=r.reference_time AND (r.status='cancelled' OR ${alias}.published_at>=r.finished_at)))`;
  // A later withdrawal must not turn an ad hoc failure into a first miss.
  const prior = (alias: "p" | "history") => `${alias}.published_at<=r.finished_at
    AND ${notWithdrawnAt(alias, "r.finished_at")}`;
  const readerMissing = `NOT EXISTS (SELECT FROM editions history
    WHERE history.tenant_id=r.tenant_id AND history.application_id=r.application_id AND ${prior("history")})`;

  // Global history can hide a first failure for someone added later.
  // Check the same grant intersection as the reader, including across
  // revisions for scheduled failures. Skip the roster if the current
  // approval already had a result for everyone or covers this failure.
  const recipientMissing = `(r.publication_contract_id=approval.contract_id OR ${scheduled})
    AND NOT EXISTS (SELECT FROM application_publications p
      WHERE p.tenant_id=r.tenant_id AND p.contract_id=approval.contract_id
        AND (${covered("p")} OR (NOT ${scheduled} AND ${prior("p")})))
    AND EXISTS (
      WITH contracts AS (
        SELECT * FROM application_publication_contracts WHERE tenant_id=r.tenant_id AND contract_id=approval.contract_id
      ), recipients AS (
        SELECT c.contract_id,person->>'userId' AS user_id FROM contracts c
          CROSS JOIN LATERAL jsonb_array_elements(c.terms->'readers') person
          WHERE c.terms->'team'->>'mode' IS NULL
        UNION ALL ${continuingReadersSql}
      )
      SELECT FROM contracts report JOIN recipients live USING (contract_id)
      CROSS JOIN LATERAL (
        SELECT bool_or(history.contract_id=r.publication_contract_id) AS eligible,
          bool_or(${covered("history")}) AS covered,
          bool_or(history.publication_id IS NOT NULL AND ${prior("history")}) AS had_history
        FROM (
          SELECT g.contract_id,p.tenant_id,p.publication_id,p.dataset_id,p.snapshot_version,p.published_at,p.reference_time
          FROM (${readerGrants("live.user_id", "report.application_id")}) g
          LEFT JOIN application_publications p USING (tenant_id,contract_id)
          WHERE g.visible
        ) history
      ) reader
      WHERE reader.eligible AND reader.covered IS NOT TRUE
        AND (${scheduled} OR NOT reader.had_history)
    )`;
  const uncovered = `(delivered.published_at IS NULL OR NOT ${covered("delivered")})`;
  const missing = schedule === "c.schedule"
    ? `${uncovered} AND (${scheduled} OR ${schedule} IS NULL OR ${readerMissing})`
    : `(${uncovered} AND (${scheduled} OR ${schedule} IS NULL OR delivered.published_at IS NULL))
       OR (${recipientMissing})`;
  return `(r.status IN ('failed','refused')
      OR (r.status='cancelled' AND (r.error_code='superseded_by_newer_run'
        OR (r.trigger_kind='schedule' AND r.error_code='mandate_or_release_changed')))
      OR (r.status='succeeded' AND NOT EXISTS (
        SELECT FROM application_publications pub WHERE pub.tenant_id=r.tenant_id AND pub.run_id=r.run_id)))
    AND (${missing})`;
}

function notWithdrawnAt(edition: "p" | "history", cutoff?: "r.finished_at") {
  return `NOT EXISTS (SELECT FROM application_publication_withdrawals w
    WHERE w.tenant_id=${edition}.tenant_id AND w.dataset_id=${edition}.dataset_id
      ${cutoff ? `AND w.withdrawn_at<=${cutoff}` : ""}
      AND (w.publication_id=${edition}.publication_id OR w.through_version>=${edition}.snapshot_version))`;
}

export const notWithdrawnSql = notWithdrawnAt("p");

// Apply every later restriction to earlier editions. Classification can only
// increase for an existing edition. A later permission cannot expand its uses.
const levels = "ARRAY[" + reportClasses.map((value) => "'" + value + "'").join(",") + "]";
const permissionsSql = reportUses
  .map(
    (use) => `CASE WHEN bool_and(coalesce(c.terms->'permissions' ? '${use}',false)) OVER revisions THEN '${use}' END`
  )
  .join(",");

// Check the grant at publication and intersect every later signed audience.
// Only an uninterrupted continuing rule can admit newcomers to its history.
// $3 optionally limits the scan to one application. Walk signed revisions
// newest first so each row includes all restrictions that followed it.
function readerGrants(user: "$2" | "live.user_id", application: "$3" | "report.application_id") {
  return `SELECT c.tenant_id,c.application_id,c.contract_id,c.revision,c.release_id,
    c.terms->>'title' AS title,c.terms->>'definition' AS definition,(${levels})[max(array_position(${levels},c.terms->>'classification')) OVER revisions] AS classification,
    array_remove(ARRAY[${permissionsSql}],NULL) AS permissions,
    c.terms->>'use' AS use,c.terms->'candidate'->>'timezone' AS timezone,c.terms->'candidate'->>'schedule' AS schedule,
    c.terms->'candidate'->>'mandateVersion' AS mandate_version,
    CASE WHEN c.terms->'team'->>'mode' IS NULL THEN c.terms->'team'->>'teamId' END AS audience_team_id,
    row_number() OVER revisions AS position,
    bool_and(${readerEligibleSql}) OVER revisions AND min(${historyScopeSql}) OVER revisions=max(${historyScopeSql}) OVER revisions AS visible
  FROM application_publication_contracts c
  JOIN tenant_memberships m ON m.tenant_id=c.tenant_id AND m.user_id=${user}
  JOIN accounts a ON a.tenant_id=m.tenant_id AND a.user_id=m.user_id
  WHERE c.tenant_id=$1 AND a.status='active' AND (${application}::text IS NULL OR c.application_id=${application}) AND ${approvedContractSql}
  WINDOW revisions AS (PARTITION BY c.application_id ORDER BY c.revision DESC)`;
}

export const readerGrantsSql = readerGrants("$2", "$3");

export async function continuingRoster(client: PoolClient, tenantId: string) {
  return (
    await client.query<{ application_id: string; contract_id: string; user_id: string; person: string; history: string[] }>(
      `WITH latest AS (SELECT DISTINCT ON (application_id) c.* FROM application_publication_contracts c
      WHERE c.tenant_id=$1 AND ${approvedContractSql} ORDER BY application_id,revision DESC),
      contracts AS (
       SELECT c.* FROM latest c WHERE c.terms->'team'->>'mode' IS NOT NULL
         AND ${sourceNotRetiredSql})
     SELECT report.application_id,live.*,coalesce(u.email,u.display_name,u.user_id) AS person,
       CASE WHEN EXISTS (
         SELECT FROM application_audience_closures cl JOIN application_publication_contracts old USING(tenant_id,contract_id)
         WHERE cl.tenant_id=$1 AND old.application_id=report.application_id AND old.revision<report.revision
       ) THEN ARRAY(
         SELECT g.contract_id FROM (${readerGrants("live.user_id", "report.application_id")}) g
         WHERE g.position>1 AND g.visible AND EXISTS (
           SELECT FROM application_publications p WHERE p.tenant_id=$1 AND p.contract_id=g.contract_id AND ${notWithdrawnSql}
         ) ORDER BY g.revision
       ) ELSE ARRAY[]::text[] END AS history
      FROM (${continuingReadersSql}) live
      JOIN contracts report USING(contract_id)
      JOIN users u USING(user_id) ORDER BY contract_id,user_id`,
      [tenantId]
    )
  ).rows;
}

// Removing a team assignment also closes links governed by an earlier
// team approval, even if today's audience names the reader individually.
export async function teamReportLosses(client: PoolClient, tenantId: string, userId: string, teamId: string) {
  const { rows } = await client.query<{ contract_id: string; current: boolean }>(
    `WITH grants AS (${readerGrantsSql})
     SELECT DISTINCT ON (g.application_id) g.contract_id,g.position=1 AS current
       FROM grants g JOIN application_publication_contracts c USING(tenant_id,application_id,contract_id)
      WHERE g.visible AND g.audience_team_id=$4 AND ((g.position=1 AND ${sourceNotRetiredSql}) OR EXISTS (
        SELECT FROM grants past JOIN application_publications p USING (tenant_id,application_id,contract_id)
         WHERE past.application_id=g.application_id AND past.revision<=g.revision AND past.visible AND ${notWithdrawnSql}
      ))
      ORDER BY g.application_id,g.revision DESC`,
    [tenantId, userId, null, teamId]
  );
  return rows;
}

export const resultColumnsSql = `p.publication_id AS "publicationId",g.title,g.definition,g.classification,g.permissions,
  p.fields,p.source_verified_at,p.reference_time,p.executed_at,p.published_at`;

export function publishedResult(row: Record<string, unknown>) {
  return PublishedResultSchema.parse({
    publicationId: row.publicationId,
    title: row.title,
    definition: row.definition,
    classification: row.classification,
    use: Array.isArray(row.permissions) && row.permissions.length ? "reviewed" : "view_only",
    ...(Array.isArray(row.permissions) && row.permissions.length ? { permissions: row.permissions } : {}),
    fields: row.fields,
    sourceVerifiedAt: (row.source_verified_at as Date).toISOString(),
    referenceTime: (row.reference_time as Date).toISOString(),
    executedAt: (row.executed_at as Date).toISOString(),
    publishedAt: (row.published_at as Date).toISOString()
  });
}

export async function auditResultReads(client: PoolClient, tenantId: string, userId: string, publicationIds: string[]) {
  // Revalidation returns the same rows every 30 seconds. Retain the first
  // disclosure of each distinct response in a five-minute window.
  const recent = await client.query(
    "SELECT FROM audit_events WHERE tenant_id=$1 AND user_id=$2 AND event_type='application.publication_read' " +
      "AND created_at > now()-interval '5 minutes' AND payload->'publicationIds'=$3::jsonb LIMIT 1",
    [tenantId, userId, JSON.stringify(publicationIds)]
  );
  if (recent.rowCount) return;
  await AuditEventStore.createInTransaction(client, {
    tenantId,
    userId,
    sessionId: null,
    type: "application.publication_read",
    payload: { publicationIds }
  });
}

// Authorization alone is not a disclosure. Only handlers returning values
// record a read. CSV has a separate export event.
export async function authorizedResults(
  client: PoolClient,
  tenantId: string,
  viewer: DatasetViewer,
  target: { publicationId: string } | { applicationId: string }
) {
  const actor = await liveActor(client, tenantId, viewer.userId, viewer.securityVersion, true);
  const single = "publicationId" in target;
  const { rows } = await client.query(
    `WITH grants AS (${readerGrantsSql})
     SELECT ${resultColumnsSql} FROM application_publications p
     JOIN grants g USING (tenant_id,application_id,contract_id)
     WHERE p.tenant_id=$1 AND g.visible AND ${notWithdrawnSql}
       AND ($4::text IS NULL OR p.publication_id=$4)
     ORDER BY p.reference_time DESC,p.published_at DESC,p.publication_id DESC LIMIT 100`,
    [tenantId, actor.userId, single ? null : target.applicationId, single ? target.publicationId : null]
  );
  if (!rows.length) throw unavailable();
  return rows.map(publishedResult);
}

export async function readResults(
  client: PoolClient,
  tenantId: string,
  viewer: DatasetViewer,
  target: { publicationId: string } | { applicationId: string }
) {
  const results = await authorizedResults(client, tenantId, viewer, target);
  await auditResultReads(
    client,
    tenantId,
    viewer.userId,
    results.map((r) => r.publicationId)
  );
  return results;
}

// Accessible only after checking the reviewer and the source grant.
export async function reportDeliveries(client: PoolClient, tenantId: string, applicationId: string) {
  const { rows } = await client.query(
    `WITH recent AS (
 SELECT p.publication_id AS "publicationId",p.snapshot_version AS "snapshotVersion",p.snapshot_id AS "snapshotId",
  p.source_verified_at AS "sourceVerifiedAt",p.reference_time AS "referenceTime",p.published_at AS "publishedAt",
  p.run_id AS "runId",p.output_id AS "outputId",c.revision,(c.terms->'candidate'->>'releaseVersion')::int AS "releaseVersion",
  c.terms->>'classification' AS classification, r.trigger_kind AS trigger,
  coalesce(cardinality(p.team_reader_ids),jsonb_array_length(c.terms->'readers')) AS recipients,
  NOT (${notWithdrawnSql}) AS withdrawn
 FROM application_publications p JOIN application_publication_contracts c USING(tenant_id,contract_id)
 JOIN application_runs r ON r.tenant_id=p.tenant_id AND r.run_id=p.run_id
 JOIN applications a ON a.tenant_id=p.tenant_id AND a.application_id=p.application_id AND a.builder_dataset_id=p.dataset_id
 WHERE p.tenant_id=$1 AND p.application_id=$2 ORDER BY p.published_at DESC,p.publication_id LIMIT 50)
 SELECT recent.*,coalesce(e.exports,0) AS exports FROM recent
 LEFT JOIN (SELECT payload->>'publicationId' AS id,count(*)::int AS exports FROM audit_events
 WHERE tenant_id=$1 AND event_type='application.publication_exported'
 AND payload->>'publicationId' IN (SELECT "publicationId" FROM recent) GROUP BY payload->>'publicationId') e
 ON e.id=recent."publicationId"
 ORDER BY "publishedAt" DESC,"publicationId"`,
    [tenantId, applicationId]
  );
  return rows.map((row) => ({
    ...row,
    sourceVerifiedAt: row.sourceVerifiedAt.toISOString(),
    referenceTime: row.referenceTime.toISOString(),
    publishedAt: row.publishedAt.toISOString()
  }));
}

export async function withdrawalImpact(
  client: PoolClient,
  tenantId: string,
  viewer: DatasetViewer,
  datasetId: string,
  scope: WithdrawalScope,
  mode: "preview" | "commit"
) {
  const actor = await liveActor(client, tenantId, viewer.userId, viewer.securityVersion, mode === "preview");
  const owner = await client.query(
    `SELECT FROM dataset_access_grants
    WHERE tenant_id=$1 AND dataset_id=$2 AND user_id=$3 AND role='data_owner'`,
    [tenantId, datasetId, actor.userId]
  );
  if (!owner.rowCount) throw unavailable();
  const publicationId = scope.kind === "publication" ? scope.publicationId : null;
  const { rows: affected } = await client.query<{
    publicationId: string;
    outputId: string;
    readerIds: string[];
    title: string;
    referenceTime: Date;
  }>(
    `SELECT p.publication_id AS "publicationId",p.output_id AS "outputId", c.terms->>'title' AS title,
       p.reference_time AS "referenceTime",
       COALESCE(p.team_reader_ids,ARRAY(SELECT r->>'userId' FROM jsonb_array_elements(c.terms->'readers') r)) AS "readerIds"
     FROM application_publications p JOIN application_publication_contracts c USING (tenant_id,contract_id)
     WHERE p.tenant_id=$1 AND p.dataset_id=$2 AND ($3::text IS NULL OR p.publication_id=$3)
       AND ${notWithdrawnSql} ORDER BY p.publication_id`,
    [tenantId, datasetId, publicationId]
  );
  // Continuing membership can add recipients after the delivery snapshot.
  // Include observed readers and export recipients in the confirmation.
  const disclosures = await client.query<{ id: string; readers: string[]; exports: string[] }>(
    `
    WITH actions AS (
      SELECT user_id,event_type,jsonb_array_elements_text(payload->'publicationIds') AS id
      FROM audit_events WHERE tenant_id=$1 AND event_type='application.publication_read'
        AND payload->'publicationIds' ?| $2::text[]
      UNION ALL SELECT user_id,event_type,payload->>'publicationId' FROM audit_events
       WHERE tenant_id=$1 AND event_type='application.publication_exported'
         AND payload->>'publicationId'=ANY($2::text[]))
    SELECT id,array_agg(DISTINCT user_id ORDER BY user_id) AS readers,
    coalesce(array_agg(DISTINCT user_id ORDER BY user_id) FILTER (WHERE event_type='application.publication_exported'),'{}') AS exports
    FROM actions WHERE id=ANY($2::text[]) AND user_id IS NOT NULL GROUP BY id`,
    [tenantId, affected.map((p) => p.publicationId)]
  );
  const byId = new Map(disclosures.rows.map((d) => [d.id, d]));
  const publications = affected.map((p) => {
    const actions = byId.get(p.publicationId);
    const additionalReaders = actions?.readers.filter((id) => !p.readerIds.includes(id));
    return {
      ...p,
      referenceTime: p.referenceTime.toISOString(),
      ...(additionalReaders?.length && { additionalReaders }),
      ...(actions?.exports.length && { exportedBy: actions.exports })
    };
  });
  if (publicationId && !publications.length) throw unavailable();
  // A source withdrawal also retires future delivery, including signed
  // contracts that have not yet produced a result. Bind the preview to
  // those approvals and epochs so an old confirmation cannot retire new work.
  let throughVersion: number | null = null;
  let reports: { applicationId: string; epoch: number; latestRevision: number; approvedRevision: number | null }[] = [];
  if (!publicationId) {
    throughVersion = (
      await client.query<{ version: number }>(
        `SELECT COALESCE(max(version),0) AS version FROM dataset_snapshots WHERE tenant_id=$1 AND dataset_id=$2`,
        [tenantId, datasetId]
      )
    ).rows[0]!.version;
    reports = (
      await client.query<(typeof reports)[number]>(
        `SELECT a.application_id AS "applicationId",a.publication_epoch AS epoch,
              max(c.revision) AS "latestRevision",max(c.revision) FILTER (WHERE ${approvedContractSql}) AS "approvedRevision"
       FROM applications a JOIN application_publication_contracts c USING (tenant_id,application_id)
       WHERE a.tenant_id=$1 AND a.builder_dataset_id=$2
       GROUP BY a.application_id,a.publication_epoch ORDER BY a.application_id`,
        [tenantId, datasetId]
      )
    ).rows;
  }
  const affectedReports = reports.map(({ applicationId, latestRevision, approvedRevision }) => ({
    applicationId,
    latestRevision,
    approvedRevision
  }));
  const impact = { scope, throughVersion, affectedReports, publications, externalCopiesRecallable: false as const };
  const impactHash = createHash("sha256")
    // Reader activity changes incident evidence, never the scope of removal.
    // Store the latest evidence at confirmation even if it changed since preview.
    .update(
      JSON.stringify([
        tenantId,
        datasetId,
        actor.userId,
        reports.map((r) => r.epoch),
        {
          ...impact,
          publications: publications.map(({ publicationId, outputId, readerIds, title, referenceTime }) => ({
            publicationId,
            outputId,
            readerIds,
            title,
            referenceTime
          }))
        }
      ])
    )
    .digest("hex");
  return { ...impact, impactHash };
}

export async function withdrawPublication(
  client: PoolClient,
  tenantId: string,
  viewer: DatasetViewer,
  datasetId: string,
  input: WithdrawPublication
) {
  // Delivery, CSV uploads and decision writes take the same membership lock first.
  const impact = await withdrawalImpact(client, tenantId, viewer, datasetId, input.scope, "commit");
  if (impact.impactHash !== input.impactHash)
    throw new ApplicationDomainError(409, "publication_changed", "Review the updated impact.");
  const withdrawalId = uuidv7();
  const publicationId = input.scope.kind === "publication" ? input.scope.publicationId : null;
  await client.query(
    `INSERT INTO application_publication_withdrawals
       (tenant_id,withdrawal_id,dataset_id,publication_id,through_version,actor_user_id,reason,impact)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [tenantId, withdrawalId, datasetId, publicationId, impact.throughVersion, viewer.userId, input.reason, impact]
  );
  if (!publicationId)
    await client.query(
      `UPDATE applications SET publication_epoch=publication_epoch+1 WHERE tenant_id=$1 AND builder_dataset_id=$2`,
      [tenantId, datasetId]
    );
  await AuditEventStore.createInTransaction(client, {
    tenantId,
    userId: viewer.userId,
    sessionId: null,
    type: "application.publication_withdrawn",
    payload: { withdrawalId, datasetId, publicationId, publicationCount: impact.publications.length }
  });
  return withdrawalId;
}
