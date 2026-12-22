// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() })
}));

vi.mock("../../lib/auth-context", () => ({
  useAuth: () => ({ user: { userId: "u-1", role: "owner", email: "owner@example.test", displayName: "Owner" } })
}));

const apiMocks = vi.hoisted(() => ({
  listApplications: vi.fn(),
  listDatasets: vi.fn(async (): Promise<unknown[]> => []),
  seedPilotApplication: vi.fn(),
  uploadDatasetCsvSnapshot: vi.fn(),
  syncProxyMcpDataset: vi.fn(),
  setDatasetSyncEnabled: vi.fn(),
  getApplicationDetail: vi.fn(),
  triggerApplicationRun: vi.fn(),
  approveApplicationRelease: vi.fn(),
  submitApplicationRelease: vi.fn(),
  rollbackApplicationRelease: vi.fn(),
  revokeApplicationMandate: vi.fn(),
  listApplicationRunEvents: vi.fn(),
  reportApplicationError: vi.fn(),
  convertErrorReportToTestCase: vi.fn(),
  createApplicationReleaseDraft: vi.fn(),
  eraseApplicationTestFixture: vi.fn(),
  runApplicationReleaseTests: vi.fn(),
  authorApplicationFromSession: vi.fn(),
  listApplicationActions: vi.fn(async () => []),
  listApplicationTriggers: vi.fn(async () => ({ triggers: [], recentEvents: [] }))
}));

vi.mock("../../lib/applications-api", () => apiMocks);
vi.mock("../../lib/admin-api", () => ({ listAdminUsers: vi.fn(async () => []) }));

