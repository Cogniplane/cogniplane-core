import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { ApplicationEmailAction, ApplicationManifest } from "@cogniplane/shared-types";
import Fastify from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";

import { decrypt } from "../lib/crypto-utils.js";
import { withTenantScope } from "../lib/db.js";
import { registerApplicationWebhookRoutes } from "../routes/application-webhooks.js";
import { ApplicationActionStore } from "../services/applications/application-action-store.js";
import type { ApplicationExecutor, ExecuteDuckDbInput } from "../services/applications/application-executor.js";
import { ApplicationPolicyGuard } from "../services/applications/application-policy.js";
import { ApplicationRunWorker } from "../services/applications/application-run-worker.js";
import {
  APPLICATION_ENGINE_VERSION,
  buildPilotManifest,
  PILOT_METRIC_DEFINITION,
  PILOT_STALE_TICKETS_SQL,
  resolveExecutorTemplateVersion
} from "../services/applications/application-sql.js";
import { ApplicationStore } from "../services/applications/application-store.js";
import { ApplicationTriggerStore } from "../services/applications/application-trigger-store.js";
import { DatasetStore } from "../services/applications/dataset-store.js";
import { signWebhook } from "../services/applications/webhook-signature.js";
import { LocalArtifactStorage } from "../services/artifacts/artifact-storage.js";
import { MailOutboxWorker } from "../services/mail/mail-outbox-worker.js";
import { MailOutbox } from "../services/mail/mail-outbox.js";
import { TENANT_MEMBERSHIP_LOCK_SQL } from "../services/member-authority.js";
import { PolicyDecisionStore } from "../services/policy/policy-decision-store.js";
import { PolicyRuleStore } from "../services/policy/policy-rule-store.js";
import { TenantSettingsStore } from "../services/tenant-settings-store.js";
import { createSilentLogger } from "../test-helpers/silent-logger.js";
import { adminDatabaseUrl, appPool, maintenancePool, superuserPool } from "./support/database.js";
import { seedAccount } from "./support/fixtures.js";

// Phase 3 of governed applications, against the real database: an event that
// arrives twice gives one run, and an approval that expired sends nothing.

const SECRET = "application-events-integration-secret-0123456789";
const TEMPLATE = resolveExecutorTemplateVersion("tpl-events");
const CSV = "ticket_id,title,status,assignee,updated_at\nTCK-101,Old bug,open,alice,2026-12-01T00:00:00Z\n";
const COLUMNS = [
  { name: "ticket_id", type: "text" as const },
  { name: "title", type: "text" as const },
  { name: "status", type: "text" as const },
  { name: "assignee", type: "text" as const },
  { name: "updated_at", type: "timestamp" as const },
  { name: "hours_since_update", type: "integer" as const }
];
const ROW = {
  ticket_id: "TCK-101", title: "Old bug", status: "open", assignee: "alice",
  updated_at: "2026-12-01T00:00:00Z", hours_since_update: 462
};

let storageDir = "";
beforeAll(async () => {
  storageDir = await mkdtemp(path.join(os.tmpdir(), "cogniplane-app-events-"));
});
afterAll(() => rm(storageDir, { recursive: true, force: true }));

// A worker takes the runs and the events of every tenant, so a test leaves none waiting.
afterEach(async () => {
  if (!adminDatabaseUrl()) return;
  await superuserPool().query(
    `UPDATE application_runs SET status = 'cancelled' WHERE status = 'queued' AND tenant_id LIKE 'app-ev-%'`
  );
  await superuserPool().query(
    `UPDATE application_events SET status = 'discarded' WHERE status = 'pending' AND tenant_id LIKE 'app-ev-%'`
  );
});

type Setup = Awaited<ReturnType<typeof setup>>;

async function addMember(tenantId: string, role: "owner" | "admin" | "member"): Promise<string> {
  const userId = `${role}-${randomUUID()}`;
  await superuserPool().query(`INSERT INTO users (user_id, email) VALUES ($1, $2)`, [userId, `${userId}@example.test`]);
  await seedAccount(tenantId, userId);
  await superuserPool().query(
    `INSERT INTO tenant_memberships (tenant_id, user_id, role, role_granted_at) VALUES ($1, $2, $3, NOW() - INTERVAL '7 days')`,
    [tenantId, userId, role]
  );
  return userId;
}

