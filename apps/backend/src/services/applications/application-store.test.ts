import { describe, expect, test, vi } from "vitest";

import { FakePool } from "../../test-helpers/fake-pool.js";
import {
  APPLICATION_ENGINE_VERSION,
  APPLICATION_TEMPLATE_VERSION,
  buildPilotManifest,
  computeReleaseHash,
  PILOT_METRIC_DEFINITION,
  PILOT_STALE_TICKETS_SQL
} from "./application-sql.js";
import { ApplicationDomainError, ApplicationStore, type ReleaseApprovalActor } from "./application-store.js";

const TENANT_ID = "t-1";
const APP_ID = "app-1";
const REL_ID = "rel-1";
const RUN_ID = "run-1";
const ATT_ID = "att-1";
const DS_ID = "ds-1";
const NOW = new Date("2026-12-20T12:00:00.000Z");

function makeAppRow(overrides: Record<string, unknown> = {}) {
  return {
    application_id: APP_ID,
    tenant_id: TENANT_ID,
    slug: "stale-open-tickets-168h",
    name: "Stale Open Tickets",
    description: "Daily report",
    status: "active",
    mandate_version: 1,
    active_release_id: REL_ID,
    schedule_cron: "0 8 * * *",
    schedule_timezone: "UTC",
    next_run_at: NOW,
    max_executor_ms_per_day: 120_000,
    created_by_user_id: "u-author",
    created_at: NOW,
    updated_at: NOW,
    ...overrides
  };
}

function makeReleaseRow(overrides: Record<string, unknown> = {}) {
  const manifest = (overrides.manifest_json as ReturnType<typeof buildPilotManifest> | undefined) ?? buildPilotManifest(DS_ID);
  const sqlQuery = (overrides.sql_query as string | undefined) ?? PILOT_STALE_TICKETS_SQL;
  const metricDefinition = (overrides.metric_definition as string | undefined) ?? PILOT_METRIC_DEFINITION;
  const mandateVersion = (overrides.mandate_version as number | undefined) ?? 1;
  const engineVersion = (overrides.engine_version as string | undefined) ?? APPLICATION_ENGINE_VERSION;
  const templateVersion = (overrides.template_version as string | undefined) ?? APPLICATION_TEMPLATE_VERSION;
  const revisionHash =
    (overrides.revision_hash as string | undefined) ??
    computeReleaseHash({
      sqlQuery,
      manifest,
      metricDefinition,
      mandateVersion,
      engineVersion,
      templateVersion
    });

  return {
    release_id: REL_ID,
    tenant_id: TENANT_ID,
    application_id: APP_ID,
    version: 1,
    status: "pending_approval",
    revision_hash: revisionHash,
    mandate_version: mandateVersion,
    sql_query: sqlQuery,
    manifest_json: manifest,
    metric_definition: metricDefinition,
    engine_version: engineVersion,
    template_version: templateVersion,
    created_by_user_id: "u-author",
    submitted_by_user_id: "u-author",
    submitted_at: NOW,
    approved_by_user_id: null,
    approved_by_role: null,
    approved_at: null,
    approval_note: "Looks good",
    created_at: NOW,
    ...overrides
  };
}

function makeRunRow(overrides: Record<string, unknown> = {}) {
  return {
    run_id: RUN_ID,
    tenant_id: TENANT_ID,
    application_id: APP_ID,
    release_id: REL_ID,
    mandate_version: 1,
    trigger_kind: "manual",
    human_presence: true,
    initiated_by_user_id: "u-1",
    reference_time: NOW,
    timezone: "UTC",
    status: "running",
    attempt_count: 1,
    max_attempts: 3,
    current_attempt_id: ATT_ID,
    winning_attempt_id: null,
    source_snapshot_at: null,
    started_at: NOW,
    finished_at: null,
    published_at: null,
    error_code: null,
    error_message: null,
    pinned_inputs_json: null,
    created_at: NOW,
    ...overrides
  };
}

function makeAttemptRow(overrides: Record<string, unknown> = {}) {
  return {
    attempt_id: ATT_ID,
    tenant_id: TENANT_ID,
    run_id: RUN_ID,
    attempt_number: 1,
    fencing_token: 1,
    worker_owner_id: "worker-1",
    lease_expires_at: new Date(Date.now() + 60_000),
    lease_valid: true,
    status: "running",
    sandbox_id: "sbx-1",
    executor_start_ms: null,
    executor_duration_ms: null,
    input_bytes: null,
    output_bytes: null,
    estimated_cost_microusd: null,
    error_code: null,
    error_message: null,
    started_at: NOW,
    finished_at: null,
    ...overrides
  };
}

function makeOutputRow(overrides: Record<string, unknown> = {}) {
  return {
    output_id: "out-1",
    tenant_id: TENANT_ID,
    application_id: APP_ID,
    release_id: REL_ID,
    run_id: RUN_ID,
    attempt_id: ATT_ID,
    is_current: true,
    input_snapshot_ids: { tickets: "snap-1" },
    source_snapshot_at: NOW,
    reference_time: NOW,
    executed_at: NOW,
    row_count: 1,
    columns_json: buildPilotManifest(DS_ID).outputColumns,
    preview_rows_json: [
      {
        ticket_id: "TCK-1",
        title: "Stale",
        status: "open",
        assignee: "a@b.c",
        updated_at: "2026-12-01T00:00:00Z",
        hours_since_update: 200
      }
    ],
    output_storage_key: "tenants/t-1/applications/app-1/outputs/run-1-att-1.json",
    output_checksum_sha256: "abc",
    published_at: NOW,
    ...overrides
  };
}

function makeActor(overrides: Partial<ReleaseApprovalActor> = {}): ReleaseApprovalActor {
  return {
    userId: "u-approver",
    role: "owner",
    coolingOffMs: 86_400_000,
    verifyStepUp: vi.fn().mockResolvedValue(true),
    ...overrides
  };
}