import { ApplicationsConsole } from "./applications-console";
import { ApplicationReportView } from "./application-report-view";
import { TurnIntoApplicationModal } from "./turn-into-application-modal";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ApplicationReportView", () => {
  test("displays last valid output with freshness warning when latest run failed (no false zero)", async () => {
    apiMocks.getApplicationDetail.mockResolvedValue({
      application: {
        applicationId: "app-1",
        tenantId: "t-1",
        slug: "stale-open-tickets-168h",
        name: "Stale Open Tickets (168h)",
        description: "Daily report",
        status: "active",
        mandateVersion: 1,
        activeReleaseId: "rel-1",
        scheduleCron: "0 8 * * *",
        scheduleTimezone: "UTC",
        nextRunAt: "2026-12-21T08:00:00.000Z",
        maxExecutorMsPerDay: null,
        createdByUserId: "u-1",
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z"
      },
      activeRelease: {
        releaseId: "rel-1",
        tenantId: "t-1",
        applicationId: "app-1",
        version: 1,
        status: "approved",
        revisionHash: "abc123def456",
        mandateVersion: 1,
        sqlQuery: "SELECT ticket_id FROM tickets ORDER BY ticket_id",
        manifest: {
          inputs: [{ alias: "tickets", datasetId: "ds-1", requiredColumns: ["ticket_id"] }],
          outputColumns: [{ name: "ticket_id", type: "text" }],
          maxOutputRows: 1000,
          declaredActions: [],
          limits: { timeoutMs: 60000, memoryMb: 512, threads: 2 },
          executor: "e2b_duckdb"
        },
        metricDefinition: "Open tickets >= 168h without update",
        engineVersion: "duckdb-e2b-v1",
        templateVersion: "tpl",
        createdByUserId: "u-1",
        submittedByUserId: "u-1",
        submittedAt: "2026-12-20T00:00:00.000Z",
        approvedByUserId: "u-2",
        approvedByRole: "admin",
        approvedAt: "2026-12-20T00:00:00.000Z",
        approvalNote: null,
        createdAt: "2026-12-20T00:00:00.000Z"
      },
      releases: [],
      currentOutput: {
        outputId: "out-1",
        tenantId: "t-1",
        applicationId: "app-1",
        releaseId: "rel-1",
        runId: "run-0",
        attemptId: "att-0",
        isCurrent: true,
        inputSnapshotIds: { tickets: "snap-1" },
        sourceSnapshotAt: "2026-12-19T08:00:00.000Z",
        referenceTime: "2026-12-20T06:00:00.000Z",
        rowCount: 1,
        columns: [{ name: "ticket_id", type: "text" }],
        previewRows: [{ ticket_id: "TCK-101" }],
        outputStorageKey: null,
        outputChecksumSha256: null,
        publishedAt: "2026-12-20T06:01:00.000Z"
      },
      recentRuns: [
        {
          runId: "run-1",
          tenantId: "t-1",
          applicationId: "app-1",
          releaseId: "rel-1",
          mandateVersion: 1,
          triggerKind: "manual",
          humanPresence: true,
          initiatedByUserId: "u-1",
          referenceTime: "2026-12-20T07:00:00.000Z",
          timezone: "UTC",
          status: "failed",
          currentAttemptId: "att-1",
          winningAttemptId: null,
          sourceSnapshotAt: null,
          startedAt: "2026-12-20T07:00:00.000Z",
          finishedAt: "2026-12-20T07:00:05.000Z",
          publishedAt: null,
          errorCode: "stale_dataset_snapshot",
          errorMessage: "Snapshot exceeded maxAgeSeconds.",
          createdAt: "2026-12-20T07:00:00.000Z"
        }
      ],
      errorReports: []
    });

    render(<ApplicationReportView applicationId="app-1" />);

    await waitFor(() => expect(screen.getByText("Stale Open Tickets (168h)")).toBeTruthy());
    expect(screen.getByText(/Showing the last valid result below/)).toBeTruthy();
    expect(screen.getByText("TCK-101")).toBeTruthy();

    // A rejected email does not make the published report look like a failure.
    const failed = await apiMocks.getApplicationDetail.mock.results.at(-1)!.value;
    apiMocks.getApplicationDetail.mockResolvedValue({
      ...failed,
      recentRuns: [{
        ...failed.recentRuns[0], status: "refused", publishedAt: "2026-12-20T07:00:05.000Z",
        errorCode: "action_rejected", errorMessage: "The external action was rejected. It was not done."
      }]
    });
    cleanup();
    render(<ApplicationReportView applicationId="app-1" />);
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("The report below is current. The external action was rejected."));
    expect(screen.queryByText(/did not publish/)).toBeNull();
  });

  test("renders D-3 AST lineage, requires review checkbox before approval, and converts error report to test case", async () => {
    const hash = "a".repeat(64);
    apiMocks.getApplicationDetail.mockResolvedValue({
      application: {
        applicationId: "app-1",
        tenantId: "t-1",
        slug: "stale-open-tickets-168h",
        name: "Stale Open Tickets (168h)",
        description: "Daily report",
        status: "active",
        mandateVersion: 1,
        activeReleaseId: null,
        scheduleCron: "0 8 * * *",
        scheduleTimezone: "UTC",
        nextRunAt: null,
        maxExecutorMsPerDay: null,
        createdByUserId: "u-1",
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z"
      },
      activeRelease: null,
      releases: [
        {
          releaseId: "rel-pending",
          tenantId: "t-1",
          applicationId: "app-1",
          version: 1,
          status: "pending_approval",
          revisionHash: hash,
          mandateVersion: 1,
          sqlQuery: "SELECT ticket_id FROM tickets ORDER BY ticket_id",
          manifest: {
            inputs: [{ alias: "tickets", datasetId: "ds-1", requiredColumns: ["ticket_id"] }],
            outputColumns: [{ name: "ticket_id", type: "text" }],
            maxOutputRows: 1000,
            declaredActions: [],
            limits: { timeoutMs: 60000, memoryMb: 512, threads: 2 },
            executor: "e2b_duckdb"
          },
          metricDefinition: "Open tickets >= 168h",
          engineVersion: "duckdb-e2b-v1",
          templateVersion: "tpl",
          createdByUserId: "u-2",
          submittedByUserId: "u-2",
          submittedAt: "2026-12-20T00:00:00.000Z",
          approvedByUserId: null,
          approvedByRole: null,
          approvedAt: null,
          approvalNote: null,
          astAnalysis: {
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
          },
          createdAt: "2026-12-20T00:00:00.000Z"
        }
      ],
      currentOutput: null,
      recentRuns: [],
      errorReports: [
        {
          reportId: "rep-1",
          tenantId: "t-1",
          applicationId: "app-1",
          releaseId: "rel-pending",
          runId: "run-1",
          outputId: null,
          reportedByUserId: "u-2",
          summary: "Missing TCK-102",
          expectedBehavior: "Should include TCK-102",
          status: "open",
          createdAt: "2026-12-20T00:00:00.000Z"
        }
      ],
      testCases: [],
      testResults: []
    });

    render(<ApplicationReportView applicationId="app-1" />);
    await waitFor(() => expect(screen.getByText(/AST Column Lineage:/)).toBeTruthy());
    const approveBtn = screen.getByRole("button", { name: /Approve & activate/i }) as HTMLButtonElement;
    expect(approveBtn.disabled).toBe(true);

    const checkbox = screen.getByRole("checkbox");
    fireEvent.click(checkbox);
    expect(approveBtn.disabled).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: /Convert to test case/i }));
    expect(screen.getByText(/Review & convert report into synthetic test case/)).toBeTruthy();
  });

  test("TurnIntoApplicationModal previews chat authoring extraction", async () => {
    apiMocks.authorApplicationFromSession.mockResolvedValue({
      previewOnly: true,
      sessionId: "sess-1",
      slug: "stale-open-tickets-168h",
      name: "Stale Open Tickets (168h)",
      description: "Authored from chat",
      datasetId: null,
      datasetName: "Tickets",
      scheduleCron: "0 8 * * *",
      scheduleTimezone: "UTC",
      sqlQuery: "SELECT ticket_id FROM tickets ORDER BY ticket_id",
      manifest: {
        inputs: [{ alias: "tickets", datasetId: "pending-dataset", requiredColumns: ["ticket_id"] }],
        outputColumns: [{ name: "ticket_id", type: "text" }],
        maxOutputRows: 1000,
        declaredActions: [],
        limits: { timeoutMs: 60000, memoryMb: 512, threads: 2 },
        executor: "e2b_duckdb"
      },
      metricDefinition: "Stale tickets",
      astAnalysis: {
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
      },
      testCases: [
        {
          name: "TC 1",
          description: "",
          referenceTime: "2026-12-20T12:00:00.000Z",
          timezone: "UTC",
          fixtureInputs: [{ alias: "tickets", format: "csv", csvText: "ticket_id\nTCK-1\n" }],
          expectedColumns: [{ name: "ticket_id", type: "text" }],
          expectedRows: []
        }
      ],
      synthesisSource: "deterministic"
    });

    render(<TurnIntoApplicationModal open={true} onOpenChange={vi.fn()} sessionId="sess-1" sessionName="Tickets Analysis" />);
    await waitFor(() => expect(screen.getByDisplayValue("Stale Open Tickets (168h)")).toBeTruthy());
    expect(screen.getByText(/AST verification \(read-only · deterministic · top-level ORDER BY\)/)).toBeTruthy();
    expect(screen.getByText(/1 proposed test case/)).toBeTruthy();
  });

  test("ApplicationsConsole displays proxy MCP restricted datasets and triggers sync", async () => {
    apiMocks.listApplications.mockResolvedValue([]);
    apiMocks.listDatasets.mockResolvedValue([
      {
        datasetId: "ds-proxy-1",
        tenantId: "t-1",
        name: "CRM Tickets",
        description: "Synced from org MCP",
        sourceKind: "proxy_mcp",
        sensitivity: "restricted",
        syncEnabled: true,
        syncIntervalSeconds: 300,
        lastSyncStatus: "succeeded",
        maxFreshnessSeconds: 86400,
        createdByUserId: "u-1",
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
        latestSnapshot: {
          snapshotId: "snap-1",
          version: 2,
          sourceFormat: "csv",
          qualityTier: "silver",
          piiSummary: {
            piiDetected: true,
            entityTypes: ["email"],
            action: "transform",
            flaggedColumns: ["assignee"],
            findingCount: 3,
            previewStrategy: "head_tail_sampled"
          },
          rowCount: 15,
          fileSizeBytes: 512,
          checksumSha256: "abc",
          schema: [{ name: "ticket_id", type: "text" }],
          sourceSnapshotAt: "2026-12-20T08:00:00.000Z",
          createdAt: "2026-12-20T08:00:00.000Z"
        }
      }
    ]);
    apiMocks.syncProxyMcpDataset.mockResolvedValue({
      syncRun: {
        syncRunId: "sr-1",
        tenantId: "t-1",
        datasetId: "ds-proxy-1",
        sourceKind: "proxy_mcp",
        status: "succeeded",
        cursorBefore: "c1",
        cursorAfter: "c2",
        rowsUpserted: 2,
        rowsDeleted: 0,
        snapshotId: "snap-2",
        piiSummary: null,
        errorCode: null,
        errorMessage: null,
        startedAt: "2026-12-20T09:00:00.000Z",
        finishedAt: "2026-12-20T09:00:01.000Z"
      },
      snapshot: null
    });

    render(<ApplicationsConsole />);
    await waitFor(() => expect(screen.getByText("CRM Tickets")).toBeTruthy());
    expect(screen.getByText(/restricted \(grant required\)/)).toBeTruthy();
    expect(screen.getByText(/silver · PII tagged/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Sync now/i }));
    await waitFor(() => expect(apiMocks.syncProxyMcpDataset).toHaveBeenCalledWith("ds-proxy-1"));

    expect(screen.getByText(/Scheduled sync on/)).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Turn off scheduled sync" }));
    await waitFor(() => expect(apiMocks.setDatasetSyncEnabled).toHaveBeenCalledWith("ds-proxy-1", false));
  });
});
