import type {
  ApplicationActionRecord,
  ApplicationActionStatus,
  ApplicationEmailAction,
  ApplicationManifest,
  ApplicationReleaseRecord,
  ApplicationRunStatus
} from "@cogniplane/shared-types";
import type { PoolClient } from "pg";

import { isoTimestamp } from "../../lib/db-mappers.js";
import { type Pool, withTenantScope } from "../../lib/db.js";
import { uuidv7 } from "../../lib/uuid.js";
import { AuditEventStore } from "../audit-event-store.js";
import type { ApplicationMailQueue } from "../mail/mail-outbox.js";
import { lockPolicyRules } from "../policy/policy-rule-store.js";
import { ApplicationDomainError, assertLiveManagerInTx } from "./application-errors.js";
import { checkRunKillSwitchInTx } from "./application-policy.js";
import { recordRunEventInTx } from "./application-run-events.js";
import { computeReleaseHash } from "./application-sql.js";
import { assertReadableDatasetsInTx } from "./dataset-store.js";

// The external action of a run. The row is created in the transaction that
// publishes the report, and it is the approval request too. Approval checks
// everything again and queues the emails in one transaction, so an expired,
// rejected or cancelled request can never send anything.
//
// Every change of an action holds the application row lock first. Lock order:
// tenant membership, tenant settings, policy rules, application, run, action.

const LIST_LIMIT = 100;

