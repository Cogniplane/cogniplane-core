// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Project, Session } from "@cogniplane/shared-types";

import { setAccessToken } from "../lib/api-client";
import { SessionSidebar } from "./session-sidebar";
import { deriveAttentionSessionIds } from "./session-list-derivations";

vi.mock("next/image", () => ({ default: (props: Record<string, unknown>) => <span role="img" aria-label={String(props.alt)} /> }));
vi.mock("next/link", () => ({
  default: ({ children, href, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a href={href} {...props}>{children}</a>
  )
}));
const auth = vi.hoisted(() => ({ role: undefined as string | undefined }));
vi.mock("../lib/auth-context", () => ({
  useAuth: () => ({ user: { displayName: "Ada", email: "ada@example.com", role: auth.role } })
}));
const pendingFetch = vi.fn(() => new Promise(() => {}));
vi.stubGlobal("fetch", pendingFetch);
afterEach(() => {
  cleanup();
  auth.role = undefined;
  setAccessToken(null);
  vi.stubGlobal("fetch", pendingFetch);
});

const session: Session = {
  sessionId: "session-1",
  userId: "user-1",
  sessionName: "Research notes",
  status: "active",
  purpose: "normal",
  createdAt: "2026-09-04T12:00:00.000Z",
  updatedAt: new Date().toISOString()
};

const project: Project = {
  projectId: "project-1",
  name: "Launch plan",
  instructions: "",
  instructionsRevision: 0,
  referenceSessionId: "reference-1",
  approvalMode: "organization_default",
  agentFileMode: "read-only",
  archivedAt: null,
  createdAt: "2026-09-01T12:00:00.000Z",
  updatedAt: "2026-09-04T12:00:00.000Z"
};
const archivedProject: Project = {
  ...project,
  projectId: "archived-project",
  name: "Old project",
  archivedAt: "2026-09-10T12:00:00.000Z"
};

it("promotes pending sessions above pins, filters them, and restores their groups after resolution", () => {
  const sessions: Session[] = [
    { ...session, sessionId: "pinned", sessionName: "Pinned work" },
    { ...session, sessionId: "running", sessionName: "Running work", isRunning: true },
    { ...session, sessionId: "approval", sessionName: "Approval work", hasPendingApprovals: true },
    { ...session, sessionId: "live", sessionName: "Live work", purpose: "skill_improvement" }
  ];
  const props = {
    list: { sessions, selectedId: "live", isLoading: false, streamingIds: new Set(["running"]), attentionIds: deriveAttentionSessionIds(sessions, "live", 1, true), errorId: null, onSelect: vi.fn(), onCreate: vi.fn(), onNewSession: vi.fn() },
    rename: { busyId: null, sessionId: null, renameDraft: "", onStartRename: vi.fn(), onCancelRename: vi.fn(), onConfirmRename: vi.fn(), onRenameDraftChange: vi.fn() },
    deletion: { busyId: null, onRequest: vi.fn() },
    pinning: { busyId: null, ids: new Set(["pinned", "approval"]), onToggle: vi.fn() }
  };
  const view = render(<SessionSidebar {...props} />);
  const order = () => screen.getAllByRole("button", { name: /^(Pinned|Running|Approval|Live) work/ }).map((button) => button.textContent?.split("work")[0].trim());
  expect(order()).toEqual(["Approval", "Live", "Pinned", "Running"]);
  expect(screen.getByText("Needs attention").parentElement?.textContent).toBe("Needs attention2");
  expect(screen.getByRole("button", { name: /^Approval work/ }).querySelector('[aria-label="Pinned session"]')).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /^Live work/ }));
  expect(props.list.onSelect).toHaveBeenCalledWith("live");
  fireEvent.change(screen.getByRole("textbox", { name: "Search sessions" }), { target: { value: "live" } });
  expect(order()).toEqual(["Live"]);
  expect(screen.getByText("Needs attention").parentElement?.textContent).toBe("Needs attention1");
  fireEvent.change(screen.getByRole("textbox", { name: "Search sessions" }), { target: { value: "missing" } });
  expect(screen.queryByText("Needs attention")).toBeNull();
  expect(screen.getByText("No matches")).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "Search sessions" }), { target: { value: "" } });
  const resolved = sessions.map((s) => ({ ...s, hasPendingApprovals: false }));
  view.rerender(<SessionSidebar {...props} list={{ ...props.list, sessions: resolved, attentionIds: deriveAttentionSessionIds(resolved, "live", 0, true) }} />);
  expect(screen.queryByText("Needs attention")).toBeNull();
  expect(order()).toEqual(["Pinned", "Approval", "Running", "Live"]);
  expect(screen.getByText("Pinned").parentElement?.textContent).toBe("Pinned2");
  expect(screen.getByText("Skill improvement")).toBeTruthy();
});

