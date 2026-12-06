import { EventEmitter } from "node:events";
import { test, expect, vi } from "vitest";
import { EventType, verifyEvents, type BaseEvent } from "@ag-ui/client";
import { firstValueFrom, from as rxFrom, toArray } from "rxjs";

import { Readable } from "node:stream";
import { AsyncQueue } from "../lib/async-queue.js";
import { gifBytes, pngBytes } from "../test-helpers/image-fixtures.js";
import { streamAssistantReplyAGUI, type StreamAssistantReplyAGUIInput } from "./sse-stream-writer-agui.js";
import { AGUI_INTERRUPTED_RESULT } from "./deep-agents/agui-events.js";
import { SSE_DRAIN_DEADLINE_MS } from "./sse-writer.js";
import { TurnEventLog } from "./turn-event-log.js";

// ---------------------------------------------------------------------------
// Minimal fakes — the writer only touches reply.raw, messages.{create,
// updateContent}, toolContexts.create, and runtimeAdapter.{createSession,
// runMessageAGUI}. Everything else on those types is unused here.
// ---------------------------------------------------------------------------

function makeRawResponse() {
  let writableEnded = false;
  const writes: string[] = [];
  return {
    writes,
    raw: {
      write(chunk: string) {
        writes.push(chunk);
        return true;
      },
      once() {},
      on() {},
      end() {
        writableEnded = true;
      },
      get writableEnded() {
        return writableEnded;
      },
      destroyed: false
    }
  };
}

function makeMessages() {
  const contentLog: Array<{ status: string; content: string }> = [];
  const streamingLog: Array<{
    reasoningContent?: string;
    reasoningSegments?: Array<{ offset: number; text: string }>;
    planContent?: string;
  }> = [];
  const toolResultLog: Array<Record<string, unknown>> = [];
  const noticeLog: unknown[][] = [];
  return {
    contentLog,
    streamingLog,
    toolResultLog,
    noticeLog,
    async create() {
      return { messageId: "msg-assistant", id: 42 };
    },
    async updateContent(_tid: string, messageId: string, _uid: string, status: string, content: string) {
      contentLog.push({ status, content });
      // The store returns the updated row, or null when no scoped row matched.
      return { messageId, status, content };
    },
    async updateStreamingContent(
      _tid: string,
      _mid: string,
      _uid: string,
      content: {
        reasoningContent?: string;
        reasoningSegments?: Array<{ offset: number; text: string }>;
        planContent?: string;
      }
    ) {
      streamingLog.push(content);
    },
    async upsertToolResult(input: Record<string, unknown>) {
      toolResultLog.push(input);
      return input;
    },
    async setRuntimeNotices(_tid: string, _mid: string, _uid: string, notices: unknown[]) {
      noticeLog.push([...notices]);
    }
  };
}

function makeToolContexts() {
  return {
    async create() {
      return { toolContextId: "ctx-1" };
    }
  };
}

function makeAdapter(events: BaseEvent[], runInputs: Array<{ turnContext?: string }>) {
  return {
    async createSession() {
      return { sessionId: "session-1", runtimeId: "runtime-1", runtimePolicy: { id: "default" } };
    },
    async *runMessageAGUI(_session: unknown, input: { turnContext?: string }) {
      runInputs.push(input);
      for (const event of events) yield event;
    }
  };
}

function runInput(events: BaseEvent[], extra: Partial<StreamAssistantReplyAGUIInput> = {}) {
  const reply = makeRawResponse();
  const messages = makeMessages();
  const runInputs: Array<{ turnContext?: string }> = [];
  const input = {
    reply: reply as unknown,
    messages,
    toolContexts: makeToolContexts(),
    runtimeAdapter: makeAdapter(events, runInputs),
    tenantId: "tenant-1",
    sessionId: "session-1",
    userId: "user-1",
    modelName: "zai/glm-4.7",
    prompt: "hi",
    ...extra
  } as unknown as StreamAssistantReplyAGUIInput;
  return { input, messages, reply, runInputs };
}

test("interactive tool context keeps the server source used to start its turn", async () => {
  const captured: { metadata?: Record<string, unknown> } = {};
  const { input } = runInput([
    { type: EventType.RUN_STARTED, threadId: "session-1", runId: "run-1" },
    { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "run-1" }
  ] as BaseEvent[]);
  input.runtimeAdapter.createSession = async () => ({ sessionId: "session-1", runtimeId: "runtime-1",
    runtimePolicy: { id: "default" } as never,
    mcpServerSources: [{ id: "docs", hash: "original-hash", credentialVersion: 1 }],
    integrationAccounts: { github: "gh-1" } });
  input.toolContexts.create = async (value) => {
    captured.metadata = value.metadata;
    return { toolContextId: "ctx-1" } as never;
  };
  await streamAssistantReplyAGUI(input);
  expect(captured.metadata?.mcpServerSources).toEqual([{ id: "docs", hash: "original-hash", credentialVersion: 1 }]);
  // The gateway compares a later tool call's account with this record.
  expect(captured.metadata?.integrationAccounts).toEqual({ github: "gh-1" });
});

test("a project turn saves its project tool context before the runtime lists tools", async () => {
  // The graph lists gateway tools when the run starts, and the gateway hides
  // project tools unless the latest tool context carries projectContext.
  const order: string[] = [];
  const snapshot = { projectId: "project-1", files: [] };
  const { input } = runInput([
    { type: EventType.RUN_STARTED, threadId: "session-1", runId: "run-1" },
    { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "run-1" }
  ] as BaseEvent[], {
    projectId: "project-1",
    projectAgentFileMode: "create-only",
    projectFileSnapshot: snapshot as never
  });
  input.toolContexts.create = async (value) => {
    order.push(`context:${JSON.stringify(value.metadata?.projectContext)}`);
    return { toolContextId: "ctx-1" } as never;
  };
  const runMessage = input.runtimeAdapter.runMessageAGUI.bind(input.runtimeAdapter);
  input.runtimeAdapter.runMessageAGUI = (session, runArgs) => {
    order.push("run");
    return runMessage(session, runArgs);
  };

  await streamAssistantReplyAGUI(input);

  expect(order).toEqual([
    `context:${JSON.stringify({ projectId: "project-1", agentFileMode: "create-only", snapshot })}`,
    "run"
  ]);
});

test("publishes an MCP App event only after its result is saved", async () => {
  const eventLog = new TurnEventLog();
  const order: string[] = [];
  eventLog.subscribe(0, (entry) => {
    if (entry?.event.type === EventType.CUSTOM && entry.event.name === "tool_mcp_app") order.push("event");
  });
  const app = { resourceUri: "ui://quote-picker/app.html", result: { content: [{ type: "text", text: "Quotes" }] } };
  const events = [
    { type: EventType.RUN_STARTED, threadId: "session-1", runId: "run-1" },
    { type: EventType.TOOL_CALL_START, toolCallId: "call-1", toolCallName: "show_quote_picker" },
    { type: EventType.CUSTOM, name: "tool_meta", value: { toolCallId: "call-1", kind: "mcp", server: "quote-server" } },
    { type: EventType.TOOL_CALL_RESULT, toolCallId: "call-1", content: "Quotes" },
    { type: EventType.CUSTOM, name: "tool_mcp_app", value: { toolCallId: "call-1", app } },
    { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "run-1" }
  ] as BaseEvent[];
  const { input, messages } = runInput(events, { eventLog });
  messages.upsertToolResult = async (value) => {
    order.push("saved");
    return value;
  };
  await streamAssistantReplyAGUI(input);
  expect(order.at(-1)).toBe("event");
  expect(order.indexOf("saved")).toBeLessThan(order.indexOf("event"));

  const suppressed = runInput(events, { eventLog: new TurnEventLog(), logger: { warn: vi.fn() } as never });
  suppressed.messages.upsertToolResult = async (value) => ({ ...value, mcpApp: undefined });
  await streamAssistantReplyAGUI(suppressed.input);
  expect(suppressed.reply.writes.join("")).not.toContain("tool_mcp_app");
  expect(suppressed.input.logger?.warn).toHaveBeenCalledWith(
    expect.objectContaining({ toolCallId: "call-1" }),
    "MCP App result was not saved; suppressing the live app"
  );
});