/** SQL: the member `m` can read every restricted dataset among `datasetIds` (a text[] parameter). */
function readsAllDatasets(member: string, datasetIds: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM datasets d
    WHERE d.tenant_id = ${member}.tenant_id AND d.dataset_id = ANY(${datasetIds}::text[]) AND d.sensitivity = 'restricted'
      AND NOT EXISTS (
        SELECT 1 FROM dataset_access_grants g
        WHERE g.tenant_id = d.tenant_id AND g.dataset_id = d.dataset_id AND g.user_id = ${member}.user_id
      )
  )`;
}

const ACTIVE_ACCOUNT = `(li.status IS NULL OR li.status = 'active')`;

function inputDatasetIds(manifest: ApplicationManifest): string[] {
  return [...new Set(manifest.inputs.map((input) => input.datasetId))];
}

type ActionRow = {
  action_id: string;
  application_id: string;
  release_id: string;
  run_id: string;
  action_key: string;
  status: ApplicationActionStatus;
  row_count: number;
};

/** Ends a run that waited for an approval. */
async function finishWaitingRunInTx(
  client: PoolClient,
  tenantId: string,
  runId: string,
  status: Extract<ApplicationRunStatus, "succeeded" | "refused" | "cancelled">,
  error: { code: string; message: string } | null
): Promise<void> {
  await client.query(
    `UPDATE application_runs
     SET status = $3, finished_at = now(), error_code = $4, error_message = $5
     WHERE tenant_id = $1 AND run_id = $2 AND status = 'awaiting_approval'`,
    [tenantId, runId, status, error?.code ?? null, error?.message ?? null]
  );
}

const END_MESSAGES = {
  action_approval_expired: "Nobody approved the external action before its deadline. It was not done.",
  action_rejected: "The external action was rejected. It was not done.",
  superseded_by_newer_run: "A newer report replaced this approval request. The action was not done.",
  mandate_revoked: "Application mandate was revoked.",
  mandate_or_release_changed: "The application mandate or active release changed. The action was not done.",
  policy_kill_switch: "Blocked by Policy Center kill-switch rule."
} as const;
type EndCode = keyof typeof END_MESSAGES;

/** Ends a pending action without doing it, and the run that waited for it. */
async function endPendingActionInTx(
  client: PoolClient,
  tenantId: string,
  action: Pick<ActionRow, "action_id" | "application_id" | "run_id" | "action_key">,
  end: {
    status: Extract<ApplicationActionStatus, "rejected" | "expired" | "cancelled">;
    code: EndCode;
    decidedByUserId?: string;
    note?: string | null;
  }
): Promise<void> {
  const upd = await client.query(
    `UPDATE application_run_actions
     SET status = $3, error_code = $4, decided_by_user_id = $5, decision_note = $6,
         decided_at = CASE WHEN $5::text IS NULL THEN NULL ELSE now() END, updated_at = now()
     WHERE tenant_id = $1 AND action_id = $2 AND status = 'pending_approval'`,
    [tenantId, action.action_id, end.status, end.code, end.decidedByUserId ?? null, end.note ?? null]
  );
  if (upd.rowCount === 0) return;
  await finishWaitingRunInTx(client, tenantId, action.run_id, end.status === "cancelled" ? "cancelled" : "refused", {
    code: end.code,
    message: END_MESSAGES[end.code]
  });
  await recordRunEventInTx(client, {
    tenantId,
    runId: action.run_id,
    eventType: `action.${end.status}`,
    severity: "warn",
    errorClass: end.code,
    attributes: { actionId: action.action_id, actionKey: action.action_key }
  });
  await AuditEventStore.createInTransaction(client, {
    tenantId,
    sessionId: null,
    userId: end.decidedByUserId ?? null,
    type: `application.action_${end.status}`,
    payload: {
      applicationId: action.application_id,
      runId: action.run_id,
      actionId: action.action_id,
      errorCode: end.code
    }
  });
}

/**
 * Cancels the pending actions of an application. With `unsentEmails`, it also
 * takes back emails that an approved action queued and the mail worker did not
 * send yet: the worker checks its claim before each send. The caller holds the
 * application row lock.
 */
export async function cancelApplicationActionsInTx(
  client: PoolClient,
  tenantId: string,
  applicationId: string,
  code: Extract<EndCode, "mandate_revoked" | "mandate_or_release_changed" | "superseded_by_newer_run">,
  options: { unsentEmails?: boolean } = {}
): Promise<void> {
  const pending = await client.query<ActionRow>(
    `SELECT * FROM application_run_actions
     WHERE tenant_id = $1 AND application_id = $2 AND status = 'pending_approval'
     FOR UPDATE`,
    [tenantId, applicationId]
  );
  for (const action of pending.rows) {
    await endPendingActionInTx(client, tenantId, action, { status: "cancelled", code });
  }
  if (!options.unsentEmails) return;
  await client.query(
    `WITH taken_back AS (
       UPDATE email_outbox o
       SET status = 'expired', message_encrypted = NULL, claim_token = NULL, claimed_at = NULL,
           last_error = 'CANCELLED', updated_at = now()
       FROM application_run_actions a
       WHERE a.tenant_id = $1 AND a.application_id = $2
         AND o.tenant_id = a.tenant_id AND o.application_action_id = a.action_id
         AND o.status IN ('queued', 'sending')
       RETURNING a.action_id
     )
     UPDATE application_run_actions
     SET error_code = $3, updated_at = now()
     WHERE tenant_id = $1 AND action_id IN (SELECT action_id FROM taken_back)`,
    [tenantId, applicationId, code]
  );
}

/** Queues the emails of an action and marks it. The caller has done every check. */
async function dispatchInTx(
  client: PoolClient,
  input: {
    tenantId: string;
    actionId: string;
    applicationId: string;
    applicationName: string;
    runId: string;
    spec: ApplicationEmailAction;
    manifest: ApplicationManifest;
    rowCount: number;
    referenceTime: string;
    actorUserId: string | null;
    mail: ApplicationMailQueue | null;
  }
): Promise<void> {
  let queued = 0;
  if (input.mail) {
    // Read again now: a recipient can have left, or lost a dataset grant.
    const recipients = await client.query<{ user_id: string }>(
      `SELECT m.user_id
       FROM tenant_memberships m
       LEFT JOIN local_identities li ON li.tenant_id = m.tenant_id AND li.user_id = m.user_id
       WHERE m.tenant_id = $1 AND m.user_id = ANY($2::text[]) AND ${ACTIVE_ACCOUNT}
         AND ${readsAllDatasets("m", "$3")}
       ORDER BY m.user_id`,
      [input.tenantId, input.spec.recipientUserIds, inputDatasetIds(input.manifest)]
    );
    queued = await input.mail.queueApplicationAction(client, input.tenantId, {
      actionId: input.actionId,
      userIds: recipients.rows.map((row) => row.user_id),
      applicationName: input.applicationName,
      subject: input.spec.subject,
      message: input.spec.message,
      rowCount: input.rowCount,
      referenceTime: new Date(input.referenceTime)
    });
  }
  const errorCode = !input.mail ? "email_unavailable" : queued === 0 ? "no_eligible_recipients" : null;
  await client.query(
    `UPDATE application_run_actions SET status = $3, error_code = $4, updated_at = now()
     WHERE tenant_id = $1 AND action_id = $2`,
    [input.tenantId, input.actionId, errorCode ? "failed" : "dispatched", errorCode]
  );
  await recordRunEventInTx(client, {
    tenantId: input.tenantId,
    runId: input.runId,
    eventType: errorCode ? "action.failed" : "action.dispatched",
    severity: errorCode ? "error" : "info",
    errorClass: errorCode,
    attributes: {
      actionId: input.actionId,
      actionKey: input.spec.key,
      recipients: queued,
      excludedRecipients: input.spec.recipientUserIds.length - queued
    }
  });
  await AuditEventStore.createInTransaction(client, {
    tenantId: input.tenantId,
    sessionId: null,
    userId: input.actorUserId,
    type: errorCode ? "application.action_failed" : "application.action_dispatched",
    payload: {
      applicationId: input.applicationId,
      runId: input.runId,
      actionId: input.actionId,
      recipients: queued,
      ...(errorCode ? { errorCode } : {})
    }
  });
}

/**
 * Creates the action of a published run, in the transaction that publishes
 * it. The caller holds the policy locks and the application row lock. Returns
 * the status of the run.
 */
export async function stageRunActionInTx(
  client: PoolClient,
  input: {
    tenantId: string;
    application: { applicationId: string; name: string; slug: string };
    release: Pick<ApplicationReleaseRecord, "releaseId" | "manifest">;
    run: { runId: string; referenceTime: string };
    rowCount: number;
    mail: ApplicationMailQueue | null;
  }
): Promise<"succeeded" | "awaiting_approval"> {
  const { tenantId, application, release, run, rowCount, mail } = input;
  // A newer report replaces an approval request for an older one.
  await cancelApplicationActionsInTx(client, tenantId, application.applicationId, "superseded_by_newer_run");
  const spec = release.manifest.actions?.[0];
  if (!spec) return "succeeded";
  if (spec.onlyWhenRows && rowCount === 0) {
    await recordRunEventInTx(client, {
      tenantId,
      runId: run.runId,
      eventType: "action.skipped",
      attributes: { actionKey: spec.key, reason: "no_rows" }
    });
    return "succeeded";
  }
  const policy = await checkRunKillSwitchInTx(client, {
    tenantId,
    applicationId: application.applicationId,
    slug: application.slug,
    externalAction: true
  });
  const waits = policy.allowed && mail !== null && spec.requiresApproval;
  const actionId = uuidv7();
  const ins = await client.query<{ expires_at: Date | null }>(
    `INSERT INTO application_run_actions (
       tenant_id, action_id, application_id, release_id, run_id, action_key, kind, status, row_count, expires_at, error_code
     )
     VALUES ($1, $2, $3, $4, $5, $6, 'email', $7, $8,
             CASE WHEN $7 = 'pending_approval' THEN clock_timestamp() + ($9::int * interval '1 minute') END, $10)
     RETURNING expires_at`,
    [
      tenantId,
      actionId,
      application.applicationId,
      release.releaseId,
      run.runId,
      spec.key,
      waits ? "pending_approval" : policy.allowed ? "dispatched" : "cancelled",
      rowCount,
      spec.approvalTtlMinutes,
      policy.allowed ? null : "policy_kill_switch"
    ]
  );
  if (!policy.allowed) {
    await recordRunEventInTx(client, {
      tenantId,
      runId: run.runId,
      eventType: "action.cancelled",
      severity: "warn",
      errorClass: "policy_kill_switch",
      attributes: { actionId, actionKey: spec.key, matchedRuleId: policy.matchedRuleId }
    });
    await AuditEventStore.createInTransaction(client, {
      tenantId,
      sessionId: null,
      userId: null,
      type: "application.action_cancelled",
      payload: { applicationId: application.applicationId, runId: run.runId, actionId, errorCode: "policy_kill_switch" }
    });
    return "succeeded";
  }
  if (!waits) {
    await dispatchInTx(client, {
      tenantId,
      actionId,
      applicationId: application.applicationId,
      applicationName: application.name,
      runId: run.runId,
      spec,
      manifest: release.manifest,
      rowCount,
      referenceTime: run.referenceTime,
      actorUserId: null,
      mail
    });
    return "succeeded";
  }

  const expiresAt = ins.rows[0]!.expires_at!;
  await recordRunEventInTx(client, {
    tenantId,
    runId: run.runId,
    eventType: "action.approval_requested",
    attributes: { actionId, actionKey: spec.key, expiresAt: isoTimestamp(expiresAt) }
  });
  await AuditEventStore.createInTransaction(client, {
    tenantId,
    sessionId: null,
    userId: null,
    type: "application.action_approval_requested",
    payload: { applicationId: application.applicationId, runId: run.runId, actionId }
  });
  const approvers = await client.query<{ user_id: string }>(
    `SELECT m.user_id
     FROM tenant_memberships m
     LEFT JOIN local_identities li ON li.tenant_id = m.tenant_id AND li.user_id = m.user_id
     WHERE m.tenant_id = $1 AND m.role IN ('owner', 'admin') AND ${ACTIVE_ACCOUNT}
       AND ${readsAllDatasets("m", "$2")}
     ORDER BY m.user_id`,
    [tenantId, inputDatasetIds(release.manifest)]
  );
  await mail!.queueApprovalRequest(client, tenantId, {
    userIds: approvers.rows.map((row) => row.user_id),
    expiresAt
  });
  return "awaiting_approval";
}

export type ActionDecisionActor = {
  userId: string;
  role: string;
  securityVersion?: number;
  coolingOffMs: number;
};

export class ApplicationActionStore {
  constructor(
    private readonly db: Pool,
    private readonly deps: { mail: ApplicationMailQueue | null }
  ) {}

  /** `pending`: the approval inbox. `recent`: every status, newest first. */
  async listActions(
    tenantId: string,
    filter: { view: "pending" | "recent"; applicationId?: string },
    viewer: { userId: string; role: string }
  ): Promise<ApplicationActionRecord[]> {
    return withTenantScope(this.db, tenantId, (client) => this.readActions(client, tenantId, filter, viewer));
  }

  async decide(
    tenantId: string,
    actionId: string,
    input: { decision: "approve" | "reject"; note?: string | null },
    actor: ActionDecisionActor
  ): Promise<ApplicationActionRecord> {
    const note = input.note || null;
    // A refusal that ends the request must commit, so it is thrown after the transaction.
    const result = await withTenantScope(
      this.db,
      tenantId,
      async (client): Promise<ApplicationActionRecord | ApplicationDomainError> => {
        await assertLiveManagerInTx(client, tenantId, actor);
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('tenant_settings:' || $1, 0))`, [tenantId]);
        await lockPolicyRules(client, tenantId);

        const peek = await client.query<{ application_id: string }>(
          `SELECT application_id FROM application_run_actions WHERE tenant_id = $1 AND action_id = $2`,
          [tenantId, actionId]
        );
        if (peek.rowCount === 0) throw new ApplicationDomainError(404, "action_not_found", "Approval request not found.");
        const appRes = await client.query<{
          application_id: string;
          name: string;
          slug: string;
          status: string;
          mandate_version: number;
          active_release_id: string | null;
        }>(`SELECT * FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE`, [
          tenantId,
          peek.rows[0]!.application_id
        ]);
        const app = appRes.rows[0]!;
        const res = await client.query<
          ActionRow & {
            is_expired: boolean;
            run_status: string;
            run_mandate_version: number;
            reference_time: Date;
            initiated_by_user_id: string | null;
          }
        >(
          `SELECT a.*, a.expires_at <= clock_timestamp() AS is_expired, r.status AS run_status,
                  r.mandate_version AS run_mandate_version, r.reference_time, r.initiated_by_user_id
           FROM application_run_actions a
           JOIN application_runs r ON r.tenant_id = a.tenant_id AND r.run_id = a.run_id
           WHERE a.tenant_id = $1 AND a.action_id = $2
           FOR UPDATE OF r, a`,
          [tenantId, actionId]
        );
        const action = res.rows[0]!;
        const release = await this.readRelease(client, tenantId, action.release_id);

        await this.assertCanDecide(client, tenantId, actor, input.decision, {
          initiatedByUserId: action.initiated_by_user_id,
          datasetIds: inputDatasetIds(release.manifest)
        });
        await assertReadableDatasetsInTx(client, tenantId, inputDatasetIds(release.manifest), actor, {
          action: "action_decide",
          applicationId: app.application_id,
          releaseId: action.release_id,
          runId: action.run_id
        });
        if (action.status !== "pending_approval") {
          return new ApplicationDomainError(409, "action_not_pending", "This request was already decided or ended.");
        }
        if (action.is_expired) {
          await endPendingActionInTx(client, tenantId, action, { status: "expired", code: "action_approval_expired" });
          return new ApplicationDomainError(409, "action_approval_expired", END_MESSAGES.action_approval_expired);
        }
        if (input.decision === "reject") {
          await endPendingActionInTx(client, tenantId, action, {
            status: "rejected",
            code: "action_rejected",
            decidedByUserId: actor.userId,
            note
          });
          return this.readOne(client, tenantId, actionId, actor);
        }

        const spec = release.manifest.actions?.find((candidate) => candidate.key === action.action_key);
        if (
          !spec ||
          !release.hashValid ||
          release.status !== "approved" ||
          app.status !== "active" ||
          app.mandate_version !== action.run_mandate_version ||
          app.active_release_id !== action.release_id ||
          action.run_status !== "awaiting_approval"
        ) {
          await endPendingActionInTx(client, tenantId, action, { status: "cancelled", code: "mandate_or_release_changed" });
          return new ApplicationDomainError(409, "mandate_or_release_changed", END_MESSAGES.mandate_or_release_changed);
        }
        const policyInput = { tenantId, applicationId: app.application_id, slug: app.slug };
        const allowed =
          (await checkRunKillSwitchInTx(client, policyInput)).allowed &&
          (await checkRunKillSwitchInTx(client, { ...policyInput, externalAction: true })).allowed;
        if (!allowed) {
          await endPendingActionInTx(client, tenantId, action, { status: "cancelled", code: "policy_kill_switch" });
          return new ApplicationDomainError(409, "policy_kill_switch", END_MESSAGES.policy_kill_switch);
        }

        // The checks above can wait for locks, so the deadline counts here, just before the emails.
        const approved = await client.query(
          `UPDATE application_run_actions
           SET decided_by_user_id = $3, decided_at = clock_timestamp(), decision_note = $4, updated_at = now()
           WHERE tenant_id = $1 AND action_id = $2 AND status = 'pending_approval' AND expires_at > clock_timestamp()`,
          [tenantId, actionId, actor.userId, note]
        );
        if (approved.rowCount === 0) {
          await endPendingActionInTx(client, tenantId, action, { status: "expired", code: "action_approval_expired" });
          return new ApplicationDomainError(409, "action_approval_expired", END_MESSAGES.action_approval_expired);
        }
        await AuditEventStore.createInTransaction(client, {
          tenantId,
          sessionId: null,
          userId: actor.userId,
          type: "application.action_approved",
          payload: { applicationId: app.application_id, runId: action.run_id, actionId }
        });
        await dispatchInTx(client, {
          tenantId,
          actionId,
          applicationId: app.application_id,
          applicationName: app.name,
          runId: action.run_id,
          spec,
          manifest: release.manifest,
          rowCount: Number(action.row_count),
          referenceTime: isoTimestamp(action.reference_time),
          actorUserId: actor.userId,
          mail: this.deps.mail
        });
        await finishWaitingRunInTx(client, tenantId, action.run_id, "succeeded", null);
        return this.readOne(client, tenantId, actionId, actor);
      }
    );
    if (result instanceof ApplicationDomainError) throw result;
    return result;
  }

  /** The worker calls it for each request past its deadline. */
  async expireAction(tenantId: string, actionId: string): Promise<boolean> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const peek = await client.query<{ application_id: string }>(
        `SELECT application_id FROM application_run_actions WHERE tenant_id = $1 AND action_id = $2`,
        [tenantId, actionId]
      );
      if (peek.rowCount === 0) return false;
      await client.query(`SELECT 1 FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE`, [
        tenantId,
        peek.rows[0]!.application_id
      ]);
      const res = await client.query<ActionRow>(
        `SELECT * FROM application_run_actions
         WHERE tenant_id = $1 AND action_id = $2 AND status = 'pending_approval' AND expires_at <= clock_timestamp()
         FOR UPDATE`,
        [tenantId, actionId]
      );
      if (res.rowCount === 0) return false;
      await endPendingActionInTx(client, tenantId, res.rows[0]!, { status: "expired", code: "action_approval_expired" });
      return true;
    });
  }

  private async readRelease(client: PoolClient, tenantId: string, releaseId: string) {
    const res = await client.query<{
      sql_query: string;
      manifest_json: ApplicationManifest;
      metric_definition: string;
      mandate_version: number;
      engine_version: string;
      template_version: string;
      revision_hash: string;
      status: string;
    }>(`SELECT * FROM application_releases WHERE tenant_id = $1 AND release_id = $2`, [tenantId, releaseId]);
    const row = res.rows[0]!;
    const hash = computeReleaseHash({
      sqlQuery: row.sql_query,
      manifest: row.manifest_json,
      metricDefinition: row.metric_definition,
      mandateVersion: Number(row.mandate_version),
      engineVersion: row.engine_version,
      templateVersion: row.template_version
    });
    return { manifest: row.manifest_json, status: row.status, hashValid: hash === row.revision_hash };
  }

  /**
   * The rules of a release approval (D19) apply to an action too: a live owner
   * or admin, not promoted a moment ago, and not the person who started the
   * run when another manager can decide. A manager without a grant for a
   * restricted input cannot decide. A rejection needs only the role.
   */
  private async assertCanDecide(
    client: PoolClient,
    tenantId: string,
    actor: ActionDecisionActor,
    decision: "approve" | "reject",
    run: { initiatedByUserId: string | null; datasetIds: string[] }
  ): Promise<void> {
    const managers = await client.query<{ user_id: string; role_granted_at: Date; reads_all: boolean }>(
      `SELECT m.user_id, m.role_granted_at, ${readsAllDatasets("m", "$2")} AS reads_all
       FROM tenant_memberships m
       LEFT JOIN local_identities li ON li.tenant_id = m.tenant_id AND li.user_id = m.user_id
       WHERE m.tenant_id = $1 AND m.role IN ('owner', 'admin') AND ${ACTIVE_ACCOUNT}`,
      [tenantId, run.datasetIds]
    );
    const self = managers.rows.find((row) => row.user_id === actor.userId);
    if (!self) throw new ApplicationDomainError(403, "forbidden", "Only an active owner or admin can decide this request.");
    if (decision === "reject") return;
    const cutoff = Date.now() - Math.max(0, actor.coolingOffMs);
    const eligible = managers.rows.filter((row) => new Date(row.role_granted_at).getTime() <= cutoff);
    if (!eligible.includes(self)) {
      throw new ApplicationDomainError(
        403,
        "approver_in_cooling_off",
        "Recently promoted owners or admins must wait for the cooling-off period before approving."
      );
    }
    if (run.initiatedByUserId === actor.userId && eligible.some((row) => row.reads_all && row.user_id !== actor.userId)) {
      throw new ApplicationDomainError(
        403,
        "self_approval_forbidden",
        "The person who started the run cannot approve its action when another owner or admin can."
      );
    }
  }

  private async readOne(
    client: PoolClient,
    tenantId: string,
    actionId: string,
    viewer: { userId: string; role: string }
  ): Promise<ApplicationActionRecord> {
    const [action] = await this.readActions(client, tenantId, { view: "recent", actionId }, viewer);
    return action!;
  }

  /** Leaves out the actions of a restricted dataset that the viewer has no grant for. */
  private async readActions(
    client: PoolClient,
    tenantId: string,
    filter: { view: "pending" | "recent"; applicationId?: string; actionId?: string },
    viewer: { userId: string; role: string }
  ): Promise<ApplicationActionRecord[]> {
    const res = await client.query<
      ActionRow & {
        application_name: string;
        release_version: number;
        manifest_json: ApplicationManifest;
        reference_time: Date;
        created_at: Date;
        expires_at: Date | null;
        decided_by_user_id: string | null;
        decided_at: Date | null;
        decision_note: string | null;
        error_code: string | null;
        queued: number;
        sent: number;
        failed: number;
      }
    >(
      `SELECT a.*, app.name AS application_name, rel.version AS release_version, rel.manifest_json, r.reference_time,
              mail.queued, mail.sent, mail.failed
       FROM application_run_actions a
       JOIN applications app ON app.tenant_id = a.tenant_id AND app.application_id = a.application_id
       JOIN application_releases rel ON rel.tenant_id = a.tenant_id AND rel.release_id = a.release_id
       JOIN application_runs r ON r.tenant_id = a.tenant_id AND r.run_id = a.run_id
       CROSS JOIN LATERAL (SELECT a.tenant_id, $2::text AS user_id) viewer
       LEFT JOIN LATERAL (
         SELECT COUNT(*) FILTER (WHERE o.status IN ('queued', 'sending'))::int AS queued,
                COUNT(*) FILTER (WHERE o.status = 'sent')::int AS sent,
                COUNT(*) FILTER (WHERE o.status IN ('failed', 'expired'))::int AS failed
         FROM email_outbox o
         WHERE o.tenant_id = a.tenant_id AND o.application_action_id = a.action_id
       ) mail ON true
       WHERE a.tenant_id = $1
         AND ($3::boolean = false OR (a.status = 'pending_approval' AND a.expires_at > clock_timestamp()))
         AND ($4::text IS NULL OR a.application_id = $4)
         AND ($5::text IS NULL OR a.action_id = $5)
         AND ${readsAllDatasets(
           "viewer",
           "ARRAY(SELECT input ->> 'datasetId' FROM jsonb_array_elements(rel.manifest_json -> 'inputs') input)"
         )}
       ORDER BY CASE WHEN $3::boolean THEN a.expires_at END ASC, a.created_at DESC
       LIMIT ${LIST_LIMIT}`,
      [tenantId, viewer.userId, filter.view === "pending", filter.applicationId ?? null, filter.actionId ?? null]
    );
    // Passes for every row above, and records the access to restricted datasets.
    await assertReadableDatasetsInTx(
      client,
      tenantId,
      res.rows.flatMap((row) => inputDatasetIds(row.manifest_json)),
      viewer,
      { action: "action_list" }
    );
    const specs = res.rows.map((row) => row.manifest_json.actions?.find((spec) => spec.key === row.action_key));
    const people = await client.query<{ user_id: string; display_name: string | null; email: string | null }>(
      `SELECT u.user_id, u.display_name, u.email
       FROM tenant_memberships m JOIN users u ON u.user_id = m.user_id
       WHERE m.tenant_id = $1 AND m.user_id = ANY($2::text[])`,
      [tenantId, [...new Set(specs.flatMap((spec) => spec?.recipientUserIds ?? []))]]
    );
    const byId = new Map(people.rows.map((row) => [row.user_id, row]));
    return res.rows.map((row, index) => ({
      actionId: row.action_id,
      tenantId,
      applicationId: row.application_id,
      applicationName: row.application_name,
      releaseId: row.release_id,
      releaseVersion: Number(row.release_version),
      runId: row.run_id,
      actionKey: row.action_key,
      kind: "email",
      status: row.status,
      subject: specs[index]?.subject ?? "",
      message: specs[index]?.message ?? "",
      recipients: (specs[index]?.recipientUserIds ?? []).map((userId) => ({
        userId,
        displayName: byId.get(userId)?.display_name ?? null,
        email: byId.get(userId)?.email ?? null
      })),
      rowCount: Number(row.row_count),
      referenceTime: isoTimestamp(row.reference_time),
      createdAt: isoTimestamp(row.created_at),
      expiresAt: row.expires_at ? isoTimestamp(row.expires_at) : null,
      decidedByUserId: row.decided_by_user_id,
      decidedAt: row.decided_at ? isoTimestamp(row.decided_at) : null,
      decisionNote: row.decision_note,
      errorCode: row.error_code,
      deliveries: { queued: row.queued, sent: row.sent, failed: row.failed }
    }));
  }
}
