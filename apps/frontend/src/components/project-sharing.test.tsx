// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Project } from "@cogniplane/shared-types";
import { getProjectAccess, updateProjectMember, updateProjectSharing } from "@/lib/project-api";
import { ApiError } from "@/lib/api-client";
import { ProjectSharing } from "./project-sharing";

vi.mock("@/lib/project-api", () => ({
  getProjectAccess: vi.fn(),
  updateProjectMember: vi.fn(),
  updateProjectSharing: vi.fn()
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn() } }));

const owner = { userId: "u1", role: "owner" as const, displayName: "Owner", email: "owner@example.com" };
const accessKey = ["projects", "p1", "access"];
const project: Project = {
  projectId: "p1",
  name: "Planning",
  instructions: "",
  instructionsRevision: 0,
  referenceSessionId: "refs",
  approvalMode: "organization_default",
  agentFileMode: "read-only",
  archivedAt: null,
  createdAt: "2026-09-13T00:00:00Z",
  updatedAt: "2026-09-13T00:00:00Z"
};
let client: QueryClient;

beforeEach(() => {
  vi.resetAllMocks();
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  });
  vi.mocked(getProjectAccess).mockResolvedValue({
    visibility: "private",
    organizationRole: "viewer",
    members: [{ userId: "u1", role: "owner", displayName: "Owner", email: "owner@example.com" }]
  });
  vi.mocked(updateProjectSharing).mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  client.clear();
});

function renderSharing(props: Partial<Parameters<typeof ProjectSharing>[0]> = {}) {
  return render(
    <QueryClientProvider client={client}>
      <ProjectSharing project={project} {...props} />
    </QueryClientProvider>
  );
}

it("explains the audience change before sharing a project", async () => {
  renderSharing();
  const visibility = await screen.findByLabelText("Who can access");
  fireEvent.change(visibility, { target: { value: "organization" } });
  fireEvent.change(screen.getByLabelText("Organization access"), { target: { value: "editor" } });
  fireEvent.click(screen.getByRole("button", { name: "Save access" }));

  expect(screen.getByRole("heading", { name: "Share this project with your organization?" })).toBeTruthy();
  expect(screen.getByText(/existing conversations, attachments, files, and drafts/)).toBeTruthy();
  expect(screen.getByText("Owner")).toBeTruthy();
  expect(updateProjectSharing).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Confirm change" }));
  await waitFor(() => expect(updateProjectSharing).toHaveBeenCalledWith("p1", {
    visibility: "organization",
    organizationRole: "editor",
    expected: { visibility: "private", organizationRole: "viewer" },
    confirmAudience: true
  }));
});

it("discards an unsaved organization role when switching back to private", async () => {
  renderSharing();
  const visibility = await screen.findByLabelText("Who can access");
  fireEvent.change(visibility, { target: { value: "organization" } });
  fireEvent.change(screen.getByLabelText("Organization access"), { target: { value: "editor" } });
  fireEvent.change(visibility, { target: { value: "private" } });

  expect((screen.getByRole("button", { name: "Save access" }) as HTMLButtonElement).disabled).toBe(true);
  expect(updateProjectSharing).not.toHaveBeenCalled();
  expect(screen.queryByRole("heading", { name: "Share this project with your organization?" })).toBeNull();
});

it("describes an organization permission change instead of a new disclosure", async () => {
  vi.mocked(getProjectAccess).mockResolvedValue({
    visibility: "organization",
    organizationRole: "viewer",
    members: [{ userId: "u1", role: "owner", displayName: "Owner", email: "owner@example.com" }]
  });
  renderSharing();
  await screen.findByLabelText("Who can access");
  fireEvent.change(screen.getByLabelText("Organization access"), { target: { value: "editor" } });
  fireEvent.click(screen.getByRole("button", { name: "Save access" }));

  expect(screen.getByRole("heading", { name: "Change organization access to edit?" })).toBeTruthy();
  expect(screen.getByText(/already has view access/)).toBeTruthy();
  expect(screen.queryByText(/existing conversations, attachments, files, and drafts will be included/)).toBeNull();
});

