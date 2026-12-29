// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";

import { ApiError } from "../lib/api-client";
import { BulkInvite } from "./admin/people/bulk-invite";
import { SessionReviews } from "./session-reviews";
import { ShareProject } from "./share-project";

const { post, revoke, read } = vi.hoisted(() => ({ post: vi.fn(), revoke: vi.fn(), read: vi.fn() }));
vi.mock("../lib/auth-context", () => ({ useAuth: () => ({ user: { tenantId: "org", userId: "alex" } }) }));
vi.mock("../lib/api-client", async original => ({
  ...await original<typeof import("../lib/api-client")>(),
  requestJson: (path: string, _schema: unknown, init: RequestInit) =>
    init.method === "POST" ? post(path, JSON.parse(String(init.body))) : read(path),
  requestEmpty: (path: string, init: RequestInit) => revoke(path, JSON.parse(String(init.body)))
}));

function open(view: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}>{view}</QueryClientProvider>);
  onTestFinished(() => client.clear());
}
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const cancelled = new ApiError({ code: "step_up_cancelled", status: 403, method: "POST", path: "/", message: "" });
const change = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = (text: string) => fireEvent.click(screen.getByText(text, { selector: "button" }));

test("bulk invitations preview unique addresses, report per-address failures and reset private links", async () => {
  open(<BulkInvite />);
  click("Invite several people");
  const upload = await screen.findByLabelText(/upload CSV/);
  fireEvent.change(upload, { target: { files: [] } });
  fireEvent.change(upload, { target: { files: [{ size: 65537 }] } });
  expect(screen.getByRole("alert").textContent).toMatch(/64 KB/);
  change(/Paste addresses/, "not an email");
  expect(screen.queryByText(/as members/)).toBeNull();
  const emails = ["a@example.org", "b@example.org", "c@example.org"];
  const text = 'Email\r\n"A@EXAMPLE.ORG"\na@example.org;b@example.org,c@example.org';
  fireEvent.change(upload, { target: { files: [{ size: text.length, text: async () => text }] } });
  const send = await screen.findByText("Invite 3 as members");
  post.mockRejectedValueOnce(cancelled).mockRejectedValueOnce(new Error()).mockResolvedValueOnce([
    { email: emails[0], status: "manual", link: "private-link" },
    { email: emails[1], status: "failed", reason: "invitation_exists" },
    { email: emails[2], status: "failed", reason: "email_in_use" }
  ]);
  fireEvent.click(send);
  await waitFor(() => expect(send.hasAttribute("disabled")).toBe(false));
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(send);
  expect(await screen.findByText(/Could not confirm delivery/)).toBeTruthy();
  fireEvent.click(send);
  expect(await screen.findByDisplayValue("private-link")).toBeTruthy();
  expect(post).toHaveBeenLastCalledWith("/tenant/members/bulk", { emails });
  expect(screen.getByText(/Invitation already pending/)).toBeTruthy();
  expect(screen.getByText(/Address unavailable/)).toBeTruthy();
  click("Start another batch");
  expect(screen.queryByDisplayValue("private-link")).toBeNull();
  expect((screen.getByLabelText(/Paste addresses/) as HTMLTextAreaElement).value).toBe("");
});

test("exceptional access separates a reviewer's decisions from the requester's actions", async () => {
  const entry = { who: "Alex", purpose: "incident", until: "2027-01-10T10:00:00Z", sessionId: "s/a" };
  read.mockResolvedValue([
    { ...entry, id: "mine", mine: true, state: "approved" },
    { ...entry, id: "new", mine: true, state: "pending" },
    { ...entry, id: "other", mine: false, state: "pending", sessionId: "other-session" }
  ]);
  open(<SessionReviews sessionId="requested" />);
  expect((await screen.findByText("Open session")).getAttribute("href")).toBe("/admin/sessions/s%2Fa");
  change(/Purpose/, "recovery");
  post.mockRejectedValueOnce(cancelled).mockRejectedValueOnce(new Error());
  click("Request access");
  await waitFor(() => expect(screen.getByText("Request access").hasAttribute("disabled")).toBe(false));
  expect(post).toHaveBeenCalledWith("/work/reviews", { sessionId: "requested", purpose: "recovery" });
  expect(screen.queryByRole("alert")).toBeNull();
  click("Approve");
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(post).toHaveBeenLastCalledWith("/work/reviews", { id: "other", decision: "approve" });
  for (const [label, id, decision] of [["Decline", "other", "decline"], ["Cancel request", "new", "close"], ["Close access", "mine", "close"]] as const) {
    click(label);
    await waitFor(() => expect(screen.getByText(label).hasAttribute("disabled")).toBe(false));
    expect(post).toHaveBeenLastCalledWith("/work/reviews", { id, decision });
    expect(screen.queryByRole("alert")).toBeNull();
  }
});

