// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() })
}));

const auth = vi.hoisted(() => ({ role: "owner" }));
vi.mock("../../lib/auth-context", () => ({
  useAuth: () => ({ user: { userId: "u-1", role: auth.role, email: "owner@example.test", displayName: "Owner" } })
}));

const apiMocks = vi.hoisted(() => ({
  previewWithdrawal: vi.fn(), withdrawResults: vi.fn(),
  listApplications: vi.fn(),
  updateMaintenance: vi.fn(),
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

import { ApiError } from "../../lib/api-client";
import { CsvDraft } from "./csv-draft";
import { ApplicationsConsole } from "./applications-console";
import { ApplicationReportView } from "./application-report-view";
import { TurnIntoApplicationModal } from "./turn-into-application-modal";

afterEach(() => {
  cleanup();
  auth.role = "owner";
  vi.clearAllMocks();
});

describe("CSV assignments", () => {
  const source = {
    datasetId: "ds-1", name: "Finance", sourceKind: "csv_upload", maxFreshnessSeconds: 86400,
    latestSnapshot: { version: 1, rowCount: 4, sourceSnapshotAt: "2026-12-07T08:30:00Z", schema: [{name:"amount",type:"number"}] }
  };
  const application = {
    applicationId: "app-1", name: "Weekly booked revenue", status: "active", builderDatasetId: "ds-1",
    maintainerName: "Priya", responsibilityVersion: 3, scheduleTimezone: "UTC"
  };
  test("the governance list filters signed reports independently of the application list", async () => {
    auth.role = "member";
    apiMocks.listApplications.mockResolvedValue([]);
    apiMocks.listDatasets.mockResolvedValue([{ ...source, governedReports: [
      {applicationId:"weekly", title:"Weekly totals", revision:3, audience:"open", state:"paused", applicationStatus:"suspended", sourceWithdrawn:true},
      {applicationId:"old", title:"Legacy totals", revision:1, audience:"closed", state:"retired", replaced:true}
    ] }]);
    render(<QueryClientProvider client={new QueryClient()}><ApplicationsConsole /></QueryClientProvider>);
    await screen.findByText("Report governance");
    expect(screen.getByText("Application suspended")).toBeTruthy();
    expect(screen.getByText("Admissions ended")).toBeTruthy();
    expect(screen.queryByText("Open to new readers")).toBeNull();
    fireEvent.change(screen.getByLabelText("Delivery setting"), {target:{value:"retired"}});
    expect(screen.queryByText("Weekly totals")).toBeNull();
    expect(screen.getByRole("link",{name:"Legacy totals"}).getAttribute("href")).toBe("/applications/old/publication");
    fireEvent.change(screen.getByLabelText("Find a report or dataset"), {target:{value:"Weekly"}});
    expect(screen.getByText(/No reports match/)).toBeTruthy();

    apiMocks.listDatasets.mockRejectedValueOnce(new Error("Temporary failure"));
    fireEvent.focus(window);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(screen.queryByText("Weekly totals")).toBeNull();
    await screen.findByText(/No reports match/);
    expect((screen.getByLabelText("Delivery setting") as HTMLSelectElement).value).toBe("retired");
    expect((screen.getByLabelText("Find a report or dataset") as HTMLInputElement).value).toBe("Weekly");
  });

  test("a data owner can return to the audience after the review task ends", async () => {
    auth.role = "member";
    apiMocks.listApplications.mockResolvedValue([]);
    apiMocks.listDatasets.mockResolvedValue([{
      ...source, access: { decisions: [{ action: "manage_grants", via: "data_owner" }] },
      continuingReports: [{ applicationId: "weekly", title: "Booked revenue", closed: true }]
    }]);
    render(<QueryClientProvider client={new QueryClient()}><ApplicationsConsole /></QueryClientProvider>);
    const review = await screen.findByRole("link", { name: /Review audience · Booked revenue \(closed to new readers\)/ });
    expect(review.getAttribute("href")).toBe("/applications/weekly/publication");
  });

  test("withdrawal hides recipient evidence on page exit and access loss", async () => {
    auth.role = "member";
    apiMocks.listApplications.mockResolvedValue([]);
    apiMocks.listDatasets.mockResolvedValue([{...source, access:{ decisions:[{action:"manage_grants",via:"data_owner"}] }}]);
    const publication = {publicationId:"pub-1",title:"Booked revenue",readerIds:["sarah"],exportedBy:["export-user"]};
    apiMocks.previewWithdrawal.mockResolvedValueOnce({publications:[publication]})
      .mockResolvedValueOnce({scope:{kind:"publication",publicationId:"pub-1"},impactHash:"exact",publications:[publication]})
      .mockRejectedValueOnce(new Error("access ended"));
    render(<QueryClientProvider client={new QueryClient()}><ApplicationsConsole /></QueryClientProvider>);
    fireEvent.click(await screen.findByText("Withdraw results"));
    fireEvent.change(await screen.findByLabelText(/Choose what to withdraw/),{target:{value:"pub-1"}});
    await screen.findByText(/export-user/);
    fireEvent(window,new Event("pagehide"));
    expect(screen.queryByText(/export-user/)).toBeNull();
    fireEvent(window,new Event("pageshow"));
    // Returning reloads the whole console. Reopening must start a new preview.
    fireEvent.click(await screen.findByText("Withdraw results"));
    await screen.findByText(/Could not check the impact/);
    expect(screen.queryByLabelText(/Choose what to withdraw/)).toBeNull();
    expect(screen.queryByText(/sarah/)).toBeNull();
  });

  test("a data owner previews the selected withdrawal before confirming",async()=>{
    auth.role="member";
    apiMocks.listApplications.mockResolvedValue([]);
    apiMocks.listDatasets.mockResolvedValue([{...source,access:{decisions:[{action:"manage_grants",via:"data_owner"}]}}]);
    const publication = {publicationId:"pub-1",title:"Booked revenue",referenceTime:"2026-12-07T09:00:00Z",readerIds:["sarah"]};
    const scope={kind:"publication",publicationId:"pub-1"};
    apiMocks.previewWithdrawal.mockResolvedValueOnce({publications:[publication]}).mockResolvedValueOnce({scope,impactHash:"exact",publications:[publication]});
    render(<QueryClientProvider client={new QueryClient()}><ApplicationsConsole /></QueryClientProvider>);
    fireEvent.click(await screen.findByText("Withdraw results"));
    fireEvent.change(await screen.findByLabelText(/Choose what to withdraw/),{target:{value:"pub-1"}});
    fireEvent.change(await screen.findByLabelText("Reason for withdrawal"),{target:{value:"Incorrect result"}});
    expect(apiMocks.withdrawResults).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Confirm withdrawal"));
    await screen.findByText(/Withdrawal recorded/);
    expect(apiMocks.withdrawResults).toHaveBeenCalledWith("ds-1",{scope,impactHash:"exact",reason:"Incorrect result"});
  });

  test("an owner can find the publication path for an application created without a CSV link", async () => {
    apiMocks.getApplicationDetail.mockResolvedValue({
      application: { ...application, builderDatasetId: null }, releases: [], activeRelease: null,
      recentRuns: [], errorReports: [], currentOutput: null
    });
    render(<QueryClientProvider client={new QueryClient()}><ApplicationReportView applicationId="app-1" /></QueryClientProvider>);
    await screen.findByText(/Publication review requires a CSV dataset linked at creation/);
    expect(screen.queryByRole("link", { name: "Publication review" })).toBeNull();
  });

  test("a held output stays identifiable after resume without a recent run", async () => {
    auth.role = "member";
    const access = { decisions: [{ action: "run", via: "maintainer" }] };
    const at = "2026-12-20T09:00:00Z";
    apiMocks.getApplicationDetail.mockResolvedValue({
      application: { ...application, access, activeReleaseId: "active" }, releases: [], activeRelease: null,
      executionAvailable: false, recentRuns: [], errorReports: [], currentOutput: {
        internalOnly: true, approvalChecked: false, outputId: "held", runId: "old",
        sourceSnapshotAt: at, referenceTime: at, publishedAt: at, columns: [], previewRows: [], rowCount: 0
      }
    });
    render(<QueryClientProvider client={new QueryClient()}><ApplicationReportView applicationId="app-1" /></QueryClientProvider>);
    await screen.findByText(/Internal only · Saved .*Calculation only/);
    expect(screen.queryByText(/^Published:/)).toBeNull();
    expect(screen.getByText(/saved calculation is internal only/)).toBeTruthy();
    expect(screen.queryByText(/last published report/)).toBeNull();
  });

  test("validation requests stay internal even when another owner has resumed delivery", async () => {
    auth.role = "member";
    const access = { decisions: [{action:"run",via:"maintainer"}] };
    const detail = {application:{...application,access,activeReleaseId:"active",reportState:"paused"},releases:[],
      currentOutput:null,activeRelease:null,recentRuns:[],errorReports:[]};
    apiMocks.getApplicationDetail.mockResolvedValue(detail);
    render(<QueryClientProvider client={new QueryClient()}><ApplicationReportView applicationId="app-1" /></QueryClientProvider>);
    fireEvent.click(await screen.findByRole("button",{name:"Run for internal validation"}));
    expect(apiMocks.triggerApplicationRun).toHaveBeenCalledWith("app-1",undefined,true);
  });

  test("rechecking access preserves the recovery file, source time and release draft", async () => {
    auth.role = "member";
    const access = { decisions: [{ action: "run", via: "maintainer" }, { action: "draft", via: "builder" }] };
    const refreshProblem = { applicationId: "app-1", cause: "stale", runId: "missed", canUpload: true, sourceName: "Finance" };
    const detail = { application: { ...application, access }, releases: [], currentOutput: null,
      activeRelease: null, recentRuns: [], errorReports: [], refreshProblem };
    apiMocks.getApplicationDetail.mockResolvedValue(detail);
    apiMocks.listDatasets.mockResolvedValue([source]);
    render(<QueryClientProvider client={new QueryClient()}><ApplicationReportView applicationId="app-1" /></QueryClientProvider>);
    fireEvent.click(await screen.findByText("New release draft"));
    fireEvent.change(await screen.findByLabelText(/Report SQL/), { target: { value: "select 42" } });
    fireEvent.change(screen.getByLabelText(/Source time/), { target: { value: "2026-12-20T14:20" } });
    const picker = screen.getByLabelText(/Replacement CSV/) as HTMLInputElement;
    const file = new File(["amount\n42"], "totals.csv");
    fireEvent.focus(window);
    expect(screen.queryByText("Report update needed")).toBeNull();
    fireEvent.change(picker, { target: { files: [file] } });
    expect(await screen.findByLabelText(/Replacement CSV/)).toBe(picker);
    expect(picker.files?.[0]).toBe(file);
    expect(screen.getByDisplayValue("2026-12-20T14:20")).toBeTruthy();
    apiMocks.getApplicationDetail.mockRejectedValueOnce(new ApiError({
      status: 503, method: "GET", path: "/applications/app-1", message: "Busy"
    }));
    fireEvent(window, new Event("pagehide"));
    fireEvent(window, new Event("pageshow"));
    const retry = await screen.findByText("Try again");
    expect(screen.queryByDisplayValue("select 42")).toBeNull();
    fireEvent.click(retry);
    await screen.findByDisplayValue("select 42");
    expect(screen.getByLabelText(/Replacement CSV/)).toBe(picker);
    expect(screen.getByDisplayValue("2026-12-20T14:20")).toBeTruthy();
    apiMocks.getApplicationDetail.mockResolvedValue({ ...detail, refreshProblem: { ...refreshProblem, canUpload: false } });
    fireEvent(window, new Event("pagehide"));
    fireEvent(window, new Event("pageshow"));
    await screen.findByText(/to upload a current CSV/);
    expect(screen.queryByLabelText(/Replacement CSV/)).toBeNull();
  });

  test("the dashboard accepts a file selected just after window focus", async () => {
    auth.role = "member";
    apiMocks.listApplications.mockResolvedValue([]);
    apiMocks.listDatasets.mockResolvedValue([{ ...source, access: { decisions: [{ action: "upload_csv", via: "grant" }] } }]);
    render(<QueryClientProvider client={new QueryClient()}><ApplicationsConsole /></QueryClientProvider>);
    fireEvent.click(await screen.findByText("Upload new CSV snapshot"));
    const picker = screen.getByLabelText("CSV file");
    const file = new File(["amount\n42"], "totals.csv");
    fireEvent.focus(window);
    expect(screen.queryByLabelText("CSV file")).toBeNull();
    fireEvent.change(picker, { target: { files: [file] } });
    expect(await screen.findByLabelText("CSV file")).toBe(picker);
    apiMocks.listDatasets.mockRejectedValueOnce(new ApiError({
      status: 503, method: "GET", path: "/datasets", message: "Busy"
    }));
    fireEvent(window, new Event("pagehide"));
    fireEvent(window, new Event("pageshow"));
    fireEvent.click(await screen.findByText("Try again"));
    expect(await screen.findByLabelText("CSV file")).toBe(picker);
    fireEvent.click(screen.getByText("Save snapshot"));
    expect(apiMocks.uploadDatasetCsvSnapshot).toHaveBeenCalledWith("ds-1", file, undefined);
  });

  test("a maintainer can retry the linked run but needs a separate grant to replace the CSV", async () => {
    auth.role = "member";
    const access = { decisions: [{action:"run",via:"maintainer"}] };
    const refreshProblem = {applicationId:"app-1", name:application.name, cause:"stale", runId:"missed",
      referenceTime:"2026-12-21T09:00:00Z", sourceVerifiedAt:"2026-12-14T08:30:00Z",
      canUpload:false, sourceOwner:"Léa", retrying:false};
    const detail = {application:{...application,access,activeReleaseId:"active"},releases:[],currentOutput:null,
      activeRelease:null,recentRuns:[],errorReports:[],refreshProblem};
    apiMocks.getApplicationDetail.mockResolvedValueOnce(detail).mockResolvedValueOnce({...detail,refreshProblem:undefined});
    render(<QueryClientProvider client={new QueryClient()}><ApplicationReportView applicationId="app-1" linkedRun="missed" /></QueryClientProvider>);
    await screen.findByText(/Ask Léa to upload/);
    expect(screen.getByText(/14 Dec 2026, 08:30 UTC/)).toBeTruthy();
    expect(screen.queryByText("Upload CSV")).toBeNull();
    expect(screen.queryByText("Run now")).toBeNull();
    fireEvent.click(screen.getByRole("button",{name:"Retry refresh"}));
    expect(apiMocks.triggerApplicationRun).toHaveBeenCalledWith("app-1","missed");
    await screen.findByText(/no longer the current refresh problem/);
    expect(screen.queryByText("Retry refresh")).toBeNull();
  });

  test("a demoted administrator cannot keep an open run ledger", async () => {
    apiMocks.getApplicationDetail.mockResolvedValue({
      application, releases: [], activeRelease: null, currentOutput: null, errorReports: [],
      recentRuns: [{runId:"run",status:"succeeded",triggerKind:"manual",referenceTime:"2026-12-21T09:00:00Z"}]
    });
    apiMocks.listApplicationRunEvents.mockResolvedValue([{
      eventId:"e",occurredAt:"2026-12-21T09:01:00Z",eventType:"finished",severity:"info",durationMs:1,
      attributes:{source:"admin detail"}
    }]);
    const client = new QueryClient();
    const page = () => <QueryClientProvider client={client}><ApplicationReportView applicationId="app-1" /></QueryClientProvider>;
    const view = render(page());
    fireEvent.click(await screen.findByText("Inspect run ledger"));
    await screen.findByText(/admin detail/);
    auth.role = "member";
    view.rerender(page());
    expect(screen.queryByText(/admin detail/)).toBeNull();
    expect(screen.queryByText("Hide events")).toBeNull();
  });

  test("a Builder can write the first draft without approval or trigger controls", async () => {
    auth.role = "member";
    apiMocks.listDatasets.mockResolvedValue([{...source,latestSnapshot:{...source.latestSnapshot,
      schema:[{name:"amount",type:"integer"},{name:"transaction_id",type:"integer"}]}}]);
    const access = { decisions: [{action:"draft",via:"builder"},{action:"submit",via:"builder"}] };
    const detail = { application:{...application,access}, releases:[],currentOutput:null,activeRelease:null,recentRuns:[],errorReports:[] };
    apiMocks.getApplicationDetail.mockResolvedValueOnce(detail).mockResolvedValue({
      ...detail, releases:[{ releaseId:"r", version:1, status:"draft", sqlQuery:"SELECT amount FROM source_data ORDER BY amount",
        revisionHash:"hash",manifest:{inputs:[]},createdByUserId:"u-1" }]
    });
    render(<QueryClientProvider client={new QueryClient()}><ApplicationReportView applicationId="app-1" /></QueryClientProvider>);
    fireEvent.click(await screen.findByRole("button",{name:"New release draft"}));
    expect((await screen.findByLabelText("Input type for amount") as HTMLSelectElement).value).toBe("number");
    fireEvent.change(screen.getByLabelText("Input type for transaction_id"),{target:{value:""}});
    fireEvent.change(screen.getByLabelText("Input type for amount"),{target:{value:""}});
    fireEvent.change(await screen.findByLabelText("Metric definition"),{target:{value:"Sales in CAD"}});
    fireEvent.change(screen.getByLabelText(/^Report SQL/),{target:{value:"SELECT amount FROM source_data ORDER BY amount"}});
    fireEvent.change(screen.getByLabelText("Column 1 name"),{target:{value:"amount"}});
    fireEvent.click(screen.getByRole("button",{name:"Check and save draft"}));
    expect(await screen.findByText("Choose at least one input column.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Input type for amount"),{target:{value:"number"}});
    fireEvent.click(screen.getByRole("button",{name:"Check and save draft"}));
    fireEvent.click(await screen.findByRole("button",{name:"Submit for approval"}));
    expect(apiMocks.createApplicationReleaseDraft).toHaveBeenCalledWith("app-1",expect.objectContaining({
      manifest: expect.objectContaining({ inputs:[{ datasetId:"ds-1",alias:"source_data",requiredColumns:["amount"],columnTypes:{amount:"number"},maxAgeSeconds:86400 }],
        executor:"e2b_duckdb", declaredActions:[], outputColumns:[{name:"amount",type:"number"}] })
    }));
    expect(apiMocks.submitApplicationRelease).toHaveBeenCalledWith("app-1","r");
    expect(screen.queryByRole("button",{name:/Run now|Approve|Revoke mandate/})).toBeNull();
    expect(apiMocks.listApplicationTriggers).not.toHaveBeenCalled();
  });

  test("a definition edit preserves required values, age and execution limits", async () => {
    apiMocks.listDatasets.mockResolvedValueOnce([source]);
    const save = vi.fn();
    const input = {datasetId:"ds-1",alias:"sales",requiredColumns:["amount"],requiredNonNullColumns:["amount"],
      columnTypes:{amount:"number"},maxAgeSeconds:3600};
    const limits={timeoutMs:5000,memoryMb:256,threads:1};
    const manifest={inputs:[input],outputColumns:[{name:"total",type:"number"}],maxOutputRows:1,limits};
    const base={metricDefinition:"Revenue",sqlQuery:"SELECT SUM(amount) AS total FROM sales ORDER BY total",manifest};
    render(<CsvDraft id="ds-1" base={base as never} busy={false} onSave={save}/>);
    fireEvent.change(await screen.findByLabelText("Metric definition"),{target:{value:"Sales in CAD"}});
    fireEvent.click(screen.getByRole("button",{name:"Check and save draft"}));
    expect(save).toHaveBeenCalledWith(expect.objectContaining({metricDefinition:"Sales in CAD",manifest:expect.objectContaining(manifest)}));
  });

  test("a manager can cancel a blocked handover without offering acceptance", async () => {
    apiMocks.listDatasets.mockResolvedValue([]);
    apiMocks.listApplications.mockResolvedValue([{
      ...application, offeredTo: "noor", offerBlocked: true, access: { decisions: [{ action: "offer", via: "manager" }] }
    }]);
    render(<QueryClientProvider client={new QueryClient()}><ApplicationsConsole /></QueryClientProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Handover blocked" }));
    await screen.findByText(/cannot be accepted now/);
    expect(screen.queryByText("Accept handover")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel offer" }));
    await waitFor(() => expect(apiMocks.updateMaintenance).toHaveBeenCalledWith("app-1", { action: "cancel", version: 3 }));
  });

  test("a handover carries its reviewed version and grants no CSV or Builder controls", async () => {
    auth.role = "member";
    apiMocks.listDatasets.mockResolvedValue([source]);
    apiMocks.listApplications.mockResolvedValue([{...application,reportState:"retired",scheduleCron:"0 9 * * 1",access:{decisions:[{action:"accept",via:"offer"}]}}]);
    render(<QueryClientProvider client={new QueryClient()}><ApplicationsConsole /></QueryClientProvider>);
    fireEvent.click(await screen.findByRole("button",{name:"Review handover"}));
    await screen.findByText("Report retired. Delivery has ended.");
    expect(screen.queryByText(/0 9 \* \* 1/)).toBeNull();
    fireEvent.click(await screen.findByRole("button",{name:"Accept handover"}));
    await waitFor(() => expect(apiMocks.updateMaintenance).toHaveBeenCalledWith("app-1",{ action:"accept",version:3 }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("button",{name:/Upload new CSV|Create application|Manage access/})).toBeNull();
  });
});

describe("ApplicationReportView", () => {
  test("displays last valid output with freshness warning when latest run failed (no false zero)", async () => {
    apiMocks.getApplicationDetail.mockResolvedValue({
      executionAvailable: false,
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

    render(<QueryClientProvider client={new QueryClient()}><ApplicationReportView applicationId="app-1" /></QueryClientProvider>);

    await waitFor(() => expect(screen.getByText("Stale Open Tickets (168h)")).toBeTruthy());
    expect(screen.getByText(/Showing the last valid result below/)).toBeTruthy();
    expect(screen.getByText("TCK-101")).toBeTruthy();
    expect(screen.getByText(/Updates are paused/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Run now" }).hasAttribute("disabled")).toBe(true);

    fireEvent(window, new Event("pagehide"));
    expect(screen.queryByText("TCK-101")).toBeNull();
    fireEvent(window, new Event("pageshow"));
    await screen.findByText("TCK-101");

    // A rejected email does not make the published report look like a failure.
    const failed = await apiMocks.getApplicationDetail.mock.results.at(-1)!.value;
    apiMocks.getApplicationDetail.mockRejectedValueOnce(new ApiError({
      status: 403, method: "GET", path: "/applications/app-1", message: "private detail"
    }));
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect((await screen.findByRole("link", { name: "Go to Home" })).getAttribute("href")).toBe("/");
    expect(screen.queryByText("private detail")).toBeNull();
    expect(screen.queryByText("TCK-101")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("TCK-101")).toBeTruthy();

    apiMocks.getApplicationDetail.mockResolvedValue({
      ...failed, executionAvailable: true,
      recentRuns: [{
        ...failed.recentRuns[0], status: "refused", publishedAt: "2026-12-20T07:00:05.000Z",
        errorCode: "action_rejected", errorMessage: "The external action was rejected. It was not done."
      }]
    });
    cleanup();
    render(<QueryClientProvider client={new QueryClient()}><ApplicationReportView applicationId="app-1" /></QueryClientProvider>);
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

    render(<QueryClientProvider client={new QueryClient()}><ApplicationReportView applicationId="app-1" /></QueryClientProvider>);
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
        errorCode: null,
        errorMessage: null,
        startedAt: "2026-12-20T09:00:00.000Z",
        finishedAt: "2026-12-20T09:00:01.000Z"
      },
      snapshot: null
    });

    render(<QueryClientProvider client={new QueryClient()}><ApplicationsConsole /></QueryClientProvider>);
    await waitFor(() => expect(screen.getByText("CRM Tickets")).toBeTruthy());
    expect(screen.getByText(/restricted \(grant required\)/)).toBeTruthy();
    expect(screen.getByText("silver")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Sync now/i }));
    await waitFor(() => expect(apiMocks.syncProxyMcpDataset).toHaveBeenCalledWith("ds-proxy-1"));

    expect(screen.getByText(/Scheduled sync on/)).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Turn off scheduled sync" }));
    await waitFor(() => expect(apiMocks.setDatasetSyncEnabled).toHaveBeenCalledWith("ds-proxy-1", false));
  });
});
