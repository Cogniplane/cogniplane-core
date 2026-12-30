// A tool call that never returned stays `in_progress`, however the turn ended.
// The interactive writer and the scheduler both finish a turn through `finalize`,
// so both are covered here.

import { EventType, type BaseEvent } from "@ag-ui/client";
import { describe, expect, it } from "vitest";

import {
  approvalExpiredNoticeId,
  CogniplaneCustomEventSchema,
  expiredApprovalIdFromNotice,
  ToolResultSchema
} from "@cogniplane/shared-types";

import { redactSecrets } from "../lib/redact-secrets.js";
import { CUSTOM_EVENT_STORAGE } from "./agui-turn-accumulator.js";
import { toAguiMessages, type HistoryMessage } from "./agui-history.js";
import { interruptedResult } from "./pi-durable/agui-events.js";
import { TurnTranscript, type TurnOutcome, type TurnTranscriptMessages } from "./turn-transcript.js";

const started = (id: string): BaseEvent[] => [
  { type: EventType.TOOL_CALL_START, toolCallId: id, toolCallName: "execute" } as BaseEvent,
  { type: EventType.TOOL_CALL_ARGS, toolCallId: id, delta: '{"command":"sleep 20"}' } as BaseEvent,
  { type: EventType.TOOL_CALL_END, toolCallId: id } as BaseEvent
];
const returned = (id: string, content: string): BaseEvent => ({ type: EventType.TOOL_CALL_RESULT, messageId: `m-${id}`, toolCallId: id, content, role: "tool" } as BaseEvent);
const finish = (result?: unknown): BaseEvent => ({ type: EventType.RUN_FINISHED, threadId: "t", runId: "r", ...(result ? { result } : {}) } as BaseEvent);

async function finalizeTurn(events: BaseEvent[], override?: TurnOutcome) {
  const rows = new Map<string, { status: string; output: string }>();
  const statuses: string[] = [];
  const messages = {
    updateContent: async (_t: string, _m: string, _u: string, status: string) => { statuses.push(status); return {} as never; },
    updateStreamingContent: async () => undefined,
    setRuntimeNotices: async () => undefined,
    upsertToolResult: async (row: { toolResultId: string; status: string; output: string }) => { rows.set(row.toolResultId, row); return row as never; }
  } as unknown as TurnTranscriptMessages;
  const transcript = new TurnTranscript({ messages, tenantId: "t", sessionId: "s", userId: "u", messageId: "a1" });
  for (const event of events) transcript.apply(event, { saveProgress: true });
  await transcript.settleProgress();
  const finalized = await transcript.finalize(override);
  return { rows, statuses, finalized };
}

const historyOf = (rows: Map<string, { status: string; output: string }>, status: HistoryMessage["status"]) =>
  toAguiMessages([{ messageId: "a1", role: "assistant", status, content: "",
    toolResults: [...rows].map(([toolResultId, row]) => ({ toolResultId, toolName: "execute", title: "execute", input: "{}", ...row })) } as HistoryMessage])
    .filter((message) => message.role === "tool");

it("keeps each queued tool snapshot and remaps offsets when text changes", async () => {
  const writes: { toolResultId: string; textOffset: number; input: string; output: string }[] = [];
  const messages = {
    updateContent: async () => ({}),
    upsertToolResult: async (row: typeof writes[number]) => { writes.push(row); return row; }
  } as unknown as TurnTranscriptMessages;
  const transcript = new TurnTranscript({ messages, tenantId: "t", sessionId: "s", userId: "u", messageId: "a" });
  const first = "First. ";
  const next = "Bearer example-value-for-test-only and more. ";
  const text = (delta: string) => ({ type: EventType.TEXT_MESSAGE_CONTENT, delta } as BaseEvent);
  for (const event of [text(first), ...started("a"), text(next), ...started("b"), returned("a", "ok")]) {
    transcript.apply(event, { saveProgress: true });
  }
  await transcript.finalize();
  const secondOffset = redactSecrets(first + next).length;
  expect(secondOffset).not.toBe((first + next).length);
  expect(writes.map((row) => [row.toolResultId, row.textOffset, row.input !== "", row.output])).toEqual([
    ["a", first.length, false, ""], ["a", first.length, true, ""],
    ["b", secondOffset, false, ""], ["b", secondOffset, true, ""],
    ["a", first.length, true, "ok"]
  ]);
});

