// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { AuthProvider } from "@/lib/auth-context";
import { __resetSessionGateForTests } from "@/lib/api-client";
import InvitationPage from "./page";

vi.mock("@/lib/local-auth-api", async original => ({
  ...await original<typeof import("@/lib/local-auth-api")>(),
  fetchAuthConfig: async () => ({ passkeys: false }),
  previewInvitation: async () => ({ tenantName: "Test", role: "member", destination: "/projects?project=x" }),
  startInvitation: async () => ({ method: "totp", secret: "KEY", otpauthUri: "otpauth://totp/Test", enrollmentToken: "pending" }),
  confirmInstallationCode: async () => ({ claimToken: "ready", recoveryCodes: ["test-code"] }),
  claimInstallation: async () => ({ accessToken: "new-session" })
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  __resetSessionGateForTests();
});

test("a failed account lookup after acceptance continues at login with the intended destination", async () => {
  window.history.replaceState(null, "", "/auth/invite#token=" + "x".repeat(43));
  const replace = vi.fn();
  vi.stubGlobal("location", { ...window.location, replace });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response("{}", {
    status: url.endsWith("/auth/refresh") ? 401 : 503
  })));
  render(<AuthProvider><InvitationPage /></AuthProvider>);
  const fill = async (label: string, value: string) =>
    fireEvent.change(await screen.findByLabelText(label), { target: { value } });
  await fill("Invited email", "new@example.test");
  fireEvent.click(screen.getByRole("button", { name: "Review invitation" }));
  fireEvent.click(await screen.findByText("Accept and set up account"));
  await fill("New password", "test password for Acme");
  await fill("Repeat password", "test password for Acme");
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await fill("Code from the app", "123456");
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  fireEvent.click(await screen.findByRole("button", { name: "I saved my codes" }));
  await waitFor(() => expect(replace).toHaveBeenCalledWith("/login?returnTo=%2Fprojects%3Fproject%3Dx"));
  expect(screen.queryByText(/invitation is still here|Switch accounts to join/)).toBeNull();
});
