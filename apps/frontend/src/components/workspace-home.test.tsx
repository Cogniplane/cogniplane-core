// @vitest-environment jsdom
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

import HomePage from "../app/page";

const auth = vi.hoisted(() => ({
  user: { userId: "user", tenantId: "tenant", role: "owner", tenantName: "Acme", setupMode: undefined as "personal" | "organization" | undefined },
  dismissSetup: vi.fn()
}));
const reports = vi.hoisted(() => vi.fn(async (): Promise<unknown[]> => []));
vi.mock("../lib/reports-api", async (original) => ({
  ...await original<typeof import("../lib/reports-api")>(), listSharedReports: reports
}));
const reviews = vi.hoisted(() => vi.fn(async (): Promise<unknown[]> => []));
const tasks = vi.hoisted(() => vi.fn(async (): Promise<{ assignments: unknown[]; refreshes: unknown[] }> => ({ assignments: [], refreshes: [] })));
vi.mock("../lib/applications-api", () => ({ publicationTasks: reviews, reportTasks: tasks }));
const inbox = vi.hoisted(() => vi.fn(async (): Promise<unknown[]> => []));
const requestJson = vi.hoisted(() => vi.fn());
const fetchModels = vi.hoisted(() => vi.fn());
vi.mock("../lib/auth-context", () => ({ useAuth: () => auth }));
vi.mock("../lib/api-client", async (original) => ({
  ...await original<typeof import("../lib/api-client")>(),
  fetchModels,
  requestJson: (path: string, ...args: unknown[]) => path === "/work/inbox" ? inbox() : requestJson(path, ...args)
}));
vi.mock("../lib/auth-guard", () => ({ AuthGuard: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("./chat-shell", () => ({ ChatShell: () => <p>Session workspace</p> }));
vi.mock("./keyboard-shortcuts-dialog", () => ({ openKeyboardShortcuts: vi.fn() }));

async function open(params: Record<string, string> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}>{await HomePage({ searchParams: Promise.resolve(params) })}</QueryClientProvider>);
  return client;
}

afterEach(() => {
  cleanup();
  auth.user.role = "owner";
  auth.user.setupMode = undefined;
  auth.dismissSetup.mockReset();
  fetchModels.mockReset();
});

test("Inbox keeps notices open during refresh and routes decisions to the right project or team", async () => {
  fetchModels.mockResolvedValue({models:[]});
  inbox.mockResolvedValueOnce([
    {id:"1",kind:"project",title:"Orders",target:"p1"},
    {id:"2",kind:"team",title:"Accounts",target:"t2"},
    {id:"3",kind:"notice",title:"Viewer granted",target:"p3"}
  ]);
  const client = await open();
  expect((await screen.findByText(/Orders · Review access request/)).getAttribute("href")).toBe("/projects?project=p1&view=settings");
  expect(screen.getByText(/Accounts · Review membership/).getAttribute("href")).toBe("/teams?team=t2");
  const summary = screen.getByText(/Recent access changes/);
  fireEvent.click(summary);
  inbox.mockReturnValueOnce(new Promise(()=>{}));
  await act(async () => {
    void client.invalidateQueries({ queryKey: ["inbox"] });
    // Let React render the fetching state before checking the links.
    await new Promise<void>(resolve => notifyManager.schedule(resolve));
  });
  expect(client.isFetching({ queryKey: ["inbox"] })).toBe(1);
  expect(screen.getByText(/Orders · Review access request/)).toBeTruthy();
  expect(screen.getByText(/Accounts · Review membership/)).toBeTruthy();
  expect(screen.getByText(/Recent access changes/).closest("details")?.open).toBe(true);
});

test("Inbox distinguishes corrections and hides deliveries until access is checked again", async () => {
  fetchModels.mockResolvedValue({ models: [] });
  const notice = { id: "1", kind: "notice", title: "Viewer granted", target: "p3" };
  const report = { kind: "report", title: "Orders · Reference time 7 Dec", target: "sales" };
  const first = { ...report, id: "sales-00000001" };
  const correction = { ...report, id: "sales-00000002" };
  inbox.mockResolvedValueOnce([notice, first, correction, {id:"2",kind:"project",title:"Orders",target:"p1"}]);
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  try {
    await open();
    expect((await screen.findByText(/Orders.*Edition 00000001/)).getAttribute("href"))
      .toBe("/reports/sales/periods/sales-00000001");
    expect(screen.getByText(/Orders.*Edition 00000002/)).toBeTruthy();
    fireEvent.click(screen.getByText(/Recent access changes/));
    online.mockReturnValue(false);
    fireEvent(window, new Event("offline"));
    expect(screen.queryByText(/Orders.*Edition/)).toBeNull();
    expect(screen.queryByText(/Orders · Review access request/)).toBeNull();
    expect(screen.getByText(/Recent access changes/).closest("details")?.open).toBe(true);
    inbox.mockResolvedValueOnce([notice, correction]);
    online.mockReturnValue(true);
    fireEvent(window, new Event("online"));
    expect(await screen.findByText(/Orders.*Edition 00000002/)).toBeTruthy();
    expect(screen.queryByText(/Orders.*Edition 00000001/)).toBeNull();
    inbox.mockReturnValueOnce(new Promise(() => {}));
    fireEvent.focus(window);
    expect(screen.queryByText(/Orders.*Edition/)).toBeNull();
    expect(screen.getByText(/Recent access changes/).closest("details")?.open).toBe(true);
  } finally {
    online.mockRestore();
  }
});

test("Home links to the missed run without exposing its result or a source link", async () => {
  auth.user.role = "member";
  fetchModels.mockResolvedValue({ models: [] });
  tasks.mockResolvedValueOnce({ assignments:[], refreshes:[
    {applicationId:"weekly",name:"Weekly revenue",cause:"stale",runId:"failed-2"},
    {applicationId:"finance",name:"Finance",cause:"access",sourceOwner:"Léa"}
  ]});
  await open();
  expect((await screen.findByRole("link",{name:/Weekly revenue.*CSV is out of date/})).getAttribute("href"))
    .toBe("/applications/weekly?run=failed-2");
  expect(screen.getByText(/Ask Léa for source access/)).toBeTruthy();
  expect(screen.queryByRole("link",{name:/Finance/})).toBeNull();
});

test("Home links an overdue first publication without a value or a fabricated period",async()=>{
  auth.user.role="member";
  fetchModels.mockResolvedValue({models:[]});
  reports.mockResolvedValueOnce([{reportId:"revenue",title:"Sales",latest:null,timing:{state:"late"}}]);
  await open();
  expect((await screen.findByRole("link",{name:/Sales.*Refresh late.*No result/})).getAttribute("href")).toBe("/reports/revenue");
});

test("Home describes availability after reapproval without inferring publication history", async () => {
  auth.user.role = "member";
  fetchModels.mockResolvedValue({ models: [] });
  reports.mockResolvedValueOnce([{
    reportId: "revenue", title: "Sales", latest: null, timing: { state: "failed" }
  }]);
  await open();
  const link = await screen.findByRole("link", { name: /Sales.*Refresh failed.*No result is available yet/ });
  expect(link.textContent).not.toMatch(/published|withdrawn/i);
});

test("Home distinguishes a withdrawn edition from a report awaiting its first result", async () => {
  auth.user.role = "member";
  fetchModels.mockResolvedValue({ models: [] });
  reports.mockResolvedValueOnce([{
    reportId: "revenue", title: "Sales", latest: null, timing: { state: "failed", latestWithdrawn: true }
  }]);
  await open();
  const link = await screen.findByRole("link", { name: /Sales.*Refresh failed.*Latest result withdrawn/ });
  expect(link.getAttribute("href")).toBe("/reports/revenue");
  expect(screen.getByText("No replacement result is available.")).toBeTruthy();
  expect(screen.queryByText(/No result has been published yet/)).toBeNull();
});

test("Home with AI off links the exact result and removes it when the grant changes", async () => {
  auth.user.role = "member";
  fetchModels.mockResolvedValue({ models: [], workspace: { mail: false, sandbox: false, applicationExecutors: [] } });
  reports.mockResolvedValueOnce([{
    reportId: "revenue",
    latest: {
      title: "Sales", publishedAt: "2026-12-07T09:05:00Z", publicationId: "dec7",
      classification: "internal", fields: [{ label: "CAD", type: "number", value: 120000 }]
    },
    timing: { state: "failed" }
  }]);
  await open();
  const link = await screen.findByRole("link", { name: /Sales.*Refresh failed.*120,000/ });
  expect(link.getAttribute("href")).toBe("/reports/revenue/periods/dec7");
  expect(screen.queryByRole("link", { name: /^Chat/ })).toBeNull();
  fireEvent.focus(window);
  expect(screen.queryByText("120,000")).toBeNull();
});

test("Home links the assigned reviewer to the publication without opening the application", async () => {
  reviews.mockResolvedValueOnce([{ applicationId: "revenue", name: "Weekly revenue", kind: "calculation" }]);
  fetchModels.mockResolvedValue({ models: [] });
  await open();
  expect((await screen.findByRole("link", { name: /Weekly revenue.*Review calculation/ })).getAttribute("href"))
    .toBe("/applications/revenue/publication");
});

test("Home keeps work, account and People available without optional services", async () => {
  fetchModels.mockResolvedValue({ models: [], workspace: { mail: false, sandbox: false, applicationExecutors: [] } });
  await open();
  expect(await screen.findByText("Paused")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Jump to…" })).toBeTruthy();
  expect(screen.getByRole("link", { name: /^Applications/ }).getAttribute("href")).toBe("/applications");
  expect(screen.getByRole("link", { name: /^People/ }).getAttribute("href")).toBe("/admin/users");
  expect(screen.getByRole("link", { name: /^Account security/ })).toBeTruthy();
  expect(screen.queryByRole("link", { name: /^Chat/ })).toBeNull();
});

test("a manager can send and check a test email from Home", async () => {
  fetchModels.mockResolvedValue({ models: [], workspace: { mail: true, sandbox: false, applicationExecutors: [] } });
  requestJson.mockResolvedValueOnce({status:"queued"}).mockResolvedValueOnce({status:"sent"});
  await open();
  fireEvent.click(await screen.findByText("Send me a test email"));
  fireEvent.click(await screen.findByText("Check delivery"));
  expect(await screen.findByText(/accepted the test/)).toBeTruthy();
  expect(requestJson.mock.calls.map(c => c[2].method ?? "GET")).toEqual(["POST","GET"]);
});

test("an expired test email can be sent again", async () => {
  fetchModels.mockResolvedValue({ models: [], workspace: { mail: true, sandbox: false, applicationExecutors: [] } });
  requestJson.mockResolvedValueOnce({status:"expired"});
  await open();
  fireEvent.click(await screen.findByText("Send me a test email"));
  expect(await screen.findByText(/expired before delivery/)).toBeTruthy();
});

test("a service error is retryable and a member sees only workspace links", async () => {
  auth.user.role = "member";
  fetchModels.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ models: [{ id: "test" }] });
  await open();
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.getByRole("link", { name: /^Projects/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect((await screen.findByRole("link", { name: /^Chat/ })).getAttribute("href")).toBe("/?chat=1");
  expect(screen.queryByRole("link", { name: /^People/ })).toBeNull();
});

test.each(["session", "newSession", "chat"])("the %s link still opens chat", async (key) => {
  await open({ [key]: "1" });
  expect(screen.getByText("Session workspace")).toBeTruthy();
  expect(fetchModels).not.toHaveBeenCalled();
});

test.each([
  ["personal", "Get started on your own", "/projects"],
  ["organization", "Set up your organization", "/admin/users"]
] as const)("the %s checklist orders the next actions and lets the owner retry dismissal", async (mode, title, first) => {
  auth.user.setupMode = mode;
  auth.dismissSetup.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(undefined);
  fetchModels.mockResolvedValue({ models: [], workspace: { mail: false, sandbox: false, applicationExecutors: [] } });
  await open();
  const checklist = within(await screen.findByRole("region", { name: title }));
  expect(checklist.getAllByRole("link")[0].getAttribute("href")).toBe(first);
  const dismiss = checklist.getByRole("button", { name: "Dismiss checklist" });
  fireEvent.click(dismiss);
  await checklist.findByRole("alert");
  fireEvent.click(dismiss);
  expect(auth.dismissSetup).toHaveBeenCalledTimes(2);
});

test("a local worker cannot advertise shared report delivery when E2B is unavailable", async () => {
  fetchModels.mockResolvedValue({ models: [], workspace: { mail: false, sandbox: false, applicationExecutors: ["local_duckdb"] } });
  await open();
  expect(await screen.findByText("Local only")).toBeTruthy();
  expect(screen.getByText(/Shared report updates are paused/)).toBeTruthy();
  expect(screen.queryByText("Worker available")).toBeNull();
});
