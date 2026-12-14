// Synchronous Observer<ConversationView> bridge from @earendil-works/pi-durable
// LiveDoc + committed entries to Cogniplane's AG-UI BaseEvent stream.
//
// Invariant: `advance()` runs synchronously on Pi Durable's Session line. It
// MUST NOT throw, MUST NOT await, and MUST NOT call Harness APIs.

import type { McpAppCall } from "@cogniplane/shared-types";
import type { Context } from "@earendil-works/chord/context";
import type { WatchCall, WatchEnd } from "@earendil-works/chord/watch";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  LiveDoc,
  ToolResultEntry,
  type ConversationView,
  type EntryId,
  type EntryRecord,
  type LiveState,
  type Observer
} from "@earendil-works/pi-durable";

import { uuidv7 } from "../../lib/uuid.js";
import type { AguiTurnEmitter } from "./agui-emitter.js";

export type PiLiveToAguiBridgeOptions = {
  emitter: AguiTurnEmitter;
  /** Shared per-turn server card ID map keyed by `${assistantEntryId}:${modelCallId}`. */
  cardIds: Map<string, string>;
  /** Server card IDs that were declined (rejected or approval-expired) in this turn. */
  declinedServerCallIds: ReadonlySet<string>;
  /** Optional abort check; when true, suppresses further live event emission. */
  isAborted?: () => boolean;
};

type ToolDetailsRecord = {
  cogniplaneKind?: unknown;
  cogniplaneServer?: unknown;
  cogniplaneCardOutput?: unknown;
  cogniplaneMcpApp?: unknown;
  cogniplaneExitCode?: unknown;
};

export class PiLiveToAguiBridge implements Observer<ConversationView> {
  private readonly seenEntryIds = new Set<EntryId>();
  private seeded = false;

  // Streaming delta cursors for the active generation attempt.
  private currentAttempt: number | null = null;
  private emittedTextLenByIndex: number[] = [];
  private emittedThinkingLenByIndex: number[] = [];

  // Tool calls from the most recently committed AssistantEntry on the root conversation.
  private activeAssistantEntryId: EntryId | null = null;
  private readonly stepToolCalls = new Map<string, ToolCall[]>();

  // Maps modelCallId -> ordered serverCallId queue for open cards in the current step,
  // preventing duplicate provider-issued call IDs from collapsing into one card.
  private readonly cardQueueByModelCallId = new Map<string, string[]>();
  private readonly settledServerCallIds = new Set<string>();

  constructor(private readonly options: PiLiveToAguiBridgeOptions) {}

  /**
   * Seeds the bridge with the conversation's pre-turn view so entries from
   * previous turns are never re-emitted as live AG-UI events.
   */
  seedInitialView(view: ConversationView): void {
    if (this.seeded) return;
    this.seeded = true;
    for (const entry of view.entries) {
      this.seenEntryIds.add(entry.id);
    }
  }

  advance(call: WatchCall<ConversationView>, _context: Context): void {
    if (call.kind !== "value") return;
    try {
      this.processView(call.value);
    } catch {
      // Observer.advance MUST NEVER throw on the Session line.
    }
  }

  end(_end: WatchEnd): void {
    // Lifecycle cleanup is driven explicitly by PiDurableRuntimeAdapter when the turn ends.
  }

  /**
   * Synchronously reconciles a ConversationView revision into AG-UI events.
   */
  processView(view: ConversationView): void {
    if (this.options.isAborted?.()) return;

    // 1. Process any newly committed entries in entry-ID order.
    for (const entry of view.entries) {
      if (this.seenEntryIds.has(entry.id)) continue;
      this.seenEntryIds.add(entry.id);
      this.handleCommittedEntry(entry);
    }

    // 2. Reconcile live generation streaming partials and live tool slots.
    const live = view.docs[LiveDoc.definition.kind] as LiveState | undefined;
    if (!live) return;

    if (live.generation) {
      this.handleLiveGeneration(live.generation);
    } else if (this.currentAttempt !== null) {
      this.resetGenerationCursors();
    }

    if (Array.isArray(live.tools) && live.tools.length > 0) {
      this.handleLiveToolSlots(live.tools);
    }
  }

