// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AdminSessionDetailMessage, AdminSessionDetailResponse } from "@cogniplane/shared-types";
import type { AdminSessionTimelineControl, AdminSessionTimelines } from "../../../hooks/use-admin-session-detail";
import { AdminSessionDetailSidebar } from "./admin-session-detail-sidebar";

const location = vi.hoisted(() => ({ query: "" }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(location.query) }));
afterEach(() => { cleanup(); location.query = ""; });
const detail: AdminSessionDetailResponse = {
  overview: {
    sessionId: "session-1", userId: "user-1", userEmail: "user@example.test", tenantId: "tenant-1", sessionName: "Research",
    status: "active", trashed: false, trashedAt: null, projectId: null, projectName: null, runtimeProvider: "deep-agents", createdAt: "2026-09-26T00:00:00Z", lastActivityAt: "2026-09-26T00:00:00Z",
    messageCount: 0, totalCostUsd: 0, totalTokens: 0
  },
  messages: [], approvals: [], piiRuns: [], auditEvents: [], toolEvents: [], messageToolResults: [], artifacts: [], skills: [], mcpServers: [],
  nextCursors: { messages: null, messageToolResults: null, toolEvents: null }
};

function timeline(overrides: Partial<AdminSessionTimelineControl> = {}): AdminSessionTimelineControl {
  return { hasMore: false, isLoading: false, error: null, loadMore: vi.fn(), ...overrides };
}
/** All lists complete, as for a session that fits in the first pages. */
function complete(overrides: Partial<AdminSessionTimelines> = {}): AdminSessionTimelines {
  return { messages: timeline(), messageToolResults: timeline(), toolEvents: timeline(), ...overrides };
}
const timelines = complete();

function message(messageId: string, overrides: Partial<AdminSessionDetailMessage> = {}): AdminSessionDetailMessage {
  return {
    messageId, role: "assistant", status: "completed", contentText: `Text of ${messageId}`, reasoningContent: "", planContent: "",
    modelName: null, inputTokens: null, outputTokens: null, totalTokens: null, costUsd: null, detailJson: {},
    createdAt: "2026-10-01T00:00:00Z", ...overrides
  };
}

it("opens conversation and keeps diagnostic views out of the primary tabs", () => {
  render(<AdminSessionDetailSidebar detail={detail} timelines={timelines} />);
  expect(screen.getByRole("tab", { name: "Conversation" }).getAttribute("aria-selected")).toBe("true");
  expect(screen.getByText("This session has no messages yet.")).toBeTruthy();
  expect(screen.getAllByRole("tab")).toHaveLength(4);
  expect(screen.queryByLabelText("Diagnostic view")).toBeNull();
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Alerts" }), { button: 0, ctrlKey: false });
  expect(screen.getByText("No alerts in this session.")).toBeTruthy();
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Approvals" }), { button: 0, ctrlKey: false });
  expect(screen.getByText("No approvals in this session.")).toBeTruthy();
});

