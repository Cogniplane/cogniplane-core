// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import type { AdminUser } from "@cogniplane/shared-types";

const push = vi.hoisted(() => vi.fn());
const admin = vi.hoisted(() => ({ previewDeparture: vi.fn(), removeMember: vi.fn(), changeMemberRole: vi.fn(), setUserBetaTester: vi.fn() }));
const localApi = vi.hoisted(() => ({ stepUp: vi.fn(), fetchMySecurity: vi.fn() }));
const mode = vi.hoisted(() => ({ dev: false }));
const SECURITY = { passwordChangedAt: null, totpEnabled: false, recoveryCodesRemaining: 0, mfaRequired: false };

vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn() } }));
vi.mock("../../../lib/admin-api", () => admin);
vi.mock("../../../lib/dev-mode", () => ({ get DEV_MODE() { return mode.dev; } }));
vi.mock("../../../lib/local-auth-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/local-auth-api")>();
  return { ...actual, ...localApi };
});

import { ApiError } from "../../../lib/api-client";
import { PersonAccess } from "./person-access";

function person(overrides: Partial<AdminUser> = {}): AdminUser {
  return {
    userId: "dana", tenantId: "t", email: "dana@example.test", displayName: "Dana", role: "member",
    isBetaTester: false, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides
  };
}

function renderAccess(target: AdminUser) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><PersonAccess person={target} actor={{ userId: "owner", role: "owner" }} /></QueryClientProvider>);
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  mode.dev = false;
});