test("a retired tool_ui_resources event from an older runtime causes no extra write", async () => {
  const toolEvents = [
    { type: EventType.RUN_STARTED, threadId: "session-1", runId: "run-1" },
    { type: EventType.TOOL_CALL_START, toolCallId: "call-1", toolCallName: "legacy_widget" },
    { type: EventType.TOOL_CALL_RESULT, toolCallId: "call-1", content: "[Embedded resource not displayed: ui://card (text/html)]" }
  ] as BaseEvent[];
  const finish = { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "run-1" } as BaseEvent;
  const legacy = { type: EventType.CUSTOM, name: "tool_ui_resources",
    value: { toolCallId: "call-1", uiResources: [{ uri: "ui://card", mimeType: "text/html", text: "<b>legacy-html</b>" }] } } as BaseEvent;

  const baseline = runInput([...toolEvents, finish]);
  await streamAssistantReplyAGUI(baseline.input);
  const withLegacy = runInput([...toolEvents, legacy, finish]);
  await streamAssistantReplyAGUI(withLegacy.input);

  expect(withLegacy.messages.toolResultLog).toEqual(baseline.messages.toolResultLog);
  expect(JSON.stringify(withLegacy.messages.toolResultLog)).not.toContain("legacy-html");
  expect(withLegacy.messages.contentLog.at(-1)?.status).toBe("completed");
});

test("persists a completed turn with the streamed assistant text", async () => {
  const { input, messages } = runInput([
    { type: EventType.TEXT_MESSAGE_START, messageId: "m", role: "assistant" } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "hello" } as BaseEvent,
    { type: EventType.RUN_FINISHED, threadId: "t", runId: "r" } as BaseEvent
  ]);

  await streamAssistantReplyAGUI(input);

  expect(messages.contentLog.at(-1)).toEqual({ status: "completed", content: "hello" });
});

test("a closed stream still completes the turn and saves its tool result", async () => {
  const eventLog = new TurnEventLog();
  const received: BaseEvent[] = [];
  eventLog.subscribe(0, (entry) => { if (entry) received.push(entry.event); });
  const { input, messages, reply } = runInput([
    { type: EventType.RUN_STARTED, threadId: "session-1", runId: "run-1" } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_START, messageId: "m", role: "assistant" } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "done" } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_END, messageId: "m" } as BaseEvent,
    { type: EventType.TOOL_CALL_START, toolCallId: "tool-1", toolCallName: "execute" } as BaseEvent,
    { type: EventType.TOOL_CALL_RESULT, toolCallId: "tool-1", content: "ok" } as BaseEvent,
    { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "run-1" } as BaseEvent
  ], { eventLog });
  reply.raw.destroyed = true;

  await streamAssistantReplyAGUI(input);

  expect(messages.contentLog.at(-1)).toEqual({ status: "completed", content: "done" });
  expect(messages.toolResultLog.at(-1)).toMatchObject({ toolResultId: "tool-1", status: "completed", output: "ok" });
  expect(reply.writes).toEqual([]);
  expect(received.map((event) => event.type)).toEqual([
    EventType.RUN_STARTED,
    EventType.CUSTOM,
    EventType.TEXT_MESSAGE_START,
    EventType.TEXT_MESSAGE_CONTENT,
    EventType.TEXT_MESSAGE_END,
    EventType.TOOL_CALL_START,
    EventType.TOOL_CALL_RESULT,
    EventType.RUN_FINISHED
  ]);
  expect(eventLog.subscribe(0, () => undefined)).toBeNull();
});

/** A connected socket that accepts the first frames and then never drains. */
class StalledResponse extends EventEmitter {
  readonly writes: string[] = [];
  writableEnded = false;
  destroyed = false;
  destroyCalls = 0;
  private wrote!: () => void;
  readonly firstWrite = new Promise<void>((resolve) => { this.wrote = resolve; });

  write(chunk: string): boolean {
    this.writes.push(chunk);
    this.wrote();
    return false;
  }

  end(): void {
    this.writableEnded = true;
  }

  destroy(): void {
    this.destroyCalls += 1;
    this.destroyed = true;
    process.nextTick(() => this.emit("close"));
  }
}

test("a client that stops reading cannot hold the turn past the drain deadline", async () => {
  vi.useFakeTimers();
  // As in DeepAgentsRuntimeAdapter: the graph pushes into an unbounded queue
  // without waiting for the consumer. Usage is saved before the terminal event
  // is yielded, and runtime cleanup runs when the consumer finishes the stream.
  const queue = new AsyncQueue<BaseEvent>();
  const usageFlushes = vi.fn();
  let runtimeCleanedUp = false;
  let pending: Promise<void> | undefined;
  try {
    const raw = new StalledResponse();
    const eventLog = new TurnEventLog();
    const replayed: BaseEvent[] = [];
    eventLog.subscribe(0, (entry) => { if (entry) replayed.push(entry.event); });
    const cancel = new AbortController();
    const onTurnSettled = vi.fn(async () => undefined);
    const interruptTurn = vi.fn();
    const { input, messages } = runInput([], {
      eventLog,
      cancelSignal: cancel.signal,
      onTurnSettled,
      runtimeAdapter: {
        async createSession() {
          return { sessionId: "session-1", runtimeId: "runtime-1", runtimePolicy: { id: "default" } };
        },
        async *runMessageAGUI() {
          try {
            for await (const event of queue) {
              if (event.type === EventType.RUN_FINISHED) usageFlushes();
              yield event;
            }
          } finally {
            runtimeCleanedUp = true;
          }
        },
        interruptTurn
      } as unknown as StreamAssistantReplyAGUIInput["runtimeAdapter"]
    });
    input.reply = { raw } as unknown as StreamAssistantReplyAGUIInput["reply"];

    queue.push({ type: EventType.RUN_STARTED, threadId: "session-1", runId: "run-1" } as BaseEvent);
    pending = streamAssistantReplyAGUI(input);
    // The first frame fills the socket buffer. The consumer now waits for drain.
    await raw.firstWrite;
    // The graph keeps producing text, a tool result, and the terminal event.
    for (const event of [
      { type: EventType.TEXT_MESSAGE_START, messageId: "m", role: "assistant" },
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "Hello" },
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: " world" },
      { type: EventType.TEXT_MESSAGE_END, messageId: "m" },
      { type: EventType.TOOL_CALL_START, toolCallId: "tool-1", toolCallName: "execute" },
      { type: EventType.TOOL_CALL_RESULT, toolCallId: "tool-1", content: "ok" },
      { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "run-1" }
    ] as BaseEvent[]) {
      expect(queue.push(event)).toBe(true);
    }
    queue.end();

    await vi.advanceTimersByTimeAsync(SSE_DRAIN_DEADLINE_MS - 1);
    // Still blocked. The heartbeat joined the same drain wait.
    expect(raw.writes).toEqual([
      expect.stringContaining('"type":"RUN_STARTED"'),
      ": keep-alive\n\n"
    ]);
    expect(raw.listenerCount("drain")).toBe(1);
    expect(raw.destroyCalls).toBe(0);
    expect(messages.contentLog.some((entry) => entry.status === "completed")).toBe(false);
    expect(usageFlushes).not.toHaveBeenCalled();
    expect(onTurnSettled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await pending;

    // The deadline closed only the wire. No frame reached it afterwards.
    expect(raw.destroyCalls).toBe(1);
    expect(raw.listenerCount("drain")).toBe(0);
    expect(raw.writes).toHaveLength(2);
    // The consumer read every produced event into the transcript and replay.
    expect(messages.contentLog.at(-1)).toEqual({ status: "completed", content: "Hello world" });
    expect(messages.toolResultLog.at(-1)).toMatchObject({ toolResultId: "tool-1", status: "completed", output: "ok" });
    // The replay log groups text deltas by word, so compare the text itself.
    const replayedText = replayed
      .filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
      .map((event) => (event as unknown as { delta: string }).delta)
      .join("");
    expect(replayedText).toBe("Hello world");
    expect(replayed.map((event) => event.type).filter((type) => type !== EventType.TEXT_MESSAGE_CONTENT)).toEqual([
      EventType.RUN_STARTED,
      EventType.CUSTOM,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_END,
      EventType.TOOL_CALL_START,
      EventType.TOOL_CALL_RESULT,
      EventType.RUN_FINISHED
    ]);
    expect(eventLog.subscribe(0, () => undefined)).toBeNull();
    expect(usageFlushes).toHaveBeenCalledOnce();
    expect(runtimeCleanedUp).toBe(true);
    expect(onTurnSettled).toHaveBeenCalledOnce();
    // The turn was not stopped.
    expect(cancel.signal.aborted).toBe(false);
    expect(interruptTurn).not.toHaveBeenCalled();
  } finally {
    queue.end();
    // Settle cleanup without replacing an earlier assertion failure.
    await Promise.allSettled([pending]);
    vi.useRealTimers();
  }
});

