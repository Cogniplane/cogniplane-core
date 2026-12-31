"use client";

import { isCancelledError, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";

import { requestJson } from "../lib/api-client";
import { SessionBootstrapSchema, type Approval, type Artifact, type Message } from "@cogniplane/shared-types";

import { sessionReports } from "../components/session-commands";
import { savedSideState, type SavedSideState } from "../components/agui-transcript";
import { nextReadOrder } from "../lib/agui/read-order";
import { listArtifacts } from "../lib/artifact-api";
import { listMessages } from "../lib/message-api";
import { queryKeys } from "../lib/query-keys";
import { listApprovals } from "../lib/session-api";

type SessionData = {
  messages: Message[];
  hasMore: boolean;
  artifacts: Artifact[];
  approvals: Approval[];
  /** The read order of the request, taken before it starts. The chat compares
   *  it with its live events (lib/agui/read-order.ts). */
  readOrder: number;
};

async function loadSessionData(sessionId: string, signal: AbortSignal, bootstrap?: boolean): Promise<SessionData> {
  const readOrder = nextReadOrder();
  if (bootstrap) {
    const data = await requestJson(`/sessions/${encodeURIComponent(sessionId)}/bootstrap`, SessionBootstrapSchema, { signal });
    return {
      messages: data.messages.map(m => ({ ...m, reasoningContent: m.reasoningContent ?? "", planContent: m.planContent ?? "" })),
      hasMore: data.hasMore ?? false, artifacts: data.artifacts, approvals: data.approvals, readOrder
    };
  }
  const [messagePage, artifacts, approvals] = await Promise.all([
    listMessages(sessionId, signal),
    listArtifacts(sessionId, signal),
    listApprovals(sessionId, signal)
  ]);
  return {
    messages: messagePage.messages,
    hasMore: messagePage.hasMore,
    artifacts,
    approvals,
    readOrder
  };
}

const EMPTY_SESSION_DATA: SessionData = {
  messages: [],
  hasMore: false,
  artifacts: [],
  approvals: [],
  readOrder: 0
};

export function useSessionData(input: {
  selectedSessionId: string | null;
  bootstrap?: boolean;
}) {
  const { selectedSessionId, bootstrap } = input;
  const queryClient = useQueryClient();

  const sessionDetailQuery = useQuery({
    queryKey: selectedSessionId
      ? queryKeys.sessions.detail(selectedSessionId)
      : ["sessions", "detail", "__no-session__"],
    queryFn: ({ signal }) => {
      if (!selectedSessionId) return Promise.resolve(EMPTY_SESSION_DATA);
      return loadSessionData(selectedSessionId, signal, bootstrap);
    },
    enabled: selectedSessionId !== null,
    staleTime: 0
  });

  const sessionData = selectedSessionId ? sessionDetailQuery.data : undefined;
  const messages = sessionData?.messages ?? EMPTY_SESSION_DATA.messages;
  const artifacts = sessionData?.artifacts ?? EMPTY_SESSION_DATA.artifacts;
  // The chat does not wait for this data: its connection shows the history.
  // The chat takes the saved side state only from a fetch of this visit, so
  // that an approval of an earlier visit does not show as open. If that fetch
  // fails, the cached data applies.
  const isSessionDataReady =
    selectedSessionId !== null &&
    sessionData !== undefined &&
    sessionDetailQuery.isFetchedAfterMount;
  const saved = useMemo<SavedSideState | undefined>(
    () => isSessionDataReady && sessionData ? savedSideState(sessionData) : undefined,
    [isSessionDataReady, sessionData]
  );

  const loadError = sessionDetailQuery.error && !isCancelledError(sessionDetailQuery.error)
    ? sessionDetailQuery.error instanceof Error
      ? sessionDetailQuery.error.message
      : String(sessionDetailQuery.error)
    : null;

  // Start the three authorized reads on selection, before React mounts the
  // next chat. Its observer shares the in-flight request by session key.
  const prefetchSessionData = useCallback((sessionId: string) => {
    void queryClient.prefetchQuery({
      queryKey: queryKeys.sessions.detail(sessionId),
      queryFn: ({ signal }) => loadSessionData(sessionId, signal, bootstrap),
      staleTime: 0
    });
  }, [queryClient, bootstrap]);

  // A new server snapshot replaces the reports as a unit. Do not serve a
  // previous visit's results on a denied or failed read.
  const reports = useMemo(() =>
    isSessionDataReady && sessionData && !sessionDetailQuery.isError && !sessionDetailQuery.isFetching
      ? sessionReports(sessionData.messages, sessionData.artifacts, sessionData.hasMore)
      : undefined,
  [isSessionDataReady, sessionData, sessionDetailQuery.isError, sessionDetailQuery.isFetching]);

  const refreshSessionData = useCallback(
    async (sessionId: string) => {
      const queryKey = queryKeys.sessions.detail(sessionId);
      void queryClient.cancelQueries({ queryKey, exact: true });
      try {
        await queryClient.fetchQuery({
          queryKey,
          queryFn: ({ signal }) => loadSessionData(sessionId, signal, bootstrap),
          staleTime: 0
        });
      } catch (error) {
        if (!isCancelledError(error)) throw error;
      }
    },
    [queryClient, bootstrap]
  );

  return {
    loadError,
    messages,
    artifacts,
    /** The pending approvals of the saved data, for the shell while no chat
     *  reports its own count. */
    savedApprovals: sessionData?.approvals ?? EMPTY_SESSION_DATA.approvals,
    /** The side state for the chat, from a fetch of this visit. */
    saved,
    reports,
    prefetchSessionData,
    refreshSessionData,
    /** The session's data is known, from this visit or from the cache. */
    hasSessionData: sessionData !== undefined
  };
}