it("shows active projects and hides archived projects from the sidebar", async () => {
  const onCreate = vi.fn().mockResolvedValue(undefined);
  const onNewSession = vi.fn();
  const onAddToProject = vi.fn().mockResolvedValue(undefined);
  const projectSession = { ...session, sessionId: "project-session", sessionName: "Launch research", projectId: project.projectId };
  const archivedSession = { ...session, sessionId: "archived-session", sessionName: "Old notes", projectId: archivedProject.projectId };
  render(
    <SessionSidebar
      projects={[project, archivedProject]}
      onAddToProject={onAddToProject}
      list={{ sessions: [session, projectSession, archivedSession], selectedId: null, isLoading: false, streamingIds: new Set(), errorId: null, attentionIds: new Set([projectSession.sessionId]), onSelect: vi.fn(), onCreate, onNewSession }}
      rename={{ busyId: null, sessionId: null, renameDraft: "", onStartRename: vi.fn(), onCancelRename: vi.fn(), onConfirmRename: vi.fn(), onRenameDraftChange: vi.fn() }}
      deletion={{ busyId: null, onRequest: vi.fn() }}
      pinning={{ busyId: null, ids: new Set([projectSession.sessionId]), onToggle: vi.fn() }}
    />
  );

  expect(screen.getByText("Launch plan")).toBeTruthy();
  expect(screen.queryByText("Old project")).toBeNull();
  expect(screen.queryByText("Old notes")).toBeNull();
  expect(screen.queryByText("Archived")).toBeNull();
  expect(screen.getByLabelText("1 session needing attention")).toBeTruthy();
  expect(screen.getByLabelText("1 pinned session")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Open Launch plan" }).getAttribute("href"))
    .toBe("/projects?project=project-1");
  expect(screen.getByRole("link", { name: "Project settings for Launch plan" }).getAttribute("href"))
    .toBe("/projects?project=project-1&view=settings");
  fireEvent.click(screen.getByRole("button", { name: "Expand Launch plan" }));
  expect(screen.getByRole("button", { name: /^Launch research/ })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "New session" }));
  expect(onNewSession).toHaveBeenCalledOnce();

  fireEvent.keyDown(screen.getByRole("button", { name: "Session actions for Research notes" }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Add to project" }));
  fireEvent.click(await screen.findByRole("button", { name: "Add to project" }));
  await waitFor(() => expect(onAddToProject).toHaveBeenCalledWith("session-1", project.projectId));
});

it("does not offer project assignment for non-normal sessions", async () => {
  render(
    <SessionSidebar
      projects={[project]}
      list={{ sessions: [{ ...session, purpose: "skill_improvement" }], selectedId: null, isLoading: false, streamingIds: new Set(), errorId: null, onSelect: vi.fn(), onCreate: vi.fn().mockResolvedValue(undefined), onNewSession: vi.fn() }}
      rename={{ busyId: null, sessionId: null, renameDraft: "", onStartRename: vi.fn(), onCancelRename: vi.fn(), onConfirmRename: vi.fn(), onRenameDraftChange: vi.fn() }}
      deletion={{ busyId: null, onRequest: vi.fn() }}
      pinning={{ busyId: null, ids: new Set(), onToggle: vi.fn() }}
    />
  );

  fireEvent.keyDown(screen.getByRole("button", { name: "Session actions for Research notes" }), { key: "Enter" });
  expect(screen.queryByRole("menuitem", { name: "Add to project" })).toBeNull();
});

it("routes select, pin, rename, and delete actions through their owners", async () => {
  const onSelect = vi.fn();
  const onTogglePin = vi.fn();
  const onStartRename = vi.fn();
  const onRequestDelete = vi.fn();
  const rename = { busyId: null, sessionId: null, renameDraft: "", onStartRename, onCancelRename: vi.fn(), onConfirmRename: vi.fn(), onRenameDraftChange: vi.fn() };
  const deletion = { busyId: null, onRequest: onRequestDelete };
  const view = render(
    <SessionSidebar
      list={{ sessions: [session], selectedId: null, isLoading: false, streamingIds: new Set(), attentionIds: new Set(), errorId: null, onSelect, onCreate: vi.fn(), onNewSession: vi.fn() }}
      rename={rename}
      deletion={deletion}
      pinning={{ busyId: null, ids: new Set(), onToggle: onTogglePin }}
    />
  );
  fireEvent.click(screen.getByRole("button", { name: /^Research notes/ }));
  for (const name of ["Pin session", "Rename session", "Delete session"]) {
    fireEvent.keyDown(screen.getByRole("button", { name: /Session actions for/ }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  }
  await waitFor(() => expect(onStartRename).toHaveBeenCalledWith(session));
  expect(onSelect).toHaveBeenCalledWith("session-1");
  expect(onTogglePin).toHaveBeenCalledWith("session-1");
  expect(onRequestDelete).toHaveBeenCalledWith("session-1");

  view.rerender(
    <SessionSidebar
      list={{ sessions: [session], selectedId: null, isLoading: false, streamingIds: new Set(), attentionIds: new Set(), errorId: null, onSelect, onCreate: vi.fn(), onNewSession: vi.fn() }}
      rename={{ ...rename, sessionId: "session-1", renameDraft: "New title" }}
      deletion={deletion}
      pinning={{ busyId: null, ids: new Set(), onToggle: onTogglePin }}
    />
  );
  fireEvent.submit(screen.getByDisplayValue("New title").closest("form")!);
  expect(rename.onConfirmRename).toHaveBeenCalledWith("session-1");
});


it("archives idle sessions and disables archive for running turns and pending approvals", async () => {
  const onArchive = vi.fn();
  const props = {
    list: { sessions: [session], selectedId: null, isLoading: false, streamingIds: new Set<string>(), attentionIds: new Set<string>(), errorId: null, onSelect: vi.fn(), onCreate: vi.fn(), onNewSession: vi.fn() },
    rename: { busyId: null, sessionId: null, renameDraft: "", onStartRename: vi.fn(), onCancelRename: vi.fn(), onConfirmRename: vi.fn(), onRenameDraftChange: vi.fn() },
    deletion: { busyId: null, onRequest: vi.fn() },
    pinning: { busyId: null, ids: new Set<string>(), onToggle: vi.fn() },
    archive: { busyId: null, onArchive }
  };
  const view = render(<SessionSidebar {...props} />);
  fireEvent.keyDown(screen.getByRole("button", { name: /Session actions for/ }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Archive session" }));
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(onArchive).toHaveBeenCalledWith(session.sessionId);
  onArchive.mockClear();
  for (const state of [{ isRunning: true }, { hasPendingApprovals: true }]) {
    view.rerender(<SessionSidebar {...props} list={{ ...props.list, sessions: [{ ...session, ...state }], attentionIds: "hasPendingApprovals" in state ? new Set([session.sessionId]) : new Set() }} />);
    fireEvent.keyDown(screen.getByRole("button", { name: /Session actions for/ }), { key: "Enter" });
    const button = await screen.findByRole("menuitem", { name: "Archive session" });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    const reason = screen.getByText("hasPendingApprovals" in state
      ? "Resolve pending approvals before archiving"
      : "Wait for the current turn to finish before archiving");
    expect(button.getAttribute("aria-describedby")).toBe(reason.id);
    fireEvent.click(button);
    expect(onArchive).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  }
  view.rerender(<SessionSidebar {...props} list={{ ...props.list, sessions: [{ ...session, hasPendingApprovals: true }], attentionIds: new Set() }} />);
  fireEvent.keyDown(screen.getByRole("button", { name: /Session actions for/ }), { key: "Enter" });
  expect((await screen.findByRole("menuitem", { name: "Archive session" })).getAttribute("aria-disabled")).toBeNull();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  view.rerender(<SessionSidebar {...props} archive={{ ...props.archive, busyId: session.sessionId }} />);
  fireEvent.keyDown(screen.getByRole("button", { name: /Session actions for/ }), { key: "Enter" });
  const busyButton = await screen.findByRole("menuitem", { name: "Archive session" });
  expect(busyButton.getAttribute("aria-disabled")).toBe("true");
  expect(busyButton.getAttribute("aria-describedby")).toBe(screen.getByText("Wait for the current session change to finish").id);
});


it("shows stored failures for unselected sessions and clears them during retry", () => {
  const props = {
    list: { sessions: [{ ...session, hasTurnFailed: true }], selectedId: null, isLoading: false, streamingIds: new Set<string>(), errorId: null, onSelect: vi.fn(), onCreate: vi.fn(), onNewSession: vi.fn() },
    rename: { busyId: null, sessionId: null, renameDraft: "", onStartRename: vi.fn(), onCancelRename: vi.fn(), onConfirmRename: vi.fn(), onRenameDraftChange: vi.fn() },
    deletion: { busyId: null, onRequest: vi.fn() },
    pinning: { busyId: null, ids: new Set<string>(), onToggle: vi.fn() }
  };
  const view = render(<SessionSidebar {...props} />);
  expect(screen.getByRole("img", { name: "Failed" })).toBeTruthy();
  view.rerender(<SessionSidebar {...props} list={{ ...props.list, streamingIds: new Set([session.sessionId]) }} />);
  expect(screen.queryByRole("img", { name: "Failed" })).toBeNull();
  expect(screen.getByRole("img", { name: "Running" })).toBeTruthy();
});

it("delegates search and paging, disables pending loads and retries without hiding existing rows", () => {
  const list = {
    sessions: [session], selectedId: null, isLoading: false, streamingIds: new Set<string>(), errorId: null,
    onSelect: vi.fn(), onCreate: vi.fn(), onNewSession: vi.fn(), search: "", onSearch: vi.fn(), hasMore: true,
    isLoadingMore: false, onLoadMore: vi.fn(), error: null as string | null, onRetry: vi.fn()
  };
  const props = {
    list,
    rename: { busyId: null, sessionId: null, renameDraft: "", onStartRename: vi.fn(), onCancelRename: vi.fn(), onConfirmRename: vi.fn(), onRenameDraftChange: vi.fn() },
    deletion: { busyId: null, onRequest: vi.fn() },
    pinning: { busyId: null, ids: new Set<string>(), onToggle: vi.fn() }
  };
  const view = render(<SessionSidebar {...props} />);
  fireEvent.change(screen.getByLabelText("Search sessions"), { target: { value: "Older notes" } });
  expect(list.onSearch).toHaveBeenCalledWith("Older notes");
  fireEvent.click(screen.getByRole("button", { name: "Load more sessions" }));
  expect(list.onLoadMore).toHaveBeenCalledOnce();
  view.rerender(<SessionSidebar {...props} list={{ ...list, isLoadingMore: true }} />);
  expect(screen.getByRole("button", { name: "Loading..." }).hasAttribute("disabled")).toBe(true);
  view.rerender(<SessionSidebar {...props} list={{ ...list, error: "Page unavailable" }} />);
  expect(screen.getByRole("button", { name: /^Research notes/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(list.onRetry).toHaveBeenCalledOnce();
  view.rerender(<SessionSidebar {...props} list={{ ...list, search: "Missing", sessions: [], hasMore: false }} />);
  expect(screen.getByText("No matches")).toBeTruthy();
  expect(screen.queryByText("No sessions yet")).toBeNull();
});

it("trusts server search hits when the cached project name is stale and keeps counts independent of global paging", () => {
  const props = {
    projects: [project],
    list: {
      sessions: [{ ...session, projectId: project.projectId }], selectedId: null,
      isLoading: false, streamingIds: new Set<string>(), errorId: null,
      onSelect: vi.fn(), onCreate: vi.fn(), onNewSession: vi.fn(), search: "Renamed project", onSearch: vi.fn(), hasMore: true
    },
    rename: { busyId: null, sessionId: null, renameDraft: "", onStartRename: vi.fn(), onCancelRename: vi.fn(), onConfirmRename: vi.fn(), onRenameDraftChange: vi.fn() },
    deletion: { busyId: null, onRequest: vi.fn() },
    pinning: { busyId: null, ids: new Set<string>(), onToggle: vi.fn() }
  };
  const view = render(<SessionSidebar {...props} />);
  expect(screen.getByRole("button", { name: /^Research notes/ })).toBeTruthy();
  const count = screen.getByTitle("Loaded sessions").textContent;
  expect(count).toBe("1");
  view.rerender(<SessionSidebar {...props} list={{ ...props.list, hasMore: false }} />);
  expect(screen.getByTitle("Loaded sessions").textContent).toBe(count);
  // Without a server-search callback the component still supports local filtering.
  view.rerender(<SessionSidebar {...props} list={{ ...props.list, onSearch: undefined }} />);
  expect(screen.queryByRole("button", { name: /^Research notes/ })).toBeNull();
});

it("says when more projects exist and loads them on request", () => {
  const loadMore = vi.fn();
  render(
    <SessionSidebar
      projects={[project]}
      projectPages={{ hasMore: true, isLoadingMore: false, loadMore, loadMoreError: null }}
      list={{ sessions: [session], selectedId: null, isLoading: false, streamingIds: new Set(), errorId: null, onSelect: vi.fn(), onCreate: vi.fn(), onNewSession: vi.fn() }}
      rename={{ busyId: null, sessionId: null, renameDraft: "", onStartRename: vi.fn(), onCancelRename: vi.fn(), onConfirmRename: vi.fn(), onRenameDraftChange: vi.fn() }}
      deletion={{ busyId: null, onRequest: vi.fn() }}
      pinning={{ busyId: null, ids: new Set(), onToggle: vi.fn() }}
    />
  );
  expect(screen.getByText("1+").parentElement?.textContent).toBe("Projects1+");
  expect(screen.getByText("The sidebar shows the first 1 active projects and their sessions.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Load more projects" }));
  expect(loadMore).toHaveBeenCalledOnce();
});

it("shows search matches in projects that are not loaded instead of No matches", () => {
  const unloaded = { ...session, sessionId: "far", sessionName: "Budget review", projectId: "project-far" };
  render(
    <SessionSidebar
      projects={[project]}
      projectPages={{ hasMore: true, isLoadingMore: false, loadMore: vi.fn(), loadMoreError: null }}
      list={{ sessions: [session, unloaded], selectedId: null, isLoading: false, streamingIds: new Set(), errorId: null, onSelect: vi.fn(), onCreate: vi.fn(), onNewSession: vi.fn() }}
      rename={{ busyId: null, sessionId: null, renameDraft: "", onStartRename: vi.fn(), onCancelRename: vi.fn(), onConfirmRename: vi.fn(), onRenameDraftChange: vi.fn() }}
      deletion={{ busyId: null, onRequest: vi.fn() }}
      pinning={{ busyId: null, ids: new Set(), onToggle: vi.fn() }}
    />
  );
  expect(screen.queryByText("In other projects")).toBeNull();
  fireEvent.change(screen.getByRole("textbox", { name: "Search sessions" }), { target: { value: "budget" } });
  expect(screen.getByText("In other projects")).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Budget review/ })).toBeTruthy();
  expect(screen.queryByText("No matches")).toBeNull();
});

it("reuses unchanged session rows and keeps a menu initialized when the selection moves", async () => {
  const readEditAccess = vi.fn(() => true);
  const sessions = [
    session,
    { ...session, sessionId: "two", sessionName: "Second" },
    { ...session, sessionId: "three", sessionName: "Third", get canEdit() { return readEditAccess(); } }
  ];
  const list = {
    sessions, selectedId: session.sessionId, isLoading: false, streamingIds: new Set<string>(),
    errorId: null, onSelect: vi.fn(), onCreate: vi.fn(), onNewSession: vi.fn()
  };
  const props = {
    list,
    rename: { busyId: null, sessionId: null, renameDraft: "", onStartRename: vi.fn(), onCancelRename: vi.fn(),
      onConfirmRename: vi.fn(), onRenameDraftChange: vi.fn() },
    deletion: { busyId: null, onRequest: vi.fn() },
    pinning: { busyId: null, ids: new Set<string>(), onToggle: vi.fn() }
  };
  const view = render(<SessionSidebar {...props} />);
  const actions = () => screen.getByRole("button", { name: "Session actions for Third" });
  expect(actions().getAttribute("aria-expanded")).toBe("false");
  fireEvent.keyDown(actions(), { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Pin session" }));
  await waitFor(() => expect(actions().getAttribute("aria-expanded")).toBe("false"));
  expect(props.pinning.onToggle).toHaveBeenCalledWith("three");
  const trigger = actions();
  expect(readEditAccess).toHaveBeenCalled();
  readEditAccess.mockClear();
  view.rerender(<SessionSidebar {...props} list={{ ...list, selectedId: "two" }} />);
  expect(readEditAccess).not.toHaveBeenCalled();
  expect(actions()).toBe(trigger);
  view.rerender(<SessionSidebar {...props} list={{ ...list, selectedId: "three" }} />);
  expect(readEditAccess).toHaveBeenCalled();
});
