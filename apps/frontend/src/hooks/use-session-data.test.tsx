// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, cleanup } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestQueryClient, waitForHook } from "../test-helpers/query-client";

// vitest runs with globals:false, so RTL cannot auto-register its cleanup.
afterEach(cleanup);

import type { Approval, Message } from "@cogniplane/shared-types";

import { nextReadOrder } from "../lib/agui/read-order";
import { useSessionData } from "./use-session-data";

// One settler per pending listMessages call, so resolve and reject can never
// drift out of step the way two parallel arrays would.
type MessageSettler = {
  resolve: (messages: unknown[]) => void;
  reject: (error: Error) => void;
};
const apiState = vi.hoisted(() => ({
  pendingMessageLoads: [] as MessageSettler[],
  artifacts: [] as unknown[],
  approvals: [] as unknown[]
}));

const bootstrapRequest = vi.hoisted(() => vi.fn());
vi.mock("../lib/api-client", () => ({ requestJson: bootstrapRequest }));

vi.mock("../lib/message-api", () => ({
  listMessages: vi.fn(
    () =>
      new Promise<{ messages: unknown[]; hasMore: boolean }>((resolve, reject) => {
        // listMessages returns a paged envelope. Tests still settle with a
        // bare Message[], so wrap it here rather than churning every call site.
        apiState.pendingMessageLoads.push({
          resolve: (messages: unknown[]) => resolve({ messages, hasMore: false }),
          reject
        });
      })
  )
}));

vi.mock("../lib/artifact-api", () => ({
  listArtifacts: vi.fn(async () => apiState.artifacts)
}));

vi.mock("../lib/session-api", () => ({
  listApprovals: vi.fn(async () => apiState.approvals)
}));

function serverMessage(messageId: string, content: string): Message {
  return {
    messageId,
    sessionId: "s-1",
    role: "user",
    status: "completed",
    content,
    reasoningContent: "",
    reasoningSegments: null,
    planContent: "",
    toolResults: [],
    tokenUsage: null,
    modelName: null,
    costUsd: null,
    feedbackRating: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z"
  };
}

function approval(approvalId: string, sessionId: string): Approval {
  return {
    approvalId,
    sessionId,
    itemId: "item-1",
    kind: "mcp_tool",
    title: "Approve",
    summary: "Pending action",
    status: "pending"
  };
}

function renderSessionData(initialSessionId: string | null = "s-1", bootstrap = false) {
  // Mirror the app's 30s staleTime: a switch-back inside that window is exactly
  // the case where the cache would otherwise be served with no refetch.
  const queryClient = createTestQueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000 } }
  });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);

  const rendered = renderHook(
    ({ sessionId }: { sessionId: string | null }) =>
      useSessionData({ selectedSessionId: sessionId, bootstrap }),
    { wrapper, initialProps: { sessionId: initialSessionId } }
  );
  return { ...rendered, queryClient };
}

async function settleInitialLoad(
  result: { current: ReturnType<typeof useSessionData> },
  resultMessages: Message[]
) {
  // The mounted useQuery issues the first listMessages call; settle it AND
  // wait for the populate effect to apply it (TanStack batches the query
  // notification, so the effect can land a tick after the resolve).
  await act(async () => {
    apiState.pendingMessageLoads.shift()?.resolve(resultMessages);
  });
  await waitForHook(() => {
    expect(result.current.saved).toBeDefined();
    expect(result.current.messages).toHaveLength(resultMessages.length);
  });
}

