import type {
  ApplicationEventDetail,
  ApplicationEventRecord,
  ApplicationManifest,
  ApplicationRunRecord,
  ApplicationTriggerRecord,
  CreateApplicationTriggerRequest
} from "@cogniplane/shared-types";
import type { PoolClient } from "pg";

import { decrypt, encrypt } from "../../lib/crypto-utils.js";
import { isoTimestamp } from "../../lib/db-mappers.js";
import { type Pool, withTenantScope } from "../../lib/db.js";
import { uuidv7 } from "../../lib/uuid.js";
import { AuditEventStore } from "../audit-event-store.js";
import type { DataSettingChange } from "../mail/setting-change-notices.js";
import { ApplicationDomainError, assertLiveManagerInTx } from "./application-errors.js";
import type { ApplicationStore } from "./application-store.js";
import { assertReadableDatasetsInTx, type DatasetViewer } from "./dataset-store.js";
import { generateWebhookSecret } from "./webhook-signature.js";

// Events that start application runs: a refreshed dataset or a signed webhook.
// An event is stored first, then turned into one run by the worker. The unique
// key (tenant, trigger, dedup key) makes a second delivery a no-op, and the
// unique `application_runs.trigger_event_id` keeps one run for each event.

const MAX_TRIGGERS_PER_APPLICATION = 20;
const MAX_PENDING_EVENTS_PER_TRIGGER = 1_000;
/** How long the old webhook secret works after a rotation. */
export const WEBHOOK_SECRET_OVERLAP_MS = 24 * 60 * 60_000;
export const EVENT_PAYLOAD_RETENTION_DAYS = 30;

type NoticeInTransaction = ((client: PoolClient) => Promise<void>) | undefined;
export type TriggerActor = {
  userId: string;
  role: string;
  /** Of a local session: a change of the account since the session started refuses the change. */
  securityVersion?: number;
  ownerNotice?: (change: DataSettingChange) => NoticeInTransaction;
};

export type EventOutcome =
  | { kind: "run_created"; run: ApplicationRunRecord }
  | { kind: "superseded" | "discarded" | "waiting" | "skipped" };

/** The full queue is a short state of a healthy application: the event waits. */
const WAITING_ERROR_CODES = new Set(["application_run_queue_full"]);

/** 5, 10, 20, ... seconds, at most five minutes. */
export function eventRetryDelayMs(attempts: number): number {
  return Math.min(5_000 * 2 ** Math.min(Math.max(0, attempts), 10), 5 * 60_000);
}

export function webhookPath(tenantId: string, triggerId: string): string {
  return `/webhooks/${encodeURIComponent(tenantId)}/${encodeURIComponent(triggerId)}`;
}

function mapTrigger(row: Record<string, unknown>): ApplicationTriggerRecord {
  const tenantId = String(row.tenant_id);
  const triggerId = String(row.trigger_id);
  const kind = row.kind === "webhook" ? "webhook" : "dataset_refresh";
  return {
    triggerId,
    tenantId,
    applicationId: String(row.application_id),
    kind,
    name: String(row.name),
    enabled: Boolean(row.enabled),
    datasetId: row.dataset_id ? String(row.dataset_id) : null,
    webhookPath: kind === "webhook" ? webhookPath(tenantId, triggerId) : null,
    previousSecretExpiresAt: row.previous_secret_expires_at ? isoTimestamp(row.previous_secret_expires_at) : null,
    createdByUserId: row.created_by_user_id ? String(row.created_by_user_id) : null,
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at)
  };
}

function mapEvent(row: Record<string, unknown>): ApplicationEventRecord {
  return {
    eventId: String(row.event_id),
    tenantId: String(row.tenant_id),
    applicationId: String(row.application_id),
    triggerId: String(row.trigger_id),
    kind: row.kind === "webhook" ? "webhook" : "dataset_refresh",
    dedupKey: String(row.dedup_key),
    status: String(row.status) as ApplicationEventRecord["status"],
    runId: row.run_id ? String(row.run_id) : null,
    errorCode: row.error_code ? String(row.error_code) : null,
    payloadBytes: row.payload_bytes === null ? null : Number(row.payload_bytes),
    receivedAt: isoTimestamp(row.received_at),
    processedAt: row.processed_at ? isoTimestamp(row.processed_at) : null
  };
}

