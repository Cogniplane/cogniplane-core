import type { ApplicationEmailAction, ApplicationManifest } from "@cogniplane/shared-types";
import type { PoolClient } from "pg";
import { describe, expect, test, vi } from "vitest";

import { FakePool } from "../../test-helpers/fake-pool.js";
import type { ApplicationMailQueue } from "../mail/mail-outbox.js";
import {
  type ActionDecisionActor,
  ApplicationActionStore,
  cancelApplicationActionsInTx,
  stageRunActionInTx
} from "./application-action-store.js";
import {
  APPLICATION_ENGINE_VERSION,
  APPLICATION_TEMPLATE_VERSION,
  buildPilotManifest,
  computeReleaseHash,
  PILOT_METRIC_DEFINITION,
  PILOT_STALE_TICKETS_SQL
} from "./application-sql.js";

// The decision rules, with scripted query results. The integration tests prove
// the SQL, the locks and the tenant policies.

const TENANT_ID = "t-1";
const NOW = new Date("2026-12-20T12:00:00.000Z");
const LONG_AGO = new Date("2026-01-01T00:00:00.000Z");
const SPEC: ApplicationEmailAction = {
  key: "tell-support",
  kind: "email",
  recipientUserIds: ["u-reader", "u-gone"],
  subject: "Stale tickets",
  message: "Read the report.",
  onlyWhenRows: true,
  requiresApproval: true,
  approvalTtlMinutes: 60
};
const MANIFEST: ApplicationManifest = { ...buildPilotManifest("ds-1"), actions: [SPEC] };
const BLOCK_ACTIONS_RULE = {
  rule_id: "rule-1",
  tenant_id: TENANT_ID,
  name: "No application emails",
  priority: 1,
  enabled: true,
  effect: "block",
  conditions_json: { categories: ["application_actions"] },
  revision: 1,
  created_at: NOW,
  updated_at: NOW
};

type Scenario = {
  action?: Record<string, unknown>;
  app?: Record<string, unknown>;
  release?: Record<string, unknown>;
  managers?: { user_id: string; role_granted_at: Date; reads_all: boolean }[];
  rules?: Record<string, unknown>[];
  liveRole?: string;
  /** Rows that the approving UPDATE changes: 0 when the deadline passed during the checks. */
  approvedRows?: number;
  pending?: Record<string, unknown>[];
};

function actionRow(overrides: Record<string, unknown> = {}) {
  return {
    action_id: "act-1",
    application_id: "app-1",
    release_id: "rel-1",
    run_id: "run-1",
    action_key: SPEC.key,
    status: "pending_approval",
    row_count: 3,
    is_expired: false,
    run_status: "awaiting_approval",
    run_mandate_version: 1,
    reference_time: NOW,
    initiated_by_user_id: null,
    application_name: "Stale tickets",
    release_version: 2,
    manifest_json: MANIFEST,
    created_at: NOW,
    expires_at: NOW,
    decided_by_user_id: null,
    decided_at: null,
    decision_note: null,
    error_code: null,
    queued: 1,
    sent: 0,
    failed: 0,
    ...overrides
  };
}

