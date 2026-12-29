import type { ApplicationRunRecord } from "@cogniplane/shared-types";
import { describe, expect, test, vi } from "vitest";

import { encrypt } from "../../lib/crypto-utils.js";
import { FakePool } from "../../test-helpers/fake-pool.js";
import { ApplicationDomainError } from "./application-errors.js";
import { buildPilotManifest } from "./application-sql.js";
import type { ApplicationStore } from "./application-store.js";
import { ApplicationTriggerStore, eventRetryDelayMs, type TriggerActor } from "./application-trigger-store.js";

// The trigger and event rules, with scripted query results. The integration
// tests prove the SQL, the locks and the tenant policies.

const TENANT_ID = "t-1";
const KEY = "unit-test-encryption-key-32-chars";
const NOW = new Date("2026-12-20T12:00:00.000Z");

type Scenario = {
  trigger?: Record<string, unknown> | null;
  event?: Record<string, unknown> | null;
  liveRole?: string;
  triggerCount?: number;
  pendingEvents?: number;
  insertedRows?: number;
  newerRefresh?: boolean;
  restricted?: boolean;
  enqueue?: ApplicationStore["enqueueRunInTx"];
};

function setup(scenario: Scenario = {}) {
  const trigger = {
    tenant_id: TENANT_ID,
    trigger_id: "trg-1",
    application_id: "app-1",
    kind: "webhook",
    name: "CRM",
    enabled: true,
    dataset_id: null,
    secret_encrypted: encrypt("current", KEY),
    previous_secret_encrypted: null,
    previous_secret_expires_at: null,
    application_active: true,
    created_by_user_id: "u-manager",
    created_at: NOW,
    updated_at: NOW,
    ...scenario.trigger
  };
  const event = {
    tenant_id: TENANT_ID,
    event_id: "evt-1",
    trigger_id: "trg-1",
    application_id: "app-1",
    kind: "webhook",
    dedup_key: "msg-1",
    delivery_enabled: true,
    status: "pending",
    run_id: null,
    error_code: null,
    payload_bytes: 2,
    payload_text: "{}",
    received_at: NOW,
    processed_at: null,
    attempts: 1,
    ...scenario.event
  };
  const rows = (...list: Record<string, unknown>[]) => ({ rows: list, rowCount: list.length });
  const triggerRows = () => (scenario.trigger === null ? rows() : rows(trigger));
  const eventRows = () => (scenario.event === null ? rows() : rows(event));
  const pool = new FakePool()
    .onQuery("role AS actor_role", () => rows({ actor_role: scenario.liveRole ?? "admin" }))
    .onQuery("SELECT builder_dataset_id FROM applications", () => rows({builder_dataset_id:null}))
    .onQuery("SELECT 1 FROM applications", () => rows({}))
    .onQuery("SELECT manifest_json FROM application_releases", () => rows({ manifest_json: buildPilotManifest("ds-1") }))
    .onQuery("SELECT dataset_id, sensitivity", () =>
      rows({ dataset_id: "ds-1", sensitivity: scenario.restricted ? "restricted" : "standard" })
    )
    .onQuery("FROM dataset_access_grants", () => rows())
    .onQuery("AS count FROM application_triggers", () => rows({ count: scenario.triggerCount ?? 0 }))
    .onQuery("INSERT INTO application_triggers", (_text, values) =>
      scenario.insertedRows === 0 ? rows() : rows({ ...trigger, kind: values[3], name: values[4], dataset_id: values[5] })
    )
    .onQuery("SET enabled = $3", (_text, values) => rows({ ...trigger, enabled: values[2] }))
    .onQuery("SET previous_secret_encrypted", () => rows({ ...trigger, previous_secret_expires_at: NOW }))
    .onQuery(") waiting", () => rows({ count: scenario.pendingEvents ?? 0 }))
    .onQuery("INSERT INTO application_events", () => ({ rows: [], rowCount: scenario.insertedRows ?? 1 }))
    .onQuery("(received_at, event_id) >", () => (scenario.newerRefresh ? rows({}) : rows()))
    .onQuery("UPDATE application_events", () => rows({}))
    .onQuery("INSERT INTO audit_events", () => rows({}))
    .onQuery("FROM application_triggers", triggerRows)
    .onQuery("FROM application_events", eventRows);
  const enqueueRunInTx = vi.fn<ApplicationStore["enqueueRunInTx"]>(
    scenario.enqueue ?? (async () => ({ runId: "run-1" }) as ApplicationRunRecord)
  );
  return {
    pool,
    enqueueRunInTx,
    store: new ApplicationTriggerStore(pool.asPool(), { secret: KEY, applications: { enqueueRunInTx } }),
    eventUpdates: () =>
      pool.queries.filter((query) => query.text.includes("UPDATE application_events")).map((query) => query.values.slice(2))
  };
}

