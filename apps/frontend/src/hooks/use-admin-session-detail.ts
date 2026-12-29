"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useQuery } from "@tanstack/react-query";

import {
  getAdminSessionDetail,
  listAdminSessionMessages,
  listAdminSessionToolEvents,
  listAdminSessionToolResults
} from "../lib/admin-api";
import { ApiError } from "../lib/api-client";
import {
  isRouteNotFoundError,
  toErrorMessage,
  toRouteUnavailableMessage
} from "../lib/error-utils";
import { queryKeys } from "../lib/query-keys";
import type { AdminSessionDetailResponse } from "@cogniplane/shared-types";

// Match the error code, not the message: the backend may add a readable
// message to this 404 later.
function isSessionNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.code === "session_not_found";
}

/** The lists of the detail that the backend returns one page at a time. */
export type AdminSessionTimelineKey = "messages" | "messageToolResults" | "toolEvents";

export const ADMIN_SESSION_TIMELINE_KEYS: readonly AdminSessionTimelineKey[] = [
  "messages",
  "messageToolResults",
  "toolEvents"
];

export type AdminSessionTimelineControl = {
  /** True while the backend has rows after the loaded ones. */
  hasMore: boolean;
  isLoading: boolean;
  /** The failure of the last "load more" of this list. */
  error: string | null;
  loadMore: () => void;
};

export type AdminSessionTimelines = Record<AdminSessionTimelineKey, AdminSessionTimelineControl>;

type TimelineItems = {
  [K in AdminSessionTimelineKey]: AdminSessionDetailResponse[K];
};

type TimelinePage<K extends AdminSessionTimelineKey> = { items: TimelineItems[K]; nextCursor: string | null };

const READ_PAGE: { [K in AdminSessionTimelineKey]: (sessionId: string, cursor: string) => Promise<TimelinePage<K>> } = {
  messages: listAdminSessionMessages,
  messageToolResults: listAdminSessionToolResults,
  toolEvents: listAdminSessionToolEvents
};

/**
 * Pages loaded after the first page of `base`. They belong to one detail
 * response: when the detail loads again, `base` changes and they are dropped,
 * because their cursors continue the old first page.
 */
type LoadedPages = {
  base: AdminSessionDetailResponse;
  more: { [K in AdminSessionTimelineKey]?: TimelinePage<K> };
  errors: Partial<Record<AdminSessionTimelineKey, string>>;
};

function appendPage<K extends AdminSessionTimelineKey>(
  more: LoadedPages["more"],
  key: K,
  page: TimelinePage<K>
): LoadedPages["more"] {
  const loaded = (more[key]?.items ?? []) as unknown[];
  const items = [...loaded, ...(page.items as unknown[])] as TimelineItems[K];
  return { ...more, [key]: { items, nextCursor: page.nextCursor } };
}

