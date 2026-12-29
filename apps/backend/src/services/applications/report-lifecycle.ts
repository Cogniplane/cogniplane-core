import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type { PublicationReview, ReportLifecycleChange } from "@cogniplane/shared-types";
import { computeNextCronRunAt } from "../../lib/cron.js";
import { AuditEventStore } from "../audit-event-store.js";
import { ApplicationDomainError } from "./application-errors.js";
import { discardPendingEventsInTx } from "./application-events.js";
import { recordRunEventInTx } from "./application-run-events.js";
import { approvedContractSql } from "./publication-audience.js";
import { notWithdrawnSql } from "./publication-delivery.js";
import { deliveryContract, eligibleSuccessors, publicationReview, recordAudienceClosure, type ReviewActor } from "./publication-review.js";

type Context = Awaited<ReturnType<typeof publicationReview>>;
type Lifecycle = NonNullable<PublicationReview["lifecycle"]>;

const changed = () =>
  new ApplicationDomainError(
    409,
    "publication_changed",
    "The report or its approval changed. Reload the review and check the current delivery settings."
  );

// The version also binds an outstanding proposal, the owner's current grant
// and every continuing assignment, including multiple paths to one reader.
function describe(tenantId: string, context: Context): Lifecycle | undefined {
  const { app, approved, me, review, seats } = context;
  if (!approved || approved.candidate.datasetId !== app.builder_dataset_id) return;
  const state: Lifecycle = { state: app.report_state, successorId: me.owner ? app.successor_id : null };
  if (me.owner)
    state.version = createHash("sha256")
      .update(
        JSON.stringify([
          tenantId,
          review.applicationId,
          me.userId,
          me.ownerAuthority,
          app.report_version,
          approved.contractId,
          review.current?.contractId,
          review.candidate?.candidateHash,
          review.audienceClosure?.closedAt,
          review.activeTeamReaderIds,
          seats
        ])
      )
      .digest("hex");
  return state;
}

// Only reports on the same source can be successors. Resolve the latest
// approval first so a stale or withdrawn revision cannot cause a fallback.
async function successors(client: PoolClient, tenantId: string, context: Context, coolingOffMs: number, only?: string) {
  const { rows } = await client.query<{ applicationId: string; contractId: string; title: string; terms: { readerMemberships: string[] } }>(
    `SELECT a.application_id AS "applicationId",c.contract_id AS "contractId",c.terms,c.terms->>'title' AS title
     FROM applications a JOIN LATERAL (
       SELECT c.* FROM application_publication_contracts c
       WHERE c.tenant_id=a.tenant_id AND c.application_id=a.application_id AND ${approvedContractSql}
       ORDER BY c.revision DESC LIMIT 1
     ) c ON true
     WHERE a.tenant_id=$1 AND a.builder_dataset_id=$2 AND a.application_id<>$3 AND ($4::text IS NULL OR a.application_id=$4)
       AND a.report_state='active' AND a.status='active' AND a.active_release_id=c.release_id
       AND c.terms->'candidate'->>'datasetId'=$2
       AND EXISTS (SELECT FROM application_publications p WHERE p.tenant_id=a.tenant_id
         AND p.contract_id=c.contract_id AND ${notWithdrawnSql})
     ORDER BY title,a.application_id`,
    [tenantId, context.app.builder_dataset_id, context.review.applicationId, only ?? null]
  );
  // A delivery can remain readable after an approval becomes stale. New
  // links require a valid approval both at selection and at confirmation.
  if (!only) return eligibleSuccessors(client, tenantId, context.app.builder_dataset_id, context.members, rows);
  const target = rows[0];
  if (!target || !(await deliveryContract(client, tenantId, only, target.contractId, coolingOffMs))) return [];
  return [{ applicationId: only, contractId: target.contractId, title: target.title }];
}

async function resumeBlock(client: PoolClient, tenantId: string, context: Context, coolingOffMs: number, lock: boolean) {
  if (context.app.status !== "active") return "Activate the application before resuming delivery.";
  if (!context.approved || !(await deliveryContract(
    client, tenantId, context.review.applicationId, context.approved.contractId, coolingOffMs, lock
  ))) return "Resume requires a current approval and eligible readers.";
  return undefined;
}

export async function lifecyclePreview(client: PoolClient, tenantId: string, context: Context, coolingOffMs: number) {
  const lifecycle = describe(tenantId, context);
  if (!lifecycle?.version) return lifecycle;
  if (!lifecycle.successorId) lifecycle.targets = await successors(client, tenantId, context, coolingOffMs);
  else {
    const { rows } = await client.query(
      `SELECT c.terms->>'title' AS title FROM applications a
       JOIN application_publication_contracts c USING (tenant_id,application_id)
       WHERE a.tenant_id=$1 AND a.application_id=$2 AND a.builder_dataset_id=$3 AND ${approvedContractSql}
       ORDER BY c.revision DESC LIMIT 1`,
      [tenantId, lifecycle.successorId, context.app.builder_dataset_id]
    );
    lifecycle.successorTitle = rows[0]?.title;
  }
  if (lifecycle.state === "paused")
    lifecycle.resumeBlocked = await resumeBlock(client, tenantId, context, coolingOffMs, false);
  lifecycle.events = (
    await client.query(
      `WITH entries AS (
       SELECT e.action,e.contract_id,e.changed_at,e.actor_user_id,e.reason,e.successor_id,e.version
       FROM application_report_events e WHERE e.tenant_id=$1 AND e.application_id=$2
       UNION ALL
       SELECT 'close',cl.contract_id,cl.closed_at,cl.actor_user_id,cl.reason,NULL,NULL
       FROM application_audience_closures cl JOIN application_publication_contracts c USING(tenant_id,contract_id)
       WHERE cl.tenant_id=$1 AND c.application_id=$2
     )
     SELECT e.action,c.revision,e.changed_at AS "changedAt",coalesce(nullif(u.display_name,''),u.email,u.user_id) AS actor,
       e.reason,e.successor_id AS "successorId"
     FROM entries e JOIN application_publication_contracts c ON c.tenant_id=$1 AND c.contract_id=e.contract_id
     JOIN users u ON u.user_id=e.actor_user_id
     ORDER BY e.changed_at DESC,e.version DESC NULLS LAST,c.revision DESC,e.action DESC LIMIT 100`,
      [tenantId, context.review.applicationId]
    )
  ).rows.map((row) => ({ ...row, changedAt: row.changedAt.toISOString() }));
  return lifecycle;
}