test("replay includes the saved user prompt before the assistant reply", async () => {
  const eventLog = new TurnEventLog();
  const received: BaseEvent[] = [];
  eventLog.subscribe(0, (entry) => { if (entry) received.push(entry.event); });
  const { input } = runInput([
    { type: EventType.RUN_STARTED, threadId: "session-1", runId: "run-1" } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_START, messageId: "answer", role: "assistant" } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "answer", delta: "Hello" } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_END, messageId: "answer" } as BaseEvent,
    { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "run-1" } as BaseEvent
  ], { eventLog, persistedUserMessage: { messageId: "question", text: "What happened?" } });

  await streamAssistantReplyAGUI(input);

  expect(received[0]?.type).toBe(EventType.RUN_STARTED);
  const promptIndex = received.findIndex((event) => event.type === EventType.CUSTOM && event.name === "user_message_persisted");
  const replyIndex = received.findIndex((event) => event.type === EventType.TEXT_MESSAGE_START);
  expect(promptIndex).toBeGreaterThan(0);
  expect(promptIndex).toBeLessThan(replyIndex);
  expect(received[promptIndex]).toMatchObject({
    name: "user_message_persisted", value: { messageId: "question", text: "What happened?" }
  });
});

test("a pending Redis mirror does not block the local stream", async () => {
  const eventLog = new TurnEventLog();
  eventLog.setMirror(() => new Promise<void>(() => undefined));
  const { input, messages, reply } = runInput([
    { type: EventType.RUN_STARTED, threadId: "session-1", runId: "run-1" } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_START, messageId: "answer", role: "assistant" } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "answer", delta: "Ready" } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_END, messageId: "answer" } as BaseEvent,
    { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "run-1" } as BaseEvent
  ], { eventLog });
  await streamAssistantReplyAGUI(input);
  expect(messages.contentLog.at(-1)).toEqual({ status: "completed", content: "Ready" });
  expect(reply.writes.join("")).toContain('"type":"RUN_FINISHED"');
});

test("Stop during runtime setup ends the saved turn before the graph starts", async () => {
  const cancel = new AbortController();
  const { input, messages } = runInput([], { cancelSignal: cancel.signal });
  let releaseSetup!: () => void;
  let setupEntered!: () => void;
  const setupGate = new Promise<void>((resolve) => { releaseSetup = resolve; });
  const entered = new Promise<void>((resolve) => { setupEntered = resolve; });
  const runMessageAGUI = vi.fn(async function* () { yield { type: EventType.RUN_FINISHED } as BaseEvent; });
  input.runtimeAdapter = {
    async createSession() {
      setupEntered();
      await setupGate;
      return { sessionId: "session-1", runtimeId: "runtime-1", runtimePolicy: { id: "default" } } as never;
    },
    runMessageAGUI
  } as StreamAssistantReplyAGUIInput["runtimeAdapter"];

  const pending = streamAssistantReplyAGUI(input);
  await entered;
  cancel.abort();
  releaseSetup();
  await pending;

  expect(runMessageAGUI).not.toHaveBeenCalled();
  expect(messages.contentLog.at(-1)).toEqual({ status: "interrupted", content: "" });
});

test("slow progress writes do not hold the live stream", async () => {
  const { input, reply, messages } = runInput([
    { type: EventType.STATE_DELTA, delta: [{ op: "add", path: "/plan", value: "working" }] } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "hello" } as BaseEvent,
    { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "run-1" } as BaseEvent
  ]);
  let releaseWrite!: () => void;
  const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
  messages.updateStreamingContent = async () => { await writeGate; };

  const pending = streamAssistantReplyAGUI(input);
  await vi.waitFor(() => expect(reply.writes.some((frame) => frame.includes('"delta":"hello"'))).toBe(true));
  releaseWrite();
  await pending;
  expect(messages.contentLog.at(-1)?.status).toBe("completed");
});

test("a state delta without a plan does not write an empty plan", async () => {
  const { input, messages } = runInput([
    { type: EventType.STATE_DELTA, delta: [{ op: "add", path: "/other", value: true }] } as BaseEvent,
    { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "run-1" } as BaseEvent
  ]);
  await streamAssistantReplyAGUI(input);
  expect(messages.streamingLog).toEqual([]);
});

// No tool reported a failure, so the call keeps in_progress and history shows it as interrupted.
test("keeps a tool left open by a terminal turn in progress, not failed", async () => {
  const { input, messages } = runInput([
    { type: EventType.TOOL_CALL_START, toolCallId: "tool-1", toolCallName: "execute" } as BaseEvent,
    { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "run-1" } as BaseEvent
  ]);
  await streamAssistantReplyAGUI(input);
  expect(messages.toolResultLog.at(-1)).toMatchObject({ toolResultId: "tool-1", status: "in_progress" });
});

test("saves the plan, tool result, and notice before the turn ends", async () => {
  const { input, messages } = runInput([]);
  input.runtimeAdapter = {
    async createSession() {
      return { sessionId: "session-1", runtimeId: "runtime-1", runtimePolicy: { id: "default" } } as never;
    },
    async *runMessageAGUI() {
      yield { type: EventType.STATE_DELTA, delta: [{ op: "add", path: "/plan", value: "working" }] } as BaseEvent;
      await vi.waitFor(() => expect(messages.streamingLog.at(-1)).toEqual({ planContent: "working" }));
      yield { type: EventType.TOOL_CALL_START, toolCallId: "tool-1", toolCallName: "execute" } as BaseEvent;
      yield { type: EventType.TOOL_CALL_RESULT, toolCallId: "tool-1", content: "ok" } as BaseEvent;
      await vi.waitFor(() => expect(messages.toolResultLog.at(-1)).toMatchObject({ toolResultId: "tool-1", output: "ok" }));
      yield { type: EventType.CUSTOM, name: "runtime_notice", value: {
        noticeId: "notice-1", level: "warning", title: "Approval expired",
        message: "No answer", createdAt: new Date().toISOString()
      } } as BaseEvent;
      await vi.waitFor(() => expect(messages.noticeLog.at(-1)).toHaveLength(1));
      yield { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "run-1" } as BaseEvent;
    }
  } as StreamAssistantReplyAGUIInput["runtimeAdapter"];

  await streamAssistantReplyAGUI(input);
  expect(messages.contentLog.at(-1)?.status).toBe("completed");
});

test("persists a RUN_ERROR turn as error with the failure message", async () => {
  const { input, messages } = runInput([
    { type: EventType.TEXT_MESSAGE_START, messageId: "m", role: "assistant" } as BaseEvent,
    { type: EventType.RUN_ERROR, message: "provider exploded" } as BaseEvent
  ]);

  await streamAssistantReplyAGUI(input);

  // The adapter yields RUN_ERROR (it does NOT throw), so status must come from
  // the event stream — not the writer's catch. Empty partial text falls back to
  // the failure message.
  expect(messages.contentLog.at(-1)).toEqual({ status: "error", content: "provider exploded" });
});

test("persists a stop-button turn as interrupted with the partial text preserved", async () => {
  // The stop button aborts the turn; the adapter closes the stream with a
  // RUN_FINISHED carrying the private AGUI_INTERRUPTED_RESULT marker. The writer
  // must map that to a persisted 'interrupted' row (NOT 'completed') and keep
  // whatever text streamed before the stop.
  const { input, messages } = runInput([
    { type: EventType.TEXT_MESSAGE_START, messageId: "m", role: "assistant" } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "partial thou" } as BaseEvent,
    { type: EventType.RUN_FINISHED, threadId: "t", runId: "r", result: AGUI_INTERRUPTED_RESULT } as BaseEvent
  ]);

  await streamAssistantReplyAGUI(input);

  expect(messages.contentLog.at(-1)).toEqual({ status: "interrupted", content: "partial thou" });
});