const until = "2027-03-01T12:00:00.000Z";
const invitation = { invitationId: "inv", revision: 2, email: "pat@example.org", expiresAt: until };
const audience = {
  version: "v1", canInvite: true, organization: "viewer", invitations: [invitation],
  people: [{ id: "pat", name: "Pat", direct: "viewer", effective: "editor" }],
  teams: [{ id: "ops", name: "Operations", members: ["pat"], descendants: ["pat"] }],
  shares: [
    { id: "pending", userId: "pat", state: "pending", role: "editor", until, reason: "Closing" },
    { id: "team", teamId: "ops", role: "editor", state: "granted", recursive: true },
    { id: "direct", userId: "pat", role: "viewer", state: "granted" }
  ]
};
async function share() {
  read.mockResolvedValue(audience);
  open(<ShareProject name="Sales" owner projectId="sales" />);
  click("Share and manage access");
  await screen.findByText(/Current audience/);
}
function confirm(label: string) {
  fireEvent.click(screen.getByLabelText(/^I confirm/));
  click(label);
}

test("project owners see overlapping grants and approve the exact role and deadline", async () => {
  await share();
  expect(screen.getByText(/after removal · editor/)).toBeTruthy();
  expect(screen.getByText(/after removal · viewer/)).toBeTruthy();
  click("Review");
  expect((screen.getByLabelText(/Ends at/) as HTMLInputElement).required).toBe(true);
  confirm("Approve access");
  expect(await screen.findByText("Access updated.")).toBeTruthy();
  expect(post).toHaveBeenLastCalledWith("/work/changes", {
    projectId: "sales", version: "v1", change: { kind: "approve", id: "pending", history: true, role: "editor", until }
  });
  click("Decline");
  await waitFor(() => expect(post).toHaveBeenLastCalledWith("/work/changes", expect.objectContaining({
    change: { kind: "decline", id: "pending" }
  })));
  await waitFor(() => expect(screen.getByText("Decline").hasAttribute("disabled")).toBe(false));
  fireEvent.click(screen.getAllByText("Remove grant")[0]!);
  expect(post).toHaveBeenLastCalledWith("/work/changes", expect.objectContaining({ change: { kind: "revoke", id: "team" } }));
});

test("ownership transfer requires a selected person and a new confirmation", async () => {
  await share();
  change(/^Action/, "transfer");
  change(/^Recipient/, "pat");
  expect(screen.getByText(/You will become an editor/)).toBeTruthy();
  confirm("Transfer ownership");
  expect(await screen.findByText("Access updated.")).toBeTruthy();
  expect(post).toHaveBeenCalledWith("/work/changes", {
    projectId: "sales", version: "v1", change: { kind: "transfer", id: "pat", history: true }
  });
});

test("replacing and revoking a viewer invitation bind the displayed revision", async () => {
  await share();
  const replace = { invitationId: "inv", revision: 2 };
  click("Reissue");
  expect((screen.getByLabelText("Email") as HTMLInputElement).readOnly).toBe(true);
  post.mockResolvedValueOnce({ link: { url: "manual-link" } });
  confirm("Replace invitation");
  expect(await screen.findByDisplayValue("manual-link")).toBeTruthy();
  expect(post).toHaveBeenCalledWith("/tenant/members", {
    projectId: "sales", role: "member", email: invitation.email, history: true, replace
  });
  revoke.mockRejectedValueOnce(new Error());
  click("Revoke invitation");
  expect(await screen.findByText(/Could not revoke/)).toBeTruthy();
  click("Revoke invitation");
  expect(await screen.findByText("Invitation revoked.")).toBeTruthy();
  expect(revoke).toHaveBeenCalledWith("/tenant/members", { projectId: "sales", revoke: replace });
  expect(screen.queryByDisplayValue("manual-link")).toBeNull();
  change(/^Action/, "invite");
  change(/^Email/, "new@example.org");
  post.mockRejectedValueOnce(new Error()).mockResolvedValueOnce({});
  confirm("Send invitation");
  expect(await screen.findByText(/Could not invite/)).toBeTruthy();
  click("Send invitation");
  expect(await screen.findByText("Invitation queued.")).toBeTruthy();
});

test("a member can correct a request after a failed save and sees an existing request", async () => {
  open(<ShareProject name="Sales" owner={false} projectId="sales" />);
  click("Request access");
  await screen.findByText("Send request");
  change(/^Reason/, "Cover the close");
  change(/^Role/, "editor");
  change(/^Ends at/, "2027-04-01T10:00");
  post.mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new ApiError({
    code: "request_pending", status: 409, message: "", method: "POST", path: "/work/requests"
  }));
  click("Send request");
  expect(await screen.findByText(/Could not save/)).toBeTruthy();
  click("Send request");
  expect(await screen.findByText(/already have a pending request/)).toBeTruthy();
  click("Send request");
  expect(await screen.findByText("Request sent to project owners.")).toBeTruthy();
  expect(post).toHaveBeenLastCalledWith("/work/requests", {
    projectId: "sales", reason: "Cover the close", role: "editor", until: new Date("2027-04-01T10:00").toISOString()
  });
});