/** A tenant with an owner, an admin and a member, and one application with an approved release. */
async function setup(options: {
  action?: Partial<ApplicationEmailAction>;
  condition?: string;
  sensitivity?: "standard" | "restricted";
} = {}) {
  const tenantId = `app-ev-${randomUUID()}`;
  await superuserPool().query(
    `INSERT INTO tenants (tenant_id, tenant_name, slug) VALUES ($1, 'Events Org', $1)`,
    [tenantId]
  );
  const [owner, admin, member] = [await addMember(tenantId, "owner"), await addMember(tenantId, "admin"), await addMember(tenantId, "member")];
  const mail = new MailOutbox({ secret: SECRET });
  const datasets = new DatasetStore(appPool(), new LocalArtifactStorage(storageDir));
  const applications = new ApplicationStore(appPool(), { engineVersion: APPLICATION_ENGINE_VERSION, templateVersion: TEMPLATE, mail });
  const triggers = new ApplicationTriggerStore(appPool(), { secret: SECRET, applications });
  const actions = new ApplicationActionStore(appPool(), { mail });
  const dataset = await datasets.createDataset(tenantId, { name: "Tickets", sensitivity: options.sensitivity }, owner);
  if (options.sensitivity === "restricted") {
    await datasets.upsertDatasetGrant(tenantId, dataset.datasetId, { userId: admin, role: "reader" }, owner);
  }
  const upload = () =>
    datasets.uploadCsvSnapshot(tenantId, dataset.datasetId, Buffer.from(CSV), { uploadedByUserId: owner });
  await upload();
  const app = await applications.createApplication(tenantId, { slug: "stale-tickets", name: "Stale tickets" }, owner);

  const release = async (manifest: ApplicationManifest) => {
    const draft = await applications.createDraftRelease(
      tenantId,
      app.applicationId,
      { sqlQuery: PILOT_STALE_TICKETS_SQL, manifest, metricDefinition: PILOT_METRIC_DEFINITION },
      owner
    );
    await applications.submitReleaseForApproval(tenantId, app.applicationId, draft.releaseId, owner);
    await applications.approveRelease(
      tenantId,
      app.applicationId,
      draft.releaseId,
      { userId: admin, role: "admin", coolingOffMs: 0, verifyStepUp: async () => true },
      { expectedRevisionHash: draft.revisionHash }
    );
    return draft.releaseId;
  };
  const manifest: ApplicationManifest = {
    ...buildPilotManifest(dataset.datasetId),
    ...(options.condition ? { eventCondition: { sqlQuery: options.condition } } : {}),
    ...(options.action
      ? {
          actions: [
            {
              key: "notify", kind: "email" as const, recipientUserIds: [member, admin], subject: "Stale tickets need attention",
              message: "Please look at the report.", onlyWhenRows: true, requiresApproval: true, approvalTtlMinutes: 60, ...options.action
            }
          ]
        }
      : {})
  };
  await release(manifest);

  const executeDuckDb = vi.fn(async (input: ExecuteDuckDbInput) => ({
    ...(input.conditionSql ? { conditionMet: true as boolean | undefined } : {}),
    sandboxId: null, columns: COLUMNS, rows: [ROW], totalRowCount: 1, executorStartMs: 5, executorDurationMs: 5,
    inputBytes: 10, outputBytes: 10, estimatedCostMicrousd: 1
  }));
  const makeWorker = (executors: ("e2b_duckdb" | "local_duckdb")[], templateVersion = TEMPLATE) => new ApplicationRunWorker({
    executors,
    db: appPool(), maintenanceDb: maintenancePool(), applications, triggers, actions,
    datasets,
    executor: { engineVersion: APPLICATION_ENGINE_VERSION, templateVersion, executeDuckDb } as ApplicationExecutor,
    policyGuard: new ApplicationPolicyGuard({
      rules: new PolicyRuleStore(appPool()), decisions: new PolicyDecisionStore(appPool()), tenantSettings: new TenantSettingsStore(appPool())
    }),
    logger: createSilentLogger()
  });
  const worker = makeWorker(["e2b_duckdb"]);
  const enqueue = (initiatedByUserId: string | null = null) =>
    applications.enqueueRun(tenantId, app.applicationId, {
      triggerKind: initiatedByUserId ? "manual" : "schedule", humanPresence: Boolean(initiatedByUserId), initiatedByUserId
    });
  return {
    tenantId, owner, admin, member, mail, datasets, applications, triggers, actions, dataset, upload, release, manifest,
    applicationId: app.applicationId, executeDuckDb, worker, makeWorker, enqueue,
    ownerActor: { userId: owner, role: "owner", coolingOffMs: 0 },
    adminActor: { userId: admin, role: "admin", coolingOffMs: 0 }
  };
}

async function rows<T>(sql: string, values: unknown[]): Promise<T[]> {
  return (await superuserPool().query(sql, values)).rows as T[];
}
const runsOf = (s: Setup) =>
  rows<{ run_id: string; status: string; error_code: string | null; trigger_kind: string; trigger_event_id: string | null; finished_at: Date | null }>(
    `SELECT * FROM application_runs WHERE tenant_id = $1 ORDER BY run_id`, [s.tenantId]
  );
const eventsOf = (s: Setup) =>
  rows<{ event_id: string; status: string; error_code: string | null; run_id: string | null; payload_text: string | null; attempts: number }>(
    `SELECT * FROM application_events WHERE tenant_id = $1 ORDER BY received_at`, [s.tenantId]
  );
const mailsOf = (s: Setup, kind: "application_action" | "application_approval_requested") =>
  rows<{ email_id: string; user_id: string; status: string; message_encrypted: string | null }>(
    `SELECT * FROM email_outbox WHERE tenant_id = $1 AND kind = $2 ORDER BY user_id`, [s.tenantId, kind]
  );
const outputsOf = (s: Setup) => rows(`SELECT 1 FROM application_run_outputs WHERE tenant_id = $1`, [s.tenantId]);
const makeEventsDue = (s: Setup) =>
  superuserPool().query(`UPDATE application_events SET next_attempt_at = now() WHERE tenant_id = $1`, [s.tenantId]);
const expireActions = (s: Setup) =>
  superuserPool().query(`UPDATE application_run_actions SET expires_at = now() - interval '1 second' WHERE tenant_id = $1`, [s.tenantId]);

/** Waits until this many connections wait for a lock. */
async function waitForBlocked(count: number): Promise<void> {
  await vi.waitFor(
    async () => {
      const [row] = await rows<{ waiting: number }>(
        `SELECT COUNT(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`, []
      );
      expect(row!.waiting).toBeGreaterThanOrEqual(count);
    },
    { timeout: 5_000, interval: 25 }
  );
}

/** `afterSignature` runs in the rate limit of the webhook, between the signature check and the store. */
async function webhookApp(s: Setup, afterSignature?: () => Promise<void>) {
  const app = Fastify();
  onTestFinished(() => app.close());
  await registerApplicationWebhookRoutes(app, {
    triggers: s.triggers,
    limits: {
      consumeRateLimit: async (key) => {
        if (key.resource === "application_webhook") await afterSignature?.();
        return null;
      }
    }
  });
  const deliver = (input: { path: string; secret: string; id: string; body?: string; at?: number }) => {
    const body = input.body ?? JSON.stringify({ type: "ticket.updated" });
    const timestamp = input.at ?? Math.floor(Date.now() / 1000);
    return app.inject({
      method: "POST", url: input.path, payload: body,
      headers: {
        "content-type": "application/json", "webhook-id": input.id, "webhook-timestamp": String(timestamp),
        "webhook-signature": signWebhook(input.secret, input.id, timestamp, Buffer.from(body))
      }
    });
  };
  return deliver;
}

