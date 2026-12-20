// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>
}));

vi.mock("../../lib/auth-context", () => ({
  useAuth: () => ({ user: { userId: "u-1", role: "owner", email: "owner@example.test", displayName: "Owner" } })
}));

const apiMocks = vi.hoisted(() => ({
  getApplicationDetail: vi.fn(),
  triggerApplicationRun: vi.fn(),
  approveApplicationRelease: vi.fn(),
  submitApplicationRelease: vi.fn(),
  rollbackApplicationRelease: vi.fn(),
  revokeApplicationMandate: vi.fn(),
  listApplicationRunEvents: vi.fn(),
  reportApplicationError: vi.fn()
}));

vi.mock("../../lib/applications-api", () => apiMocks);

import { ApplicationReportView } from "./application-report-view";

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
  });
});
