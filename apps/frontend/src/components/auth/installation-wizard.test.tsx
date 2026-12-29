// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

import { LocalAuthError } from "../../lib/local-auth-api";
import { InstallationWizard } from "./installation-wizard";

const api = vi.hoisted(() => ({
  startInvitation: vi.fn(), verifyInstallation: vi.fn(), startInstallation: vi.fn(),
  confirmInstallationCode: vi.fn(), claimInstallation: vi.fn()
}));
vi.mock("../../lib/local-auth-api", async importOriginal => ({
  ...await importOriginal<typeof import("../../lib/local-auth-api")>(), ...api
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const secret = "x".repeat(43);
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const proceed = () => fireEvent.click(screen.getByRole("button", { name: "Continue" }));

test("a rejected installation code clears the proof and allows a retry", async () => {
  api.verifyInstallation.mockRejectedValueOnce(new LocalAuthError("setup_invalid", 400));
  render(<InstallationWizard passkeys={false} onSignedIn={vi.fn()} />);
  fill("Setup code", "truncated");
  proceed();
  await screen.findByText(/Enter the complete setup code/);
  expect(api.verifyInstallation).not.toHaveBeenCalled();
  fill("Setup code", secret);
  proceed();
  await screen.findByText(/expired or is invalid/);
  expect((screen.getByLabelText("Setup code") as HTMLInputElement).value).toBe("");
  fill("Setup code", secret);
  proceed();
  expect(await screen.findByLabelText("Workspace name")).toBeTruthy();
});

test("the owner confirms saving the codes before claiming and opening a session", async () => {
  const signIn = vi.fn().mockResolvedValue(true);
  api.startInstallation.mockResolvedValue({ method: "totp", secret: "KEY", otpauthUri: "otpauth://totp/Test", enrollmentToken: "pending" });
  api.confirmInstallationCode.mockResolvedValue({ claimToken: "ready", recoveryCodes: ["test-code"] });
  api.claimInstallation.mockRejectedValueOnce(new LocalAuthError("network_error", 0))
    .mockResolvedValue({ accessToken: "token" });
  render(<InstallationWizard passkeys={false} onSignedIn={signIn} />);
  fill("Setup code", secret);
  proceed();
  fireEvent.click(await screen.findByText("My organization"));
  fill("Workspace name", "Acme");
  proceed();
  await screen.findByLabelText("Email");
  fill("Email", "first@example.test");
  fill("New password", "test password for Acme");
  fill("Repeat password", "test password for Acme");
  proceed();
  await screen.findByLabelText("Code from the app");
  expect(api.startInstallation).toHaveBeenCalledWith(expect.objectContaining({
    setupSecret: secret, mode: "organization", tenantName: "Acme", method: "totp"
  }));
  fill("Code from the app", "123456");
  proceed();
  await screen.findByText("test-code");
  expect(api.confirmInstallationCode).toHaveBeenCalledWith("pending", "123456");
  expect(api.claimInstallation).not.toHaveBeenCalled();
  expect(signIn).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "I saved my codes" }));
  await screen.findByText(/Keep your saved codes/);
  expect(screen.getByText("test-code")).toBeTruthy();
  expect(signIn).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "I saved my codes" }));
  await waitFor(() => expect(signIn).toHaveBeenCalledWith("token"));
  expect(api.claimInstallation).toHaveBeenCalledWith("ready");
});

test.each(["link_invalid", "account_state_conflict"])("an invitation rejected at claim clears unused codes on %s", async code => {
  api.startInvitation.mockResolvedValue({ method: "totp", secret: "KEY", otpauthUri: "otpauth://totp/Test", enrollmentToken: "pending" });
  api.confirmInstallationCode.mockResolvedValue({ claimToken: "ready", recoveryCodes: ["unused-code"] });
  api.claimInstallation.mockRejectedValue(new LocalAuthError(code, 409));
  render(<InstallationWizard passkeys={false} onSignedIn={vi.fn()} invitation={{
    tenantName: "Acme", role: "member", email: "join@example.test", secret, displayName: null,
    returning: false, destination: "/projects", back: vi.fn()
  }} />);
  fill("New password", "test password for Acme");
  fill("Repeat password", "test password for Acme");
  proceed();
  await screen.findByLabelText("Code from the app");
  fill("Code from the app", "123456");
  proceed();
  fireEvent.click(await screen.findByRole("button", { name: "I saved my codes" }));
  await screen.findByRole("alert");
  expect(screen.queryByText("unused-code")).toBeNull();
  expect(screen.getByRole("link", { name: "Go to sign-in" }).getAttribute("href")).toContain("returnTo");
});
