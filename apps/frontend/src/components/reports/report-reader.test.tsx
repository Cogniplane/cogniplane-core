// @vitest-environment jsdom
import type { PublishedResult, ReaderReport } from "@cogniplane/shared-types";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ApiError } from "../../lib/api-client";
import { ReportReader } from "./report-reader";
import { displayNumber, periodLabels, series, summary } from "./report.logic";

const download = vi.hoisted(() => vi.fn());
const action = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api-client", async (original) => ({
  ...(await original<typeof import("../../lib/api-client")>()),
  fetchWithAuthRetry: download,
  requestJson: action
}));
const load = vi.hoisted(() => vi.fn());
const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("../../lib/auth-context", () => ({ useAuth: () => ({ user: { tenantId: "acme", userId: "sarah" } }) }));
vi.mock("../../lib/reports-api", async (original) => ({
  ...(await original<typeof import("../../lib/reports-api")>()),
  getReaderReport: load
}));

const result: PublishedResult = {
  publicationId: "dec7",
  title: "Weekly revenue",
  definition: "Excludes pending orders.",
  classification: "internal",
  use: "view_only",
  fields: [
    { label: "Week start", type: "timestamp", value: "2026-11-30" },
    { label: "Week end", type: "timestamp", value: "2026-12-06" },
    { label: "CAD", type: "number", value: 120000 }
  ],
  sourceVerifiedAt: "2026-12-07T08:30:00Z",
  referenceTime: "2026-12-07T09:00:00Z",
  executedAt: "2026-12-07T09:04:00Z",
  publishedAt: "2026-12-07T09:05:00Z"
};
const previous: PublishedResult = {
  ...result,
  publicationId: "nov30",
  fields: [
    { ...result.fields[0]!, value: "2026-11-23" },
    { ...result.fields[1]!, value: "2026-11-29" },
    { ...result.fields[2]!, value: 0 }
  ]
};
const available: ReaderReport = {
  status: "available",
  selectedId: "dec7",
  contact: { name: "Priya", email: "priya@example.test" },
  periods: [result, previous],
  timing: { state: "failed", missedAt: "2026-12-14T09:00:00Z", nextUpdateAt: "2026-12-21T09:00:00Z", timezone: "UTC" }
};

function open(publicationId?: string) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ReportReader reportId="weekly" publicationId={publicationId} />
    </QueryClientProvider>
  );
}

afterEach(() => {
  cleanup();
  load.mockReset();
  vi.restoreAllMocks();
});

test("an authorized reader can follow a replacement before the first edition", async () => {
  load.mockResolvedValue({
    status: "empty", title: "Old revenue", contact: null,
    timing: { ...available.timing, state: "retired", nextUpdateAt: null, missedAt: null },
    successor: { reportId: "new", title: "New revenue" }
  });
  open();
  const link = await screen.findByRole("link", { name: "Open replacement · New revenue" });
  expect(link.getAttribute("href")).toBe("/reports/new");
  expect(screen.getByText("No result is available.")).toBeTruthy();
});

test("a failed refresh after withdrawal does not claim nothing was ever published", async () => {
  load.mockResolvedValue({
    status: "empty", title: "Revenue", contact: null,
    timing: { ...available.timing, state: "failed", latestWithdrawn: true, missedAt: "2026-12-21T09:00:00Z" }
  });
  open();
  await screen.findByText(/latest result was withdrawn.*failed/);
  expect(screen.getByText("No replacement result is available.")).toBeTruthy();
});

test("after reapproval an empty report makes no claim about previous results", async () => {
  load.mockResolvedValue({
    status: "empty", title: "Revenue", contact: null,
    timing: { ...available.timing, state: "failed", missedAt: "2026-12-21T09:00:00Z" }
  });
  open();
  await screen.findByText(/The refresh for .* failed/);
  expect(screen.getAllByText(/No result is available yet/)).toHaveLength(1);
  expect(screen.queryByText(/published for you|withdrawn/i)).toBeNull();
});

test("the general link can show a replacement without disclosing the withdrawn report", async () => {
  load.mockResolvedValue({ status: "replaced", withdrawn: true, successor: { reportId: "new", title: "New revenue" } });
  open();
  await screen.findByRole("link", { name: "Open replacement · New revenue" });
  expect(screen.getByText("Report withdrawn")).toBeTruthy();
  expect(screen.queryByText("Weekly revenue")).toBeNull();
});

test("a retired report keeps the selected edition and offers a separate successor link", async () => {
  load.mockResolvedValue({
    ...available,
    timing: { ...available.timing, state: "retired", nextUpdateAt: null },
    successor: { reportId: "new", title: "New revenue" }
  });
  open("dec7");
  const link = await screen.findByRole("link", { name: "Open replacement · New revenue" });
  expect(link.getAttribute("href")).toBe("/reports/new");
  expect(screen.getByText("120,000")).toBeTruthy();
  expect(push).not.toHaveBeenCalled();
});