describe("TurnTranscript tool calls that never returned", () => {
  it("keeps an unfinished call in_progress when the turn stopped, and history shows it as interrupted", async () => {
    const { rows, statuses, finalized } = await finalizeTurn([...started("c1"), finish(interruptedResult())]);

    expect(finalized.outcome).toEqual({ status: "interrupted" });
    expect(statuses).toEqual(["interrupted"]);
    expect(rows.get("c1")?.status).toBe("in_progress");
    expect(historyOf(rows, "interrupted")).toEqual([expect.objectContaining({ toolCallId: "c1", error: "interrupted" })]);
  });

  it("keeps it in_progress for a stop with a backend reason", async () => {
    const { rows, finalized } = await finalizeTurn([...started("c1"), finish(interruptedResult("security_change"))]);

    expect(finalized.outcome).toEqual({ status: "interrupted", reason: "security_change" });
    expect(rows.get("c1")?.status).toBe("in_progress");
  });

  it("keeps it in_progress when the caller reports a stop, as for a thrown turn that was cancelled", async () => {
    const { rows } = await finalizeTurn(started("c1"), { status: "interrupted" });

    expect(rows.get("c1")?.status).toBe("in_progress");
  });

  it("keeps a call that showed and never started, as an approval card of a stopped turn", async () => {
    const { rows } = await finalizeTurn([...started("c1").slice(0, 1), finish(interruptedResult())]);

    expect(rows.get("c1")?.status).toBe("in_progress");
  });

  it("changes only the calls that never returned: a call that returned before the stop keeps its result", async () => {
    const { rows } = await finalizeTurn([...started("done"), returned("done", "ok"), ...started("open"), finish(interruptedResult())]);

    expect(rows.get("done")).toMatchObject({ status: "completed", output: "ok" });
    expect(rows.get("open")?.status).toBe("in_progress");
  });

  it.each<[string, BaseEvent[], TurnOutcome | undefined]>([
    ["a run error event", [...started("c1"), { type: EventType.RUN_ERROR, message: "provider down" } as BaseEvent], undefined],
    ["a thrown turn", started("c1"), { status: "error", message: "The assistant run failed." }],
    ["a completed turn", [...started("c1"), finish()], undefined]
  ])("does not report a failure for an unfinished call after %s: history shows it as interrupted", async (_name, events, override) => {
    const { rows, finalized } = await finalizeTurn(events, override);

    expect(finalized.outcome.status).not.toBe("interrupted");
    expect(rows.get("c1")?.status).toBe("in_progress");
    const status = finalized.outcome.status === "completed" ? "completed" : "error";
    expect(historyOf(rows, status)).toEqual([expect.objectContaining({ toolCallId: "c1", error: "interrupted" })]);
  });

  it("keeps a failure that the tool reported distinct from a call that never returned, after a run error", async () => {
    const failedCall: BaseEvent[] = [...started("reported"), returned("reported", "exit 1"),
      { type: EventType.CUSTOM, name: "tool_status", value: { toolCallId: "reported", toolName: "execute", status: "failed" } } as BaseEvent];
    const { rows } = await finalizeTurn([...failedCall, ...started("open"), { type: EventType.RUN_ERROR, message: "provider down" } as BaseEvent]);

    expect(rows.get("reported")?.status).toBe("failed");
    expect(rows.get("open")?.status).toBe("in_progress");
    expect(historyOf(rows, "error")).toEqual([
      expect.objectContaining({ toolCallId: "reported", error: "failed" }),
      expect.objectContaining({ toolCallId: "open", error: "interrupted" })
    ]);
  });
});

