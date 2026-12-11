// Context-window compaction for long-running sessions.
// Triggers at 85% of the model context window (or 170k tokens), summarizes the
// oldest complete exchanges through the SAME turn transport & SpendingMeter,
// and persists the watermark atomically via compare-and-set on summary_through_seq.

import type { CheckpointWriteFence } from "../session-execution-store.js";
import type { AgentMessage, NormalizedUsage, ProviderStopReason, ProviderStreamEvent } from "./providers/types.js";
import type { ThreadStore } from "./thread-types.js";

const DEFAULT_TRIGGER_TOKENS = 170_000;
const TRIGGER_RATIO = 0.85;
const MIN_RETAINED_MESSAGES = 6;

export function estimateMessageTokens(messages: readonly AgentMessage[]): number {
  let chars = 0;
  for (const msg of messages) {
    if (msg.role === "user") {
      if (typeof msg.content === "string") chars += msg.content.length;
      else {
        for (const p of msg.content) {
          chars += p.type === "text" ? p.text.length : 1_600;
        }
      }
    } else if (msg.role === "assistant") {
      for (const b of msg.content) {
        if (b.type === "text" || b.type === "thinking") chars += b.text.length;
        else if (b.type === "tool_use") chars += b.name.length + JSON.stringify(b.args).length;
      }
    } else if (msg.role === "tool") {
      if (typeof msg.content === "string") {
        chars += msg.content.length;
      } else {
        for (const p of msg.content) {
          chars += p.type === "text" ? p.text.length : 1_600;
        }
      }
    }
  }
  return Math.ceil(chars / 4);
}

/**
 * Finds a safe split index in `messages` (bounded by `maxSplit`) that preserves
 * complete assistant+tool exchanges and retains recent context.
 * Prefers splitting on a `user` turn boundary while keeping at least
 * `MIN_RETAINED_MESSAGES` recent messages; falls back to an `assistant` step
 * boundary inside a single long multi-tool turn, or the latest persisted `user`
 * turn boundary when a short history already exceeds the context trigger.
 */
function findSafeCompactionBoundary(messages: readonly AgentMessage[], maxSplit: number): number {
  const limit = Math.min(maxSplit, messages.length - 1);
  if (limit <= 0) return 0;

  if (messages.length > MIN_RETAINED_MESSAGES + 2) {
    const target = Math.min(limit, Math.max(0, messages.length - MIN_RETAINED_MESSAGES));
    let split = target;
    while (split > 0 && messages[split]!.role !== "user") {
      split--;
    }
    if (split > 0) return split;

    split = target;
    while (split > 1 && messages[split]!.role !== "assistant") {
      split--;
    }
    if (split > 1) return split;
  }

  // Fallback for short histories with a single oversized exchange (e.g. a 2-turn
  // session where turn 1 filled the context window): compact up to the latest
  // safe user boundary within `limit`.
  for (let split = limit; split >= 2; split--) {
    if (messages[split]!.role === "user") return split;
  }
  return 0;
}

function renderForSummary(messages: readonly AgentMessage[]): string {
  const lines: string[] = [];
  for (const msg of messages) {
    if (msg.role === "user") {
      const text =
        typeof msg.content === "string"
          ? msg.content
          : msg.content.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n");
      lines.push(`USER: ${text.slice(0, 4000)}`);
    } else if (msg.role === "assistant") {
      const text = msg.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("\n");
      const calls = msg.content.filter((b) => b.type === "tool_use").map((b) => (b as { name: string }).name);
      lines.push(`ASSISTANT: ${text.slice(0, 4000)}${calls.length ? ` [called tools: ${calls.join(", ")}]` : ""}`);
    } else if (msg.role === "tool") {
      const text = typeof msg.content === "string" ? msg.content : "[tool content]";
      lines.push(`TOOL(${msg.toolName}): ${text.slice(0, 1500)}`);
    }
  }
  return lines.join("\n\n");
}

export async function maybeCompactHistory(input: {
  contextWindow: number;
  existingSummary: string | null;
  summaryThroughSeq: number;
  messages: AgentMessage[];
  /** Sequence numbers corresponding 1:1 to persisted entries in `messages`. */
  messageSeqs: number[];
  callSummaryModel: (prompt: string) => AsyncIterable<ProviderStreamEvent>;
  onUsage: (usage: NormalizedUsage | null) => void;
  threadStore?: ThreadStore;
  fence?: CheckpointWriteFence;
  sessionId: string;
}): Promise<{
  compacted: boolean;
  summary: string | null;
  summaryThroughSeq: number;
  messages: AgentMessage[];
  messageSeqs: number[];
}> {
  const unchanged = () => ({
    compacted: false,
    summary: input.existingSummary,
    summaryThroughSeq: input.summaryThroughSeq,
    messages: input.messages,
    messageSeqs: input.messageSeqs
  });

  const threshold = Math.min(DEFAULT_TRIGGER_TOKENS, Math.floor(input.contextWindow * TRIGGER_RATIO));
  if (estimateMessageTokens(input.messages) < threshold) {
    return unchanged();
  }

  const maxSplit = input.threadStore ? input.messageSeqs.length : input.messages.length;
  const split = findSafeCompactionBoundary(input.messages, maxSplit);
  if (split <= 0) {
    return unchanged();
  }

  const toSummarize = input.messages.slice(0, split);
  const retained = input.messages.slice(split);
  const retainedSeqs = input.messageSeqs.slice(split);
  const newSummaryThroughSeq = input.messageSeqs[split - 1] ?? input.summaryThroughSeq;
  if (input.threadStore && input.fence && newSummaryThroughSeq <= input.summaryThroughSeq) {
    return unchanged();
  }

  const summaryPrompt = [
    "Summarize the conversation history below concisely for continuing the session.",
    "Preserve key decisions, file paths, tool outputs, open tasks, and user preferences.",
    input.existingSummary ? `\nPrevious summary:\n${input.existingSummary}` : "",
    `\nMessages to incorporate:\n${renderForSummary(toSummarize)}`
  ]
    .filter(Boolean)
    .join("\n");

  let summaryText = "";
  let stopReason: ProviderStopReason = "unknown";
  let sawComplete = false;
  for await (const ev of input.callSummaryModel(summaryPrompt)) {
    if (ev.type === "text_delta") summaryText += ev.text;
    else if (ev.type === "message_complete") {
      sawComplete = true;
      stopReason = ev.stopReason;
      input.onUsage(ev.usage);
      if (!summaryText) {
        summaryText = ev.content
          .filter((b) => b.type === "text")
          .map((b) => (b as { text: string }).text)
          .join("");
      }
    }
  }

  // Keep the prior summary and watermark intact whenever the summarizer stops
  // at its output limit, refuses, fails to complete, or yields no usable text.
  const finalSummary = summaryText.trim();
  if (!sawComplete || !finalSummary || stopReason === "max_tokens" || stopReason === "refusal") {
    return unchanged();
  }

  if (input.threadStore && input.fence && newSummaryThroughSeq > input.summaryThroughSeq) {
    const applied = await input.threadStore.compactSummary(input.fence, input.sessionId, {
      expectedSummaryThroughSeq: input.summaryThroughSeq,
      newSummaryThroughSeq,
      summary: finalSummary
    });
    if (!applied) {
      return unchanged();
    }
  }

  return {
    compacted: true,
    summary: finalSummary,
    summaryThroughSeq: newSummaryThroughSeq,
    messages: retained,
    messageSeqs: retainedSeqs
  };
}
