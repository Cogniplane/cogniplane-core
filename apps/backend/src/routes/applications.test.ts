import Fastify from "fastify";
import multipart from "@fastify/multipart";
import { describe, expect, test, vi } from "vitest";

import { ApplicationDomainError, type ApplicationStore } from "../services/applications/application-store.js";
import { ApplicationSqlValidationError } from "../services/applications/application-sql.js";
import { DatasetIngestionError, type DatasetIngestionService } from "../services/applications/dataset-ingestion.js";
import {
  CsvValidationError,
  DatasetAccessDeniedError,
  DatasetNotFoundError,
  DatasetValidationError,
  type DatasetStore
} from "../services/applications/dataset-store.js";
import { DataRouteControl } from "../services/data-route-control.js";
import { registerApplicationRoutes } from "./applications.js";
import { createTestConfig } from "../test-helpers/test-config.js";

function sampleAppRecord() {
  return {
    applicationId: "app-1",
    tenantId: "t-1",
    slug: "stale-open-tickets-168h",
    name: "Stale Open Tickets (168h)",
    description: "Daily report",
    status: "active" as const,
    mandateVersion: 1,
    activeReleaseId: "rel-1",
    scheduleCron: "0 8 * * *",
    scheduleTimezone: "UTC",
    nextRunAt: "2026-12-21T08:00:00.000Z",
    maxExecutorMsPerDay: null,
    createdByUserId: "u-1",
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z"
  };
}

function sampleReleaseRecord(status: "draft" | "pending_approval" | "approved" = "approved") {
  return {
    releaseId: "rel-1",
    tenantId: "t-1",
    applicationId: "app-1",
    version: 1,
    status,
    revisionHash: "a".repeat(64),
    mandateVersion: 1,
    sqlQuery: "SELECT ticket_id FROM tickets ORDER BY ticket_id",
    manifest: {
      inputs: [{ alias: "tickets", datasetId: "ds-1", requiredColumns: ["ticket_id"] }],
      outputColumns: [{ name: "ticket_id", type: "text" as const }],
      maxOutputRows: 100,
      declaredActions: [],
      limits: { timeoutMs: 60_000, memoryMb: 512, threads: 2 },
      executor: "e2b_duckdb" as const
    },
    metricDefinition: "Stale tickets",
    engineVersion: "duckdb-e2b-v1",
    templateVersion: "tpl",
    createdByUserId: "u-1",
    submittedByUserId: status === "draft" ? null : "u-1",
    submittedAt: status === "draft" ? null : "2026-12-20T00:00:00.000Z",
    approvedByUserId: status === "approved" ? "u-2" : null,
    approvedByRole: status === "approved" ? "owner" : null,
    approvedAt: status === "approved" ? "2026-12-20T00:00:00.000Z" : null,
    approvalNote: null,
    createdAt: "2026-12-20T00:00:00.000Z"
  };
}

