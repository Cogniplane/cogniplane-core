import { Buffer } from "node:buffer";
import { Readable } from "node:stream";
import { describe, expect, test, vi } from "vitest";

import { ApplicationAuthoringService } from "./application-authoring.js";
import { ApplicationExecutorError, type ApplicationExecutor } from "./application-executor.js";
import {
  APPLICATION_ENGINE_VERSION,
  APPLICATION_TEMPLATE_VERSION,
  buildPilotManifest,
  computeReleaseHash,
  PILOT_METRIC_DEFINITION,
  PILOT_STALE_TICKETS_SQL
} from "./application-sql.js";
import { ApplicationTestRunner } from "./application-test-runner.js";
import { ApplicationDomainError } from "./application-store.js";
import type { UtilityLlmClient } from "../utility-llm-client.js";

const TENANT_ID = "t-1";
const USER_ID = "u-1";
const SESSION_ID = "sess-1";
const DS_ID = "ds-1";
const NOW = "2026-12-20T12:00:00.000Z";

describe("ApplicationAuthoringService (Turn this into an application)", () => {
  function makeBaseDeps(opts: {
    sessionExists?: boolean;
    sessionStatus?: "active" | "archived" | "deleted";
    projectId?: string | null;
    sessionName?: string;
    messages?: Array<{ role: "user" | "assistant"; content: string }>;
    csvArtifact?: string;
    utilityText?: string | null;
    spendingLimited?: boolean;
  } = {}) {
    const datasets = {
      listDatasets: vi.fn().mockResolvedValue([]),
      createDataset: vi.fn().mockResolvedValue({
        datasetId: DS_ID,
        tenantId: TENANT_ID,
        name: "Tickets (Chat Authoring CSV)",
        description: "",
        sourceKind: "csv_upload",
        maxFreshnessSeconds: 604800,
        createdByUserId: USER_ID,
        createdAt: NOW,
        updatedAt: NOW,
        latestSnapshot: null
      }),
      uploadCsvSnapshot: vi.fn().mockResolvedValue({
        snapshotId: "snap-1",
        tenantId: TENANT_ID,
        datasetId: DS_ID,
        version: 1,
        storageBackend: "local",
        storageKey: "k",
        sourceFormat: "csv",
        checksumSha256: "h",
        rowCount: 2,
        fileSizeBytes: 50,
        schema: [{ name: "ticket_id", type: "text" }],
        sourceSnapshotAt: NOW,
        uploadedByUserId: USER_ID,
        createdAt: NOW
      })
    };

    const applications = {
      assertExecutorConfigured: vi.fn(),
      createApplication: vi.fn().mockResolvedValue({
        applicationId: "app-new",
        tenantId: TENANT_ID,
        slug: "stale-open-tickets-168h",
        name: "Stale Open Tickets (168h)",
        description: "Authored from chat",
        status: "active",
        mandateVersion: 1,
        activeReleaseId: null,
        scheduleCron: "0 8 * * *",
        scheduleTimezone: "UTC",
        nextRunAt: null,
        maxExecutorMsPerDay: null,
        createdByUserId: USER_ID,
        createdAt: NOW,
        updatedAt: NOW
      }),
      createDraftRelease: vi.fn().mockImplementation(async (_t, appId, input) => ({
        releaseId: "rel-new",
        tenantId: TENANT_ID,
        applicationId: appId,
        version: 1,
        status: "draft",
        revisionHash: "a".repeat(64),
        mandateVersion: 1,
        sqlQuery: input.sqlQuery,
        manifest: input.manifest,
        metricDefinition: input.metricDefinition ?? "",
        engineVersion: APPLICATION_ENGINE_VERSION,
        templateVersion: APPLICATION_TEMPLATE_VERSION,
        createdByUserId: USER_ID,
        submittedByUserId: null,
        submittedAt: null,
        approvedByUserId: null,
        approvedByRole: null,
        approvedAt: null,
        approvalNote: null,
        createdAt: NOW
      })),
      submitReleaseForApproval: vi.fn().mockImplementation(async (_t, appId, relId) => ({
        releaseId: relId,
        tenantId: TENANT_ID,
        applicationId: appId,
        version: 1,
        status: "pending_approval",
        revisionHash: "a".repeat(64),
        mandateVersion: 1,
        sqlQuery: PILOT_STALE_TICKETS_SQL,
        manifest: buildPilotManifest(DS_ID),
        metricDefinition: PILOT_METRIC_DEFINITION,
        engineVersion: APPLICATION_ENGINE_VERSION,
        templateVersion: APPLICATION_TEMPLATE_VERSION,
        createdByUserId: USER_ID,
        submittedByUserId: USER_ID,
        submittedAt: NOW,
        approvedByUserId: null,
        approvedByRole: null,
        approvedAt: null,
        approvalNote: null,
        createdAt: NOW
      })),
      createTestCase: vi.fn().mockImplementation(async (_t, appId, input) => ({
        testCaseId: `tc-${Math.random().toString(36).slice(2, 7)}`,
        tenantId: TENANT_ID,
        applicationId: appId,
        name: input.name,
        description: input.description ?? "",
        status: "active",
        sourceErrorReportId: null,
        fixtureId: "fix-1",
        fixtureStatus: "present",
        referenceTime: input.referenceTime.toISOString(),
        timezone: input.timezone ?? "UTC",
        fixtureInputs: input.fixtureInputs,
        expectedColumns: input.expectedColumns,
        expectedRows: input.expectedRows,
        createdByUserId: USER_ID,
        reviewedByUserId: USER_ID,
        reviewedAt: NOW,
        createdAt: NOW,
        updatedAt: NOW
      }))
    };

    const utilityClient =
      opts.utilityText !== undefined
        ? ({
            completeText: vi.fn().mockResolvedValue(
              opts.utilityText === null
                ? null
                : { text: opts.utilityText, tokenUsage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0, totalTokens: 20 }, modelName: "u" }
            )
          } as unknown as UtilityLlmClient)
        : null;

    const service = new ApplicationAuthoringService({
      sessions: {
        getReadable: vi.fn().mockResolvedValue(
          opts.sessionExists === false
            ? null
            : {
                sessionId: SESSION_ID,
                sessionName: opts.sessionName ?? "Stale open tickets 168h",
                status: opts.sessionStatus ?? "active",
                projectId: opts.projectId ?? null
              }
        )
      } as never,
      messages: {
        listBySession: vi.fn().mockResolvedValue({
          messages: (opts.messages ?? [{ role: "user", content: "Report open tickets not updated for 168 hours." }]).map((m) => ({
            ...m,
            toolResults: []
          })),
          hasMore: false
        })
      } as never,
      artifacts: {
        listBySession: vi.fn().mockResolvedValue(
          opts.csvArtifact
            ? [
                {
                  artifactId: "art-1",
                  artifactName: "tickets.csv",
                  mimeType: "text/csv",
                  storageKey: "k-csv",
                  fileSizeBytes: Buffer.byteLength(opts.csvArtifact),
                  status: "ready",
                  detail: {},
                  createdAt: NOW
                }
              ]
            : []
        )
      } as never,
      artifactStorage: {
        openReadStream: vi.fn().mockResolvedValue({
          stream: Readable.from(Buffer.from(opts.csvArtifact ?? "", "utf8"))
        })
      } as never,
      datasets: datasets as never,
      applications: applications as never,
      modelSpending: opts.spendingLimited !== undefined ? { hasLimit: vi.fn().mockResolvedValue(opts.spendingLimited) } : undefined,
      utilityClient
    });

    return { service, datasets, applications };
  }

  test("missing execution capacity leaves no dataset after chat authoring", async () => {
    const { service, datasets, applications } = makeBaseDeps();
    applications.assertExecutorConfigured.mockImplementation(() => {
      throw new ApplicationDomainError(503, "executor_not_configured", "Executor unavailable.");
    });
    await expect(service.authorFromSession(TENANT_ID, USER_ID, {
      sessionId: SESSION_ID, scheduleTimezone: "UTC", submitForApproval: false, previewOnly: false
    })).rejects.toMatchObject({ code: "executor_not_configured" });
    expect(datasets.createDataset).not.toHaveBeenCalled();
    expect(applications.createApplication).not.toHaveBeenCalled();
  });

  test("previews and creates pilot-equivalent application, draft release, and 3 test cases deterministically", async () => {
    const { service, datasets, applications } = makeBaseDeps();

    const preview = await service.authorFromSession(TENANT_ID, USER_ID, {
      sessionId: SESSION_ID,
      scheduleTimezone: "UTC",
      submitForApproval: false,
      previewOnly: true
    });
    expect(preview.previewOnly).toBe(true);
    if (!preview.previewOnly) throw new Error("expected preview");
    expect(preview.synthesisSource).toBe("deterministic");
    expect(preview.sqlQuery).toBe(PILOT_STALE_TICKETS_SQL);
    expect(preview.astAnalysis.readOnly).toBe(true);
    expect(preview.testCases).toHaveLength(3);

    const created = await service.authorFromSession(TENANT_ID, USER_ID, {
      sessionId: SESSION_ID,
      scheduleTimezone: "UTC",
      submitForApproval: true,
      previewOnly: false
    }, 7);
    expect(created.previewOnly).toBe(false);
    if (created.previewOnly) throw new Error("expected created");
    expect(datasets.createDataset).toHaveBeenCalledTimes(1);
    expect(datasets.uploadCsvSnapshot).toHaveBeenCalledTimes(0);
    expect(applications.createApplication).toHaveBeenCalledTimes(1);
    expect(applications.createDraftRelease).toHaveBeenCalledTimes(1);
    expect(applications.submitReleaseForApproval).toHaveBeenCalledTimes(1);
    expect(applications.createTestCase).toHaveBeenCalledTimes(3);
    expect(applications.createTestCase).toHaveBeenCalledWith(
      TENANT_ID, expect.any(String), expect.any(Object), USER_ID, { userId: USER_ID, role: "member", securityVersion: 7 }
    );
  });

  test("uses UtilityLlmClient when valid AST JSON is returned and falls back when LLM emits invalid SQL", async () => {
    const validLlmJson = JSON.stringify({
      name: "LLM Ticket Report",
      slug: "llm-ticket-report",
      description: "Generated via utility LLM",
      scheduleCron: "0 9 * * *",
      sqlQuery: "SELECT ticket_id FROM tickets ORDER BY ticket_id ASC",
      manifest: {
        ...buildPilotManifest("pending-dataset"),
        outputColumns: [{ name: "ticket_id", type: "text" }]
      },
      metricDefinition: "Ticket list",
      testCases: [
        {
          name: "LLM TC",
          description: "",
          referenceTime: NOW,
          timezone: "UTC",
          fixtureInputs: [{ alias: "tickets", format: "csv", csvText: "ticket_id\nTCK-1\n" }],
          expectedColumns: [{ name: "ticket_id", type: "text" }],
          expectedRows: [{ ticket_id: "TCK-1" }]
        }
      ]
    });

    const llmOk = makeBaseDeps({ utilityText: validLlmJson });
    const previewLlm = await llmOk.service.authorFromSession(TENANT_ID, USER_ID, {
      sessionId: SESSION_ID,
      scheduleTimezone: "UTC",
      submitForApproval: false,
      previewOnly: true
    });
    expect(previewLlm.previewOnly).toBe(true);
    if (!previewLlm.previewOnly) throw new Error("expected preview");
    expect(previewLlm.synthesisSource).toBe("llm");
    expect(previewLlm.name).toBe("LLM Ticket Report");

    // Invalid SQL from LLM (wildcard SELECT *) triggers deterministic fallback
    const badLlmJson = JSON.stringify({
      name: "Bad",
      slug: "bad-app",
      sqlQuery: "SELECT * FROM tickets ORDER BY ticket_id",
      manifest: buildPilotManifest("pending-dataset"),
      metricDefinition: "Bad",
      testCases: [
        {
          name: "TC",
          referenceTime: NOW,
          timezone: "UTC",
          fixtureInputs: [{ alias: "tickets", format: "csv", csvText: "ticket_id\nTCK-1\n" }],
          expectedColumns: [{ name: "ticket_id", type: "text" }],
          expectedRows: []
        }
      ]
    });
    const fallback = makeBaseDeps({ utilityText: badLlmJson });
    const previewFallback = await fallback.service.authorFromSession(TENANT_ID, USER_ID, {
      sessionId: SESSION_ID,
      scheduleTimezone: "UTC",
      submitForApproval: false,
      previewOnly: true
    });
    expect(previewFallback.synthesisSource).toBe("deterministic");
  });

  test("returns 404 when session is missing or unreadable and extracts generic CSV artifact schema", async () => {
    const missing = makeBaseDeps({ sessionExists: false });
    await expect(
      missing.service.authorFromSession(TENANT_ID, USER_ID, {
        sessionId: SESSION_ID,
        scheduleTimezone: "UTC",
        submitForApproval: false,
        previewOnly: true
      })
    ).rejects.toMatchObject({ statusCode: 404, code: "session_not_found" });

    const generic = makeBaseDeps({
      sessionName: "Sales summary",
      messages: [{ role: "user", content: "Summarize monthly sales revenue." }],
      csvArtifact: "order_id,amount\nORD-SECRET-1,42\n"
    });
    const preview = await generic.service.authorFromSession(TENANT_ID, USER_ID, {
      sessionId: SESSION_ID,
      scheduleTimezone: "UTC",
      submitForApproval: false,
      previewOnly: true
    });
    expect(preview.astAnalysis.columnsByInput.dataset_input).toEqual(["amount", "order_id"]);
    // H2/M6: fixture uses synthetic rows (never copying raw CSV rows) and matching expectedRows
    expect(preview.testCases[0]?.fixtureInputs[0]?.csvText).not.toContain("ORD-SECRET-1");
    expect(preview.testCases[0]?.expectedRows).toHaveLength(1);

    // L1: archived personal sessions cannot be browsed or authored from
    const archivedPersonal = makeBaseDeps({ sessionStatus: "archived", projectId: null });
    await expect(
      archivedPersonal.service.authorFromSession(TENANT_ID, USER_ID, {
        sessionId: SESSION_ID,
        scheduleTimezone: "UTC",
        submitForApproval: false,
        previewOnly: true
      })
    ).rejects.toMatchObject({ statusCode: 404, code: "session_not_found" });

    // A credential in a chat SQL block is not kept.
    const credential = "sk-live-" + "abcdefgh".repeat(4);
    const redacted = await makeBaseDeps({
      sessionName: "Sales summary",
      messages: [
        {
          role: "assistant",
          content: `\`\`\`sql\nSELECT '${credential}' AS order_id, amount FROM dataset_input ORDER BY order_id ASC\n\`\`\``
        }
      ],
      csvArtifact: "order_id,amount\nORD-1,42\n"
    }).service.authorFromSession(TENANT_ID, USER_ID, {
      sessionId: SESSION_ID,
      scheduleTimezone: "UTC",
      submitForApproval: false,
      previewOnly: true
    });
    if (!redacted.previewOnly) throw new Error("expected preview");
    expect(redacted.sqlQuery).toMatch(/redacted/i);
    expect(redacted.sqlQuery).not.toContain(credential);
  });
});

