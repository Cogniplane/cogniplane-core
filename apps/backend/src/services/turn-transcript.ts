// Turn transcript: the transport-independent end of one assistant turn.
//
// Interactive SSE turns and scheduled turns feed the same runtime AG-UI events
// to a `TurnTranscript` and call `finalize` once. It classifies the terminal
// outcome and writes the assistant row:
//
// 1. Text and status (required). A failed write, or a write that updates no
//    row, is reported as `persisted: false` and never as a completed outcome.
// 2. Reasoning, plan, runtime notices, and tool results (best effort, only
//    after step 1 succeeded). Tool offsets and reasoning offsets are remapped
//    to the redacted text that the store saves.
// 3. A `lateFailure` from the caller, such as a job timeout, that started
//    during steps 1 and 2. It replaces the status written in step 1.
//
// `finalize` never throws, so a failed write cannot stop the caller's cleanup.
// It returns the same result when it is called again. After it resolves, the
// outcome does not change.
//
// Callers keep their own work. The SSE writer owns wire output, checkpoints,
// MCP App publication, and whether and when to await progress writes. This
// object selects, orders, and saves them. The scheduler owns the job ledger, timeout,
// usage read, and session cleanup. This object does not retry runtime or tool
// actions, and it does not recover a turn after a process stops.

import { EventType, type BaseEvent } from "@ag-ui/core";
import type { CogniplaneCustomEvent, TurnStopReason } from "@cogniplane/shared-types";

import {
  AguiTurnAccumulator,
  parseCogniplaneCustomEvent,
  type AccumulatedToolResult
} from "./agui-turn-accumulator.js";
import { interruptedFinishReason, isAGUIInterruptedFinish } from "./pi-durable/agui-events.js";
import type { MessageStore, UpsertToolResultInput } from "./message-store.js";
import { redactSecrets } from "../lib/redact-secrets.js";

export const GENERIC_TURN_FAILURE = "The assistant run failed.";

const MAX_RUNTIME_NOTICES = 50;

export type TurnOutcome =
  | { status: "completed" }
  | { status: "interrupted"; reason?: TurnStopReason }
  | { status: "error"; message: string };

export type FinalizedTurn = {
  outcome: TurnOutcome;
  /** Raw assistant text, before storage redaction. */
  text: string;
  /** False when the text/status write failed. The outcome is then not "completed". */
  persisted: boolean;
};

export type TurnTranscriptMessages = Pick<
  MessageStore,
  "updateContent" | "updateStreamingContent" | "upsertToolResult" | "setRuntimeNotices"
> & Partial<Pick<MessageStore, "upsertToolResults">>;

type ToolSnapshot = { result: AccumulatedToolResult; text: string };
const MAX_TOOL_BATCH = 50;
// A typical call queues start, arguments and result before the next database round trip.
const MAX_PENDING_SNAPSHOTS = 3 * MAX_TOOL_BATCH;
const MAX_BATCH_TEXT = 2_000_000;

type TurnTranscriptLogger = {
  warn(payload: unknown, message: string): void;
  error(payload: unknown, message: string): void;
};

// A thrown error does not pass through the global error handler: the SSE
// reply is hijacked, and a scheduled turn has no reply. Error instances with
// a 4xx status/statusCode pass through their message. That status alone does
// not prove the text is safe; review classification and redaction separately.
function clientSafeFailureMessage(error: unknown): string {
  const raw = error as { statusCode?: unknown; status?: unknown } | null | undefined;
  const status = typeof raw?.statusCode === "number" ? raw.statusCode : raw?.status;
  if (typeof status === "number" && status >= 400 && status < 500 && error instanceof Error) {
    return error.message;
  }
  return GENERIC_TURN_FAILURE;
}

/** Outcome for a failed turn, with 4xx message passthrough or a generic message. */
export function classifyTurnFailure(error: unknown, cancelled: boolean): TurnOutcome {
  return cancelled
    ? { status: "interrupted" }
    : { status: "error", message: clientSafeFailureMessage(error) };
}

// Tool `textOffset` and reasoning-segment `offset` point into the raw assistant
// text. The store saves `redactSecrets(assistantText)`, which is shorter when
// the model quotes a secret. Without a remap, reload puts cards and reasoning
// at the wrong points. The new offset is the length of the redacted prefix.
// A secret that crosses the offset does not match in the prefix, but that
// offset is inside the secret and the frontend clamps it into `[REDACTED]`.
// When redaction changes nothing (the usual case), offsets pass through.
function makeOffsetRemap(rawText: string): (offset: number) => number {
  if (redactSecrets(rawText).length === rawText.length) {
    return (offset) => offset;
  }
  const cache = new Map<number, number>();
  return (offset) => {
    const cached = cache.get(offset);
    if (cached !== undefined) return cached;
    const remapped = redactSecrets(rawText.slice(0, offset)).length;
    cache.set(offset, remapped);
    return remapped;
  };
}

