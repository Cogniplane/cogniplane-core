"use client";

import { CopilotChatInput, type CopilotChatInputProps } from "@copilotkit/react-core/v2";
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ComponentProps,
  type CSSProperties
} from "react";
import { Loader2Icon, SquareIcon } from "lucide-react";

import { cn } from "../lib/cn";
import { ApprovalRowView } from "./chat-cards/approval-row";
import type { ApprovalRow, RuntimeNoticeRow, ToolStatusRow } from "./chat-cards/chat-cards.types";
import { RuntimeNoticeRowView, ToolStatusRowView } from "./chat-cards/status-rows";
import { useListedApprovals, type ToolApprovals } from "./chat-cards/tool-approvals";
import { asSlot, ComposerContext, type ComposerControls } from "./chat-host-context";
import { COMMAND_HELP, sessionCommand, type SessionCommand } from "./session-commands";
import { SessionActions } from "./workspace-session";
import { useComposerDraft } from "./composer-drafts";
import { GenerativeUiInputContext } from "./generative-ui-input-context";
import { Button } from "./ui/button";
import { WidgetDraftNotice } from "./widget-draft";

// The SDK pins the composer to the bottom of the chat area, and the composer
// grows up from there with no limit. In a short chat area, the blocks above
// the message box could then grow past the top of the area and hide behind the
// toolbar, with the Review summary and the Clear draft button out of reach. So
// the composer has a height budget, and the chat area sets it (`cqh`: see the
// wrapper of CopilotChat in ChatSession). The blocks above the message box
// share one scroll region, and it takes what the budget leaves.
const COMPOSER_BUDGET =
  "[--composer-budget:min(calc(100cqh_-_var(--composer-keyboard-offset,0px)),max(calc((100cqh_-_var(--composer-keyboard-offset,0px))_*_0.6),17.25rem),max(9.25rem,calc(100cqh_-_var(--composer-keyboard-offset,0px)_-_var(--transcript-focus-room,0px))))] max-h-(--composer-budget)";
const MESSAGE_BOX_BUDGET = "max-h-[max(min(calc((100cqh_-_var(--composer-keyboard-offset,0px))_*_0.25),calc(var(--composer-budget)_-_13.75rem)),52px)]!";
const REGION_FLOOR = "min-h-[min(var(--composer-region-content,0px),8rem,max(0px,calc(var(--composer-budget)_-_9.25rem)))]";
const KEYBOARD_OFFSET_PROPERTY = "--composer-keyboard-offset";
const REGION_CONTENT_PROPERTY = "--composer-region-content";

type RegionMetrics = {
  moreAbove: boolean;
  /** The element holds more content below the part that shows. */
  moreBelow: boolean;
  /** The height of its content, in pixels, whatever its own height is. */
  content: number;
};
const NO_METRICS: RegionMetrics = { moreAbove: false, moreBelow: false, content: 0 };

function contentHeight(region: HTMLElement): number {
  let height = 0;
  for (const child of region.children) {
    if (!(child instanceof HTMLElement)) continue;
    const style = getComputedStyle(child);
    height += child.offsetHeight + (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0);
  }
  return Math.ceil(height);
}

function useRegionMetrics(element: HTMLElement | null): RegionMetrics {
  const [metrics, setMetrics] = useState(NO_METRICS);
  useEffect(() => {
    if (!element) return;
    const measure = () => {
      const next = {
        moreAbove: element.scrollTop > 1,
        moreBelow: element.scrollHeight - element.scrollTop - element.clientHeight > 1,
        content: contentHeight(element)
      };
      setMetrics((previous) => previous.moreAbove === next.moreAbove && previous.moreBelow === next.moreBelow && previous.content === next.content ? previous : next);
    };
    measure();
    element.addEventListener("scroll", measure, { passive: true });
    // The toggle event of a details element does not bubble.
    element.addEventListener("toggle", measure, true);
    const resize = new ResizeObserver(measure);
    resize.observe(element);
    const mutation = new MutationObserver(measure);
    mutation.observe(element, { childList: true, subtree: true, characterData: true });
    return () => {
      element.removeEventListener("scroll", measure);
      element.removeEventListener("toggle", measure, true);
      resize.disconnect();
      mutation.disconnect();
    };
  }, [element]);
  return metrics;
}