test.each([
  { error: Object.assign(new Error("Session ownership mismatch"), { statusCode: 403 }),
    expected: "Session ownership mismatch" },
  { error: new Error("private setup details"), expected: "The assistant run failed." }
])("handles runtime setup failure without exposing internals: $expected", async ({ error, expected }) => {
  const { input, messages, reply, runInputs } = runInput([]);
  input.runtimeAdapter.createSession = async () => { throw error; };

  await streamAssistantReplyAGUI(input);

  const events = reply.writes.flatMap((chunk) => chunk.split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as BaseEvent));
  expect(events.at(-1)).toMatchObject({ type: EventType.RUN_ERROR, message: expected });
  expect(messages.contentLog.at(-1)).toEqual({ status: "error", content: expected });
  expect(runInputs).toHaveLength(0);
  expect(reply.raw.writableEnded).toBe(true);
});

test("threads selected artifacts into the tool context and an onBeforeTurn hook", async () => {
  let capturedMetadata: unknown;
  let capturedRunInput: { onBeforeTurn?: unknown; userInputs?: unknown } | undefined;

  const reply = makeRawResponse();
  const messages = makeMessages();
  const input = {
    reply: reply as unknown,
    messages,
    toolContexts: {
      async create(args: { metadata: unknown }) {
        capturedMetadata = args.metadata;
        return { toolContextId: "ctx-1" };
      }
    },
    runtimeAdapter: {
      async createSession() {
        return { sessionId: "session-1", runtimeId: "runtime-1", runtimePolicy: { id: "default" } };
      },
      async writeRuntimeFile() {
        return "/home/user/workspace/session-1/artifacts/a1.txt";
      },
      async *runMessageAGUI(
        _session: unknown,
        runInput: { onBeforeTurn?: (signal: AbortSignal) => Promise<void> }
      ) {
        // The onBeforeTurn hook (artifact sync + prompt build) is threaded so the
        // adapter runs it after the slot is reserved; its internals are covered
        // by turn-input-builder / SSE-path tests, so we only assert the wiring.
        capturedRunInput = runInput;
        yield { type: EventType.RUN_FINISHED, threadId: "t", runId: "r" } as BaseEvent;
      }
    },
    tenantId: "tenant-1",
    sessionId: "session-1",
    userId: "user-1",
    modelName: "zai/glm-4.7",
    prompt: "summarize the file",
    selectedArtifactIds: ["a1"],
    scopedArtifacts: [
      { artifactId: "a1", artifactName: "a1.txt", status: "ready", mimeType: "text/plain" }
    ],
    artifactProcessor: { async ensureRendered() { return undefined; } },
    storage: {}
  } as unknown as StreamAssistantReplyAGUIInput;

  await streamAssistantReplyAGUI(input);

  expect((capturedMetadata as { selectedArtifactIds: string[] }).selectedArtifactIds).toEqual(["a1"]);
  expect(typeof capturedRunInput?.onBeforeTurn).toBe("function");
});

test("persists reasoning, plan, and tool results so a reload renders the full turn", async () => {
  const { input, messages } = runInput([
    { type: EventType.REASONING_MESSAGE_START, messageId: "r", role: "reasoning" } as BaseEvent,
    { type: EventType.REASONING_MESSAGE_CONTENT, messageId: "r", delta: "let me think" } as BaseEvent,
    { type: EventType.REASONING_MESSAGE_END, messageId: "r" } as BaseEvent,
    { type: EventType.STATE_DELTA, delta: [{ op: "add", path: "/plan", value: "1. do it" }] } as BaseEvent,
    { type: EventType.TOOL_CALL_START, toolCallId: "c1", toolCallName: "execute" } as BaseEvent,
    { type: EventType.TOOL_CALL_ARGS, toolCallId: "c1", delta: '{"cmd":"ls"}' } as BaseEvent,
    { type: EventType.TOOL_CALL_END, toolCallId: "c1" } as BaseEvent,
    { type: EventType.CUSTOM, name: "tool_meta", value: { toolCallId: "c1", kind: "command", command: "ls" } } as BaseEvent,
    { type: EventType.TOOL_CALL_RESULT, toolCallId: "c1", content: "file.txt" } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_START, messageId: "m", role: "assistant" } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "done" } as BaseEvent,
    { type: EventType.RUN_FINISHED, threadId: "t", runId: "r" } as BaseEvent
  ]);

  await streamAssistantReplyAGUI(input);

  expect(messages.contentLog.at(-1)).toEqual({ status: "completed", content: "done" });
  // Reasoning is persisted both as the flat fallback and as positioned segments
  // (this burst arrives before any assistant text, so offset 0).
  expect(messages.streamingLog).toEqual([
    { planContent: "1. do it" },
    { reasoningContent: "let me think", reasoningSegments: [{ offset: 0, text: "let me think" }] }
  ]);
  expect(messages.toolResultLog.at(-1)).toMatchObject({
    messageId: "msg-assistant",
    sessionId: "session-1",
    toolResultId: "c1",
    kind: "command",
    toolName: "execute",
    input: '{"cmd":"ls"}',
    output: "file.txt",
    command: "ls"
  });
});

test("remaps tool + reasoning offsets to redacted positions when the narration holds a secret (F6)", async () => {
  // Assistant narration quotes a GitHub token, then interleaves a reasoning burst
  // and a tool call. updateContent stores redactSecrets(text) (40-char token →
  // 10-char [REDACTED], −30 chars), so offsets captured against the RAW text must
  // be remapped to the redacted positions or reload slices the shortened content
  // at stale offsets.
  const token = "ghp_" + "A".repeat(36); // 40 chars
  // The first text chunk ends just past the token: "token is " (9) + token (40)
  // + space (1) = 50 raw chars.
  const firstChunk = "token is " + token + " "; // raw offset 50 after this
  const secondChunk = "then run"; // streamed after the reasoning burst opens

  const { input, messages } = runInput([
    { type: EventType.TEXT_MESSAGE_START, messageId: "m", role: "assistant" } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: firstChunk } as BaseEvent,
    // Reasoning opens at raw offset 50 (= firstChunk.length) → redacted "token is
    // [REDACTED] ".length = 20.
    { type: EventType.REASONING_MESSAGE_START, messageId: "r", role: "reasoning" } as BaseEvent,
    { type: EventType.REASONING_MESSAGE_CONTENT, messageId: "r", delta: "hmm" } as BaseEvent,
    { type: EventType.REASONING_MESSAGE_END, messageId: "r" } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: secondChunk } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_END, messageId: "m" } as BaseEvent,
    // Tool opens at raw offset 58 (= firstChunk+secondChunk) → redacted 28.
    { type: EventType.TOOL_CALL_START, toolCallId: "c1", toolCallName: "execute" } as BaseEvent,
    { type: EventType.TOOL_CALL_ARGS, toolCallId: "c1", delta: "{}" } as BaseEvent,
    { type: EventType.TOOL_CALL_END, toolCallId: "c1" } as BaseEvent,
    { type: EventType.TOOL_CALL_RESULT, toolCallId: "c1", content: "ok" } as BaseEvent,
    { type: EventType.RUN_FINISHED, threadId: "t", runId: "r" } as BaseEvent
  ]);

  await streamAssistantReplyAGUI(input);

  // firstChunk.length = 50 → redacted prefix "token is [REDACTED] ".length = 20.
  // reasoningContent (the flat fallback) rides alongside the positioned segments.
  expect(messages.streamingLog).toEqual([
    { reasoningContent: "hmm", reasoningSegments: [{ offset: 20, text: "hmm" }] }
  ]);
  // (firstChunk+secondChunk).length = 58 → redacted length 28.
  expect(messages.toolResultLog.at(-1)?.textOffset).toBe(28);
});

