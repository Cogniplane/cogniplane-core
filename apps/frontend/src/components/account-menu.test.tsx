// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  user: { displayName: "Ada Lovelace", email: "ada@example.com", role: "member", tenantSlug: "acme" } as Record<string, unknown>,
  logout: vi.fn()
}));
vi.mock("../lib/dev-mode", () => ({ DEV_MODE: false }));
vi.mock("../lib/auth-context", () => ({ useAuth: () => auth }));
vi.mock("./keyboard-shortcuts-dialog", () => ({ openKeyboardShortcuts: vi.fn() }));
vi.mock("sonner", () => ({ toast: { warning: vi.fn() } }));

import { AccountMenu, accountMenuLinks } from "./account-menu";
import { openKeyboardShortcuts } from "./keyboard-shortcuts-dialog";

beforeEach(() => {
  auth.user = { displayName: "Ada Lovelace", email: "ada@example.com", role: "member", tenantSlug: "acme" };
  document.documentElement.removeAttribute("data-theme");
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

async function openMenu() {
  fireEvent.keyDown(screen.getByRole("button", { name: /Open account menu/ }), { key: "Enter" });
  return screen.findByRole("menu");
}

it("hides the Admin destination from members; AuthGuard still guards the route", () => {
  expect(accountMenuLinks(["home", "admin"], "member").map((link) => link.label)).toEqual(["Home"]);
  expect(accountMenuLinks(["home", "admin"], "admin").map((link) => link.label)).toEqual(["Home", "Admin"]);
  expect(accountMenuLinks(["home", "admin"], "owner").map((link) => link.label)).toEqual(["Home", "Admin"]);
  expect(accountMenuLinks(["admin"], undefined)).toEqual([]);
});

it("shows the person, their destinations, shortcuts, and log out", async () => {
  auth.user = { ...auth.user, role: "owner" };
  render(<AccountMenu destinations={["artifacts", "settings", "admin"]} />);
  await openMenu();
  expect(screen.getByText("Ada Lovelace")).toBeTruthy();
  expect(screen.getByText("ada@example.com")).toBeTruthy();
  expect(screen.getByRole("menuitem", { name: "Profile and security" }).getAttribute("href")).toBe("/settings/security");
  expect(screen.getByRole("menuitem", { name: /^Admin/ }).getAttribute("href")).toBe("/admin");

  fireEvent.click(screen.getByRole("menuitem", { name: /Keyboard shortcuts/ }));
  await waitFor(() => expect(openKeyboardShortcuts).toHaveBeenCalledOnce());

  await openMenu();
  fireEvent.click(screen.getByRole("menuitem", { name: /Log out/ }));
  expect(auth.logout).toHaveBeenCalledOnce();
});

it("offers a theme item only when the header has no theme toggle", async () => {
  const view = render(<AccountMenu destinations={["home"]} />);
  await openMenu();
  expect(screen.queryByRole("menuitem", { name: /theme/ })).toBeNull();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  view.unmount();

  render(<AccountMenu destinations={["home"]} includeTheme />);
  await openMenu();
  fireEvent.click(screen.getByRole("menuitem", { name: "Switch to dark theme" }));
  expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  await openMenu();
  expect(screen.getByRole("menuitem", { name: "Switch to light theme" })).toBeTruthy();
});