function useKeyboardOverlap(element: HTMLElement | null, keyboardHeight: number | undefined): number {
  const [overlap, setOverlap] = useState(0);
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const chat = element?.closest('[data-testid="copilot-chat"]');
    const measure = () => {
      const reported = typeof keyboardHeight === "number" && Number.isFinite(keyboardHeight) ? Math.max(0, keyboardHeight) : 0;
      const bottom = chat?.getBoundingClientRect().bottom ?? window.innerHeight;
      const covered = viewport ? bottom - (viewport.offsetTop + viewport.height) : reported;
      setOverlap((viewport?.scale ?? 1) <= 1.01 ? Math.max(0, Math.min(reported, covered)) : 0);
    };
    measure();
    viewport?.addEventListener("resize", measure);
    viewport?.addEventListener("scroll", measure);
    window.addEventListener("resize", measure);
    const resize = new ResizeObserver(measure);
    if (chat) resize.observe(chat);
    return () => {
      viewport?.removeEventListener("resize", measure);
      viewport?.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
      resize.disconnect();
    };
  }, [element, keyboardHeight]);
  return overlap;
}

function StopButton() {
  const controls = useContext(ComposerContext);
  if (!controls) return null;
  return (
    <CopilotChatInput.SendButton
      aria-label={controls.isStopping ? "Stopping" : "Stop"}
      title={controls.isStopping ? "Stopping…" : "Stop"}
      data-chat-stop="true"
      aria-disabled={controls.isStopping}
      onClick={() => { if (!controls.isStopping) controls.onStop(); }}
    >
      {controls.isStopping
        ? <Loader2Icon aria-hidden="true" className="size-[18px] animate-spin motion-reduce:animate-none" />
        : <SquareIcon aria-hidden="true" className="size-[18px] fill-current" />}
    </CopilotChatInput.SendButton>
  );
}

function SendButton(props: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <CopilotChatInput.SendButton {...props} />;
}

function MessageTextArea({ className, ...props }: ComponentProps<typeof CopilotChatInput.TextArea>) {
  const hintId = useId();
  return (
    <>
      <CopilotChatInput.TextArea
        {...props}
        className={cn(className, MESSAGE_BOX_BUDGET)}
        aria-label="Message"
        aria-describedby={hintId}
      />
      <span id={hintId} className="sr-only">Enter sends the message. Shift+Enter starts a new line.</span>
    </>
  );
}
const MESSAGE_TEXT_AREA_SLOT = asSlot<typeof CopilotChatInput.TextArea>(MessageTextArea);

// The chat has no attachments or tool menu, so it shows no add button.
const NO_ADD_MENU_SLOT = asSlot<typeof CopilotChatInput.AddMenuButton>(() => null);

function ReadOnlyNote() {
  return (
    <div role="note" className="pointer-events-auto border-t border-outline-variant bg-surface-container-low px-4 py-3 text-center text-sm text-on-surface-variant">
      You can read this shared session, but only project owners and editors can send messages.
    </div>
  );
}

function RemoteRunningNote({ controls }: { controls: ComposerControls }) {
  const { canEdit, messageRefused, isStopping, stopError, onStop } = controls;
  return (
    <div className="pointer-events-auto flex flex-col gap-2 border-t border-outline-variant bg-surface-container-low px-4 py-3 text-sm text-on-surface-variant">
      <div className="flex items-center gap-3">
        <span aria-hidden="true" className="size-2 shrink-0 animate-pulse rounded-full bg-brand motion-reduce:animate-none" />
        <p role="status" className="min-w-0 flex-1">
          {messageRefused
            ? "Your message was not sent because the agent is still working on this chat. Send it again when the agent finishes."
            : canEdit
              ? "The agent is still working on this chat. You can send a message when it finishes."
              : "The agent is working on this chat. Only project owners and editors can send messages."}
        </p>
        {canEdit ? (
          <Button type="button" variant="outline" size="sm" data-chat-stop="true" aria-disabled={isStopping} onClick={() => { if (!isStopping) onStop(); }}>
            {isStopping ? "Stopping…" : "Stop"}
          </Button>
        ) : null}
      </div>
      {stopError ? <p role="alert" className="text-danger">{stopError}</p> : null}
    </div>
  );
}

/** The composer slot. A send needs the restored history and no turn in
 *  progress. While a turn streams, the send button stops it. Enter then does
 *  nothing, so a stray Enter cannot stop the agent. */
export function ChatComposer(props: CopilotChatInputProps) {
  const controls = useContext(ComposerContext);
  if (!controls) return null;
  return <ChatComposerInner controls={controls} inputProps={props} />;
}

/** Owns `useComposerDraft` locally so typing never re-renders `ChatSession`,
 *  the transcript, or sibling panels. */