function buildTestApp(
  role: "owner" | "admin" | "member" = "owner",
  authSource: "local" | "workos" = "local",
  piiMode: "allow" | "block" | "transform" = "allow"
) {
  const app = Fastify();
  void app.register(multipart);
  app.decorateRequest("auth", null as never);
  app.addHook("onRequest", async (request) => {
    request.auth = {
      tenantId: "t-1",
      userId: "u-1",
      role,
      email: "owner@example.test",
      displayName: "Owner",
      session: { authSource, familyId: "fam-1", securityVersion: 1 }
    } as never;
  });

  const db = { query: vi.fn().mockResolvedValue({ rows: [] }), connect: vi.fn() } as never;
  const datasets = {
    listDatasets: vi.fn().mockResolvedValue([]),
    createDataset: vi.fn().mockResolvedValue({
      datasetId: "ds-1",
      tenantId: "t-1",
      name: "Tickets",
      description: "",
      sourceKind: "csv_upload",
      maxFreshnessSeconds: null,
      createdByUserId: "u-1",
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
      latestSnapshot: null
    }),
    uploadCsvSnapshot: vi.fn().mockResolvedValue({
      snapshotId: "snap-1",
      tenantId: "t-1",
      datasetId: "ds-1",
      version: 1,
      storageBackend: "local",
      storageKey: "tenants/t-1/datasets/ds-1/snap-1.csv",
      sourceFormat: "csv",
      checksumSha256: "abc",
      rowCount: 2,
      fileSizeBytes: 50,
      schema: [{ name: "ticket_id", type: "text" }],
      sourceSnapshotAt: "2026-12-20T00:00:00.000Z",
      uploadedByUserId: "u-1",
      createdAt: "2026-12-20T00:00:00.000Z"
    })
  } as unknown as DatasetStore;

  const applications = {
    listApplications: vi.fn().mockResolvedValue([sampleAppRecord()]),
    getApplicationDetail: vi.fn().mockResolvedValue({
      application: sampleAppRecord(),
      activeRelease: sampleReleaseRecord("approved"),
      releases: [sampleReleaseRecord("approved")],
      currentOutput: null,
      recentRuns: [],
      errorReports: []
    }),
    listRunEvents: vi.fn().mockResolvedValue(null),
    getRun: vi.fn().mockResolvedValue({
      runId: "run-1",
      tenantId: "t-1",
      applicationId: "app-1",
      releaseId: "rel-1",
      mandateVersion: 1,
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: "u-1",
      referenceTime: "2026-12-20T00:00:00.000Z",
      timezone: "UTC",
      status: "published",
      attemptCount: 1,
      maxAttempts: 3,
      currentAttemptId: "att-1",
      winningAttemptId: "att-1",
      sourceSnapshotAt: "2026-12-20T00:00:00.000Z",
      startedAt: "2026-12-20T00:00:00.000Z",
      finishedAt: "2026-12-20T00:00:01.000Z",
      publishedAt: "2026-12-20T00:00:01.000Z",
      errorCode: null,
      errorMessage: null,
      createdAt: "2026-12-20T00:00:00.000Z"
    }),
    getRunOutput: vi.fn().mockResolvedValue(null),
    createApplication: vi.fn().mockImplementation(async () => {
      throw new ApplicationDomainError(400, "invalid_schedule", "Invalid schedule expression");
    }),
    createDraftRelease: vi.fn().mockResolvedValue(sampleReleaseRecord("draft")),
    submitReleaseForApproval: vi.fn().mockResolvedValue(sampleReleaseRecord("pending_approval")),
    rollbackRelease: vi.fn().mockResolvedValue(sampleReleaseRecord("approved")),
    revokeMandate: vi.fn().mockResolvedValue({
      application: { ...sampleAppRecord(), status: "suspended", mandateVersion: 2, activeReleaseId: null },
      releasedSandboxes: ["sbx-1"]
    }),
    queueSandboxCleanup: vi.fn().mockResolvedValue(undefined),
    approveRelease: vi.fn().mockImplementation(async (_t, _a, _r, actor) => {
      const res = await actor.verifyLocalOrWorkOsStepUp();
      if (res === "workos_blocked") throw new ApplicationDomainError(403, "workos_step_up_unavailable", "Blocked");
      if (res === "step_up_required") throw new ApplicationDomainError(403, "step_up_required", "Step-up required");
      return sampleReleaseRecord("approved");
    }),
    enqueueRun: vi.fn().mockResolvedValue({
      runId: "run-1",
      tenantId: "t-1",
      applicationId: "app-1",
      releaseId: "rel-1",
      mandateVersion: 1,
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: "u-1",
      referenceTime: "2026-12-20T00:00:00.000Z",
      timezone: "UTC",
      status: "queued",
      attemptCount: 0,
      maxAttempts: 3,
      currentAttemptId: null,
      winningAttemptId: null,
      sourceSnapshotAt: null,
      startedAt: null,
      finishedAt: null,
      publishedAt: null,
      errorCode: null,
      errorMessage: null,
      createdAt: "2026-12-20T00:00:00.000Z"
    }),
    reportOutputError: vi.fn().mockResolvedValue({
      reportId: "rep-1",
      tenantId: "t-1",
      applicationId: "app-1",
      releaseId: "rel-1",
      runId: "run-1",
      outputId: "out-1",
      reportedByUserId: "u-1",
      summary: "Wrong threshold",
      expectedBehavior: "Should include TCK-102",
      status: "open",
      createdAt: "2026-12-20T00:00:00.000Z"
    })
  } as unknown as ApplicationStore;

  const dataRoutes = new DataRouteControl({
    authMode: "jwt",
    loginTypes: [authSource],
    ownerNotices: null
  });

  const piiProtection = {
    evaluateText: vi.fn().mockResolvedValue(
      piiMode === "block"
        ? { action: "block", blockReason: "Blocked PII upload.", findings: [{ type: "email" }], providerType: null, providerModel: null }
        : piiMode === "transform"
          ? { action: "transform", transformedText: "ticket_id\nTCK-REDACTED\n", findings: [] }
          : { action: "allow", reason: "no_findings" }
    )
  };

  void app.register((instance) =>
    registerApplicationRoutes(instance, {
      db,
      datasets,
      applications,
      dataRoutes,
      piiProtection: piiProtection as never,
      config: createTestConfig({ ARTIFACT_MAX_UPLOAD_BYTES: 1024, E2B_API_KEY: "" })
    })
  );

  return { app, datasets, applications, piiProtection };
}