async function createWebhook(s: Setup) {
  const { trigger, secret } = await s.triggers.createTrigger(
    s.tenantId, s.applicationId, { kind: "webhook", name: "Ticket system" }, { userId: s.owner, role: "owner" }
  );
  return { triggerId: trigger.triggerId, path: trigger.webhookPath!, secret: secret! };
}
const createRefreshTrigger = (s: Setup) =>
  s.triggers.createTrigger(
    s.tenantId, s.applicationId, { kind: "dataset_refresh", name: "Tickets refreshed", datasetId: s.dataset.datasetId },
    { userId: s.owner, role: "owner" }
  );

describe.skipIf(!adminDatabaseUrl())("application events", () => {
  test("a worker without the required executor leaves due events and schedules for a compatible worker", async () => {
    const s = await setup();
    const hook = await createWebhook(s);
    const deliver = await webhookApp(s);
    expect((await deliver({ ...hook, id: "msg_wait" })).statusCode).toBe(202);
    await superuserPool().query(
      `UPDATE applications SET schedule_cron = '0 8 * * *', next_run_at = now() - interval '1 hour'
       WHERE tenant_id = $1 AND application_id = $2`, [s.tenantId, s.applicationId]
    );
    const incompatible = s.makeWorker(["e2b_duckdb"], "another-template");
    expect((await incompatible.tick()).enqueued).toBe(0);
    const local = s.makeWorker(["local_duckdb"]);
    await local.tick();
    await local.tick();
    expect(await runsOf(s)).toHaveLength(0);
    expect(await eventsOf(s)).toMatchObject([{ status: "pending", attempts: 0 }]);
    await s.worker.tick();
    expect((await runsOf(s)).map(run => run.trigger_kind).sort()).toEqual(["schedule", "webhook"]);
    expect(await eventsOf(s)).toMatchObject([{ status: "run_created" }]);
  });

  test("a webhook that arrives twice, also at the same time, gives one event and one run", async () => {
    const s = await setup();
    const hook = await createWebhook(s);
    const deliver = await webhookApp(s);

    const first = await deliver({ ...hook, id: "msg_1" });
    expect(first.statusCode, first.body).toBe(202);
    expect(first.json()).toEqual({ accepted: true, duplicate: false });
    expect((await deliver({ ...hook, id: "msg_1" })).json()).toEqual({ accepted: true, duplicate: true });

    const parallel = await Promise.all(Array.from({ length: 8 }, () => deliver({ ...hook, id: "msg_2" })));
    expect(parallel.map((res) => res.statusCode)).toEqual(Array(8).fill(202));
    expect(parallel.filter((res) => res.json().duplicate === false)).toHaveLength(1);

    const events = await eventsOf(s);
    expect(events).toHaveLength(2);
    // Several workers on the same event, then again after it has its run.
    const outcomes = await Promise.all(
      events.flatMap((event) => Array.from({ length: 4 }, () => s.triggers.processEvent(s.tenantId, event.event_id)))
    );
    expect(outcomes.filter((outcome) => outcome.kind === "run_created")).toHaveLength(2);
    expect(await deliver({ ...hook, id: "msg_2" }).then((res) => res.json())).toEqual({ accepted: true, duplicate: true });

    const runs = await runsOf(s);
    expect(runs).toHaveLength(2);
    expect(new Set(runs.map((run) => run.trigger_event_id))).toEqual(new Set(events.map((event) => event.event_id)));
    expect(runs.every((run) => run.trigger_kind === "webhook")).toBe(true);
    // The unique index is the last guard.
    await expect(
      withTenantScope(appPool(), s.tenantId, (client) =>
        s.applications.enqueueRunInTx(client, s.tenantId, s.applicationId, {
          triggerKind: "webhook", humanPresence: false, initiatedByUserId: null, triggerEventId: events[0]!.event_id
        })
      )
    ).rejects.toMatchObject({ code: "23505" });
  });

  test("signature failures, an unknown endpoint and a disabled webhook get the same answer and store nothing", async () => {
    const s = await setup();
    const hook = await createWebhook(s);
    const deliver = await webhookApp(s);
    const wrongSecret = await deliver({ ...hook, id: "m1", secret: `whsec_${Buffer.alloc(32, 1).toString("base64")}` });
    const old = await deliver({ ...hook, id: "m2", at: Math.floor(Date.now() / 1000) - 600 });
    const unknown = await deliver({ ...hook, id: "m3", path: hook.path.replace(hook.triggerId, "no-such-trigger") });
    const otherTenant = await setup();
    const crossTenant = await deliver({ ...hook, id: "m4", path: hook.path.replace(s.tenantId, otherTenant.tenantId) });
    await s.triggers.setEnabled(s.tenantId, s.applicationId, hook.triggerId, false, { userId: s.owner, role: "owner" });
    const disabled = await deliver({ ...hook, id: "m5" });
    for (const res of [wrongSecret, old, unknown, crossTenant, disabled]) {
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual(wrongSecret.json());
    }
    expect(await eventsOf(s)).toEqual([]);
  });

  test("the old secret works until the rotation revokes it", async () => {
    const s = await setup();
    const hook = await createWebhook(s);
    const deliver = await webhookApp(s);
    const actor = { userId: s.owner, role: "owner" };
    const rotated = await s.triggers.rotateSecret(s.tenantId, s.applicationId, hook.triggerId, { revokePrevious: false }, actor);
    expect(rotated.trigger.previousSecretExpiresAt).not.toBeNull();
    expect((await deliver({ ...hook, id: "r1" })).statusCode).toBe(202);
    expect((await deliver({ ...hook, secret: rotated.secret, id: "r2" })).statusCode).toBe(202);
    const revoked = await s.triggers.rotateSecret(s.tenantId, s.applicationId, hook.triggerId, { revokePrevious: true }, actor);
    expect(revoked.trigger.previousSecretExpiresAt).toBeNull();
    expect((await deliver({ ...hook, secret: rotated.secret, id: "r3" })).statusCode).toBe(401);
    expect((await deliver({ ...hook, secret: revoked.secret, id: "r4" })).statusCode).toBe(202);
    const stored = await rows<{ secret_encrypted: string }>(`SELECT secret_encrypted FROM application_triggers WHERE tenant_id = $1`, [s.tenantId]);
    expect(stored[0]!.secret_encrypted).not.toContain(revoked.secret);
  });

  test("a refresh starts one run, and refreshes that wait together share the newest one", async () => {
    const s = await setup();
    await createRefreshTrigger(s);
    await expect(createRefreshTrigger(s)).rejects.toMatchObject({ code: "trigger_exists" });
    const other = await s.datasets.createDataset(s.tenantId, { name: "Other" }, s.owner);
    await expect(
      s.triggers.createTrigger(
        s.tenantId, s.applicationId, { kind: "dataset_refresh", name: "x", datasetId: other.datasetId }, { userId: s.owner, role: "owner" }
      )
    ).rejects.toMatchObject({ code: "dataset_not_an_input" });

    await s.upload();
    await s.upload();
    await s.worker.tick();
    await s.worker.tick();
    expect((await eventsOf(s)).map((event) => event.status)).toEqual(["superseded", "run_created"]);
    const runs = await runsOf(s);
    expect(runs.map((run) => [run.trigger_kind, run.status])).toEqual([["data_event", "succeeded"]]);
  });

  test("a refresh that waited starts no run after a newer refresh has its run", async () => {
    const s = await setup();
    await createRefreshTrigger(s);
    for (let i = 0; i < 20; i += 1) await s.enqueue();
    await s.upload();
    const [older] = await eventsOf(s);
    expect(await s.triggers.processEvent(s.tenantId, older!.event_id)).toEqual({ kind: "waiting" });
    await superuserPool().query(`UPDATE application_runs SET status = 'cancelled' WHERE tenant_id = $1`, [s.tenantId]);
    await s.upload();
    const newer = (await eventsOf(s))[1]!;
    expect((await s.triggers.processEvent(s.tenantId, newer.event_id)).kind).toBe("run_created");
    await makeEventsDue(s);
    expect(await s.triggers.processEvent(s.tenantId, older!.event_id)).toEqual({ kind: "superseded" });
    expect((await runsOf(s)).filter((run) => run.trigger_kind === "data_event")).toHaveLength(1);
  });

  test("a request signed with a secret that is revoked after the signature check stores nothing", async () => {
    const s = await setup();
    const hook = await createWebhook(s);
    const actor = { userId: s.owner, role: "owner" };
    const deliver = await webhookApp(s, async () => {
      await s.triggers.rotateSecret(s.tenantId, s.applicationId, hook.triggerId, { revokePrevious: true }, actor);
    });
    const res = await deliver({ ...hook, id: "late" });
    expect([res.statusCode, res.json().error]).toEqual([401, "invalid_signature"]);
    expect(await eventsOf(s)).toEqual([]);
    // With the overlap time, the same request is accepted.
    const again = await createWebhook(s);
    const overlapping = await webhookApp(s, async () => {
      await s.triggers.rotateSecret(s.tenantId, s.applicationId, again.triggerId, { revokePrevious: false }, actor);
    });
    expect((await overlapping({ ...again, id: "late" })).statusCode).toBe(202);
  });

  test("a manager who lost the role or the session while the change waited cannot change a trigger", async () => {
    const s = await setup();
    const hook = await createWebhook(s);
    const actor = { userId: s.admin, role: "admin" };
    const changes = [
      () => s.triggers.createTrigger(s.tenantId, s.applicationId, { kind: "webhook", name: "Mine" }, actor),
      () => s.triggers.setEnabled(s.tenantId, s.applicationId, hook.triggerId, false, actor),
      () => s.triggers.rotateSecret(s.tenantId, s.applicationId, hook.triggerId, { revokePrevious: false }, actor)
    ];
    // A session version that the account does not have is refused too.
    await expect(
      s.triggers.setEnabled(s.tenantId, s.applicationId, hook.triggerId, false, { ...actor, securityVersion: 1 })
    ).rejects.toMatchObject({ code: "forbidden" });
    const demotion = await superuserPool().connect();
    try {
      await demotion.query("BEGIN");
      await demotion.query(TENANT_MEMBERSHIP_LOCK_SQL, [s.tenantId]);
      await demotion.query(`UPDATE tenant_memberships SET role = 'member' WHERE tenant_id = $1 AND user_id = $2`, [s.tenantId, s.admin]);
      const waiting = Promise.allSettled(changes.map((change) => change()));
      await waitForBlocked(3);
      await demotion.query("COMMIT");
      for (const outcome of await waiting) {
        expect(outcome).toMatchObject({ status: "rejected", reason: { code: "forbidden" } });
      }
    } finally {
      demotion.release(true);
    }
    const stored = await rows<{ enabled: boolean }>(`SELECT * FROM application_triggers WHERE tenant_id = $1`, [s.tenantId]);
    expect(stored).toMatchObject([{ enabled: true, previous_secret_encrypted: null }]);
  });

  test("the triggers of an application with a restricted dataset need a grant, and any manager can turn one off", async () => {
    const s = await setup({ sensitivity: "restricted" });
    const hook = await createWebhook(s);
    const refresh = (await createRefreshTrigger(s)).trigger;
    const deliver = await webhookApp(s);
    await deliver({ ...hook, id: "m1" });
    const [event] = await eventsOf(s);
    const reader = { userId: s.admin, role: "admin" };
    expect((await s.triggers.listTriggers(s.tenantId, s.applicationId, reader)).triggers).toHaveLength(2);
    expect(await s.triggers.getEvent(s.tenantId, s.applicationId, event!.event_id, reader)).not.toBeNull();

    const outsider = { userId: await addMember(s.tenantId, "admin"), role: "admin" };
    await superuserPool().query(`DELETE FROM dataset_access_grants WHERE tenant_id = $1 AND user_id = $2`, [s.tenantId, s.admin]);
    for (const viewer of [outsider, reader]) {
      expect((await s.triggers.setEnabled(s.tenantId, s.applicationId, refresh.triggerId, false, viewer)).enabled).toBe(false);
      for (const attempt of [
        () => s.triggers.listTriggers(s.tenantId, s.applicationId, viewer),
        () => s.triggers.getEvent(s.tenantId, s.applicationId, event!.event_id, viewer),
        () => s.triggers.createTrigger(s.tenantId, s.applicationId, { kind: "webhook", name: "x" }, viewer),
        () => s.triggers.setEnabled(s.tenantId, s.applicationId, refresh.triggerId, true, viewer),
        () => s.triggers.rotateSecret(s.tenantId, s.applicationId, hook.triggerId, { revokePrevious: true }, viewer)
      ]) {
        await expect(attempt()).rejects.toMatchObject({ code: "restricted_dataset_access_denied" });
      }
    }
  });

  test("a full run queue keeps the event until there is room", async () => {
    const s = await setup();
    await createRefreshTrigger(s);
    for (let i = 0; i < 20; i += 1) await s.enqueue();
    await s.upload();
    const [event] = await eventsOf(s);
    expect(await s.triggers.processEvent(s.tenantId, event!.event_id)).toEqual({ kind: "waiting" });
    // Not due yet.
    expect(await s.triggers.processEvent(s.tenantId, event!.event_id)).toEqual({ kind: "skipped" });
    expect((await eventsOf(s))[0]).toMatchObject({ status: "pending", attempts: 1, error_code: "application_run_queue_full" });
    await superuserPool().query(`UPDATE application_runs SET status = 'cancelled' WHERE tenant_id = $1`, [s.tenantId]);
    await makeEventsDue(s);
    expect((await s.triggers.processEvent(s.tenantId, event!.event_id)).kind).toBe("run_created");
    expect((await eventsOf(s))[0]).toMatchObject({ status: "run_created", error_code: null });
  });

  test("the condition of the release decides if a data event gives a report", async () => {
    const condition = "SELECT COUNT(*) > 5 AS should_run FROM tickets";
    const s = await setup({ condition });
    await createRefreshTrigger(s);

    s.executeDuckDb.mockResolvedValueOnce({
      conditionMet: false, sandboxId: null, columns: [], rows: [], totalRowCount: 0, executorStartMs: 1, executorDurationMs: 1,
      inputBytes: 1, outputBytes: 1, estimatedCostMicrousd: 1
    });
    await s.upload();
    await s.worker.tick();
    expect(s.executeDuckDb.mock.calls[0]![0].conditionSql).toBe(condition);
    expect((await runsOf(s)).at(-1)).toMatchObject({ status: "cancelled", error_code: "event_condition_not_met" });
    expect(await outputsOf(s)).toHaveLength(0);

    // An executor without an answer did not check the condition.
    s.executeDuckDb.mockResolvedValueOnce({
      sandboxId: null, columns: COLUMNS, rows: [ROW], totalRowCount: 1, executorStartMs: 1, executorDurationMs: 1,
      inputBytes: 1, outputBytes: 1, estimatedCostMicrousd: 1
    });
    await s.upload();
    await s.worker.tick();
    expect((await runsOf(s)).at(-1)).toMatchObject({ status: "failed", error_code: "event_condition_not_checked" });
    expect(await outputsOf(s)).toHaveLength(0);

    await s.upload();
    await s.worker.tick();
    expect((await runsOf(s)).at(-1)).toMatchObject({ status: "succeeded" });
    expect(await outputsOf(s)).toHaveLength(1);

    // A person asks for the report whatever the data says.
    await s.enqueue(s.owner);
    await s.worker.tick();
    expect(s.executeDuckDb.mock.calls.at(-1)![0].conditionSql).toBeUndefined();
  });

  test("a disabled trigger and a revoked mandate discard events without a run", async () => {
    const s = await setup();
    const { trigger } = await createRefreshTrigger(s);
    const actor = { userId: s.owner, role: "owner" };
    await s.upload();
    await s.triggers.setEnabled(s.tenantId, s.applicationId, trigger.triggerId, false, actor);
    await s.worker.tick();
    await s.upload();
    expect((await eventsOf(s)).map((event) => [event.status, event.error_code])).toEqual([["discarded", "trigger_disabled"]]);
    await s.triggers.setEnabled(s.tenantId, s.applicationId, trigger.triggerId, true, actor);
    await s.upload();
    await s.applications.revokeMandate(s.tenantId, s.applicationId, actor);
    await s.upload();
    await s.worker.tick();
    expect((await eventsOf(s)).map((event) => [event.status, event.error_code])).toEqual([
      ["discarded", "trigger_disabled"], ["discarded", "mandate_revoked"]
    ]);
    expect(await runsOf(s)).toEqual([]);
  });

  test("the payload is deleted after its retention time, and the event still blocks a second run", async () => {
    const s = await setup();
    const hook = await createWebhook(s);
    const deliver = await webhookApp(s);
    await deliver({ ...hook, id: "old_1", body: JSON.stringify({ note: "keep for a while" }) });
    const [event] = await eventsOf(s);
    expect((await s.triggers.getEvent(s.tenantId, s.applicationId, event!.event_id, s.ownerActor))?.payloadText).toContain("keep for a while");
    await superuserPool().query(`UPDATE application_events SET received_at = now() - interval '31 days' WHERE tenant_id = $1`, [s.tenantId]);
    await s.worker.tick();
    expect((await eventsOf(s))[0]).toMatchObject({ status: "run_created", payload_text: null });
    expect((await deliver({ ...hook, id: "old_1" })).json()).toEqual({ accepted: true, duplicate: true });
    expect(await runsOf(s)).toHaveLength(1);
  });
});

