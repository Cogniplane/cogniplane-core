// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ApiError } from "../lib/api-client";
import { Teams } from "./teams";

const call = vi.hoisted(() => vi.fn());
vi.mock("../lib/api-client", async (original) => ({
  ...(await original<typeof import("../lib/api-client")>()),
  requestJson: call
}));
vi.mock("../lib/auth-context", () => ({ useAuth: () => ({ user: { tenantId: "tenant", userId: "alex" } }) }));
vi.mock("../lib/dev-mode", () => ({ DEV_MODE: false }));

const directory = {
  admin: true,
  mine: [],
  teams: [
    {
      teamId: "orders",
      name: "Orders",
      preset: "builder",
      assignments: [{ duty: "member", pending: true, userId: "priya" }]
    }
  ],
  people: [{ userId: "priya", name: "Priya", active: true, presets: [] }]
};
const preview = {
  version: "reviewed",
  team: "Orders",
  person: "Priya",
  preset: "builder",
  pending: false,
  retainedBy: ["Finance"],
  resources: [{ name: "Sales", kind: "dataset", lost: [], gained: [], retained: ["create_application"] }]
};
function open(initialTeam?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <Teams initialTeam={initialTeam} />
    </QueryClientProvider>
  );
}
afterEach(() => {
  cleanup();
  call.mockReset();
});

test("a stale team link waits for a new selection before showing another team's requests", async () => {
  call.mockResolvedValue(directory);
  open("unavailable");
  await screen.findByText("The selected team is unavailable.");
  expect(screen.queryByRole("button", { name: "Review request" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Orders/ }));
  expect(screen.getByRole("button", { name: "Review request" })).toBeTruthy();
});

test("a stale team link does not block an owner's connection review", async () => {
  const data = { ...directory, owner: true, connections: [{ id: "erp", name: "ERP", teamId: null }] };
  call.mockResolvedValueOnce(data).mockResolvedValueOnce(preview).mockResolvedValueOnce(preview).mockResolvedValue(data);
  open("unavailable");
  fireEvent.change(await screen.findByLabelText("Managing team"), { target: { value: "orders" } });
  fireEvent.click(await screen.findByRole("button", { name: "Change connection managers" }));
  await screen.findByText("Change saved.");
  expect(JSON.parse(call.mock.calls[2]![2].body)).toEqual({
    version: preview.version, change: { kind: "connection", teamId: "orders", serverId: "erp" }
  });
  expect(screen.queryByRole("button", { name: "Review request" })).toBeNull();
});

test("review shows what remains and a stale change requires another preview", async () => {
  call
    .mockResolvedValueOnce(directory)
    .mockResolvedValueOnce(preview)
    .mockRejectedValueOnce(
      new ApiError({ code: "team_changed", status: 409, path: "/teams/changes", method: "POST", message: "stale" })
    )
    .mockResolvedValue(directory);
  open();
  fireEvent.click(await screen.findByRole("button", { name: "Review request" }));
  expect(await screen.findByText(/Also assigned through Finance/)).toBeTruthy();
  expect(screen.getByText(/Keeps · create applications/)).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Approve membership" })).toBe(document.activeElement);
  expect(call).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole("button", { name: "Approve membership" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Access changed");
  expect(screen.queryByRole("button", { name: "Approve membership" })).toBeNull();
  expect(JSON.parse(call.mock.calls[2]![2].body)).toEqual({
    version: "reviewed",
    change: { kind: "roster", action: "approve", userId: "priya", duty: "member", teamId: "orders" }
  });
});

test("a team manager can request membership but cannot approve or grant management", async () => {
  call
    .mockResolvedValueOnce({ ...directory, admin: false, teams: [{ ...directory.teams[0], assignments: [] }] })
    .mockResolvedValueOnce({
      ...preview,
      pending: true,
      retainedBy: [],
      resources: [{ kind: "dataset", name: null, gained: ["create_application"], lost: [], retained: [] }]
    });
  open();
  const select = await screen.findByRole("combobox", { name: /Person/ });
  expect(screen.queryByText("New team")).toBeNull();
  expect(screen.queryByText("Assignment")).toBeNull();
  fireEvent.change(select, { target: { value: "priya" } });
  fireEvent.click(screen.getByRole("button", { name: "Review addition" }));
  expect(await screen.findByText(/administrator must approve/)).toBeTruthy();
  expect(screen.getByText("Restricted CSV")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(call).toHaveBeenCalledTimes(2);
});

test("a member sees their own pending assignment without management controls", async () => {
  call.mockResolvedValue({
    admin: false,
    mine: [{ team: "Orders", preset: "builder", pending: true }],
    teams: [],
    people: []
  });
  open();
  expect(await screen.findByText(/Orders · Builder · Pending approval/)).toBeTruthy();
  expect(screen.queryByRole("navigation")).toBeNull();
});

test("removal shows the report count without disclosing titles", async () => {
  call
    .mockResolvedValueOnce({
      ...directory,
      teams: [{ ...directory.teams[0], assignments: [{ duty: "member", pending: false, userId: "priya" }] }]
    })
    .mockResolvedValueOnce({ ...preview, reportsLost: 1, resources: [] });
  open();
  fireEvent.click(await screen.findByRole("button", { name: "Remove member Priya" }));
  expect(await screen.findByText(/Loses access to 1 report, including past results/)).toBeTruthy();
  expect(screen.queryByText(/No current resource permissions change/)).toBeNull();
});

test("a suspended report directs the manager to the report owner", async () => {
  call.mockResolvedValueOnce(directory)
    .mockRejectedValueOnce(new ApiError({code:"team_report_stale",status:409,method:"POST",path:"/teams/preview",message:"stale"}))
    .mockResolvedValue(directory);
  open();
  fireEvent.click(await screen.findByRole("button", { name: "Review request" }));
  expect(await screen.findByText(/Ask the report owner/)).toBeTruthy();
});

test("approval explains the reader limit instead of suggesting a stale preview", async () => {
  call
    .mockResolvedValueOnce(directory)
    .mockRejectedValueOnce(
      new ApiError({
        code: "team_report_limit",
        status: 409,
        method: "POST",
        path: "/teams/preview",
        message: "limit"
      })
    )
    .mockResolvedValue(directory);
  open();
  fireEvent.click(await screen.findByRole("button", { name: "Review request" }));
  expect(await screen.findByText(/would exceed 100 readers/)).toBeTruthy();
});

test("reactivation shows how to renew a continuing seat", async () => {
  call.mockResolvedValue({
    ...directory,
    teams: [
      { ...directory.teams[0], assignments: [{ duty: "member", pending: false, userId: "priya", needsRenewal: true }] }
    ]
  });
  open();
  expect(await screen.findByText(/Continuing reports exclude this seat/)).toBeTruthy();
});