it("preserves diagnostic deep links and lets admins switch diagnostic views", () => {
  location.query = "tab=raw";
  render(<AdminSessionDetailSidebar detail={detail} timelines={timelines} />);
  expect(screen.getByRole("tab", { name: "Diagnostics" }).getAttribute("aria-selected")).toBe("true");
  expect((screen.getByLabelText("Diagnostic view") as HTMLSelectElement).value).toBe("raw");
  expect(screen.getByText("No messages in this session.")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Diagnostic view"), { target: { value: "audit" } });
  expect(screen.getByText("No audit events for this session.")).toBeTruthy();
});

it("opens existing approval links directly", () => {
  location.query = "tab=approvals";
  render(<AdminSessionDetailSidebar detail={detail} timelines={timelines} />);
  expect(screen.getByRole("tab", { name: "Approvals" }).getAttribute("aria-selected")).toBe("true");
});

it("opens Conversation before focusing an alert's message without smooth motion", async () => {
  const { waitFor } = await import("@testing-library/react");
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
  const scroll = vi.fn();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scroll });
  try {
    location.query = "tab=alerts";
    render(<AdminSessionDetailSidebar detail={{ ...detail, messages: [{ messageId: "m1", role: "assistant", status: "error", contentText: "Sample failure", reasoningContent: "", planContent: "", modelName: null, inputTokens: null, outputTokens: null, totalTokens: null, costUsd: null, detailJson: {}, createdAt: "2026-10-01T00:00:00Z" }] }} timelines={timelines} />);
    fireEvent.click(screen.getByRole("button", { name: "Jump to message" }));
    await waitFor(() => expect(document.activeElement?.id).toBe("message-m1"));
    expect(screen.getByRole("tab", { name: "Conversation" }).getAttribute("aria-selected")).toBe("true");
    expect(scroll).toHaveBeenCalledWith({ block: "nearest", behavior: "auto" });
  } finally {
    if (original) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", original);
    else delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  }
});

it("shows no load control when each list is complete", () => {
  render(<AdminSessionDetailSidebar detail={{ ...detail, messages: [message("m1")] }} timelines={timelines} />);
  expect(screen.getByText("Text of m1")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Load more/ })).toBeNull();
});

it("says how many messages of the session are loaded and loads the next page", () => {
  const loadMore = vi.fn();
  const partial = { ...detail, overview: { ...detail.overview, messageCount: 3000 }, messages: [message("m1"), message("m2")] };
  render(<AdminSessionDetailSidebar detail={partial} timelines={complete({ messages: timeline({ hasMore: true, loadMore }) })} />);

  expect(screen.getByRole("status").textContent).toBe("Showing the first 2 messages of 3,000.");
  fireEvent.click(screen.getByRole("button", { name: "Load more messages" }));
  expect(loadMore).toHaveBeenCalledTimes(1);
});