describe.skipIf(!adminDatabaseUrl())("application actions", () => {
  async function waitingAction(s: Setup, startedBy: string | null = null) {
    await s.enqueue(startedBy);
    await s.worker.tick();
    const [action] = await s.actions.listActions(s.tenantId, { view: "pending" }, s.ownerActor);
    expect(action).toBeDefined();
    return action!;
  }

  test("a report is current while its action waits, and an approval sends one email to each recipient", async () => {
    const s = await setup({ action: {} });
    const action = await waitingAction(s);
    expect((await runsOf(s))[0]).toMatchObject({ status: "awaiting_approval", finished_at: null });
    expect(await outputsOf(s)).toHaveLength(1);
    expect(action).toMatchObject({ status: "pending_approval", rowCount: 1, subject: "Stale tickets need attention" });
    expect((await mailsOf(s, "application_approval_requested")).map((mail) => mail.user_id).sort()).toEqual([s.admin, s.owner].sort());
    expect(await mailsOf(s, "application_action")).toEqual([]);

    const decisions = await Promise.allSettled([
      s.actions.decide(s.tenantId, action.actionId, { decision: "approve", note: "Go" }, s.ownerActor),
      s.actions.decide(s.tenantId, action.actionId, { decision: "approve" }, s.adminActor),
      s.actions.decide(s.tenantId, action.actionId, { decision: "approve" }, s.ownerActor)
    ]);
    expect(decisions.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    for (const result of decisions) {
      if (result.status === "rejected") expect(result.reason).toMatchObject({ code: "action_not_pending" });
    }
    const mails = await mailsOf(s, "application_action");
    expect(mails.map((mail) => mail.user_id)).toEqual([s.admin, s.member].sort());
    const message = JSON.parse(decrypt(mails[0]!.message_encrypted!, SECRET)) as { subject: string; text: string; messageIdKey: string };
    expect(message.subject).toBe("Events Org: Stale tickets need attention");
    expect(message.messageIdKey).toMatch(/^[0-9a-f]{64}$/);
    // Never a row of the report.
    expect(message.text).not.toContain("TCK-101");
    expect((await runsOf(s))[0]).toMatchObject({ status: "succeeded", error_code: null });
    expect((await s.actions.listActions(s.tenantId, { view: "recent" }, s.ownerActor))[0]).toMatchObject({
      status: "dispatched", deliveries: { queued: 2, sent: 0, failed: 0 }
    });

    // The same dispatch again queues nothing.
    const again = await withTenantScope(appPool(), s.tenantId, (client) =>
      s.mail.queueApplicationAction(client, s.tenantId, {
        actionId: action.actionId, userIds: [s.member, s.admin], applicationName: "Stale tickets", subject: "x", message: "", rowCount: 1,
        referenceTime: new Date()
      })
    );
    expect(again).toBe(0);
    expect(await mailsOf(s, "application_action")).toHaveLength(2);
  });

  test("an expired approval causes no action, from the route or from the worker", async () => {
    const byRoute = await setup({ action: {} });
    const first = await waitingAction(byRoute);
    await expireActions(byRoute);
    await expect(
      byRoute.actions.decide(byRoute.tenantId, first.actionId, { decision: "approve" }, byRoute.ownerActor)
    ).rejects.toMatchObject({ code: "action_approval_expired" });

    const byWorker = await setup({ action: {} });
    const second = await waitingAction(byWorker);
    await expireActions(byWorker);
    await byWorker.worker.tick();
    await expect(
      byWorker.actions.decide(byWorker.tenantId, second.actionId, { decision: "approve" }, byWorker.ownerActor)
    ).rejects.toMatchObject({ code: "action_not_pending" });

    for (const s of [byRoute, byWorker]) {
      expect(await mailsOf(s, "application_action")).toEqual([]);
      expect((await runsOf(s))[0]).toMatchObject({ status: "refused", error_code: "action_approval_expired" });
      expect((await s.actions.listActions(s.tenantId, { view: "recent" }, s.ownerActor))[0]).toMatchObject({ status: "expired" });
      // The report stays.
      expect(await outputsOf(s)).toHaveLength(1);
    }
  });

  test("an approval that waits for a lock past its deadline sends nothing", async () => {
    const s = await setup({ action: {}, sensitivity: "restricted" });
    const action = await waitingAction(s);
    const grantChange = await superuserPool().connect();
    try {
      await grantChange.query("BEGIN");
      await grantChange.query(`SELECT 1 FROM dataset_access_grants WHERE tenant_id = $1 AND user_id = $2 FOR UPDATE`, [s.tenantId, s.owner]);
      await superuserPool().query(
        `UPDATE application_run_actions SET expires_at = clock_timestamp() + interval '700 milliseconds' WHERE tenant_id = $1`, [s.tenantId]
      );
      const decision = s.actions.decide(s.tenantId, action.actionId, { decision: "approve" }, s.ownerActor);
      const refused = expect(decision).rejects.toMatchObject({ code: "action_approval_expired" });
      await waitForBlocked(1);
      const [early] = await rows<{ open: boolean }>(
        `SELECT expires_at > clock_timestamp() AS open FROM application_run_actions WHERE tenant_id = $1`, [s.tenantId]
      );
      // The approval read the request before its deadline.
      expect(early!.open).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 900));
      await grantChange.query("COMMIT");
      await refused;
    } finally {
      grantChange.release(true);
    }
    expect(await mailsOf(s, "application_action")).toEqual([]);
    expect((await runsOf(s))[0]).toMatchObject({ status: "refused", error_code: "action_approval_expired" });
  });

  test("an approval waits for a second manager with a dataset grant, for an action and for a release", async () => {
    const s = await setup({ action: {}, sensitivity: "restricted" });
    await s.datasets.upsertDatasetGrant(s.tenantId, s.dataset.datasetId, { userId: s.member, role: "reader" }, s.owner);
    const action = await waitingAction(s, s.owner);
    const draft = await s.applications.createDraftRelease(
      s.tenantId, s.applicationId,
      { sqlQuery: PILOT_STALE_TICKETS_SQL, manifest: s.manifest, metricDefinition: PILOT_METRIC_DEFINITION }, s.owner
    );
    await s.applications.submitReleaseForApproval(s.tenantId, s.applicationId, draft.releaseId, s.owner);
    const approvals = (actor: Setup["ownerActor"]) => [
      () => s.actions.decide(s.tenantId, action.actionId, { decision: "approve" }, actor),
      () => s.applications.approveRelease(
        s.tenantId, s.applicationId, draft.releaseId,
        { ...actor, authorizeDatasets: true, verifyStepUp: async () => true },
        { expectedRevisionHash: draft.revisionHash }
      )
    ];
    const needsGrant = "A data owner must give one of them access first.";
    for (const approve of approvals(s.ownerActor)) {
      await expect(approve()).rejects.toMatchObject({
        code: "self_approval_forbidden", message: expect.not.stringContaining(needsGrant)
      });
    }

    await s.datasets.deleteDatasetGrant(s.tenantId, s.dataset.datasetId, s.admin, s.owner);
    for (const approve of approvals(s.ownerActor)) {
      await expect(approve()).rejects.toMatchObject({
        code: "self_approval_forbidden", message: expect.stringContaining(needsGrant)
      });
    }
    for (const approve of approvals(s.adminActor)) {
      await expect(approve()).rejects.toMatchObject({ code: "restricted_dataset_access_denied" });
    }
    expect(await mailsOf(s, "application_action")).toEqual([]);

    await s.datasets.upsertDatasetGrant(s.tenantId, s.dataset.datasetId, { userId: s.admin, role: "reader" }, s.owner);
    const [approveAction, approveRelease] = approvals(s.adminActor);
    expect((await approveAction!()).status).toBe("dispatched");
    expect((await approveRelease!()).status).toBe("approved");
  });

  test("a member sees neither the action nor the condition of a release", async () => {
    const s = await setup({ action: {}, condition: "SELECT COUNT(*) > 5 AS should_run FROM tickets" });
    const detail = await s.applications.getApplicationDetail(s.tenantId, s.applicationId, { userId: s.member, role: "member" });
    for (const release of [detail!.activeRelease!, ...detail!.releases]) {
      expect(release.manifest.actions).toBeUndefined();
      expect(release.manifest.eventCondition).toBeUndefined();
    }
    expect(JSON.stringify(detail)).not.toContain("Stale tickets need attention");
    const manager = await s.applications.getApplicationDetail(s.tenantId, s.applicationId, { userId: s.admin, role: "admin" });
    expect(manager!.activeRelease!.manifest.actions).toHaveLength(1);
  });

  test("a request during the sending of a notice waits for the window", async () => {
    const s = await setup({ action: {} });
    await waitingAction(s);
    await superuserPool().query(
      `UPDATE email_outbox SET status = 'sending', claim_token = gen_random_uuid()::text, claimed_at = now()
       WHERE tenant_id = $1 AND kind = 'application_approval_requested'`, [s.tenantId]
    );
    await waitingAction(s);
    await waitingAction(s);
    const queued = await rows<{ early: boolean }>(
      `SELECT next_attempt_at < clock_timestamp() + interval '14 minutes' AS early FROM email_outbox
       WHERE tenant_id = $1 AND kind = 'application_approval_requested' AND status = 'queued'`, [s.tenantId]
    );
    expect(queued).toEqual([{ early: false }, { early: false }]);
  });

  test("a rejection, and an approval race with the deadline, never send after the request ended", async () => {
    const s = await setup({ action: {} });
    const action = await waitingAction(s);
    const rejected = await s.actions.decide(s.tenantId, action.actionId, { decision: "reject", note: "Not now" }, s.adminActor);
    expect(rejected).toMatchObject({ status: "rejected", decidedByUserId: s.admin, decisionNote: "Not now" });
    await expect(
      s.actions.decide(s.tenantId, action.actionId, { decision: "approve" }, s.ownerActor)
    ).rejects.toMatchObject({ code: "action_not_pending" });
    expect((await runsOf(s))[0]).toMatchObject({ status: "refused", error_code: "action_rejected" });

    const next = await waitingAction(s);
    await expireActions(s);
    await Promise.allSettled([
      s.actions.decide(s.tenantId, next.actionId, { decision: "approve" }, s.ownerActor),
      s.actions.expireAction(s.tenantId, next.actionId),
      s.actions.decide(s.tenantId, next.actionId, { decision: "approve" }, s.adminActor)
    ]);
    expect(await mailsOf(s, "application_action")).toEqual([]);
  });

  test("the approver is an eligible manager who did not start the run", async () => {
    const s = await setup({ action: {} });
    const action = await waitingAction(s, s.owner);
    const approve = (actor: { userId: string; role: string; coolingOffMs: number }) =>
      s.actions.decide(s.tenantId, action.actionId, { decision: "approve" }, actor);
    await expect(approve(s.ownerActor)).rejects.toMatchObject({ code: "self_approval_forbidden" });
    await expect(approve({ userId: s.member, role: "member", coolingOffMs: 0 })).rejects.toMatchObject({ code: "forbidden" });
    // The role of the token does not count: the membership does.
    await expect(approve({ userId: s.member, role: "owner", coolingOffMs: 0 })).rejects.toMatchObject({ code: "forbidden" });
    await superuserPool().query(`UPDATE tenant_memberships SET role_granted_at = now() WHERE tenant_id = $1 AND user_id = $2`, [s.tenantId, s.admin]);
    await expect(approve({ ...s.adminActor, coolingOffMs: 86_400_000 })).rejects.toMatchObject({ code: "approver_in_cooling_off" });
    expect((await approve(s.adminActor)).status).toBe("dispatched");
  });

  test("a newer report, a new release and a revoked mandate end a waiting request without an email", async () => {
    const s = await setup({ action: {} });
    const first = await waitingAction(s);
    await expect(s.applications.enqueueRun(s.tenantId, s.applicationId, {
      triggerKind: "manual", humanPresence: true, initiatedByUserId: s.owner, internalOnly: true
    })).rejects.toMatchObject({ code: "invalid_validation_run" });
    expect(await runsOf(s)).toHaveLength(1);
    const second = await waitingAction(s);
    expect(second.actionId).not.toBe(first.actionId);
    expect((await runsOf(s)).map((run) => [run.status, run.error_code])).toEqual([
      ["cancelled", "superseded_by_newer_run"], ["awaiting_approval", null]
    ]);
    await s.release({ ...s.manifest, actions: [{ ...s.manifest.actions![0]!, subject: "Another subject" }] });
    expect((await runsOf(s))[1]).toMatchObject({ status: "cancelled", error_code: "mandate_or_release_changed" });
    await waitingAction(s);
    await s.applications.revokeMandate(s.tenantId, s.applicationId, { userId: s.owner, role: "owner" });
    expect((await runsOf(s))[2]).toMatchObject({ status: "cancelled", error_code: "mandate_revoked" });
    expect(await mailsOf(s, "application_action")).toEqual([]);
    expect(await s.actions.listActions(s.tenantId, { view: "pending" }, s.ownerActor)).toEqual([]);
  });

  test("a queued application email expires if the recipient is suspended before delivery", async () => {
    const s = await setup({ action: { requiresApproval: false } });
    await s.enqueue();
    await s.worker.tick();
    const db = superuserPool();
    await db.query("UPDATE accounts SET status='disabled' WHERE tenant_id=$1 AND user_id=$2", [s.tenantId,s.member]);
    await db.query("UPDATE email_outbox SET next_attempt_at=now() WHERE tenant_id=$1", [s.tenantId]);
    const sender = { send: vi.fn(async () => {}), close: () => {} };
    const worker = new MailOutboxWorker({ db: maintenancePool(), sender, secret: SECRET, logger: createSilentLogger() });
    // The worker shares a fair queue with every tenant in the suite.
    const queued = await db.query("SELECT count(*)::int AS n FROM email_outbox WHERE status='queued'");
    for (let i = 0; i < queued.rows[0].n; i++) {
      await worker.tick();
      if ((await mailsOf(s, "application_action")).every(m => m.status !== "queued")) break;
    }
    const mails = await mailsOf(s, "application_action");
    expect(Object.fromEntries(mails.map(m => [m.user_id,m.status]))).toEqual({[s.admin]:"sent",[s.member]:"expired"});
  });

  test("a revoked mandate takes back emails that are not sent yet", async () => {
    const s = await setup({ action: { requiresApproval: false } });
    await s.enqueue();
    await s.worker.tick();
    expect((await runsOf(s))[0]).toMatchObject({ status: "succeeded" });
    expect(await mailsOf(s, "application_action")).toHaveLength(2);
    await superuserPool().query(
      `UPDATE email_outbox SET status = 'sent', message_encrypted = NULL, sent_at = now() WHERE tenant_id = $1 AND user_id = $2 AND kind = 'application_action'`,
      [s.tenantId, s.admin]
    );
    await s.applications.revokeMandate(s.tenantId, s.applicationId, { userId: s.owner, role: "owner" });
    const mails = await mailsOf(s, "application_action");
    expect(Object.fromEntries(mails.map((mail) => [mail.user_id, mail.status]))).toEqual({ [s.admin]: "sent", [s.member]: "expired" });
    expect(mails.every((mail) => mail.message_encrypted === null)).toBe(true);
  });

  test("a recipient or an approver without access to a restricted dataset gets nothing", async () => {
    const s = await setup({ action: {}, sensitivity: "restricted" });
    await s.enqueue();
    await s.worker.tick();
    // The creator of the dataset has access as its owner; the member has none.
    const pending = await s.actions.listActions(s.tenantId, { view: "pending" }, s.adminActor);
    expect(pending).toHaveLength(1);
    await s.actions.decide(s.tenantId, pending[0]!.actionId, { decision: "approve" }, s.adminActor);
    expect((await mailsOf(s, "application_action")).map((mail) => mail.user_id)).toEqual([s.admin]);

    const outsider = await addMember(s.tenantId, "admin");
    const viewer = { userId: outsider, role: "admin", coolingOffMs: 0 };
    expect(await s.actions.listActions(s.tenantId, { view: "recent" }, viewer)).toEqual([]);
    await s.enqueue();
    await s.worker.tick();
    const [next] = await s.actions.listActions(s.tenantId, { view: "pending" }, s.adminActor);
    await expect(
      s.actions.decide(s.tenantId, next!.actionId, { decision: "reject" }, viewer)
    ).rejects.toMatchObject({ code: "restricted_dataset_access_denied" });
    expect((await mailsOf(s, "application_approval_requested")).map((mail) => mail.user_id)).not.toContain(outsider);
  });

  test("a policy rule can stop the action and leave the report", async () => {
    const s = await setup({ action: {} });
    const action = await waitingAction(s);
    await superuserPool().query(
      `INSERT INTO tenant_settings (tenant_id, policy_enforcement_mode, config_hash) VALUES ($1, 'enforce', '')
       ON CONFLICT (tenant_id) DO UPDATE SET policy_enforcement_mode = 'enforce'`,
      [s.tenantId]
    );
    await new PolicyRuleStore(appPool()).create(
      s.tenantId,
      { name: "No application emails", effect: "block", priority: 1, conditions: { categories: ["application_actions"] } } as never,
      s.owner,
      { allowWeaker: true } as never
    );
    await expect(
      s.actions.decide(s.tenantId, action.actionId, { decision: "approve" }, s.ownerActor)
    ).rejects.toMatchObject({ code: "policy_kill_switch" });
    expect((await runsOf(s))[0]).toMatchObject({ status: "cancelled", error_code: "policy_kill_switch" });
    await s.enqueue();
    await s.worker.tick();
    expect((await runsOf(s))[1]).toMatchObject({ status: "succeeded" });
    expect(await outputsOf(s)).toHaveLength(2);
    expect((await s.actions.listActions(s.tenantId, { view: "recent" }, s.ownerActor)).map((item) => item.status)).toEqual(["cancelled", "cancelled"]);
    expect(await mailsOf(s, "application_action")).toEqual([]);
  });

  test("a release with an impossible action is refused before its review", async () => {
    const s = await setup();
    const manifest = (recipient: string): ApplicationManifest => ({
      ...s.manifest,
      actions: [{
        key: "notify", kind: "email", recipientUserIds: [recipient], subject: "x", message: "", onlyWhenRows: true, requiresApproval: true, approvalTtlMinutes: 60
      }]
    });
    const draft = (store: ApplicationStore, recipient: string) =>
      store.createDraftRelease(
        s.tenantId, s.applicationId,
        { sqlQuery: PILOT_STALE_TICKETS_SQL, manifest: manifest(recipient), metricDefinition: PILOT_METRIC_DEFINITION }, s.owner
      );
    const stranger = (await setup()).member;
    await expect(draft(s.applications, stranger)).rejects.toMatchObject({ code: "action_recipient_not_member" });
    await expect(draft(new ApplicationStore(appPool()), s.member)).rejects.toMatchObject({ code: "email_unavailable" });
  });
});