test("emits a user_message_replaced CUSTOM event when a PII transform replacement is present (F8)", async () => {
  const { input, reply } = runInput(
    [
      { type: EventType.RUN_STARTED, threadId: "t", runId: "r" } as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m", role: "assistant" } as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "ok" } as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m" } as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t", runId: "r" } as BaseEvent
    ],
    { userMessageReplacement: { messageId: "u-1", text: "my card is [REDACTED]", scanRunId: "scan-9" } }
  );

  await streamAssistantReplyAGUI(input);

  const emittedEvents = reply.writes.flatMap((write) =>
    write
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice("data: ".length)) as BaseEvent)
  );
  expect(emittedEvents.slice(0, 2).map((event) => event.type)).toEqual([
    EventType.RUN_STARTED,
    EventType.CUSTOM
  ]);
  await expect(
    firstValueFrom(rxFrom(emittedEvents).pipe(verifyEvents(false), toArray()))
  ).resolves.toHaveLength(emittedEvents.length);

  const frame = emittedEvents.find(
    (event) => event.type === EventType.CUSTOM && event.name === "user_message_replaced"
  );
  expect(frame).toBeTruthy();
  expect(frame?.value).toEqual({ messageId: "u-1", text: "my card is [REDACTED]", scanRunId: "scan-9" });
});

test("emits the PII replacement before RUN_ERROR when setup fails before RUN_STARTED", async () => {
  const { input, reply } = runInput([], {
    userMessageReplacement: { messageId: "u-1", text: "my card is [REDACTED]", scanRunId: "scan-9" },
    runtimeAdapter: {
      async createSession() {
        throw new Error("session build failed");
      },
      async *runMessageAGUI() {}
    } as unknown as StreamAssistantReplyAGUIInput["runtimeAdapter"]
  });

  await streamAssistantReplyAGUI(input);

  const emittedEvents = reply.writes.flatMap((write) =>
    write
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice("data: ".length)) as BaseEvent)
  );
  expect(emittedEvents.map((event) => event.type)).toEqual([
    EventType.RUN_STARTED,
    EventType.CUSTOM,
    EventType.CUSTOM,
    EventType.RUN_ERROR
  ]);
  expect(emittedEvents[2]).toMatchObject({
    name: "user_message_replaced",
    value: { messageId: "u-1", text: "my card is [REDACTED]", scanRunId: "scan-9" }
  });
  await expect(
    firstValueFrom(rxFrom(emittedEvents).pipe(verifyEvents(false), toArray()))
  ).resolves.toHaveLength(emittedEvents.length);
});

test("emits the PII replacement before an adapter RUN_ERROR that precedes RUN_STARTED", async () => {
  const { input, reply, messages } = runInput(
    [{ type: EventType.RUN_ERROR, message: "provider key missing" } as BaseEvent],
    { userMessageReplacement: { messageId: "u-1", text: "email [REDACTED]" } }
  );

  await streamAssistantReplyAGUI(input);

  const emittedEvents = reply.writes.flatMap((write) =>
    write
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice("data: ".length)) as BaseEvent)
  );
  expect(emittedEvents.map((event) => event.type)).toEqual([
    EventType.RUN_STARTED,
    EventType.CUSTOM,
    EventType.CUSTOM,
    EventType.RUN_ERROR
  ]);
  await expect(
    firstValueFrom(rxFrom(emittedEvents).pipe(verifyEvents(false), toArray()))
  ).resolves.toHaveLength(emittedEvents.length);
  expect(messages.contentLog.at(-1)).toEqual({ status: "error", content: "provider key missing" });
});

test("emits NO user_message_replaced event when there is no replacement (F8)", async () => {
  const { input, reply } = runInput([
    { type: EventType.TEXT_MESSAGE_START, messageId: "m", role: "assistant" } as BaseEvent,
    { type: EventType.RUN_FINISHED, threadId: "t", runId: "r" } as BaseEvent
  ]);

  await streamAssistantReplyAGUI(input);

  const hasReplacement = reply.writes.some((w) => w.includes("user_message_replaced"));
  expect(hasReplacement).toBe(false);
});

test.each([
  { turnContext: "scheduled" as const, expected: "scheduled" },
  { turnContext: undefined, expected: "interactive" }
])("forwards the $expected turn context to the runtime adapter", async ({ turnContext, expected }) => {
  const { input, runInputs } = runInput(
    [
      { type: EventType.RUN_STARTED, threadId: "t", runId: "r" } as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t", runId: "r" } as BaseEvent
    ],
    turnContext ? { turnContext } : {}
  );

  await streamAssistantReplyAGUI(input);

  expect(runInputs).toHaveLength(1);
  expect(runInputs[0]?.turnContext).toBe(expected);
});

/** An adapter whose stream pauses between events, so the checkpoint timer runs. */
function makeSlowAdapter(events: BaseEvent[], gapMs: number) {
  return {
    async createSession() {
      return { sessionId: "session-1", runtimeId: "runtime-1", runtimePolicy: { id: "default" } };
    },
    async *runMessageAGUI() {
      for (const event of events) {
        await new Promise((resolve) => setTimeout(resolve, gapMs));
        yield event;
      }
    }
  };
}

function makePausedAdapter(before: BaseEvent[], after: BaseEvent[] = [
  { type: EventType.RUN_FINISHED, threadId: "t", runId: "r" } as BaseEvent
]) {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const paused = new Promise<void>((resolve) => { entered = resolve; });
  return {
    release, paused,
    adapter: {
      async createSession() {
        return { sessionId: "session-1", runtimeId: "runtime-1", runtimePolicy: { id: "default" } };
      },
      async *runMessageAGUI() {
        yield* before;
        entered();
        await gate;
        yield* after;
      }
    } as unknown as StreamAssistantReplyAGUIInput["runtimeAdapter"]
  };
}

test("checkpoints the in-progress assistant text so a killed process leaves partial work", async () => {
  vi.useFakeTimers();
  const stream = makePausedAdapter([
    { type: EventType.TEXT_MESSAGE_START, messageId: "m", role: "assistant" } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "first half " } as BaseEvent
  ], [
    { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "second half" } as BaseEvent,
    { type: EventType.RUN_FINISHED, threadId: "t", runId: "r" } as BaseEvent
  ]);
  let pending: Promise<void> | undefined;
  try {
    const { input, messages } = runInput([], { runtimeAdapter: stream.adapter, streamingPersistIntervalMs: 5 });
    pending = streamAssistantReplyAGUI(input);
    await stream.paused;
    await vi.advanceTimersByTimeAsync(5);
    expect(messages.contentLog).toContainEqual({ status: "streaming", content: "first half " });
    expect(messages.contentLog.some((entry) => entry.status === "completed")).toBe(false);
    stream.release();
    await pending;
    expect(messages.contentLog.at(-1)).toEqual({ status: "completed", content: "first half second half" });
  } finally {
    stream.release();
    // The test body checks rejection; cleanup preserves any earlier failure.
    await Promise.allSettled([pending]);
    vi.useRealTimers();
  }
});

test("keeps checkpointing while the turn emits nothing at all", async () => {
  vi.useFakeTimers();
  const stream = makePausedAdapter([]);
  let pending: Promise<void> | undefined;
  try {
    const { input, messages } = runInput([], { runtimeAdapter: stream.adapter, streamingPersistIntervalMs: 5 });
    pending = streamAssistantReplyAGUI(input);
    await stream.paused;
    await vi.advanceTimersByTimeAsync(5);
    expect(messages.contentLog).toEqual([{ status: "streaming", content: "" }]);
    await vi.advanceTimersByTimeAsync(5);
    expect(messages.contentLog).toEqual([
      { status: "streaming", content: "" }, { status: "streaming", content: "" }
    ]);
    stream.release();
    await pending;
    expect(messages.contentLog.at(-1)?.status).toBe("completed");
  } finally {
    stream.release();
    // The test body checks rejection; cleanup preserves any earlier failure.
    await Promise.allSettled([pending]);
    vi.useRealTimers();
  }
});