describe("useSessionData: refreshSessionData vs in-flight sends", () => {
  beforeEach(() => {
    apiState.pendingMessageLoads.length = 0;
    apiState.artifacts = [];
    apiState.approvals = [];
  });

  it("bootstraps the saved details with one read and keeps the clipped transcript warning", async () => {
    bootstrapRequest.mockResolvedValueOnce({
      messages: [serverMessage("m", "hello")], hasMore: true, artifacts: [], approvals: [approval("a", "s-1")]
    });
    const { result } = renderSessionData("s-1", true);
    await waitForHook(() => expect(result.current.reports?.usage).toContain("Latest messages only"));
    expect(result.current.savedApprovals[0]?.approvalId).toBe("a");
    expect(bootstrapRequest).toHaveBeenCalledTimes(1);
    expect(bootstrapRequest.mock.calls[0]?.[0]).toBe("/sessions/s-1/bootstrap");
    expect(apiState.pendingMessageLoads).toHaveLength(0);
  });

  it("shares an in-flight selection read and only offers reports after a successful visit", async () => {
    const { result, rerender } = renderSessionData(null);
    act(() => result.current.prefetchSessionData("s-1"));
    rerender({ sessionId: "s-1" });
    expect(apiState.pendingMessageLoads).toHaveLength(1);
    expect(result.current.reports).toBeUndefined();
    await settleInitialLoad(result, [serverMessage("m", "hello")]);
    expect(result.current.reports?.usage).toContain("0 context tokens");
    expect(result.current.reports?.files).toContain("No ready files");
    rerender({ sessionId: "s-2" });
    expect(result.current.reports).toBeUndefined();
    await act(async () => apiState.pendingMessageLoads.shift()?.reject(new Error("denied")));
    expect(result.current.reports).toBeUndefined();
  });

  it("a refresh that completes uninterrupted replaces messages with the server snapshot", async () => {
    const { result } = renderSessionData();
    await settleInitialLoad(result, [serverMessage("m-1", "turn 1 question")]);

    let refreshDone: Promise<void> | null = null;
    act(() => {
      refreshDone = result.current.refreshSessionData("s-1");
    });
    await waitForHook(() => expect(apiState.pendingMessageLoads).toHaveLength(1));

    await act(async () => {
      apiState.pendingMessageLoads.shift()?.resolve([
        serverMessage("m-1", "turn 1 question"),
        serverMessage("m-2", "turn 1 answer")
      ]);
      await refreshDone;
    });

    await waitForHook(() =>
      expect(result.current.messages.map((m) => m.content)).toEqual([
        "turn 1 question",
        "turn 1 answer"
      ])
    );
  });

  it("overlapping refreshes resolve last-call-wins, not last-land-wins", async () => {
    const { result } = renderSessionData();
    await settleInitialLoad(result, []);

    let firstRefresh: Promise<void> | null = null;
    let secondRefresh: Promise<void> | null = null;
    act(() => {
      firstRefresh = result.current.refreshSessionData("s-1");
    });
    await waitForHook(() => expect(apiState.pendingMessageLoads).toHaveLength(1));
    act(() => {
      secondRefresh = result.current.refreshSessionData("s-1");
    });
    await waitForHook(() => expect(apiState.pendingMessageLoads).toHaveLength(2));

    const [resolveFirst, resolveSecond] = apiState.pendingMessageLoads.splice(0, 2);

    // The newer refresh lands first with newer data...
    await act(async () => {
      resolveSecond?.resolve([serverMessage("m-new", "newer snapshot")]);
      await secondRefresh;
    });
    // ...then the older one lands with stale data and must be discarded.
    await act(async () => {
      resolveFirst?.resolve([serverMessage("m-old", "stale snapshot")]);
      await firstRefresh;
    });

    await waitForHook(() =>
      expect(result.current.messages.map((m) => m.content)).toEqual(["newer snapshot"])
    );
  });
});

describe("useSessionData: switch-back serves fresh data, not the cached snapshot (R72)", () => {
  beforeEach(() => {
    apiState.pendingMessageLoads.length = 0;
  });

  it("holds readiness until a fetch that started after the switch resolves", async () => {
    const { result, rerender } = renderSessionData("s-1");
    await settleInitialLoad(result, [serverMessage("m-1", "A turn 1")]);

    // Switch to B and settle it, so A's entry stays in the cache.
    rerender({ sessionId: "s-2" });
    expect(result.current.messages).toEqual([]);
    expect(result.current.saved).toBeUndefined();
    await act(async () => {
      apiState.pendingMessageLoads.shift()?.resolve([serverMessage("m-9", "B turn 1")]);
    });
    await waitForHook(() => expect(result.current.saved).toBeDefined());

    // Back to A, well inside the 30s stale window. The cached A entry is
    // returned synchronously, but it predates whatever the agent wrote while
    // the user was away.
    rerender({ sessionId: "s-1" });

    // The consumer reads `initialMessages` once, at construction, so readiness
    // must stay false while only the stale snapshot is available. Asserting the
    // query was invalidated would pass here with the bug still on screen.
    await waitForHook(() => expect(apiState.pendingMessageLoads).toHaveLength(1));
    expect(result.current.saved).toBeUndefined();

    // The post-switch fetch lands with the turn that arrived while away.
    await act(async () => {
      apiState.pendingMessageLoads.shift()?.resolve([
        serverMessage("m-1", "A turn 1"),
        serverMessage("m-2", "A turn 2, written while away")
      ]);
    });

    await waitForHook(() => expect(result.current.saved).toBeDefined());
    expect(result.current.messages.map((m) => m.content)).toEqual([
      "A turn 1",
      "A turn 2, written while away"
    ]);
  });

  it("stays ready after a post-turn refresh writes through the cache", async () => {
    const { result } = renderSessionData();
    await settleInitialLoad(result, [serverMessage("m-1", "turn 1")]);

    let refreshDone: Promise<void> | null = null;
    act(() => {
      refreshDone = result.current.refreshSessionData("s-1");
    });
    await waitForHook(() => expect(apiState.pendingMessageLoads).toHaveLength(1));
    expect(result.current.saved).toBeDefined();
    await act(async () => {
      apiState.pendingMessageLoads.shift()?.resolve([
        serverMessage("m-1", "turn 1"),
        serverMessage("m-2", "turn 2")
      ]);
      await refreshDone;
    });

    // The refresh writes the cache itself, so its data is newer than the switch.
    expect(result.current.saved).toBeDefined();
  });
});

