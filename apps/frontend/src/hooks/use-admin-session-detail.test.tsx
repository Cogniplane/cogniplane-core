// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createTestQueryClient, waitForHook } from "../test-helpers/query-client";
import type { AdminSessionDetailResponse } from "@cogniplane/shared-types";
import type { ReactNode } from "react";

import {
  getAdminSessionDetail,
  listAdminSessionMessages,
  listAdminSessionToolEvents,
  listAdminSessionToolResults
} from "../lib/admin-api";
import { ApiError } from "../lib/api-client";
import { useAdminSessionDetailData } from "./use-admin-session-detail";

vi.mock("../lib/admin-api", () => ({
  getAdminSessionDetail: vi.fn(),
  listAdminSessionMessages: vi.fn(),
  listAdminSessionToolResults: vi.fn(),
  listAdminSessionToolEvents: vi.fn()
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const NO_CURSORS = { messages: null, messageToolResults: null, toolEvents: null };
const detail = { overview: { sessionId: "s1" }, nextCursors: NO_CURSORS } as unknown as AdminSessionDetailResponse;

type Message = AdminSessionDetailResponse["messages"][number];
const message = (messageId: string) => ({ messageId }) as Message;
/** A detail whose first page of messages is `ids`, with rows after it when `cursor` is set. */
function pagedDetail(ids: string[], cursor: string | null): AdminSessionDetailResponse {
  return {
    overview: { sessionId: "s1" }, messages: ids.map(message), messageToolResults: [], toolEvents: [],
    nextCursors: { ...NO_CURSORS, messages: cursor }
  } as unknown as AdminSessionDetailResponse;
}
const ids = (result: { current: ReturnType<typeof useAdminSessionDetailData> }) =>
  result.current.detail?.messages.map((item) => item.messageId);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** The error request() throws for a JSON error body. */
function apiError(status: number, body: { error: string; message?: string }, path = "/admin/sessions/s1") {
  return new ApiError({ status, code: body.error, method: "GET", path, message: body.message ?? body.error });
}

function renderDetail(sessionId: string | null) {
  // retryDelay 0 keeps the two retries of a transient error fast.
  const client = createTestQueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return renderHook(() => useAdminSessionDetailData(sessionId), { wrapper });
}

it("returns the detail of a loaded session", async () => {
  vi.mocked(getAdminSessionDetail).mockResolvedValue(detail);
  const { result } = renderDetail("s1");

  await waitForHook(() => expect(result.current.detail).toBe(detail));
  expect(result.current).toMatchObject({ error: null, available: true, isNotFound: false, isLoading: false });
});

it("does not request anything without a session id", () => {
  const { result } = renderDetail(null);

  // A disabled query does not load. Without `enabled`, it would run and fail.
  expect(result.current.isLoading).toBe(false);
  expect(getAdminSessionDetail).not.toHaveBeenCalled();
  expect(result.current.detail).toBeNull();
});

it("reports a missing session once, without retries or an error message", async () => {
  vi.mocked(getAdminSessionDetail).mockRejectedValue(apiError(404, { error: "session_not_found" }));
  const { result } = renderDetail("s1");

  await waitForHook(() => expect(result.current.isNotFound).toBe(true));
  expect(result.current).toMatchObject({ detail: null, error: null, available: true });
  expect(getAdminSessionDetail).toHaveBeenCalledTimes(1);
});

it.each([
  // The current backend answers an unknown route with its own 404 body.
  ["the current backend", { error: "not_found" }],
  // Backends before 2026-06-13 send Fastify's default body.
  ["an older backend", { error: "Not Found", message: "Route GET:/admin/sessions/s1 not found" }]
])("says session review is unavailable when %s has no such route", async (_backend, body) => {
  vi.mocked(getAdminSessionDetail).mockRejectedValue(apiError(404, body));
  const { result } = renderDetail("s1");

  await waitForHook(() => expect(result.current.available).toBe(false));
  expect(result.current).toMatchObject({
    detail: null, isNotFound: false, error: "Session review is not available on this deployment yet."
  });
});

it("retries a failed load twice, then shows the server's message", async () => {
  vi.mocked(getAdminSessionDetail).mockRejectedValue(apiError(500, { error: "internal", message: "Database is busy." }));
  const { result } = renderDetail("s1");

  await waitForHook(() => expect(result.current.error).toBe("Database is busy."));
  expect(getAdminSessionDetail).toHaveBeenCalledTimes(3);
  expect(result.current.available).toBe(true);
});

it("reports complete lists for a session that fits in the first pages, and loads nothing", async () => {
  vi.mocked(getAdminSessionDetail).mockResolvedValue(pagedDetail(["m1"], null));
  const { result } = renderDetail("s1");
  await waitForHook(() => expect(ids(result)).toEqual(["m1"]));

  expect(result.current.timelines.messages).toMatchObject({ hasMore: false, isLoading: false, error: null });
  act(() => result.current.timelines.messages.loadMore());
  expect(listAdminSessionMessages).not.toHaveBeenCalled();
});

it("appends each next page of messages and follows the cursor to the end", async () => {
  vi.mocked(getAdminSessionDetail).mockResolvedValue(pagedDetail(["m1", "m2"], "c1"));
  vi.mocked(listAdminSessionMessages)
    .mockResolvedValueOnce({ items: [message("m3")], nextCursor: "c2" })
    .mockResolvedValueOnce({ items: [message("m4")], nextCursor: null });
  const { result } = renderDetail("s1");
  await waitForHook(() => expect(result.current.timelines.messages.hasMore).toBe(true));

  act(() => result.current.timelines.messages.loadMore());
  expect(result.current.timelines.messages.isLoading).toBe(true);
  await waitForHook(() => expect(ids(result)).toEqual(["m1", "m2", "m3"]));
  expect(listAdminSessionMessages).toHaveBeenLastCalledWith("s1", "c1");
  expect(result.current.timelines.messages).toMatchObject({ hasMore: true, isLoading: false });

  act(() => result.current.timelines.messages.loadMore());
  await waitForHook(() => expect(ids(result)).toEqual(["m1", "m2", "m3", "m4"]));
  expect(listAdminSessionMessages).toHaveBeenLastCalledWith("s1", "c2");
  expect(result.current.timelines.messages.hasMore).toBe(false);
  // The other lists were complete: their routes got no request.
  expect(listAdminSessionToolResults).not.toHaveBeenCalled();
  expect(listAdminSessionToolEvents).not.toHaveBeenCalled();
});

it("pages the tool results and the tool events apart from the messages", async () => {
  const first = {
    ...pagedDetail(["m1"], null),
    nextCursors: { messages: null, messageToolResults: "r1", toolEvents: "e1" }
  } as AdminSessionDetailResponse;
  vi.mocked(getAdminSessionDetail).mockResolvedValue(first);
  vi.mocked(listAdminSessionToolResults).mockResolvedValue({
    items: [{ toolResultId: "tr2" }] as AdminSessionDetailResponse["messageToolResults"], nextCursor: null
  });
  vi.mocked(listAdminSessionToolEvents).mockResolvedValue({
    items: [{ toolCallId: "call2" }] as AdminSessionDetailResponse["toolEvents"], nextCursor: "e2"
  });
  const { result } = renderDetail("s1");
  await waitForHook(() => expect(result.current.timelines.toolEvents.hasMore).toBe(true));

  act(() => {
    result.current.timelines.messageToolResults.loadMore();
    result.current.timelines.toolEvents.loadMore();
  });
  await waitForHook(() => expect(result.current.detail?.toolEvents).toHaveLength(1));
  await waitForHook(() => expect(result.current.detail?.messageToolResults).toHaveLength(1));
  expect(listAdminSessionToolResults).toHaveBeenCalledWith("s1", "r1");
  expect(listAdminSessionToolEvents).toHaveBeenCalledWith("s1", "e1");
  expect(result.current.timelines.messageToolResults.hasMore).toBe(false);
  expect(result.current.timelines.toolEvents.hasMore).toBe(true);
  expect(ids(result)).toEqual(["m1"]);
});

it("sends one request for a list while its page loads", async () => {
  vi.mocked(getAdminSessionDetail).mockResolvedValue(pagedDetail(["m1"], "c1"));
  const page = deferred<{ items: Message[]; nextCursor: string | null }>();
  vi.mocked(listAdminSessionMessages).mockReturnValue(page.promise);
  const { result } = renderDetail("s1");
  await waitForHook(() => expect(result.current.timelines.messages.hasMore).toBe(true));

  act(() => {
    result.current.timelines.messages.loadMore();
    result.current.timelines.messages.loadMore();
  });
  act(() => result.current.timelines.messages.loadMore());
  expect(listAdminSessionMessages).toHaveBeenCalledTimes(1);

  await act(async () => page.resolve({ items: [message("m2")], nextCursor: null }));
  expect(ids(result)).toEqual(["m1", "m2"]);
});

it("keeps the loaded rows and the cursor when a page fails, so that the admin can try again", async () => {
  vi.mocked(getAdminSessionDetail).mockResolvedValue(pagedDetail(["m1"], "c1"));
  vi.mocked(listAdminSessionMessages)
    .mockRejectedValueOnce(apiError(500, { error: "internal", message: "Database is busy." }, "/admin/sessions/s1/messages"))
    .mockResolvedValueOnce({ items: [message("m2")], nextCursor: null });
  const { result } = renderDetail("s1");
  await waitForHook(() => expect(result.current.timelines.messages.hasMore).toBe(true));

  act(() => result.current.timelines.messages.loadMore());
  await waitForHook(() => expect(result.current.timelines.messages.error).toBe("Database is busy."));
  expect(result.current.timelines.messages).toMatchObject({ hasMore: true, isLoading: false });
  expect(ids(result)).toEqual(["m1"]);
  // The failure of a page is not a failure of the detail.
  expect(result.current.error).toBeNull();

  act(() => result.current.timelines.messages.loadMore());
  await waitForHook(() => expect(ids(result)).toEqual(["m1", "m2"]));
  expect(listAdminSessionMessages).toHaveBeenLastCalledWith("s1", "c1");
  expect(result.current.timelines.messages.error).toBeNull();
});

it("drops the loaded pages when the detail loads again, and ignores a page that arrives after", async () => {
  vi.mocked(getAdminSessionDetail)
    .mockResolvedValueOnce(pagedDetail(["m1"], "c1"))
    .mockResolvedValueOnce(pagedDetail(["m1", "new"], "c9"));
  const late = deferred<{ items: Message[]; nextCursor: string | null }>();
  vi.mocked(listAdminSessionMessages)
    .mockResolvedValueOnce({ items: [message("m2")], nextCursor: "c2" })
    .mockReturnValueOnce(late.promise);
  const { result } = renderDetail("s1");
  await waitForHook(() => expect(result.current.timelines.messages.hasMore).toBe(true));
  act(() => result.current.timelines.messages.loadMore());
  await waitForHook(() => expect(ids(result)).toEqual(["m1", "m2"]));

  // A page of the old detail is still on its way when the admin reloads.
  act(() => result.current.timelines.messages.loadMore());
  act(() => result.current.retry());
  await waitForHook(() => expect(ids(result)).toEqual(["m1", "new"]));

  await act(async () => late.resolve({ items: [message("stale")], nextCursor: null }));
  expect(ids(result)).toEqual(["m1", "new"]);
  // The next page continues the new first page.
  expect(result.current.timelines.messages).toMatchObject({ hasMore: true, isLoading: false });
  vi.mocked(listAdminSessionMessages).mockResolvedValueOnce({ items: [message("m3")], nextCursor: null });
  act(() => result.current.timelines.messages.loadMore());
  await waitForHook(() => expect(ids(result)).toEqual(["m1", "new", "m3"]));
  expect(listAdminSessionMessages).toHaveBeenLastCalledWith("s1", "c9");
});