function contentFor(outcome: TurnOutcome, text: string): string {
  return outcome.status === "error" ? text || outcome.message : text;
}

/**
 * The mid-turn write that a custom event causes: the tool result it changes,
 * the runtime notices, or none (CUSTOM_EVENT_STORAGE in
 * agui-turn-accumulator.ts). The `never` check makes a new event fail the
 * build until it is listed.
 */
function progressWriteOf(
  custom: CogniplaneCustomEvent
): { kind: "tool"; toolCallId: string } | { kind: "notices" } | null {
  switch (custom.name) {
    case "tool_meta":
    case "tool_status":
    case "tool_mcp_app":
      return { kind: "tool", toolCallId: custom.value.toolCallId };
    case "runtime_notice":
      return { kind: "notices" };
    case "approval_required":
    case "user_message_persisted":
    case "turn_started":
    case "session_connection":
      return null;
    default: {
      const unlisted: never = custom;
      throw new Error(`Unclassified custom event: ${String((unlisted as { name?: unknown }).name)}`);
    }
  }
}

export class TurnTranscript {
  private readonly turn = new AguiTurnAccumulator();
  private eventOutcome: TurnOutcome = { status: "completed" };
  private offsets?: { text: string; remap: (offset: number) => number };
  private readonly savedTools = new Map<string, string>();
  private readonly savedAppCalls = new Set<string>();
  private savedPlan = "";
  private notices: unknown[] = [];
  private noticeVersion = 0;
  private savedNoticeVersion = 0;
  private pendingTools?: ToolSnapshot[];
  private progress: Promise<void> = Promise.resolve();
  private finalized: Promise<FinalizedTurn> | null = null;

  constructor(
    private readonly input: {
      messages: TurnTranscriptMessages;
      tenantId: string;
      sessionId: string;
      userId: string;
      messageId: string;
      logger?: TurnTranscriptLogger;
      /**
       * A caller-level failure that can start while `finalize` runs, such as
       * a scheduled-job timeout. It is read before the text/status write and
       * again after the rich writes. It wins over every other outcome.
       */
      lateFailure?: () => TurnOutcome | undefined;
    }
  ) {}

  get messageId(): string {
    return this.input.messageId;
  }

  get assistantText(): string {
    return this.turn.assistantText;
  }

  /**
   * Records one runtime event. The last RUN_ERROR or interrupt marker sets the
   * outcome. With `saveProgress`, it also queues the mid-turn write that the
   * event causes, if any. A caller that writes the row only at the end omits it.
   */
  apply(event: BaseEvent, options: { saveProgress?: boolean } = {}): void {
    const custom = parseCogniplaneCustomEvent(event);
    if (custom) this.turn.applyCustom(custom);
    else this.turn.apply(event);
    if (isAGUIInterruptedFinish(event)) {
      // Turn-abort marker carried on RUN_FINISHED.result. See
      // AGUI_INTERRUPTED_RESULT for why it is not the AG-UI interrupt outcome.
      const reason = interruptedFinishReason(event);
      this.eventOutcome = reason ? { status: "interrupted", reason } : { status: "interrupted" };
    } else if (event.type === EventType.RUN_ERROR) {
      // Provider and graph failures arrive as an event, not a throw.
      const message = (event as { message?: unknown }).message;
      this.eventOutcome = {
        status: "error",
        message: typeof message === "string" ? message : GENERIC_TURN_FAILURE
      };
    } else if (custom?.name === "runtime_notice") {
      this.notices.push(custom.value);
      if (this.notices.length > MAX_RUNTIME_NOTICES) this.notices.shift();
      this.noticeVersion += 1;
    }
    if (options.saveProgress) this.queueProgress(event, custom);
  }

