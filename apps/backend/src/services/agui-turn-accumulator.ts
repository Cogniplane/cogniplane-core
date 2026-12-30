// ─────────────────────────────────────────────────────────────────────────────
// AG-UI turn accumulator — the persistence counterpart to the live stream
//
// The AG-UI SSE writer streams `BaseEvent`s straight to CopilotKit, which renders
// the live turn from the wire. A reload reads only the DB. So this accumulator
// captures the rich parts of the turn (reasoning, tool calls and results, the
// plan pane) from the same event stream for persistence. Otherwise a reload
// shows text only.
// This is a pure reducer over the events the writer already iterates. Feed each
// event to `apply`, then read `assistantText`, `reasoningText`, `planMarkdown`,
// and `toolResults()` at the end to persist.
//
// The event shapes mirror what the direct AG-UI producers emit:
//   TEXT_MESSAGE_CONTENT      → assistant text (delta)
//   REASONING_MESSAGE_CONTENT → reasoning text (delta)
//   TOOL_CALL_START           → open a tool call (toolCallId, toolCallName)
//   TOOL_CALL_ARGS            → append its input (delta)
//   TOOL_CALL_RESULT          → its output (content)
//   STATE_DELTA /plan         → plan markdown (JSON-Patch add/replace value)
//   CUSTOM tool_meta          → kind / server / command for a call
//   CUSTOM tool_status        → failed|declined + durationMs for a call
//   CUSTOM tool_mcp_app       → the linked MCP App call for a tool
//
// CUSTOM events go through the shared CogniplaneCustomEventSchema. A malformed
// envelope or an unknown name is ignored. The switch in `applyCustom` names
// each event and where it is saved, with a `never` check: a new event fails the
// build until it is classified. See CUSTOM_EVENT_STORAGE.
// ─────────────────────────────────────────────────────────────────────────────

import { EventType, type BaseEvent } from "@ag-ui/core";

import type { ToolResultRecord } from "./message-store.js";
import {
  CogniplaneCustomEventSchema,
  type CogniplaneCustomEvent,
  type McpAppCall
} from "@cogniplane/shared-types";

/**
 * Where the backend saves each Cogniplane custom event:
 * - `tool_result`: this accumulator folds it into the turn's tool results.
 * - `turn_transcript`: TurnTranscript saves it on the assistant message
 *   (runtime notices).
 * - `approval_store`: the approval coordinator saved the approval row before
 *   it sent the event; reload reads that row.
 * - `message_store`: the event carries a user message row that the message
 *   store saved before it sent the event.
 * - `transport_only`: it describes the stream itself and has nothing to save.
 */
export type CustomEventStorage =
  "tool_result" | "turn_transcript" | "approval_store" | "message_store" | "transport_only";

export const CUSTOM_EVENT_STORAGE = {
  turn_started: "transport_only",
  approval_required: "approval_store",
  runtime_notice: "turn_transcript",
  tool_meta: "tool_result",
  tool_status: "tool_result",
  tool_mcp_app: "tool_result",
  user_message_persisted: "message_store",
  session_connection: "transport_only"
} as const satisfies Record<CogniplaneCustomEvent["name"], CustomEventStorage>;

/** The Cogniplane custom event in an AG-UI CUSTOM event, or null when it is malformed or unknown. */
export function parseCogniplaneCustomEvent(event: BaseEvent): CogniplaneCustomEvent | null {
  if (event.type !== EventType.CUSTOM) return null;
  const { name, value } = event as { name?: unknown; value?: unknown };
  const parsed = CogniplaneCustomEventSchema.safeParse({ name, value });
  return parsed.success ? parsed.data : null;
}

// Only the name goes into the message: a value can carry tool output.
function unclassifiedEvent(event: never): never {
  throw new Error(`Unclassified custom event: ${String((event as { name?: unknown }).name)}`);
}

/** The subset of an UpsertToolResultInput this accumulator can derive from the
 *  wire — the writer fills in tenant/message/session/user before persisting. */
export type AccumulatedToolResult = {
  toolResultId: string;
  kind: ToolResultRecord["kind"];
  title: string;
  status: ToolResultRecord["status"];
  command: string | null;
  cwd: string | null;
  server: string | null;
  toolName: string | null;
  input: string;
  output: string;
  exitCode: number | null;
  durationMs: number | null;
  textOffset: number;
  mcpApp?: McpAppCall;
};

type PendingCall = {
  toolCallId: string;
  toolCallName: string;
  input: string;
  output: string;
  kind: ToolResultRecord["kind"];
  server: string | null;
  command: string | null;
  status: ToolResultRecord["status"];
  durationMs: number | null;
  /** Length of assistantText when this call started — its slot in the turn. */
  textOffset: number;
  mcpApp?: McpAppCall;
};

/** A reasoning burst positioned in the turn: `text` is the burst's content and
 *  `offset` is the assistant-text length when it started (same convention as a
 *  tool call's `textOffset`), so reload can interleave it with text and cards. */
export type ReasoningSegment = {
  offset: number;
  text: string;
};

function snapshotToolResult(call: PendingCall): AccumulatedToolResult {
  return {
    toolResultId: call.toolCallId,
    kind: call.kind,
    title: call.toolCallName,
    status: call.status,
    command: call.command,
    cwd: null,
    server: call.server,
    toolName: call.toolCallName,
    input: call.input,
    output: call.output,
    exitCode: null,
    durationMs: call.durationMs,
    textOffset: call.textOffset,
    ...(call.mcpApp ? { mcpApp: call.mcpApp } : {})
  };
}

export class AguiTurnAccumulator {
  assistantText = "";
  planMarkdown = "";