function setup(scenario: Scenario = {}) {
  const pool = new FakePool();
  const one = (row: Record<string, unknown>) => () => ({ rows: [row], rowCount: 1 });
  const many = (rows: Record<string, unknown>[]) => () => ({ rows, rowCount: rows.length });
  const manifest = (scenario.release?.manifest_json as ApplicationManifest | undefined) ?? MANIFEST;
  const release = {
    sqlQuery: PILOT_STALE_TICKETS_SQL,
    manifest,
    metricDefinition: PILOT_METRIC_DEFINITION,
    mandateVersion: 1,
    engineVersion: APPLICATION_ENGINE_VERSION,
    templateVersion: APPLICATION_TEMPLATE_VERSION
  };
  pool
    .onQuery("role AS actor_role", one({ actor_role: scenario.liveRole ?? "admin" }))
    .onQuery(/^SELECT application_id FROM application_run_actions/, () =>
      scenario.action === undefined || scenario.action.action_id !== null
        ? { rows: [{ application_id: "app-1" }], rowCount: 1 }
        : { rows: [], rowCount: 0 }
    )
    .onQuery("SELECT 1 FROM applications", one({}))
    .onQuery(
      "SELECT * FROM applications",
      one({
        application_id: "app-1",
        name: "Stale tickets",
        slug: "stale",
        status: "active",
        mandate_version: 1,
        active_release_id: "rel-1",
        ...scenario.app
      })
    )
    .onQuery("AS is_expired", one(actionRow(scenario.action)))
    .onQuery("mail.queued", one(actionRow(scenario.action)))
    .onQuery(
      "SELECT * FROM application_releases",
      one({
        sql_query: release.sqlQuery,
        manifest_json: manifest,
        metric_definition: release.metricDefinition,
        mandate_version: 1,
        engine_version: release.engineVersion,
        template_version: release.templateVersion,
        revision_hash: computeReleaseHash(release),
        status: "approved",
        ...scenario.release
      })
    )
    .onQuery(
      "AS reads_all",
      many(scenario.managers ?? [{ user_id: "u-manager", role_granted_at: LONG_AGO, reads_all: true }])
    )
    .onQuery("SELECT dataset_id, sensitivity", one({ dataset_id: "ds-1", sensitivity: "standard" }))
    .onQuery("FROM policy_rule", many(scenario.rules ?? []))
    .onQuery("policy_enforcement_mode", one({ policy_enforcement_mode: "enforce" }))
    .onQuery("SET decided_by_user_id = $3", () => ({ rows: [], rowCount: scenario.approvedRows ?? 1 }))
    .onQuery("m.user_id = ANY($2::text[]) AND li.status = 'active'", one({ user_id: "u-reader" }))
    .onQuery("m.role IN ('owner', 'admin')", one({ user_id: "u-manager" }))
    .onQuery("u.display_name", one({ user_id: "u-reader", display_name: "Reader", email: "reader@example.test" }))
    .onQuery("INSERT INTO application_run_actions", one({ expires_at: NOW }))
    .onQuery("SELECT * FROM application_run_actions", many(scenario.pending ?? []))
    .onQuery("WITH taken_back", many([]))
    .onQuery("UPDATE application_run_actions", one({}))
    .onQuery("UPDATE application_runs", one({}))
    .onQuery("INSERT INTO application_run_events", one({}))
    .onQuery("INSERT INTO audit_events", one({}));

  const queueApplicationAction = vi.fn<ApplicationMailQueue["queueApplicationAction"]>(
    async (_client, _tenantId, input) => input.userIds.length
  );
  const queueApprovalRequest = vi.fn<ApplicationMailQueue["queueApprovalRequest"]>(async () => undefined);
  const mail: ApplicationMailQueue = { queueApplicationAction, queueApprovalRequest };
  const valuesOf = (sql: string) => pool.queries.filter((query) => query.text.includes(sql)).map((query) => query.values);
  return {
    pool,
    mail,
    queueApplicationAction,
    queueApprovalRequest,
    store: new ApplicationActionStore(pool.asPool(), { mail }),
    /** [status, error code] of the run that waited. */
    runEnds: () => valuesOf("UPDATE application_runs").map((values) => [values[2], values[3]]),
    runEvents: () => valuesOf("INSERT INTO application_run_events").flatMap((values) => values.filter((v) => /^action\./.test(String(v)))),
    insertedAction: () => valuesOf("INSERT INTO application_run_actions")[0]
  };
}

const actor = (overrides: Partial<ActionDecisionActor> = {}): ActionDecisionActor => ({
  userId: "u-manager",
  role: "admin",
  coolingOffMs: 86_400_000,
  ...overrides
});

