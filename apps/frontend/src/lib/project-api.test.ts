import { beforeEach, expect, it, vi } from "vitest";
import { SESSION_TRASH_RETENTION_DAYS } from "@cogniplane/shared-types";
import { wireRequest as request } from "../test-helpers/api-client-mock";
import { archiveProject, createProjectSession, getProjectAccess, listProjectSessions, listProjects, setProjectSession, updateProjectAgentFileMode, updateProjectApprovalMode, updateProjectSharing } from "./project-api";
vi.mock("./api-client", async () => (await import("../test-helpers/api-client-mock")).apiClientMock());
beforeEach(() => vi.resetAllMocks());

it("omits blank search terms and URL-encodes nonempty query parameters", async () => {
  vi.mocked(request).mockResolvedValue({ projects: [] });
  await listProjects({ q: "  " });
  expect(request).toHaveBeenLastCalledWith("/projects?archived=false");
  await listProjects({ archived: true, q: " 100%_plan " });
  expect(request).toHaveBeenLastCalledWith("/projects?archived=true&q=100%25_plan");
});

it("rejects a project response missing its archive state", async () => {
  vi.mocked(request).mockResolvedValue({
    projects: [
      {
        projectId: "p1",
        name: "Planning",
        referenceSessionId: "refs",
        createdAt: "2026-09-13T00:00:00Z",
        updatedAt: "2026-09-13T00:00:00Z"
      }
    ]
  });
  await expect(listProjects()).rejects.toThrow();
});

it("propagates mutation failures and accepts empty successful responses", async () => {
  vi.mocked(request).mockRejectedValueOnce(new Error("Storage cleanup failed"));
  await expect(archiveProject("p1", true)).rejects.toThrow("Storage cleanup failed");
  vi.mocked(request).mockResolvedValue(undefined);
  await expect(archiveProject("p1", true)).resolves.toBeUndefined();
});

it("sends the audience confirmation when assigning a private conversation", async () => {
  await setProjectSession("p1", "s1");
  expect(request).toHaveBeenCalledWith("/projects/p1/sessions", {
    method: "PUT",
    body: JSON.stringify({ sessionId: "s1", confirmAudience: true })
  });
});

it("preserves the requested name when creating a project session", async () => {
  vi.mocked(request).mockResolvedValue({
    session: {
      sessionId: "s1",
      projectId: "p1",
      userId: "u1",
      sessionName: "Research sprint",
      status: "active",
      createdAt: "2026-09-13T00:00:00Z",
      updatedAt: "2026-09-13T00:00:00Z"
    }
  });
  await createProjectSession("p1", "Research sprint");
  expect(request).toHaveBeenCalledWith("/projects/p1/sessions", {
    method: "POST",
    body: JSON.stringify({ name: "Research sprint" })
  });
});

it("updates the project approval mode through the project endpoint", async () => {
  vi.mocked(request).mockResolvedValue({
    projectId: "p1",
    name: "Planning",
    instructions: "",
    instructionsRevision: 0,
    referenceSessionId: "refs",
    approvalMode: "manual",
    agentFileMode: "read-only",
    archivedAt: null,
    createdAt: "2026-09-13T00:00:00Z",
    updatedAt: "2026-09-13T00:00:00Z"
  });
  await updateProjectApprovalMode("p1", "manual");
  expect(request).toHaveBeenCalledWith("/projects/p1/approval-mode", {
    method: "PUT",
    body: JSON.stringify({ approvalMode: "manual" })
  });
});

it("parses automatic project approval mode responses", async () => {
  vi.mocked(request).mockResolvedValue({
    projectId: "p1",
    name: "Planning",
    instructions: "",
    instructionsRevision: 0,
    referenceSessionId: "refs",
    approvalMode: "automatic",
    agentFileMode: "read-only",
    archivedAt: null,
    createdAt: "2026-09-13T00:00:00Z",
    updatedAt: "2026-09-13T00:00:00Z"
  });
  await expect(updateProjectApprovalMode("p1", "automatic")).resolves.toMatchObject({
    approvalMode: "automatic"
  });
});

it("updates the project agent file mode through the project endpoint", async () => {
  vi.mocked(request).mockResolvedValue({
    projectId: "p1",
    name: "Planning",
    instructions: "",
    instructionsRevision: 0,
    referenceSessionId: "refs",
    approvalMode: "organization_default",
    agentFileMode: "create-only",
    archivedAt: null,
    createdAt: "2026-09-13T00:00:00Z",
    updatedAt: "2026-09-13T00:00:00Z"
  });
  await updateProjectAgentFileMode("p1", "create-only");
  expect(request).toHaveBeenCalledWith("/projects/p1/agent-file-mode", {
    method: "PUT",
    body: JSON.stringify({ agentFileMode: "create-only" })
  });
});

it("loads and updates project sharing through the project endpoints", async () => {
  vi.mocked(request).mockResolvedValueOnce({
    visibility: "private",
    organizationRole: "viewer",
    members: [{ userId: "u1", role: "owner", displayName: "Owner", email: "owner@example.com" }]
  });
  await expect(getProjectAccess("p1")).resolves.toMatchObject({ visibility: "private" });
  await updateProjectSharing("p1", {
    visibility: "organization",
    organizationRole: "editor",
    expected: { visibility: "private", organizationRole: "viewer" },
    confirmAudience: true
  });
  expect(request).toHaveBeenLastCalledWith("/projects/p1/sharing", {
    method: "PUT",
    body: JSON.stringify({
      visibility: "organization",
      organizationRole: "editor",
      expected: { visibility: "private", organizationRole: "viewer" },
      confirmAudience: true
    })
  });
});


it("requests project pages with an encoded cursor and cancellation signal", async () => {
  vi.mocked(request).mockResolvedValue({ sessions: [], nextCursor: null, trashRetentionDays: 7 });
  const signal = new AbortController().signal;
  await expect(listProjectSessions("project/id", { status: "deleted", cursor: "next+page", signal }))
    .resolves.toEqual({ sessions: [], nextCursor: null, trashRetentionDays: 7 });
  expect(request).toHaveBeenCalledWith("/projects/project%2Fid/sessions?status=deleted&cursor=next%2Bpage", { signal });
});


it("uses the retention fallback when the project page omits it", async () => {
  vi.mocked(request).mockResolvedValue({ sessions: [], nextCursor: null });
  await expect(listProjectSessions("p1", { status: "active" })).resolves.toEqual({
    sessions: [], nextCursor: null, trashRetentionDays: SESSION_TRASH_RETENTION_DAYS
  });
});

it("rejects malformed project session responses", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    vi.mocked(request).mockResolvedValue({ sessions: [{ sessionId: "incomplete" }], nextCursor: null });
    await expect(listProjectSessions("p1", { status: "active" })).rejects.toThrow("Schema mismatch");
  } finally {
    log.mockRestore();
  }
});

it("sends the cursor of the next project page and reads its cursor", async () => {
  vi.mocked(request).mockResolvedValue({ projects: [], nextCursor: "next" });
  expect(await listProjects({ cursor: "abc" })).toEqual({ projects: [], nextCursor: "next" });
  expect(request).toHaveBeenLastCalledWith("/projects?archived=false&cursor=abc");
  // A backend older than paging sends no cursor: the list has one page.
  vi.mocked(request).mockResolvedValue({ projects: [] });
  expect(await listProjects()).toEqual({ projects: [], nextCursor: null });
});