test("the missed refresh preserves the approved amount, definition, original dates and a blank email", async () => {
  load.mockResolvedValue(available);
  open("dec7");
  await screen.findByText("120,000");
  expect(load).toHaveBeenCalledWith("weekly", "dec7", expect.anything());
  expect(screen.getByText(/The refresh for 14 Dec.*failed/)).toBeTruthy();
  expect(screen.getByText(/30 Nov.*6 Dec 2026/, { selector: "h2" })).toBeTruthy();
  expect(screen.getByText(/08:30 UTC/)).toBeTruthy();
  expect(screen.getByText(/Excludes pending/)).toBeTruthy();
  expect(screen.getByRole("link", { name: "Contact maintainer" }).getAttribute("href")).toBe(
    "mailto:priya@example.test"
  );
  expect(screen.getByRole("link", { name: "Earlier" }).getAttribute("href")).toBe("/reports/weekly/periods/nov30");
  expect(screen.getByRole("link", { name: "Latest report" }).getAttribute("href")).toBe("/reports/weekly");
  fireEvent.change(screen.getByLabelText("Choose period"), { target: { value: "nov30" } });
  expect(push).toHaveBeenCalledWith("/reports/weekly/periods/nov30");
  fireEvent.click(screen.getByRole("button", { name: "Copy period link" }));
  expect((await screen.findByLabelText("Period link")).getAttribute("value")).toBe(
    location.origin + "/reports/weekly/periods/dec7"
  );
});

test("zero is an earlier result, distinct from a missing publication", async () => {
  load.mockResolvedValueOnce({ ...available, selectedId: "nov30" }).mockResolvedValue({
    status: "empty",
    title: result.title,
    timing: available.timing,
    contact: null
  });
  open();
  await screen.findByText("0");
  expect(screen.getByText("Earlier period")).toBeTruthy();
  fireEvent.focus(window);
  await screen.findByText("No result is available yet.");
  expect(screen.queryByText("0")).toBeNull();
  expect(screen.getByText(/No active maintainer/)).toBeTruthy();
});

test("hide on page leave and clear every field on withdrawal or loss of access", async () => {
  load
    .mockResolvedValueOnce(available)
    .mockResolvedValueOnce({ status: "withdrawn" })
    .mockRejectedValue(
      new ApiError({ status: 404, method: "GET", path: "/reports/weekly", message: "private detail" })
    );
  open();
  await screen.findByText("120,000");
  fireEvent(window, new Event("pagehide"));
  expect(screen.queryByText("120,000")).toBeNull();
  fireEvent(window, new Event("pageshow"));
  await screen.findByText("Report withdrawn");
  expect(screen.queryByText(result.title)).toBeNull();
  fireEvent.focus(window);
  await screen.findByText("Report unavailable");
  expect(screen.queryByText(/private detail|Priya|120,000/)).toBeNull();
});

test("returning to a visible tab checks access once for paired visibility and focus events", async () => {
  load.mockResolvedValueOnce(available).mockResolvedValue({ status: "withdrawn" });
  open();
  await screen.findByText("120,000");
  fireEvent(document, new Event("visibilitychange"));
  fireEvent.focus(window);
  expect(screen.queryByText("120,000")).toBeNull();
  await screen.findByText("Report withdrawn");
  expect(load).toHaveBeenCalledTimes(2);
});

