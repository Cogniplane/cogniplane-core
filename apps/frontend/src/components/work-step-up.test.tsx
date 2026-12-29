// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { setAccessToken, setStepUpPrompt, StepUpCancelledError } from "../lib/api-client";
import { ShareProject } from "./share-project";
import { Teams } from "./teams";

vi.mock("../lib/auth-context", () => ({ useAuth: () => ({ user: { tenantId: "tenant", userId: "alex" } }) }));
vi.mock("../lib/dev-mode", () => ({ DEV_MODE: false, DEV_USER_ID: "", DEV_TENANT_ID: "" }));

const cancel = vi.fn(async () => {
  throw new StepUpCancelledError();
});
const audience = {
  version: "first",
  canInvite: true,
  organization: null,
  people: [],
  shares: [],
  teams: [{ id: "orders", name: "Orders", members: [], descendants: [] }]
};
const directory = {
  admin: true,
  mine: [],
  people: [{ userId: "priya", name: "Priya", active: true, presets: [] }],
  teams: [
    {
      teamId: "orders",
      name: "Orders",
      preset: "builder",
      assignments: [{ duty: "member", pending: true, userId: "priya" }]
    }
  ]
};
const preview = {
  version: "checked",
  team: "Orders",
  person: "Priya",
  preset: "builder",
  pending: false,
  retainedBy: [],
  resources: []
};
beforeEach(() => {
  setAccessToken("test");
  setStepUpPrompt(cancel);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      switch (new URL(input).pathname) {
        case "/work/audience":
          return Response.json(audience);
        case "/teams":
          return Response.json(directory);
        case "/teams/preview":
          return Response.json(preview);
        case "/work/changes":
          return Response.json({ error: "step_up_required", action: "project.access" }, { status: 403 });
        case "/teams/changes":
          return Response.json({ error: "step_up_required", action: "team.change" }, { status: 403 });
        default:
          throw new Error("Unexpected route");
      }
    })
  );
});
afterEach(() => {
  cleanup();
  setStepUpPrompt(null);
  setAccessToken(null);
  cancel.mockClear();
  vi.unstubAllGlobals();
});

test("a changed audience resets confirmation, and cancelling verification keeps the draft", async () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ShareProject name="Sales" projectId="p" owner />
    </QueryClientProvider>
  );
  fireEvent.click(await screen.findByText("Share and manage access"));
  fireEvent.change(await screen.findByLabelText(/^Action/), { target: { value: "team" } });
  fireEvent.change(screen.getByLabelText(/^Recipient/), { target: { value: "orders" } });
  fireEvent.change(screen.getByLabelText(/^Message/), { target: { value: "Monthly close" } });
  fireEvent.click(screen.getByLabelText(/^I confirm/));
  fireEvent.click(screen.getByLabelText(/^Include subteams/));
  expect((screen.getByLabelText(/^I confirm/) as HTMLInputElement).checked).toBe(false);
  expect(screen.getByDisplayValue("Monthly close")).toBeTruthy();
  fireEvent.click(screen.getByLabelText(/^I confirm/));
  fireEvent.click(screen.getByText("Grant access"));
  await waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  await waitFor(() => expect((screen.getByText("Grant access") as HTMLButtonElement).disabled).toBe(false));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(/Could not save/)).toBeNull();
  expect(screen.getByDisplayValue("Monthly close")).toBeTruthy();
});

test("cancelling verification keeps the reviewed team change open", async () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Teams />
    </QueryClientProvider>
  );
  fireEvent.click(await screen.findByRole("button", { name: "Review request" }));
  fireEvent.click(await screen.findByRole("button", { name: "Approve membership" }));
  await waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  await waitFor(() => expect(screen.getByRole("button", { name: "Approve membership" })).toBeTruthy());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(3);
});

test("losing ownership drops the cached directory from the open share dialog", async () => {
  const client = new QueryClient();
  const form = (owner: boolean) => (
    <QueryClientProvider client={client}>
      <ShareProject name="Sales" projectId="p" owner={owner} />
    </QueryClientProvider>
  );
  const view = render(form(true));
  fireEvent.click(screen.getByText("Share and manage access"));
  expect(await screen.findByText(/Current audience/)).toBeTruthy();
  view.rerender(form(false));
  expect(screen.queryByText(/Current audience/)).toBeNull();
  expect(screen.getByText("Send request")).toBeTruthy();
});