describe("Application HTTP routes", () => {
  test("members can read applications, queue manual runs, and report errors, but cannot create datasets", async () => {
    const { app } = buildTestApp("member");
    const listRes = await app.inject({ method: "GET", url: "/applications" });
    expect(listRes.statusCode).toBe(200);

    const createDs = await app.inject({ method: "POST", url: "/datasets", payload: { name: "Test" } });
    expect(createDs.statusCode).toBe(403);

    const runRes = await app.inject({ method: "POST", url: "/applications/app-1/runs", payload: {} });
    expect(runRes.statusCode).toBe(202);

    const repRes = await app.inject({
      method: "POST",
      url: "/applications/app-1/error-reports",
      payload: { runId: "run-1", summary: "Missing ticket" }
    });
    expect(repRes.statusCode).toBe(201);
  });

  test("single-admin WorkOS tenant is refused on release approval (D19)", async () => {
    const { app } = buildTestApp("owner", "workos");
    const res = await app.inject({
      method: "POST",
      url: "/applications/app-1/releases/rel-1/approve",
      payload: { expectedRevisionHash: "a".repeat(64) }
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("workos_step_up_unavailable");
  });

  test("owner uploads CSV snapshot over JSON endpoint and blocks PII or future snapshot timestamps", async () => {
    const { app, datasets } = buildTestApp("owner", "local");
    const res = await app.inject({
      method: "POST",
      url: "/datasets/ds-1/snapshots/csv",
      payload: { csvText: "ticket_id\nTCK-1\n" }
    });
    expect(res.statusCode).toBe(201);
    expect(datasets.uploadCsvSnapshot).toHaveBeenCalledTimes(1);

    const futureRes = await app.inject({
      method: "POST",
      url: "/datasets/ds-1/snapshots/csv",
      payload: { csvText: "ticket_id\nTCK-1\n", sourceSnapshotAt: "2099-01-01T00:00:00Z" }
    });
    expect(futureRes.statusCode).toBe(400);
    expect(futureRes.json().error).toBe("invalid_source_snapshot_at");

    const blockedApp = buildTestApp("owner", "local", "block");
    const blockedRes = await blockedApp.app.inject({
      method: "POST",
      url: "/datasets/ds-1/snapshots/csv",
      payload: { csvText: "ticket_id,email\nTCK-1,secret@example.test\n" }
    });
    expect(blockedRes.statusCode).toBe(422);
    expect(blockedRes.json().error).toBe("pii_upload_blocked");

    const transformedApp = buildTestApp("owner", "local", "transform");
    const transformedRes = await transformedApp.app.inject({
      method: "POST",
      url: "/datasets/ds-1/snapshots/csv",
      payload: { csvText: "ticket_id\nTCK-1\n" }
    });
    expect(transformedRes.statusCode).toBe(201);
    expect(transformedApp.datasets.uploadCsvSnapshot).toHaveBeenCalledWith(
      "t-1",
      "ds-1",
      Buffer.from("ticket_id\nTCK-REDACTED\n", "utf8"),
      expect.any(Object)
    );

    const oversizedRes = await app.inject({
      method: "POST",
      url: "/datasets/ds-1/snapshots/csv",
      payload: { csvText: "x".repeat(2048) }
    });
    expect(oversizedRes.statusCode).toBe(413);
    expect(oversizedRes.json().error).toBe("artifact_too_large");
  });

  test("covers dataset listing/creation, multipart upload, pilot seed, releases, rollback, revoke, events, and output", async () => {
    const { app, datasets, applications } = buildTestApp("owner", "local");

    expect((await app.inject({ method: "GET", url: "/datasets" })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/datasets", payload: { name: "Tickets" } })).statusCode).toBe(201);

    const boundary = "----testboundary";
    const multipartBody = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="sourceSnapshotAt"',
      "",
      "2026-12-20T00:00:00Z",
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="tickets.csv"',
      "Content-Type: text/csv",
      "",
      "ticket_id\nTCK-1\n",
      `--${boundary}--`,
      ""
    ].join("\r\n");
    const mpRes = await app.inject({
      method: "POST",
      url: "/datasets/ds-1/snapshots/csv",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: multipartBody
    });
    expect(mpRes.statusCode).toBe(201);

    // Pilot seed (fresh)
    vi.mocked(applications.listApplications).mockResolvedValueOnce([]);
    vi.mocked(applications.createApplication).mockResolvedValueOnce(sampleAppRecord());
    const seedRes = await app.inject({ method: "POST", url: "/applications/pilot-seed" });
    expect(seedRes.statusCode).toBe(201);

    // Application detail 200 & 404
    expect((await app.inject({ method: "GET", url: "/applications/app-1" })).statusCode).toBe(200);
    vi.mocked(applications.getApplicationDetail).mockResolvedValueOnce(null);
    expect((await app.inject({ method: "GET", url: "/applications/missing" })).statusCode).toBe(404);

    // Draft release & submit
    const draftRes = await app.inject({
      method: "POST",
      url: "/applications/app-1/releases",
      payload: {
        sqlQuery: "SELECT ticket_id FROM tickets ORDER BY ticket_id",
        manifest: sampleReleaseRecord().manifest
      }
    });
    expect(draftRes.statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: "/applications/app-1/releases/rel-1/submit" })).statusCode).toBe(200);

    // Rollback & revoke mandate
    expect((await app.inject({ method: "POST", url: "/applications/app-1/releases/rel-1/rollback" })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/applications/app-1/revoke-mandate" })).statusCode).toBe(200);

    // Events (owner keeps attributes) & output 200
    vi.mocked(applications.listRunEvents).mockResolvedValueOnce([
      {
        eventId: "ev-1",
        tenantId: "t-1",
        runId: "run-1",
        attemptId: "att-1",
        traceId: "run-1",
        spanId: "ev-1",
        parentSpanId: null,
        eventType: "run.published",
        severity: "info",
        attributes: { rowCount: 3 },
        durationMs: 100,
        errorClass: null,
        occurredAt: "2026-12-20T00:00:00.000Z"
      }
    ]);
    const evOwner = await app.inject({ method: "GET", url: "/applications/app-1/runs/run-1/events" });
    expect(evOwner.statusCode).toBe(200);
    expect(evOwner.json().events[0].attributes).toEqual({ rowCount: 3 });

    vi.mocked(applications.getRunOutput).mockResolvedValueOnce({
      outputId: "out-1",
      tenantId: "t-1",
      applicationId: "app-1",
      releaseId: "rel-1",
      runId: "run-1",
      attemptId: "att-1",
      isCurrent: true,
      inputSnapshotIds: { tickets: "snap-1" },
      sourceSnapshotAt: "2026-12-20T00:00:00.000Z",
      referenceTime: "2026-12-20T00:00:00.000Z",
      executedAt: "2026-12-20T00:00:00.000Z",
      rowCount: 1,
      columns: [{ name: "ticket_id", type: "text" }],
      previewRows: [{ ticket_id: "TCK-1" }],
      outputStorageKey: "k",
      outputChecksumSha256: "h",
      publishedAt: "2026-12-20T00:00:00.000Z"
    });
    expect((await app.inject({ method: "GET", url: "/applications/app-1/runs/run-1/output" })).statusCode).toBe(200);

    // Member events strip attributes
    const memberApp = buildTestApp("member");
    vi.mocked(memberApp.applications.listRunEvents).mockResolvedValueOnce([
      {
        eventId: "ev-1",
        tenantId: "t-1",
        runId: "run-1",
        attemptId: null,
        traceId: "run-1",
        spanId: "ev-1",
        parentSpanId: null,
        eventType: "run.queued",
        severity: "info",
        attributes: { internal: "hidden" },
        durationMs: null,
        errorClass: null,
        occurredAt: "2026-12-20T00:00:00.000Z"
      }
    ]);
    const evMember = await memberApp.app.inject({ method: "GET", url: "/applications/app-1/runs/run-1/events" });
    expect(evMember.statusCode).toBe(200);
    expect(evMember.json().events[0].attributes).toEqual({});

    // Domain error mappings
    vi.mocked(applications.createDraftRelease).mockRejectedValueOnce(new ApplicationSqlValidationError("Bad SQL"));
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/applications/app-1/releases",
          payload: { sqlQuery: "SELECT 1", manifest: sampleReleaseRecord().manifest }
        })
      ).statusCode
    ).toBe(400);

    vi.mocked(datasets.uploadCsvSnapshot).mockRejectedValueOnce(new CsvValidationError("Bad CSV"));
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/datasets/ds-1/snapshots/csv",
          payload: { csvText: "ticket_id\nTCK-1\n" }
        })
      ).statusCode
    ).toBe(400);

    vi.mocked(datasets.uploadCsvSnapshot).mockRejectedValueOnce(new DatasetNotFoundError("Missing dataset"));
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/datasets/ds-1/snapshots/csv",
          payload: { csvText: "ticket_id\nTCK-1\n" }
        })
      ).statusCode
    ).toBe(404);
  });

  test("Phase 1B routes: from-session, test cases, erase-fixture, convert-to-test-case, and run-tests", async () => {
    const app = Fastify();
    app.decorateRequest("auth", null as never);
    app.addHook("onRequest", async (request) => {
      request.auth = {
        tenantId: "t-1",
        userId: "u-1",
        role: "owner",
        email: "owner@example.test",
        displayName: "Owner",
        session: { authSource: "local", familyId: "fam-1", securityVersion: 1 }
      } as never;
    });

    const tcRecord = {
      testCaseId: "tc-1",
      tenantId: "t-1",
      applicationId: "app-1",
      name: "Regression 1",
      description: "",
      status: "active" as const,
      sourceErrorReportId: "rep-1",
      fixtureId: "fix-1",
      fixtureStatus: "present" as const,
      referenceTime: "2026-12-20T12:00:00.000Z",
      timezone: "UTC",
      fixtureInputs: [{ alias: "tickets", format: "csv" as const, csvText: "ticket_id\nTCK-1\n" }],
      expectedColumns: [{ name: "ticket_id", type: "text" as const }],
      expectedRows: [{ ticket_id: "TCK-1" }],
      createdByUserId: "u-1",
      reviewedByUserId: "u-1",
      reviewedAt: "2026-12-20T12:00:00.000Z",
      createdAt: "2026-12-20T12:00:00.000Z",
      updatedAt: "2026-12-20T12:00:00.000Z"
    };

    const ast = {
      readOnly: true,
      ordered: true,
      deterministic: true,
      hasJoins: false,
      hasCtes: false,
      hasSubqueries: false,
      inputsUsed: ["tickets"],
      columnsByInput: { tickets: ["ticket_id"] },
      cteNames: [],
      projectedColumns: ["ticket_id"]
    };

    const applications = {
      createTestCase: vi.fn().mockResolvedValue(tcRecord),
      eraseTestFixture: vi.fn().mockResolvedValue({ ...tcRecord, status: "unavailable", fixtureStatus: "erased", fixtureInputs: [] }),
      convertErrorReportToTestCase: vi.fn().mockResolvedValue(tcRecord)
    } as unknown as ApplicationStore;

    const authoring = {
      authorFromSession: vi.fn().mockResolvedValue({
        previewOnly: true,
        sessionId: "sess-1",
        slug: "stale-open-tickets-168h",
        name: "Stale Open Tickets (168h)",
        description: "Authored",
        datasetId: null,
        datasetName: "Tickets",
        scheduleCron: "0 8 * * *",
        scheduleTimezone: "UTC",
        sqlQuery: sampleReleaseRecord().sqlQuery,
        manifest: sampleReleaseRecord().manifest,
        metricDefinition: "Stale",
        astAnalysis: ast,
        testCases: [],
        synthesisSource: "deterministic"
      })
    };

    const testRunner = {
      runReleaseTests: vi.fn().mockResolvedValue({
        release: sampleReleaseRecord(),
        results: [
          {
            resultId: "res-1",
            tenantId: "t-1",
            applicationId: "app-1",
            releaseId: "rel-1",
            testCaseId: "tc-1",
            revisionHash: "a".repeat(64),
            passed: true,
            actualRowCount: 1,
            actualRows: [{ ticket_id: "TCK-1" }],
            diffSummary: "Matched 1 expected row(s).",
            durationMs: 12,
            errorMessage: null,
            executedAt: "2026-12-20T12:00:00.000Z"
          }
        ]
      })
    };

    void app.register((instance) =>
      registerApplicationRoutes(instance, {
        db: { query: vi.fn().mockResolvedValue({ rows: [] }), connect: vi.fn() } as never,
        datasets: {} as DatasetStore,
        applications,
        authoring,
        testRunner,
        dataRoutes: new DataRouteControl({ authMode: "jwt", loginTypes: ["local"], ownerNotices: null }),
        config: createTestConfig()
      })
    );

    const previewRes = await app.inject({
      method: "POST",
      url: "/applications/from-session",
      payload: { sessionId: "sess-1", previewOnly: true }
    });
    expect(previewRes.statusCode).toBe(200);
    expect(previewRes.json().astAnalysis.readOnly).toBe(true);

    const tcRes = await app.inject({
      method: "POST",
      url: "/applications/app-1/test-cases",
      payload: {
        name: "Regression 1",
        referenceTime: "2026-12-20T12:00:00.000Z",
        fixtureInputs: [{ alias: "tickets", format: "csv", csvText: "ticket_id\nTCK-1\n" }],
        expectedColumns: [{ name: "ticket_id", type: "text" }],
        expectedRows: [{ ticket_id: "TCK-1" }]
      }
    });
    expect(tcRes.statusCode).toBe(201);

    const convRes = await app.inject({
      method: "POST",
      url: "/applications/app-1/error-reports/rep-1/convert-to-test-case",
      payload: {
        name: "Regression 1",
        referenceTime: "2026-12-20T12:00:00.000Z",
        fixtureInputs: [{ alias: "tickets", format: "csv", csvText: "ticket_id\nTCK-1\n" }],
        expectedColumns: [{ name: "ticket_id", type: "text" }],
        expectedRows: [{ ticket_id: "TCK-1" }]
      }
    });
    expect(convRes.statusCode).toBe(201);

    const runTestsRes = await app.inject({
      method: "POST",
      url: "/applications/app-1/releases/rel-1/run-tests",
      payload: {}
    });
    expect(runTestsRes.statusCode).toBe(200);
    expect(runTestsRes.json().results[0].passed).toBe(true);

    const eraseRes = await app.inject({
      method: "POST",
      url: "/applications/app-1/test-cases/tc-1/erase-fixture",
      payload: {}
    });
    expect(eraseRes.statusCode).toBe(200);
    expect(eraseRes.json().status).toBe("unavailable");
  });

  test("member cannot override manual run referenceTime or timezone (H8) and nested run mismatch returns 404 (M6)", async () => {
    const { app } = buildTestApp("member");
    const overrideRef = await app.inject({
      method: "POST",
      url: "/applications/app-1/runs",
      payload: { referenceTime: "2020-01-01T00:00:00Z" }
    });
    expect(overrideRef.statusCode).toBe(403);

    const mismatchedEvents = await app.inject({
      method: "GET",
      url: "/applications/app-1/runs/run-from-other-app/events"
    });
    expect(mismatchedEvents.statusCode).toBe(404);

    const mismatchedOutput = await app.inject({
      method: "GET",
      url: "/applications/app-1/runs/run-from-other-app/output"
    });
    expect(mismatchedOutput.statusCode).toBe(404);
  });

  test("manager cannot trigger manual run with future referenceTime (H12)", async () => {
    const { app } = buildTestApp("owner");
    const res = await app.inject({
      method: "POST",
      url: "/applications/app-1/runs",
      payload: { referenceTime: "2099-01-01T00:00:00Z" }
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("invalid_reference_time");
  });

  test("invalid schedule returns 400 domain error (L2)", async () => {
    const { app } = buildTestApp("owner");
    const res = await app.inject({
      method: "POST",
      url: "/applications",
      payload: { slug: "test-app", name: "Test App", scheduleCron: "not a cron", scheduleTimezone: "UTC" }
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("invalid_schedule");
  });

  test("restricted dataset detail, grant management, and proxy MCP sync routes enforce Fact 22 ownership", async () => {
    const app = Fastify();
    app.decorateRequest("auth", null as never);
    app.addHook("onRequest", async (request) => {
      request.auth = {
        tenantId: "t-1",
        userId: "u-admin",
        role: "admin",
        email: "admin@example.test",
        displayName: "Admin",
        session: { authSource: "local", familyId: "fam-1", securityVersion: 1 }
      } as never;
    });

    const restrictedDs = {
      datasetId: "ds-r",
      tenantId: "t-1",
      name: "Restricted CRM",
      description: "",
      sourceKind: "proxy_mcp" as const,
      sensitivity: "restricted" as const,
      sourceConfig: {
        serverId: "mcp-1",
        toolName: "tickets.list",
        cursorParam: "cursor",
        limitParam: "limit",
        pageSize: 50,
        idColumn: "id",
        deletedColumn: null,
        staticArguments: {},
        syncIntervalSeconds: 300
      },
      syncEnabled: true,
      syncIntervalSeconds: 300,
      lastCursor: null,
      lastSyncStatus: "idle" as const,
      syncConsecutiveFailures: 0,
      maxFreshnessSeconds: null,
      createdByUserId: "u-1",
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
      latestSnapshot: null
    };

    const datasets = {
      listDatasets: vi.fn().mockResolvedValue([]),
      getDataset: vi.fn().mockResolvedValue(restrictedDs),
      getDatasetDetail: vi.fn().mockRejectedValue(new DatasetAccessDeniedError("Restricted dataset access requires an explicit dataset grant.")),
      assertReadableDatasets: vi.fn().mockRejectedValue(new DatasetAccessDeniedError("Restricted dataset access requires an explicit dataset grant.")),
      isDatasetOwner: vi.fn().mockResolvedValue(false),
      upsertDatasetGrant: vi
        .fn()
        .mockRejectedValue(new DatasetAccessDeniedError("Restricted dataset data_owner grant required.")),
      deleteDatasetGrant: vi
        .fn()
        .mockRejectedValue(new DatasetAccessDeniedError("Restricted dataset data_owner grant required."))
    } as unknown as DatasetStore;

    const datasetIngestion = {
      syncProxyMcpDataset: vi.fn()
    } as unknown as Pick<DatasetIngestionService, "syncProxyMcpDataset">;

    await app.register((instance) =>
      registerApplicationRoutes(instance, {
        db: { query: vi.fn().mockResolvedValue({ rows: [] }), connect: vi.fn() } as never,
        datasets,
        datasetIngestion,
        applications: {
          getApplicationDetail: vi.fn().mockResolvedValue({
            application: sampleAppRecord(),
            activeRelease: sampleReleaseRecord("approved"),
            releases: [sampleReleaseRecord("approved")],
            currentOutput: null,
            recentRuns: [],
            errorReports: []
          })
        } as unknown as ApplicationStore,
        dataRoutes: new DataRouteControl({ authMode: "jwt", loginTypes: ["local"], ownerNotices: null }),
        config: createTestConfig({ ARTIFACT_MAX_UPLOAD_BYTES: 1024, E2B_API_KEY: "" })
      })
    );

    const detailDenied = await app.inject({ method: "GET", url: "/datasets/ds-r" });
    expect(detailDenied.statusCode).toBe(403);
    expect(detailDenied.json().error).toBe("restricted_dataset_access_denied");

    const appDenied = await app.inject({ method: "GET", url: "/applications/app-1" });
    expect(appDenied.statusCode).toBe(403);

    const grantDenied = await app.inject({
      method: "POST",
      url: "/datasets/ds-r/grants",
      payload: { userId: "u-admin", role: "reader" }
    });
    expect(grantDenied.statusCode).toBe(403);

    const syncDenied = await app.inject({ method: "POST", url: "/datasets/ds-r/sync" });
    expect(syncDenied.statusCode).toBe(403);
  });

  test("data owner manages dataset grants, syncs proxy MCP dataset, and maps domain error codes", async () => {
    const app = Fastify();
    app.decorateRequest("auth", null as never);
    app.addHook("onRequest", async (request) => {
      request.auth = {
        tenantId: "t-1",
        userId: "u-owner",
        role: "owner",
        email: "owner@example.test",
        displayName: "Owner",
        session: { authSource: "local", familyId: "fam-1", securityVersion: 1 }
      } as never;
    });

    const restrictedDs = {
      datasetId: "ds-r",
      tenantId: "t-1",
      name: "Restricted CRM",
      description: "",
      sourceKind: "proxy_mcp" as const,
      sensitivity: "restricted" as const,
      sourceConfig: {
        serverId: "mcp-1",
        toolName: "tickets.list",
        cursorParam: "cursor",
        limitParam: "limit",
        pageSize: 50,
        idColumn: "id",
        deletedColumn: null,
        staticArguments: {},
        syncIntervalSeconds: 300
      },
      syncEnabled: true,
      syncIntervalSeconds: 300,
      lastCursor: null,
      lastSyncStatus: "idle" as const,
      syncConsecutiveFailures: 0,
      maxFreshnessSeconds: null,
      createdByUserId: "u-owner",
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
      latestSnapshot: null
    };

    const datasets = {
      listDatasets: vi.fn().mockResolvedValue([restrictedDs]),
      getDataset: vi.fn().mockResolvedValue(restrictedDs),
      getDatasetDetail: vi.fn().mockResolvedValue({
        dataset: restrictedDs,
        snapshots: [],
        grants: [
          {
            tenantId: "t-1",
            datasetId: "ds-r",
            userId: "u-owner",
            role: "data_owner",
            grantedByUserId: "u-owner",
            createdAt: "2026-12-20T00:00:00.000Z",
            updatedAt: "2026-12-20T00:00:00.000Z"
          }
        ],
        syncRuns: []
      }),
      assertReadableDatasets: vi.fn().mockResolvedValue(undefined),
      isDatasetOwner: vi.fn().mockResolvedValue(true),
      upsertDatasetGrant: vi.fn().mockResolvedValue({
        tenantId: "t-1",
        datasetId: "ds-r",
        userId: "u-2",
        role: "reader",
        grantedByUserId: "u-owner",
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z"
      }),
      deleteDatasetGrant: vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    } as unknown as DatasetStore;

    const datasetIngestion = {
      syncProxyMcpDataset: vi
        .fn()
        .mockResolvedValueOnce({
          syncRun: {
            syncRunId: "sr-1",
            tenantId: "t-1",
            datasetId: "ds-r",
            sourceKind: "proxy_mcp",
            status: "succeeded",
            cursorBefore: null,
            cursorAfter: "c-1",
            rowsUpserted: 3,
            rowsDeleted: 0,
            snapshotId: null,
            piiSummary: null,
            errorCode: null,
            errorMessage: null,
            startedAt: "2026-12-20T00:00:00.000Z",
            finishedAt: "2026-12-20T00:00:01.000Z"
          },
          snapshot: null
        })
        .mockRejectedValueOnce(new DatasetIngestionError("source_revoked", "Revoked"))
        .mockRejectedValueOnce(new DatasetIngestionError("upstream_rpc_error", "Bad gateway"))
        .mockRejectedValueOnce(new DatasetValidationError("Sync already running"))
    } as unknown as Pick<DatasetIngestionService, "syncProxyMcpDataset">;

    await app.register((instance) =>
      registerApplicationRoutes(instance, {
        db: { query: vi.fn().mockResolvedValue({ rows: [] }), connect: vi.fn() } as never,
        datasets,
        datasetIngestion,
        applications: {} as ApplicationStore,
        dataRoutes: new DataRouteControl({ authMode: "jwt", loginTypes: ["local"], ownerNotices: null }),
        config: createTestConfig({ ARTIFACT_MAX_UPLOAD_BYTES: 1024, E2B_API_KEY: "" })
      })
    );

    const detailRes = await app.inject({ method: "GET", url: "/datasets/ds-r" });
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.json().grants).toHaveLength(1);

    const grantRes = await app.inject({
      method: "POST",
      url: "/datasets/ds-r/grants",
      payload: { userId: "u-2", role: "reader" }
    });
    expect(grantRes.statusCode).toBe(200);
    expect(grantRes.json().userId).toBe("u-2");

    const delOk = await app.inject({ method: "DELETE", url: "/datasets/ds-r/grants/u-2" });
    expect(delOk.statusCode).toBe(200);
    expect(delOk.json().deleted).toBe(true);

    const delMiss = await app.inject({ method: "DELETE", url: "/datasets/ds-r/grants/u-2" });
    expect(delMiss.statusCode).toBe(404);

    const syncOk = await app.inject({ method: "POST", url: "/datasets/ds-r/sync" });
    expect(syncOk.statusCode).toBe(200);
    expect(syncOk.json().syncRun.status).toBe("succeeded");

    expect((await app.inject({ method: "POST", url: "/datasets/ds-r/sync" })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/datasets/ds-r/sync" })).statusCode).toBe(502);
    expect((await app.inject({ method: "POST", url: "/datasets/ds-r/sync" })).statusCode).toBe(400);
  });

  test("only managers and data owners read a dataset's connector settings", async () => {
    const dataset = {
      datasetId: "ds-1", tenantId: "t-1", name: "CRM", description: "", sourceKind: "proxy_mcp", sensitivity: "standard",
      sourceConfig: {
        serverId: "mcp-1", toolName: "tickets.list", cursorParam: "cursor", limitParam: "limit", pageSize: 50, idColumn: "id",
        deletedColumn: null, staticArguments: { account: "internal-42" }, syncIntervalSeconds: 300
      },
      lastCursor: "cursor-internal", maxFreshnessSeconds: null, createdByUserId: null,
      createdAt: "2026-12-20T00:00:00.000Z", updatedAt: "2026-12-20T00:00:00.000Z", latestSnapshot: null
    };
    const syncRun = {
      syncRunId: "sr-1", tenantId: "t-1", datasetId: "ds-1", sourceKind: "proxy_mcp", status: "succeeded",
      cursorBefore: null, cursorAfter: "cursor-internal", rowsUpserted: 0, rowsDeleted: 0, snapshotId: null,
      errorCode: null, errorMessage: null, startedAt: "2026-12-20T00:00:00.000Z", finishedAt: null
    };
    const read = async (role: "owner" | "member", grants: unknown[] = []) => {
      const { app, datasets } = buildTestApp(role, "local");
      vi.mocked(datasets.listDatasets).mockResolvedValue([dataset] as never);
      (datasets as unknown as Record<string, unknown>).getDatasetDetail = vi.fn()
        .mockImplementation(async (_t, _d, viewer: { userId: string }) => ({
          dataset, snapshots: [], syncRuns: [syncRun],
          grants: grants.map((g) => ({ ...(g as object), userId: viewer.userId }))
        }));
      return {
        list: (await app.inject({ method: "GET", url: "/datasets" })).body,
        detail: (await app.inject({ method: "GET", url: "/datasets/ds-1" })).body
      };
    };
    const dataOwner = {
      tenantId: "t-1", datasetId: "ds-1", role: "data_owner", grantedByUserId: null,
      createdAt: "2026-12-20T00:00:00.000Z", updatedAt: "2026-12-20T00:00:00.000Z"
    };

    const member = await read("member");
    expect(member.list).toContain('"name":"CRM"');
    expect(member.list + member.detail).not.toContain("internal");
    const manager = await read("owner");
    expect(manager.list).toContain("internal-42");
    expect(manager.detail).toContain("cursor-internal");
    expect((await read("member", [dataOwner])).detail).toContain("internal-42");
  });

  test("guards pilot-seed (H2, L1), release submit (H3), test runner fixtures (H3), PII HTTP error masking (M4), and run events (M3)", async () => {
    const { app, datasets, applications, piiProtection } = buildTestApp("owner", "local");
    (datasets as unknown as { getDatasetDetail: ReturnType<typeof vi.fn> }).getDatasetDetail = vi.fn().mockResolvedValue(null);
    const restrictedDraft = {
      ...sampleReleaseRecord("draft"),
      releaseId: "rel-draft-r",
      version: 2,
      manifest: {
        ...sampleReleaseRecord("draft").manifest,
        inputs: [{ alias: "tickets", datasetId: "ds-restricted", requiredColumns: ["ticket_id"] }]
      }
    };
    const stdRun = {
      runId: "run-std",
      tenantId: "t-1",
      applicationId: "app-1",
      releaseId: "rel-1",
      mandateVersion: 1,
      triggerKind: "manual" as const,
      humanPresence: true,
      initiatedByUserId: "u-1",
      referenceTime: "2026-12-20T00:00:00.000Z",
      timezone: "UTC",
      status: "succeeded" as const,
      attemptCount: 1,
      maxAttempts: 3,
      currentAttemptId: "att-1",
      winningAttemptId: "att-1",
      sourceSnapshotAt: "2026-12-20T00:00:00.000Z",
      startedAt: "2026-12-20T00:00:00.000Z",
      finishedAt: "2026-12-20T00:00:01.000Z",
      publishedAt: "2026-12-20T00:00:01.000Z",
      errorCode: null,
      errorMessage: null,
      createdAt: "2026-12-20T00:00:00.000Z"
    };

    (datasets as unknown as { assertReadableDatasets: ReturnType<typeof vi.fn> }).assertReadableDatasets = vi
      .fn()
      .mockImplementation(async (_t: string, ids: string[]) => {
        if (ids.includes("ds-restricted")) {
          throw new DatasetAccessDeniedError("Restricted dataset access denied.");
        }
      });
    (datasets.listDatasets as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        datasetId: "ds-pilot",
        tenantId: "t-1",
        name: "Pilot Tickets (CSV)",
        description: "",
        sourceKind: "csv_upload",
        sensitivity: "restricted",
        sourceConfig: null,
        syncEnabled: false,
        syncIntervalSeconds: null,
        lastCursor: null,
        lastSyncStatus: "idle",
        syncConsecutiveFailures: 0,
        maxFreshnessSeconds: null,
        createdByUserId: "u-owner2",
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
        latestSnapshot: {
          snapshotId: "snap-p",
          tenantId: "t-1",
          datasetId: "ds-pilot",
          version: 1,
          storageBackend: "local",
          storageKey: "k",
          sourceFormat: "csv",
          qualityTier: "silver",
          piiSummary: null,
          syncRunId: null,
          checksumSha256: "a".repeat(64),
          rowCount: 1,
          fileSizeBytes: 10,
          schema: [
            { name: "ticket_id", type: "text" },
            { name: "title", type: "text" },
            { name: "status", type: "text" },
            { name: "assignee", type: "text" },
            { name: "updated_at", type: "timestamp" },
            { name: "hours_since_update", type: "integer" }
          ],
          sourceSnapshotAt: "2026-12-20T00:00:00.000Z",
          uploadedByUserId: "u-owner2",
          createdAt: "2026-12-20T00:00:00.000Z"
        }
      }
    ]);
    (applications.getApplicationDetail as ReturnType<typeof vi.fn>).mockResolvedValue({
      application: sampleAppRecord(),
      activeRelease: sampleReleaseRecord("approved"),
      releases: [sampleReleaseRecord("approved"), restrictedDraft],
      currentOutput: null,
      recentRuns: [stdRun],
      errorReports: [],
      testCases: [],
      testResults: []
    });
    (applications.getRun as ReturnType<typeof vi.fn>).mockResolvedValue(stdRun);
    (applications.listRunEvents as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        eventId: "ev-1",
        tenantId: "t-1",
        runId: "run-std",
        attemptId: "att-1",
        traceId: "run-std",
        spanId: "ev-1",
        parentSpanId: null,
        eventType: "run.published",
        severity: "info",
        attributes: { rowCount: 1 },
        durationMs: 10,
        errorClass: null,
        occurredAt: "2026-12-20T00:00:00.000Z"
      }
    ]);
    (applications.submitReleaseForApproval as ReturnType<typeof vi.fn>).mockRejectedValue(
      new DatasetAccessDeniedError("Restricted dataset grant required to submit release.")
    );

    (datasets as unknown as { assertReadableDatasets: ReturnType<typeof vi.fn> }).assertReadableDatasets = vi
      .fn()
      .mockImplementation(async (_t: string, ids: string[]) => {
        if (ids.includes("ds-restricted") || ids.includes("ds-pilot")) {
          throw new DatasetAccessDeniedError("Restricted dataset access denied.");
        }
      });
    const pilotDatasetDeny = await app.inject({ method: "POST", url: "/applications/pilot-seed" });
    expect(pilotDatasetDeny.statusCode).toBe(403);
    expect(pilotDatasetDeny.json().error).toBe("restricted_dataset_access_denied");

    // Existing pilot application reuse denial (distinct from dataset reuse denial)
    (datasets.listDatasets as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (applications.getApplicationDetail as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      application: sampleAppRecord(),
      activeRelease: sampleReleaseRecord("approved"),
      releases: [{ ...sampleReleaseRecord("approved"), manifest: { ...sampleReleaseRecord("approved").manifest, inputs: [{ alias: "t", datasetId: "ds-restricted", requiredColumns: ["ticket_id"] }] } }],
      currentOutput: null,
      recentRuns: [],
      errorReports: [],
      testCases: [],
      testResults: []
    });
    const pilotAppDeny = await app.inject({ method: "POST", url: "/applications/pilot-seed" });
    expect(pilotAppDeny.statusCode).toBe(403);

    // PiiProtectionServiceError raw provider diagnostics are never exposed over HTTP (M4)
    const { PiiProtectionServiceError } = await import("../services/pii/pii-protection-service.js");
    piiProtection.evaluateText.mockRejectedValueOnce(
      new PiiProtectionServiceError("pii_provider_unavailable", "secret Ollama stack: http://10.0.0.9:11434 token=abc")
    );
    const maskedPii = await app.inject({
      method: "POST",
      url: "/datasets/ds-1/snapshots/csv",
      payload: { csvText: "ticket_id\nTCK-1\n" }
    });
    expect(maskedPii.statusCode).toBe(503);
    expect(maskedPii.json().message).not.toContain("10.0.0.9");
    expect(maskedPii.json().message).not.toContain("Ollama");

    const submitDeny = await app.inject({ method: "POST", url: "/applications/app-1/releases/rel-draft-r/submit" });
    expect(submitDeny.statusCode).toBe(403);
    expect(submitDeny.json().error).toBe("restricted_dataset_access_denied");

    const eventsOk = await app.inject({ method: "GET", url: "/applications/app-1/runs/run-std/events" });
    expect(eventsOk.statusCode).toBe(200);
    expect(eventsOk.json().events).toHaveLength(1);

    // Member GET /applications/:id is NOT blocked by an unrelated restricted draft release
    const memberApp = buildTestApp("member", "local");
    (memberApp.datasets as unknown as { assertReadableDatasets: ReturnType<typeof vi.fn> }).assertReadableDatasets = vi
      .fn()
      .mockImplementation(async (_t: string, ids: string[]) => {
        if (ids.includes("ds-restricted")) {
          throw new DatasetAccessDeniedError("Restricted dataset access denied.");
        }
      });
    (memberApp.applications.getApplicationDetail as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      application: sampleAppRecord(),
      activeRelease: sampleReleaseRecord("approved"),
      releases: [sampleReleaseRecord("approved")],
      currentOutput: null,
      recentRuns: [],
      errorReports: [],
      testCases: [],
      testResults: []
    });
    const memberDetailRes = await memberApp.app.inject({ method: "GET", url: "/applications/app-1" });
    expect(memberDetailRes.statusCode).toBe(200);
  });
});