it("does not start a second load while a page loads, and shows a failed load", () => {
  const loadMore = vi.fn();
  const partial = { ...detail, messages: [message("m1")] };
  const { rerender } = render(
    <AdminSessionDetailSidebar detail={partial} timelines={complete({ messages: timeline({ hasMore: true, isLoading: true, loadMore }) })} />
  );
  const busy = screen.getByRole("button", { name: "Loading…" });
  expect(busy.getAttribute("aria-busy")).toBe("true");
  fireEvent.click(busy);
  expect(loadMore).not.toHaveBeenCalled();

  rerender(
    <AdminSessionDetailSidebar detail={partial} timelines={complete({ messages: timeline({ hasMore: true, error: "Database is busy.", loadMore }) })} />
  );
  expect(screen.getByRole("alert").textContent).toBe("Database is busy.");
  // The loaded rows stay, and the admin can try again.
  expect(screen.getByText("Text of m1")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Load more messages" }));
  expect(loadMore).toHaveBeenCalledTimes(1);
});

it("tells the admin that the alerts cover the loaded messages only", () => {
  location.query = "tab=alerts";
  const partial = { ...detail, overview: { ...detail.overview, messageCount: 250 }, messages: [message("m1", { status: "error" })] };
  render(<AdminSessionDetailSidebar detail={partial} timelines={complete({ messages: timeline({ hasMore: true }) })} />);
  expect(screen.getByRole("status").textContent).toBe(
    "Message errors and links to messages cover the first 1 message of 250. Privacy scans and approvals are complete."
  );
  expect(screen.getByRole("button", { name: "Load more messages" })).toBeTruthy();
});

it("does not say that a session has no alerts while a failed message is not loaded", () => {
  location.query = "tab=alerts";
  // The header reads all messages: the session has a failed one, after the loaded page.
  const partial = { ...detail, overview: { ...detail.overview, messageCount: 3000, status: "errored" as const }, messages: [message("m1")] };
  const { rerender } = render(<AdminSessionDetailSidebar detail={partial} timelines={complete({ messages: timeline({ hasMore: true }) })} />);
  expect(screen.queryByText("No alerts in this session.")).toBeNull();
  expect(screen.getByText("No alerts in the loaded part of this session.")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toBe(
    "Message errors and links to messages cover the first 1 message of 3,000. Privacy scans and approvals are complete. A message of this session failed. It is not in the loaded messages."
  );

  // All messages loaded and none failed: the statement is about the session again.
  rerender(<AdminSessionDetailSidebar detail={{ ...partial, overview: { ...partial.overview, status: "active" } }} timelines={timelines} />);
  expect(screen.getByText("No alerts in this session.")).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();
});

const toolEvent = (toolCallId: string, createdAt: string, title: string): AdminSessionDetailResponse["toolEvents"][number] =>
  ({ toolCallId, messageId: null, approvalId: null, kind: "function", title, phase: "completed", status: "ok", durationMs: 1, payload: null, createdAt });
const toolResult = (toolResultId: string, createdAt: string, title: string): AdminSessionDetailResponse["messageToolResults"][number] =>
  ({ toolResultId, messageId: "m1", messageStatus: "completed", kind: "command", title, status: "completed", serverName: "", toolName: "", commandText: "", inputText: "", cwd: "", outputText: "", exitCode: 0, durationMs: 1, createdAt });

it("shows the tool timeline up to the list that stops first, and loads that list only", () => {
  location.query = "tab=tools";
  const loadResults = vi.fn();
  const loadEvents = vi.fn();
  const partial: AdminSessionDetailResponse = {
    ...detail,
    // The events page reaches 10:10. The results page stops at 10:04 (its byte budget).
    toolEvents: [toolEvent("c1", "2026-10-01T10:00:00Z", "search before"), toolEvent("c2", "2026-10-01T10:10:00Z", "search after")],
    messageToolResults: [toolResult("r1", "2026-10-01T10:04:00Z", "Run tests")]
  };
  render(<AdminSessionDetailSidebar detail={partial} timelines={complete({
    messageToolResults: timeline({ hasMore: true, loadMore: loadResults }),
    toolEvents: timeline({ hasMore: true, loadMore: loadEvents })
  })} />);

  expect(screen.getByText("search before")).toBeTruthy();
  expect(screen.getByText("Run tests")).toBeTruthy();
  // Results between 10:04 and 10:10 are not loaded, so the event of 10:10 waits.
  expect(screen.queryByText("search after")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe(
    `Showing the tool calls until ${new Date("2026-10-01T10:04:00Z").toLocaleString()}. Later tool calls are not loaded.`
  );

  fireEvent.click(screen.getByRole("button", { name: "Load more tool calls" }));
  expect(loadResults).toHaveBeenCalledTimes(1);
  expect(loadEvents).not.toHaveBeenCalled();
});

it("shows all loaded tool rows when both tool lists are complete", () => {
  location.query = "tab=tools";
  const full: AdminSessionDetailResponse = {
    ...detail,
    toolEvents: [toolEvent("c1", "2026-10-01T10:00:00Z", "search before"), toolEvent("c2", "2026-10-01T10:10:00Z", "search after")],
    messageToolResults: [toolResult("r1", "2026-10-01T10:04:00Z", "Run tests")]
  };
  render(<AdminSessionDetailSidebar detail={full} timelines={timelines} />);
  expect(screen.getByText("search after")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Load more tool calls" })).toBeNull();
});

it("says in the raw view that Copy all copies the loaded messages", () => {
  location.query = "tab=raw";
  const partial = { ...detail, overview: { ...detail.overview, messageCount: 9 }, messages: [message("m1")] };
  render(<AdminSessionDetailSidebar detail={partial} timelines={complete({ messages: timeline({ hasMore: true }) })} />);
  expect(screen.getByRole("status").textContent).toBe('Showing the first 1 message of 9. "Copy all" copies the loaded messages.');
});