describe("a decision on an action", () => {
  test("an approval queues the emails for the members that can still read the report", async () => {
    const t = setup();
    const result = await t.store.decide(TENANT_ID, "act-1", { decision: "approve", note: "ok" }, actor());

    expect(t.queueApplicationAction).toHaveBeenCalledOnce();
    expect(t.queueApplicationAction.mock.calls[0]![2]).toMatchObject({
      actionId: "act-1",
      userIds: ["u-reader"],
      subject: SPEC.subject,
      rowCount: 3
    });
    expect(t.runEnds()).toEqual([["succeeded", null]]);
    expect(result.recipients).toEqual([
      { userId: "u-reader", displayName: "Reader", email: "reader@example.test" },
      { userId: "u-gone", displayName: null, email: null }
    ]);
  });

  test("a rejection sends nothing and ends the run", async () => {
    const t = setup();
    await t.store.decide(TENANT_ID, "act-1", { decision: "reject" }, actor());
    expect(t.queueApplicationAction).not.toHaveBeenCalled();
    expect(t.runEnds()).toEqual([["refused", "action_rejected"]]);
  });

  test.each<[string, Scenario, string, [string, string][]]>([
    ["is decided already", { action: { status: "rejected" } }, "action_not_pending", []],
    ["is past its deadline", { action: { is_expired: true } }, "action_approval_expired", [["refused", "action_approval_expired"]]],
    [
      "passes its deadline during the checks",
      { approvedRows: 0 },
      "action_approval_expired",
      [["refused", "action_approval_expired"]]
    ],
    [
      "belongs to a revoked mandate",
      { app: { mandate_version: 2 } },
      "mandate_or_release_changed",
      [["cancelled", "mandate_or_release_changed"]]
    ],
    [
      "belongs to a release that is not active",
      { app: { active_release_id: "rel-2" } },
      "mandate_or_release_changed",
      [["cancelled", "mandate_or_release_changed"]]
    ],
    [
      "belongs to a release with another digest",
      { release: { revision_hash: "0".repeat(64) } },
      "mandate_or_release_changed",
      [["cancelled", "mandate_or_release_changed"]]
    ],
    [
      "is stopped by a Policy Center rule",
      { rules: [BLOCK_ACTIONS_RULE] },
      "policy_kill_switch",
      [["cancelled", "policy_kill_switch"]]
    ]
  ])("an approval sends nothing when the request %s", async (_name, scenario, code, runEnds) => {
    const t = setup(scenario);
    await expect(t.store.decide(TENANT_ID, "act-1", { decision: "approve" }, actor())).rejects.toMatchObject({ code });
    expect(t.queueApplicationAction).not.toHaveBeenCalled();
    expect(t.runEnds()).toEqual(runEnds);
  });

  test("an unknown request is not found", async () => {
    const t = setup({ action: { action_id: null } });
    await expect(t.store.decide(TENANT_ID, "act-x", { decision: "approve" }, actor())).rejects.toMatchObject({
      statusCode: 404,
      code: "action_not_found"
    });
  });

  const self = { user_id: "u-manager", role_granted_at: LONG_AGO, reads_all: true };
  test.each<[string, Scenario, string]>([
    ["lost the role after the request started", { liveRole: "member" }, "forbidden"],
    ["has no active account", { managers: [] }, "forbidden"],
    ["got the role a moment ago", { managers: [{ ...self, role_granted_at: new Date() }] }, "approver_in_cooling_off"],
    [
      "started the run and another manager can decide",
      {
        action: { initiated_by_user_id: "u-manager" },
        managers: [self, { user_id: "u-other", role_granted_at: LONG_AGO, reads_all: true }]
      },
      "self_approval_forbidden"
    ]
  ])("a manager who %s cannot approve", async (_name, scenario, code) => {
    const t = setup(scenario);
    await expect(t.store.decide(TENANT_ID, "act-1", { decision: "approve" }, actor())).rejects.toMatchObject({
      statusCode: 403,
      code
    });
    expect(t.queueApplicationAction).not.toHaveBeenCalled();
  });

  test("a manager without a dataset grant still counts, and the refusal says who must give access", async () => {
    const t = setup({
      action: { initiated_by_user_id: "u-manager" },
      managers: [self, { user_id: "u-other", role_granted_at: LONG_AGO, reads_all: false }]
    });
    await expect(t.store.decide(TENANT_ID, "act-1", { decision: "approve" }, actor())).rejects.toMatchObject({
      code: "self_approval_forbidden",
      message: expect.stringContaining("A data owner must give one of them access first.")
    });
    expect(t.queueApplicationAction).not.toHaveBeenCalled();
    expect(t.runEnds()).toEqual([]);
  });

  test("the only manager can approve the action of a run that they started", async () => {
    const t = setup({ action: { initiated_by_user_id: "u-manager" } });
    await t.store.decide(TENANT_ID, "act-1", { decision: "approve" }, actor());
    expect(t.queueApplicationAction).toHaveBeenCalledOnce();
  });
});