function ChatComposerInner({ controls, inputProps }: { controls: ComposerControls; inputProps: CopilotChatInputProps }) {
  const composerDraft = useComposerDraft(controls.agent, controls.draftScope, controls.widgetDraft);
  const { keyboardHeight } = inputProps;
  const value = composerDraft.value;
  const onChange = composerDraft.change;
  const sdkClearing = useRef(false);
  const submitting = useRef(false);
  const composerRef = useRef<HTMLDivElement>(null);
  const actions = useContext(SessionActions);
  const [command, setCommand] = useState<SessionCommand | "failed" | null>(null);
  const early = composerDraft.early;
  useLayoutEffect(() => {
    early?.finish(composerRef.current?.querySelector("textarea"));
  }, [early]);
  const [region, setRegion] = useState<HTMLDivElement | null>(null);
  const lift = useKeyboardOverlap(region, keyboardHeight);
  const { moreBelow, content: regionContent } = useRegionMetrics(region);
  const draft = controls.widgetDraft;
  const shown = controls.canEdit && !controls.refused && !controls.remoteRunning;
  const bindDraft = draft.bind;
  const endDraft = draft.end;
  useLayoutEffect(() => {
    if (!shown) return;
    bindDraft({ value, setValue: onChange });
    return () => bindDraft(null);
  }, [shown, bindDraft, onChange, value]);
  const changeValue = useCallback((next: string) => {
    setCommand(null);
    if (next.trim() === "") endDraft();
    onChange(next);
  }, [endDraft, onChange]);
  const submit = (text: string) => {
    sdkClearing.current = true;
    if (submitting.current) return;
    const local = actions && sessionCommand(text);
    if (local && controls.ready && !controls.running) {
      changeValue("");
      setCommand(local);
      if (local === "/refresh") {
        void actions.refresh().catch(() => setCommand(current => current === local ? "failed" : current));
      }
      return;
    }
    submitting.current = true;
    composerDraft.beginSend();
    const release = () => {
      submitting.current = false;
      composerDraft.cancelUnstartedSend();
    };
    try {
      void Promise.resolve(inputProps.onSubmitMessage?.(text)).finally(release);
    } catch (error) {
      release();
      throw error;
    }
  };
  const inputChange = (text: string) => {
    if (sdkClearing.current) { sdkClearing.current = false; return; }
    changeValue(text);
  };
  const clearDraft = useCallback(() => {
    changeValue("");
    composerRef.current?.querySelector("textarea")?.focus();
  }, [changeValue]);

  if (controls.refused) return null;
  if (controls.remoteRunning) return <RemoteRunningNote controls={controls} />;
  if (!controls.canEdit) return <ReadOnlyNote />;
  const canSend = controls.ready && !controls.running;
  const report = command === "/help" ? COMMAND_HELP
    : command === "failed" ? "Could not refresh session details."
    : command === "/files" ? actions?.reports?.files
    : command === "/usage" ? actions?.reports?.usage
    : command ? actions?.reports?.overview : null;
  return (
    <div
      ref={composerRef}
      className={`flex flex-col scroll-py-2 overflow-y-auto overscroll-contain bg-surface pt-1 pb-2 ${COMPOSER_BUDGET}`}
      style={lift > 0 ? ({ marginBottom: `${lift}px`, [KEYBOARD_OFFSET_PROPERTY]: `${lift}px` } as CSSProperties) : undefined}
    >
      <div
        ref={setRegion}
        className={`pointer-events-auto mx-auto w-[calc(100%-2rem)] max-w-3xl scroll-py-2 overflow-y-auto overscroll-contain bg-surface empty:hidden ${REGION_FLOOR}`}
        style={{ [REGION_CONTENT_PROPERTY]: `${regionContent}px` } as CSSProperties}
      >
        {actions && canSend && (command || value.startsWith("/")) ? (
          <div role="status" className="flex items-center gap-2 py-1 text-sm text-on-surface-variant">
            <span className="min-w-0 flex-1 break-words">
              {command ? report ?? "Session details unavailable. Try /refresh."
                : sessionCommand(value) ? "This shortcut runs here without sending a message." : COMMAND_HELP}
            </span>
            {command ? <Button type="button" size="sm" variant="ghost" onClick={() => setCommand(null)}>Dismiss</Button> : null}
          </div>
        ) : null}
        {controls.stopError ? (
          <p role="alert" className="mb-1.5 text-sm text-danger">{controls.stopError}</p>
        ) : null}
        {controls.widgetDraft.source !== null && value.trim() !== "" ? (
          <WidgetDraftNotice source={controls.widgetDraft.source} origin={controls.widgetDraft.origin} draft={value} onClear={clearDraft} />
        ) : null}
        <GenerativeUiInputContext context={controls.inputContext} />
      </div>
      {moreBelow ? <p aria-hidden="true" data-testid="composer-scroll-cue" className="pointer-events-none mx-auto w-[calc(100%-2rem)] max-w-3xl shrink-0 border-t border-outline-variant bg-surface-container-low px-2 text-center text-xs leading-5 text-on-surface-variant">Scroll for more</p> : null}
      {composerDraft.persistence !== "ok" ? (
        <p role="status" className="px-6 text-center text-xs text-on-surface-variant">This tab could not save your message draft. It will reset if you reload.</p>
      ) : null}
      {composerDraft.uncertain ? (
        <p role="status" className="px-6 text-center text-xs text-on-surface-variant">This draft may already have been sent. Check the conversation before sending it again.</p>
      ) : null}
      <CopilotChatInput
        {...inputProps}
        value={value}
        keyboardHeight={0}
        className="mx-auto w-[calc(100%-2rem)] shrink-0 [&>div:first-child]:px-0"
        textArea={MESSAGE_TEXT_AREA_SLOT}
        onChange={inputChange}
        isRunning={controls.running}
        onSubmitMessage={canSend && inputProps.onSubmitMessage ? submit : undefined}
        onStop={undefined}
        sendButton={controls.running ? StopButton : SendButton}
        addMenuButton={NO_ADD_MENU_SLOT}
        showDisclaimer={false}
      />
    </div>
  );
}

