"use client";

import { randomUUID, type Message } from "@ag-ui/client";
import { GENERATIVE_UI_CATALOG_ID, GENERATIVE_UI_PANEL_TARGET } from "@cogniplane/shared-types";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useChatAgent } from "./use-chat-agent";
import { useSessionConnection } from "../lib/agui/use-session-connection";
import { interruptSession } from "../lib/session-api";
import { SHORTCUTS, useShortcut } from "../lib/keyboard-shortcuts";
import type { ChatHostProps } from "./copilot-chat-host";
import { useComposerDraft } from "./composer-drafts";
import { ContextWindowMeter } from "./context-window-meter";
import { ModelEffortSelector } from "./model-effort-selector";
import { useSessionCommands } from "./session-command-result";
import { Button } from "./ui/button";
import { useWidgetDraft, WidgetDraftNotice } from "./widget-draft";

// Plain histories have no earlier surfaces. Once a surface or a tool appears,
// the rich host owns all subsequent interaction, including its input records.
async function firstEnvelope() {
  const { COGNIPLANE_GENERATIVE_UI } = await import("./generative-ui-catalog");
  return { copilotkit: { ui: {
    "1.0": { supportedCatalogIds: [GENERATIVE_UI_CATALOG_ID], inlineCatalogs: [{
      catalogId: GENERATIVE_UI_CATALOG_ID, protocolVersion: "1.0",
      components: COGNIPLANE_GENERATIVE_UI.manifestComponents, functions: {}
    }] },
    metadata: { extensions: {
      copilotkit_format: 3, copilotkit_transport: "markdown", copilotkit_contextSent: false,
      copilotkit_targets: [{ id: "chat", kind: "chat" }, { id: GENERATIVE_UI_PANEL_TARGET, kind: "inline" }],
      copilotkit_surfaces: {}
    } }
  } } };
}

function needsRenderer(message: Readonly<Message>) {
  if (message.role === "user") return typeof message.content !== "string";
  return message.role !== "assistant" || Boolean(message.toolCalls?.length) ||
    (message.content != null && (typeof message.content !== "string" || message.content.includes("```a2ui")));
}

function Transcript({ messages }: { messages: readonly Readonly<Message>[] }) {
  const [limit, setLimit] = useState(40);
  const view = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    if (view.current && following.current) view.current.scrollTop = view.current.scrollHeight;
  }, [messages]);
  return <div ref={view} role="log" aria-label="Conversation" className="min-h-0 flex-1 overflow-auto"
    onScroll={({ currentTarget: el }) => { following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48; }}>
    <div className="mx-auto max-w-3xl space-y-5 px-4 py-6">
      {messages.length > limit && <Button variant="outline" onClick={() => setLimit(n => n + 40)}>Show earlier messages</Button>}
      {messages.slice(-limit).map(m => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" &&
        <article key={m.id} className="whitespace-pre-wrap break-words">
          <h3 className="mb-1 text-sm font-medium text-on-surface-variant">{m.role === "user" ? "You" : "Assistant"}</h3>
          <p>{m.content}</p>
        </article>)}
    </div>
  </div>;
}

export function NativeChatHost({ children, ...props }: ChatHostProps & { children: ReactNode }) {
  const [full, setFull] = useState(false);
  return full ? children : <NativeSession {...props} expand={() => setFull(true)} />;
}