test("a failing checkpoint does not end a turn the client is still reading", async () => {
  vi.useFakeTimers();
  const stream = makePausedAdapter([
    { type: EventType.TEXT_MESSAGE_START, messageId: "m", role: "assistant" } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "hello" } as BaseEvent
  ]);
  let pending: Promise<void> | undefined;
  try {
    const { input, messages } = runInput([], { runtimeAdapter: stream.adapter, streamingPersistIntervalMs: 5 });
    let checkpointAttempts = 0;
    const update = messages.updateContent.bind(messages);
    messages.updateContent = async (tid, mid, uid, status, content) => {
      if (status === "streaming") {
        checkpointAttempts += 1;
        throw new Error("connection terminated");
      }
      return update(tid, mid, uid, status, content);
    };
    pending = streamAssistantReplyAGUI(input);
    await stream.paused;
    await vi.advanceTimersByTimeAsync(5);
    expect(checkpointAttempts).toBe(1);
    expect(messages.contentLog).toEqual([]);
    stream.release();
    await pending;
    expect(messages.contentLog.at(-1)).toEqual({ status: "completed", content: "hello" });
  } finally {
    stream.release();
    // The test body checks rejection; cleanup preserves any earlier failure.
    await Promise.allSettled([pending]);
    vi.useRealTimers();
  }
});

test("a slow in-flight checkpoint cannot land after the terminal write", async () => {
  vi.useFakeTimers();
  try {
    // This test guards against one failure. The timer fires, and its "streaming"
    // write is still waiting for the DB when the stream ends. The terminal
    // "completed" write then lands first. Next the checkpoint resolves and flips
    // the row back to "streaming" permanently, because nothing runs after it. This
    // is the stuck-row state that checkpointing exists to prevent.
    const { input, messages } = runInput([], {
      runtimeAdapter: makeSlowAdapter(
        [
          { type: EventType.TEXT_MESSAGE_START, messageId: "m", role: "assistant" } as BaseEvent,
          { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "hello" } as BaseEvent,
          { type: EventType.RUN_FINISHED, threadId: "t", runId: "r" } as BaseEvent
        ],
        12
      ) as unknown as StreamAssistantReplyAGUIInput["runtimeAdapter"],
      streamingPersistIntervalMs: 5
    });
    let slowCheckpoints = 0;
    const realUpdate = messages.updateContent.bind(messages);
    messages.updateContent = async (
      tid: string,
      mid: string,
      uid: string,
      status: string,
      content: string
    ) => {
      // A checkpoint write that outlives the stream it belongs to.
      if (status === "streaming") {
        slowCheckpoints += 1;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      return realUpdate(tid, mid, uid, status, content);
    };

    const finished = streamAssistantReplyAGUI(input);
    await vi.advanceTimersByTimeAsync(36);
    expect(slowCheckpoints).toBeGreaterThan(0);
    expect(messages.contentLog.some((entry) => entry.status === "completed")).toBe(false);
    await vi.advanceTimersByTimeAsync(120);
    await finished;

    // Without this the test would also pass with checkpointing removed entirely —
    // there would simply be no late write to race.
    expect(slowCheckpoints).toBeGreaterThan(0);
    expect(messages.contentLog.at(-1)?.status).toBe("completed");
  } finally {
    vi.useRealTimers();
  }
});


test("a checkpoint that never resolves does not wedge the request", async () => {
  vi.useFakeTimers();
  const stream = makePausedAdapter([
    { type: EventType.TEXT_MESSAGE_START, messageId: "m", role: "assistant" } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "hello" } as BaseEvent
  ]);
  let releaseCheckpoint!: () => void;
  const checkpointGate = new Promise<void>((resolve) => { releaseCheckpoint = resolve; });
  let checkpointWrite: Promise<unknown> | undefined;
  let pending: Promise<void> | undefined;
  try {
    const { input, messages, reply } = runInput([], {
      runtimeAdapter: stream.adapter, streamingPersistIntervalMs: 5, checkpointDrainDeadlineMs: 20
    });
    let stalledCheckpoints = 0;
    const update = messages.updateContent.bind(messages);
    messages.updateContent = async (tid, mid, uid, status, content) => {
      if (status === "streaming") {
        stalledCheckpoints += 1;
        const write = checkpointGate.then(() => update(tid, mid, uid, status, content));
        checkpointWrite = write;
        return write;
      }
      return update(tid, mid, uid, status, content);
    };
    pending = streamAssistantReplyAGUI(input);
    await stream.paused;
    await vi.advanceTimersByTimeAsync(5);
    expect(stalledCheckpoints).toBe(1);
    stream.release();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(19);
    expect(messages.contentLog).toEqual([]);
    expect(reply.raw.writableEnded).toBe(false);
    expect(reply.writes.join("")).not.toContain('"type":"RUN_FINISHED"');
    await vi.advanceTimersByTimeAsync(1);
    expect(messages.contentLog.at(-1)).toEqual({ status: "completed", content: "hello" });
    expect(reply.writes.join("")).toContain('"type":"RUN_FINISHED"');
    // The outer cleanup also bounds its wait for the same stalled write.
    await vi.advanceTimersByTimeAsync(20);
    await pending;
    expect(reply.raw.writableEnded).toBe(true);
  } finally {
    stream.release();
    releaseCheckpoint();
    // Settle cleanup without replacing an earlier assertion failure.
    await Promise.allSettled([pending, checkpointWrite]);
    vi.useRealTimers();
  }
});


test.each([false, true])("streams persisted turn identity before settlement, setup failure=%s", async (setupFailure) => {
  const onTurnCreated = vi.fn();
  const { input, reply, messages } = runInput([
    { type: EventType.RUN_STARTED, threadId: "session-1", runId: "msg-assistant" } as BaseEvent,
    { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "msg-assistant" } as BaseEvent
  ], { onTurnCreated });
  if (setupFailure) input.runtimeAdapter.createSession = async () => { throw new Error("setup failed"); };
  await streamAssistantReplyAGUI(input);
  expect(onTurnCreated).toHaveBeenCalledExactlyOnceWith({ messageId: "msg-assistant", sequence: 42 });
  const events = reply.writes.flatMap((write) => write.split("\n")
    .filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)) as BaseEvent));
  expect(events[0].type).toBe(EventType.RUN_STARTED);
  expect(events[1]).toMatchObject({ type: EventType.CUSTOM, name: "turn_started", value: { messageId: "msg-assistant", sequence: 42 } });
  expect(events.at(-1)?.type).toBe(setupFailure ? EventType.RUN_ERROR : EventType.RUN_FINISHED);
  expect(messages.contentLog.at(-1)?.status).toBe(setupFailure ? "error" : "completed");
  await expect(firstValueFrom(rxFrom(events).pipe(verifyEvents(false), toArray()))).resolves.toHaveLength(events.length);
});

test.each(["completed", "error", "interrupted", "setup-error"] as const)(
  "persists whole-turn timing before the %s terminal event", async (outcome) => {
    const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
    const terminal = outcome === "error"
      ? { type: EventType.RUN_ERROR, message: "failed" }
      : { type: EventType.RUN_FINISHED, threadId: "t", runId: "r", ...(outcome === "interrupted" ? { result: AGUI_INTERRUPTED_RESULT } : {}) };
    const { input } = runInput([], { startedAt: 16_000 });
    const originalCreate = input.runtimeAdapter.createSession;
    input.runtimeAdapter.createSession = async (...args) => {
      if (outcome === "setup-error") throw new Error("setup failed");
      return originalCreate(...args);
    };
    input.runtimeAdapter.runMessageAGUI = async function* () {
      yield { type: EventType.RUN_STARTED, threadId: "t", runId: "r" } as BaseEvent;
      yield { type: EventType.CUSTOM, name: "approval_required", value: {} } as BaseEvent;
      yield terminal as BaseEvent;
      // Adapter cleanup is outside the measured runtime.
      now.mockReturnValue(110_000);
    };
    let persisted = false;
    input.messages.updateContent = vi.fn(async (_tenant, _message, _user, status, _content, duration) => {
      expect(status).toBe(outcome === "setup-error" ? "error" : outcome);
      expect(duration).toBe(84_000);
      persisted = true;
      return { status } as never;
    });
    input.reply.raw.write = ((chunk: string) => {
      if (chunk.includes('"type":"RUN_FINISHED"') || chunk.includes('"type":"RUN_ERROR"')) {
        expect(persisted).toBe(true);
      }
      return true;
    }) as typeof input.reply.raw.write;
    try {
      await streamAssistantReplyAGUI(input);
      expect(persisted).toBe(true);
    } finally {
      now.mockRestore();
    }
  }
);