describe("useSessionData: a failed post-switch refetch falls back to the cache", () => {
  beforeEach(() => {
    apiState.pendingMessageLoads.length = 0;
  });

  it("renders the cached transcript rather than holding readiness false forever", async () => {
    const { result, rerender } = renderSessionData("s-1");
    await settleInitialLoad(result, [serverMessage("m-1", "A turn 1")]);

    rerender({ sessionId: "s-2" });
    await act(async () => {
      apiState.pendingMessageLoads.shift()?.resolve([serverMessage("m-9", "B turn 1")]);
    });
    await waitForHook(() => expect(result.current.saved).toBeDefined());

    // Back to A; the freshness refetch fails (network blip, 5xx, restart).
    rerender({ sessionId: "s-1" });
    await waitForHook(() => expect(apiState.pendingMessageLoads).toHaveLength(1));
    await act(async () => {
      apiState.pendingMessageLoads.shift()?.reject(new Error("network down"));
    });

    // `dataUpdatedAt` never advances on a failure, so a gate keyed only on it
    // would leave the shell rendering an empty pane over good cached rows.
    await waitForHook(() => expect(result.current.saved).toBeDefined());
    expect(result.current.messages.map((m) => m.content)).toEqual(["A turn 1"]);
  });

  it("does not reuse a previous refetch error as freshness on a later revisit", async () => {
    const { result, rerender } = renderSessionData("s-1");
    await settleInitialLoad(result, [serverMessage("m-1", "A cached")]);

    rerender({ sessionId: "s-2" });
    await act(async () => {
      apiState.pendingMessageLoads.shift()?.resolve([serverMessage("m-2", "B cached")]);
    });
    await waitForHook(() => expect(result.current.saved).toBeDefined());

    rerender({ sessionId: "s-1" });
    await waitForHook(() => expect(apiState.pendingMessageLoads).toHaveLength(1));
    await act(async () => {
      apiState.pendingMessageLoads.shift()?.reject(new Error("first revisit failed"));
    });
    await waitForHook(() => expect(result.current.saved).toBeDefined());

    rerender({ sessionId: "s-2" });
    await waitForHook(() => expect(apiState.pendingMessageLoads).toHaveLength(1));
    await act(async () => {
      apiState.pendingMessageLoads.shift()?.resolve([serverMessage("m-2", "B refreshed")]);
    });
    await waitForHook(() => expect(result.current.saved).toBeDefined());

    rerender({ sessionId: "s-1" });
    await waitForHook(() => expect(apiState.pendingMessageLoads).toHaveLength(1));

    expect(result.current.messages.map((message) => message.content)).toEqual(["A cached"]);
    expect(result.current.saved).toBeUndefined();

    await act(async () => {
      apiState.pendingMessageLoads.shift()?.reject(new Error("second revisit failed"));
    });
    await waitForHook(() => expect(result.current.saved).toBeDefined());
  });
});

