"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { GripVerticalIcon } from "lucide-react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { useSessionList } from "../hooks/use-session-list";
import { useChatWorkspace } from "../hooks/use-chat-workspace";
import { useEffortPreference } from "../hooks/use-effort-preference";
import { useFileSources } from "../hooks/use-file-sources";
import { useModelPreference } from "../hooks/use-model-preference";
import { useElementWidth } from "../hooks/use-element-width";
import { LiveTurnStore, useLiveTurn } from "../lib/agui/live-turn-store";
import { useAuth } from "../lib/auth-context";
import { fetchModels } from "../lib/api-client";
import { keepTabInside, makeBackgroundInert, tabbableWithin } from "../lib/inert-background";
import { isApplePlatform, matchesShortcut, SHORTCUTS, useShortcut } from "../lib/keyboard-shortcuts";
import { queryKeys } from "../lib/query-keys";
import { takeDraftResolution, type DraftResolution } from "../lib/project-draft-resolution";
import { setProjectSession } from "../lib/project-api";
import { useProjectList } from "../hooks/use-project-list";

import { applyLiveTurn, latestCompletedTurn, resolveSessionStatus } from "./session-status.logic";
import { SessionSidebar } from "./session-sidebar";
import { SESSION_DRAWER, WorkspaceSidebarFrame } from "./workspace-sidebar-frame";
import { SessionCreateDialog } from "./session-create-dialog";
import { SessionDeleteDialog } from "./session-delete-dialog";
import { TurnIntoApplicationModal } from "./applications/turn-into-application-modal";
import type { ArtifactCardInventory } from "./artifact-card";
import { ArtifactPanel } from "./artifact-panel";
import { ArtifactPreviewModal } from "./artifact-preview-modal";
import { FileSourcePicker } from "./file-source-picker";
import { TranscriptFormatNotice } from "./transcript-format-notice";
import { WorkspaceHeader } from "./workspace-header";
import { useProjectFileSelection } from "../hooks/use-project-library";
import { MAX_PROJECT_FILE_SELECTIONS, ProjectFileSelection } from "./project-file-selection";
import { Button } from "./ui/button";
import { ChatRenderBoundary, WorkspaceLoading, WorkspaceNoSession } from "./workspace-main-state";
import { WORKSPACE_DRAWER_BACKDROP, WORKSPACE_DRAWER_SURFACE, WorkspaceDrawerHeader } from "./workspace-drawer";

// CopilotKit + @ag-ui/client are large and browser-only (the chat host drives a
// live HttpAgent in the browser — it never needs to server-render). Loading it
// statically pulls the entire CopilotKit tree into the OpenNext server bundle,
// which blew past Cloudflare's Worker size limit. `ssr: false` keeps it in the
// client chunks (served as CF assets, not counted against the Worker size).
const CopilotChatHost = dynamic(
  () => import("./copilot-chat-host").then((m) => m.CopilotChatHost),
  { ssr: false, loading: () => <WorkspaceLoading label="Loading chat…" /> }
);
import {
  ARTIFACT_PANE_WIDTH,
  clampArtifactPaneWidth,
  keyedArtifactPaneWidth,
  readStoredArtifactPaneWidth,
  resolveArtifactPaneLayout,
  type PanePresentation
} from "./artifact-pane-geometry";
import { formatSessionForClipboard } from "./session-clipboard";
import {
  deriveAttentionSessionIds,
  deriveStreamingSessionIds
} from "./session-list-derivations";
import { contextWindowForModel, latestContextTokens, sessionCostUsd } from "./session-usage";