  /**
   * Flushes any open assistant text/reasoning/UI streams and settles any
   * unstarted/unsettled tool cards at the end of a turn.
   */
  finish(options?: { finishUi?: boolean; settleUnsettledCards?: boolean }): void {
    if (options?.settleUnsettledCards) {
      this.options.emitter.settleUnstartedCards();
    }
    this.options.emitter.flushOpenMessages(options?.finishUi ?? true);
  }

  private handleLiveGeneration(generation: NonNullable<LiveState["generation"]>): void {
    if (this.currentAttempt !== generation.attempt) {
      this.currentAttempt = generation.attempt;
      this.emittedTextLenByIndex = [];
      this.emittedThinkingLenByIndex = [];
    }

    const msg = generation.message as AssistantMessage | undefined;
    if (!msg || !Array.isArray(msg.content)) return;

    this.emitIncrementalAssistantBlocks(msg.content);
  }

  private emitIncrementalAssistantBlocks(content: AssistantMessage["content"]): void {
    for (let i = 0; i < content.length; i++) {
      const block = content[i];
      if (!block) continue;
      if (block.type === "thinking" && typeof block.thinking === "string") {
        const prev = this.emittedThinkingLenByIndex[i] ?? 0;
        if (block.thinking.length > prev) {
          this.options.emitter.emitThinkingDelta(block.thinking.slice(prev));
          this.emittedThinkingLenByIndex[i] = block.thinking.length;
        }
      } else if (block.type === "text" && typeof block.text === "string") {
        const prev = this.emittedTextLenByIndex[i] ?? 0;
        if (block.text.length > prev) {
          this.options.emitter.emitTextDelta(block.text.slice(prev));
          this.emittedTextLenByIndex[i] = block.text.length;
        }
      }
    }
  }

  private handleCommittedEntry(entry: EntryRecord): void {
    if (entry.kind === AssistantEntry.kind) {
      const msg = entry.model?.[0] as AssistantMessage | undefined;
      if (msg && msg.role === "assistant" && Array.isArray(msg.content)) {
        // Flush any trailing text/thinking suffix that arrived after the last throttled partial.
        this.emitIncrementalAssistantBlocks(msg.content);
        this.options.emitter.onModelStepEnd();

        // Index this step's tool calls and ensure every call has a stable server-minted card ID.
        this.activeAssistantEntryId = entry.id;
        this.stepToolCalls.clear();
        this.cardQueueByModelCallId.clear();
        const callBlocks = msg.content.filter((b): b is ToolCall => b.type === "toolCall");
        const idCounts = new Map<string, number>();
        for (const block of callBlocks) {
          idCounts.set(block.id, (idCounts.get(block.id) ?? 0) + 1);
        }
        for (let idx = 0; idx < callBlocks.length; idx++) {
          const block = callBlocks[idx]!;
          const list = this.stepToolCalls.get(block.id) ?? [];
          list.push(block);
          this.stepToolCalls.set(block.id, list);
          if (block.name !== "write_todos") {
            const isUnique = (idCounts.get(block.id) ?? 0) === 1;
            const cardKey = isUnique ? `${entry.id}:${block.id}` : `${entry.id}:${idx}:${block.id}`;
            let serverCallId = this.options.cardIds.get(cardKey);
            if (!serverCallId) {
              serverCallId = uuidv7();
              this.options.cardIds.set(cardKey, serverCallId);
            }
            const queue = this.cardQueueByModelCallId.get(block.id) ?? [];
            queue.push(serverCallId);
            this.cardQueueByModelCallId.set(block.id, queue);
          }
        }
      }
      this.resetGenerationCursors();
      return;
    }

    if (entry.kind === ToolResultEntry.kind) {
      const msg = entry.model?.[0] as ToolResultMessage | undefined;
      if (!msg || msg.role !== "toolResult") return;
      if (msg.toolName === "write_todos") return;

      const resolved = this.resolveNextUnsettledCard(msg.toolCallId);
      if (this.settledServerCallIds.has(resolved.serverCallId)) return;

      // Ensure the tool card is open even if the tool completed or was blocked
      // faster than a LiveDoc tick.
      this.options.emitter.openToolCard({
        serverCallId: resolved.serverCallId,
        toolName: msg.toolName,
        args: (resolved.toolCall?.arguments ?? {}) as Record<string, unknown>,
        modelCallId: msg.toolCallId
      });

      const details = isRecord(msg.details) ? (msg.details as ToolDetailsRecord) : undefined;
      const output = extractCardOutput(msg, details);
      const exitCode = typeof details?.cogniplaneExitCode === "number" ? details.cogniplaneExitCode : undefined;
      const commandFailed = msg.toolName === "execute" && exitCode !== undefined && exitCode !== 0;

      let status: "completed" | "failed" | "declined";
      if (this.options.declinedServerCallIds.has(resolved.serverCallId)) {
        status = "declined";
      } else if (msg.isError || commandFailed) {
        status = "failed";
      } else {
        status = "completed";
      }

      const mcpApp =
        status === "completed" && isRecord(details?.cogniplaneMcpApp)
          ? (details.cogniplaneMcpApp as unknown as McpAppCall)
          : undefined;

      this.settledServerCallIds.add(resolved.serverCallId);
      this.options.emitter.completeToolCard({
        serverCallId: resolved.serverCallId,
        status,
        output,
        ...(mcpApp ? { mcpApp } : {})
      });
    }
  }

