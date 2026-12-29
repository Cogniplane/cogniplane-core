import { permits, type RefreshProblem, type ReportTasks } from "@cogniplane/shared-types";
import type { PoolClient } from "pg";
import type { DatasetViewer } from "./dataset-store.js";
import { missedRefreshSql, notWithdrawnSql } from "./publication-delivery.js";
import { deliveryContract } from "./publication-review.js";
import { applicationAccess, datasetAccess, liveActor, sourcePresetsSql, validOfferSql } from "./work-access.js";

// A successful internal run is not proof that the reviewed result reached readers.
// Compare against actual publications and keep the failure visible during a retry.
export async function refreshProblems(
  client: PoolClient,
  tenantId: string,
  actor: DatasetViewer,
  coolingOffMs: number,
  applicationId?: string
): Promise<RefreshProblem[]> {
  const { rows } = await client.query(
    `SELECT a.application_id,a.name,least(a.next_run_at,pending.slot) AS next_run_at,
        least(a.next_run_at,pending.slot) <= now() AS overdue,approval.contract_id,
        d.tenant_id,d.dataset_id,d.name AS source_name,d.sensitivity,d.source_kind,g.role AS grant_role,g.can_upload,
        ${sourcePresetsSql("g")} AS work_presets,
        contact.name AS source_owner, good.source_verified_at,
        problem.run_id,problem.reference_time,problem.error_code,problem.error_message,problem.status,pending.retrying
     FROM applications a
     JOIN LATERAL (
       SELECT c.contract_id,min(signed.decided_at) OVER () AS decided_at FROM application_publication_contracts c
       JOIN application_publication_decisions signed USING (tenant_id,contract_id)
       WHERE c.tenant_id=a.tenant_id AND c.application_id=a.application_id
         AND signed.kind IN ('audience','solo') AND signed.outcome='approve'
       ORDER BY c.revision DESC LIMIT 1
     ) approval ON true
     JOIN datasets d ON d.tenant_id=a.tenant_id AND d.dataset_id=a.builder_dataset_id
     LEFT JOIN dataset_access_grants g ON g.tenant_id=d.tenant_id AND g.dataset_id=d.dataset_id AND g.user_id=$2
     LEFT JOIN LATERAL (
       SELECT COALESCE(u.display_name,u.email) AS name FROM dataset_access_grants owner
       JOIN tenant_memberships m USING (tenant_id,user_id) JOIN accounts ac USING (tenant_id,user_id)
       JOIN users u ON u.user_id=owner.user_id
       WHERE owner.tenant_id=d.tenant_id AND owner.dataset_id=d.dataset_id AND owner.role='data_owner' AND ac.status='active'
       ORDER BY (m.role='member') DESC,u.display_name NULLS LAST,owner.user_id LIMIT 1
     ) contact ON true
     LEFT JOIN LATERAL (
       SELECT p.source_verified_at,p.reference_time,p.published_at FROM application_publications p
       WHERE p.tenant_id=a.tenant_id AND p.application_id=a.application_id AND ${notWithdrawnSql}
       ORDER BY p.reference_time DESC,p.published_at DESC,p.publication_id DESC LIMIT 1
     ) good ON true
     LEFT JOIN LATERAL (
       SELECT p.reference_time,p.published_at,p.contract_id,${notWithdrawnSql} AS live FROM application_publications p
       WHERE p.tenant_id=a.tenant_id AND p.application_id=a.application_id
       ORDER BY p.reference_time DESC,p.published_at DESC,p.publication_id DESC LIMIT 1
     ) delivered ON true
     LEFT JOIN LATERAL (
       SELECT count(*)>0 AS retrying,
         min(r.schedule_slot_at) FILTER (WHERE r.trigger_kind='schedule' AND r.timezone=a.schedule_timezone
           AND (delivered.reference_time IS NULL OR r.schedule_slot_at>delivered.reference_time)) AS slot
       FROM application_runs r WHERE r.tenant_id=a.tenant_id AND r.application_id=a.application_id
         AND NOT r.report_held AND r.release_id=a.active_release_id AND r.mandate_version=a.mandate_version AND r.status IN ('queued','running')
     ) pending ON true
     LEFT JOIN LATERAL (
       SELECT r.run_id,r.reference_time,r.error_code,r.error_message,r.status FROM application_runs r
       WHERE r.tenant_id=a.tenant_id AND r.application_id=a.application_id AND r.timezone=a.schedule_timezone
         AND (r.trigger_kind='schedule' OR r.refresh_retry
           OR (r.release_id=a.active_release_id AND r.mandate_version=a.mandate_version))
         AND ${missedRefreshSql("a.schedule_cron")}
         AND NOT r.report_held AND (r.publication_contract_id IS NOT NULL OR r.created_at>=approval.decided_at)
       ORDER BY r.reference_time DESC,r.finished_at DESC,r.run_id DESC LIMIT 1
     ) problem ON true
     WHERE a.tenant_id=$1 AND a.maintainer_user_id=$2 AND ($3::text IS NULL OR a.application_id=$3)
       AND a.status='active' AND a.report_state='active'
     ORDER BY a.name,a.application_id`,
    [tenantId, actor.userId, applicationId ?? null]
  );
  const problems: RefreshProblem[] = [];
  for (const row of rows) {
    const access = datasetAccess(row, actor.role);
    const denied = row.sensitivity === "restricted" && !row.grant_role;
    const needsReview =
      !denied && !(await deliveryContract(client, tenantId, row.application_id, row.contract_id, coolingOffMs, false));
    if (!denied && !needsReview && !row.run_id && !row.overdue) continue;
    problems.push({
      applicationId: row.application_id,
      name: row.name,
      cause: denied ? "access" : needsReview ? "review" : causeOf(row),
      needsReview,
      ...(!denied && !needsReview && row.error_code && causeOf(row) === "failed"
        ? { failureAdvice: runFailureAdvice(row.error_code) }
        : {}),
      ...(!denied &&
      !needsReview &&
      row.error_code === "invalid_dataset_values" &&
      /^Row [0-9]+ column "[^"\r\n]{1,128}" is not a valid (integer|number|timestamp|boolean)\.$/.test(row.error_message)
        ? { inputIssue: row.error_message }
        : {}),
      runId: denied ? null : row.run_id,
      referenceTime: denied ? null : ((row.reference_time ?? (row.overdue ? row.next_run_at : null))?.toISOString() ?? null),
      sourceVerifiedAt: denied ? null : (row.source_verified_at?.toISOString() ?? null),
      sourceName: denied ? null : row.source_name,
      sourceOwner: row.source_owner,
      canUpload: permits(access, "upload_csv"),
      retrying: !denied && row.retrying
    });
  }
  return problems;
}

