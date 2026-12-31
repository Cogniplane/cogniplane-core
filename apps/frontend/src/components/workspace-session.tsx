"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import {
  composerClearEpoch, loadComposerDraft, saveComposerDraft, type ComposerDraft, type ComposerPersistence
} from "./composer-drafts.logic";
import type { DraftScope } from "./generative-ui-drafts.logic";
import { WorkspaceLoading } from "./workspace-main-state";

export type SessionReports = { usage: string; files: string; overview: string };
export const SessionActions = createContext<{
  reports?: SessionReports;
  refresh: () => Promise<void>;
} | null>(null);

// The lightweight input and the SDK input share a single handoff, even if
// sessionStorage is unavailable. Never share it across identities or visits.
export class Handoff {
  readonly epoch = composerClearEpoch();
  draft?: ComposerDraft;
  persistence?: ComposerPersistence;
  private focused?: HTMLTextAreaElement;

  constructor(readonly sessionId: string, readonly scope?: DraftScope) {}

  edit(input: HTMLTextAreaElement) {
    if (this.epoch !== composerClearEpoch()) return;
    this.draft = { text: input.value, written: null };
    this.persistence = saveComposerDraft(this.scope, this.sessionId, this.draft);
  }

  focus(input?: HTMLTextAreaElement) {
    this.focused = input;
  }

  finish(input?: HTMLTextAreaElement | null) {
    // Read the final selection from the detached input. A selection change
    // can happen after its last input event and before the SDK mounts.
    if (input && this.focused && this.epoch === composerClearEpoch()) {
      const { selectionStart, selectionEnd, selectionDirection } = this.focused;
      input.focus({ preventScroll: true });
      input.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
    }
    this.focused = undefined;
    this.draft = undefined;
    this.persistence = undefined;
  }
}

export const DraftHandoff = createContext<Handoff | null>(null);

export function WorkspaceSession({ sessionId, scope, canDraft, children }: {
  sessionId: string;
  scope?: DraftScope;
  canDraft: boolean;
  children: ReactNode;
}) {
  const [handoff] = useState(() => new Handoff(sessionId, scope));
  return <DraftHandoff.Provider value={canDraft ? handoff : null}>{children}</DraftHandoff.Provider>;
}

export function LoadingChat() {
  const handoff = useContext(DraftHandoff);
  return <>
    <WorkspaceLoading label="Loading chat…" />
    {handoff && <EarlyDraft handoff={handoff} />}
  </>;
}

function EarlyDraft({ handoff }: { handoff: Handoff }) {
  const { scope, sessionId } = handoff;
  const [initial] = useState(() => loadComposerDraft(scope, sessionId));
  // Wait for the full composer and its provenance or pending-send warning.
  if (initial.written || initial.pending) return null;
  return (
    <div className="mx-auto mb-2 w-[calc(100%-2rem)] max-w-3xl">
      <textarea
        aria-label="Message"
        className="w-full resize-none rounded-xl border border-outline-variant bg-surface p-3 text-on-surface"
        placeholder="Write a draft while the chat loads…"
        defaultValue={initial.text}
        onChange={event => handoff.edit(event.currentTarget)}
        onFocus={event => handoff.focus(event.currentTarget)}
        onBlur={() => handoff.focus()}
      />
    </div>
  );
}