  private handleLiveToolSlots(slots: NonNullable<LiveState["tools"]>): void {
    const seenByCallId = new Map<string, number>();
    for (const slot of slots) {
      const occurrence = seenByCallId.get(slot.callId) ?? 0;
      seenByCallId.set(slot.callId, occurrence + 1);
      if (slot.name === "write_todos") continue;
      if (slot.status !== "running" && slot.status !== "done") continue;

      const resolved = this.resolveCardByOccurrence(slot.callId, occurrence);
      if (this.settledServerCallIds.has(resolved.serverCallId)) continue;

      this.options.emitter.openToolCard({
        serverCallId: resolved.serverCallId,
        toolName: slot.name,
        args: (resolved.toolCall?.arguments ?? {}) as Record<string, unknown>,
        modelCallId: slot.callId
      });
    }
  }

  private resolveCardByOccurrence(
    modelCallId: string,
    occurrence: number
  ): { serverCallId: string; toolCall?: ToolCall } {
    const queue = this.cardQueueByModelCallId.get(modelCallId);
    const calls = this.stepToolCalls.get(modelCallId) ?? [];
    if (queue && occurrence < queue.length) {
      return { serverCallId: queue[occurrence]!, toolCall: calls[occurrence] ?? calls[0] };
    }
    return this.resolveNextUnsettledCard(modelCallId);
  }

  private resolveNextUnsettledCard(modelCallId: string): { serverCallId: string; toolCall?: ToolCall } {
    const queue = this.cardQueueByModelCallId.get(modelCallId);
    const calls = this.stepToolCalls.get(modelCallId) ?? [];
    if (queue && queue.length > 0) {
      for (let i = 0; i < queue.length; i++) {
        const candidate = queue[i]!;
        if (!this.settledServerCallIds.has(candidate)) {
          return { serverCallId: candidate, toolCall: calls[i] ?? calls[0] };
        }
      }
      return { serverCallId: queue[queue.length - 1]!, toolCall: calls[calls.length - 1] ?? calls[0] };
    }

    if (this.activeAssistantEntryId !== null) {
      const cardKey = `${this.activeAssistantEntryId}:${modelCallId}`;
      const existing = this.options.cardIds.get(cardKey);
      if (existing) {
        this.cardQueueByModelCallId.set(modelCallId, [existing]);
        return { serverCallId: existing, toolCall: calls[0] };
      }
      const minted = uuidv7();
      this.options.cardIds.set(cardKey, minted);
      this.cardQueueByModelCallId.set(modelCallId, [minted]);
      return { serverCallId: minted, toolCall: calls[0] };
    }

    const minted = uuidv7();
    this.cardQueueByModelCallId.set(modelCallId, [minted]);
    return { serverCallId: minted, toolCall: calls[0] };
  }

  private resetGenerationCursors(): void {
    this.currentAttempt = null;
    this.emittedTextLenByIndex = [];
    this.emittedThinkingLenByIndex = [];
  }
}

function extractCardOutput(msg: ToolResultMessage, details?: ToolDetailsRecord): string {
  if (typeof details?.cogniplaneCardOutput === "string") {
    return details.cogniplaneCardOutput;
  }
  if (!Array.isArray(msg.content) || msg.content.length === 0) {
    return "";
  }
  const parts: string[] = [];
  for (const block of msg.content) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "image") {
      parts.push("[image]");
    }
  }
  return parts.join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