export function useAdminSessionDetailData(sessionId: string | null) {
  const query = useQuery<AdminSessionDetailResponse>({
    queryKey: queryKeys.admin.sessionDetail(sessionId ?? ""),
    queryFn: () => {
      if (!sessionId) throw new Error("missing_session_id");
      return getAdminSessionDetail(sessionId);
    },
    enabled: Boolean(sessionId),
    gcTime: 0,
    refetchOnWindowFocus: "always",
    retry: (failureCount, error) => {
      if (isSessionNotFound(error)) return false;
      return failureCount < 2;
    }
  });

  const [retryFailure, setRetryFailure] = useState<{ scope: string | null; error: unknown } | null>(null);
  const scope = sessionId;
  const error = query.error ?? (query.isFetching && retryFailure?.scope === scope ? retryFailure.error : null);
  const until = query.data?.reviewUntil;
  const [expired, setExpired] = useState<string | undefined>();
  useEffect(() => {
    if (!until) return;
    const timer = setTimeout(() => setExpired(until), Math.max(0, Date.parse(until) - Date.now()));
    return () => clearTimeout(timer);
  }, [until]);
  const isNotFound = isSessionNotFound(error) || (!!until && expired === until);
  const featureUnavailable =
    error && isRouteNotFoundError(error, "GET", "/admin/sessions");
  const available = !featureUnavailable;

  let errorMessage: string | null = null;
  if (error && !isNotFound) {
    errorMessage = featureUnavailable
      ? toRouteUnavailableMessage(error, {
          method: "GET",
          pathPrefix: "/admin/sessions",
          featureName: "Session review",
          fallback: "Failed to load session detail."
        })
      : toErrorMessage(error, "Failed to load session detail.");
  }

  const base = available && !isNotFound ? query.data ?? null : null;
  const [loadedPages, setLoadedPages] = useState<LoadedPages | null>(null);
  const [loadingKeys, setLoadingKeys] = useState<readonly AdminSessionTimelineKey[]>([]);
  // The current detail and the requests in flight, for the response handlers:
  // a page that arrives after a reload continues a first page that is gone.
  const currentBase = useRef(base);
  const inFlight = useRef(new Set<AdminSessionTimelineKey>());
  useEffect(() => {
    currentBase.current = base;
  }, [base]);

  const loaded = loadedPages && loadedPages.base === base ? loadedPages : null;

  const detail = useMemo<AdminSessionDetailResponse | null>(() => {
    if (!base) return null;
    if (!loaded) return base;
    const more = loaded.more;
    return {
      ...base,
      messages: more.messages ? [...base.messages, ...more.messages.items] : base.messages,
      messageToolResults: more.messageToolResults
        ? [...base.messageToolResults, ...more.messageToolResults.items]
        : base.messageToolResults,
      toolEvents: more.toolEvents ? [...base.toolEvents, ...more.toolEvents.items] : base.toolEvents,
      nextCursors: {
        messages: more.messages ? more.messages.nextCursor : base.nextCursors.messages,
        messageToolResults: more.messageToolResults
          ? more.messageToolResults.nextCursor
          : base.nextCursors.messageToolResults,
        toolEvents: more.toolEvents ? more.toolEvents.nextCursor : base.nextCursors.toolEvents
      }
    };
  }, [base, loaded]);

  const loadMore = useCallback(
    <K extends AdminSessionTimelineKey>(key: K) => {
      const cursor = detail?.nextCursors[key];
      if (!base || !sessionId || !cursor || inFlight.current.has(key)) return;
      inFlight.current.add(key);
      setLoadingKeys((keys) => [...keys, key]);
      const pagesOf = (current: LoadedPages | null): LoadedPages =>
        current && current.base === base ? current : { base, more: {}, errors: {} };
      READ_PAGE[key](sessionId, cursor)
        .then((page) => {
          if (currentBase.current !== base) return;
          setLoadedPages((current) => {
            const pages = pagesOf(current);
            const { [key]: _cleared, ...errors } = pages.errors;
            return { base, more: appendPage(pages.more, key, page), errors };
          });
        })
        .catch((loadError: unknown) => {
          if (currentBase.current !== base) return;
          setLoadedPages((current) => {
            const pages = pagesOf(current);
            return { ...pages, errors: { ...pages.errors, [key]: toErrorMessage(loadError, "Failed to load more rows.") } };
          });
        })
        .finally(() => {
          inFlight.current.delete(key);
          setLoadingKeys((keys) => keys.filter((loading) => loading !== key));
        });
    },
    [base, detail, sessionId]
  );

  const timelines = useMemo<AdminSessionTimelines>(() => {
    const control = (key: AdminSessionTimelineKey): AdminSessionTimelineControl => ({
      hasMore: Boolean(detail?.nextCursors[key]),
      isLoading: loadingKeys.includes(key),
      error: loaded?.errors[key] ?? null,
      loadMore: () => loadMore(key)
    });
    return { messages: control("messages"), messageToolResults: control("messageToolResults"), toolEvents: control("toolEvents") };
  }, [detail, loaded, loadingKeys, loadMore]);

  return {
    detail,
    timelines,
    error: errorMessage,
    available,
    isNotFound,
    isLoading: query.isLoading,
    isRefreshing: query.isFetching,
    retry: () => {
      if (query.isFetching) return;
      const failure = { scope, error: query.error };
      setRetryFailure(failure);
      void query.refetch({ cancelRefetch: false }).finally(() => setRetryFailure(current => current === failure ? null : current));
    }
  };
}
