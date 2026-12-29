// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import InvitationPage from "./page";

const auth = vi.hoisted(() => ({ sessionUnavailable: true, retrySession: vi.fn(), user: null, isLoading: false }));
const api = vi.hoisted(() => ({ fetchAuthConfig: vi.fn(), previewInvitation: vi.fn() }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => auth }));
vi.mock("@/lib/local-auth-api", async original => ({
  ...await original<typeof import("@/lib/local-auth-api")>(), ...api
}));
vi.mock("@/lib/passkey-browser", () => ({ passkeysSupported: () => true }));

afterEach(cleanup);

test("retry keeps the captured invitation and waits for the real enrollment options", async () => {
  const secret = "a".repeat(43);
  window.history.replaceState(null, "", "/auth/invite#token=" + secret);
  let resolveConfig!: (value: { passkeys: boolean }) => void;
  api.fetchAuthConfig.mockReturnValue(new Promise(resolve => { resolveConfig = resolve; }));
  api.previewInvitation.mockResolvedValue({tenantName:"Test", role:"member", destination:"/"});
  const client = new QueryClient({ defaultOptions: { queries: {retry:false} } });
  const view = () => <QueryClientProvider client={client}><InvitationPage /></QueryClientProvider>;
  const {rerender} = render(view());
  fireEvent.click(await screen.findByText("Try again"));
  expect(auth.retrySession).toHaveBeenCalledOnce();
  expect(window.location.hash).toBe("");
  auth.sessionUnavailable = false;
  rerender(view());
  fireEvent.change(await screen.findByLabelText("Invited email"), {target:{value:"invite@example.test"}});
  fireEvent.click(screen.getByRole("button", {name:"Review invitation"}));
  fireEvent.click(await screen.findByText("Accept and set up account"));
  expect(api.previewInvitation).toHaveBeenCalledWith(secret, "invite@example.test");
  expect(screen.queryByLabelText("New password")).toBeNull();
  await act(async () => resolveConfig({passkeys:true}));
  const passkey = await screen.findByRole("radio", {name:/passkey/i});
  expect((passkey as HTMLInputElement).checked).toBe(true);
});