// Issue #121: the transcript and the accumulator read custom events through
// the shared schema and classify each name. These cases feed the events that
// the runtime emits, then read back what a reload gets: the saved tool rows
// (ToolResultSchema, as GET /sessions/:id/messages returns them), the saved
// notices, and the history snapshot.
describe("TurnTranscript custom events round trip", () => {
  const app = {
    resourceUri: "ui://widget/chart",
    readOnly: true,
    input: { series: [1, 2, 3] },
    result: { content: [{ type: "text", text: "drawn" }], structuredContent: { ok: true } }
  };
  const notice = {
    noticeId: approvalExpiredNoticeId("ap-1"), level: "warning", title: "Approval expired",
    message: "The approval request expired.", createdAt: "2026-11-14T00:00:00.000Z"
  };
  const custom = (name: string, value: unknown): BaseEvent => ({ type: EventType.CUSTOM, name, value } as BaseEvent);
  const events: BaseEvent[] = [
    { type: EventType.TEXT_MESSAGE_CONTENT, delta: "Here is the chart." } as BaseEvent,
    ...started("mcp1"),
    custom("tool_meta", { toolCallId: "mcp1", kind: "mcp", server: "charts" }),
    returned("mcp1", "drawn"),
    custom("tool_mcp_app", { toolCallId: "mcp1", app }),
    ...started("cmd1"),
    custom("tool_meta", { toolCallId: "cmd1", kind: "command", command: "rm -rf build" }),
    returned("cmd1", "denied"),
    custom("tool_status", { toolCallId: "cmd1", toolName: "execute", status: "declined", durationMs: 12 }),
    custom("runtime_notice", notice),
    // Transport and other stores: nothing to save here.
    custom("turn_started", { messageId: "a1", sequence: 1 }),
    custom("session_connection", { activeTurn: "none", hasMoreHistory: false }),
    custom("user_message_persisted", { messageId: "u1", text: "draw" }),
    // Malformed or unknown: ignored, never cast into a saved field.
    custom("tool_mcp_app", { toolCallId: "cmd1", app: { resourceUri: "https://evil.example/app" } }),
    custom("tool_status", { toolCallId: "mcp1", status: "exploded" }),
    custom("tool_meta", { toolCallId: "mcp1", server: 42 }),
    custom("runtime_notice", { noticeId: "n-bad", title: "no level" }),
    custom("mcp_server_status", { serverName: "charts", status: "failed" }),
    custom("future_event", { toolCallId: "mcp1" }),
    finish()
  ];

  async function run() {
    const tools = new Map<string, Record<string, unknown>>();
    const notices: unknown[][] = [];
    const messages = {
      updateContent: async () => ({}) as never,
      updateStreamingContent: async () => undefined,
      setRuntimeNotices: async (_t: string, _m: string, _u: string, saved: unknown[]) => { notices.push(saved); },
      upsertToolResult: async (row: Record<string, unknown>) => { tools.set(String(row.toolResultId), row); return row as never; }
    } as unknown as TurnTranscriptMessages;
    const transcript = new TurnTranscript({ messages, tenantId: "t", sessionId: "s", userId: "u", messageId: "a1" });
    for (const event of events) transcript.apply(event, { saveProgress: true });
    await transcript.settleProgress();
    await transcript.finalize();
    return { tools, notices, transcript };
  }

  it("saves the rich parts once, and a reload reads them back", async () => {
    const { tools, notices, transcript } = await run();

    const reloaded = [...tools.values()].map((row) => ToolResultSchema.parse(row));
    expect(reloaded).toEqual([
      expect.objectContaining({ toolResultId: "mcp1", kind: "mcp", server: "charts", status: "completed", mcpApp: app }),
      expect.objectContaining({ toolResultId: "cmd1", kind: "command", command: "rm -rf build", status: "declined", durationMs: 12 })
    ]);
    expect(reloaded[1]).not.toHaveProperty("mcpApp");
    expect(transcript.hasSavedAppCall("mcp1")).toBe(true);
    expect(notices.at(-1)).toEqual([notice]);
    expect(expiredApprovalIdFromNotice(notice.noticeId)).toBe("ap-1");

    const history = toAguiMessages([{
      messageId: "a1", role: "assistant", status: "completed", content: "Here is the chart.",
      toolResults: reloaded
    } as HistoryMessage]);
    expect(history.filter((message) => message.role === "tool").map((message) => message.toolCallId)).toEqual(["mcp1", "cmd1"]);
  });

  it("a replay of the same events on another replica saves the same rows", async () => {
    const first = await run();
    const second = await run();
    expect([...second.tools.values()]).toEqual([...first.tools.values()]);
    expect(second.notices.at(-1)).toEqual(first.notices.at(-1));
  });
});