  private readonly calls = new Map<string, PendingCall>();
  // Reasoning bursts in stream order. A new burst opens on REASONING_MESSAGE_START
  // (the translator closes the prior reasoning before each text/tool boundary, so
  // each START is a distinct positioned burst); content appends to the open one.
  private readonly reasoningSegmentList: ReasoningSegment[] = [];
  private openReasoning: ReasoningSegment | null = null;

  /** All reasoning of the turn as one flat string, in stream order. */
  get reasoningText(): string {
    return this.reasoningSegmentList.map((segment) => segment.text).join("");
  }

  apply(event: BaseEvent): void {
    switch (event.type) {
      case EventType.TEXT_MESSAGE_CONTENT:
        this.assistantText += (event as { delta?: string }).delta ?? "";
        return;

      case EventType.REASONING_MESSAGE_START: {
        this.openReasoning = { offset: this.assistantText.length, text: "" };
        this.reasoningSegmentList.push(this.openReasoning);
        return;
      }

      case EventType.REASONING_MESSAGE_CONTENT: {
        const delta = (event as { delta?: string }).delta ?? "";
        // Content without a START opens a burst at the current offset, so the
        // delta keeps its position.
        if (!this.openReasoning) {
          this.openReasoning = { offset: this.assistantText.length, text: "" };
          this.reasoningSegmentList.push(this.openReasoning);
        }
        this.openReasoning.text += delta;
        return;
      }

      case EventType.REASONING_MESSAGE_END:
        this.openReasoning = null;
        return;

      case EventType.TOOL_CALL_START: {
        const e = event as { toolCallId?: string; toolCallName?: string };
        if (!e.toolCallId) return;
        // A repeat START for the same id keeps the first (mirrors upsert).
        if (!this.calls.has(e.toolCallId)) {
          this.calls.set(e.toolCallId, {
            toolCallId: e.toolCallId,
            toolCallName: e.toolCallName ?? "tool",
            input: "",
            output: "",
            kind: "command",
            server: null,
            command: null,
            // A call starts as in_progress. It becomes completed only on
            // TOOL_CALL_RESULT, or failed or declined on tool_status. An abort cuts
            // off a call that stays in_progress before it returns. Reload shows it
            // as unfinished, not as a clean success with empty output.
            status: "in_progress",
            durationMs: null,
            textOffset: this.assistantText.length
          });
        }
        return;
      }

      case EventType.TOOL_CALL_ARGS: {
        const e = event as { toolCallId?: string; delta?: string };
        const call = e.toolCallId ? this.calls.get(e.toolCallId) : undefined;
        if (call) call.input += e.delta ?? "";
        return;
      }

      case EventType.TOOL_CALL_RESULT: {
        const e = event as { toolCallId?: string; content?: string };
        const call = e.toolCallId ? this.calls.get(e.toolCallId) : undefined;
        if (call) {
          call.output = e.content ?? "";
          // A result means the call finished. tool_status (failed or declined)
          // arrives after TOOL_CALL_RESULT, so a failure still overrides this.
          if (call.status === "in_progress") call.status = "completed";
        }
        return;
      }

      case EventType.STATE_DELTA: {
        // The translator emits one add or replace at "/plan" per update. Each
        // value holds the full markdown, so keep the last one.
        const delta = (event as { delta?: Array<{ path?: string; value?: unknown }> }).delta;
        if (!Array.isArray(delta)) return;
        for (const patch of delta) {
          if (patch?.path === "/plan" && typeof patch.value === "string") {
            this.planMarkdown = patch.value;
          }
        }
        return;
      }

      case EventType.CUSTOM: {
        const custom = parseCogniplaneCustomEvent(event);
        if (custom) this.applyCustom(custom);
        return;
      }

      default:
        return;
    }
  }

  /** Folds a parsed custom event into the turn. Each name is listed; see CUSTOM_EVENT_STORAGE. */
  applyCustom(custom: CogniplaneCustomEvent): void {
    switch (custom.name) {
      case "tool_meta": {
        const call = this.calls.get(custom.value.toolCallId);
        if (call) {
          if (custom.value.kind === "mcp") call.kind = "mcp";
          call.server = custom.value.server ?? call.server;
          call.command = custom.value.command ?? call.command;
        }
        return;
      }
      case "tool_status": {
        const call = this.calls.get(custom.value.toolCallId);
        if (call) {
          call.status = custom.value.status;
          call.durationMs = custom.value.durationMs ?? call.durationMs;
        }
        return;
      }
      case "tool_mcp_app": {
        const call = this.calls.get(custom.value.toolCallId);
        if (call) call.mcpApp = custom.value.app;
        return;
      }
      // Saved elsewhere or nothing to save (CUSTOM_EVENT_STORAGE).
      case "runtime_notice":
      case "approval_required":
      case "user_message_persisted":
      case "turn_started":
      case "session_connection":
        return;
      default:
        unclassifiedEvent(custom);
    }
  }

  /** Snapshot only the affected call before a queued write. */
  toolResult(id: string): AccumulatedToolResult | undefined {
    const call = this.calls.get(id);
    return call && snapshotToolResult(call);
  }

  /** The map keeps the order of the first START for each call. */
  toolResults(): AccumulatedToolResult[] {
    return Array.from(this.calls.values(), snapshotToolResult);
  }

  /** The turn's reasoning bursts in stream order, each positioned by `offset`.
   *  Empty (whitespace-only) bursts are dropped. Returns [] for a turn with no
   *  reasoning — the writer then persists nothing to `reasoning_segments`. */
  reasoningSegments(): ReasoningSegment[] {
    return this.reasoningSegmentList
      .map((segment) => ({ offset: segment.offset, text: segment.text.trim() }))
      .filter((segment) => segment.text.length > 0);
  }
}