describe("useSessionData: session-scoped ownership", () => {
  beforeEach(() => {
    apiState.pendingMessageLoads.length = 0;
    apiState.artifacts = [];
    apiState.approvals = [];
  });

  it("clears rows, readiness, and approvals when the selection becomes null", async () => {
    const pendingApproval = approval("a-1", "s-1");
    apiState.approvals = [pendingApproval];
    apiState.artifacts = [{ artifactId: "f-1" }];
    const { result, rerender } = renderSessionData();
    await settleInitialLoad(result, [serverMessage("m-1", "loaded")]);
    expect(result.current.artifacts).toEqual([{ artifactId: "f-1" }]);
    expect(result.current.savedApprovals).toEqual([pendingApproval]);

    rerender({ sessionId: null });

    expect(result.current.messages).toEqual([]);
    expect(result.current.artifacts).toEqual([]);
    expect(result.current.saved).toBeUndefined();
    expect(result.current.savedApprovals).toEqual([]);
  });

  it("keeps an uncached failed selection empty and reports the failure", async () => {
    const { result } = renderSessionData();
    await act(async () => {
      apiState.pendingMessageLoads.shift()?.reject(new Error("session unavailable"));
    });

    await waitForHook(() => expect(result.current.loadError).toBe("session unavailable"));
    expect(result.current.messages).toEqual([]);
    expect(result.current.artifacts).toEqual([]);
    expect(result.current.saved).toBeUndefined();
  });

  it("does not let a refresh for another session supersede the selected session refresh", async () => {
    const { result } = renderSessionData();
    await settleInitialLoad(result, []);

    let refreshA!: Promise<void>;
    let refreshB!: Promise<void>;
    act(() => {
      refreshA = result.current.refreshSessionData("s-1");
    });
    await waitForHook(() => expect(apiState.pendingMessageLoads).toHaveLength(1));
    act(() => {
      refreshB = result.current.refreshSessionData("s-2");
    });
    await waitForHook(() => expect(apiState.pendingMessageLoads).toHaveLength(2));
    const [loadA, loadB] = apiState.pendingMessageLoads.splice(0, 2);

    await act(async () => {
      loadB?.resolve([serverMessage("b-1", "session B")]);
      await refreshB;
      loadA?.resolve([serverMessage("a-1", "session A")]);
      await refreshA;
    });

    await waitForHook(() =>
      expect(result.current.messages.map((message) => message.content)).toEqual(["session A"])
    );
  });

  it("makes the newest of two back-to-back refreshes authoritative", async () => {
    const { result } = renderSessionData();
    await settleInitialLoad(result, []);

    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = result.current.refreshSessionData("s-1");
      second = result.current.refreshSessionData("s-1");
    });
    await waitForHook(() => expect(apiState.pendingMessageLoads).toHaveLength(2));
    const [older, newer] = apiState.pendingMessageLoads.splice(0, 2);

    await act(async () => {
      newer?.resolve([serverMessage("new", "newest call")]);
      await second;
      older?.resolve([serverMessage("old", "older call")]);
      await first;
    });
    await waitForHook(() =>
      expect(result.current.messages.map((message) => message.content)).toEqual(["newest call"])
    );
  });

});

describe("useSessionData: saved side state for the chat", () => {
  beforeEach(() => {
    apiState.pendingMessageLoads.length = 0;
    apiState.artifacts = [];
    apiState.approvals = [];
  });

  it("gives each read a higher read order, taken when the request starts", async () => {
    apiState.approvals = [approval("ap-1", "s-1")];
    const { result } = renderSessionData();
    // The request is in flight: a live event from now on is newer than its result.
    await waitForHook(() => expect(apiState.pendingMessageLoads).toHaveLength(1));
    const liveEvent = nextReadOrder();
    await settleInitialLoad(result, [serverMessage("m-1", "question")]);

    const first = result.current.saved;
    expect(first?.approvals).toEqual([approval("ap-1", "s-1")]);
    expect(first?.readOrder).toBeLessThan(liveEvent);

    let refreshDone: Promise<void> | null = null;
    act(() => {
      refreshDone = result.current.refreshSessionData("s-1");
    });
    await waitForHook(() => expect(apiState.pendingMessageLoads).toHaveLength(1));
    await act(async () => {
      apiState.pendingMessageLoads.shift()?.resolve([serverMessage("m-1", "question")]);
      await refreshDone;
    });
    await waitForHook(() => expect(result.current.saved?.readOrder).toBeGreaterThan(liveEvent));
  });
});
