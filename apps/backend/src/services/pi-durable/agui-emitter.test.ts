import { EventType, type BaseEvent } from "@ag-ui/client";
import { A2UI_VERSION } from "@copilotkit/shared";
import { describe, expect, it } from "vitest";

import { AguiTurnEmitter, formatMcpResultForCardAndModel } from "./agui-emitter.js";

type Event = BaseEvent & Record<string, unknown>;

function emitter(options: Partial<ConstructorParameters<typeof AguiTurnEmitter>[1]> = {}) {
  const events: Event[] = [];
  const emit = new AguiTurnEmitter((event) => events.push(event as Event), {
    mcpToolNames: new Set(["search_docs"]),
    mcpToolServers: new Map([["search_docs", "docs-server"]]),
    ...options
  });
  return { emit, events };
}

const types = (events: Event[]) => events.map((event) => event.type);
const custom = (events: Event[], name: string) =>
  events.filter((event) => event.type === EventType.CUSTOM && event.name === name).map((event) => event.value);
const renderArgs = { target: "chat", operations: [{ version: A2UI_VERSION, createSurface: { surfaceId: "s", components: [{ id: "root", component: "Text", text: "Hi" }] } }] };

describe("AguiTurnEmitter", () => {
  it("opens text and reasoning messages once, and closes them when the other starts or the step ends", () => {
    const { emit, events } = emitter();

    emit.emitTextDelta("");
    emit.emitThinkingDelta("");
    emit.emitThinkingDelta("think");
    emit.emitThinkingDelta(" more");
    emit.emitTextDelta("Hello");
    emit.emitTextDelta(" world");
    emit.onModelStepEnd();
    emit.onModelStepEnd();
    emit.emitThinkingDelta("again");
    emit.flushOpenMessages();

    expect(types(events)).toEqual([
      EventType.REASONING_MESSAGE_START,
      EventType.REASONING_MESSAGE_CONTENT,
      EventType.REASONING_MESSAGE_CONTENT,
      EventType.REASONING_MESSAGE_END,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.REASONING_MESSAGE_START,
      EventType.REASONING_MESSAGE_CONTENT,
      EventType.REASONING_MESSAGE_END
    ]);
  });

  it("shows a command card with its redacted command, and reports a failed result", () => {
    const { emit, events } = emitter();
    emit.emitTextDelta("Running it");

    const id = emit.openToolCard({ toolName: "execute", args: { command: "ls -la" } });
    expect(emit.openToolCard({ serverCallId: id, toolName: "execute", args: { command: "ls -la" } })).toBe(id);
    emit.completeToolCard({ serverCallId: id, status: "failed", output: "boom\u0000" });
    emit.completeToolCard({ serverCallId: id, status: "completed", output: "ignored" });
    emit.completeToolCard({ serverCallId: "unknown", status: "completed", output: "ignored" });

    expect(types(events)).toEqual([
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.TOOL_CALL_START,
      EventType.TOOL_CALL_ARGS,
      EventType.TOOL_CALL_END,
      EventType.CUSTOM,
      EventType.TOOL_CALL_RESULT,
      EventType.CUSTOM
    ]);
    expect(events[3]).toMatchObject({ toolCallId: id, toolCallName: "execute", parentMessageId: events[0]!.messageId });
    expect(custom(events, "tool_meta")).toEqual([{ toolCallId: id, kind: "command", server: null, command: "ls -la" }]);
    expect(events[7]).toMatchObject({ content: "boom�" });
    expect(custom(events, "tool_status")).toEqual([
      { toolCallId: id, toolName: "execute", status: "failed", durationMs: expect.any(Number) }
    ]);
  });

  it("opens a plain tool card without metadata, and settles cards that never ran", () => {
    const { emit, events } = emitter();

    const id = emit.openToolCard({ serverCallId: "card-1", toolName: "read_file", args: { file_path: "/a" } });
    emit.settleUnstartedCards();
    emit.settleUnstartedCards();

    expect(id).toBe("card-1");
    expect(custom(events, "tool_meta")).toEqual([]);
    expect(events.filter((event) => event.type === EventType.TOOL_CALL_RESULT)).toEqual([
      expect.objectContaining({ toolCallId: "card-1", content: "This action did not run." })
    ]);
    expect(custom(events, "tool_status")).toEqual([expect.objectContaining({ status: "failed" })]);
  });

  it("shows an MCP card with its server, and the MCP app of a completed call", () => {
    const { emit, events } = emitter();

    const id = emit.openToolCard({ toolName: "search_docs", args: { query: "pricing" } });
    emit.completeToolCard({
      serverCallId: id,
      status: "completed",
      output: "found",
      mcpApp: { resourceUri: "ui://docs/app", readOnly: true, turnContext: "interactive", result: { content: [] } }
    });

    expect(custom(events, "tool_meta")).toEqual([{ toolCallId: id, kind: "mcp", server: "docs-server", command: null }]);
    expect(custom(events, "tool_mcp_app")).toEqual([
      {
        toolCallId: id,
        app: { resourceUri: "ui://docs/app", readOnly: true, turnContext: "interactive", input: { query: "pricing" }, result: { content: [] } }
      }
    ]);
  });

  it("streams render_ui previews from tool call chunks, and settles the surface with the card", () => {
    const { emit, events } = emitter({ assistantMessageId: "a1", renderUiEnabled: true });
    emit.emitTextDelta("Here it is");

    emit.emitToolCallDelta("run-1", { index: 0, id: "c1", name: "render_ui", argsDelta: JSON.stringify(renderArgs) });
    emit.emitToolCallDelta("run-1", { index: 0, argsDelta: "" });
    const id = emit.openToolCard({ toolName: "render_ui", args: renderArgs, modelCallId: "c1" });
    emit.completeToolCard({ serverCallId: id, status: "completed", output: "{}" });
    emit.flushOpenMessages(false);
    emit.flushOpenMessages();

    const snapshots = events.filter((event) => event.type === EventType.ACTIVITY_SNAPSHOT);
    expect(snapshots.map((event) => (event.content as { status: string }).status)).toEqual(["streaming", "ready"]);
    // The preview closes the open text first.
    expect(types(events).slice(0, 4)).toEqual([
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.ACTIVITY_SNAPSHOT
    ]);
  });

  it("ignores tool call chunks when render_ui is off", () => {
    const { emit, events } = emitter({ assistantMessageId: "a1", renderUiEnabled: false });

    emit.emitToolCallDelta("run-1", { index: 0, name: "render_ui", argsDelta: JSON.stringify(renderArgs) });

    expect(emit.renderUi).toBeUndefined();
    expect(events).toEqual([]);
  });

  it("sends the plan as a growing markdown list", () => {
    const { emit, events } = emitter();

    emit.emitPlanDelta([]);
    emit.emitPlanDelta([{ content: "Read", status: "in_progress" }]);
    emit.emitPlanDelta([{ content: "Read", status: "in_progress" }]);
    emit.emitPlanDelta([
      { content: "Read", status: "in_progress" },
      { content: "Write", status: "pending" }
    ]);
    emit.emitPlanDelta([{ content: "Read", status: "completed" }]);

    expect(events.map((event) => (event.delta as Array<{ value: string }>)[0]!.value)).toEqual([
      "- [ ] Read _(in progress)_",
      "- [ ] Read _(in progress)_\n- [ ] Write",
      "- [ ] Read _(in progress)_\n- [ ] Write\n\n- [x] Read"
    ]);
  });
});