describe("custom event storage classification", () => {
  it("classifies every event name of the shared schema, and only those", () => {
    const names = CogniplaneCustomEventSchema.options.map((option) => option.shape.name.value).sort();
    expect(Object.keys(CUSTOM_EVENT_STORAGE).sort()).toEqual(names);
  });

  it("keeps the current owners: notices in the transcript, approvals and user messages in their stores", () => {
    expect(CUSTOM_EVENT_STORAGE).toMatchObject({
      runtime_notice: "turn_transcript",
      approval_required: "approval_store",
      user_message_persisted: "message_store",
      turn_started: "transport_only",
      session_connection: "transport_only"
    });
  });
});

describe("TurnTranscript tool batches", () => {
  it("saves each progress transition once per tool, with a barrier at settleProgress", async () => {
    const batches: string[][] = [];
    const messages = {
      updateContent: async () => ({}),
      upsertToolResults: async (rows: Array<{ toolResultId: string; input: string; status: string }>) => {
        batches.push(rows.map((row) => [row.toolResultId, row.input ? "args" : "empty", row.status].join("/")));
      }
    } as unknown as TurnTranscriptMessages;
    const transcript = new TurnTranscript({ messages, tenantId: "t", sessionId: "s", userId: "u", messageId: "a" });
    for (const event of [...started("a"), ...started("b")]) transcript.apply(event, { saveProgress: true });
    await transcript.settleProgress();
    expect(batches).toEqual([
      ["a/empty/in_progress", "b/empty/in_progress"],
      ["a/args/in_progress", "b/args/in_progress"]
    ]);
    for (const id of ["b", "a"]) transcript.apply(returned(id, "ok"), { saveProgress: true });
    await transcript.finalize();
    expect(batches).toHaveLength(3);
    expect(batches[2]).toEqual(["b/args/completed", "a/args/completed"]);
  });

  it("bounds scheduled writes by row count and payload size", async () => {
    const sizes: number[] = [];
    const messages = {
      updateContent: async () => ({}),
      upsertToolResults: async (rows: unknown[]) => { sizes.push(rows.length); },
      upsertToolResult: async (row: unknown) => { sizes.push(1); return row; }
    } as unknown as TurnTranscriptMessages;
    const transcript = new TurnTranscript({ messages, tenantId: "t", sessionId: "s", userId: "u", messageId: "a" });
    for (let index = 0; index < 53; index++) {
      const id = String(index);
      for (const event of started(id)) transcript.apply(event);
      transcript.apply(returned(id, index < 50 ? "ok" : "x".repeat(700_000)));
    }
    await transcript.finalize();
    expect(sizes).toEqual([50, 2, 1]);
  });

  it("isolates a failed batch and retries only unsaved results on finalization", async () => {
    const writes: string[] = [];
    const messages = {
      updateContent: async () => ({}),
      upsertToolResults: async () => { throw new Error("batch failure"); },
      upsertToolResult: async (row: { toolResultId: string }) => {
        writes.push(row.toolResultId);
        if (writes.length === 1) throw new Error("first row failed");
        return row;
      }
    } as unknown as TurnTranscriptMessages;
    const transcript = new TurnTranscript({ messages, tenantId: "t", sessionId: "s", userId: "u", messageId: "a" });
    for (const id of ["a", "b"]) transcript.apply(started(id)[0]!, { saveProgress: true });
    await transcript.settleProgress();
    expect(writes).toEqual(["a", "b"]);
    expect((await transcript.finalize()).persisted).toBe(true);
    expect(writes).toEqual(["a", "b", "a"]);
  });
});