test.each([false, true])("terminates with one error when final persistence fails, retry fails=%s", async (retryFails) => {
  const onTurnSettled = vi.fn(async () => undefined);
  const { input, reply, messages } = runInput([
    { type: EventType.RUN_STARTED, threadId: "t", runId: "r" } as BaseEvent,
    // The producer opens and closes reasoning; @ag-ui/client 1.0 verifies it.
    { type: EventType.REASONING_MESSAGE_START, messageId: "r", role: "reasoning" } as BaseEvent,
    { type: EventType.REASONING_MESSAGE_CONTENT, messageId: "r", delta: "thinking" } as BaseEvent,
    { type: EventType.REASONING_MESSAGE_END, messageId: "r" } as BaseEvent,
    { type: EventType.RUN_FINISHED, threadId: "t", runId: "r" } as BaseEvent
  ], { onTurnSettled });
  const attemptedStatuses: string[] = [];
  input.messages.updateContent = vi.fn(async (_tenant, _message, _user, status) => {
    attemptedStatuses.push(status);
    if (status === "completed" || retryFails) throw new Error("database unavailable");
    return { status } as never;
  });
  await streamAssistantReplyAGUI(input);
  const events = reply.writes.flatMap((write) => write.split("\n")
    .filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)) as BaseEvent));
  expect(attemptedStatuses).toEqual(["completed", "error"]);
  // Rich parts are skipped once the required write failed, and admission is
  // released exactly once.
  expect(messages.streamingLog).toEqual([]);
  expect(onTurnSettled).toHaveBeenCalledTimes(1);
  expect(events.filter((event) => event.type === EventType.RUN_FINISHED)).toHaveLength(0);
  expect(events.filter((event) => event.type === EventType.RUN_ERROR)).toHaveLength(1);
  expect(events.at(-1)).toMatchObject({ type: EventType.RUN_ERROR });
  expect(reply.raw.writableEnded).toBe(true);
  await expect(firstValueFrom(rxFrom(events).pipe(verifyEvents(false), toArray()))).resolves.toHaveLength(events.length);
});

test("terminates with one error when the final write updates no row", async () => {
  const onTurnSettled = vi.fn(async () => undefined);
  const { input, reply, messages } = runInput([
    { type: EventType.RUN_STARTED, threadId: "t", runId: "r" } as BaseEvent,
    // The producer opens and closes reasoning; @ag-ui/client 1.0 verifies it.
    { type: EventType.REASONING_MESSAGE_START, messageId: "r", role: "reasoning" } as BaseEvent,
    { type: EventType.REASONING_MESSAGE_CONTENT, messageId: "r", delta: "thinking" } as BaseEvent,
    { type: EventType.REASONING_MESSAGE_END, messageId: "r" } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_START, messageId: "m", role: "assistant" } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "done" } as BaseEvent,
    { type: EventType.TEXT_MESSAGE_END, messageId: "m" } as BaseEvent,
    { type: EventType.RUN_FINISHED, threadId: "t", runId: "r" } as BaseEvent
  ], { onTurnSettled });
  const attemptedStatuses: string[] = [];
  // MessageStore.updateContent returns null when no row matched the tenant,
  // message, and user scope.
  input.messages.updateContent = vi.fn(async (_tenant, _message, _user, status) => {
    attemptedStatuses.push(status);
    return null;
  });
  await streamAssistantReplyAGUI(input);
  const events = wireEvents(reply.writes);
  expect(attemptedStatuses).toEqual(["completed", "error"]);
  expect(messages.streamingLog).toEqual([]);
  expect(onTurnSettled).toHaveBeenCalledTimes(1);
  expect(events.filter((event) => event.type === EventType.RUN_FINISHED)).toHaveLength(0);
  expect(events.filter((event) => event.type === EventType.RUN_ERROR)).toHaveLength(1);
  expect(events.at(-1)).toMatchObject({ type: EventType.RUN_ERROR, message: "The assistant run failed." });
  expect(reply.raw.writableEnded).toBe(true);
  await expect(firstValueFrom(rxFrom(events).pipe(verifyEvents(false), toArray()))).resolves.toHaveLength(events.length);
});

test.each(["completed", "interrupted", "error", "setup-error"] as const)(
  "a failed settle callback keeps the %s outcome and its one terminal event",
  async (outcome) => {
    const terminal = {
      completed: { type: EventType.RUN_FINISHED, threadId: "t", runId: "r" },
      interrupted: { type: EventType.RUN_FINISHED, threadId: "t", runId: "r", result: AGUI_INTERRUPTED_RESULT },
      error: { type: EventType.RUN_ERROR, message: "Model overloaded" },
      "setup-error": undefined
    }[outcome];
    const onTurnSettled = vi.fn(async () => {
      throw new Error("admission release failed");
    });
    const logger = { warn: vi.fn(), error: vi.fn() };
    const { input, reply, messages } = runInput([
      { type: EventType.RUN_STARTED, threadId: "t", runId: "r" },
      { type: EventType.TEXT_MESSAGE_START, messageId: "m", role: "assistant" },
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "partial" },
      { type: EventType.TEXT_MESSAGE_END, messageId: "m" },
      ...(terminal ? [terminal] : [])
    ] as BaseEvent[], { onTurnSettled, logger: logger as never });
    if (outcome === "setup-error") {
      input.runtimeAdapter.createSession = async () => {
        throw new Error("setup failed");
      };
    }

    await streamAssistantReplyAGUI(input);

    const savedStatus = outcome === "setup-error" ? "error" : outcome;
    expect(messages.contentLog.map((entry) => entry.status)).toEqual([savedStatus]);
    expect(onTurnSettled).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.objectContaining({ message: "admission release failed" }) }),
      "failed to settle the AG-UI turn"
    );
    // The settle failure is not reported as a runtime failure.
    expect(logger.error.mock.calls.filter(([, message]) => message === "AG-UI runtime turn failed"))
      .toHaveLength(outcome === "setup-error" ? 1 : 0);
    const events = wireEvents(reply.writes);
    const terminals = events.filter((event) =>
      event.type === EventType.RUN_FINISHED || event.type === EventType.RUN_ERROR);
    expect(terminals).toHaveLength(1);
    expect(events.at(-1)).toEqual(terminal ?? { type: EventType.RUN_ERROR, message: "The assistant run failed." });
    expect(reply.raw.writableEnded).toBe(true);
    await expect(firstValueFrom(rxFrom(events).pipe(verifyEvents(false), toArray()))).resolves.toHaveLength(events.length);
  }
);

function wireEvents(writes: string[]): BaseEvent[] {
  return writes.flatMap((write) => write.split("\n")
    .filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)) as BaseEvent));
}

function throwingAdapter(events: BaseEvent[], error: Error, beforeThrow?: () => void) {
  return {
    async createSession() {
      return { sessionId: "session-1", runtimeId: "runtime-1", runtimePolicy: { id: "default" } } as never;
    },
    async *runMessageAGUI() {
      for (const event of events) yield event;
      beforeThrow?.();
      throw error;
    }
  } as StreamAssistantReplyAGUIInput["runtimeAdapter"];
}

const partialTurn = [
  { type: EventType.RUN_STARTED, threadId: "session-1", runId: "run-1" },
  { type: EventType.REASONING_MESSAGE_START, messageId: "r", role: "reasoning" },
  { type: EventType.REASONING_MESSAGE_CONTENT, messageId: "r", delta: "plan it" },
  { type: EventType.REASONING_MESSAGE_END, messageId: "r" },
  { type: EventType.TEXT_MESSAGE_START, messageId: "m", role: "assistant" },
  { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "partial" },
  { type: EventType.TEXT_MESSAGE_END, messageId: "m" },
  { type: EventType.TOOL_CALL_START, toolCallId: "call-1", toolCallName: "execute" }
] as BaseEvent[];