// WorkspaceSession keys the lifetime of this connection by tenant, user and session.
function NativeSession(props: ChatHostProps & { expand: () => void }) {
  const { session, usage, liveTurns, modelSelection: selection, draftScope } = props;
  const { id, canEdit = true, saved } = session;
  const current = useRef(props);
  const active = useRef(false);
  useLayoutEffect(() => { current.current = props; });
  const agent = useChatAgent(props);
  const [messages, setMessages] = useState<readonly Readonly<Message>[]>([]);
  const [error, setError] = useState("");
  const [preparing, setPreparing] = useState(false);
  const [rich, setRich] = useState(false);
  const [stopping, setStopping] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const connection = useSessionConnection(agent, {
    autoConnect: true, sessionId: id, serverRunning: Boolean(session.isRunning), serverSequence: session.latestTurnSequence,
    connect: () => agent.connectAgent().catch(() => undefined),
    onTurnSettled: props.events.onTurnSettled,
    onSendRefused: notice => setError(notice.message),
    onRemoteSnapshot: () => setRich(true)
  });
  const { running, ready, busy, remoteRunning, activity, settling } = connection;
  const widget = useWidgetDraft(false);
  const draft = useComposerDraft(agent, draftScope, widget.composer);
  const commands = useSessionCommands(draft.value);
  const early = draft.early;
  useLayoutEffect(() => { early?.finish(input.current); }, [early]);
  useEffect(() => {
    active.current = true;
    const subscription = agent.subscribe({
      onMessagesChanged({ messages: next }) {
        if (!active.current) return;
        setMessages(next);
        if (next.some(needsRenderer)) setRich(true);
      },
      onCustomEvent({ event }) {
        if (!active.current) return;
        if (event.name === "approval_required") current.current.expand();
        if (event.name === "runtime_notice" || event.name === "tool_mcp_app") setRich(true);
      },
      onRunErrorEvent() { if (active.current) setRich(true); }
    });
    return () => {
      active.current = false;
      subscription.unsubscribe();
      agent.abortRun();
    };
  }, [agent]);
  useEffect(() => {
    liveTurns?.publish(id, { running: running || remoteRunning, activity, pendingApprovals: saved?.approvals.length ?? null, settling });
  }, [liveTurns, id, running, remoteRunning, activity, settling, saved]);
  useEffect(() => () => liveTurns?.clear(id), [id, liveTurns]);
  // Switch by reconnecting to the authoritative stream. Never resubmit a turn.
  useEffect(() => {
    if (connection.refusal || remoteRunning || saved?.approvals.length ||
        (!running && (rich || saved?.notices.length || saved?.toolStatuses.length || Object.keys(saved?.mcpApps ?? {}).length))) {
      current.current.expand();
    }
  }, [connection.refusal, remoteRunning, saved, running, rich]);

  const canSend = canEdit && ready && !busy && !preparing && !rich;
  const sending = useRef(false);
  const allowed = useRef(false);
  useLayoutEffect(() => {
    allowed.current = canEdit && ready && !busy && !rich;
    return () => { allowed.current = false; };
  }, [canEdit, ready, busy, rich]);
  async function submit() {
    const text = draft.value;
    if (!text.trim() || !canSend || sending.current || agent.isRunning) return;
    setError("");
    if (commands.runCommand(text)) {
      widget.composer.end();
      draft.change("");
      return;
    }
    sending.current = true;
    setPreparing(true);
    try {
      const forwardedProps = await firstEnvelope();
      if (!allowed.current || !active.current || agent.isRunning) return;
      draft.beginSend();
      agent.addMessage({ id: randomUUID(), role: "user", content: text });
      setPreparing(false);
      await agent.runAgent({ forwardedProps });
    } catch {
      if (active.current) setError("Could not confirm the message. Check the conversation before retrying.");
    } finally {
      sending.current = false;
      if (active.current) {
        draft.cancelUnstartedSend();
        setPreparing(false);
      }
    }
  }
  async function stop() {
    if (stopping || !canEdit || !running) return;
    setStopping(true);
    try {
      await interruptSession(id);
      if (active.current) connection.closeStream();
    } catch {
      setError("Could not confirm that the agent stopped.");
      connection.pollNow();
    } finally { setStopping(false); }
  }
  useShortcut(SHORTCUTS.stop, () => void stop(), running && canEdit);
  useShortcut(SHORTCUTS.focusComposer, () => input.current?.focus(), canEdit);
  return <div data-chat-host data-native-chat className="flex min-h-0 flex-1 flex-col">
    <div className="flex flex-wrap items-center justify-end gap-3 border-b border-outline-variant px-4 py-2">
      <Button variant="ghost" disabled={running || preparing} onClick={props.expand}>Full chat</Button>
      <ModelEffortSelector {...selection} model={selection.model ?? ""} disabled={!canEdit || busy || preparing} />
      <ContextWindowMeter usedTokens={usage.contextTokens} contextWindow={usage.contextWindow} costUsd={usage.sessionCostUsd} />
    </div>
    {connection.truncated && <p role="status">Showing the latest messages.</p>}
    {!connection.refusal && <Transcript messages={messages} />}
    <div className="mx-auto max-h-[50%] w-full max-w-3xl overflow-auto p-4">
      {error && <p role="alert">{error}</p>}
      {!ready && !running && <p role="status">Loading conversation…</p>}
      {canEdit && <>
        {canSend && commands.result}
        {draft.persistence !== "ok" && <p role="status">This tab could not save the draft.</p>}
        {draft.uncertain && <p role="status">Check the conversation before sending this draft again.</p>}
        {widget.composer.source && <WidgetDraftNotice source={widget.composer.source} origin={widget.composer.origin}
          draft={draft.value} onClear={() => { widget.composer.end(); draft.change(""); }} />}
        <div className="flex items-end gap-2">
          <textarea ref={input} aria-label="Message" data-testid="copilot-chat-textarea"
            className="min-w-0 flex-1 rounded-xl border border-outline-variant p-3" placeholder="Message"
            value={draft.value} readOnly={preparing || running}
            onChange={e => {
              const next = e.target.value;
              commands.dismiss();
              draft.change(next);
              if (!next.trim()) widget.composer.end();
              // Load the renderer catalog during composition. A report lookup
              // or an idle reader does not need it.
              if (!draft.value && next && !next.startsWith("/")) void import("./generative-ui-catalog").catch(() => {});
            }}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submit();
              }
            }} />
          {running ? <Button disabled={stopping} data-chat-stop onClick={() => void stop()}>Stop</Button>
            : <Button data-testid="copilot-send-button" disabled={!canSend || !draft.value.trim()} onClick={() => void submit()}>Send</Button>}
        </div>
      </>}
    </div>
  </div>;
}
