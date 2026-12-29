// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ fetchProfile: vi.fn(), updateDisplayName: vi.fn() }));
vi.mock("../lib/local-auth-api", () => api);
vi.mock("../lib/auth-context", () => ({
  useAuth: () => ({ user: { tenantName: "Acme", role: "member" }, updateDisplayName: api.updateDisplayName })
}));

import { ProfileSection } from "./profile-section";

const profile = { displayName: "Alex", email: "alex@example.test", mailboxVerified: false };
function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><ProfileSection /></QueryClientProvider>);
}
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it("shows membership and email proof, and saves only the trimmed name", async () => {
  api.fetchProfile.mockResolvedValue(profile);
  api.updateDisplayName.mockResolvedValue({ ...profile, displayName: "Alex River", mailboxVerified: true });
  mount();
  const field = await screen.findByLabelText("Display name");
  expect(screen.getByText("Acme · member")).toBeTruthy();
  expect(screen.getByText("alex@example.test · Unverified")).toBeTruthy();
  expect(screen.getAllByRole("textbox")).toEqual([field]);
  const save = screen.getByRole("button", { name: "Save name" });
  fireEvent.change(field, { target: { value: "   " } });
  fireEvent.click(save);
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(api.updateDisplayName).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: " Alex River " } });
  fireEvent.click(save);
  expect(await screen.findByText("Display name saved.")).toBeTruthy();
  expect(api.updateDisplayName).toHaveBeenCalledWith("Alex River");
  expect(screen.getByText("alex@example.test · Verified")).toBeTruthy();
  expect(screen.getByDisplayValue("Alex River")).toBeTruthy();
});

it("offers a load retry and preserves an unsaved edit when saving fails", async () => {
  api.fetchProfile.mockRejectedValueOnce(new Error()).mockResolvedValue(profile);
  api.updateDisplayName.mockRejectedValue(new Error());
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  fireEvent.change(await screen.findByLabelText("Display name"), { target: { value: "Robin" } });
  fireEvent.click(screen.getByRole("button", { name: "Save name" }));
  expect(await screen.findByText("Could not save your name. Try again.")).toBeTruthy();
  expect(screen.getByDisplayValue("Robin")).toBeTruthy();
});