// Only return fixed messages. Executor and policy errors can contain private data.
export function runFailureAdvice(code: string): string {
  switch (code) {
    case "policy_kill_switch":
      return "Policy Center blocked this run. Ask an administrator to review the policy before retrying.";
    case "daily_budget_exceeded":
      return "The daily execution budget is exhausted. Wait for the next day or ask an administrator to check the limit.";
    case "runtime_version_mismatch":
    case "attempt_lease_expired":
      return "Ask an administrator to check the worker and its runtime before retrying.";
    case "mandate_or_release_changed":
    case "mandate_or_release_invalid":
    case "superseded_by_newer_run":
      return "Another run or release replaced this run. Check the latest delivery before retrying.";
    case "output_contract_mismatch":
      return "The result did not match the approved columns. Ask the author to check the calculation.";
    case "snapshot_checksum_mismatch":
    case "input_size_limit_exceeded":
      return "Ask the data owner to check the CSV and upload a valid replacement.";
    case "stale_dataset_snapshot":
      return "The source was too old. Upload a current CSV before retrying.";
    case "publication_review_required":
      return "Ask the author to check the publication approval.";
    default:
      return "The run did not finish. Ask an administrator to check the run history.";
  }
}

function causeOf(row: { run_id: string | null; status: string; error_code: string }): RefreshProblem["cause"] {
  if (!row.run_id) return "overdue";
  if (row.status === "succeeded") return "failed";
  if (row.error_code === "stale_dataset_snapshot") return "stale";
  if (
    [
      "expired_dataset_snapshot",
      "missing_dataset_snapshot",
      "missing_required_columns",
      "invalid_dataset_values",
      "future_dataset_snapshot"
    ].includes(row.error_code)
  )
    return "input";
  return "failed";
}

export async function reportTasks(
  client: PoolClient,
  tenantId: string,
  viewer: DatasetViewer,
  coolingOffMs: number
): Promise<ReportTasks> {
  const actor = await liveActor(client, tenantId, viewer.userId, viewer.securityVersion, true);
  // Routing a handover never requires a grant to view the report or source.
  const { rows } = await client.query(
    `SELECT a.tenant_id,a.application_id,a.name,a.schedule_cron,a.schedule_timezone,a.report_state,
       ac.user_id IS NULL AS unassigned,a.maintainer_user_id,a.responsibility_version,a.offered_to,${validOfferSql} AS valid_offer,COALESCE(u.display_name,u.email) AS maintainer_name
     FROM applications a
     LEFT JOIN tenant_memberships m ON m.tenant_id=a.tenant_id AND m.user_id=a.maintainer_user_id
     LEFT JOIN accounts ac ON ac.tenant_id=m.tenant_id AND ac.user_id=m.user_id AND ac.status='active'
     LEFT JOIN users u ON u.user_id=ac.user_id
     WHERE a.tenant_id=$1 AND a.status<>'archived' AND a.builder_dataset_id IS NOT NULL
       AND (a.offered_to=$2 OR ($3 AND ac.user_id IS NULL)) ORDER BY a.name,a.application_id`,
    [tenantId, actor.userId, actor.role === "owner"]
  );
  const assignments = rows
    .filter((row) => row.valid_offer || (actor.role === "owner" && row.unassigned))
    .map((row) => {
      const access = applicationAccess(row, actor);
      return {
        applicationId: row.application_id,
        name: row.name,
        ...(row.report_state !== "active" && { reportState: row.report_state }),
        scheduleCron: row.schedule_cron,
        scheduleTimezone: row.schedule_timezone,
        maintainerName: row.maintainer_name,
        maintainerUserId: row.maintainer_user_id,
        offeredTo: row.valid_offer || actor.role === "owner" ? row.offered_to : null,
        ...(actor.role === "owner" && row.offered_to && !row.valid_offer && { offerBlocked: true as const }),
        responsibilityVersion: row.responsibility_version,
        access: { ...access, decisions: access.decisions.filter((d) => d.action === "offer" || d.action === "accept") }
      };
    });
  return { assignments, refreshes: await refreshProblems(client, tenantId, actor, coolingOffMs) };
}