  // Queues the mid-turn write for an event already recorded: plan, runtime
  // notices, or the affected tool result. A plan or notice closes the current batch.
  private queueProgress(event: BaseEvent, custom: CogniplaneCustomEvent | null): void {
    const plan = event.type === EventType.STATE_DELTA ? this.turn.planMarkdown : undefined;
    let toolId: string | undefined;
    let notices: { snapshot: unknown[]; version: number } | undefined;
    if (event.type === EventType.TOOL_CALL_START || event.type === EventType.TOOL_CALL_END ||
      event.type === EventType.TOOL_CALL_RESULT) {
      toolId = (event as { toolCallId?: string }).toolCallId;
    }
    const write = custom ? progressWriteOf(custom) : null;
    if (write?.kind === "tool") toolId = write.toolCallId;
    if (write?.kind === "notices") notices = { snapshot: this.notices.slice(), version: this.noticeVersion };
    const tool = toolId ? this.turn.toolResult(toolId) : undefined;
    if (plan === undefined && !notices && !tool) return;
    const { messages, tenantId, messageId, userId } = this.input;
    // Only collect events already waiting for the writer. Never delay a live
    // update to fill a batch, and never append to an in-flight write.
    const snapshot = tool ? { result: tool, text: this.turn.assistantText } : undefined;
    if (snapshot && messages.upsertToolResults && this.pendingTools && this.pendingTools.length < MAX_PENDING_SNAPSHOTS) {
      this.pendingTools.push(snapshot);
      return;
    }
    const batch = snapshot ? [snapshot] : undefined;
    this.pendingTools = batch;
    this.progress = this.progress.then(async () => {
      if (this.pendingTools === batch) this.pendingTools = undefined;
      try {
        if (plan !== undefined && plan !== this.savedPlan) {
          await messages.updateStreamingContent(tenantId, messageId, userId, { planContent: plan });
          this.savedPlan = plan;
        }
        if (notices) {
          await messages.setRuntimeNotices(tenantId, messageId, userId, notices.snapshot);
          this.savedNoticeVersion = notices.version;
        }
        if (batch) await this.persistTools(batch);
      } catch (err) {
        this.input.logger?.warn({ err, sessionId: this.input.sessionId }, "failed to save AG-UI turn progress");
      }
    });
  }

  /** Resolves when every queued progress write has settled. */
  settleProgress(): Promise<void> {
    return this.progress;
  }

  /** True when the tool result that carries this MCP App call is saved. */
  hasSavedAppCall(toolCallId: string): boolean {
    return this.savedAppCalls.has(toolCallId);
  }

  /**
   * Writes the terminal row. Without `override`, the outcome comes from the
   * events. Callers pass an override for a thrown turn or a caller-level
   * failure such as a scheduled-job timeout.
   */
  finalize(override?: TurnOutcome, durationMs?: number): Promise<FinalizedTurn> {
    this.finalized ??= this.writeFinal(override ?? this.eventOutcome, durationMs);
    return this.finalized;
  }

  private async writeFinal(requested: TurnOutcome, durationMs: number | undefined): Promise<FinalizedTurn> {
    await this.progress;
    const text = this.turn.assistantText;
    const early = this.input.lateFailure?.();
    const outcome = early ?? requested;
    if (!(await this.writeStatus(outcome, text, durationMs))) {
      return this.writeFailureStatus(outcome, text, durationMs);
    }

    // Rich parts are best effort: a failure here must not change the saved
    // text/status, which the context meter and job ledger depend on.
    try {
      await this.writeRichTranscript();
    } catch (err) {
      this.input.logger?.warn({ err, sessionId: this.input.sessionId, tenantId: this.input.tenantId },
        "failed to persist AG-UI turn transcript (reasoning/plan/tool results)");
    }

    const late = early ? undefined : this.input.lateFailure?.();
    if (late) {
      if (!(await this.writeStatus(late, text, durationMs))) {
        return this.writeFailureStatus(late, text, durationMs);
      }
      return { outcome: late, text, persisted: true };
    }
    return { outcome, text, persisted: true };
  }

  // Returns false when the write threw or updated no row.
  private async writeStatus(outcome: TurnOutcome, text: string, durationMs: number | undefined): Promise<boolean> {
    const { messages, tenantId, messageId, userId, sessionId, logger } = this.input;
    try {
      // The stop reason goes only with an interrupted turn that the backend stopped.
      const reason = outcome.status === "interrupted" ? outcome.reason : undefined;
      const row = await messages.updateContent(
        tenantId, messageId, userId, outcome.status, contentFor(outcome, text), durationMs, ...(reason ? [reason] as const : []));
      if (row) return true;
      logger?.error({ sessionId, tenantId, messageId }, "the assistant turn outcome updated no message row");
    } catch (err) {
      logger?.error({ err, sessionId, tenantId }, "failed to save the assistant turn outcome");
    }
    return false;
  }

  // After a failed text/status write, try once more so a transient failure
  // does not leave the row pending until the stale-message sweep. This write
  // never saves "completed", and the result is never persisted.
  private async writeFailureStatus(
    failed: TurnOutcome,
    text: string,
    durationMs: number | undefined
  ): Promise<FinalizedTurn> {
    const outcome: TurnOutcome = this.input.lateFailure?.() ??
      (failed.status === "completed" ? { status: "error", message: GENERIC_TURN_FAILURE } : failed);
    await this.writeStatus(outcome, text, durationMs);
    return { outcome, text, persisted: false };
  }