function manager() {
  const ownerNotice = vi.fn<NonNullable<TriggerActor["ownerNotice"]>>(() => undefined);
  return { userId: "u-manager", role: "admin", ownerNotice } satisfies TriggerActor;
}

describe("trigger changes", () => {
  test("a new webhook returns its secret once, stores it encrypted, and tells the owners", async () => {
    const t = setup();
    const actor = manager();
    const { trigger, secret } = await t.store.createTrigger(TENANT_ID, "app-1", { kind: "webhook", name: "CRM" }, actor);

    expect(secret).toMatch(/^whsec_/);
    expect(trigger.webhookPath).toBe("/webhooks/t-1/trg-1");
    expect(JSON.stringify(t.pool.queries)).not.toContain(secret);
    expect(actor.ownerNotice).toHaveBeenCalledWith(expect.objectContaining({ change: "created", triggerId: "trg-1" }));
  });

  test("a refresh trigger has no secret, no address and no owner notice", async () => {
    const t = setup();
    const actor = manager();
    const created = await t.store.createTrigger(
      TENANT_ID,
      "app-1",
      { kind: "dataset_refresh", name: "Tickets", datasetId: "ds-1" },
      actor
    );
    expect(created).toMatchObject({ secret: null, trigger: { datasetId: "ds-1", webhookPath: null } });
    expect(actor.ownerNotice).not.toHaveBeenCalled();
  });

  test.each<[string, Scenario, string, string]>([
    ["the caller lost the role", { liveRole: "member" }, "ds-1", "forbidden"],
    ["the application has 20 triggers", { triggerCount: 20 }, "ds-1", "trigger_limit_reached"],
    ["the dataset is not an input", {}, "ds-other", "dataset_not_an_input"],
    ["the dataset has a trigger already", { insertedRows: 0 }, "ds-1", "trigger_exists"]
  ])("no trigger is created when %s", async (_name, scenario, datasetId, code) => {
    const t = setup(scenario);
    await expect(
      t.store.createTrigger(TENANT_ID, "app-1", { kind: "dataset_refresh", name: "Tickets", datasetId }, manager())
    ).rejects.toMatchObject({ code });
  });

  test("a manager without a dataset grant can turn a webhook off, but not on", async () => {
    const on = setup({ restricted: true });
    expect(await on.store.setEnabled(TENANT_ID, "app-1", "trg-1", false, manager())).toMatchObject({ enabled: false });

    const off = setup({ restricted: true, trigger: { enabled: false } });
    await expect(off.store.setEnabled(TENANT_ID, "app-1", "trg-1", true, manager())).rejects.toMatchObject({
      code: "restricted_dataset_access_denied"
    });
  });

  test("owners get a notice when a webhook is turned on, and nothing is written without a change", async () => {
    const t = setup({ trigger: { enabled: false } });
    const actor = manager();
    await t.store.setEnabled(TENANT_ID, "app-1", "trg-1", true, actor);
    expect(actor.ownerNotice).toHaveBeenCalledWith(expect.objectContaining({ change: "enabled" }));

    const same = setup();
    await same.store.setEnabled(TENANT_ID, "app-1", "trg-1", true, manager());
    expect(same.pool.queries.some((query) => query.text.includes("SET enabled"))).toBe(false);
  });

  test("a rotation gives a new secret to a webhook only", async () => {
    const actor = manager();
    const rotated = await setup().store.rotateSecret(TENANT_ID, "app-1", "trg-1", { revokePrevious: false }, actor);
    expect(rotated.secret).toMatch(/^whsec_/);
    expect(rotated.trigger.previousSecretExpiresAt).toBe(NOW.toISOString());
    expect(actor.ownerNotice).toHaveBeenCalledWith(expect.objectContaining({ change: "secret_rotated" }));

    const refresh = setup({ trigger: { kind: "dataset_refresh", dataset_id: "ds-1" } });
    await expect(
      refresh.store.rotateSecret(TENANT_ID, "app-1", "trg-1", { revokePrevious: true }, manager())
    ).rejects.toMatchObject({ code: "not_a_webhook" });
    await expect(
      setup({ trigger: null }).store.rotateSecret(TENANT_ID, "app-1", "trg-x", { revokePrevious: true }, manager())
    ).rejects.toMatchObject({ code: "trigger_not_found" });
  });

  test("the list never holds a secret, and an event shows its payload", async () => {
    const t = setup();
    const viewer = { userId: "u-manager", role: "admin" };
    const list = await t.store.listTriggers(TENANT_ID, "app-1", viewer);
    expect(list.triggers).toHaveLength(1);
    expect(list.recentEvents[0]).toMatchObject({ eventId: "evt-1", payloadBytes: 2 });
    expect(JSON.stringify(list)).not.toContain("secret_encrypted");
    expect(await t.store.getEvent(TENANT_ID, "app-1", "evt-1", viewer)).toMatchObject({ payloadText: "{}" });
    expect(await setup({ event: null }).store.getEvent(TENANT_ID, "app-1", "evt-x", viewer)).toBeNull();
  });
});