describe("ApplicationStore", () => {
  test("lists applications, records run events, and sanitizes application detail for members", async () => {
    const pool = new FakePool();
    pool.onQuery("ORDER BY a.created_at DESC", () => ({
      rows: [makeAppRow()],
      rowCount: 1
    }));
    pool.onQuery("INSERT INTO application_run_events", () => ({ rows: [], rowCount: 1 }));
    pool.onQuery("AND a.application_id=$3", () => ({
      rows: [makeAppRow()],
      rowCount: 1
    }));
    pool.onQuery("FROM application_releases WHERE tenant_id = $1 AND application_id = $2 ORDER BY version DESC", () => ({
      rows: [
        makeReleaseRow({ release_id: REL_ID, status: "approved", version: 1 }),
        makeReleaseRow({ release_id: "rel-draft", status: "draft", version: 2 })
      ],
      rowCount: 2
    }));
    pool.onQuery("FROM application_run_outputs o JOIN application_runs r", () => ({
      rows: [makeOutputRow()],
      rowCount: 1
    }));
    pool.onQuery("FROM application_runs WHERE tenant_id = $1 AND application_id = $2 ORDER BY created_at DESC", () => ({
      rows: [makeRunRow({ status: "failed", error_code: "boom", error_message: "Internal SQL stack" })],
      rowCount: 1
    }));
    pool.onQuery("FROM application_error_reports WHERE tenant_id = $1 AND application_id = $2", () => ({
      rows: [
        {
          report_id: "rep-1",
          tenant_id: TENANT_ID,
          application_id: APP_ID,
          release_id: REL_ID,
          run_id: RUN_ID,
          output_id: "out-1",
          reported_by_user_id: "u-member",
          summary: "Own report",
          expected_behavior: "",
          status: "open",
          created_at: NOW
        },
        {
          report_id: "rep-2",
          tenant_id: TENANT_ID,
          application_id: APP_ID,
          release_id: REL_ID,
          run_id: RUN_ID,
          output_id: null,
          reported_by_user_id: "u-other",
          summary: "Other report",
          expected_behavior: "",
          status: "open",
          created_at: NOW
        }
      ],
      rowCount: 2
    }));
    pool.onQuery("FROM application_test_cases tc", () => ({ rows: [], rowCount: 0 }));
    pool.onQuery("FROM application_test_results", () => ({ rows: [], rowCount: 0 }));
    pool.onQuery("WITH active_cases AS", () => ({ rows: [], rowCount: 0 }));
    pool.onQuery("FROM dataset_snapshots", () => ({ rows: [{ dataset_id: DS_ID }], rowCount: 1 }));
    pool.onQuery("SELECT dataset_id, sensitivity", () => ({
      rows: [{ dataset_id: DS_ID, sensitivity: "standard" }],
      rowCount: 1
    }));

    const store = new ApplicationStore(pool.asPool());
    const list = await store.listApplications(TENANT_ID);
    expect(list).toHaveLength(1);

    await store.recordRunEvent({
      tenantId: TENANT_ID,
      runId: RUN_ID,
      eventType: "custom.event",
      attributes: { apiKey: "secret-should-redact" }
    });

    const memberDetail = await store.getApplicationDetail(TENANT_ID, APP_ID, { userId: "u-member", role: "member" });
    expect(memberDetail?.releases).toHaveLength(1);
    expect(memberDetail?.releases[0]?.sqlQuery).toBe("");
    expect(memberDetail?.releases[0]?.approvalNote).toBeNull();
    expect(memberDetail?.activeRelease?.sqlQuery).toBe("");
    expect(memberDetail?.recentRuns[0]?.errorMessage).toBe("The run did not finish. Ask an administrator to check the run history.");
    expect(memberDetail?.errorReports.map((r) => r.reportId)).toEqual(["rep-1"]);

    const ownerDetail = await store.getApplicationDetail(TENANT_ID, APP_ID, { userId: "u-owner", role: "owner" });
    expect(ownerDetail?.releases).toHaveLength(2);
    expect(ownerDetail?.recentRuns[0]?.errorMessage).toBe("Internal SQL stack");
    expect(ownerDetail?.errorReports).toHaveLength(2);
  });

  test("getApplicationDetail returns null when missing and createApplication validates schedule and slug conflict", async () => {
    const pool = new FakePool();
    pool.onQuery("AND a.application_id=$3", () => ({ rows: [], rowCount: 0 }));

    const store = new ApplicationStore(pool.asPool());
    expect(await store.getApplicationDetail(TENANT_ID, "missing")).toBeNull();

    await expect(
      store.createApplication(TENANT_ID, { slug: "a", name: "A", scheduleTimezone: "Invalid/Zone" }, "u-1")
    ).rejects.toMatchObject({ code: "invalid_schedule" });

    await expect(
      store.createApplication(TENANT_ID, { slug: "a", name: "A", scheduleCron: "bad cron" }, "u-1")
    ).rejects.toMatchObject({ code: "invalid_schedule" });

    pool.onQuery("role AS actor_role", () => ({ rows: [{ actor_role: "owner" }], rowCount: 1 }));
    pool.onQuery("FROM applications WHERE tenant_id = $1 AND slug = $2", () => ({
      rows: [{ application_id: APP_ID }],
      rowCount: 1
    }));
    await expect(
      store.createApplication(TENANT_ID, { slug: "dup", name: "Dup" }, "u-1")
    ).rejects.toMatchObject({ code: "application_slug_conflict" });

    const okPool = new FakePool();
    okPool.onQuery("role AS actor_role", () => ({ rows: [{ actor_role: "owner" }], rowCount: 1 }));
    okPool.onQuery("FROM applications WHERE tenant_id = $1 AND slug = $2", () => ({ rows: [], rowCount: 0 }));
    okPool.onQuery("INSERT INTO applications", () => ({ rows: [makeAppRow()], rowCount: 1 }));
    okPool.onQuery("INSERT INTO audit_events", () => ({ rows: [], rowCount: 1 }));
    const okStore = new ApplicationStore(okPool.asPool());
    const created = await okStore.createApplication(
      TENANT_ID,
      { slug: "stale-open-tickets-168h", name: "Stale", scheduleCron: "0 8 * * *", scheduleTimezone: "UTC" },
      "u-1"
    );
    expect(created.applicationId).toBe(APP_ID);
  });

  test("a stale session cannot create a draft after an account change", async () => {
    const pool = new FakePool();
    pool.onQuery("SELECT security_version FROM accounts", () => ({ rows: [{ security_version: 2 }], rowCount: 1 }));
    await expect(new ApplicationStore(pool.asPool()).createDraftRelease(TENANT_ID, APP_ID,
      { sqlQuery: PILOT_STALE_TICKETS_SQL, manifest: buildPilotManifest(DS_ID) }, "u-1",
      { userId: "u-1", role: "admin", securityVersion: 1 })).rejects.toMatchObject({ code: "forbidden" });
  });

  test.each(["create", "convert", "erase", "run"])("checks the session before locking the application for %s", async action => {
    const pool = new FakePool();
    pool.onQuery("SELECT security_version FROM accounts", () => ({ rows: [{ security_version: 2 }], rowCount: 1 }));
    const store = new ApplicationStore(pool.asPool());
    const viewer = { userId: "u-1", role: "admin", securityVersion: 1 };
    const input = { name: "Manual TC", referenceTime: NOW, fixtureInputs: [], expectedColumns: [], expectedRows: [] };
    const change = () => {
      switch (action) {
        case "create": return store.createTestCase(TENANT_ID, APP_ID, input, viewer.userId, viewer);
        case "convert": return store.convertErrorReportToTestCase(TENANT_ID, APP_ID, "rep-1", input, viewer.userId, viewer);
        case "erase": return store.eraseTestFixture(TENANT_ID, APP_ID, "tc-1", viewer.userId, viewer);
        default: return store.enqueueRun(TENANT_ID, APP_ID, {
          triggerKind: "manual", humanPresence: true, initiatedByUserId: viewer.userId, viewer
        });
      }
    };
    await expect(change()).rejects.toMatchObject({ code: "forbidden" });
    const sql = pool.queries.map(({ text }) => text).join("\n");
    expect(sql).toMatch(/pg_advisory_xact_lock[\s\S]+SELECT security_version/);
    expect(sql).not.toMatch(/FROM applications|INSERT INTO application_test/);
  });

  test("createDraftRelease and submitReleaseForApproval handle happy paths and error cases", async () => {
    const manifest = buildPilotManifest(DS_ID);
    const pool = new FakePool();
    const store = new ApplicationStore(pool.asPool());

    pool.onQuery("role AS actor_role", () => ({ rows: [{ actor_role: "owner" }], rowCount: 1 }));
    pool.onQuery("FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE", () => ({
      rows: [],
      rowCount: 0
    }));
    await expect(
      store.createDraftRelease(TENANT_ID, APP_ID, { sqlQuery: PILOT_STALE_TICKETS_SQL, manifest }, "u-1")
    ).rejects.toMatchObject({ code: "application_not_found" });

    const dsMissPool = new FakePool();
    dsMissPool.onQuery("role AS actor_role", () => ({ rows: [{ actor_role: "owner" }], rowCount: 1 }));
    dsMissPool.onQuery("FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE", () => ({
      rows: [makeAppRow()],
      rowCount: 1
    }));
    dsMissPool.onQuery("FROM datasets WHERE tenant_id = $1 AND dataset_id = $2", () => ({ rows: [], rowCount: 0 }));
    await expect(
      new ApplicationStore(dsMissPool.asPool()).createDraftRelease(
        TENANT_ID,
        APP_ID,
        { sqlQuery: PILOT_STALE_TICKETS_SQL, manifest },
        "u-1"
      )
    ).rejects.toMatchObject({ code: "dataset_not_found" });

    const okPool = new FakePool();
    okPool.onQuery("role AS actor_role", () => ({ rows: [{ actor_role: "owner" }], rowCount: 1 }));
    okPool.onQuery("FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE", () => ({
      rows: [makeAppRow()],
      rowCount: 1
    }));
    okPool.onQuery("FROM datasets WHERE tenant_id = $1 AND dataset_id = $2", () => ({
      rows: [{ dataset_id: DS_ID }],
      rowCount: 1
    }));
    okPool.onQuery("COALESCE(MAX(version), 0) + 1", () => ({ rows: [{ next_version: 2 }], rowCount: 1 }));
    okPool.onQuery("INSERT INTO application_releases", () => ({
      rows: [makeReleaseRow({ status: "draft", version: 2 })],
      rowCount: 1
    }));
    okPool.onQuery("INSERT INTO audit_events", () => ({ rows: [], rowCount: 1 }));
    const okStore = new ApplicationStore(okPool.asPool());
    const draft = await okStore.createDraftRelease(
      TENANT_ID,
      APP_ID,
      { sqlQuery: PILOT_STALE_TICKETS_SQL, manifest, metricDefinition: PILOT_METRIC_DEFINITION },
      "u-1"
    );
    expect(draft.status).toBe("draft");

    okPool.onQuery("FROM application_releases", () => ({ rows: [], rowCount: 0 }));
    await expect(okStore.submitReleaseForApproval(TENANT_ID, APP_ID, REL_ID, "u-1")).rejects.toMatchObject({
      code: "release_not_found"
    });

    const badStatePool = new FakePool();
    badStatePool.onQuery("role AS actor_role", () => ({ rows: [{ actor_role: "owner" }], rowCount: 1 }));
    badStatePool.onQuery("FROM application_releases", () => ({
      rows: [makeReleaseRow({ status: "approved" })],
      rowCount: 1
    }));
    await expect(
      new ApplicationStore(badStatePool.asPool()).submitReleaseForApproval(TENANT_ID, APP_ID, REL_ID, "u-1")
    ).rejects.toMatchObject({ code: "invalid_release_state" });

    const submitOkPool = new FakePool();
    submitOkPool.onQuery("role AS actor_role", () => ({ rows: [{ actor_role: "owner" }], rowCount: 1 }));
    submitOkPool.onQuery("FROM application_releases", () => ({
      rows: [makeReleaseRow({ status: "draft" })],
      rowCount: 1
    }));
    submitOkPool.onQuery("UPDATE application_releases", () => ({
      rows: [makeReleaseRow({ status: "pending_approval" })],
      rowCount: 1
    }));
    submitOkPool.onQuery("INSERT INTO audit_events", () => ({ rows: [], rowCount: 1 }));
    const submitted = await new ApplicationStore(submitOkPool.asPool()).submitReleaseForApproval(TENANT_ID, APP_ID, REL_ID, "u-1");
    expect(submitted.status).toBe("pending_approval");
  });

  test("approveRelease enforces RBAC, identity freshness, digest, cooling-off, two-person rule, and step-up", async () => {
    const rel = makeReleaseRow();

    const simpleStore = new ApplicationStore(new FakePool().asPool());
    await expect(
      simpleStore.approveRelease(TENANT_ID, APP_ID, REL_ID, makeActor({ role: "member" }), {
        expectedRevisionHash: rel.revision_hash
      })
    ).rejects.toMatchObject({ code: "forbidden" });

    function makeApprovalPool(opts: {
      /** Default: an active account. Null: no account. */
      localIdentity?: { security_version: number; status: string } | null;
      app?: Record<string, unknown> | null;
      release?: Record<string, unknown> | null;
      members?: Array<{ user_id: string; role: string; role_granted_at: Date; reads_all?: boolean }>;
    }) {
      const account = opts.localIdentity === undefined ? { security_version: 3, status: "active" } : opts.localIdentity;
      const p = new FakePool();
      p.onQuery("SELECT pg_advisory_xact_lock", () => ({ rows: [], rowCount: 0 }));
      p.onQuery("FROM accounts", () => ({
        rows: account ? [account] : [],
        rowCount: account ? 1 : 0
      }));
      p.onQuery("FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE", () => ({
        rows: opts.app ? [opts.app] : [],
        rowCount: opts.app ? 1 : 0
      }));
      p.onQuery("FROM application_releases", () => ({
        rows: opts.release ? [opts.release] : [],
        rowCount: opts.release ? 1 : 0
      }));
      p.onQuery("FROM tenant_memberships tm", () => ({
        rows: opts.members ?? [],
        rowCount: opts.members?.length ?? 0
      }));
      p.onQuery("UPDATE application_releases", () => ({
        rows: [makeReleaseRow({ status: "approved", approved_by_user_id: "u-approver", approved_by_role: "owner" })],
        rowCount: 1
      }));
      p.onQuery("FROM application_run_actions", () => ({ rows: [], rowCount: 0 }));
      p.onQuery("UPDATE applications", () => ({ rows: [], rowCount: 1 }));
      p.onQuery("UPDATE application_error_reports", () => ({ rows: [], rowCount: 0 }));
      p.onQuery("INSERT INTO audit_events", () => ({ rows: [], rowCount: 1 }));
      return p;
    }

    const oldDate = new Date(Date.now() - 48 * 3600 * 1000);
    const freshDate = new Date(Date.now() - 60_000);

    for (const localIdentity of [{ security_version: 2, status: "disabled" }, null]) {
      await expect(
        new ApplicationStore(makeApprovalPool({ localIdentity }).asPool()).approveRelease(TENANT_ID, APP_ID, REL_ID, makeActor(), {
          expectedRevisionHash: rel.revision_hash
        })
      ).rejects.toMatchObject({ code: "forbidden" });
    }

    await expect(
      new ApplicationStore(makeApprovalPool({ localIdentity: { security_version: 3, status: "active" } }).asPool()).approveRelease(
        TENANT_ID,
        APP_ID,
        REL_ID,
        makeActor({ securityVersion: 2 }),
        { expectedRevisionHash: rel.revision_hash }
      )
    ).rejects.toMatchObject({ code: "session_changed" });

    await expect(
      new ApplicationStore(makeApprovalPool({ app: null }).asPool()).approveRelease(TENANT_ID, APP_ID, REL_ID, makeActor(), {
        expectedRevisionHash: rel.revision_hash
      })
    ).rejects.toMatchObject({ code: "application_not_found" });

    await expect(
      new ApplicationStore(makeApprovalPool({ app: makeAppRow(), release: null }).asPool()).approveRelease(
        TENANT_ID,
        APP_ID,
        REL_ID,
        makeActor(),
        { expectedRevisionHash: rel.revision_hash }
      )
    ).rejects.toMatchObject({ code: "release_not_found" });

    await expect(
      new ApplicationStore(makeApprovalPool({ app: makeAppRow(), release: makeReleaseRow({ status: "draft" }) }).asPool()).approveRelease(
        TENANT_ID,
        APP_ID,
        REL_ID,
        makeActor(),
        { expectedRevisionHash: rel.revision_hash }
      )
    ).rejects.toMatchObject({ code: "invalid_release_state" });

    await expect(
      new ApplicationStore(makeApprovalPool({ app: makeAppRow({ mandate_version: 2 }), release: rel }).asPool()).approveRelease(
        TENANT_ID,
        APP_ID,
        REL_ID,
        makeActor(),
        { expectedRevisionHash: rel.revision_hash }
      )
    ).rejects.toMatchObject({ code: "mandate_version_mismatch" });

    await expect(
      new ApplicationStore(makeApprovalPool({ app: makeAppRow(), release: rel }).asPool()).approveRelease(
        TENANT_ID,
        APP_ID,
        REL_ID,
        makeActor(),
        { expectedRevisionHash: "0".repeat(64) }
      )
    ).rejects.toMatchObject({ code: "revision_hash_mismatch" });

    await expect(
      new ApplicationStore(
        makeApprovalPool({ app: makeAppRow(), release: makeReleaseRow({ revision_hash: "b".repeat(64) }) }).asPool()
      ).approveRelease(TENANT_ID, APP_ID, REL_ID, makeActor(), { expectedRevisionHash: "b".repeat(64) })
    ).rejects.toMatchObject({ code: "revision_hash_mismatch" });

    await expect(
      new ApplicationStore(
        makeApprovalPool({ app: makeAppRow(), release: makeReleaseRow({ engine_version: "other" }) }).asPool()
      ).approveRelease(TENANT_ID, APP_ID, REL_ID, makeActor(), {
        expectedRevisionHash: makeReleaseRow({ engine_version: "other" }).revision_hash
      })
    ).rejects.toMatchObject({ code: "runtime_version_mismatch" });

    await expect(
      new ApplicationStore(makeApprovalPool({ app: makeAppRow(), release: rel, members: [] }).asPool()).approveRelease(
        TENANT_ID,
        APP_ID,
        REL_ID,
        makeActor(),
        { expectedRevisionHash: rel.revision_hash }
      )
    ).rejects.toMatchObject({ code: "forbidden" });

    await expect(
      new ApplicationStore(
        makeApprovalPool({
          app: makeAppRow(),
          release: rel,
          members: [{ user_id: "u-approver", role: "admin", role_granted_at: freshDate }]
        }).asPool()
      ).approveRelease(TENANT_ID, APP_ID, REL_ID, makeActor(), { expectedRevisionHash: rel.revision_hash })
    ).rejects.toMatchObject({ code: "approver_in_cooling_off" });

    await expect(
      new ApplicationStore(
        makeApprovalPool({
          app: makeAppRow(),
          release: rel,
          members: [
            { user_id: "u-author", role: "owner", role_granted_at: oldDate, reads_all: true },
            { user_id: "u-approver", role: "admin", role_granted_at: oldDate, reads_all: false }
          ]
        }).asPool()
      ).approveRelease(TENANT_ID, APP_ID, REL_ID, makeActor({ userId: "u-author" }), {
        expectedRevisionHash: rel.revision_hash
      })
    ).rejects.toMatchObject({
      code: "self_approval_forbidden",
      message: expect.stringContaining("A data owner must give one of them access first.")
    });

    await expect(
      new ApplicationStore(
        makeApprovalPool({
          app: makeAppRow(),
          release: rel,
          members: [
            { user_id: "u-author", role: "owner", role_granted_at: oldDate, reads_all: true },
            { user_id: "u-approver", role: "admin", role_granted_at: oldDate, reads_all: true }
          ]
        }).asPool()
      ).approveRelease(TENANT_ID, APP_ID, REL_ID, makeActor({ userId: "u-author" }), {
        expectedRevisionHash: rel.revision_hash
      })
    ).rejects.toMatchObject({
      code: "self_approval_forbidden",
      message: "The author or submitter of a release cannot approve it. Another owner or admin must approve it."
    });

    await expect(
      new ApplicationStore(
        makeApprovalPool({
          app: makeAppRow(),
          release: rel,
          members: [{ user_id: "u-author", role: "owner", role_granted_at: oldDate }]
        }).asPool()
      ).approveRelease(
        TENANT_ID,
        APP_ID,
        REL_ID,
        makeActor({ userId: "u-author", verifyStepUp: vi.fn().mockResolvedValue(false) }),
        { expectedRevisionHash: rel.revision_hash }
      )
    ).rejects.toMatchObject({ code: "step_up_required" });

    const singleManagerApproval = await new ApplicationStore(
      makeApprovalPool({
        app: makeAppRow(),
        release: rel,
        members: [{ user_id: "u-author", role: "owner", role_granted_at: oldDate }]
      }).asPool()
    ).approveRelease(TENANT_ID, APP_ID, REL_ID, makeActor({ userId: "u-author" }), {
      expectedRevisionHash: rel.revision_hash
    });
    expect(singleManagerApproval.status).toBe("approved");

    const ownerNoticeHook = vi.fn().mockResolvedValue(undefined);
    const approved = await new ApplicationStore(
      makeApprovalPool({
        app: makeAppRow(),
        release: rel,
        members: [
          { user_id: "u-author", role: "owner", role_granted_at: oldDate },
          { user_id: "u-approver", role: "owner", role_granted_at: oldDate }
        ]
      }).asPool()
    ).approveRelease(
      TENANT_ID,
      APP_ID,
      REL_ID,
      makeActor({ ownerNotice: () => ownerNoticeHook }),
      { expectedRevisionHash: rel.revision_hash, note: "LGTM" }
    );
    expect(approved.status).toBe("approved");
    expect(ownerNoticeHook).toHaveBeenCalledTimes(1);
  });

  test("rollbackRelease and revokeMandate cover validation, widening checks, and sandbox cancellation", async () => {
    const simpleStore = new ApplicationStore(new FakePool().asPool());
    await expect(
      simpleStore.rollbackRelease(TENANT_ID, APP_ID, REL_ID, makeActor({ role: "member" }))
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      simpleStore.revokeMandate(TENANT_ID, APP_ID, { userId: "u-1", role: "member" })
    ).rejects.toMatchObject({ code: "forbidden" });

    const widerPool = new FakePool();
    widerPool.onQuery("FROM accounts", () => ({ rows: [{ security_version: 3, status: "active" }], rowCount: 1 }));
    widerPool.onQuery("FROM tenant_memberships", () => ({ rows: [{ role: "owner" }], rowCount: 1 }));
    widerPool.onQuery("FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE", () => ({
      rows: [makeAppRow({ active_release_id: "rel-cur" })],
      rowCount: 1
    }));
    widerPool.onQuery("WHERE tenant_id = $1 AND application_id = $2 AND release_id = $3 FOR UPDATE", () => ({
      rows: [
        makeReleaseRow({
          release_id: "rel-old",
          status: "approved",
          manifest_json: { ...buildPilotManifest(DS_ID), declaredActions: ["slack_post"] }
        })
      ],
      rowCount: 1
    }));
    widerPool.onQuery("WHERE tenant_id = $1 AND application_id = $2 AND release_id = $3", () => ({
      rows: [makeReleaseRow({ release_id: "rel-cur", status: "approved" })],
      rowCount: 1
    }));
    await expect(
      new ApplicationStore(widerPool.asPool()).rollbackRelease(TENANT_ID, APP_ID, "rel-old", makeActor())
    ).rejects.toMatchObject({ code: "rollback_requires_approval" });

    const rbOkPool = new FakePool();
    rbOkPool.onQuery("FROM accounts", () => ({ rows: [{ security_version: 3, status: "active" }], rowCount: 1 }));
    rbOkPool.onQuery("FROM tenant_memberships", () => ({ rows: [{ role: "owner" }], rowCount: 1 }));
    rbOkPool.onQuery("FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE", () => ({
      rows: [makeAppRow({ active_release_id: "rel-cur" })],
      rowCount: 1
    }));
    rbOkPool.onQuery("WHERE tenant_id = $1 AND application_id = $2 AND release_id = $3 FOR UPDATE", () => ({
      rows: [makeReleaseRow({ release_id: "rel-old", status: "approved" })],
      rowCount: 1
    }));
    rbOkPool.onQuery("WHERE tenant_id = $1 AND application_id = $2 AND release_id = $3", () => ({
      rows: [makeReleaseRow({ release_id: "rel-cur", status: "approved" })],
      rowCount: 1
    }));
    rbOkPool.onQuery("UPDATE application_runs SET status='cancelled'", () => ({rows:[{run_id:RUN_ID}],rowCount:1}));
    rbOkPool.onQuery("INSERT INTO application_run_events", () => ({rows:[],rowCount:1}));
    rbOkPool.onQuery("FROM application_run_actions", () => ({ rows: [], rowCount: 0 }));
    rbOkPool.onQuery("UPDATE applications SET active_release_id", () => ({ rows: [], rowCount: 1 }));
    rbOkPool.onQuery("INSERT INTO audit_events", () => ({ rows: [], rowCount: 1 }));
    const rolledBack = await new ApplicationStore(rbOkPool.asPool()).rollbackRelease(TENANT_ID, APP_ID, "rel-old", makeActor());
    expect(rolledBack.releaseId).toBe("rel-old");

    const revPool = new FakePool();
    revPool.onQuery("FROM accounts", () => ({ rows: [{security_version: 3, status:"active"}],rowCount:1 }));
    revPool.onQuery("FROM tenant_memberships", () => ({ rows: [{actor_role:"owner"}],rowCount:1 }));
    await expect(new ApplicationStore(revPool.asPool()).revokeMandate(TENANT_ID,APP_ID,{
      userId:"u-1",role:"owner",securityVersion:2
    })).rejects.toMatchObject({statusCode:403});
    revPool.onQuery("UPDATE application_events", () => ({ rows: [], rowCount: 0 }));
    revPool.onQuery("UPDATE email_outbox", () => ({ rows: [], rowCount: 0 }));
    revPool.onQuery("FROM application_run_actions", () => ({ rows: [], rowCount: 0 }));
    revPool.onQuery("UPDATE applications", () => ({
      rows: [makeAppRow({ status: "suspended", mandate_version: 2, active_release_id: null })],
      rowCount: 1
    }));
    revPool.onQuery("UPDATE application_runs", () => ({ rows: [], rowCount: 1 }));
    revPool.onQuery("UPDATE application_run_attempts", () => ({
      rows: [{ sandbox_id: "sbx-live-1" }, { sandbox_id: null }],
      rowCount: 2
    }));
    revPool.onQuery("UPDATE application_test_executions", () => ({ rows: [], rowCount: 0 }));
    revPool.onQuery("INSERT INTO application_sandbox_cleanup", () => ({ rows: [], rowCount: 1 }));
    revPool.onQuery("SELECT run_id FROM application_runs", () => ({ rows: [{ run_id: RUN_ID }], rowCount: 1 }));
    revPool.onQuery("INSERT INTO application_run_events", () => ({ rows: [], rowCount: 1 }));
    revPool.onQuery("INSERT INTO audit_events", () => ({ rows: [], rowCount: 1 }));
    const revoked = await new ApplicationStore(revPool.asPool()).revokeMandate(TENANT_ID, APP_ID, {
      userId: "u-1",
      role: "owner"
    });
    expect(revoked.releasedSandboxes).toEqual(["sbx-live-1"]);
    expect(revoked.application.mandateVersion).toBe(2);

    const cleanupPool = new FakePool();
    cleanupPool.onQuery("INSERT INTO application_sandbox_cleanup", () => ({ rows: [], rowCount: 1 }));
    await new ApplicationStore(cleanupPool.asPool()).queueSandboxCleanup(TENANT_ID, "sbx-1", "timeout");
    expect(cleanupPool.queries.some((q) => q.text.includes("application_sandbox_cleanup"))).toBe(true);
  });

  test("enqueueRun and enqueueDueScheduledRun enforce state, queue caps, and deduplication", async () => {
    const store = new ApplicationStore(new FakePool().asPool());
    await expect(
      store.enqueueRun(TENANT_ID, APP_ID, {
        triggerKind: "manual",
        humanPresence: true,
        initiatedByUserId: "u-1",
        referenceTime: new Date(Date.now() + 120_000)
      })
    ).rejects.toMatchObject({ code: "invalid_reference_time" });

    const qPool = new FakePool();
    qPool.onQuery("role AS actor_role", () => ({ rows: [{ actor_role: "member" }], rowCount: 1 }));
    qPool.onQuery("FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE", () => ({
      rows: [makeAppRow({ maintainer_user_id: "u-1" })],
      rowCount: 1
    }));
    qPool.onQuery("FROM application_releases", () => ({ rows: [makeReleaseRow({ status: "approved" })], rowCount: 1 }));
    qPool.onQuery("SELECT dataset_id, sensitivity", () => ({ rows: [{dataset_id:DS_ID,sensitivity:"standard"}], rowCount:1 }));
    qPool.onQuery("SELECT COUNT(*)::text AS active_count", () => ({ rows: [{ active_count: "20" }], rowCount: 1 }));
    await expect(
      new ApplicationStore(qPool.asPool()).enqueueRun(TENANT_ID, APP_ID, {
        triggerKind: "manual",
        humanPresence: true,
        initiatedByUserId: "u-1"
      })
    ).rejects.toMatchObject({ code: "application_run_queue_full" });

    await expect(new ApplicationStore(qPool.asPool()).enqueueRun(TENANT_ID, APP_ID, {
      triggerKind: "manual", humanPresence: true, initiatedByUserId: "u-1", timezone: "UTC",
      viewer: { userId: "u-1", role: "admin" }
    })).rejects.toMatchObject({ code: "forbidden" });

    let storageReleasedAt: Date | null = null;
    const okPool = new FakePool();
    const resumedAt = new Date(Date.now() + 5_000);
    okPool.onQuery("role AS actor_role", () => ({ rows: [{ actor_role: "owner" }], rowCount: 1 }));
    okPool.onQuery("FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE", () => ({
      rows: [makeAppRow({ report_resumed_at: resumedAt })],
      rowCount: 1
    }));
    okPool.onQuery("FROM application_releases", () => ({ rows: [makeReleaseRow({ status: "approved" })], rowCount: 1 }));
    okPool.onQuery("SELECT COUNT(*)::text AS active_count", () => ({ rows: [{ active_count: "0" }], rowCount: 1 }));
    okPool.onQuery("FROM dataset_snapshots", () => ({
      rows: [
        {
          snapshot_id: "snap-1",
          dataset_id: DS_ID,
          version: 1,
          checksum_sha256: "abc",
          source_format: "csv",
          source_snapshot_at: NOW,
          schema_json: [{ name: "ticket_id", type: "text" }],
          storage_released_at: storageReleasedAt
        }
      ],
      rowCount: 1
    }));
    okPool.onQuery("INSERT INTO application_runs", (_sql, values) => {
      expect(values).toContainEqual(resumedAt);
      return { rows: [makeRunRow({ status: "queued" })], rowCount: 1 };
    });
    okPool.onQuery("INSERT INTO application_run_events", () => ({ rows: [], rowCount: 1 }));
    okPool.onQuery("INSERT INTO audit_events", () => ({ rows: [], rowCount: 1 }));
    const queuedRun = await new ApplicationStore(okPool.asPool()).enqueueRun(TENANT_ID, APP_ID, {
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: "u-1",
      timezone: "UTC"
    });
    expect(queuedRun.status).toBe("queued");

    // Retention deleted the file of the snapshot at a past reference time.
    storageReleasedAt = NOW;
    await expect(
      new ApplicationStore(okPool.asPool()).enqueueRun(TENANT_ID, APP_ID, {
        triggerKind: "manual",
        humanPresence: true,
        initiatedByUserId: "u-1",
        referenceTime: new Date("2026-01-01T00:00:00.000Z")
      })
    ).rejects.toMatchObject({ statusCode: 409, code: "expired_dataset_snapshot" });

    const schedPool = new FakePool();
    // PostgreSQL reports the slot as due while the worker clock is behind.
    const slot = new Date(Date.now() + 120_000);
    schedPool.onQuery("FROM applications", () => ({ rows: [makeAppRow({ next_run_at: slot })], rowCount: 1 }));
    schedPool.onQuery("FROM application_releases", () => ({ rows: [makeReleaseRow({ status: "approved" })], rowCount: 1 }));
    schedPool.onQuery("UPDATE applications SET next_run_at", (_sql, values) => {
      expect(Date.parse(String(values?.[2]))).toBeGreaterThan(slot.getTime());
      return { rows: [], rowCount: 1 };
    });
    schedPool.onQuery("FROM dataset_snapshots", () => ({ rows: [], rowCount: 0 }));
    schedPool.onQuery("INSERT INTO application_runs", () => ({ rows: [makeRunRow({ status: "queued", trigger_kind: "schedule" })], rowCount: 1 }));
    const eventPayloads: string[] = [];
    schedPool.onQuery("INSERT INTO application_run_events", (_s, v) => {
      const jsonArg = v?.find((x) => typeof x === "string" && x.startsWith("{")) ?? "{}";
      eventPayloads.push(String(jsonArg));
      return { rows: [], rowCount: 1 };
    });
    schedPool.onQuery("INSERT INTO audit_events", () => ({ rows: [], rowCount: 1 }));
    const schedRun = await new ApplicationStore(schedPool.asPool()).enqueueDueScheduledRun(TENANT_ID, APP_ID);
    expect(schedRun?.triggerKind).toBe("schedule");
    const queuedAttrs = JSON.parse(eventPayloads[0]!) as { referenceTime: string; scheduleSlotAt: string };
    expect(queuedAttrs.referenceTime).toBe(slot.toISOString());
    expect(queuedAttrs.scheduleSlotAt).toBe(slot.toISOString());
  });

  test("claimRunAttempt, savePinnedInputs, renewRunLease, reclaimExpiredAttempt, attachAttemptSandbox, and failAttempt", async () => {
    const budgetPool = new FakePool();
    budgetPool.onQuery("SELECT application_id FROM application_runs", () => ({ rows: [{ application_id: APP_ID }], rowCount: 1 }));
    budgetPool.onQuery("FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE", () => ({
      rows: [makeAppRow({ max_executor_ms_per_day: 10_000 })],
      rowCount: 1
    }));
    budgetPool.onQuery("FROM application_runs", () => ({ rows: [makeRunRow({ status: "queued" })], rowCount: 1 }));
    budgetPool.onQuery("FROM application_releases", () => ({ rows: [makeReleaseRow({ status: "approved" })], rowCount: 1 }));
    budgetPool.onQuery("AS used_ms", () => ({ rows: [{ used_ms: "5000" }], rowCount: 1 }));
    budgetPool.onQuery("UPDATE application_runs", () => ({ rows: [], rowCount: 1 }));
    budgetPool.onQuery("INSERT INTO application_run_events", () => ({ rows: [], rowCount: 1 }));
    expect(await new ApplicationStore(budgetPool.asPool()).claimRunAttempt(TENANT_ID, RUN_ID, "w-1", 60_000)).toBeNull();

    const claimPool = new FakePool();
    claimPool.onQuery("SELECT application_id FROM application_runs", () => ({ rows: [{ application_id: APP_ID }], rowCount: 1 }));
    claimPool.onQuery("FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE", () => ({
      rows: [makeAppRow({ max_executor_ms_per_day: 200_000 })],
      rowCount: 1
    }));
    claimPool.onQuery("FROM application_runs", () => ({
      rows: [makeRunRow({ status: "queued", pinned_inputs_json: { tickets: { snapshotId: "snap-1" } } })],
      rowCount: 1
    }));
    claimPool.onQuery("FROM application_releases", () => ({ rows: [makeReleaseRow({ status: "approved" })], rowCount: 1 }));
    claimPool.onQuery("AS used_ms", () => ({ rows: [{ used_ms: "0" }], rowCount: 1 }));
    claimPool.onQuery("COALESCE(MAX(attempt_number), 0) + 1", () => ({ rows: [{ next_num: 1, next_fence: 1 }], rowCount: 1 }));
    claimPool.onQuery("INSERT INTO application_run_attempts", () => ({ rows: [makeAttemptRow()], rowCount: 1 }));
    claimPool.onQuery("UPDATE application_runs", () => ({ rows: [makeRunRow()], rowCount: 1 }));
    claimPool.onQuery("INSERT INTO application_run_events", () => ({ rows: [], rowCount: 1 }));
    const claimed = await new ApplicationStore(claimPool.asPool()).claimRunAttempt(TENANT_ID, RUN_ID, "w-1", 60_000);
    expect(claimed?.attempt.attemptId).toBe(ATT_ID);
    expect(claimed?.pinnedInputs?.tickets?.snapshotId).toBe("snap-1");

    const opsPool = new FakePool();
    opsPool.onQuery("SELECT application_id FROM application_runs", () => ({ rows: [{ application_id: APP_ID }], rowCount: 1 }));
    opsPool.onQuery("SELECT active_release_id FROM applications", () => ({rows:[{active_release_id: REL_ID}], rowCount:1}));
    opsPool.onQuery("SELECT application_id FROM applications", () => ({ rows: [{ application_id: APP_ID }], rowCount: 1 }));
    opsPool.onQuery("SELECT * FROM application_runs", () => ({ rows: [makeRunRow({ attempt_count: 1, max_attempts: 3 })], rowCount: 1 }));
    opsPool.onQuery("UPDATE application_runs r", () => ({ rows: [], rowCount: 1 }));
    opsPool.onQuery("INSERT INTO application_run_events", () => ({ rows: [], rowCount: 1 }));
    opsPool.onQuery("UPDATE application_run_attempts a", () => ({ rows: [{ run_id: RUN_ID }], rowCount: 1 }));
    opsPool.onQuery("SELECT run_id FROM application_run_attempts", () => ({ rows: [{ run_id: RUN_ID }], rowCount: 1 }));
    opsPool.onQuery("UPDATE application_run_attempts", () => ({ rows: [{ sandbox_id: "sbx-1" }], rowCount: 1 }));
    opsPool.onQuery("INSERT INTO application_sandbox_cleanup", () => ({ rows: [], rowCount: 1 }));
    opsPool.onQuery("UPDATE application_runs", () => ({ rows: [], rowCount: 1 }));
    opsPool.onQuery("INSERT INTO audit_events", () => ({ rows: [], rowCount: 1 }));

    const opsStore = new ApplicationStore(opsPool.asPool());
    expect(
      await opsStore.savePinnedInputs(TENANT_ID, RUN_ID, ATT_ID, 1, {
        tickets: {
          snapshotId: "snap-1",
          datasetId: DS_ID,
          version: 1,
          checksumSha256: "abc",
          sourceFormat: "csv",
          sourceSnapshotAt: NOW.toISOString(),
          schema: [{ name: "ticket_id", type: "text" }]
        }
      })
    ).toBe(true);
    expect(await opsStore.renewRunLease(TENANT_ID, RUN_ID, ATT_ID, 1, 60_000)).toBe(true);
    expect(await opsStore.attachAttemptSandbox(TENANT_ID, ATT_ID, "sbx-1", 1)).toBe(true);
    const reclaimed = await opsStore.reclaimExpiredAttempt(TENANT_ID, RUN_ID, ATT_ID);
    expect(reclaimed).toEqual({ reclaimed: true, requeued: true, orphanedSandboxId: "sbx-1" });
    await opsStore.failAttempt({
      tenantId: TENANT_ID,
      runId: RUN_ID,
      attemptId: ATT_ID,
      fencingToken: 1,
      status: "failed",
      errorCode: "boom",
      errorMessage: "Failed"
    });
  });

  test("publishAttemptOutput enforces mandate, lease fencing, kill-switch, contract, recency, and publishes atomically", async () => {
    const manifest = buildPilotManifest(DS_ID);
    const validRow = {
      ticket_id: "TCK-1",
      title: "Stale",
      status: "open",
      assignee: "a@b.c",
      updated_at: "2026-12-01T00:00:00Z",
      hours_since_update: 200
    };

    function makePublishPool(opts: {
      app?: Record<string, unknown>;
      run?: Record<string, unknown>;
      attempt?: Record<string, unknown>;
      release?: Record<string, unknown>;
      rules?: Array<Record<string, unknown>>;
      enforcementMode?: string;
      newerExists?: boolean;
    } = {}) {
      const p = new FakePool();
      p.onQuery("SELECT application_id FROM application_runs", () => ({ rows: [{ application_id: APP_ID }], rowCount: 1 }));
      p.onQuery("FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE", () => ({
        rows: [opts.app ?? makeAppRow()],
        rowCount: 1
      }));
      p.onQuery("FROM application_runs WHERE tenant_id = $1 AND run_id = $2 FOR UPDATE", () => ({
        rows: [opts.run ?? makeRunRow()],
        rowCount: 1
      }));
      p.onQuery("FROM application_run_attempts WHERE tenant_id = $1 AND attempt_id = $2 FOR UPDATE", () => ({
        rows: [opts.attempt ?? makeAttemptRow()],
        rowCount: 1
      }));
      p.onQuery("FROM application_releases", () => ({
        rows: [opts.release ?? makeReleaseRow({ status: "approved" })],
        rowCount: 1
      }));
      p.onQuery("FROM application_run_actions", () => ({ rows: [], rowCount: 0 }));
      p.onQuery("FROM policy_rule", () => ({ rows: opts.rules ?? [], rowCount: opts.rules?.length ?? 0 }));
      p.onQuery("FROM tenant_settings", () => ({
        rows: [{ policy_enforcement_mode: opts.enforcementMode ?? "enforce" }],
        rowCount: 1
      }));
      p.onQuery("FROM application_run_outputs o", () => ({
        rows: opts.newerExists ? [{ output_id: "out-newer" }] : [],
        rowCount: opts.newerExists ? 1 : 0
      }));
      p.onQuery("UPDATE application_run_outputs", () => ({ rows: [], rowCount: 1 }));
      p.onQuery("INSERT INTO application_run_outputs", () => ({ rows: [makeOutputRow()], rowCount: 1 }));
      p.onQuery("UPDATE application_run_attempts", () => ({ rows: [], rowCount: 1 }));
      p.onQuery("UPDATE application_runs", () => ({ rows: [], rowCount: 1 }));
      p.onQuery("INSERT INTO application_run_events", () => ({ rows: [], rowCount: 1 }));
      p.onQuery("INSERT INTO audit_events", () => ({ rows: [], rowCount: 1 }));
      return p;
    }

    const basePublish = {
      tenantId: TENANT_ID,
      runId: RUN_ID,
      attemptId: ATT_ID,
      fencingToken: 1,
      inputSnapshotIds: { tickets: "snap-1" },
      sourceSnapshotAt: NOW,
      columns: manifest.outputColumns,
      previewRows: [validRow],
      totalRowCount: 1,
      executorStartMs: 100,
      executorDurationMs: 250,
      inputBytes: 100,
      outputBytes: 200,
      estimatedCostMicrousd: 50
    };

    expect(
      (await new ApplicationStore(makePublishPool({ app: makeAppRow({ status: "suspended" }) }).asPool()).publishAttemptOutput(basePublish)).reason
    ).toBe("mandate_or_release_changed");

    expect(
      (await new ApplicationStore(makePublishPool({ attempt: makeAttemptRow({ lease_valid: false }) }).asPool()).publishAttemptOutput(basePublish))
        .reason
    ).toBe("attempt_lease_expired");

    expect(
      (await new ApplicationStore(makePublishPool({ attempt: makeAttemptRow({ fencing_token: 9 }) }).asPool()).publishAttemptOutput(basePublish))
        .reason
    ).toBe("fenced_by_newer_attempt");

    expect(
      (await new ApplicationStore(
        makePublishPool({ release: makeReleaseRow({ status: "approved", template_version: "old-tpl" }) }).asPool()
      ).publishAttemptOutput(basePublish)).reason
    ).toBe("runtime_version_mismatch");

    expect(
      (await new ApplicationStore(
        makePublishPool({
          rules: [
            {
              rule_id: "r-kill",
              tenant_id: TENANT_ID,
              name: "Kill",
              description: null,
              priority: 1,
              enabled: true,
              effect: "block",
              conditions_json: { categories: ["applications"], turnContexts: ["application"] },
              reason: "Paused",
              created_by: null,
              revision: 1,
              created_at: NOW,
              updated_at: NOW
            }
          ]
        }).asPool()
      ).publishAttemptOutput(basePublish)).reason
    ).toBe("policy_kill_switch");

    expect(
      (await new ApplicationStore(makePublishPool().asPool()).publishAttemptOutput({ ...basePublish, columns: [{ name: "wrong", type: "text" }] }))
        .reason
    ).toBe("output_contract_mismatch");

    expect(
      (await new ApplicationStore(makePublishPool({ newerExists: true }).asPool()).publishAttemptOutput(basePublish)).reason
    ).toBe("superseded_by_newer_run");

    const ok = await new ApplicationStore(makePublishPool().asPool()).publishAttemptOutput(basePublish);
    expect(ok.published).toBe(true);
    expect(ok.output?.outputId).toBe("out-1");
  });

  test("listRunEvents, getRunOutput, and reportOutputError handle missing and valid rows", async () => {
    const pool = new FakePool();
    pool.onQuery("SELECT run_id FROM application_runs", () => ({ rows: [{ run_id: RUN_ID }], rowCount: 1 }));
    pool.onQuery("FROM application_run_outputs o JOIN application_runs r", () => ({
      rows: [{ ...makeOutputRow(), report_held: true, approval_checked: false }], rowCount: 1
    }));
    pool.onQuery("FROM application_run_events", () => ({
      rows: [
        {
          event_id: "ev-1",
          tenant_id: TENANT_ID,
          run_id: RUN_ID,
          attempt_id: ATT_ID,
          trace_id: RUN_ID,
          span_id: "ev-1",
          parent_span_id: null,
          event_type: "run.queued",
          severity: "info",
          attributes_json: { ok: true },
          duration_ms: null,
          error_class: null,
          occurred_at: NOW
        }
      ],
      rowCount: 1
    }));
    pool.onQuery("FROM application_run_outputs", () => ({ rows: [makeOutputRow()], rowCount: 1 }));
    pool.onQuery("FROM application_runs", () => ({ rows: [makeRunRow()], rowCount: 1 }));
    pool.onQuery("INSERT INTO application_error_reports", () => ({
      rows: [
        {
          report_id: "rep-1",
          tenant_id: TENANT_ID,
          application_id: APP_ID,
          release_id: REL_ID,
          run_id: RUN_ID,
          output_id: "out-1",
          reported_by_user_id: "u-1",
          summary: "Bug",
          expected_behavior: "Fix",
          status: "open",
          created_at: NOW
        }
      ],
      rowCount: 1
    }));
    pool.onQuery("INSERT INTO application_run_events", () => ({ rows: [], rowCount: 1 }));
    pool.onQuery("INSERT INTO audit_events", () => ({ rows: [], rowCount: 1 }));

    const store = new ApplicationStore(pool.asPool());
    const events = await store.listRunEvents(TENANT_ID, APP_ID, RUN_ID);
    expect(events).toHaveLength(1);
    const out = await store.getRunOutput(TENANT_ID, APP_ID, RUN_ID);
    expect(out).toMatchObject({outputId: "out-1", internalOnly: true, approvalChecked: false});
    const rep = await store.reportOutputError(
      TENANT_ID,
      APP_ID,
      { runId: RUN_ID, outputId: "out-1", summary: "Bug", expectedBehavior: "Fix" },
      "u-1"
    );
    expect(rep.reportId).toBe("rep-1");

    const missPool = new FakePool();
    missPool.onQuery("FROM application_runs", () => ({ rows: [], rowCount: 0 }));
    await expect(
      new ApplicationStore(missPool.asPool()).reportOutputError(TENANT_ID, APP_ID, { runId: RUN_ID, summary: "Bug" }, "u-1")
    ).rejects.toBeInstanceOf(ApplicationDomainError);
  });

  test("Phase 1B: manages test cases, error report conversion, fixture erasure, and test result persistence", async () => {
    const pool = new FakePool();
    pool.onQuery("FROM application_releases", () => ({ rows: [makeReleaseRow({ status: "approved" })], rowCount: 1 }));
    pool.onQuery("FROM application_test_cases tc", () => ({
      rows: [
        {
          test_case_id: "tc-1",
          tenant_id: TENANT_ID,
          application_id: APP_ID,
          name: "Regression",
          description: "Desc",
          status: "active",
          source_error_report_id: "rep-1",
          fixture_id: "fix-1",
          reference_time: NOW,
          timezone: "UTC",
          expected_columns_json: [{ name: "ticket_id", type: "text" }],
          expected_rows_json: [{ ticket_id: "TCK-1" }],
          inputs_json: [{ alias: "tickets", format: "csv", csvText: "ticket_id\nTCK-1\n" }],
          erased_at: null,
          created_by_user_id: "u-1",
          reviewed_by_user_id: "u-1",
          reviewed_at: NOW,
          created_at: NOW,
          updated_at: NOW
        }
      ],
      rowCount: 1
    }));
    pool.onQuery("SELECT builder_dataset_id FROM applications", () => ({ rows: [{ application_id: APP_ID }], rowCount: 1 }));
    pool.onQuery("INSERT INTO application_test_fixtures", () => ({ rows: [], rowCount: 1 }));
    pool.onQuery("INSERT INTO application_test_cases", () => ({
      rows: [
        {
          test_case_id: "tc-new",
          tenant_id: TENANT_ID,
          application_id: APP_ID,
          name: "Regression",
          description: "Desc",
          status: "active",
          source_error_report_id: "rep-1",
          fixture_id: "fix-new",
          reference_time: NOW,
          timezone: "UTC",
          expected_columns_json: [{ name: "ticket_id", type: "text" }],
          expected_rows_json: [{ ticket_id: "TCK-1" }],
          created_by_user_id: "u-1",
          reviewed_by_user_id: "u-1",
          reviewed_at: NOW,
          created_at: NOW,
          updated_at: NOW
        }
      ],
      rowCount: 1
    }));
    pool.onQuery("FROM application_error_reports", () => ({
      rows: [
        {
          report_id: "rep-1",
          tenant_id: TENANT_ID,
          application_id: APP_ID,
          release_id: REL_ID,
          run_id: RUN_ID,
          output_id: "out-1",
          reported_by_user_id: "u-1",
          summary: "Missing ticket",
          expected_behavior: "Include TCK-1",
          status: "open",
          created_at: NOW
        }
      ],
      rowCount: 1
    }));
    pool.onQuery("UPDATE application_error_reports", () => ({ rows: [], rowCount: 1 }));
    pool.onQuery("INSERT INTO application_run_events", () => ({ rows: [], rowCount: 1 }));
    pool.onQuery("INSERT INTO audit_events", () => ({ rows: [], rowCount: 1 }));
    pool.onQuery("SELECT * FROM application_test_cases", () => ({
      rows: [{ test_case_id: "tc-1", fixture_id: "fix-1", status: "active" }],
      rowCount: 1
    }));
    pool.onQuery("UPDATE application_test_cases", () => ({
      rows: [
        {
          test_case_id: "tc-1",
          tenant_id: TENANT_ID,
          application_id: APP_ID,
          name: "Regression",
          description: "Desc",
          status: "unavailable",
          source_error_report_id: "rep-1",
          fixture_id: null,
          reference_time: NOW,
          timezone: "UTC",
          expected_columns_json: [{ name: "ticket_id", type: "text" }],
          expected_rows_json: [{ ticket_id: "TCK-1" }],
          created_by_user_id: "u-1",
          reviewed_by_user_id: "u-1",
          reviewed_at: NOW,
          created_at: NOW,
          updated_at: NOW
        }
      ],
      rowCount: 1
    }));
    pool.onQuery("UPDATE applications SET publication_epoch=publication_epoch+1", () => ({ rows: [], rowCount: 1 }));
    pool.onQuery("UPDATE application_test_fixtures", () => ({ rows: [], rowCount: 1 }));
    pool.onQuery("INSERT INTO application_test_results", () => ({
      rows: [
        {
          result_id: "res-1",
          tenant_id: TENANT_ID,
          application_id: APP_ID,
          release_id: REL_ID,
          test_case_id: "tc-1",
          revision_hash: "a".repeat(64),
          passed: true,
          actual_row_count: 1,
          actual_rows_json: [{ ticket_id: "TCK-1" }],
          diff_summary: "Matched 1 row",
          duration_ms: 15,
          error_message: null,
          executed_at: NOW
        }
      ],
      rowCount: 1
    }));

    pool.onQuery("SELECT * FROM applications", () => ({ rows: [makeAppRow()], rowCount: 1 }));
    pool.onQuery("SELECT status FROM application_test_executions", () => ({ rows: [{ status: "running" }], rowCount: 1 }));
    pool.onQuery("UPDATE application_test_executions", () => ({ rows: [], rowCount: 1 }));
    pool.onQuery("SELECT test_case_id", () => ({ rows: [], rowCount: 0 }));
    pool.onQuery("SELECT status, fixture_id", () => ({ rows: [{ status: "active", fixture_id: "fix-1" }], rowCount: 1 }));
    pool.onQuery("UPDATE application_test_results", () => ({ rows: [], rowCount: 1 }));

    const store = new ApplicationStore(pool.asPool());
    const fetchedRel = await store.getRelease(TENANT_ID, APP_ID, REL_ID);
    expect(fetchedRel?.astAnalysis?.readOnly).toBe(true);
    expect(await store.listTestCases(TENANT_ID, APP_ID)).toHaveLength(1);

    pool.onQuery("role AS actor_role", () => ({ rows: [{ actor_role: "owner" }], rowCount: 1 }));
    const created = await store.createTestCase(
      TENANT_ID,
      APP_ID,
      {
        name: "Manual TC",
        referenceTime: NOW,
        fixtureInputs: [{ alias: "tickets", format: "csv", csvText: "ticket_id\nTCK-1\n" }],
        expectedColumns: [{ name: "ticket_id", type: "text" }],
        expectedRows: [{ ticket_id: "TCK-1" }]
      },
      "u-1"
    );
    expect(created.fixtureStatus).toBe("present");

    const converted = await store.convertErrorReportToTestCase(
      TENANT_ID,
      APP_ID,
      "rep-1",
      {
        name: "Regression",
        referenceTime: NOW,
        fixtureInputs: [{ alias: "tickets", format: "csv", csvText: "ticket_id\nTCK-1\n" }],
        expectedColumns: [{ name: "ticket_id", type: "text" }],
        expectedRows: [{ ticket_id: "TCK-1" }]
      },
      "u-1"
    );
    expect(converted.sourceErrorReportId).toBe("rep-1");

    const recorded = await store.recordTestResult(TENANT_ID, {
      executionId: "exec-1",
      applicationId: APP_ID,
      releaseId: REL_ID,
      testCaseId: "tc-1",
      revisionHash: fetchedRel!.revisionHash,
      passed: true,
      actualRowCount: 1,
      actualRows: [{ ticket_id: "TCK-1" }],
      diffSummary: "Matched 1 row",
      durationMs: 15,
      actorUserId: "u-1"
    });
    expect(recorded.passed).toBe(true);

    const erased = await store.eraseTestFixture(TENANT_ID, APP_ID, "tc-1", "u-1");
    expect(erased.status).toBe("unavailable");
    expect(erased.fixtureStatus).toBe("erased");
    expect(erased.fixtureInputs).toEqual([]);
    expect(pool.queries.filter((q) => q.text.includes("SET publication_epoch")).map((q) => q.values))
      .toEqual([[TENANT_ID, APP_ID]]);
  });
});