it("keeps the saved organization role when making a project private", async () => {
  vi.mocked(getProjectAccess).mockResolvedValue({
    visibility: "organization",
    organizationRole: "editor",
    members: [{ userId: "u1", role: "owner", displayName: "Owner", email: "owner@example.com" }]
  });
  renderSharing();
  fireEvent.change(await screen.findByLabelText("Who can access"), { target: { value: "private" } });
  expect(screen.getByText(/last organization permission, edit, will be kept/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Save access" }));

  await waitFor(() => expect(updateProjectSharing).toHaveBeenCalledWith("p1", {
    visibility: "private",
    organizationRole: "editor",
    expected: { visibility: "organization", organizationRole: "editor" },
    confirmAudience: false
  }));
});

it("shows a changed-elsewhere notice when a concurrent change makes the audience stale", async () => {
  vi.mocked(updateProjectSharing).mockRejectedValueOnce(new ApiError({
    status: 409,
    code: "project_audience_confirmation_required",
    method: "PUT",
    path: "/projects/p1/sharing",
    message: "Confirm the current project audience."
  }));
  vi.mocked(getProjectAccess)
    .mockResolvedValueOnce({
      visibility: "private",
      organizationRole: "viewer",
      members: [{ userId: "u1", role: "owner", displayName: "Owner", email: "owner@example.com" }]
    })
    .mockResolvedValueOnce({
      visibility: "organization",
      organizationRole: "editor",
      members: [{ userId: "u1", role: "owner", displayName: "Owner", email: "owner@example.com" }]
    });
  renderSharing();
  const visibility = await screen.findByLabelText("Who can access");
  fireEvent.change(visibility, { target: { value: "organization" } });
  fireEvent.click(screen.getByRole("button", { name: "Save access" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm change" }));

  await screen.findByText(/Project access changed in another tab/);
  expect(screen.queryByRole("heading", { name: "Share this project with your organization?" })).toBeNull();
  expect(screen.getByText(/shared with the organization as edit/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Use saved access" })).toBeTruthy();
  await waitFor(() => expect(getProjectAccess).toHaveBeenCalledTimes(2));
});

// Issue #42: owner A loaded "organization, viewer"; owner B then made the
// project private. A's request must carry the access that A's dialog described.
it("sends the saved access that the open confirmation describes, even when the access query changes", async () => {
  vi.mocked(getProjectAccess).mockResolvedValue({ visibility: "organization", organizationRole: "viewer", members: [owner] });
  renderSharing();
  fireEvent.change(await screen.findByLabelText("Organization access"), { target: { value: "editor" } });
  fireEvent.click(screen.getByRole("button", { name: "Save access" }));
  expect(screen.getByRole("heading", { name: "Change organization access to edit?" })).toBeTruthy();

  // A background refetch returns the private access that owner B saved.
  act(() => { client.setQueryData(accessKey, { visibility: "private", organizationRole: "viewer", members: [owner] }); });
  expect(await screen.findByText("Members only")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Change organization access to edit?" })).toBeTruthy();
  expect(screen.getByText(/already has view access/)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Confirm change" }));
  await waitFor(() => expect(updateProjectSharing).toHaveBeenCalledWith("p1", {
    visibility: "organization",
    organizationRole: "editor",
    expected: { visibility: "organization", organizationRole: "viewer" },
    confirmAudience: true
  }));
});

it("shows the changed-elsewhere notice on a sharing conflict and asks for a new confirmation from the saved access", async () => {
  vi.mocked(getProjectAccess)
    .mockResolvedValueOnce({ visibility: "organization", organizationRole: "viewer", members: [owner] })
    .mockResolvedValue({ visibility: "private", organizationRole: "viewer", members: [owner] });
  vi.mocked(updateProjectSharing).mockRejectedValueOnce(new ApiError({
    status: 409,
    code: "project_sharing_conflict",
    method: "PUT",
    path: "/projects/p1/sharing",
    message: "Project access changed after you loaded it."
  }));
  renderSharing();
  fireEvent.change(await screen.findByLabelText("Organization access"), { target: { value: "editor" } });
  fireEvent.click(screen.getByRole("button", { name: "Save access" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm change" }));

  await screen.findByText(/Project access changed in another tab or by another owner/);
  expect(screen.getByText(/the saved setting is now private/)).toBeTruthy();
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect((screen.getByRole("button", { name: "Save access" }) as HTMLButtonElement).disabled).toBe(true);
  expect(updateProjectSharing).toHaveBeenCalledTimes(1);

  // The owner edits the draft again. The new confirmation describes the saved
  // private access and names it in the request.
  fireEvent.change(screen.getByLabelText("Organization access"), { target: { value: "viewer" } });
  fireEvent.change(screen.getByLabelText("Organization access"), { target: { value: "editor" } });
  fireEvent.click(screen.getByRole("button", { name: "Save access" }));
  expect(screen.getByRole("heading", { name: "Share this project with your organization?" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Confirm change" }));
  await waitFor(() => expect(updateProjectSharing).toHaveBeenLastCalledWith("p1", {
    visibility: "organization",
    organizationRole: "editor",
    expected: { visibility: "private", organizationRole: "viewer" },
    confirmAudience: true
  }));
  expect(updateProjectSharing).toHaveBeenCalledTimes(2);
});

it("warns that the project will have no owner when the only owner leaves from the member list", async () => {
  renderSharing({ currentUserId: "u1" });

  fireEvent.click(await screen.findByRole("button", { name: "Leave project" }));

  const dialog = await screen.findByRole("alertdialog");
  expect(within(dialog).getByRole("alert").textContent).toContain(
    "The project will have no owner. An organization admin can assign one later."
  );
  expect(updateProjectMember).not.toHaveBeenCalled();
  // The sharing form is not submitted by the member controls.
  expect(updateProjectSharing).not.toHaveBeenCalled();
});

it("shows no member controls to a person who cannot manage the project, or when it is archived", async () => {
  const view = renderSharing({ canManage: false, currentUserId: "u1" });
  expect(screen.getByRole("button", { name: "Request access" })).toBeTruthy();
  expect(screen.queryByLabelText("Who can access")).toBeNull();
  expect(screen.queryByRole("button", { name: "Leave project" })).toBeNull();
  expect(screen.queryByLabelText("Role of Owner")).toBeNull();
  view.unmount();

  renderSharing({ project: { ...project, archivedAt: "2026-09-14T00:00:00Z" }, currentUserId: "u1" });
  await screen.findByLabelText("Who can access");
  expect(screen.queryByRole("button", { name: "Leave project" })).toBeNull();
  expect(screen.queryByLabelText("Role of Owner")).toBeNull();
});


it("keeps saved audience and retained-access warnings while a members-only draft is unsaved", async () => {
  vi.mocked(getProjectAccess).mockResolvedValue({ visibility: "organization", organizationRole: "editor",
    members: [{ userId: "u1", role: "owner", displayName: "Owner", email: "owner@example.com" }] });
  renderSharing({ currentUserId: "u1" });
  fireEvent.change(await screen.findByLabelText("Who can access"), { target: { value: "private" } });
  expect(screen.getByText("Organization shared")).toBeTruthy();
  expect(screen.getByText(/Current access: everyone in your organization can open/)).toBeTruthy();
  expect(screen.getByRole("status").textContent).toContain("After you save, only project members");
  expect(screen.queryByText(/Organization sharing is off/)).toBeNull();
  expect(updateProjectSharing).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Leave project" }));
  const dialog = screen.getByRole("alertdialog");
  expect(dialog.textContent).toContain("still gives everyone in the organization edit access");
  expect(within(dialog).getByRole("alert").textContent).toContain("no owner");
  expect(updateProjectMember).not.toHaveBeenCalled();
});

it("keeps members-only access current until organization sharing is confirmed and saved", async () => {
  renderSharing();
  fireEvent.change(await screen.findByLabelText("Who can access"), { target: { value: "organization" } });
  expect(screen.getByText("Members only")).toBeTruthy();
  expect(screen.getByText("Current access: only project members can access this project.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Save access" }));
  expect(screen.getByText("Members only")).toBeTruthy();
  expect(updateProjectSharing).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("status").textContent).toContain("Unsaved access change");
});