  // Writes only what the turn produced and what progress writes did not save.
  // A chat-only turn touches nothing here. A call that never returned stays
  // `in_progress`, however the turn ended: no tool reported a failure. Readers
  // show it as interrupted (displayedToolStatus).
  private async writeRichTranscript(): Promise<void> {
    const { messages, tenantId, messageId, userId } = this.input;
    const reasoningContent = this.turn.reasoningText.trim();
    const reasoningSegments = this.turn
      .reasoningSegments()
      .map((segment) => ({ ...segment, offset: this.remapOffset(this.turn.assistantText, segment.offset) }));
    const planContent = this.turn.planMarkdown.trim();
    if (reasoningContent || reasoningSegments.length > 0 || planContent !== this.savedPlan) {
      await messages.updateStreamingContent(tenantId, messageId, userId, {
        // reasoning_content is the flat copy that the admin replay shows.
        // Chat history reads reasoning_segments.
        ...(reasoningContent ? { reasoningContent } : {}),
        ...(reasoningSegments.length > 0 ? { reasoningSegments } : {}),
        ...(planContent !== this.savedPlan ? { planContent } : {})
      });
    }

    if (this.noticeVersion !== this.savedNoticeVersion) {
      await messages.setRuntimeNotices(tenantId, messageId, userId, this.notices.slice());
      this.savedNoticeVersion = this.noticeVersion;
    }

    const results = this.turn.toolResults();
    await this.persistTools(results.map((result) => ({ result, text: this.turn.assistantText })));
  }

  // Queued writes can refer to earlier text. Reuse offsets only for the same snapshot.
  private remapOffset(text: string, offset: number): number {
    if (this.offsets?.text !== text) this.offsets = { text, remap: makeOffsetRemap(text) };
    return this.offsets.remap(offset);
  }

  private async persistTools(snapshots: ToolSnapshot[]): Promise<void> {
    // PostgreSQL cannot update one row twice in one INSERT. Keep every
    // transition in order per tool, batching the first writes together, then
    // the second writes, etc. The first writes also determine history order.
    const rounds: ToolSnapshot[][] = [];
    const counts = new Map<string, number>();
    for (const snapshot of snapshots) {
      const id = snapshot.result.toolResultId;
      const index = counts.get(id) ?? 0;
      (rounds[index] ??= []).push(snapshot);
      counts.set(id, index + 1);
    }
    for (const round of rounds) {
      let batch: ToolSnapshot[] = [];
      let chars = 0;
      for (const snapshot of round) {
        const { input, output, mcpApp } = snapshot.result;
        const size = input.length + output.length;
        // An MCP App is published only if the single-row write returns it.
        if (batch.length && (batch.length >= MAX_TOOL_BATCH || chars + size > MAX_BATCH_TEXT || mcpApp)) {
          await this.persistRound(batch);
          batch = [];
          chars = 0;
        }
        if (mcpApp) await this.persistRound([snapshot]);
        else {
          batch.push(snapshot);
          chars += size;
        }
      }
      if (batch.length) await this.persistRound(batch);
    }
  }

  private async persistRound(round: ToolSnapshot[]): Promise<void> {
    const { messages, tenantId, userId, sessionId, messageId, logger } = this.input;
    const inputs: UpsertToolResultInput[] = [];
    const fingerprints = new Map<string, string>();
    for (const { result, text } of round) {
      const stored = { ...result, textOffset: this.remapOffset(text, result.textOffset) };
      const fingerprint = JSON.stringify(stored);
      if (this.savedTools.get(result.toolResultId) === fingerprint) continue;
      fingerprints.set(result.toolResultId, fingerprint);
      inputs.push({ tenantId, messageId, sessionId, userId, ...stored });
    }

    if (inputs.length > 1 && messages.upsertToolResults) {
      try {
        await messages.upsertToolResults(inputs);
        for (const [id, fingerprint] of fingerprints) this.savedTools.set(id, fingerprint);
        return;
      } catch (err) {
        // A bad row must not prevent the other tools from reaching history.
        logger?.warn({ err, sessionId }, "Tool batch failed, saving each result separately");
      }
    }
    for (const input of inputs) {
      try {
        const saved = await messages.upsertToolResult(input);
        if (input.mcpApp) {
          if (saved.mcpApp) this.savedAppCalls.add(input.toolResultId);
          else logger?.warn({ toolCallId: input.toolResultId, sessionId }, "MCP App result was not saved; suppressing the live app");
        }
        this.savedTools.set(input.toolResultId, fingerprints.get(input.toolResultId)!);
      } catch (err) {
        logger?.warn({ err, sessionId }, "Failed to save tool result");
      }
    }
  }
}
