import { createHash } from "node:crypto";
import type { PoolClient, QueryResultRow } from "pg";
import {
  allowedReportUses,
  PublicationCandidateSchema,
  PublicationContractSchema,
  type ApplicationManifest,
  type ClosePublicationAudience,
  type DecidePublication,
  type PublicationCandidate,
  type PublicationContract,
  type PublicationReview,
  type SubmitPublication
} from "@cogniplane/shared-types";
import { uuidv7 } from "../../lib/uuid.js";
import { AuditEventStore } from "../audit-event-store.js";
import { ApplicationDomainError } from "./application-errors.js";
import { freshnessLimit } from "./input-contract.js";
import { computeReleaseHash } from "./application-sql.js";
import { assertReadableDatasetsInTx, type DatasetViewer } from "./dataset-store.js";
import {
  activeTeamReaders,
  teamReadersByContract,
  approvedContractSql,
  continuingSeats,
  publicationTeams,
  readerMembershipSql,
  sourceNotRetiredSql
} from "./publication-audience.js";
import { liveActor, manager } from "./work-access.js";

type Member = {
  userId: string;
  name: string;
  role: string;
  owner: boolean;
  reviewer: boolean;
  submit: boolean;
  reviewCooled: boolean;
  ownerCooled: boolean;
  reviewAuthority: string;
  ownerAuthority: string;
  submissionAuthority: string;
  membership: string;
};
type Decision = PublicationReview["decisions"][number];
type Kind = DecidePublication["kind"];
export type ReviewActor = DatasetViewer & { coolingOffMs: number };
export type DecisionProof = "strong" | "step_up" | "development";
const unavailable = () =>
  new ApplicationDomainError(404, "publication_unavailable", "Publication review is unavailable.");
const person = (member: Member) => ({ userId: member.userId, name: member.name });