export function ChatShell() {
  const { isLoading: authIsLoading, user } = useAuth();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const sessionList = useSessionList({ enabled: Boolean(user), syncUrl: true });
  const { setError: setSessionListError } = sessionList;
  const chatMainRef = useRef<HTMLDivElement | null>(null);
  const modelsQuery = useQuery({
    queryKey: queryKeys.models.list(),
    queryFn: fetchModels,
    enabled: !authIsLoading && Boolean(user)
  });
  const allModels = modelsQuery.data?.models ?? [];
  const canStartSession = allModels.length > 0;
  const projectList = useProjectList({ enabled: !authIsLoading && Boolean(user) });
  const projects = projectList.projects;
  const showEffortSelector = modelsQuery.data?.showEffortSelector ?? false;
  // /models applies both credential availability and the tenant's model policy.
  const noModelsAvailable =
    Boolean(user) && modelsQuery.data !== undefined && allModels.length === 0;
  const [isArtifactPaneOpen, setIsArtifactPaneOpen] = useState(true);
  const [activeFileSourceId, setActiveFileSourceId] = useState<string | null>(null);
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const [isMobile, setIsMobile] = useState(false);
  const [turnIntoAppOpen, setTurnIntoAppOpen] = useState(false);
  const [artifactPaneWidth, setArtifactPaneWidth] = useState<number>(ARTIFACT_PANE_WIDTH.default);
  // Grid-column transitions ease the pane open/closed, but the same transition
  // would rubber-band live drag-resizing — suppress it while a drag is active.
  const [isResizingPane, setIsResizingPane] = useState(false);
  // The chat connection owns the live turn state and writes it here. The
  // shell reads the record of the selected session and keeps no copy, so the
  // header, the sidebar and the transcript describe the same session.
  const [liveTurns] = useState(() => new LiveTurnStore());
  const liveTurn = useLiveTurn(liveTurns, sessionList.selectedSessionId);
  const [selectedProjectFiles, setSelectedProjectFiles] = useState<{
    projectId: string | null;
    ids: string[];
  }>({ projectId: null, ids: [] });
  const projectId = sessionList.selectedSession?.projectId ?? null;
  const sessionId = sessionList.selectedSessionId;
  const linkedSessionId = searchParams?.get("session") ?? null;
  const resolutionToken = searchParams?.get("resolveDraft");
  const [resolution, setResolution] = useState<DraftResolution | null>(null);
  const [resolveDraftIntent, setResolveDraftIntent] = useState<(DraftResolution & { sent: boolean }) | null>(null);
  useEffect(() => {
    const cancel = () => {
      setResolution(null);
      setResolveDraftIntent(null);
    };
    window.addEventListener("pagehide", cancel);
    return () => window.removeEventListener("pagehide", cancel);
  }, []);
  useEffect(() => {
    if (!resolutionToken || !linkedSessionId) return;
    const params = new URLSearchParams({ session: linkedSessionId, resolveDraft: resolutionToken });
    const request = takeDraftResolution(queryClient, `/?${params}`);
    // Consume the click before waiting for session access or file metadata.
    // Leaving the page while either loads discards the local request.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (request) setResolution(request);
    const url = new URL(window.location.href);
    url.searchParams.delete("resolveDraft");
    window.history.replaceState(null, "", url);
  }, [resolutionToken, linkedSessionId, queryClient]);
  const resolveDraftId = resolution && resolution.sessionId === sessionId && resolution.projectId === projectId
    ? resolution.draftId : null;
  const canResolve = sessionList.selectedSession?.canEdit !== false;
  const [unavailableSelections, setUnavailableSelections] = useState<{
    projectId: string | null;
    count: number;
  }>({ projectId: null, count: 0 });
  const selectedProjectFileIds = useMemo(
    () => (selectedProjectFiles.projectId === projectId ? selectedProjectFiles.ids : [])
      .slice(0, MAX_PROJECT_FILE_SELECTIONS),
    [projectId, selectedProjectFiles]
  );
  // Loads exactly the selected files, so selections outlive picker searches
  // and pages, and deleted or inaccessible files can be detected.
  const selectionQuery = useProjectFileSelection(projectId, selectedProjectFileIds);
  const resolveDraftQuery = useProjectFileSelection(
    projectId,
    resolveDraftId && sessionId ? [resolveDraftId] : []
  );

  useEffect(() => {
    if (!resolution) return;
    if (resolution.sessionId !== linkedSessionId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setResolution(null);
      return;
    }
    if (!resolveDraftId || !projectId || resolveDraftQuery.isPlaceholderData) return;
    if (!resolveDraftQuery.isSuccess && !resolveDraftQuery.isError) return;
    setResolution(null);
    const { draftId } = resolution;
    if (canResolve && resolveDraftQuery.isSuccess &&
        resolveDraftQuery.data.items.some((file) => file.fileId === draftId && file.kind === "draft")) {
      setResolveDraftIntent({ ...resolution, sent: false });
      const currentIds = selectedProjectFiles.projectId === projectId
        ? selectedProjectFiles.ids
        : [];
      if (!currentIds.includes(draftId)) {
        setSelectedProjectFiles({
          projectId,
          ids: [draftId, ...currentIds].slice(0, MAX_PROJECT_FILE_SELECTIONS)
        });
      }
    }
  }, [resolution, linkedSessionId, resolveDraftId, projectId, canResolve, resolveDraftQuery.data, resolveDraftQuery.isError, resolveDraftQuery.isPlaceholderData, resolveDraftQuery.isSuccess, selectedProjectFiles]);

  useEffect(() => {
    if (!resolveDraftIntent || resolveDraftIntent.sessionId === sessionId) return;
    // A session switch remounts the host. Do not let the old session's
    // one-shot intent trigger again if the user returns to it later.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setResolveDraftIntent(null);
  }, [resolveDraftIntent, sessionId]);

  useEffect(() => {
    if (!projectId || selectedProjectFiles.projectId !== projectId) return;
    // Placeholder data belongs to the previous ID list. Only a response for the
    // current list proves that a missing ID is deleted or inaccessible.
    if (!selectionQuery.isSuccess || selectionQuery.isPlaceholderData) return;
    const available = new Set(selectionQuery.data.items.map((file) => file.fileId));
    const reconciledIds = selectedProjectFileIds.filter((fileId) => available.has(fileId));
    if (reconciledIds.length === selectedProjectFiles.ids.length) return;
    // The query is the source of truth after trash/restore/promotion changes.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSelectedProjectFiles({ projectId, ids: reconciledIds });
    setUnavailableSelections({
      projectId,
      count: selectedProjectFiles.ids.length - reconciledIds.length
    });
  }, [projectId, selectedProjectFileIds, selectedProjectFiles, selectionQuery.data, selectionQuery.isPlaceholderData, selectionQuery.isSuccess]);

  // A turn gets the selected IDs that a lookup confirmed. Placeholder data is
  // the result for the previous ID list. It still confirms the IDs that stay
  // selected, so a checkbox toggle does not drop them while the new lookup
  // runs. The server filters the IDs again when it captures the snapshot.
  const confirmedProjectFileIds = useMemo(() => {
    const confirmed = new Set(selectionQuery.data?.items.map((file) => file.fileId) ?? []);
    // The resolve-draft lookup confirmed its draft. Keep it for the handoff
    // turn while the lookup for the full list is still loading.
    if (resolveDraftIntent?.sessionId === sessionId && (!selectionQuery.isSuccess || selectionQuery.isPlaceholderData)) {
      confirmed.add(resolveDraftIntent.draftId);
    }
    return selectedProjectFileIds.filter((fileId) => confirmed.has(fileId));
  }, [resolveDraftIntent, selectedProjectFileIds, selectionQuery.data, selectionQuery.isSuccess, selectionQuery.isPlaceholderData, sessionId]);
  // Newly added IDs wait for the lookup. The picker tells the user that a turn
  // sent now does not include them.
  const checkingProjectFileCount = !selectionQuery.isError &&
    (!selectionQuery.isSuccess || selectionQuery.isPlaceholderData)
    ? selectedProjectFileIds.length - confirmedProjectFileIds.length
    : 0;

  const selectSession = useCallback(
    (sessionId: string) => {
      sessionList.selectSession(sessionId);
      if (window.matchMedia("(max-width: 767px)").matches) setIsSidebarOpen(false);
    },
    [sessionList]
  );

  // Quick jump opens a session with a link to "/?session=<id>". On this page the link
  // changes only the URL, so select the session when the link changes.
  const previousLinkedSessionId = useRef(linkedSessionId);
  useEffect(() => {
    if (linkedSessionId === previousLinkedSessionId.current) return;
    previousLinkedSessionId.current = linkedSessionId;
    // The URL is the external source. Selecting also writes storage and history, so it cannot run during render.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (linkedSessionId && linkedSessionId !== sessionList.selectedSessionId) selectSession(linkedSessionId);
  }, [linkedSessionId, selectSession, sessionList.selectedSessionId]);

  const addSessionToProject = useCallback(async (sessionId: string, projectId: string) => {
    await setProjectSession(projectId, sessionId);
    // The session list drives project counts and grouping in the sidebar. The
    // assignment also updates the project's activity timestamp, so refresh
    // both sidebar lists without invalidating session detail or file queries.
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.sessions.list() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.list() })
    ]);
  }, [queryClient]);

  useEffect(() => {
    const media = window.matchMedia("(max-width: 767px)");
    const applyMobileLayout = (mobile: boolean) => {
      setIsMobile(mobile);
      if (mobile) {
        setIsSidebarOpen(false);
        setIsArtifactPaneOpen(false);
      }
    };
    applyMobileLayout(media.matches);
    const onChange = (event: MediaQueryListEvent) => applyMobileLayout(event.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  useShortcut(SHORTCUTS.toggleSidebar, () => setIsSidebarOpen((open) => !open), true, SESSION_DRAWER);
  // The workspace owns New session, so its shortcut works while the phone drawer is closed.
  const [createDialog, setCreateDialog] = useState({ open: false, key: 0 });
  const openCreateDialog = useCallback(() => setCreateDialog((current) => ({ open: true, key: current.key + 1 })), []);
  useShortcut(SHORTCUTS.newSession, openCreateDialog, canStartSession, SESSION_DRAWER);
  // The error pages link here to leave a session that fails to render. The
  // session list then restores no session, and New session opens once.
  const [seenNewSessionRequest, setSeenNewSessionRequest] = useState(false);
  if (sessionList.newSessionRequested !== seenNewSessionRequest) {
    setSeenNewSessionRequest(sessionList.newSessionRequested);
    if (sessionList.newSessionRequested) setCreateDialog((current) => ({ open: true, key: current.key + 1 }));
  }
  useShortcut(SHORTCUTS.toggleArtifacts, () => setIsArtifactPaneOpen((open) => !open), Boolean(sessionList.selectedSession));

  const { model, setModel } = useModelPreference(allModels);
  const selectedModel = allModels.find((entry) => entry.id === model) ?? null;
  const { effort, setEffort } = useEffortPreference(
    selectedModel,
    showEffortSelector,
    modelsQuery.data !== undefined
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    let stored: number | null = null;
    try {
      stored = readStoredArtifactPaneWidth(window.localStorage.getItem("artifact-pane-width"));
    } catch {
      // Blocked storage: keep the default width.
    }
    // SSR-safe localStorage hydration: lazy init would cause hydration mismatch.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (stored != null) setArtifactPaneWidth(stored);
  }, []);

  // Only a resize by the user saves the width. An effect that saved every
  // change also saved the default on mount, and in a double-run of the mount
  // effects (React's development check) that replaced the stored width.
  const resizeArtifactPane = useCallback((width: number) => {
    setArtifactPaneWidth(width);
    try {
      window.localStorage.setItem("artifact-pane-width", String(width));
    } catch {
      // Blocked storage: the width applies to this page only.
    }
  }, []);

  const modelError = modelsQuery.error
    ? `Could not load the model list: ${modelsQuery.error instanceof Error ? modelsQuery.error.message : String(modelsQuery.error)}`
    : null;

  const chatWorkspace = useChatWorkspace({
    selectedSessionId: sessionList.selectedSessionId,
    onError: setSessionListError
  });

  const { messages } = chatWorkspace;

  const turnActivity = liveTurn?.activity ?? null;
  const turnRunning = liveTurn?.running ?? false;
  // True from the end of a turn until the session list reloads. In that time
  // the saved approval flag can still show an approval that was answered.
  const isReloadingAfterTurn = liveTurn?.settling ?? false;
  // The saved count applies while no chat reports its own: before the chat
  // has its first approval state, and after the chat failed and unmounted.
  // The session list still reports a turn that continues on the server.
  const savedApprovalCount = useMemo(
    () => chatWorkspace.savedApprovals.filter((approval) => approval.status === "pending").length,
    [chatWorkspace.savedApprovals]
  );
  const liveApprovalCount = liveTurn?.pendingApprovals ?? savedApprovalCount;

  const formatSessionForClipboardCallback = useCallback(
    (): string | undefined => formatSessionForClipboard(messages),
    [messages]
  );

  useEffect(() => {
    if (!sessionList.selectedSessionId) {
      // Clear stale file-source selection when the active session goes away.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setActiveFileSourceId(null);
    }
  }, [sessionList.selectedSessionId]);

  const fileSources = useFileSources({
    selectedSessionId: sessionList.selectedSessionId,
    onError: setSessionListError,
    onRefreshArtifacts: async () => {
      if (!sessionList.selectedSessionId) return;
      await chatWorkspace.refreshSessionData(sessionList.selectedSessionId);
    },
    onImportedArtifact: chatWorkspace.artifactState.selectArtifact
  });

  // ArtifactCards in the chat read the session's artifacts and open the same
  // preview as the artifact panel. The object changes only with the list or
  // the preview action, so other shell renders keep the cards as they are.
  const { openPreview } = chatWorkspace.artifactState;
  const artifactInventory = useMemo<ArtifactCardInventory>(() => ({
    artifacts: chatWorkspace.artifacts,
    loaded: chatWorkspace.hasSessionData,
    onOpenPreview: (artifactId) => void openPreview(artifactId)
  }), [chatWorkspace.artifacts, chatWorkspace.hasSessionData, openPreview]);

  // The artifacts panel goes beside the chat only when both fit in the
  // measured workspace. Otherwise it is a modal drawer over the chat. The
  // stored width stays the user's preference; the width in effect is clamped
  // to the space.
  const mainWidth = useElementWidth(chatMainRef);
  const paneLayout = resolveArtifactPaneLayout({
    // A width of 0 is a frame without a layout box, which tells nothing.
    mainWidth: mainWidth ? mainWidth : null,
    preferredWidth: artifactPaneWidth,
    mobile: isMobile
  });
  const isPaneOverlay = paneLayout.presentation === "overlay";
  // The first measurement opens the panel only where it fits beside the chat.
  // Later, when the space gets too small for it, the panel closes instead of
  // covering the chat and taking the focus. This runs during render, so no
  // frame shows a squeezed chat or an overlay that the user did not open.
  const knownPresentation: PanePresentation | null = mainWidth || isMobile ? paneLayout.presentation : null;
  const [settledPresentation, setSettledPresentation] = useState<PanePresentation | null>(null);
  if (knownPresentation !== settledPresentation) {
    setSettledPresentation(knownPresentation);
    if (knownPresentation === "overlay" && settledPresentation !== "overlay" && isArtifactPaneOpen) {
      setIsArtifactPaneOpen(false);
    }
  }

  const startArtifactPaneResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const container = chatMainRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const maxWidth = paneLayout.maxWidth;

    const handlePointerMove = (moveEvent: PointerEvent) => {
      resizeArtifactPane(clampArtifactPaneWidth(rect.right, moveEvent.clientX, maxWidth));
    };

    const handlePointerUp = () => {
      setIsResizingPane(false);
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
    };

    setIsResizingPane(true);
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp, { once: true });
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }, [paneLayout.maxWidth, resizeArtifactPane]);

  const resizeArtifactPaneWithKey = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    const next = keyedArtifactPaneWidth(paneLayout.width, event.key, paneLayout.maxWidth);
    if (next === null) return;
    event.preventDefault();
    if (next !== paneLayout.width) resizeArtifactPane(next);
  }, [paneLayout.maxWidth, paneLayout.width, resizeArtifactPane]);

  // A newer server turn makes the live activity old. The connection then
  // forgets the activity, so it stays forgotten after that server turn ends
  // and its timestamp disappears from the list.
  const selectedRawSession = sessionList.selectedSession;
  const liveResolution = selectedRawSession && turnActivity
    ? applyLiveTurn(selectedRawSession, turnActivity)
    : null;
  const selectedDisplaySession = liveResolution?.session ?? selectedRawSession;
  const displaySessions = sessionList.sessions.map((session) =>
    session.sessionId === selectedDisplaySession?.sessionId ? selectedDisplaySession : session
  );
  const hasTurnFailed = selectedDisplaySession?.hasTurnFailed === true;

  const attentionSessionIds = useMemo(
    () => deriveAttentionSessionIds(
      displaySessions,
      sessionList.selectedSessionId,
      liveApprovalCount,
      turnRunning || isReloadingAfterTurn
    ),
    [displaySessions, sessionList.selectedSessionId, liveApprovalCount, turnRunning, isReloadingAfterTurn]
  );

  // Only the selected session has a host, so it is the only one that can
  // stream. Map the lifted running state onto its id. A turn that the host
  // polls counts too.
  const streamingSessionIds = useMemo(
    () =>
      deriveStreamingSessionIds(
        displaySessions,
        turnRunning ? sessionList.selectedSessionId : null
      ),
    [displaySessions, turnRunning, sessionList.selectedSessionId]
  );

  const contextTokens = latestContextTokens(chatWorkspace.messages);
  const contextWindow = contextWindowForModel(selectedModel);
  const sessionCost = sessionCostUsd(chatWorkspace.messages);
  // CopilotChat loads the transcript and plan through the session connection.
  // The saved data arrives through the query cache, also after the chat
  // mounted. The chat takes its side state from `chatWorkspace.saved`: failed
  // or declined tool calls, MCP apps, runtime notices, and pending approvals.
  const selectedIsServerRunning = sessionList.selectedSession?.isRunning === true;

  const sidebarColClass = isSidebarOpen
    ? "md:grid-cols-[280px_minmax(0,1fr)]"
    : "md:grid-cols-[0_minmax(0,1fr)]";
  const hasSession = Boolean(sessionList.selectedSession);
  const showArtifactPane = hasSession && isArtifactPaneOpen;
  const isPaneModal = showArtifactPane && isPaneOverlay;
  // The resizer + pane stay mounted (at zero-width tracks) while a session is
  // selected so toggling the pane animates instead of unmounting abruptly. An
  // overlay pane takes no track: it covers the chat.
  const chatColClass = !hasSession
    ? "md:grid-cols-[minmax(0,1fr)]"
    : showArtifactPane && !isPaneOverlay
      ? "md:grid-cols-[minmax(0,1fr)_4px_var(--artifact-pane-width)]"
      : "md:grid-cols-[minmax(0,1fr)_0px_0px]";

  const [sessionRetry, setSessionRetry] = useState<{ sessionId: string; message: string } | null>(null);
  const isRetryingSession = sessionRetry?.sessionId === sessionId;
  const sessionLoadMessage = chatWorkspace.loadError ?? (isRetryingSession ? sessionRetry.message : null);
  const sessionLoadFailed = sessionList.selectedSessionId !== null
    && !chatWorkspace.hasSessionData
    && sessionLoadMessage !== null;
  const showsFormatNotice = Boolean(selectedRawSession && selectedRawSession.transcriptFormat !== "current");
  // The chat does not wait for the saved data, so a failed read shows in the
  // banner. The artifacts panel offers the retry.
  const bannerError = sessionList.error ?? modelError ?? chatWorkspace.loadError;
  const retrySessionLoad = () => {
    if (!sessionId || isRetryingSession) return;
    const retry = { sessionId, message: sessionLoadMessage ?? "The session is unavailable." };
    setSessionRetry(retry);
    void chatWorkspace.refreshSessionData(sessionId)
      .catch(() => {
        // The error stays on the session query, and the chat area shows it again.
      })
      .finally(() => setSessionRetry((current) => current === retry ? null : current));
  };

  // An overlay pane is a modal. Focus moves to its Close button, the page
  // behind it is inert, Tab stays inside, and the focus goes back to the
  // control that opened it. The pane stays mounted when it closes, so it
  // slides out instead of disappearing.
  const paneTitleId = useId();
  const paneId = useId();
  const paneRef = useRef<HTMLElement | null>(null);
  const paneBackdropRef = useRef<HTMLButtonElement | null>(null);
  const paneCloseRef = useRef<HTMLButtonElement | null>(null);
  const paneOpenerRef = useRef<HTMLElement | null>(null);
  const artifactToggleRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!isPaneModal) return;
    const pane = paneRef.current;
    const active = document.activeElement;
    paneOpenerRef.current = active instanceof HTMLElement && active !== document.body && !pane?.contains(active)
      ? active : artifactToggleRef.current;
    const undo = makeBackgroundInert([pane, paneBackdropRef.current]);
    if (!pane?.contains(document.activeElement)) paneCloseRef.current?.focus();
    // Escape closes the modal pane. It is marked as handled, and the open
    // dialog role makes the Stop shortcut stand aside in either listener order.
    // A nested dialog or menu takes Escape first and marks it, so this
    // listener leaves that Escape alone.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const toggle = matchesShortcut(event, SHORTCUTS.toggleArtifacts, isApplePlatform());
      // A nested portal owns its shortcuts, including the panel toggle.
      if (toggle && !pane?.contains(event.target as Node)) return;
      if (event.key !== "Escape" && !toggle) return;
      event.preventDefault();
      setIsArtifactPaneOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      undo();
    };
  }, [isPaneModal]);
  const wasPaneModal = useRef(isPaneModal);
  useEffect(() => {
    if (wasPaneModal.current && !isPaneModal && showArtifactPane && document.activeElement === document.body) {
      // The modal Close disappears when the drawer becomes an inline panel.
      const control = paneRef.current ? tabbableWithin(paneRef.current)[0] : null;
      (control ?? artifactToggleRef.current)?.focus();
    }
    wasPaneModal.current = isPaneModal;
  }, [isPaneModal, showArtifactPane]);
  const wasPaneShown = useRef(showArtifactPane);
  useEffect(() => {
    if (wasPaneShown.current && !showArtifactPane) {
      const opener = paneOpenerRef.current;
      paneOpenerRef.current = null;
      const active = document.activeElement;
      const focusLost = Boolean(paneRef.current?.contains(active))
        || Boolean(opener && (active === null || active === document.body));
      if (focusLost) (opener?.isConnected ? opener : artifactToggleRef.current)?.focus();
    }
    wasPaneShown.current = showArtifactPane;
  }, [showArtifactPane]);
  const onPaneKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    // Keys from a portal of a nested menu bubble here through React. They are not the pane's.
    if (!isPaneModal || event.key !== "Tab" || !event.currentTarget.contains(event.target as Node)) return;
    keepTabInside(event, event.currentTarget);
  };

  return (
    <div className={`relative grid h-dvh grid-cols-1 overflow-hidden transition-[grid-template-columns] duration-200 ease-[var(--ease-standard)] motion-reduce:transition-none ${sidebarColClass}`}>
      <WorkspaceSidebarFrame mobile={isMobile} open={isSidebarOpen} onOpenChange={setIsSidebarOpen}>
        <SessionSidebar
          archive={{ onArchive: sessionList.archiveSession, busyId: sessionList.busySessionId }}
          projects={projects}
          projectPages={projectList}
          onAddToProject={addSessionToProject}
          list={{
            sessions: sessionList.search?.trim()
              ? displaySessions.filter((session) => sessionList.sidebarSessions.some((row) => row.sessionId === session.sessionId))
              : displaySessions,
            search: sessionList.search,
            onSearch: sessionList.setSearch,
            hasMore: sessionList.hasMore,
            isLoadingMore: sessionList.isLoadingMore,
            onLoadMore: sessionList.loadMore,
            error: sessionList.listError,
            onRetry: sessionList.retry,
            selectedId: sessionList.selectedSessionId,
            isLoading: sessionList.isLoadingSessions || sessionList.isSearching,
            streamingIds: streamingSessionIds,
            errorId: hasTurnFailed ? sessionList.selectedSessionId : null,
            attentionIds: attentionSessionIds,
            onSelect: selectSession,
            onCreate: sessionList.createSession,
            onNewSession: openCreateDialog,
            canStartSession,
            isCreating: sessionList.isCreatingSession
          }}
          rename={{
            busyId: sessionList.busySessionId,
            sessionId: sessionList.renameSessionId,
            renameDraft: sessionList.renameDraft,
            onStartRename: sessionList.startRename,
            onCancelRename: sessionList.cancelRename,
            onConfirmRename: sessionList.confirmRename,
            onRenameDraftChange: sessionList.setRenameDraft
          }}
          deletion={{
            busyId: sessionList.busySessionId,
            onRequest: sessionList.deleteSession
          }}
          pinning={{
            busyId: sessionList.busySessionId,
            ids: sessionList.pinnedSessionIds,
            onToggle: sessionList.togglePinSession
          }}
        />
      </WorkspaceSidebarFrame>
      <SessionCreateDialog
        key={createDialog.key}
        open={createDialog.open && canStartSession}
        onOpenChange={(open) => setCreateDialog((current) => ({ ...current, open }))}
        projects={projects}
        projectPages={projectList}
        isCreating={!canStartSession || sessionList.isCreatingSession}
        onCreate={sessionList.createSession}
      />
      <SessionDeleteDialog
        sessions={sessionList.sessions}
        pendingId={sessionList.pendingDeleteSessionId}
        busyId={sessionList.busySessionId}
        trashRetentionDays={sessionList.trashRetentionDays}
        onConfirm={sessionList.confirmDelete}
        onCancel={sessionList.cancelDelete}
      />
      {turnIntoAppOpen && selectedDisplaySession ? (
        <TurnIntoApplicationModal
          open={turnIntoAppOpen}
          onOpenChange={setTurnIntoAppOpen}
          sessionId={selectedDisplaySession.sessionId}
          sessionName={selectedDisplaySession.sessionName}
        />
      ) : null}

      <main className="flex min-h-0 min-w-0 flex-col">
        <WorkspaceHeader
          projectId={selectedDisplaySession?.projectId}
          sessionActions={selectedDisplaySession ? {
            sessionId: selectedDisplaySession.sessionId,
            sessionName: selectedDisplaySession.sessionName,
            isPinned: sessionList.pinnedSessionIds.has(selectedDisplaySession.sessionId),
            busy: sessionList.busySessionId === selectedDisplaySession.sessionId,
            isRunning: streamingSessionIds.has(selectedDisplaySession.sessionId) || Boolean(selectedDisplaySession.isRunning),
            hasPendingApprovals: attentionSessionIds.has(selectedDisplaySession.sessionId),
            onTogglePin: () => sessionList.togglePinSession(selectedDisplaySession.sessionId),
            onTurnIntoApplication: user?.role === "owner" || user?.role === "admin"
              ? () => setTurnIntoAppOpen(true)
              : undefined,
            onRename: selectedDisplaySession.canEdit === false ? undefined : () => sessionList.renameSessionDirect(selectedDisplaySession.sessionId, selectedDisplaySession.sessionName),
            onArchive: selectedDisplaySession.canEdit === false ? undefined : () => sessionList.archiveSession(selectedDisplaySession.sessionId),
            onDelete: selectedDisplaySession.canEdit === false ? undefined : () => sessionList.deleteSession(selectedDisplaySession.sessionId)
          } : undefined}
          destinations={["home", "artifacts", "settings", "admin"]}
          sessionStatus={selectedDisplaySession ? resolveSessionStatus({
            pendingApproval: attentionSessionIds.has(selectedDisplaySession.sessionId),
            failed: hasTurnFailed,
            running: streamingSessionIds.has(selectedDisplaySession.sessionId)
          }) : undefined}
          activeTurnStartedAt={selectedDisplaySession?.activeTurnStartedAt}
          completedTurn={latestCompletedTurn(messages, selectedDisplaySession, liveResolution?.applied ? turnActivity : null)}
          title={sessionList.selectedSession?.sessionName ?? "Select a session"}
          isArtifactPaneOpen={isArtifactPaneOpen}
          artifactToggleRef={artifactToggleRef}
          onToggleArtifactPane={sessionList.selectedSession ? () => setIsArtifactPaneOpen((v) => !v) : undefined}
          isSidebarOpen={isSidebarOpen}
          onToggleSidebar={() => setIsSidebarOpen((v) => !v)}
          onCopySession={sessionList.selectedSession ? formatSessionForClipboardCallback : undefined}
          onRenameSession={
            sessionList.selectedSession
              ? (next) => sessionList.renameSessionDirect(sessionList.selectedSession!.sessionId, next)
              : undefined
          }
          hasPendingApprovals={liveApprovalCount > 0}
        />

        {sessionList.missingLink ? (
          <div role="alert" className="shrink-0 border-b border-outline-variant px-4 py-3 text-sm">
            This chat is unavailable or you no longer have access. <Link className="underline" href="/">Go to Home</Link>
          </div>
        ) : null}
        {bannerError ? (
          <div role="alert" className="shrink-0 border-b border-outline-variant bg-danger-surface px-4 py-3 text-sm text-danger">
            {bannerError}
          </div>
        ) : null}

        <div
          ref={chatMainRef}
          className={`grid min-h-0 min-w-0 flex-1 grid-cols-[minmax(0,1fr)] ${
            isResizingPane
              ? ""
              : "transition-[grid-template-columns] duration-200 ease-[var(--ease-standard)] motion-reduce:transition-none"
          } ${chatColClass}`}
          style={
            hasSession
              ? ({ ["--artifact-pane-width" as string]: `${paneLayout.width}px` } as CSSProperties)
              : undefined
          }
        >
          <div className="flex min-h-0 min-w-0 flex-col">
            {noModelsAvailable ? (
              <section className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-surface px-6 py-4">
                <div className="mx-auto mt-8 flex w-[min(560px,100%)] flex-col items-center gap-4 rounded-xl border border-outline-variant bg-surface-container-lowest px-8 py-10 text-center">
                  <h2 className="text-base font-semibold text-on-surface">
                    No models are available
                  </h2>
                  {/* AuthGuard sends a member straight back here from
                      /admin/models, so offering them the link is a
                      redirect loop. `noModelsAvailable` does not narrow
                      `user` for TypeScript, hence the optional chain. */}
                  {user?.role === "admin" || user?.role === "owner" ? (
                    <>
                      <p className="max-w-md text-sm text-on-surface-variant">
                        Set up provider credentials and enable at least one model in Models
                        to start a conversation.
                      </p>
                      <Button asChild variant="outline"><a href="/admin/models">Open Models</a></Button>
                    </>
                  ) : (
                    <p className="max-w-md text-sm text-on-surface-variant">
                      Ask an administrator to check provider credentials and enable a model for
                      your organization.
                    </p>
                  )}
                </div>
              </section>
            ) : selectedRawSession && showsFormatNotice ? (
              // The chat reopens only sessions in the current history format.
              <TranscriptFormatNotice
                format={selectedRawSession.transcriptFormat}
                isCreating={!canStartSession || sessionList.isCreatingSession}
                onNewSession={() => {
                  void sessionList.createSession(selectedRawSession.canEdit === false ? null : projectId).catch(() => {});
                }}
              />
            ) : sessionList.selectedSessionId ? (
              // Key on session so switching sessions remounts the host, and an
              // error in the chat of one session does not stay for the next.
              // The new host connects and loads that session's history. It
              // does not wait for the saved session data: the connection is
              // the one source of the transcript. The sidebar and header are
              // outside the boundary and keep working.
              <ChatRenderBoundary
                key={sessionList.selectedSessionId}
                isCreating={!canStartSession || sessionList.isCreatingSession}
                onNewSession={() => {
                  // Same project as the failed session, as the transcript notice does.
                  void sessionList.createSession(selectedRawSession?.canEdit === false ? null : projectId).catch(() => {
                    // The session list shows a failed create in the workspace banner.
                  });
                }}
                onShowSessions={isSidebarOpen ? undefined : () => setIsSidebarOpen(true)}
              >
                <CopilotChatHost
                  session={{
                    id: sessionList.selectedSessionId,
                    saved: chatWorkspace.saved,
                    isRunning: selectedIsServerRunning,
                    latestTurnSequence: selectedRawSession?.latestTurnSequence,
                    canEdit: selectedDisplaySession?.canEdit !== false,
                    initialPrompt: resolveDraftIntent?.sessionId === sessionId && resolveDraftIntent.projectId === projectId && !resolveDraftIntent.sent
                      ? `Resolve the selected project draft conflict. The selected draft ID is ${resolveDraftIntent.draftId}. First call project_get_conflict_context with that draft ID and compare the base, latest published, and proposed text. If the intended merge is clear, call project_reconcile_conflict with the same draft ID and the merged text. If it is ambiguous, explain the alternatives and do not write a draft. Never promote, delete, or change folders.`
                      : undefined
                  }}
                  modelSelection={{
                    model,
                    effort,
                    models: allModels,
                    showEffortSelector,
                    onModelChange: setModel,
                    onEffortChange: setEffort
                  }}
                  usage={{ contextTokens, contextWindow, sessionCostUsd: sessionCost }}
                  artifactIds={chatWorkspace.artifactState.visibleSelectedArtifactIds}
                  projectFileIds={confirmedProjectFileIds}
                  artifactInventory={artifactInventory}
                  draftScope={user ? { userId: user.userId, tenantId: user.tenantId } : undefined}
                  liveTurns={liveTurns}
                  events={{
                    onInitialPromptSent: () => setResolveDraftIntent((current) => current ? { ...current, sent: true } : null),
                    onArtifactsChanged: () => {
                      if (!sessionId) return;
                      void chatWorkspace.refreshSessionData(sessionId).catch(() => {
                        // The session query shows the refresh error in the workspace banner.
                      });
                    },
                    onTurnSettled: () => {
                      // The connection reports the turn as settling until
                      // the session list has the saved state of the turn.
                      const listReload = sessionList.reload();
                      if (projectId) void queryClient.invalidateQueries({ queryKey: queryKeys.projects.library(projectId) });
                      // CopilotKit owns the live stream, so persisted state (token
                      // usage, cost) only lands via a REST reload once a turn ends.
                      if (sessionList.selectedSessionId) {
                        void chatWorkspace.refreshSessionData(sessionList.selectedSessionId).catch(() => {
                          // The session query exposes this failure in the workspace banner.
                        });
                      }
                      return listReload;
                    }
                  }}
                />
              </ChatRenderBoundary>
            ) : sessionList.isLoadingSessions ? (
              <WorkspaceLoading label="Loading sessions…" />
            ) : (
              <WorkspaceNoSession
                hasSessions={sessionList.sessions.length > 0}
                isCreating={!canStartSession || sessionList.isCreatingSession}
                onNewSession={() => {
                  void sessionList.createSession().catch(() => {
                    // The session list shows a failed create in the workspace banner.
                  });
                }}
                onShowSessions={isSidebarOpen ? undefined : () => setIsSidebarOpen(true)}
              />
            )}
          </div>

          {hasSession ? (
            <>
              {isPaneModal ? (
                // A tap outside the drawer closes it. Close in the drawer is
                // the named control, so this one stays out of Tab and the
                // accessibility tree.
                <button
                  ref={paneBackdropRef}
                  type="button"
                  aria-hidden="true"
                  tabIndex={-1}
                  className={WORKSPACE_DRAWER_BACKDROP}
                  onClick={() => setIsArtifactPaneOpen(false)}
                />
              ) : null}
              {/* The handle is 4px in the grid. Its hit area reaches 6px to
                  each side, and the line in the middle shows hover, drag
                  and focus. The arrow keys, Home and End resize it too. */}
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize artifacts panel"
                aria-controls={paneId}
                aria-valuemin={ARTIFACT_PANE_WIDTH.min}
                aria-valuemax={paneLayout.maxWidth}
                aria-valuenow={paneLayout.width}
                aria-valuetext={`${paneLayout.width} pixels wide`}
                aria-hidden={!showArtifactPane || isPaneOverlay || undefined}
                tabIndex={showArtifactPane && !isPaneOverlay ? 0 : -1}
                className={`group relative z-10 w-full cursor-col-resize touch-none outline-none before:absolute before:inset-y-0 before:-left-1.5 before:-right-1.5 before:content-[''] ${
                  isPaneOverlay ? "hidden" : "hidden md:block"
                }`}
                onPointerDown={startArtifactPaneResize}
                onKeyDown={resizeArtifactPaneWithKey}
              >
                <span
                  aria-hidden="true"
                  className={`pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-outline-variant transition-[width,background-color] duration-150 motion-reduce:transition-none group-hover:w-1 group-hover:bg-input group-focus-visible:w-1 group-focus-visible:bg-ring ${
                    isResizingPane ? "w-1 bg-ring" : ""
                  }`}
                />
                <GripVerticalIcon aria-hidden="true" className="pointer-events-none absolute left-1/2 top-1/2 size-4 -translate-x-1/2 -translate-y-1/2 rounded bg-surface text-on-surface-faint group-hover:text-on-surface group-focus-visible:text-ring" />
              </div>
              <aside
                ref={paneRef}
                id={paneId}
                // inert removes the collapsed pane from tab order + a11y tree
                // while it stays mounted for the width animation.
                inert={!showArtifactPane}
                role={isPaneModal ? "dialog" : undefined}
                aria-modal={isPaneModal ? true : undefined}
                aria-labelledby={isPaneOverlay ? paneTitleId : undefined}
                aria-label={isPaneOverlay ? undefined : "Context and artifacts"}
                // Shortcuts, Stop included, stand aside while a dialog is open.
                data-state={isPaneModal ? "open" : undefined}
                tabIndex={isPaneModal ? -1 : undefined}
                onKeyDown={onPaneKeyDown}
                className={`fixed inset-y-0 right-0 z-[var(--z-modal)] flex w-[min(92vw,420px)] min-w-0 flex-col overflow-hidden ${isPaneOverlay ? WORKSPACE_DRAWER_SURFACE : "bg-surface-container-low"} outline-none transition-transform duration-200 ease-[var(--ease-standard)] motion-reduce:transition-none ${
                  isPaneOverlay
                    ? showArtifactPane ? "translate-x-0" : "translate-x-full"
                    : `md:static md:z-auto md:w-auto md:shadow-none ${showArtifactPane ? "translate-x-0" : "translate-x-full md:translate-x-0"}`
                }`}
              >
                {isPaneOverlay ? (
                  <WorkspaceDrawerHeader title="Context and artifacts" titleId={paneTitleId}
                    closeLabel="Close artifacts panel" closeRef={paneCloseRef} onClose={() => setIsArtifactPaneOpen(false)} />
                ) : null}
                {projectId ? (
                  <ProjectFileSelection
                    key={projectId}
                    projectId={projectId}
                    selectedIds={selectedProjectFileIds}
                    selectedEntries={selectionQuery.data?.items ?? []}
                    unavailableCount={unavailableSelections.projectId === projectId ? unavailableSelections.count : 0}
                    checkingCount={checkingProjectFileCount}
                    lookupFailed={selectionQuery.isError}
                    // A failed refetch keeps the last result, and a turn still sends those files.
                    lookupKeptLastCheck={selectionQuery.data !== undefined}
                    onRetryLookup={() => void selectionQuery.refetch()}
                    onToggle={(fileId) => {
                      setUnavailableSelections({ projectId: null, count: 0 });
                      setSelectedProjectFiles((current) => {
                        const ids = current.projectId === projectId ? current.ids : [];
                        if (ids.includes(fileId)) {
                          return { projectId, ids: ids.filter((id) => id !== fileId) };
                        }
                        if (ids.length >= MAX_PROJECT_FILE_SELECTIONS) return current;
                        return { projectId, ids: [...ids, fileId] };
                      });
                    }}
                  />
                ) : null}
                <ArtifactPanel
                  surface={isPaneOverlay ? "raised" : "inline"}
                  inventory={{
                    artifacts: chatWorkspace.artifacts,
                    status: chatWorkspace.hasSessionData ? "ready" : sessionLoadFailed ? "unavailable" : "loading",
                    onRetry: retrySessionLoad,
                    retrying: isRetryingSession
                  }}
                  selection={{
                    visibleSelectedArtifactIds: chatWorkspace.artifactState.visibleSelectedArtifactIds,
                    onToggle: chatWorkspace.artifactState.toggleArtifactSelection,
                    modelAcceptsImages: selectedModel ? selectedModel.supportsImageInput === true : undefined
                  }}
                  transfers={{
                    isUploading: chatWorkspace.artifactState.isUploadingArtifact,
                    downloadingId: chatWorkspace.artifactState.downloadArtifactId,
                    onUpload: (file) => void chatWorkspace.artifactState.handleUploadArtifact(file),
                    onDownload: (id) => void chatWorkspace.artifactState.handleDownloadArtifact(id)
                  }}
                  preview={{
                    artifactId: chatWorkspace.artifactState.previewArtifactId,
                    isLoading: chatWorkspace.artifactState.isLoadingPreview,
                    onOpen: (id) => void chatWorkspace.artifactState.openPreview(id)
                  }}
                  sources={{
                    sessionId: sessionList.selectedSessionId,
                    items: fileSources.sources,
                    onOpen: (sourceId) => setActiveFileSourceId(sourceId)
                  }}
                />
              </aside>
            </>
          ) : null}
        </div>
      </main>

      <FileSourcePicker
        activeSourceId={activeFileSourceId}
        isOpen={activeFileSourceId !== null}
        onClose={() => setActiveFileSourceId(null)}
        onSelectSource={(sourceId) => setActiveFileSourceId(sourceId)}
        selectedSessionId={sessionList.selectedSessionId}
        sources={fileSources.sources}
      />

      {chatWorkspace.artifactState.previewArtifactId && (
        <ArtifactPreviewModal
          artifactName={chatWorkspace.artifactState.previewName}
          mimeType={chatWorkspace.artifactState.previewMimeType}
          content={chatWorkspace.artifactState.previewContent}
          imageUrl={chatWorkspace.artifactState.previewImageUrl}
          error={chatWorkspace.artifactState.previewError}
          pdf={chatWorkspace.artifactState.previewPdfSource}
          office={chatWorkspace.artifactState.previewOfficeSource}
          onDownload={() => {
            const artifactId = chatWorkspace.artifactState.previewArtifactId;
            if (artifactId) void chatWorkspace.artifactState.handleDownloadArtifact(artifactId);
          }}
          downloadError={chatWorkspace.artifactState.downloadError}
          onClose={chatWorkspace.artifactState.closePreview}
        />
      )}
    </div>
  );
}