describe("a published run with an action", () => {
  const stage = (t: ReturnType<typeof setup>, options: { spec?: Partial<ApplicationEmailAction> | null; rowCount?: number; mail?: null; internalOnly?: boolean } = {}) =>
    t.pool.connect().then((client: PoolClient) =>
      stageRunActionInTx(client, {
        tenantId: TENANT_ID,
        application: { applicationId: "app-1", name: "Stale tickets", slug: "stale" },
        release: {
          releaseId: "rel-1",
          manifest: { ...MANIFEST, actions: options.spec === null ? [] : [{ ...SPEC, ...options.spec }] }
        },
        run: { runId: "run-1", referenceTime: NOW.toISOString() },
        internalOnly: options.internalOnly,
        rowCount: options.rowCount ?? 3,
        mail: options.mail === null ? null : t.mail
      })
    );

  test("waits for an approval and tells the managers", async () => {
    const t = setup();
    expect(await stage(t)).toBe("awaiting_approval");
    expect(t.insertedAction()).toContain("pending_approval");
    expect(t.queueApprovalRequest.mock.calls[0]![2]).toEqual({ userIds: ["u-manager"], expiresAt: NOW });
    expect(t.queueApplicationAction).not.toHaveBeenCalled();
  });

  test("sends at once when the release asks for no approval", async () => {
    const t = setup();
    expect(await stage(t, { spec: { requiresApproval: false } })).toBe("succeeded");
    expect(t.queueApplicationAction).toHaveBeenCalledOnce();
    expect(t.queueApprovalRequest).not.toHaveBeenCalled();
  });

  test("creates no action without a declaration or without rows", async () => {
    const t = setup();
    expect(await stage(t, { spec: null })).toBe("succeeded");
    expect(await stage(t, { rowCount: 0 })).toBe("succeeded");
    expect(t.insertedAction()).toBeUndefined();
    expect(t.runEvents()).toEqual(["action.skipped"]);
  });

  test("a Policy Center rule cancels the action and keeps the report", async () => {
    const t = setup({ rules: [BLOCK_ACTIONS_RULE] });
    expect(await stage(t)).toBe("succeeded");
    expect(t.insertedAction()).toEqual(expect.arrayContaining(["cancelled", "policy_kill_switch"]));
    expect(t.queueApprovalRequest).not.toHaveBeenCalled();
  });

  test("the action fails, and does not wait, when the server has no email", async () => {
    const t = setup();
    expect(await stage(t, { mail: null })).toBe("succeeded");
    expect(t.runEvents()).toEqual(["action.failed"]);
  });

  test("internal validation cancels obsolete approvals without requesting or sending an email", async () => {
    const t = setup({ pending: [actionRow({ run_id: "run-0" })] });
    expect(await stage(t, { internalOnly: true })).toBe("succeeded");
    expect(t.runEnds()).toEqual([["cancelled", "superseded_by_newer_run"]]);
    expect(t.insertedAction()).toBeUndefined();
    expect(t.queueApprovalRequest).not.toHaveBeenCalled();
    expect(t.queueApplicationAction).not.toHaveBeenCalled();
  });

  test("a newer report ends the request of an older one", async () => {
    const t = setup({ pending: [actionRow({ run_id: "run-0" })] });
    await stage(t);
    expect(t.runEnds()).toEqual([["cancelled", "superseded_by_newer_run"]]);
  });
});

test("only a revoked mandate takes back emails that are not sent", async () => {
  const t = setup();
  const client = await t.pool.connect();
  const takenBack = () => t.pool.queries.filter((query) => query.text.includes("WITH taken_back")).length;
  await cancelApplicationActionsInTx(client, TENANT_ID, "app-1", "mandate_or_release_changed");
  expect(takenBack()).toBe(0);
  await cancelApplicationActionsInTx(client, TENANT_ID, "app-1", "mandate_revoked", { unsentEmails: true });
  expect(takenBack()).toBe(1);
});

test("the worker ends a request past its deadline, and leaves one that is decided", async () => {
  const due = setup({ pending: [actionRow()] });
  expect(await due.store.expireAction(TENANT_ID, "act-1")).toBe(true);
  expect(due.runEnds()).toEqual([["refused", "action_approval_expired"]]);

  const decided = setup();
  expect(await decided.store.expireAction(TENANT_ID, "act-1")).toBe(false);
  expect(decided.runEnds()).toEqual([]);
});
