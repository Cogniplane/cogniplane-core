// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import SettingsMicrosoftPage from "./microsoft-settings";

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }));

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

afterEach(() => {
  cleanup();
  client.clear();
  vi.unstubAllGlobals();
});

function showSuspendedConnection(email: string | null) {
  const connection = {
    microsoftUserId: "account-23", microsoftEmail: email, microsoftDisplayName: "Alex",
    scopes: [], suspended: true, connectedAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z",
    lastUsedAt: null, accessTokenExpiresAt: null, refreshTokenExpiresAt: null
  };
  const request = vi.fn(async (url: string, init: RequestInit) => {
    if (new URL(url).pathname === "/me/microsoft-connection/confirm" && init.method === "POST") {
      connection.suspended = false;
      return new Response(null, { status: 204 });
    }
    return Response.json({ configured: true, userConnection: connection });
  });
  vi.stubGlobal("fetch", request);
  render(<QueryClientProvider client={client}><SettingsMicrosoftPage /></QueryClientProvider>);
  return request;
}

it("confirms the account shown and reloads its suspension status", async () => {
  const request = showSuspendedConnection("alex@example.com");
  const confirm = await screen.findByRole("button", { name: "Confirm connection" });
  expect(screen.getByText(/confirm only if you connected the Microsoft account alex@example.com/i)).toBeTruthy();
  fireEvent.click(confirm);

  await waitFor(() => expect(screen.queryByText("Suspended because your account security changed")).toBeNull());
  expect(request).toHaveBeenCalledWith(expect.stringMatching(/\/me\/microsoft-connection\/confirm$/), expect.objectContaining({
    method: "POST", body: JSON.stringify({ microsoftUserId: "account-23" })
  }));
  expect(screen.getByText("Connected as Alex")).toBeTruthy();
});

it("requires a provider email before it offers confirmation", async () => {
  showSuspendedConnection(null);
  expect(await screen.findByText("Suspended because your account security changed")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Confirm connection" })).toBeNull();
  expect(screen.getByRole("button", { name: "Reconnect my account" })).toBeTruthy();
});