describe("ApplicationTestRunner", () => {
  const manifest = buildPilotManifest(DS_ID);
  const release = {
    releaseId: "rel-1",
    tenantId: TENANT_ID,
    applicationId: "app-1",
    version: 1,
    status: "pending_approval" as const,
    revisionHash: computeReleaseHash({
      sqlQuery: PILOT_STALE_TICKETS_SQL,
      manifest,
      metricDefinition: PILOT_METRIC_DEFINITION,
      mandateVersion: 1,
      engineVersion: APPLICATION_ENGINE_VERSION,
      templateVersion: APPLICATION_TEMPLATE_VERSION
    }),
    mandateVersion: 1,
    sqlQuery: PILOT_STALE_TICKETS_SQL,
    manifest,
    metricDefinition: PILOT_METRIC_DEFINITION,
    engineVersion: APPLICATION_ENGINE_VERSION,
    templateVersion: APPLICATION_TEMPLATE_VERSION,
    createdByUserId: USER_ID,
    submittedByUserId: USER_ID,
    submittedAt: NOW,
    approvedByUserId: null,
    approvedByRole: null,
    approvedAt: null,
    approvalNote: null,
    createdAt: NOW
  };

  const testCase = {
    testCaseId: "tc-1",
    tenantId: TENANT_ID,
    applicationId: "app-1",
    name: "Stale check",
    description: "",
    status: "active" as const,
    sourceErrorReportId: null,
    fixtureId: "fix-1",
    fixtureStatus: "present" as const,
    referenceTime: NOW,
    timezone: "UTC",
    fixtureInputs: [
      {
        alias: "tickets",
        format: "csv" as const,
        csvText: "ticket_id,title,status,assignee,updated_at\nTCK-1,Old,open,a@b.c,2026-12-10T00:00:00.000Z\n"
      }
    ],
    expectedColumns: manifest.outputColumns,
    expectedRows: [
      {
        ticket_id: "TCK-1",
        title: "Old",
        status: "open",
        assignee: "a@b.c",
        updated_at: "2026-12-10T00:00:00.000Z",
        hours_since_update: 252
      }
    ],
    createdByUserId: USER_ID,
    reviewedByUserId: USER_ID,
    reviewedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW
  };

  test("records pass, row mismatch fail, and 503 when E2B_API_KEY is unconfigured", async () => {
    const applications = {
      getRelease: vi.fn().mockResolvedValue(release),
      listTestCases: vi.fn().mockResolvedValue([testCase]),
      reserveTestCaseExecution: vi.fn().mockResolvedValue({ executionId: "exec-1" }),
      recordTestResult: vi.fn().mockImplementation(async (_t, input) => ({
        resultId: "res-1",
        tenantId: TENANT_ID,
        ...input,
        errorMessage: input.errorMessage ?? null,
        executedAt: NOW
      }))
    };

    const passingExecutor: ApplicationExecutor = {
      engineVersion: APPLICATION_ENGINE_VERSION,
      templateVersion: APPLICATION_TEMPLATE_VERSION,
      executeDuckDb: vi.fn().mockResolvedValue({
        sandboxId: null,
        columns: manifest.outputColumns,
        rows: testCase.expectedRows,
        totalRowCount: 1,
        executorStartMs: 10,
        executorDurationMs: 20,
        inputBytes: 80,
        outputBytes: 120,
        estimatedCostMicrousd: 1
      })
    };

    const requireHealthy = vi.fn().mockRejectedValue(new ApplicationDomainError(503, "executor_unavailable", "Unavailable"));
    const unconfigured = new ApplicationTestRunner({
      applications, executor: { ...passingExecutor, templateVersion: "missing" },
      capacity: { configured: [], requireHealthy }
    });
    await expect(unconfigured.runReleaseTests(TENANT_ID, "app-1", "rel-1", USER_ID))
      .rejects.toMatchObject({ statusCode: 503, code: "executor_not_configured" });
    expect(requireHealthy).not.toHaveBeenCalled();

    const unavailable = new ApplicationTestRunner({
      applications, executor: passingExecutor,
      capacity: { configured: ["e2b_duckdb"], requireHealthy }
    });
    await expect(unavailable.runReleaseTests(TENANT_ID, "app-1", "rel-1", USER_ID))
      .rejects.toMatchObject({ statusCode: 503, code: "executor_unavailable" });
    expect(applications.reserveTestCaseExecution).not.toHaveBeenCalled();
    expect(applications.recordTestResult).not.toHaveBeenCalled();
    expect(passingExecutor.executeDuckDb).not.toHaveBeenCalled();

    const completeTestExecution = vi.fn();
    const startupFailure = new ApplicationTestRunner({
      applications: { ...applications, completeTestExecution },
      executor: {
        ...passingExecutor,
        executeDuckDb: vi.fn().mockRejectedValue(new ApplicationExecutorError("executor_unavailable", "Private detail"))
      }
    });
    await expect(startupFailure.runReleaseTests(TENANT_ID, "app-1", "rel-1", USER_ID)).rejects.toMatchObject({
      code: "executor_unavailable", statusCode: 503, message: "The report executor is unavailable. Try again later."
    });
    expect(completeTestExecution).toHaveBeenCalledWith(TENANT_ID, "exec-1", "failed", 0);
    expect(applications.recordTestResult).not.toHaveBeenCalled();

    const runner = new ApplicationTestRunner({ applications, executor: passingExecutor });
    const passRes = await runner.runReleaseTests(TENANT_ID, "app-1", "rel-1", USER_ID);
    expect(passRes.results[0]?.passed).toBe(true);

    applications.listTestCases.mockResolvedValueOnce([{
      ...testCase, expectedRows:[{...testCase.expectedRows[0], updated_at:"2026-02-29"}]
    }]);
    vi.mocked(passingExecutor.executeDuckDb).mockResolvedValueOnce({
      sandboxId:null,columns:manifest.outputColumns,
      rows:[{...testCase.expectedRows[0],updated_at:"2026-03-01"}],
      totalRowCount:1,executorStartMs:10,executorDurationMs:20,inputBytes:80,outputBytes:120,estimatedCostMicrousd:1
    });
    const rollover = await runner.runReleaseTests(TENANT_ID,"app-1","rel-1",USER_ID);
    expect(rollover.results[0]).toMatchObject({passed:false,diffSummary:"Invalid timestamp in the synthetic test."});

    applications.listTestCases.mockResolvedValueOnce([{
      ...testCase, fixtureInputs: [{ ...testCase.fixtureInputs[0]!, csvText: testCase.fixtureInputs[0]!.csvText.replace("assignee", "Assignee") }]
    }]);
    const callsBefore = vi.mocked(passingExecutor.executeDuckDb).mock.calls.length;
    const missing = await runner.runReleaseTests(TENANT_ID, "app-1", "rel-1", USER_ID);
    expect(missing.results[0]).toMatchObject({ passed: false, diffSummary: expect.stringContaining("missing required columns") });
    expect(passingExecutor.executeDuckDb).toHaveBeenCalledTimes(callsBefore);

    const mismatchExecutor: ApplicationExecutor = {
      ...passingExecutor,
      executeDuckDb: vi.fn().mockResolvedValue({
        sandboxId: null,
        columns: manifest.outputColumns,
        rows: [],
        totalRowCount: 0,
        executorStartMs: 10,
        executorDurationMs: 20,
        inputBytes: 80,
        outputBytes: 10,
        estimatedCostMicrousd: 1
      })
    };
    const failRes = await new ApplicationTestRunner({ applications, executor: mismatchExecutor }).runReleaseTests(
      TENANT_ID,
      "app-1",
      "rel-1",
      USER_ID
    );
    expect(failRes.results[0]?.passed).toBe(false);
    expect(failRes.results[0]?.diffSummary).toContain("Expected 1 row(s), got 0 row(s)");

    const unconfiguredExecutor: ApplicationExecutor = {
      ...passingExecutor,
      executeDuckDb: vi.fn().mockRejectedValue(new ApplicationExecutorError("executor_not_configured", "No E2B key"))
    };
    await expect(
      new ApplicationTestRunner({ applications, executor: unconfiguredExecutor }).runReleaseTests(
        TENANT_ID,
        "app-1",
        "rel-1",
        USER_ID
      )
    ).rejects.toBeInstanceOf(ApplicationDomainError);

    // H6: extra truncated output rows fail totalRowCount check
    const truncatedExecutor: ApplicationExecutor = {
      ...passingExecutor,
      executeDuckDb: vi.fn().mockResolvedValue({
        sandboxId: null,
        columns: manifest.outputColumns,
        rows: testCase.expectedRows,
        fullRows: testCase.expectedRows,
        totalRowCount: 2,
        executorStartMs: 10,
        executorDurationMs: 20,
        inputBytes: 80,
        outputBytes: 120,
        estimatedCostMicrousd: 1
      })
    };
    const truncatedRes = await new ApplicationTestRunner({ applications, executor: truncatedExecutor }).runReleaseTests(
      TENANT_ID,
      "app-1",
      "rel-1",
      USER_ID
    );
    expect(truncatedRes.results[0]?.passed).toBe(false);

    // M7: extra assertion keys in expectedRows outside expectedColumns fail comparison
    const extraKeyApps = {
      ...applications,
      listTestCases: vi.fn().mockResolvedValue([
        {
          ...testCase,
          expectedRows: [{ ...testCase.expectedRows[0]!, undeclared_extra: "ignored-bad" }]
        }
      ])
    };
    const extraKeyRes = await new ApplicationTestRunner({
      applications: extraKeyApps,
      executor: passingExecutor
    }).runReleaseTests(TENANT_ID, "app-1", "rel-1", USER_ID);
    expect(extraKeyRes.results[0]?.passed).toBe(false);
    expect(extraKeyRes.results[0]?.diffSummary).toContain("undeclared_extra");

    // M7 (empty-string key): extra "" assertion key in expectedRows is rejected
    const emptyKeyApps = {
      ...applications,
      listTestCases: vi.fn().mockResolvedValue([
        {
          ...testCase,
          expectedRows: [{ ...testCase.expectedRows[0]!, "": "sneaky" }]
        }
      ])
    };
    const emptyKeyRes = await new ApplicationTestRunner({
      applications: emptyKeyApps,
      executor: passingExecutor
    }).runReleaseTests(TENANT_ID, "app-1", "rel-1", USER_ID);
    expect(emptyKeyRes.results[0]?.passed).toBe(false);

    // H5: Policy Center kill-switch blocks test runner execution
    const blockedRunner = new ApplicationTestRunner({
      applications: {
        ...applications,
        getApplication: vi.fn().mockResolvedValue({
          applicationId: "app-1",
          tenantId: TENANT_ID,
          slug: "stale-open-tickets-168h",
          name: "App",
          description: "",
          status: "active",
          mandateVersion: 1,
          activeReleaseId: "rel-1",
          scheduleCron: null,
          scheduleTimezone: "UTC",
          nextRunAt: null,
          maxExecutorMsPerDay: null,
          createdByUserId: USER_ID,
          createdAt: NOW,
          updatedAt: NOW
        })
      },
      executor: passingExecutor,
      policyGuard: {
        checkRunKillSwitch: vi.fn().mockResolvedValue({
          allowed: false,
          mode: "enforce",
          matchedRuleId: "rule-1"
        })
      }
    });
    await expect(
      blockedRunner.runReleaseTests(TENANT_ID, "app-1", "rel-1", USER_ID)
    ).rejects.toMatchObject({ statusCode: 403, code: "policy_kill_switch" });
  });
});