describe("PersonAccess removal", () => {
  it("requires eligible successors for every last responsibility before proof", async () => {
    admin.previewDeparture.mockResolvedValue({
      revision: "pending", role: "member", jobs: 2, connections: ["GitHub"], reviews: 1, invitations: 0,
      candidates: [{ userId: "sam", name: "Sam", role: "member" }, { userId: "alex", name: "Alex", role: "admin" }],
      resources: [
        { kind: "project", id: "p", name: "Sales", role: "owner", needsSuccessor: true },
        { kind: "application", id: "a", name: "Metrics", role: "maintainer", needsSuccessor: true, maintainers: [{userId:"alex",requiredTransfers:[]}] },
        { kind: "dataset", id: "d", name: "Budget", role: "reader", needsSuccessor: false }
      ]
    });
    localApi.fetchMySecurity.mockResolvedValue(SECURITY);
    renderAccess(person({ accountStatus: "active" }));
    fireEvent.click(screen.getByRole("button", { name: /archive account/i }));
    const next = await screen.findByRole("button", { name: "Continue to archive" }) as HTMLButtonElement;
    expect(next.disabled).toBe(true);
    expect(screen.queryByLabelText("Successor for Budget")).toBeNull();
    fireEvent.change(screen.getByLabelText("Successor for Sales"), { target: { value: "sam" } });
    expect(next.disabled).toBe(true);
    const application = screen.getByLabelText("Successor for Metrics");
    expect(within(application).queryByRole("option", { name: /Sam/ })).toBeNull();
    fireEvent.change(application, { target: { value: "alex" } });
    expect(next.disabled).toBe(false);
    fireEvent.click(next);
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(admin.removeMember).not.toHaveBeenCalled();
  });

  it("removes a local account only with the manager's step-up proof", async () => {
    localApi.stepUp.mockResolvedValue("step-up-token");
    localApi.fetchMySecurity.mockResolvedValue(SECURITY);
    admin.previewDeparture.mockResolvedValue({ revision: "r", resources: [], connections: [] });
    admin.removeMember.mockResolvedValue(undefined);
    renderAccess(person({ accountStatus: "active" }));

    fireEvent.click(screen.getByRole("button", { name: /archive account/i }));
    fireEvent.click(await screen.findByText("Continue to archive"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(await within(dialog).findByLabelText("Your password"), { target: { value: "manager password" } });
    const confirm = within(dialog).getByRole("button", { name: "Archive account" }) as HTMLButtonElement;
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);

    await waitFor(() => expect(admin.removeMember).toHaveBeenCalledWith("dana", "step-up-token", { revision: "r", successors: [] }));
    expect(localApi.stepUp).toHaveBeenCalledWith("member.remove", { password: "manager password" });
    await waitFor(() => expect(push).toHaveBeenCalledWith("/admin/users"));
  });

  it("reports a member who is already gone as such, and leaves the page", async () => {
    localApi.stepUp.mockResolvedValue("step-up-token");
    localApi.fetchMySecurity.mockResolvedValue(SECURITY);
    admin.previewDeparture.mockResolvedValue({ revision: "r", resources: [], connections: [] });
    admin.removeMember.mockRejectedValue(new ApiError({
      status: 404, code: "member_not_found", method: "DELETE", path: "/tenant/members/dana", message: "member_not_found"
    }));
    renderAccess(person({ accountStatus: "active" }));

    fireEvent.click(screen.getByRole("button", { name: /archive account/i }));
    fireEvent.click(await screen.findByText("Continue to archive"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(await within(dialog).findByLabelText("Your password"), { target: { value: "manager password" } });
    const confirm = within(dialog).getByRole("button", { name: "Archive account" }) as HTMLButtonElement;
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);

    await waitFor(() => expect(push).toHaveBeenCalledWith("/admin/users"));
    expect(toast.success).toHaveBeenCalledWith("Dana is no longer a member of the organization.");
  });

  it("offers no role change or removal in development mode, which has no sign-in", () => {
    mode.dev = true;
    renderAccess(person({ accountStatus: "active" }));
    expect(screen.queryByRole("button", { name: "Change role" })).toBeNull();
    expect(screen.queryByRole("button", { name: /archive account/i })).toBeNull();
    expect(screen.getAllByText(/not available in development mode/i).length).toBeGreaterThan(0);
  });
});

describe("PersonAccess role change", () => {
  it("shows approval only after another owner has requested their own step-down", async () => {
    renderAccess(person({ role: "owner", accountStatus: "active" }));
    expect(screen.queryByRole("button", { name: "Approve step-down" })).toBeNull();
    cleanup();
    renderAccess(person({ role: "owner", accountStatus: "active", ownershipRequestedBy: "dana" }));
    expect(screen.getByRole("button", { name: "Approve step-down" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Archive account/ })).toBeNull();
  });

  async function pickRole(label: string, confirmName: string) {
    fireEvent.click(screen.getByRole("button", { name: "Change role" }));
    const roleDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(roleDialog).getByRole("radio", { name: new RegExp(`^${label}`) }));
    fireEvent.click(within(roleDialog).getByRole("button", { name: "Continue" }));
    fireEvent.click(await within(roleDialog).findByRole("button", { name: confirmName }));
  }

  // An access token alone must not make an account an owner: the backend
  // needs the manager's step-up for member.role_change on a local account.
  it("changes a local account's role only with the manager's step-up proof", async () => {
    localApi.stepUp.mockResolvedValue("step-up-token");
    localApi.fetchMySecurity.mockResolvedValue(SECURITY);
    admin.changeMemberRole.mockResolvedValue(undefined);
    renderAccess(person({ accountStatus: "active" }));

    await pickRole("Owner", "Make owner");
    expect(admin.changeMemberRole).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog", { name: "Make Dana an owner?" });
    fireEvent.change(await within(dialog).findByLabelText("Your password"), { target: { value: "manager password" } });
    const confirm = within(dialog).getByRole("button", { name: "Make owner" }) as HTMLButtonElement;
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);

    await waitFor(() => expect(admin.changeMemberRole).toHaveBeenCalledWith("dana", "owner", "step-up-token"));
    expect(localApi.stepUp).toHaveBeenCalledWith("member.role_change", { password: "manager password" });
    expect(await screen.findByText("Role changed to owner.")).toBeTruthy();
  });

  it("shows a refusal that is not about the proof in the role dialog", async () => {
    localApi.stepUp.mockResolvedValue("step-up-token");
    localApi.fetchMySecurity.mockResolvedValue(SECURITY);
    admin.changeMemberRole.mockRejectedValue(new ApiError({
      status: 409, code: "account_not_active", method: "PUT", path: "/tenant/members/dana/role", message: "account_not_active"
    }));
    renderAccess(person({ accountStatus: "active" }));

    await pickRole("Owner", "Make owner");
    const dialog = await screen.findByRole("dialog", { name: "Make Dana an owner?" });
    fireEvent.change(await within(dialog).findByLabelText("Your password"), { target: { value: "manager password" } });
    const confirm = within(dialog).getByRole("button", { name: "Make owner" }) as HTMLButtonElement;
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);

    const roleDialog = await screen.findByRole("alertdialog");
    expect((await within(roleDialog).findByRole("alert")).textContent).toBe("Only a person with an active account can become an owner.");
  });
});