function grouped<T>(rows: T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

// Only a passing run of every active synthetic case on this exact release
// may supply preview values. The browser cannot provide test evidence.
async function testEvidence(client: PoolClient, tenantId: string, apps: Record<string, unknown>[]) {
  const { rows } = await client.query(
    `SELECT tc.application_id,tc.test_case_id AS "testCaseId",tc.name,tc.reference_time AS "referenceTime",tc.timezone,
            tr.evidence_epoch,encode(sha256(convert_to(f.inputs_json::text,'UTF8')),'hex') AS fixture_digest,
            tr.result_id AS "resultId",tr.executed_at AS "testedAt",tr.actual_rows_json->0 AS row,
            tr.passed AND tr.actual_row_count=1 AND jsonb_array_length(tr.actual_rows_json)=1
              AND f.fixture_id IS NOT NULL AND f.erased_at IS NULL AS valid
       FROM application_test_cases tc
       JOIN unnest($2::text[], $3::text[], $4::text[]) AS selected(application_id,release_id,revision_hash)
         USING (application_id)
       LEFT JOIN application_test_fixtures f USING (tenant_id,application_id,fixture_id)
       LEFT JOIN application_test_results tr ON tr.tenant_id=tc.tenant_id AND tr.application_id=tc.application_id
         AND tr.test_case_id=tc.test_case_id AND tr.release_id=selected.release_id AND tr.revision_hash=selected.revision_hash
       WHERE tc.tenant_id=$1 AND tc.status='active' ORDER BY tc.test_case_id`,
    [tenantId, apps.map(a => a.application_id), apps.map(a => a.active_release_id), apps.map(a => a.revision_hash)]
  );
  return grouped(rows, row => row.application_id);
}

function candidate(app: Record<string, unknown>, rows: QueryResultRow[] = []): PublicationCandidate | null {
  if (app.status !== "active" || !app.active_release_id) return null;
  if (!rows.length || rows.some((r) => !r.valid)) return null;
  const manifest = app.manifest_json as ApplicationManifest;
  const input = manifest.inputs[0];
  const types = input?.columnTypes;
  if (
    app.release_status !== "approved" ||
    app.release_mandate !== app.mandate_version ||
    manifest.executor !== "e2b_duckdb" ||
    manifest.inputs.length !== 1 ||
    input?.datasetId !== app.builder_dataset_id ||
    !types ||
    input.requiredColumns.some((name) => !Object.hasOwn(types, name) || types[name] === "unknown") ||
    manifest.actions?.length ||
    manifest.eventCondition ||
    manifest.declaredActions?.length ||
    manifest.outputColumns.length > 50 ||
    manifest.outputColumns.some((c) => c.type === "unknown" || c.type === "text") ||
    computeReleaseHash({
      sqlQuery: String(app.sql_query),
      manifest,
      metricDefinition: String(app.metric_definition),
      mandateVersion: Number(app.mandate_version),
      engineVersion: String(app.engine_version),
      templateVersion: String(app.template_version)
    }) !== app.revision_hash
  )
    return null;
  const evidence = rows.map((r) => ({
    testCaseId: r.testCaseId,
    name: r.name,
    timezone: r.timezone,
    row: r.row,
    resultId: r.resultId,
    referenceTime: r.referenceTime.toISOString(),
    testedAt: r.testedAt.toISOString()
  }));
  const payload = {
    releaseId: app.active_release_id,
    releaseVersion: app.version,
    revisionHash: app.revision_hash,
    mandateVersion: app.mandate_version,
    datasetId: app.builder_dataset_id,
    sourceName: app.source_name,
    sourceClassification: app.sensitivity,
    sql: app.sql_query,
    metric: app.metric_definition,
    columns: manifest.outputColumns,
    schedule: app.schedule_cron,
    timezone: app.schedule_timezone,
    maxAgeSeconds: freshnessLimit(input.maxAgeSeconds, app.max_freshness_seconds as number | null),
    evidence
  };
  // Keep execution IDs and timestamps for the audit, but a passing rerun
  // of the same synthetic inputs and outputs does not change the terms.
  const binding = evidence.map((e, i) => [
    e.testCaseId,
    e.name,
    e.referenceTime,
    e.timezone,
    rows[i].fixture_digest,
    rows[i].evidence_epoch,
    e.row
  ]);
  const candidateHash = createHash("sha256")
    .update(JSON.stringify([app.publication_epoch, { ...payload, evidence: binding }]))
    .digest("hex");
  return PublicationCandidateSchema.parse({ ...payload, candidateHash });
}

async function participants(
  client: PoolClient,
  tenantId: string,
  datasetId: string,
  coolingOffMs: number,
  restricted: boolean,
  lock: boolean
) {
  const { rows } = await client.query<Member>(
    `SELECT m.user_id AS "userId",m.role,COALESCE(u.display_name || ' · ' || u.email,u.email,u.display_name,m.user_id) AS name,
       ${readerMembershipSql} AS membership,
       g.role='data_owner' AS owner,g.can_review AS reviewer,g.can_build AND g.can_submit AS submit,
       greatest(m.role_granted_at,coalesce(g.reviewer_since,g.updated_at)) <= now()-$3::float8 * interval '1 millisecond' AS "reviewCooled",
       greatest(m.role_granted_at,coalesce(g.owner_since,g.updated_at)) <= now()-$3::float8 * interval '1 millisecond' AS "ownerCooled",
       concat_ws('/',(${readerMembershipSql}),extract(epoch FROM m.role_granted_at),
         extract(epoch FROM coalesce(g.reviewer_since,g.updated_at))) AS "reviewAuthority",
       concat_ws('/',(${readerMembershipSql}),extract(epoch FROM m.role_granted_at),
         extract(epoch FROM coalesce(g.owner_since,g.updated_at))) AS "ownerAuthority",
       concat_ws('/',(${readerMembershipSql}),extract(epoch FROM m.role_granted_at),
         CASE WHEN m.role NOT IN ('admin','owner') THEN extract(epoch FROM coalesce(g.submitter_since,g.updated_at))
           WHEN $4 THEN extract(epoch FROM coalesce(g.access_since,g.updated_at)) END) AS "submissionAuthority"
     FROM tenant_memberships m JOIN accounts a USING (tenant_id,user_id) JOIN users u USING (user_id)
     LEFT JOIN dataset_access_grants g ON g.tenant_id=m.tenant_id AND g.user_id=m.user_id AND g.dataset_id=$2
     WHERE m.tenant_id=$1 AND a.status='active' ORDER BY name,m.user_id ${lock ? "FOR SHARE OF a" : ""}`,
    [tenantId, datasetId, coolingOffMs, restricted]
  );
  return new Map(rows.map((m) => [m.userId, m]));
}

function authority(member: Member, kind: Kind) {
  return kind === "calculation" ? member.reviewAuthority : member.ownerAuthority;
}

function eligible(member: Member, kind: Kind, conflicts: Set<string>, solo: boolean) {
  if (!(kind === "calculation" ? member.reviewCooled : member.ownerCooled)) return false;
  if (kind === "solo") return solo && member.role === "owner" && member.owner;
  if (conflicts.has(member.userId)) return false;
  return kind === "calculation" ? member.reviewer : member.owner;
}

async function reviewApplications(client: PoolClient, tenantId: string, applicationIds: string[], lock: boolean) {
  return (
    await client.query(
      `SELECT a.*,d.name AS source_name,d.sensitivity,d.max_freshness_seconds,
       r.version,r.status AS release_status,r.mandate_version AS release_mandate,r.revision_hash,r.manifest_json,
       r.sql_query,r.metric_definition,r.engine_version,r.template_version,
       r.created_by_user_id AS author,r.submitted_by_user_id AS submitter,
       (SELECT count(*) FROM accounts ac WHERE ac.tenant_id=a.tenant_id)=1 AS sole
     FROM applications a JOIN datasets d ON d.tenant_id=a.tenant_id AND d.dataset_id=a.builder_dataset_id
     LEFT JOIN application_releases r ON r.tenant_id=a.tenant_id AND r.application_id=a.application_id AND r.release_id=a.active_release_id
     WHERE a.tenant_id=$1 AND a.application_id=ANY($2::text[]) AND d.source_kind='csv_upload' ${lock ? "FOR UPDATE OF a" : ""}`,
      [tenantId, applicationIds]
    )
  ).rows;
}

async function signatures(client: PoolClient, tenantId: string, contractIds: string[]) {
  return (
    await client.query<Decision & { authority: string }>(
      `SELECT contract_id AS "contractId",kind,outcome,reason,authority_version AS authority,
       jsonb_build_object('userId',actor_user_id,'name',actor_name) AS actor,
       decided_at AS "decidedAt" FROM application_publication_decisions
       WHERE tenant_id=$1 AND contract_id=ANY($2::text[]) ORDER BY CASE kind WHEN 'calculation' THEN 1 ELSE 2 END`,
      [tenantId, contractIds]
    )
  ).rows;
}

function validateReview(
  app: Record<string, unknown>,
  release: PublicationCandidate | null,
  current: PublicationContract,
  memberships: string[],
  members: Map<string, Member>,
  decisions: Awaited<ReturnType<typeof signatures>>,
  soloAvailable: boolean,
  activeTeamReaderIds?: string[]
) {
  const conflicts = new Set(
    [app.author, app.submitter, app.created_by_user_id, current.submittedBy.userId].map(String)
  );
  const solo = current.policy === "sole_owner_self_only";
  const invalid = (error: string) => ({ error, conflicts, solo });
  if (!release || release.candidateHash !== current.candidate.candidateHash)
    return invalid("The release, schedule or test evidence changed. Submit a new revision.");
  // Rejoining with the same account must not restore an earlier audience grant.
  if (activeTeamReaderIds) {
    if (!activeTeamReaderIds.length)
      return invalid(
        current.team?.mode
          ? "No eligible readers remain. Approve a member in Teams to resume delivery."
          : "No approved team readers remain. Submit a new revision."
      );
  } else if (!current.team && current.readers.some((r, i) => members.get(r.userId)?.membership !== memberships[i]))
    return invalid("A named reader's membership changed. Review the audience again.");
  if (solo && !soloAvailable) return invalid("This organization no longer qualifies for sole-owner review.");
  for (const d of decisions) {
    const signer = members.get(d.actor.userId);
    if (!signer || authority(signer, d.kind) !== d.authority || !eligible(signer, d.kind, conflicts, soloAvailable))
      return invalid("An earlier reviewer's authority changed. Submit a new revision.");
    conflicts.add(signer.userId);
  }
  return { error: null, conflicts, solo };
}

export const latestApprovalSql = (
  application: "$2" | "$3" = "$3"
) => `SELECT c.contract_id FROM application_publication_contracts c
  WHERE c.tenant_id=$1 AND c.application_id=${application} AND ${approvedContractSql}
  ORDER BY c.revision DESC LIMIT 1`;

// The worker holds the membership and application locks. Read-only status
// checks need no application write lock. The submitter may have left.
export async function deliveryContract(
  client: PoolClient,
  tenantId: string,
  applicationId: string,
  contractId: string,
  coolingOffMs: number,
  lock = true
) {
  const row = (
    await client.query(
      `SELECT terms FROM application_publication_contracts WHERE tenant_id=$1 AND contract_id=$2 AND application_id=$3
       AND contract_id=(${latestApprovalSql()})`,
      [tenantId, contractId, applicationId]
    )
  ).rows[0];
  if (!row) return null;
  const [app] = await reviewApplications(client, tenantId, [applicationId], lock);
  if (!app) return null;
  const current = PublicationContractSchema.parse(row.terms);
  const members = await participants(
    client,
    tenantId,
    app.builder_dataset_id,
    coolingOffMs,
    app.sensitivity === "restricted",
    lock
  );
  const decisions = await signatures(client, tenantId, [contractId]);
  const active = current.team ? await activeTeamReaders(client, tenantId, contractId) : undefined;
  const release = candidate(app, (await testEvidence(client, tenantId, [app])).get(applicationId));
  return checkedContract(app, release, current, contractId, row.terms.readerMemberships, members, decisions, active);
}

// Previews share one source roster and load evidence, signatures and team seats
// in batches. Confirmation always locks and rechecks the selected report.
export async function eligibleSuccessors(
  client: PoolClient, tenantId: string, datasetId: string, members: Map<string, Member>,
  rows: { applicationId: string; contractId: string; terms: { readerMemberships: string[] } }[]
) {
  if (!rows.length) return [];
  const apps = await reviewApplications(client, tenantId, rows.map(r => r.applicationId), false);
  const byId = new Map(apps.map(app => [app.application_id, app]));
  const evidence = await testEvidence(client, tenantId, apps);
  const decisions = grouped(await signatures(client, tenantId, rows.map(r => r.contractId)), d => d.contractId);
  const contracts = rows.map(row => ({ ...row, current: PublicationContractSchema.parse(row.terms) }));
  const teams = await teamReadersByContract(client, tenantId, contracts.filter(r => r.current.team).map(r => r.contractId));
  return contracts.flatMap(({ applicationId, contractId, current, terms }) => {
    const app = byId.get(applicationId);
    if (!app || app.builder_dataset_id !== datasetId || app.report_state !== "active") return [];
    const active = current.team ? teams.get(contractId) ?? [] : undefined;
    const valid = checkedContract(app, candidate(app, evidence.get(applicationId)), current, contractId,
      terms.readerMemberships, members, decisions.get(contractId) ?? [], active);
    return valid ? [{ applicationId, contractId, title: current.title }] : [];
  });
}

function checkedContract(
  app: Record<string, unknown>, release: PublicationCandidate | null, current: PublicationContract,
  contractId: string, memberships: string[], members: Map<string, Member>,
  decisions: Awaited<ReturnType<typeof signatures>>, active?: string[]
) {
  const soloAvailable =
    Boolean(app.sole) &&
    members.size === 1 &&
    current.readers.length === 1 &&
    current.readers[0]!.userId === current.submittedBy.userId;
  const checked = validateReview(
    app,
    release,
    current,
    memberships,
    members,
    decisions,
    soloAvailable,
    active
  );
  const required = checked.solo ? ["solo"] : ["calculation", "audience"];
  if (
    checked.error ||
    current.contractId !== contractId ||
    decisions.length !== required.length ||
    decisions.some((d, i) => d.kind !== required[i] || d.outcome !== "approve")
  )
    return null;
  return active ? { ...current, readers: active.map((id) => person(members.get(id)!)) } : current;
}

// Membership first, then application. A fixture erasure, result write or
// activation also locks the application. Re-evaluate every previous signature
// against the current grants before accepting another one.
export async function publicationReview(
  client: PoolClient,
  tenantId: string,
  applicationId: string,
  viewer: ReviewActor,
  mode: "task" | "preview" | "commit" = "commit"
) {
  const taskOnly = mode === "task";
  const actor = await liveActor(client, tenantId, viewer.userId, viewer.securityVersion, mode !== "commit");
  const [app] = await reviewApplications(client, tenantId, [applicationId], mode === "commit");
  if (!app) throw unavailable();
  const members = await participants(
    client,
    tenantId,
    app.builder_dataset_id,
    viewer.coolingOffMs,
    app.sensitivity === "restricted",
    mode === "commit"
  );
  const me = members.get(actor.userId);
  if (!me || !(me.owner || me.reviewer || manager(actor.role) || (me.submit && app.builder_user_id === me.userId)))
    throw unavailable();
  // Task discovery returns only the name and action. Its query already
  // checks the grant under the shared membership lock.
  if (!taskOnly)
    await assertReadableDatasetsInTx(client, tenantId, [app.builder_dataset_id], actor, {
      action: "publication_review",
      applicationId
    });
  const retired = app.report_state === "retired";
  const canSubmit = !retired && (manager(actor.role) || Boolean(me.submit && app.builder_user_id === me.userId));
  const soloAvailable = Boolean(app.sole && me.role === "owner" && me.owner && members.size === 1);
  const snapshots = await client.query(
    `WITH revisions AS (
      SELECT c.terms,c.revision,${approvedContractSql} AS approved,
        row_number() OVER (ORDER BY c.revision DESC) AS position
      FROM application_publication_contracts c WHERE c.tenant_id=$1 AND c.application_id=$2
    )
    SELECT terms,approved FROM revisions
    ORDER BY (position=1) DESC,approved DESC,revision DESC LIMIT 2`,
    [tenantId, applicationId]
  );
  const contracts = snapshots.rows.map((row) => PublicationContractSchema.parse(row.terms));
  const approved = contracts.find((_, index) => snapshots.rows[index]!.approved);
  const current = (retired ? approved : contracts[0]) ?? null;
  if (!current && !canSubmit) throw unavailable();
  const release = candidate(app, (await testEvidence(client, tenantId, [app])).get(applicationId));
  const rosters = canSubmit && !taskOnly && !soloAvailable ? await publicationTeams(client, tenantId, me) : [];
  const review: PublicationReview = {
    applicationId,
    name: app.name,
    candidate: release,
    canSubmit,
    soloAvailable,
    teams: rosters.map((r) => r.team),
    members: canSubmit ? [...members.values()].map(person) : [],
    current,
    ...(retired && contracts[0] && contracts[0] !== current && { abandonedRevision: contracts[0].revision }),
    previous: retired ? null : contracts[1] ?? null,
    approvedRevision: approved?.revision ?? null,
    decisions: [],
    status: retired ? "retired" : "unsubmitted",
    canDecide: null,
    explanation: retired
      ? "Publication has ended. Earlier editions remain available to eligible readers."
      : release
        ? null
        : "The active approved release needs known types for every CSV input column and passing synthetic tests with one result row each."
  };
  const result = {
    app,
    review,
    me,
    members,
    rosters,
    approved,
    seats: [] as Awaited<ReturnType<typeof continuingSeats>>
  };
  if (!current) return result;
  const decisions = await signatures(client, tenantId, [current.contractId]);
  review.decisions = decisions.map((d) => ({
    kind: d.kind,
    outcome: d.outcome,
    reason: d.reason,
    actor: d.actor,
    contractId: current.contractId,
    revision: current.revision,
    decidedAt: new Date(d.decidedAt).toISOString()
  }));
  const stale = (explanation: string) => {
    review.status = "stale";
    review.explanation = explanation;
    return result;
  };
  if (approved?.team?.mode) {
    const { contractId } = approved;
    const closure = (
      await client.query<{ closed_at: Date | null; through_revision: number | null }>(
        `SELECT cl.closed_at,cl.through_revision FROM application_publication_contracts c
         LEFT JOIN application_audience_closures cl USING (tenant_id,contract_id)
         WHERE c.tenant_id=$1 AND c.contract_id=$2 AND ${sourceNotRetiredSql}`,
        [tenantId, contractId]
      )
    ).rows[0];
    if (!taskOnly || approved === current) {
      result.seats = closure ? await continuingSeats(client, tenantId, contractId) : [];
      review.activeTeamReaderIds = [...new Set(result.seats.map((s) => s.user_id))];
      review.liveReaders = review.activeTeamReaderIds.map((id) => person(members.get(id)!));
    }
    if (closure && !taskOnly && approved.candidate.datasetId === app.builder_dataset_id) {
      review.audienceClosure = { contractId, closedAt: closure.closed_at?.toISOString() ?? null };
      if (!retired && me.owner && !closure.closed_at)
        review.audienceClosure.version = createHash("sha256")
          .update(
            JSON.stringify([
              tenantId,
              applicationId,
              me.userId,
              me.ownerAuthority,
              contractId,
              current.contractId,
              result.seats
            ])
          )
          .digest("hex");
    }
    if (retired) return result;
    if (closure?.through_revision && current !== approved && current.revision <= closure.through_revision)
      return stale("The data owner closed the audience after this proposal. Submit a new revision.");
    if (closure?.closed_at && current === approved && !result.seats.length)
      return stale("No eligible readers remain in the closed audience. Submit a new revision.");
  } else if (approved?.team && (!taskOnly || approved === current))
    review.activeTeamReaderIds = await activeTeamReaders(client, tenantId, approved.contractId);
  if (retired) return result;
  if (current.team && current !== approved) {
    const submitter = members.get(current.submittedBy.userId);
    const roster =
      submitter &&
      (await publicationTeams(client, tenantId, submitter, current.team.teamId)).find(
        (r) => r.team.mode === current.team?.mode
      );
    if (
      roster?.team.rosterHash !== current.team.rosterHash ||
      current.readers.length !== roster.team.readerIds.length ||
      current.readers.some(
        (r, i) =>
          r.userId !== roster.team.readerIds[i] ||
          snapshots.rows[0]!.terms.readerMemberships[i] !== roster.memberships[i]
      )
    )
      return stale("The team or its membership changed. Preview the audience and submit a new revision.");
  }
  const checked = validateReview(
    app,
    release,
    current,
    snapshots.rows[0]!.terms.readerMemberships,
    members,
    decisions,
    soloAvailable,
    current === approved ? review.activeTeamReaderIds : undefined
  );
  if (checked.error) return stale(checked.error);
  const { solo, conflicts } = checked;
  if (review.decisions.some((d) => d.outcome === "request_changes")) review.status = "changes_requested";
  else if (decisions.length === (solo ? 1 : 2)) review.status = "ready";
  else {
    const submitter = members.get(current.submittedBy.userId);
    if (
      !submitter ||
      submitter.submissionAuthority !== snapshots.rows[0]!.terms.submitterAuthority ||
      !(manager(submitter.role) || (submitter.submit && submitter.userId === app.builder_user_id))
    )
      return stale("The submitter’s authority changed before review finished.");
    const next = solo ? "solo" : decisions.length ? "audience" : "calculation";
    review.status = next;
    if (eligible(me, next, conflicts, soloAvailable)) review.canDecide = next;
    else if (![...members.values()].some((m) => eligible(m, next, conflicts, soloAvailable)))
      review.explanation = "No eligible reviewer yet. Check the source grants, independence and cooling-off period.";
  }
  return result;
}

export async function closePublicationAudience(
  client: PoolClient,
  tenantId: string,
  applicationId: string,
  viewer: ReviewActor,
  input: ClosePublicationAudience
) {
  const context = await publicationReview(client, tenantId, applicationId, viewer);
  const { review, me, approved } = context;
  if (!me.owner) throw unavailable();
  if (
    !approved ||
    !review.current ||
    approved.contractId !== input.contractId ||
    !review.audienceClosure?.version ||
    review.audienceClosure.version !== input.version
  )
    throw new ApplicationDomainError(
      409,
      "publication_changed",
      "The audience changed. Review the current readers again."
    );

  await recordAudienceClosure(client, tenantId, context, input.reason);
}

export async function recordAudienceClosure(
  client: PoolClient,
  tenantId: string,
  context: Awaited<ReturnType<typeof publicationReview>>,
  reason: string
) {
  const { review, me, approved, seats } = context;
  if (!approved?.team?.mode || !review.current || !review.audienceClosure?.version) throw unavailable();
  const { applicationId } = review;
  // Fence proposals already in review. Only a fresh submission can expand the audience.
  await client.query(
    `INSERT INTO application_audience_closures (tenant_id,contract_id,through_revision,actor_user_id,reason)
     VALUES ($1,$2,$3,$4,$5)`,
    [tenantId, approved.contractId, review.current.revision, me.userId, reason]
  );
  await client.query(
    `INSERT INTO application_closed_audience_seats (tenant_id,contract_id,assignment_id,report_epoch)
     SELECT $1,$2,* FROM unnest($3::uuid[],$4::integer[])`,
    [tenantId, approved.contractId, seats.map((s) => s.assignment_id), seats.map((s) => s.report_epoch)]
  );
  await AuditEventStore.createInTransaction(client, {
    tenantId,
    userId: me.userId,
    sessionId: null,
    type: "application.publication_audience_closed",
    payload: {
      applicationId,
      contractId: approved.contractId,
      revision: approved.revision,
      readerCount: review.liveReaders!.length
    }
  });
}

async function refuse(
  client: PoolClient,
  tenantId: string,
  userId: string,
  applicationId: string,
  revision: number,
  reason: string
) {
  await AuditEventStore.createInTransaction(client, {
    tenantId,
    userId,
    sessionId: null,
    type: "application.publication_refused",
    payload: { applicationId, revision, reason }
  });
  // Return the refusal so that the audit record commits before the HTTP conflict.
  return new ApplicationDomainError(409, "publication_changed", reason);
}

export async function submitPublication(
  client: PoolClient,
  tenantId: string,
  applicationId: string,
  viewer: ReviewActor,
  input: SubmitPublication
) {
  const { review, me, members, rosters } = await publicationReview(client, tenantId, applicationId, viewer);
  if (!review.canSubmit) throw unavailable();
  const candidate = review.candidate;
  const conflict = (reason: string) =>
    refuse(client, tenantId, me.userId, applicationId, input.expectedRevision, reason);
  if (
    !candidate ||
    candidate.releaseId !== input.releaseId ||
    candidate.candidateHash !== input.candidateHash ||
    input.expectedRevision !== (review.current?.revision ?? 0) ||
    input.labels.length !== candidate.columns.length
  )
    return conflict("The release, evidence or revision changed. Refresh the preview.");
  if (
    input.policy === "sole_owner_self_only" &&
    (!review.soloAvailable || input.readerIds.length !== 1 || input.readerIds[0] !== me.userId)
  )
    return conflict("Sole-owner review requires a single account and self-only viewing.");
  if (
    input.permissions &&
    (input.policy !== "independent" ||
      !input.permissions.length ||
      input.permissions.some((use) => !allowedReportUses[input.classification].includes(use)))
  )
    return conflict("These uses require independent review and a compatible classification.");
  const roster = rosters.find((r) => r.team.teamId === input.team?.teamId && r.team.mode === input.team?.mode);
  if (
    input.team &&
    (input.policy !== "independent" ||
      !roster ||
      roster.team.rosterHash !== input.team.rosterHash ||
      roster.team.readerIds.length !== input.readerIds.length ||
      roster.team.readerIds.some((id, i) => id !== input.readerIds[i]))
  )
    return conflict("The team audience changed. Refresh the preview and check the readers.");
  const readers = [];
  const readerMemberships: string[] = [];
  for (const id of input.readerIds) {
    const reader = members.get(id);
    if (!reader) return conflict("Every reader must be an active member.");
    readers.push(person(reader));
    readerMemberships.push(reader.membership);
  }
  const contract: PublicationContract = {
    contractId: uuidv7(),
    revision: input.expectedRevision + 1,
    title: input.title,
    definition: input.definition,
    labels: input.labels,
    classification: input.classification,
    policy: input.policy,
    ...(roster && {
      team: {
        teamId: roster.team.teamId,
        name: roster.team.name,
        mode: roster.team.mode,
        rosterHash: roster.team.rosterHash
      }
    }),
    readers,
    submittedBy: person(me),
    submittedAt: new Date().toISOString(),
    use: input.permissions ? "reviewed" : "view_only",
    ...(input.permissions && { permissions: input.permissions }),
    rowLimit: 1,
    // Never retain synthetic values after the fixture is erased.
    candidate: { ...candidate, evidence: candidate.evidence.map((e) => ({ ...e, row: {} })) }
  };
  await client.query(
    `INSERT INTO application_publication_contracts
    (tenant_id,application_id,release_id,contract_id,revision,submitted_by_user_id,terms)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [
      tenantId,
      applicationId,
      input.releaseId,
      contract.contractId,
      contract.revision,
      me.userId,
      {
        ...contract,
        readerMemberships: roster?.memberships ?? readerMemberships,
        submitterAuthority: me.submissionAuthority
      }
    ]
  );
  await AuditEventStore.createInTransaction(client, {
    tenantId,
    userId: me.userId,
    sessionId: null,
    type: "application.publication_submitted",
    payload: {
      applicationId,
      contractId: contract.contractId,
      revision: contract.revision,
      releaseId: input.releaseId,
      policy: input.policy,
      ...(roster && { teamId: roster.team.teamId }),
      readerCount: readers.length
    }
  });
}

export async function decidePublication(
  client: PoolClient,
  tenantId: string,
  applicationId: string,
  viewer: ReviewActor,
  input: DecidePublication,
  proof: DecisionProof,
  notice?: (client: PoolClient) => Promise<void>
) {
  const { review, me } = await publicationReview(client, tenantId, applicationId, viewer);
  const current = review.current;
  if (
    !current ||
    current.contractId !== input.contractId ||
    current.revision !== input.revision ||
    review.status !== input.kind
  )
    return refuse(
      client,
      tenantId,
      me.userId,
      applicationId,
      input.revision,
      review.status === "stale" ? review.explanation! : "The decision or revision changed. Refresh the preview."
    );
  if (
    input.kind === "audience" &&
    input.outcome === "approve" &&
    (current.team?.mode || current.permissions) &&
    !input.confirmDistribution
  )
    return refuse(
      client,
      tenantId,
      me.userId,
      applicationId,
      input.revision,
      "Confirm the continuing audience and permitted uses before approval."
    );
  if (review.canDecide !== input.kind || (input.kind === "solo" && proof !== "strong"))
    throw new ApplicationDomainError(403, "forbidden", "You cannot make this publication decision.");
  await client.query(
    `INSERT INTO application_publication_decisions
    (tenant_id,contract_id,kind,outcome,actor_user_id,actor_name,authority_version,proof,reason)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      tenantId,
      current.contractId,
      input.kind,
      input.outcome,
      me.userId,
      me.name,
      authority(me, input.kind),
      proof,
      input.reason
    ]
  );
  await AuditEventStore.createInTransaction(client, {
    tenantId,
    userId: me.userId,
    sessionId: null,
    type: "application.publication_decided",
    payload: {
      applicationId,
      contractId: current.contractId,
      revision: current.revision,
      kind: input.kind,
      outcome: input.outcome,
      proof
    },
    alsoInTransaction: notice
  });
}