const EVENT_COLUMNS = `event_id, tenant_id, application_id, trigger_id, kind, dedup_key, status, run_id,
  error_code, payload_bytes, received_at, processed_at`;

/** SQL columns: the secrets of the trigger `t` that are valid now. */
const VALID_SECRETS = `t.secret_encrypted,
  CASE WHEN t.previous_secret_expires_at > clock_timestamp() THEN t.previous_secret_encrypted END AS previous_secret_encrypted`;

export type WebhookEndpoint = {
  triggerId: string;
  applicationId: string;
  applicationActive: boolean;
  /** The current secret, and the previous one during its overlap time. */
  secrets: string[];
};

export class ApplicationTriggerStore {
  constructor(
    private readonly db: Pool,
    private readonly deps: { secret: string; applications: Pick<ApplicationStore, "enqueueRunInTx"> }
  ) {}

  async listTriggers(
    tenantId: string,
    applicationId: string,
    viewer: DatasetViewer
  ): Promise<{ triggers: ApplicationTriggerRecord[]; recentEvents: ApplicationEventRecord[] }> {
    return withTenantScope(this.db, tenantId, async (client) => {
      await this.assertApplicationReadable(client, tenantId, applicationId, viewer, "trigger_list");
      const triggers = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_triggers WHERE tenant_id = $1 AND application_id = $2 ORDER BY created_at, trigger_id`,
        [tenantId, applicationId]
      );
      const events = await client.query<Record<string, unknown>>(
        `SELECT ${EVENT_COLUMNS} FROM application_events
         WHERE tenant_id = $1 AND application_id = $2
         ORDER BY received_at DESC LIMIT 20`,
        [tenantId, applicationId]
      );
      return { triggers: triggers.rows.map(mapTrigger), recentEvents: events.rows.map(mapEvent) };
    });
  }

  async getEvent(
    tenantId: string,
    applicationId: string,
    eventId: string,
    viewer: DatasetViewer
  ): Promise<ApplicationEventDetail | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      await this.assertApplicationReadable(client, tenantId, applicationId, viewer, "trigger_event_read");
      const res = await client.query<Record<string, unknown>>(
        `SELECT ${EVENT_COLUMNS}, payload_text FROM application_events
         WHERE tenant_id = $1 AND application_id = $2 AND event_id = $3`,
        [tenantId, applicationId, eventId]
      );
      const row = res.rows[0];
      return row ? { ...mapEvent(row), payloadText: row.payload_text === null ? null : String(row.payload_text) } : null;
    });
  }

  async createTrigger(
    tenantId: string,
    applicationId: string,
    input: CreateApplicationTriggerRequest,
    actor: TriggerActor
  ): Promise<{ trigger: ApplicationTriggerRecord; secret: string | null }> {
    const triggerId = uuidv7();
    const secret = input.kind === "webhook" ? generateWebhookSecret() : null;
    return withTenantScope(this.db, tenantId, async (client) => {
      await assertLiveManagerInTx(client, tenantId, actor);
      await this.lockApplication(client, tenantId, applicationId);
      await this.assertApplicationReadable(client, tenantId, applicationId, actor, "trigger_create");
      const count = await client.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM application_triggers WHERE tenant_id = $1 AND application_id = $2`,
        [tenantId, applicationId]
      );
      if (Number(count.rows[0]?.count ?? 0) >= MAX_TRIGGERS_PER_APPLICATION) {
        throw new ApplicationDomainError(409, "trigger_limit_reached", "This application has the maximum number of triggers.");
      }
      if (input.kind === "dataset_refresh") {
        await this.assertDatasetInput(client, tenantId, applicationId, input.datasetId);
      }
      const ins = await client.query<Record<string, unknown>>(
        `INSERT INTO application_triggers (
           tenant_id, trigger_id, application_id, kind, name, dataset_id, secret_encrypted, created_by_user_id
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (tenant_id, dataset_id, application_id) WHERE dataset_id IS NOT NULL DO NOTHING
         RETURNING *`,
        [
          tenantId,
          triggerId,
          applicationId,
          input.kind,
          input.name,
          input.kind === "dataset_refresh" ? input.datasetId : null,
          secret ? encrypt(secret, this.deps.secret) : null,
          actor.userId
        ]
      );
      if (ins.rowCount === 0) {
        throw new ApplicationDomainError(409, "trigger_exists", "This dataset already starts runs of this application.");
      }
      const trigger = mapTrigger(ins.rows[0]!);
      await this.audit(client, "application.trigger_created", trigger, actor, "created");
      return { trigger, secret };
    });
  }

  /** `kind` first, so the route can ask for step-up before it turns a webhook on. */
  async getTrigger(tenantId: string, applicationId: string, triggerId: string): Promise<ApplicationTriggerRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_triggers WHERE tenant_id = $1 AND application_id = $2 AND trigger_id = $3`,
        [tenantId, applicationId, triggerId]
      );
      return res.rowCount ? mapTrigger(res.rows[0]!) : null;
    });
  }

  async setEnabled(
    tenantId: string,
    applicationId: string,
    triggerId: string,
    enabled: boolean,
    actor: TriggerActor
  ): Promise<ApplicationTriggerRecord> {
    return withTenantScope(this.db, tenantId, async (client) => {
      await assertLiveManagerInTx(client, tenantId, actor);
      const before = await this.lockTrigger(client, tenantId, applicationId, triggerId);
      // Any manager can stop a trigger, as for a mandate.
      if (enabled) await this.assertApplicationReadable(client, tenantId, applicationId, actor, "trigger_enable");
      if (before.enabled === enabled) return before;
      const upd = await client.query<Record<string, unknown>>(
        `UPDATE application_triggers SET enabled = $3, updated_at = now()
         WHERE tenant_id = $1 AND trigger_id = $2 RETURNING *`,
        [tenantId, triggerId, enabled]
      );
      const trigger = mapTrigger(upd.rows[0]!);
      await this.audit(
        client,
        enabled ? "application.trigger_enabled" : "application.trigger_disabled",
        trigger,
        actor,
        enabled ? "enabled" : null
      );
      return trigger;
    });
  }

  async rotateSecret(
    tenantId: string,
    applicationId: string,
    triggerId: string,
    options: { revokePrevious: boolean },
    actor: TriggerActor
  ): Promise<{ trigger: ApplicationTriggerRecord; secret: string }> {
    const secret = generateWebhookSecret();
    return withTenantScope(this.db, tenantId, async (client) => {
      await assertLiveManagerInTx(client, tenantId, actor);
      const before = await this.lockTrigger(client, tenantId, applicationId, triggerId);
      await this.assertApplicationReadable(client, tenantId, applicationId, actor, "trigger_rotate_secret");
      if (before.kind !== "webhook") {
        throw new ApplicationDomainError(409, "not_a_webhook", "Only a webhook trigger has a secret.");
      }
      const upd = await client.query<Record<string, unknown>>(
        `UPDATE application_triggers
         SET previous_secret_encrypted = CASE WHEN $4 THEN NULL ELSE secret_encrypted END,
             previous_secret_expires_at = CASE WHEN $4 THEN NULL ELSE now() + ($5::bigint * interval '1 millisecond') END,
             secret_encrypted = $3,
             updated_at = now()
         WHERE tenant_id = $1 AND trigger_id = $2
         RETURNING *`,
        [tenantId, triggerId, encrypt(secret, this.deps.secret), options.revokePrevious, WEBHOOK_SECRET_OVERLAP_MS]
      );
      const trigger = mapTrigger(upd.rows[0]!);
      await this.audit(client, "application.webhook_secret_rotated", trigger, actor, "secret_rotated");
      return { trigger, secret };
    });
  }

  /** The endpoint of an enabled webhook. The caller has no identity yet: the signature is the proof. */
  async getWebhookEndpoint(tenantId: string, triggerId: string): Promise<WebhookEndpoint | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const res = await client.query<{
        application_id: string;
        secret_encrypted: string;
        previous_secret_encrypted: string | null;
        application_active: boolean;
      }>(
        `SELECT t.application_id, ${VALID_SECRETS},
                (a.status = 'active' AND a.report_state = 'active' AND a.active_release_id IS NOT NULL) AS application_active
         FROM application_triggers t
         JOIN applications a ON a.tenant_id = t.tenant_id AND a.application_id = t.application_id
         WHERE t.tenant_id = $1 AND t.trigger_id = $2 AND t.kind = 'webhook' AND t.enabled`,
        [tenantId, triggerId]
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        triggerId,
        applicationId: row.application_id,
        applicationActive: row.application_active,
        secrets: this.validSecrets(row)
      };
    });
  }

  async hasEvent(tenantId: string, triggerId: string, dedupKey: string): Promise<boolean> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const res = await client.query(
        `SELECT 1 FROM application_events WHERE tenant_id = $1 AND trigger_id = $2 AND dedup_key = $3`,
        [tenantId, triggerId, dedupKey]
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  private validSecrets(row: { secret_encrypted: string; previous_secret_encrypted: string | null }): string[] {
    return [row.secret_encrypted, row.previous_secret_encrypted]
      .filter((value): value is string => value !== null)
      .map((value) => decrypt(value, this.deps.secret));
  }

  /**
   * Stores a webhook event. The caller answers the sender only after this
   * commit. `duplicate`: another delivery of the same `webhook-id` won.
   * `disabled`: the webhook, or the secret that signed the request, stopped
   * being valid after the route checked it.
   */
  async storeWebhookEvent(input: {
    tenantId: string;
    triggerId: string;
    webhookId: string;
    /** The secret that the signature matched. */
    signedWith: string;
    payloadText: string;
    payloadBytes: number;
  }): Promise<"stored" | "duplicate" | "backlog_full" | "disabled"> {
    return withTenantScope(this.db, input.tenantId, async (client) => {
      // The share lock makes this wait for a change that turns the trigger off or replaces its secret.
      const trigger = await client.query<{
        application_id: string;
        secret_encrypted: string;
        previous_secret_encrypted: string | null;
      }>(
        `SELECT t.application_id, ${VALID_SECRETS}
         FROM application_triggers t
         WHERE t.tenant_id = $1 AND t.trigger_id = $2 AND t.kind = 'webhook' AND t.enabled
         FOR SHARE`,
        [input.tenantId, input.triggerId]
      );
      const row = trigger.rows[0];
      if (!row || !this.validSecrets(row).includes(input.signedWith)) return "disabled";
      const applicationId = row.application_id;
      const pending = await client.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM (
           SELECT 1 FROM application_events
           WHERE tenant_id = $1 AND trigger_id = $2 AND status = 'pending' LIMIT $3
         ) waiting`,
        [input.tenantId, input.triggerId, MAX_PENDING_EVENTS_PER_TRIGGER]
      );
      if (Number(pending.rows[0]?.count ?? 0) >= MAX_PENDING_EVENTS_PER_TRIGGER) return "backlog_full";
      const eventId = uuidv7();
      const ins = await client.query(
        `INSERT INTO application_events (
           tenant_id, event_id, trigger_id, application_id, kind, dedup_key, payload_text, payload_bytes
         )
         VALUES ($1, $2, $3, $4, 'webhook', $5, $6, $7)
         ON CONFLICT (tenant_id, trigger_id, dedup_key) DO NOTHING`,
        [
          input.tenantId,
          eventId,
          input.triggerId,
          applicationId,
          input.webhookId,
          input.payloadText,
          input.payloadBytes
        ]
      );
      if (ins.rowCount === 0) return "duplicate";
      await AuditEventStore.createInTransaction(client, {
        tenantId: input.tenantId,
        sessionId: null,
        userId: null,
        type: "application.webhook_received",
        payload: { applicationId, triggerId: input.triggerId, eventId }
      });
      return "stored";
    });
  }

  /**
   * Turns one pending event into its run. A full run queue leaves the event
   * pending with a later retry time, so no event is lost. An application that
   * cannot run (suspended, no valid release) discards it with the reason.
   */
  async processEvent(tenantId: string, eventId: string): Promise<EventOutcome> {
    try {
      return await withTenantScope(this.db, tenantId, async (client): Promise<EventOutcome> => {
        // Lock order: application, then event. The event alone cannot be
        // locked first: a revocation holds the application lock and updates events.
        const peek = await client.query<{ application_id: string }>(
          `SELECT application_id FROM application_events WHERE tenant_id = $1 AND event_id = $2`,
          [tenantId, eventId]
        );
        if (peek.rowCount === 0) return { kind: "skipped" };
        const applicationId = peek.rows[0]!.application_id;
        await this.lockApplication(client, tenantId, applicationId);
        const res = await client.query<Record<string, unknown>>(
          `SELECT ${EVENT_COLUMNS}, EXISTS (
             SELECT FROM applications a WHERE a.tenant_id=e.tenant_id AND a.application_id=e.application_id
               AND a.report_state='active' AND (a.report_resumed_at IS NULL OR e.received_at>=a.report_resumed_at)
           ) AS delivery_enabled FROM application_events e
           WHERE tenant_id = $1 AND event_id = $2 AND status = 'pending' AND next_attempt_at <= clock_timestamp()
           FOR UPDATE SKIP LOCKED`,
          [tenantId, eventId]
        );
        if (res.rowCount === 0) return { kind: "skipped" };
        // A concurrent upload or webhook can finish after the pending-event sweep.
        if (!res.rows[0]!.delivery_enabled) {
          await this.finishEvent(client, tenantId, eventId, "discarded", null, "report_paused");
          return { kind: "discarded" };
        }
        const event = mapEvent(res.rows[0]!);
        const trigger = await client.query<{ enabled: boolean }>(
          `SELECT enabled FROM application_triggers WHERE tenant_id = $1 AND trigger_id = $2`,
          [tenantId, event.triggerId]
        );
        if (!trigger.rows[0]?.enabled) {
          await this.finishEvent(client, tenantId, eventId, "discarded", null, "trigger_disabled");
          return { kind: "discarded" };
        }

        // A run reads the latest snapshot, so the newest refresh of a dataset
        // stands for the older ones, also when it has its run already.
        if (event.kind === "dataset_refresh") {
          const newer = await client.query(
            `SELECT 1 FROM application_events
             WHERE tenant_id = $1 AND trigger_id = $2 AND kind = 'dataset_refresh'
               AND status IN ('pending', 'run_created') AND event_id <> $3
               AND (received_at, event_id) > (SELECT received_at, event_id FROM application_events
                                              WHERE tenant_id = $1 AND event_id = $3)
             LIMIT 1`,
            [tenantId, event.triggerId, eventId]
          );
          if (newer.rowCount) {
            await this.finishEvent(client, tenantId, eventId, "superseded", null, "newer_refresh");
            return { kind: "superseded" };
          }
        }

        const run = await this.deps.applications.enqueueRunInTx(client, tenantId, applicationId, {
          triggerKind: event.kind === "webhook" ? "webhook" : "data_event",
          humanPresence: false,
          initiatedByUserId: null,
          triggerEventId: eventId
        });
        await this.finishEvent(client, tenantId, eventId, "run_created", run.runId, null);
        return { kind: "run_created", run };
      });
    } catch (error) {
      if (!(error instanceof ApplicationDomainError)) {
        await this.postpone(tenantId, eventId, "event_processing_failed").catch(() => undefined);
        throw error;
      }
      // A release change after selection can require a different worker.
      if (error.code === "executor_not_configured") return { kind: "skipped" };
      if (WAITING_ERROR_CODES.has(error.code)) {
        await this.postpone(tenantId, eventId, error.code);
        return { kind: "waiting" };
      }
      await withTenantScope(this.db, tenantId, (client) =>
        this.finishEvent(client, tenantId, eventId, "discarded", null, error.code)
      );
      return { kind: "discarded" };
    }
  }

  private async postpone(tenantId: string, eventId: string, errorCode: string): Promise<void> {
    await withTenantScope(this.db, tenantId, async (client) => {
      const res = await client.query<{ attempts: number }>(
        `SELECT attempts FROM application_events WHERE tenant_id = $1 AND event_id = $2 AND status = 'pending' FOR UPDATE`,
        [tenantId, eventId]
      );
      if (res.rowCount === 0) return;
      const attempts = Number(res.rows[0]!.attempts);
      await client.query(
        `UPDATE application_events
         SET attempts = attempts + 1, error_code = $3,
             next_attempt_at = clock_timestamp() + ($4::int * interval '1 millisecond')
         WHERE tenant_id = $1 AND event_id = $2`,
        [tenantId, eventId, errorCode, eventRetryDelayMs(attempts)]
      );
    });
  }

  private async finishEvent(
    client: PoolClient,
    tenantId: string,
    eventId: string,
    status: "run_created" | "superseded" | "discarded",
    runId: string | null,
    errorCode: string | null
  ): Promise<void> {
    await client.query(
      `UPDATE application_events
       SET status = $3, run_id = $4, error_code = $5, processed_at = now()
       WHERE tenant_id = $1 AND event_id = $2 AND status = 'pending'`,
      [tenantId, eventId, status, runId, errorCode]
    );
  }

  private async lockApplication(client: PoolClient, tenantId: string, applicationId: string): Promise<void> {
    const res = await client.query(
      `SELECT 1 FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE`,
      [tenantId, applicationId]
    );
    if (res.rowCount === 0) throw new ApplicationDomainError(404, "application_not_found", "Application not found.");
  }

  private async lockTrigger(
    client: PoolClient,
    tenantId: string,
    applicationId: string,
    triggerId: string
  ): Promise<ApplicationTriggerRecord> {
    const res = await client.query<Record<string, unknown>>(
      `SELECT * FROM application_triggers
       WHERE tenant_id = $1 AND application_id = $2 AND trigger_id = $3 FOR UPDATE`,
      [tenantId, applicationId, triggerId]
    );
    if (res.rowCount === 0) throw new ApplicationDomainError(404, "trigger_not_found", "Trigger not found.");
    return mapTrigger(res.rows[0]!);
  }

  private async assertDatasetInput(
    client: PoolClient,
    tenantId: string,
    applicationId: string,
    datasetId: string
  ): Promise<void> {
    if (!(await this.inputDatasetIds(client, tenantId, applicationId)).includes(datasetId)) {
      throw new ApplicationDomainError(
        400,
        "dataset_not_an_input",
        "The dataset is not an input of a release of this application."
      );
    }
  }

  private async inputDatasetIds(client: PoolClient, tenantId: string, applicationId: string): Promise<string[]> {
    const releases = await client.query<{ manifest_json: ApplicationManifest | null }>(
      `SELECT manifest_json FROM application_releases WHERE tenant_id = $1 AND application_id = $2`,
      [tenantId, applicationId]
    );
    return releases.rows.flatMap((row) => row.manifest_json?.inputs.map((input) => input.datasetId) ?? []);
  }

  /** The dataset rule of the application page: a manager needs a grant for each restricted input. */
  private async assertApplicationReadable(
    client: PoolClient,
    tenantId: string,
    applicationId: string,
    viewer: DatasetViewer,
    action: string
  ): Promise<void> {
    // Before the first draft the Builder source is already restricted.
    // Dataset triggers still require an actual input of a release.
    const source = await client.query<{ builder_dataset_id: string | null }>(
      "SELECT builder_dataset_id FROM applications WHERE tenant_id=$1 AND application_id=$2",
      [tenantId, applicationId]
    );
    const ids = await this.inputDatasetIds(client, tenantId, applicationId);
    const builderSource = source.rows[0]?.builder_dataset_id;
    if (builderSource) ids.push(builderSource);
    await assertReadableDatasetsInTx(client, tenantId, ids, viewer, { action, applicationId });
  }

  private async audit(
    client: PoolClient,
    type:
      | "application.trigger_created"
      | "application.trigger_enabled"
      | "application.trigger_disabled"
      | "application.webhook_secret_rotated",
    trigger: ApplicationTriggerRecord,
    actor: TriggerActor,
    /** Null when owners get no notice. Only a webhook opens the application to a sender outside. */
    noticeChange: "created" | "enabled" | "secret_rotated" | null
  ): Promise<void> {
    await AuditEventStore.createInTransaction(client, {
      tenantId: trigger.tenantId,
      sessionId: null,
      userId: actor.userId,
      type,
      payload: {
        applicationId: trigger.applicationId,
        triggerId: trigger.triggerId,
        kind: trigger.kind,
        datasetId: trigger.datasetId
      },
      alsoInTransaction:
        noticeChange && trigger.kind === "webhook"
          ? actor.ownerNotice?.({
              setting: "application_webhook",
              applicationId: trigger.applicationId,
              triggerId: trigger.triggerId,
              change: noticeChange
            })
          : undefined
    });
  }
}