describe("webhook delivery", () => {
  const delivery = {
    tenantId: TENANT_ID,
    triggerId: "trg-1",
    webhookId: "msg-1",
    signedWith: "current",
    payloadText: "{}",
    payloadBytes: 2
  } as const;

  test("the endpoint gives the current secret, and the old one during its overlap", async () => {
    const t = setup({ trigger: { previous_secret_encrypted: encrypt("old", KEY) } });
    expect(await t.store.getWebhookEndpoint(TENANT_ID, "trg-1")).toMatchObject({
      applicationActive: true,
      secrets: ["current", "old"]
    });
    expect(await setup({ trigger: null }).store.getWebhookEndpoint(TENANT_ID, "trg-x")).toBeNull();
  });

  test.each<[string, Scenario, string]>([
    ["stored", {}, "stored"],
    ["a duplicate of a stored one", { insertedRows: 0 }, "duplicate"],
    ["refused when 1,000 events wait", { pendingEvents: 1_000 }, "backlog_full"],
    ["refused when the webhook is off", { trigger: null }, "disabled"],
    ["refused when its secret was replaced", { trigger: { secret_encrypted: encrypt("next", KEY) } }, "disabled"]
  ])("a signed event is %s", async (_name, scenario, outcome) => {
    expect(await setup(scenario).store.storeWebhookEvent(delivery)).toBe(outcome);
  });
});

describe("an event that becomes a run", () => {
  test("starts one run without a person", async () => {
    const t = setup();
    expect(await t.store.processEvent(TENANT_ID, "evt-1")).toMatchObject({ kind: "run_created" });
    expect(t.enqueueRunInTx.mock.calls[0]![3]).toEqual({
      triggerKind: "webhook",
      humanPresence: false,
      initiatedByUserId: null,
      triggerEventId: "evt-1"
    });
    expect(t.eventUpdates()).toEqual([["run_created", "run-1", null]]);
  });

  test.each<[string, Scenario, string, unknown[][]]>([
    ["is gone", { event: null }, "skipped", []],
    ["is on hold", { event: { delivery_enabled: false } }, "discarded", [["discarded", null, "report_paused"]]],
    ["has a trigger that is off", { trigger: { enabled: false } }, "discarded", [["discarded", null, "trigger_disabled"]]],
    [
      "is older than another refresh",
      { event: { kind: "dataset_refresh" }, newerRefresh: true },
      "superseded",
      [["superseded", null, "newer_refresh"]]
    ]
  ])("starts no run when it %s", async (_name, scenario, kind, updates) => {
    const t = setup(scenario);
    expect(await t.store.processEvent(TENANT_ID, "evt-1")).toEqual({ kind });
    expect(t.enqueueRunInTx).not.toHaveBeenCalled();
    expect(t.eventUpdates()).toEqual(updates);
  });

  test("waits when the run queue is full, and ends when the application cannot run", async () => {
    const fail = (code: string) => async () => {
      throw new ApplicationDomainError(409, code, "refused");
    };
    const full = setup({ enqueue: fail("application_run_queue_full") });
    expect(await full.store.processEvent(TENANT_ID, "evt-1")).toEqual({ kind: "waiting" });
    expect(full.eventUpdates()).toEqual([["application_run_queue_full", eventRetryDelayMs(1)]]);

    const suspended = setup({ enqueue: fail("application_not_active") });
    expect(await suspended.store.processEvent(TENANT_ID, "evt-1")).toEqual({ kind: "discarded" });
    expect(suspended.eventUpdates()).toEqual([["discarded", null, "application_not_active"]]);
  });

  test("an unexpected failure is thrown, and the event is tried again later", async () => {
    const t = setup({
      enqueue: async () => {
        throw new Error("connection lost");
      }
    });
    await expect(t.store.processEvent(TENANT_ID, "evt-1")).rejects.toThrow("connection lost");
    expect(t.eventUpdates()).toEqual([["event_processing_failed", eventRetryDelayMs(1)]]);
  });

  test("the retry delay doubles and stops at five minutes", () => {
    expect([0, 1, 2, 20].map(eventRetryDelayMs)).toEqual([5_000, 10_000, 20_000, 300_000]);
  });
});
