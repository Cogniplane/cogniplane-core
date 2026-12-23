// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const completeLogin = vi.hoisted(() => vi.fn());
const replace = vi.hoisted(() => vi.fn());
const api = vi.hoisted(() => ({ fetchAuthConfig: vi.fn(), signInWithPassword: vi.fn(), submitTotpCode: vi.fn(), signInWithPasskey: vi.fn() }));
const browser = vi.hoisted(() => ({ passkeysSupported: vi.fn(() => true) }));
vi.mock("../../lib/passkey-browser", async (importOriginal) => ({ ...(await importOriginal<object>()), ...browser }));

vi.mock("../../lib/auth-context", () => ({ useAuth: () => ({ completeLogin }) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace }) }));
vi.mock("../../lib/local-auth-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/local-auth-api")>();
  return { ...actual, ...api };
});

import LoginPage from "./page";

const CONFIG = { mode: "jwt", passwordRecovery: false, passkeys: false };

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(<QueryClientProvider client={client}><LoginPage /></QueryClientProvider>);
}

beforeEach(() => {
  api.fetchAuthConfig.mockResolvedValue(CONFIG);
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe("login page, sign-in", () => {
  async function fillAndSubmit() {
    fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "alice@example.com" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "a long passphrase here" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  }

  it("signs in, starts the session, and opens the workspace", async () => {
    api.signInWithPassword.mockResolvedValue({ accessToken: "tok-1", user: {} });
    completeLogin.mockResolvedValue(true);

    renderPage();
    await fillAndSubmit();

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/"));
    expect(api.signInWithPassword).toHaveBeenCalledWith("alice@example.com", "a long passphrase here");
    expect(completeLogin).toHaveBeenCalledWith("tok-1");
  });

  it("asks for the authenticator code after the password, then opens the workspace", async () => {
    api.signInWithPassword.mockResolvedValue({ next: "mfa", methods: ["totp", "recovery_code"] });
    api.submitTotpCode.mockResolvedValue({ accessToken: "tok-2", user: {} });
    completeLogin.mockResolvedValue(true);

    renderPage();
    await fillAndSubmit();
    fireEvent.change(await screen.findByLabelText("Code"), { target: { value: "123456" } });
    expect(completeLogin).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/"));
    expect(completeLogin).toHaveBeenCalledWith("tok-2");
  });

  it("signs in with a passkey when the installation offers passkeys", async () => {
    api.fetchAuthConfig.mockResolvedValue({ ...CONFIG, passkeys: true });
    browser.passkeysSupported.mockReturnValue(true);
    api.signInWithPasskey.mockResolvedValue({ accessToken: "tok-pk", user: {} });
    completeLogin.mockResolvedValue(true);

    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Sign in with a passkey" }));

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/"));
    expect(completeLogin).toHaveBeenCalledWith("tok-pk");
    expect(api.signInWithPassword).not.toHaveBeenCalled();
  });

  it("shows no passkey button without passkeys or without browser support", async () => {
    api.fetchAuthConfig.mockResolvedValue({ ...CONFIG, passkeys: false });
    renderPage();
    await screen.findByLabelText("Email");
    expect(screen.queryByRole("button", { name: "Sign in with a passkey" })).toBeNull();
    cleanup();

    api.fetchAuthConfig.mockResolvedValue({ ...CONFIG, passkeys: true });
    browser.passkeysSupported.mockReturnValue(false);
    renderPage();
    await screen.findByLabelText("Email");
    expect(screen.queryByRole("button", { name: "Sign in with a passkey" })).toBeNull();
  });

  it("goes back to an empty password form from the code step, with the email kept and in focus", async () => {
    api.signInWithPassword.mockResolvedValue({ next: "mfa", methods: ["totp", "recovery_code"] });

    renderPage();
    await fillAndSubmit();
    fireEvent.click(await screen.findByRole("button", { name: "Start again" }));

    expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe("");
    expect(screen.queryByLabelText("Code")).toBeNull();
    // Start again unmounts itself; focus returns to the kept email.
    const email = screen.getByLabelText("Email") as HTMLInputElement;
    expect(email.value).toBe("alice@example.com");
    expect(document.activeElement).toBe(email);
  });

  it("offers a retry when the sign-in options do not load", async () => {
    // The page retries once by itself, so two failures reach the screen.
    api.fetchAuthConfig
      .mockRejectedValueOnce(new Error("down"))
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValue(CONFIG);
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }, { timeout: 4000 }));
    expect(await screen.findByLabelText("Password")).toBeTruthy();
  });
});

describe("login page, forgot password", () => {
  it("links to the reset page when the installation sends reset links", async () => {
    api.fetchAuthConfig.mockResolvedValue({ ...CONFIG, passwordRecovery: true });
    renderPage();
    const link = await screen.findByRole("link", { name: "Forgot your password?" });
    expect(link.getAttribute("href")).toBe("/auth/forgot-password");
    expect(screen.queryByText(/ask your administrator/i)).toBeNull();
  });

  it("sends people to their administrator otherwise", async () => {
    renderPage();
    expect(await screen.findByText(/ask your administrator for a reset link/i)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Forgot your password?" })).toBeNull();
  });
});

it("holds the sign-in fields read-only and starts one request for repeated submits", async () => {
  api.fetchAuthConfig.mockResolvedValue({ ...CONFIG, passkeys: true });
  browser.passkeysSupported.mockReturnValue(true);
  api.signInWithPassword.mockReturnValue(new Promise(() => {}));
  renderPage();
  const email = await screen.findByLabelText("Email") as HTMLInputElement;
  fireEvent.change(email, { target: { value: "synthetic@example.test" } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "synthetic password" } });
  email.focus();
  fireEvent.submit(email.closest("form")!);
  fireEvent.submit(email.closest("form")!);
  const submit = screen.getByRole("button", { name: /signing in/i });
  fireEvent.click(submit);
  expect(api.signInWithPassword).toHaveBeenCalledTimes(1);
  expect(email.readOnly).toBe(true);
  expect(email.disabled).toBe(false);
  expect(document.activeElement).toBe(email);
  expect(submit.getAttribute("aria-busy")).toBe("true");
  // The other method waits: it cannot start a parallel sign-in.
  const passkey = screen.getByRole("button", { name: "Sign in with a passkey" }) as HTMLButtonElement;
  expect(passkey.disabled).toBe(true);
  fireEvent.click(passkey);
  expect(api.signInWithPasskey).not.toHaveBeenCalled();
});