describe("formatMcpResultForCardAndModel", () => {
  it("joins text blocks, marks images, and replaces NUL characters", () => {
    expect(
      formatMcpResultForCardAndModel({
        content: [{ type: "text", text: "a\u0000" }, { type: "image", data: "x" }, { type: "text", text: 3 }],
        isError: false
      })
    ).toEqual({ text: "a�[image]", isError: false });
  });

  it("lists embedded resources when there is no text, then falls back to structured content", () => {
    expect(
      formatMcpResultForCardAndModel({
        content: [
          { type: "resource", resource: { uri: "file:///a.csv", mimeType: "text/csv" } },
          { type: "resource", resource: { uri: "file:///b" } },
          { type: "resource", resource: { name: "no uri" } },
          { type: "resource", resource: "bad" }
        ],
        isError: true
      })
    ).toEqual({
      text: "[Embedded resource not displayed: file:///a.csv (text/csv)]\n[Embedded resource not displayed: file:///b]",
      isError: true
    });
    expect(formatMcpResultForCardAndModel({ content: [], isError: false, structuredContent: { rows: 2 } })).toEqual({
      text: '{"rows":2}',
      isError: false
    });
    expect(formatMcpResultForCardAndModel({ content: [], isError: false })).toEqual({ text: "", isError: false });
  });

  it("returns the MCP app of a successful result with a ui:// resource", () => {
    expect(
      formatMcpResultForCardAndModel({
        content: [{ type: "text", text: "ok" }, { notType: true }],
        isError: false,
        structuredContent: { a: 1 },
        meta: {
          cogniplaneAppResourceUri: "ui://app/view",
          cogniplaneAppSourceHash: "h1",
          cogniplaneAppReadOnly: true,
          cogniplaneAppTurnContext: "scheduled"
        }
      }).mcpApp
    ).toEqual({
      resourceUri: "ui://app/view",
      sourceHash: "h1",
      readOnly: true,
      turnContext: "scheduled",
      result: { content: [{ type: "text", text: "ok" }], structuredContent: { a: 1 } }
    });
    expect(
      formatMcpResultForCardAndModel({
        content: [],
        isError: false,
        meta: { cogniplaneAppResourceUri: "ui://app/view", cogniplaneAppTurnContext: "other" }
      }).mcpApp
    ).toEqual({ resourceUri: "ui://app/view", readOnly: false, turnContext: null, result: { content: [] } });
  });

  it.each([
    ["an error result", { cogniplaneAppResourceUri: "ui://app/view" }, true],
    ["a resource that is not ui://", { cogniplaneAppResourceUri: "https://app/view" }, false],
    ["no resource", {}, false],
    ["a resource with a secret in it", { cogniplaneAppResourceUri: "ui://app/view?token=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" }, false]
  ])("returns no MCP app for %s", (_, meta, isError) => {
    expect(formatMcpResultForCardAndModel({ content: [], isError, meta }).mcpApp).toBeUndefined();
  });
});
