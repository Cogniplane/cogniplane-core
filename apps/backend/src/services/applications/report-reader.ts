import type { PoolClient } from "pg";
import type { ReaderReport, ReportTiming, SharedReport } from "@cogniplane/shared-types";
import { computeNextCronRunAt } from "../../lib/cron.js";
import { ApplicationDomainError } from "./application-errors.js";
import type { DatasetViewer } from "./dataset-store.js";
import { liveActor } from "./work-access.js";
import { deliveryContract } from "./publication-review.js";
import {
  auditResultReads,
  missedRefreshSql,
  notWithdrawnSql,
  publishedResult,
  readerGrantsSql,
  resultColumnsSql
} from "./publication-delivery.js";

type Schedule = {
  timezone: string;
  schedule: string | null;
  active: boolean;
  reference_time: Date | null;
  failed_at: Date | null;
  next_run_at?: Date | null;
  latest_withdrawn: boolean;
  report_state?: "active" | "paused" | "retired";
  report_resumed_at?: Date | null;
};

// The source age limit is checked at execution. A weekly result does not
// become stale the next day just because its input limit was 24 hours.
export function reportTiming(row: Schedule, observedAt = new Date()): ReportTiming {
  const now = row.report_resumed_at && row.report_resumed_at > observedAt ? row.report_resumed_at : observedAt;
  const { timezone, schedule, reference_time, failed_at } = row;
  const nextUpdateAt =
    row.active && (!row.report_state || row.report_state === "active") && schedule
      ? computeNextCronRunAt(schedule, timezone, now)
      : null;
  const timing = (state: ReportTiming["state"], missedAt: string | null = null): ReportTiming => ({
    state,
    ...(row.latest_withdrawn && (state === "failed" || state === "late" || state === "retired" || state === "paused")
      ? { latestWithdrawn: true as const }
      : {}),
    timezone,
    nextUpdateAt,
    missedAt
  });
  if (row.report_state === "retired" || row.report_state === "paused") return timing(row.report_state);
  if (!row.active) return timing(row.latest_withdrawn ? "latest_withdrawn" : "paused");
  if (failed_at) return timing("failed", failed_at.toISOString());
  if (schedule && row.next_run_at && row.next_run_at <= now && (!reference_time || row.next_run_at > reference_time))
    return timing("late", row.next_run_at.toISOString());
  if (row.latest_withdrawn) return timing("latest_withdrawn");
  if (!reference_time) return timing("waiting");
  if (!schedule) return timing("unscheduled");
  const expected = computeNextCronRunAt(
    schedule,
    timezone,
    row.report_resumed_at && row.report_resumed_at > reference_time ? row.report_resumed_at : reference_time
  );
  if (expected && Date.parse(expected) <= now.getTime()) return timing("late", expected);
  if (row.report_resumed_at && row.report_resumed_at > reference_time) {
    const first = computeNextCronRunAt(schedule, timezone, reference_time);
    if (first && Date.parse(first) <= row.report_resumed_at.getTime()) return timing("skipped", first);
  }
  return timing("current");
}

const unavailable = () => new ApplicationDomainError(404, "publication_unavailable", "This report is unavailable.");

// Rank only the actor's own editions. Withdrawal markers can explain a
// formerly authorized link, but no withdrawn value is selected.
const editionsSql = `WITH grants AS (${readerGrantsSql}), editions AS (
  SELECT p.tenant_id,p.application_id,p.publication_id,p.contract_id,p.dataset_id,p.snapshot_version,p.reference_time,p.published_at,
    ${notWithdrawnSql} AS live
  FROM application_publications p JOIN grants g USING (tenant_id,application_id,contract_id)
  WHERE p.tenant_id=$1 AND g.visible
), ranked AS (
  SELECT *,row_number() OVER recent AS ordinal,
    count(*) FILTER (WHERE live) OVER recent AS position
  FROM editions WINDOW recent AS (PARTITION BY application_id ORDER BY reference_time DESC,published_at DESC,publication_id DESC)
)`;

