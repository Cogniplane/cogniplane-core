// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { InvitationList } from "./invitation-list";

const api = vi.hoisted(() => ({ listInvitations: vi.fn(), listArchives: vi.fn(), fetchMySecurity: vi.fn(), stepUp: vi.fn(), createLocalMember: vi.fn() }));
vi.mock("../../../lib/local-auth-api", async original => ({
  ...await original<typeof import("../../../lib/local-auth-api")>(), ...api
}));

const offer = { invitationId: "one", revision: 1, role: "member", status: "pending", email: "new@example.test",
  displayName: null, delivery: "manual", expiresAt: "2027-01-01T00:00:00Z", destination: "/" };

function show() {
  const client = new QueryClient({defaultOptions:{queries:{retry:false}}});
  const view = (search: string) => <QueryClientProvider client={client}>
    <InvitationList actor={{userId:"one",role:"owner"}} search={search} />
  </QueryClientProvider>;
  const { rerender } = render(view(""));
  return { client, search: (value: string) => rerender(view(value)) };
}
afterEach(() => { cleanup(); vi.resetAllMocks(); });

test("changing the search resets both pages, including when the original search returns", async () => {
  api.listInvitations.mockResolvedValue(Array.from({length:26}, (_, i) => ({...offer, invitationId: String(i)})));
  api.listArchives.mockResolvedValue(Array.from({length:26}, (_, i) => ({userId:String(i), email:null})));
  const { search } = show();
  fireEvent.click(await screen.findByText("More invitations"));
  fireEvent.click(await screen.findByText("More archived accounts"));
  expect(api.listInvitations).toHaveBeenLastCalledWith(false, 25, "");
  expect(api.listArchives).toHaveBeenLastCalledWith(25, "");
  search("b");
  search("");
  expect(api.listInvitations).toHaveBeenLastCalledWith(false, 0, "");
  expect(api.listArchives).toHaveBeenLastCalledWith(0, "");
  expect(screen.queryByText("Previous invitations")).toBeNull();
  expect(screen.queryByText("Previous archived accounts")).toBeNull();
});

test("a refresh removing an invitation leaves the manager's confirmation open", async () => {
  api.listInvitations.mockResolvedValueOnce([offer]).mockResolvedValue([]);
  api.listArchives.mockResolvedValue([]);
  api.fetchMySecurity.mockResolvedValue({ totpEnabled:false, passkeyCount:0 });
  const { client } = show();
  fireEvent.click(await screen.findByText("Reissue"));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name:"Reissue" }));
  await screen.findByLabelText("Your password");
  await client.invalidateQueries({ queryKey: ["admin"] });
  await waitFor(() => expect(screen.queryByText("Revoke")).toBeNull());
  expect(screen.getByRole("dialog", { name:/Invite new@example.test/ })).toBeTruthy();
});

test("invitation history is separate and a failed archive read leaves invitations usable", async () => {
  api.listInvitations.mockResolvedValueOnce([offer]).mockResolvedValue([{...offer, status:"accepted"}]);
  api.listArchives.mockRejectedValue(new Error("offline"));
  show();
  expect(await screen.findByText(/Could not load archived/)).toBeTruthy();
  expect(await screen.findByText("Revoke")).toBeTruthy();
  fireEvent.click(screen.getByText("Invitation history"));
  expect(await screen.findByText("accepted")).toBeTruthy();
  expect(api.listInvitations).toHaveBeenLastCalledWith(true, 0, "");
});

test("a legacy display name cannot block an archived person's return", async () => {
  api.listInvitations.mockResolvedValue([]);
  api.listArchives.mockResolvedValue([{ userId: "old", email: "old@example.test", displayName: "Old\nName" }]);
  api.fetchMySecurity.mockResolvedValue({ totpEnabled: true, passkeyCount: 0 });
  api.stepUp.mockResolvedValue("proof");
  api.createLocalMember.mockResolvedValue({});
  show();
  fireEvent.click(await screen.findByText("Invite back"));
  fireEvent.change(await screen.findByLabelText("Code from your authenticator app"), { target: { value: "123456" } });
  fireEvent.click(screen.getByRole("button", { name: "Request return" }));
  await waitFor(() => expect(api.createLocalMember).toHaveBeenCalledWith({
    email: "old@example.test", returnUserId: "old", role: "member", replace: undefined
  }, "proof"));
});

test("operators can see the current return revision during an invitation list outage", async () => {
  api.listInvitations.mockRejectedValue(new Error("offline"));
  api.listArchives.mockResolvedValue([{ userId:"old", email:"old@example.test", displayName:null,
    invitationId:"return-id",revision:4,needsOperator:true }]);
  show();
  expect(await screen.findByText(/Could not load invitations/)).toBeTruthy();
  expect(await screen.findByText(/Invitation return-id · Revision 4/)).toBeTruthy();
  expect(screen.getByText("Restart return")).toBeTruthy();
});