// Application and membership locks serialize enqueue, claim and publication.
// A result computed before or during a hold stays internal after resumption.
async function holdRuns(client: PoolClient, tenantId: string, applicationId: string) {
  await discardPendingEventsInTx(client, tenantId, applicationId, "report_paused");
  const cancelled = await client.query<{ run_id: string }>(
    `UPDATE application_runs SET report_held=true,publication_blocked=true,status='cancelled',finished_at=clock_timestamp(),
       error_code='report_paused',error_message='Automatic report delivery stopped.'
     WHERE tenant_id=$1 AND application_id=$2 AND status='queued' AND trigger_kind<>'manual' RETURNING run_id`,
    [tenantId, applicationId]
  );
  for (const { run_id: runId } of cancelled.rows)
    await recordRunEventInTx(client, {
      tenantId,
      runId,
      eventType: "run.cancelled",
      severity: "info",
      errorClass: "report_paused"
    });
  const held = await client.query<{ run_id: string }>(
    `UPDATE application_runs SET report_held=true,publication_blocked=true
     WHERE tenant_id=$1 AND application_id=$2 AND NOT report_held AND status IN ('queued','running') RETURNING run_id`,
    [tenantId, applicationId]
  );
  for (const { run_id: runId } of held.rows)
    await recordRunEventInTx(client, { tenantId, runId, eventType: "run.held", attributes: { internalOnly: true } });
}

export async function changeReportLifecycle(
  client: PoolClient,
  tenantId: string,
  applicationId: string,
  viewer: ReviewActor,
  input: ReportLifecycleChange,
  notice?: (client: PoolClient) => Promise<void>
) {
  const context = await publicationReview(client, tenantId, applicationId, viewer);
  const { app, me, approved } = context;
  if (!me.owner) throw new ApplicationDomainError(404, "publication_unavailable", "Publication review is unavailable.");
  const previous = describe(tenantId, context);
  if (!approved || !previous?.version || previous.version !== input.version) throw changed();

  const { action, reason } = input;
  let successorId: string | null = null;
  if (action === "replace") {
    if (previous.successorId) throw changed();
    const [target] = await successors(client, tenantId, context, viewer.coolingOffMs, input.successorId);
    if (!target || target.contractId !== input.successorContractId) throw changed();
    successorId = target.applicationId;
  }
  let state: Lifecycle["state"];
  let next: string | null = null;
  let resumedAt: string | null = null;
  if (action === "pause" && previous.state === "active") {
    state = "paused";
    await holdRuns(client, tenantId, applicationId);
  } else if (action === "resume" && previous.state === "paused") {
    const blocked = await resumeBlock(client, tenantId, context, viewer.coolingOffMs, true);
    if (blocked) throw new ApplicationDomainError(409, "review_required", blocked);
    state = "active";
    // The next slot and skipped-slot cutoff must agree even across a minute boundary.
    const { rows } = await client.query<{ at: string }>("SELECT clock_timestamp()::text AS at");
    resumedAt = rows[0]!.at;
    if (app.schedule_cron) next = computeNextCronRunAt(app.schedule_cron, app.schedule_timezone, new Date(resumedAt));
  } else if ((action === "retire" && previous.state !== "retired") || action === "replace") {
    state = "retired";
    if (context.review.audienceClosure?.version) await recordAudienceClosure(client, tenantId, context, reason);
    await holdRuns(client, tenantId, applicationId);
  } else throw changed();

  const version = app.report_version + 1;
  await client.query(
    `UPDATE applications SET offered_to=NULL,report_state=$3,report_version=$4,next_run_at=$5,successor_id=$6,
       report_resumed_at=COALESCE($7::timestamptz,report_resumed_at),updated_at=now()
     WHERE tenant_id=$1 AND application_id=$2`,
    [tenantId, applicationId, state, version, next, successorId, resumedAt]
  );
  await client.query(
    `INSERT INTO application_report_events(tenant_id,application_id,version,action,contract_id,actor_user_id,reason,successor_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [tenantId, applicationId, version, action, approved.contractId, me.userId, reason, successorId]
  );
  await AuditEventStore.createInTransaction(client, {
    tenantId,
    userId: me.userId,
    sessionId: null,
    type: "application.report_lifecycle",
    payload: {
      applicationId,
      contractId: approved.contractId,
      version,
      action,
      ...(action === "replace" && { successorId, successorContractId: input.successorContractId })
    },
    alsoInTransaction: notice
  });
}