// Carry a scheduled miss across revisions only for readers who retained
// access continuously. A new reader cannot infer an earlier run.
const visibleRunSql = `NOT r.report_held
  AND r.tenant_id=c.tenant_id AND r.application_id=c.application_id
  AND r.timezone=c.timezone AND (r.publication_contract_id=c.contract_id
    OR ((r.trigger_kind='schedule' OR r.refresh_retry) AND EXISTS (
      SELECT FROM grants past WHERE past.tenant_id=c.tenant_id AND past.application_id=c.application_id
        AND past.contract_id=r.publication_contract_id AND past.visible)))`;

const timingSql = `c.timezone,c.schedule,app.report_state,app.report_resumed_at,
  (NOT delivered.live AND (p.publication_id IS NOT NULL OR delivered.contract_id=c.contract_id)) AS latest_withdrawn,
  least(app.next_run_at,(SELECT min(r.schedule_slot_at) FROM application_runs r
    WHERE ${visibleRunSql}
      AND r.trigger_kind='schedule' AND r.status IN ('queued','running')
      AND (delivered.reference_time IS NULL OR r.schedule_slot_at>delivered.reference_time))) AS next_run_at,
  (app.status='active' AND app.active_release_id=c.release_id AND app.schedule_cron IS NOT DISTINCT FROM c.schedule
    AND app.mandate_version::text=c.mandate_version AND app.schedule_timezone=c.timezone) AS active,
  CASE WHEN p.publication_id IS NULL OR e.position=1 THEN (SELECT r.reference_time FROM application_runs r
   WHERE ${visibleRunSql}
     AND ${missedRefreshSql("c.schedule")}
   ORDER BY r.reference_time DESC LIMIT 1) END AS failed_at`;

export async function sharedReports(
  client: PoolClient,
  tenantId: string,
  viewer: DatasetViewer,
  coolingOffMs: number
): Promise<SharedReport[]> {
  const actor = await liveActor(client, tenantId, viewer.userId, viewer.securityVersion, true);
  const { rows } = await client.query(
    `${editionsSql}
     SELECT c.application_id,c.contract_id AS current_contract,c.title AS approved_title,
       ${timingSql},${resultColumnsSql}
     FROM grants c
     JOIN applications app ON app.tenant_id=c.tenant_id AND app.application_id=c.application_id
     LEFT JOIN ranked delivered ON delivered.tenant_id=c.tenant_id AND delivered.application_id=c.application_id AND delivered.ordinal=1
     LEFT JOIN ranked e ON e.tenant_id=c.tenant_id AND e.application_id=c.application_id AND e.live AND e.position=1
     LEFT JOIN application_publications p ON p.tenant_id=e.tenant_id AND p.publication_id=e.publication_id
     LEFT JOIN grants g ON g.tenant_id=p.tenant_id AND g.contract_id=p.contract_id
     WHERE c.tenant_id=$1 AND c.visible AND c.position=1
     ORDER BY p.published_at DESC NULLS LAST,c.application_id`,
    [tenantId, actor.userId, null]
  );
  const reports: SharedReport[] = [];
  const ids: string[] = [];
  for (const row of rows) {
    row.active &&= Boolean(
      await deliveryContract(client, tenantId, row.application_id, row.current_contract, coolingOffMs, false)
    );
    const timing = reportTiming(row);
    if (row.publicationId) {
      ids.push(row.publicationId);
      reports.push({ reportId: row.application_id, timing, latest: publishedResult(row) });
    } else if (row.active && (timing.state === "failed" || timing.state === "late")) {
      reports.push({ reportId: row.application_id, timing, latest: null, title: row.approved_title });
    }
  }
  if (ids.length) await auditResultReads(client, tenantId, actor.userId, ids);
  return reports;
}