/** The notification list. Its own component, so a tool card that mounts or
 *  unmounts renders this list again, not the transcript. */
export function SessionNotifications({ approvals, toolApprovals, notices, toolStatuses, onDismiss }: {
  approvals: ApprovalRow[];
  toolApprovals: ToolApprovals;
  notices: RuntimeNoticeRow[];
  toolStatuses: ToolStatusRow[];
  onDismiss: () => void;
}) {
  const listed = useListedApprovals(approvals, toolApprovals);
  const [region, setRegion] = useState<HTMLDivElement | null>(null);
  const { moreBelow, moreAbove } = useRegionMetrics(region);
  const count = listed.length + notices.length + toolStatuses.length;
  if (count === 0) return null;
  return (
    <div className="shrink-0 border-b border-outline-variant bg-surface px-4 py-2">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-on-surface-variant">
        <p>{count} session {count === 1 ? "notification" : "notifications"}{notices.some(row => row.level === "error") ? " · Error" : ""}{notices.some(row => row.level === "warning") ? " · Warning" : ""}</p>
      {notices.length + toolStatuses.length > 0 && (
        <button type="button" className="self-end rounded-sm text-sm text-on-surface-variant underline underline-offset-2 outline-none hover:text-on-surface focus-visible:ring-[3px] focus-visible:ring-ring/50" onClick={onDismiss}>
          Dismiss notifications
        </button>
      )}
      </div>
      <div ref={setRegion} role="region" aria-label="Session notifications" tabIndex={0} className="max-h-[30vh] scroll-py-2 space-y-2 overflow-y-auto overscroll-contain rounded-sm p-1 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 [scrollbar-gutter:stable]">
      {listed.map((row) => (
        <ApprovalRowView key={row.rowId} row={row} onDecision={toolApprovals.onDecision} />
      ))}
      {notices.map((row) => (
        <RuntimeNoticeRowView key={row.rowId} row={row} />
      ))}
      {toolStatuses.map((row) => (
        <ToolStatusRowView key={row.rowId} row={row} />
      ))}
      </div>
      {moreBelow || moreAbove ? <p className="mt-1 border-t border-outline-variant bg-surface pt-1 text-center text-xs text-on-surface-variant">{moreBelow ? "Scroll for more notifications" : "Scroll up for earlier notifications"}</p> : null}
    </div>
  );
}

// A short connection, such as the one after a turn ends, finishes before this
// delay, so the status does not flash on each turn.
export const CONNECTION_STATUS_DELAY_MS = 400;

/** True once `flag` has stayed true for `delayMs`. False as soon as it is false. */
export function useDelayedFlag(flag: boolean, delayMs: number): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!flag) return;
    const timer = setTimeout(() => setShown(true), delayMs);
    return () => {
      clearTimeout(timer);
      setShown(false);
    };
  }, [flag, delayMs]);
  return flag && shown;
}

/** Says why the chat cannot send yet while it waits for its history. */
export function ConnectionStatus({ restoredBefore }: { restoredBefore: boolean }) {
  return (
    <p role="status" className="flex min-w-0 items-center gap-1.5 text-xs text-on-surface-variant @max-md:order-first @max-md:basis-full">
      <Loader2Icon aria-hidden="true" className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
      <span>{restoredBefore ? "Reconnecting…" : "Loading chat…"}</span>
    </p>
  );
}
