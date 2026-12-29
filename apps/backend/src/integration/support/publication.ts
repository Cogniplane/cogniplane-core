import { randomUUID } from "node:crypto";
import type { SubmitPublication } from "@cogniplane/shared-types";
import type { ArtifactStorage } from "../../services/artifacts/artifact-storage.js";
import { ApplicationTestRunner } from "../../services/applications/application-test-runner.js";
import { LocalDuckDbApplicationExecutor } from "../../services/applications/application-executor.js";
import { ApplicationStore } from "../../services/applications/application-store.js";
import { DatasetStore } from "../../services/applications/dataset-store.js";
import { appPool } from "./database.js";

export async function approvedReport(
  tenantId: string,
  ownerId: string,
  authorId = ownerId,
  storage?: ArtifactStorage,
  weekly = false,
  templateVersion?: string,
  inputTypes: Record<string, "number" | "text" | "unknown"> | null = { amount: "number", state: "text" },
  existingDatasetId?: string
) {
  const applications = new ApplicationStore(appPool(), { coolingOffMs: 0, templateVersion });
  const datasets = new DatasetStore(
    appPool(),
    storage ?? {
      put: async () => {
        throw new Error("No live source in publication tests");
      },
      openReadStream: async () => {
        throw new Error("No live source in publication tests");
      },
      delete: async () => undefined
    }
  );
  const owner = { userId: ownerId, role: "owner", coolingOffMs: 0 };
  const author = { userId: authorId, role: authorId === ownerId ? "owner" : "member", coolingOffMs: 0 };
  const datasetId = existingDatasetId ?? (await datasets.createDataset(
    tenantId,
    { name: "Finance", sensitivity: "restricted", maxFreshnessSeconds: 86400 },
    ownerId
  )).datasetId;
  if (!existingDatasetId && authorId !== ownerId)
    await datasets.upsertDatasetGrant(
      tenantId,
      datasetId,
      { userId: authorId, role: "reader", canBuild: true, canSubmit: true },
      owner
    );
  const { applicationId } = await applications.createApplication(
    tenantId,
    {
      slug: "weekly-" + randomUUID(),
      name: "Weekly booked revenue",
      builderDatasetId: datasetId,
      scheduleCron: "0 9 * * 1"
    },
    authorId
  );
  const columns = [
    ...(weekly
      ? [
          { name: "week_start", type: "timestamp" as const },
          { name: "week_end", type: "timestamp" as const }
        ]
      : []),
    { name: "booked", type: "number" as const }
  ];
  const expected = weekly ? { week_start: "2026-11-30", week_end: "2026-12-06", booked: 120000 } : { booked: 120000 };
  const csvText = weekly
    ? "sale_date,transaction_id,amount,state\n2026-11-30,AC-01,60000,Booked\n2026-12-02,AC-02,45000,Booked\n2026-12-06,AC-03,15000,Booked\n2026-12-06,AC-04,9000,Pending\n"
    : "amount,state\n60000,Booked\n45000,Booked\n15000,Booked\n9000,Pending\n";
  const release = await applications.createDraftRelease(
    tenantId,
    applicationId,
    {
      sqlQuery: weekly
        ? `SELECT CAST(date_trunc('week', ref_time) - INTERVAL '7 days' AS DATE) AS week_start,
          CAST(date_trunc('week', ref_time) - INTERVAL '1 day' AS DATE) AS week_end,
          CAST(SUM(amount) AS DOUBLE) AS booked
        FROM sales CROSS JOIN __cogniplane_context
        WHERE state = 'Booked' AND CAST(sale_date AS DATE) >= date_trunc('week', ref_time) - INTERVAL '7 days'
          AND CAST(sale_date AS DATE) < date_trunc('week', ref_time)
        GROUP BY ref_time ORDER BY week_start`
        : "SELECT SUM(amount) AS booked FROM sales WHERE state = 'Booked' ORDER BY booked",
      metricDefinition: "Booked revenue in CAD, pending excluded.",
      manifest: {
        inputs: [
          {
            alias: "sales",
            datasetId,
            requiredColumns: weekly ? ["sale_date", "amount", "state"] : ["amount", "state"],
            columnTypes: weekly ? { sale_date: "timestamp", amount: "number", state: "text" } : (inputTypes ?? undefined),
            maxAgeSeconds: 86400
          }
        ],
        outputColumns: columns,
        executor: "e2b_duckdb",
        declaredActions: [],
        maxOutputRows: 1,
        limits: { threads: 2, memoryMb: 512, timeoutMs: 60000 }
      }
    },
    authorId,
    author
  );
  const { releaseId, revisionHash } = release;
  await applications.submitReleaseForApproval(tenantId, applicationId, releaseId, authorId, author);
  await applications.approveRelease(
    tenantId,
    applicationId,
    releaseId,
    { ...owner, verifyStepUp: async () => true, authorizeDatasets: true },
    { expectedRevisionHash: revisionHash }
  );
  const preview = (actor = author) => applications.getPublication(tenantId, applicationId, actor);
  const addEvidence = async (passed = true, cents = false) => {
    const fixture = cents
      ? csvText.replace("60000,", "60000.10,").replace("45000,", "45000.20,").replace("15000,", "15000.40,")
      : csvText;
    const resultRow = cents ? { ...expected, booked: 120000.7 } : expected;
    const tc = await applications.createTestCase(
      tenantId,
      applicationId,
      {
        name: "Booked only",
        referenceTime: new Date("2026-12-07T09:00:00Z"),
        expectedColumns: columns,
        expectedRows: [resultRow],
        fixtureInputs: [
          {
            alias: "sales",
            format: "csv",
            csvText: fixture
          }
        ]
      },
      ownerId
    );
    if (weekly) {
      // Exercise the real fixture preparation and comparison. When the pinned
      // Python is available, execute the same runner script on this test data.
      const pythonCommand = process.env.APPLICATION_TEST_DUCKDB_PYTHON;
      const engine =
        pythonCommand && new LocalDuckDbApplicationExecutor({ enabled: true, pythonCommand, maxReadBytes: 1024 * 1024 });
      const runner = new ApplicationTestRunner({
        applications,
        executor: {
          ...applications.getRuntimeDescriptor(),
          async executeDuckDb(input) {
            if (input.inputs[0]?.columnTypes?.amount !== "number") throw new Error("Missing numeric input type");
            if (engine) return engine.executeDuckDb(input);
            return {
              sandboxId: null,
              columns,
              rows: [cents ? { ...expected, booked: 120000.69999999998 } : expected],
              totalRowCount: 1,
              executorStartMs: 0,
              executorDurationMs: 1,
              inputBytes: csvText.length,
              outputBytes: 40,
              estimatedCostMicrousd: 0
            };
          }
        }
      });
      const { results } = await runner.runReleaseTests(tenantId, applicationId, releaseId, ownerId, owner);
      if (!results.length || results.some((result) => !result.passed))
        throw new Error("Weekly synthetic calculation failed");
      return tc.testCaseId;
    }
    const { executionId } = await applications.reserveTestCaseExecution(tenantId, {
      applicationId,
      releaseId,
      testCaseId: tc.testCaseId,
      expectedRevisionHash: revisionHash,
      reserveMs: 5000
    });
    await applications.recordTestResult(tenantId, {
      executionId,
      applicationId,
      releaseId,
      testCaseId: tc.testCaseId,
      revisionHash,
      passed,
      actualRowCount: 1,
      actualRows: [expected],
      durationMs: 10,
      actorUserId: ownerId,
      diffSummary: "One matching row"
    });
    return tc.testCaseId;
  };
  const proposal = async (readerId: string): Promise<SubmitPublication> => {
    const review = await preview();
    return {
      title: "Weekly booked revenue",
      definition: review.candidate!.metric,
      classification: "internal",
      policy: "independent",
      labels: weekly ? ["Week start", "Week end", "CAD"] : ["CAD"],
      expectedRevision: review.current?.revision ?? 0,
      readerIds: [readerId],
      releaseId: review.candidate!.releaseId,
      candidateHash: review.candidate!.candidateHash
    };
  };
  return {
    columns,
    expected,
    csvText,
    applications,
    datasets,
    datasetId,
    applicationId,
    releaseId,
    preview,
    proposal,
    addEvidence,
    author,
    owner
  };
}