export async function readerReport(
  client: PoolClient,
  tenantId: string,
  viewer: DatasetViewer,
  applicationId: string,
  publicationId: string | undefined,
  coolingOffMs: number
): Promise<ReaderReport> {
  const actor = await liveActor(client, tenantId, viewer.userId, viewer.securityVersion, true);
  const { rows } = await client.query(
    `${editionsSql}
     SELECT c.contract_id AS current_contract,c.title AS approved_title,
       u.display_name AS contact_name,u.email AS contact_email,
       app.successor_id,app.builder_dataset_id,e.publication_id AS edition,e.live,
       ${timingSql},${resultColumnsSql}
     FROM grants c
     JOIN applications app ON app.tenant_id=c.tenant_id AND app.application_id=c.application_id
     LEFT JOIN tenant_memberships owner ON owner.tenant_id=c.tenant_id AND owner.user_id=app.maintainer_user_id
     LEFT JOIN accounts active_owner ON active_owner.tenant_id=owner.tenant_id AND active_owner.user_id=owner.user_id AND active_owner.status='active'
     LEFT JOIN users u ON u.user_id=active_owner.user_id
     LEFT JOIN ranked delivered ON delivered.tenant_id=c.tenant_id AND delivered.application_id=c.application_id AND delivered.ordinal=1
     LEFT JOIN ranked e ON e.tenant_id=c.tenant_id AND e.application_id=c.application_id
       AND ((e.live AND e.position<=100) OR e.publication_id=$4 OR e.ordinal=1)
     LEFT JOIN application_publications p ON e.live AND p.tenant_id=e.tenant_id AND p.publication_id=e.publication_id
     LEFT JOIN grants g ON g.tenant_id=p.tenant_id AND g.contract_id=p.contract_id
     WHERE c.tenant_id=$1 AND c.application_id=$3 AND c.visible AND c.position=1
     ORDER BY p.reference_time DESC NULLS LAST,p.published_at DESC,p.publication_id DESC`,
    [tenantId, actor.userId, applicationId, publicationId ?? null]
  );
  const latest = rows[0];
  if (!latest) throw unavailable();
  const selected = publicationId ? rows.find((r) => r.edition === publicationId) : latest;
  if (!selected) throw unavailable();
  // An exact withdrawn link stays withdrawn. A newly signed replacement
  // with no live history has its own first refresh and no previous value.
  const withdrawn = selected.edition && !selected.live;
  if (withdrawn && publicationId) return { status: "withdrawn" };
  const contact =
    latest.contact_name || latest.contact_email ? { name: latest.contact_name, email: latest.contact_email } : null;
  latest.active &&= Boolean(
    await deliveryContract(client, tenantId, applicationId, latest.current_contract, coolingOffMs, false)
  );
  const timing = reportTiming(latest);
  // Never use the predecessor's audience to name or open the new report.
  const successor =
    latest.successor_id &&
    (
      await client.query<{ reportId: string; title: string }>(
        `WITH grants AS (${readerGrantsSql})
     SELECT g.application_id AS "reportId",g.title FROM grants g
     JOIN applications a USING (tenant_id,application_id)
     WHERE g.tenant_id=$1 AND g.position=1 AND g.visible
       AND a.builder_dataset_id=$4 AND EXISTS (SELECT FROM application_publications p
         WHERE p.tenant_id=g.tenant_id AND p.contract_id=g.contract_id AND ${notWithdrawnSql})`,
        [tenantId, actor.userId, latest.successor_id, latest.builder_dataset_id]
      )
    ).rows[0];
  // A general link may point forward without disclosing stale or withdrawn
  // details. An exact withdrawn edition has already returned above.
  if (successor && (withdrawn || (!selected.edition && !latest.active)))
    return { status: "replaced", withdrawn: Boolean(withdrawn), successor };
  if (withdrawn && (!latest.active || ["latest_withdrawn", "retired", "paused"].includes(timing.state)))
    return { status: "withdrawn" };
  if (!selected.edition || withdrawn) {
    // An approved reader may follow a link before the first delivery.
    // Do not expose stale proposals, withdrawn sources or unsigned changes.
    if (!latest.active) throw unavailable();
    return { status: "empty", title: latest.approved_title, timing, contact, ...(successor && { successor }) };
  }
  const periods = rows.filter((r) => r.live).map(publishedResult);
  await auditResultReads(
    client,
    tenantId,
    actor.userId,
    periods.map((r) => r.publicationId)
  );
  return {
    status: "available",
    timing,
    contact,
    periods,
    selectedId: selected.edition,
    ...(successor && { successor })
  };
}