test("a failed background access check clears the previous result and permits a retry", async () => {
  const client = new QueryClient();
  load
    .mockResolvedValueOnce(available)
    .mockRejectedValueOnce(new Error("private failure"))
    .mockResolvedValue({ status: "withdrawn" });
  render(
    <QueryClientProvider client={client}>
      <ReportReader reportId="weekly" />
    </QueryClientProvider>
  );
  await screen.findByText("120,000");
  await client.invalidateQueries();
  await screen.findByText("Could not check this report");
  expect(screen.queryByText(/120,000|private failure/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByText("Report withdrawn");
});

test("numeric display removes floating point noise and keeps whole integers exact", () => {
  expect(displayNumber(120000.69999999998)).toBe("120,000.7");
  expect(displayNumber(9007199254740991)).toBe("9,007,199,254,740,991");
});

test("UTC midnight bounds identify a week without truncating actual times", () => {
  const stamp = (suffix: string) => ({
    ...result,
    fields: result.fields.map((field) =>
      field.type === "timestamp" ? { ...field, value: field.value + suffix } : field
    )
  });
  expect(summary(stamp("T00:00:00.000Z"))).toEqual(summary(result));
  expect(summary(stamp(" 00:00:00+00:00"))).toEqual(summary(result));
  expect(summary(stamp("T03:00:00Z")).fields).toHaveLength(3);
});

test("the trend excludes incomparable results and does not infer dates from other fields", () => {
  expect(series([result, previous], result).map((p) => p.value)).toEqual([0, 120000]);
  expect(series([result, { ...previous, classification: "restricted" }], result)).toEqual([]);
  expect(series([result, { ...previous, definition: "Includes pending." }], result)).toEqual([]);
  const corrected = [result, { ...result, publicationId: "original" }];
  expect(new Set(periodLabels(corrected)).size).toBe(2);
  expect(series(corrected, result)).toEqual([]);
  const other = { ...result, fields: [{ ...result.fields[0]!, label: "Signed" }, ...result.fields.slice(1)] };
  expect(summary(other).fields).toHaveLength(3);
});

test("a private selection shows the approved value, and only a reference goes to the project", async () => {
  load.mockResolvedValue({
    ...available,
    periods: [{ ...result, permissions: ["questions", "project"], use: "reviewed" }]
  });
  const project = { projectId: "finance", version: "f".repeat(64) };
  action
    .mockResolvedValueOnce({ kind: "field", index: 2 })
    .mockResolvedValueOnce([{ ...project, name: "Finance", visibility: "private" }])
    .mockResolvedValueOnce(project);
  open();
  fireEvent.change(await screen.findByLabelText("Private report question"), { target: { value: "How much CAD?" } });
  fireEvent.click(screen.getByRole("button", { name: "Ask" }));
  expect(await screen.findByText("CAD · 120,000")).toBeTruthy();
  expect(screen.queryByText("Download CSV")).toBeNull();
  fireEvent.click(screen.getByText("Share in a project"));
  fireEvent.change(await screen.findByLabelText("Destination project"), { target: { value: project.version } });
  fireEvent.click(screen.getByText("Publish result link"));
  expect(await screen.findByText("Open project")).toBeTruthy();
  expect(action.mock.calls.at(-1)?.[0]).toBe("/publications/dec7/projects");
  expect(JSON.parse(action.mock.calls.at(-1)?.[2].body)).toEqual(project);
  load.mockResolvedValue({ status: "withdrawn" });
  fireEvent.focus(window);
  await screen.findByText("Report withdrawn");
  expect(screen.queryByText("CAD · 120,000")).toBeNull();
  expect(screen.queryByLabelText("Private report question")).toBeNull();
});

test("a draft survives focus for the same edition, but denied actions immediately clear the report", async () => {
  load.mockResolvedValue({ ...available, periods: [{ ...result, permissions: ["questions"], use: "reviewed" }] });
  open();
  fireEvent.change(await screen.findByLabelText("Private report question"), { target: { value: "How much CAD?" } });
  fireEvent.focus(window);
  expect(((await screen.findByLabelText("Private report question")) as HTMLInputElement).value).toBe("How much CAD?");
  action.mockRejectedValueOnce(
    new ApiError({ status: 404, method: "POST", path: "/publications/dec7/questions", message: "unavailable" })
  );
  load.mockResolvedValue({ status: "withdrawn" });
  fireEvent.click(screen.getByRole("button", { name: "Ask" }));
  await screen.findByText("Report withdrawn");
  expect(screen.queryByText("120,000")).toBeNull();
  expect(screen.queryByLabelText("Private report question")).toBeNull();
});

test("a refused export drops the displayed edition before the next scheduled check", async () => {
  load.mockResolvedValue({ ...available, periods: [{ ...result, permissions: ["export"], use: "reviewed" }] });
  open();
  const button = await screen.findByRole("button", { name: "Download CSV" });
  download.mockResolvedValueOnce({ status: 404 });
  load.mockResolvedValue({ status: "withdrawn" });
  fireEvent.click(button);
  await screen.findByText("Report withdrawn");
  expect(screen.queryByText("120,000")).toBeNull();
});

test("chat displays only matching published results and hides values after access is revoked", async () => {
  const { PublishedReports } = await import("../session-command-result");
  action.mockResolvedValueOnce([
    { reportId: "weekly", timing: available.timing, latest: result },
    { reportId: "other", timing: available.timing, latest: { ...result, title: "Other result" } }
  ]);
  render(<QueryClientProvider client={new QueryClient()}>
    <PublishedReports title="Weekly revenue" />
  </QueryClientProvider>);
  await screen.findByText("120,000");
  expect(screen.queryByText("Other result")).toBeNull();
  expect(screen.getByText("Refresh failed")).toBeTruthy();
  action.mockRejectedValueOnce(new Error("Access revoked"));
  fireEvent.focus(window);
  await screen.findByText(/Reports unavailable/);
  expect(screen.queryByText("120,000")).toBeNull();
});

test("a withdrawn latest edition cannot surface a value in chat", async () => {
  const { PublishedReports } = await import("../session-command-result");
  action.mockResolvedValueOnce([{
    reportId: "weekly", timing: { ...available.timing, state: "latest_withdrawn" }, latest: result
  }]);
  render(<QueryClientProvider client={new QueryClient()}>
    <PublishedReports title="" />
  </QueryClientProvider>);
  await screen.findByText("Latest result withdrawn");
  expect(screen.queryByText("120,000")).toBeNull();
});