test("a turn that throws mid-stream saves its partial transcript as an error", async () => {
  const { input, messages, reply } = runInput([]);
  input.runtimeAdapter = throwingAdapter(partialTurn, new Error("connect postgres://app:s3cr3t@10.0.4.17"));

  await streamAssistantReplyAGUI(input);

  expect(messages.contentLog.at(-1)).toEqual({ status: "error", content: "partial" });
  expect(messages.streamingLog).toContainEqual({
    reasoningContent: "plan it",
    reasoningSegments: [{ offset: 0, text: "plan it" }]
  });
  // The call never returned, so the writer does not save it as failed. History
  // shows it as interrupted.
  expect(messages.toolResultLog.at(-1)).toMatchObject({ toolResultId: "call-1", status: "in_progress" });
  const events = wireEvents(reply.writes);
  expect(events.at(-1)).toEqual({ type: EventType.RUN_ERROR, message: "The assistant run failed." });
  expect(reply.writes.join("")).not.toContain("s3cr3t");
  await expect(firstValueFrom(rxFrom(events).pipe(verifyEvents(false), toArray()))).resolves.toHaveLength(events.length);
});

test("Stop that ends the stream with a throw keeps the partial transcript as interrupted", async () => {
  const cancel = new AbortController();
  const { input, messages, reply } = runInput([], { cancelSignal: cancel.signal });
  input.runtimeAdapter = throwingAdapter(partialTurn, new Error("aborted"), () => cancel.abort());

  await streamAssistantReplyAGUI(input);

  expect(messages.contentLog.at(-1)).toEqual({ status: "interrupted", content: "partial" });
  // The call never returned and nothing reported a failure: history shows it as interrupted.
  expect(messages.toolResultLog.at(-1)).toMatchObject({ toolResultId: "call-1", status: "in_progress" });
  expect(messages.toolResultLog.map((row) => row.status)).not.toContain("failed");
  expect(wireEvents(reply.writes).at(-1)).toMatchObject({
    type: EventType.RUN_FINISHED,
    result: AGUI_INTERRUPTED_RESULT
  });
});

// One turn that selects a PNG image and a GIF image. The runtime runs the
// artifact step before its first event, as the adapter does.
async function runImageTurn(options: { modelSupportsImageInput?: boolean; failBeforeStart?: boolean }) {
  const stored: Record<string, Buffer> = { "k-png": pngBytes(640, 480), "k-gif": gifBytes(10, 10) };
  const reply = makeRawResponse();
  const messages = makeMessages();
  let userInputs: unknown;
  const input = {
    reply: reply as unknown,
    messages,
    toolContexts: { async create() { return { toolContextId: "ctx-1" }; } },
    runtimeAdapter: {
      async createSession() {
        return { sessionId: "session-1", runtimeId: "runtime-1", runtimePolicy: { id: "default" } };
      },
      async writeRuntimeFile() { return "/workspace/artifacts/file"; },
      async *runMessageAGUI(
        _session: unknown,
        runInput: { onBeforeTurn?: (signal: AbortSignal) => Promise<void>; userInputs?: unknown }
      ) {
        await runInput.onBeforeTurn?.(new AbortController().signal);
        userInputs = runInput.userInputs;
        if (options.failBeforeStart) {
          yield { type: EventType.RUN_ERROR, message: "The assistant run failed." } as BaseEvent;
          return;
        }
        yield { type: EventType.RUN_STARTED, threadId: "session-1", runId: "msg-assistant" } as BaseEvent;
        yield { type: EventType.TEXT_MESSAGE_START, messageId: "m", role: "assistant" } as BaseEvent;
        yield { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta: "done" } as BaseEvent;
        yield { type: EventType.TEXT_MESSAGE_END, messageId: "m" } as BaseEvent;
        yield { type: EventType.RUN_FINISHED, threadId: "session-1", runId: "msg-assistant" } as BaseEvent;
      }
    },
    tenantId: "tenant-1",
    sessionId: "session-1",
    userId: "user-1",
    modelName: "deepagents/claude-haiku-5-5",
    modelSupportsImageInput: options.modelSupportsImageInput,
    prompt: "describe the images",
    selectedArtifactIds: ["a-png", "a-gif"],
    scopedArtifacts: [
      { artifactId: "a-png", artifactName: "chart.png", status: "ready", mimeType: "image/png", storageKey: "k-png", fileSizeBytes: stored["k-png"]!.length },
      { artifactId: "a-gif", artifactName: "loop.gif", status: "ready", mimeType: "image/gif", storageKey: "k-gif", fileSizeBytes: stored["k-gif"]!.length }
    ],
    artifactProcessor: { async extractArtifactText() { return null; } },
    storage: {
      async openReadStream(storageKey: string) {
        return { stream: Readable.from([stored[storageKey]!]), fileSizeBytes: stored[storageKey]!.length };
      }
    },
    ownerSecurityVersion: null
  } as unknown as StreamAssistantReplyAGUIInput;

  await streamAssistantReplyAGUI(input);

  const events = reply.writes.flatMap((chunk) => chunk.split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as BaseEvent & { name?: string; value?: Record<string, unknown> }));
  return { events, messages, userInputs: userInputs as Array<Record<string, unknown>> | undefined, wire: reply.writes.join("") };
}

test("sends a selected image to the runtime as an image input and reports the image it did not send", async () => {
  const { events, messages, userInputs, wire } = await runImageTurn({ modelSupportsImageInput: true });
  const base64 = pngBytes(640, 480).toString("base64");

  expect(userInputs?.map((entry) => entry.type)).toEqual(["text", "image"]);
  expect(userInputs?.[1]).toEqual({ type: "image", name: "chart.png", mimeType: "image/png", data: base64 });

  const notices = events.filter((event) => event.type === EventType.CUSTOM && event.name === "runtime_notice");
  expect(notices).toHaveLength(1);
  expect(notices[0]!.value).toMatchObject({
    noticeId: "turn-images:msg-assistant",
    level: "warning",
    title: "Images not sent to the model",
    message: "The model did not get 1 selected image as image content. \"loop.gif\": the format is not supported (use PNG, JPEG or WebP)."
  });
  // The notice follows the start of the run, and the reply keeps it for a reload.
  const types = events.map((event) => event.type === EventType.CUSTOM ? event.name : event.type);
  expect(types.indexOf("runtime_notice")).toBeGreaterThan(types.indexOf(EventType.RUN_STARTED));
  expect(types.indexOf("runtime_notice")).toBeLessThan(types.indexOf(EventType.TEXT_MESSAGE_START));
  await firstValueFrom(verifyEvents(false)(rxFrom(events as BaseEvent[])).pipe(toArray()));
  expect(messages.noticeLog.at(-1)).toMatchObject([{ noticeId: "turn-images:msg-assistant" }]);
  // The image bytes reach the runtime only: not the client stream, not a saved row.
  expect(wire).not.toContain(base64);
  expect(JSON.stringify([messages.contentLog, messages.streamingLog, messages.noticeLog, messages.toolResultLog])).not.toContain(base64);
});

test.each([
  { label: "a model without image input", modelSupportsImageInput: false },
  { label: "a caller that does not state the model capability", modelSupportsImageInput: undefined }
])("sends no image for $label and tells the user", async ({ modelSupportsImageInput }) => {
  const { events, messages, userInputs } = await runImageTurn({ modelSupportsImageInput });

  expect(userInputs?.map((entry) => entry.type)).toEqual(["text"]);
  expect(String(userInputs?.[0]?.text)).toContain("Images not attached to this message (2). You did not get their content.");
  const notices = events.filter((event) => event.type === EventType.CUSTOM && event.name === "runtime_notice");
  expect(notices).toHaveLength(1);
  expect(notices[0]!.value).toMatchObject({
    title: "Images not sent to the model",
    message: "The selected model does not accept image input, so it did not get 2 selected images as image content: " +
      "\"chart.png\", \"loop.gif\". Select a model that accepts images to send them."
  });
  expect(messages.noticeLog.at(-1)).toHaveLength(1);
});

test("reports the image notice inside a synthetic run when the turn fails before it starts", async () => {
  const { events, messages } = await runImageTurn({ modelSupportsImageInput: false, failBeforeStart: true });

  const types = events.map((event) => event.type === EventType.CUSTOM ? event.name : event.type);
  expect(types[0]).toBe(EventType.RUN_STARTED);
  expect(types.at(-1)).toBe(EventType.RUN_ERROR);
  expect(types.filter((type) => type === "runtime_notice")).toHaveLength(1);
  await firstValueFrom(verifyEvents(false)(rxFrom(events as BaseEvent[])).pipe(toArray()));
  expect(messages.noticeLog.at(-1)).toHaveLength(1);
});
