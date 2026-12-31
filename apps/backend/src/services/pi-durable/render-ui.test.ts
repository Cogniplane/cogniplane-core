import { EventType, type BaseEvent } from "@ag-ui/client";
import { A2UI_VERSION, GENERATIVE_UI_ACTIVITY_TYPE } from "@copilotkit/shared";
import { GENERATIVE_UI_PANEL_TARGET, MAX_RENDER_UI_ARGS_CHARS, MAX_RENDER_UI_OPERATIONS } from "@cogniplane/shared-types";
import { describe, expect, it, vi } from "vitest";

import { toAguiMessages } from "../agui-history.js";
import { TurnEventLog } from "../turn-event-log.js";
import { LIST_TOOL_TEXT_MAX_CHARS } from "../message-store.js";
import {
  executeRenderUiTool,
  isCallErrorSurface,
  RENDER_UI_INPUT_JSON_SCHEMA,
  RENDER_UI_TOOL_DESCRIPTION,
  RENDER_UI_TRANSPORT_DISABLED,
  RenderUiTurn,
  renderUiArgsSchema
} from "./render-ui.js";
import { batchUiDeltas, RenderUiStream } from "./render-ui-stream.js";

const create = (surfaceId = "s", text = "Plan") => ({
  version: A2UI_VERSION,
  createSurface: { surfaceId, components: [{ id: "root", component: "Text", text }] }
});
const update = (surfaceId = "s") => ({ version: A2UI_VERSION, updateDataModel: { surfaceId, path: "/seats", value: 4 } });
const args = (...operations: unknown[]) => ({ target: "chat", operations });
const surfaces = (events: BaseEvent[]) =>
  events.filter((event) => event.type === EventType.ACTIVITY_SNAPSHOT) as Array<
    BaseEvent & { messageId: string; content: Record<string, unknown> }
  >;
const byId = (events: BaseEvent[]) => new Map(surfaces(events).map((event) => [event.messageId, event.content]));

describe("RenderUiTurn", () => {
  it("updates and deletes a surface across calls in one turn, and scopes its activity id to the reply", () => {
    const turn = new RenderUiTurn("a1");
    turn.set({ id: "one", input: args(create()), status: "ready" });
    turn.set({ id: "two", input: args(update()), status: "ready" });
    const activity = turn.activities()[0]!;
    expect(activity.id).toBe("genui:turn:a1:s");
    expect(activity.content.operations).toHaveLength(2);
    expect(activity.content.operations[1]).toEqual({
      version: A2UI_VERSION,
      updateDataModel: { surfaceId: "turn:a1:s", path: "/seats", value: 4 }
    });
    expect(turn.result("two")).toEqual({ rendered: ["s"], rejected: [] });
    turn.set({ id: "three", input: args({ version: A2UI_VERSION, deleteSurface: { surfaceId: "s" } }), status: "ready" });
    turn.set({ id: "four", input: args(create()), status: "ready" });
    expect(turn.result("four").rejected[0]!.reason).toContain("already used");
    const next = new RenderUiTurn("a2");
    next.set({ id: "five", input: args(update()), status: "ready" });
    expect(next.result("five").rejected[0]!.reason).toContain("current turn");
    next.set({ id: "six", input: args(create()), status: "ready" });
    expect(next.activities().at(-1)!.id).toBe("genui:turn:a2:s");
    expect(next.result("unknown")).toEqual({ rendered: [], rejected: [] });
  });

  it.each([
    ["version", args({ ...create(), version: "v0.9" })],
    ["previous wire version", args({ ...create(), version: "v1.0" })],
    ["two kinds", args({ ...create(), deleteSurface: { surfaceId: "s" } })],
    ["renderer function", args({ version: A2UI_VERSION, callRendererFunction: { functionCallId: "x", callFunction: { "@call": "openUrl" } } })],
    ["target", { ...args(create()), target: "sidebar" }],
    ["page element target", { ...args(create()), target: "#main" }],
    ["target list", { ...args(create()), target: ["chat", GENERATIVE_UI_PANEL_TARGET] }],
    ["catalog", args({ version: A2UI_VERSION, createSurface: { surfaceId: "s", catalogId: "other" } })],
    ["operations count", args(...Array.from({ length: MAX_RENDER_UI_OPERATIONS + 1 }, () => create()))],
    ["size", args({ version: A2UI_VERSION, createSurface: { surfaceId: "s", dataModel: { value: "x".repeat(MAX_RENDER_UI_ARGS_CHARS) } } })],
    ["truncated input", '{"target":"chat","operations":['],
    ["empty", args()],
    ["missing input", undefined]
  ])("rejects %s without throwing or accepting operations", (_, input) => {
    const turn = new RenderUiTurn("a1");
    turn.set({ id: "bad", input, status: "ready" });
    expect(turn.result("bad").rejected).not.toHaveLength(0);
    expect(turn.activities()[0]!.content).toMatchObject({ status: "error", operations: [] });
  });

  it("reads arguments that arrive as JSON text", () => {
    const turn = new RenderUiTurn("a1");
    turn.set({ id: "text", input: JSON.stringify(args(create())), status: "ready" });
    expect(turn.result("text")).toEqual({ rendered: ["s"], rejected: [] });
  });

  it("renders into the side panel and keeps the target of each surface across calls", () => {
    const turn = new RenderUiTurn("a1");
    turn.set({ id: "panel", input: { target: GENERATIVE_UI_PANEL_TARGET, operations: [create("p")] }, status: "ready" });
    turn.set({ id: "chat", input: args(create("c")), status: "ready" });
    turn.set({ id: "panel-update", input: { target: GENERATIVE_UI_PANEL_TARGET, operations: [update("p")] }, status: "ready" });
    expect(turn.result("panel-update")).toEqual({ rendered: ["p"], rejected: [] });
    // Moving either surface to the other target is refused per operation.
    turn.set({ id: "move", input: { target: "chat", operations: [update("p"), update("c")] }, status: "ready" });
    expect(turn.result("move").rendered).toEqual(["c"]);
    expect(turn.result("move").rejected).toEqual([
      { index: 0, reason: expect.stringContaining(`target "${GENERATIVE_UI_PANEL_TARGET}"`) }
    ]);
    turn.set({
      id: "delete",
      input: { target: "chat", operations: [{ version: A2UI_VERSION, deleteSurface: { surfaceId: "p" } }] },
      status: "ready"
    });
    expect(turn.result("delete").rejected[0]!.reason).toContain("Keep its target");
    // The panel keeps its view. The refusal goes to the surfaces that the
    // refused call rendered, or to a chat error when it rendered none.
    const [panel, chat, error] = turn.activities();
    expect(panel).toMatchObject({
      id: "genui:turn:a1:p",
      content: { target: GENERATIVE_UI_PANEL_TARGET, status: "ready", rejected: [] }
    });
    expect(panel!.content.operations).toHaveLength(2);
    expect(chat).toMatchObject({ id: "genui:turn:a1:c", content: { target: "chat", status: "error" } });
    expect(chat!.content.operations).toHaveLength(2);
    expect(error).toMatchObject({ id: "genui:error:turn:a1:delete", content: { target: "chat", status: "error" } });
    expect(isCallErrorSurface(error!.content.surfaceId)).toBe(true);
    expect(isCallErrorSurface(panel!.content.surfaceId)).toBe(false);
  });

  it("keeps the error of a rejected side-panel call in the chat", () => {
    const turn = new RenderUiTurn("a1");
    turn.set({ id: "bad", input: { target: GENERATIVE_UI_PANEL_TARGET, operations: [update("missing")] }, status: "ready" });
    expect(turn.activities()).toEqual([
      expect.objectContaining({
        content: expect.objectContaining({
          target: "chat",
          status: "error",
          operations: [],
          rejected: [expect.objectContaining({ reason: expect.stringContaining("current turn") })]
        })
      })
    ]);
  });

  it("reports a call that failed, or that the transport refused, as an error", () => {
    const turn = new RenderUiTurn("a1");
    turn.set({ id: "failed", input: args(create("f")), status: "error" });
    turn.set({ id: "off", input: args(create("o")), status: "ready", output: RENDER_UI_TRANSPORT_DISABLED });

    expect(turn.result("failed")).toEqual({
      rendered: ["f"],
      rejected: [{ index: 0, reason: "The UI tool did not complete successfully" }]
    });
    expect(turn.result("off")).toEqual({ rendered: [], rejected: [{ index: 0, reason: RENDER_UI_TRANSPORT_DISABLED }] });
    const [failed, off] = turn.activities();
    expect(failed!.content).toMatchObject({ status: "error", operations: [expect.anything()] });
    expect(off!.content).toMatchObject({ status: "error", operations: [], target: "chat" });
  });

  it("leaves the target names to the browser guide, so a tab without the panel is not offered one", () => {
    expect(RENDER_UI_TOOL_DESCRIPTION).toContain("browser UI guide");
    expect(RENDER_UI_TOOL_DESCRIPTION).not.toContain(GENERATIVE_UI_PANEL_TARGET);
    expect(renderUiArgsSchema.shape.target.description).toContain("browser guide");
    expect(renderUiArgsSchema.shape.target.description).not.toContain(GENERATIVE_UI_PANEL_TARGET);
    expect(JSON.stringify(RENDER_UI_INPUT_JSON_SCHEMA)).not.toContain(GENERATIVE_UI_PANEL_TARGET);
  });

  it("keeps accepted arguments below the list projection's truncation limit", () => {
    expect(MAX_RENDER_UI_ARGS_CHARS).toBeLessThan(LIST_TOOL_TEXT_MAX_CHARS);
  });
});

describe("executeRenderUiTool", () => {
  it("refuses the call when the browser transport is off", () => {
    expect(executeRenderUiTool("a1", [], "c1", args(create()), false)).toEqual({
      output: RENDER_UI_TRANSPORT_DISABLED,
      isError: true
    });
  });

  it("checks the call against the earlier calls of the turn", () => {
    const prior = [{ id: "c1", input: args(create()), status: "ready" as const }];

    expect(executeRenderUiTool("a1", prior, "c2", args(update()), true)).toEqual({
      output: JSON.stringify({ rendered: ["s"], rejected: [] }),
      isError: false
    });
    const duplicate = executeRenderUiTool("a1", prior, "c2", args(create()), true);
    expect(duplicate.isError).toBe(true);
    expect(JSON.parse(duplicate.output).rejected[0].reason).toBe("Surface id already used in this turn");
  });
});

describe("batchUiDeltas", () => {
  const delta = (id: string, value: number) => ({
    type: EventType.ACTIVITY_DELTA as const, messageId: id, activityType: GENERATIVE_UI_ACTIVITY_TYPE,
    patch: [{ op: "add", path: "/operations/-", value }]
  });

  it("keeps order and flushes before another surface, a correction or a terminal event", async () => {
    const events: BaseEvent[] = [];
    const push = batchUiDeltas(event => events.push(event));
    const first = delta("a", 1);
    const correction = { type: EventType.ACTIVITY_SNAPSHOT, messageId: "b" };
    const error = { type: EventType.RUN_ERROR, message: "stopped" };
    push(first);
    push(delta("a", 2));
    push(delta("b", 3));
    push(correction);
    push(delta("b", 4));
    push(error);
    expect(first.patch).toHaveLength(1);
    expect(events).toEqual([
      { ...first, patch: [...first.patch, ...delta("a", 2).patch] },
      delta("b", 3), correction, delta("b", 4), error
    ]);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(events).toHaveLength(5);
  });

  it("bounds each burst and delivers the tail without waiting for more input", async () => {
    const events: BaseEvent[] = [];
    const push = batchUiDeltas(event => events.push(event));
    for (let i = 0; i < 80; i++) push(delta("a", i));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(events).toHaveLength(3);
    expect(events.flatMap(event => (event as ReturnType<typeof delta>).patch))
      .toEqual(Array.from({ length: 80 }, (_, i) => delta("a", i).patch[0]));
  });
});

describe("RenderUiStream", () => {
  it("appends only new operations and status without mutating earlier snapshots", () => {
    const stream = new RenderUiStream("a1");
    const first = surfaces(stream.start("one", JSON.stringify(args(create()))))[0]!;
    stream.end("one", false);
    const next = stream.start("two", JSON.stringify(args(update(), update())));
    const messageId = "genui:turn:a1:s";
    expect(next).toEqual([{
      type: EventType.ACTIVITY_DELTA, activityType: "generative-ui-surface", messageId,
      patch: [
        { op: "add", path: "/operations/-", value: update("turn:a1:s") },
        { op: "add", path: "/operations/-", value: update("turn:a1:s") },
        { op: "replace", path: "/status", value: "streaming" }
      ]
    }]);
    expect(stream.end("two", false)).toMatchObject([{
      type: EventType.ACTIVITY_DELTA, messageId, patch: [{ op: "replace", path: "/status", value: "ready" }]
    }]);
    expect(first.content).toMatchObject({ operations: [create("turn:a1:s")], status: "streaming" });
    expect(stream.finish()).toEqual([]);
  });

  it("retains every update in a long replay and redacts new values inside patches", () => {
    const stream = new RenderUiStream("a1");
    const log = new TurnEventLog();
    const value = "Bearer example-value-for-test-only";
    for (let i = 0; i < 20; i++) {
      const id = String(i);
      const operations = Array.from({ length: 8 }, (_, j) => i + j === 0 ? create() : {
        version: A2UI_VERSION, updateDataModel: { surfaceId: "s", path: "/total", value }
      });
      const input = JSON.stringify(args(...operations));
      for (const chunk of input.match(/.{1,48}/g)!) {
        for (const event of stream.push(id, [{ id, index: 0, name: "render_ui", args: chunk }])) log.append(event);
      }
      for (const event of [...stream.start(id, input, id), ...stream.end(id, false)]) log.append(event);
    }
    const replay = log.subscribe(0, () => {})?.replay;
    expect(replay).toHaveLength(180);
    expect(replay?.at(-1)?.event.type).toBe(EventType.ACTIVITY_DELTA);
    expect(JSON.stringify(replay)).not.toContain("example-value-for-test-only");
    log.close();
  });

  it("replaces a revised preview and emits complete snapshots for failures and deletes", () => {
    const stream = new RenderUiStream("a1");
    const id = "genui:turn:a1:s";
    const preview = JSON.stringify(args(create(), update()));
    stream.push("model", [{ index: 0, id: "a", name: "render_ui", args: preview }]);
    const corrected = stream.start("one", JSON.stringify(args(create("s", "Corrected"), update())), "a");
    expect(byId(corrected).get(id)?.operations).toEqual([create("turn:a1:s", "Corrected"), update("turn:a1:s")]);
    expect(byId(stream.end("one", true)).get(id)).toMatchObject({ status: "error" });
    const deletion = { version: A2UI_VERSION, deleteSurface: { surfaceId: "s" } };
    expect(byId(stream.start("two", JSON.stringify(args(deletion)))).get(id)?.operations).toHaveLength(3);
  });

  it("invalidates completed calls when a late parallel call changes their order", () => {
    const stream = new RenderUiStream("a1");
    const input = JSON.stringify(args(create("s", "Later")));
    stream.push("model", [{ id: "later", index: 1, name: "render_ui", args: input }]);
    stream.start("two", input, "later");
    stream.end("two", false);
    const revised = stream.push("model", [{ id: "earlier", index: 0, name: "render_ui", args: JSON.stringify(args(create())) }]);
    expect(byId(revised).get("genui:turn:a1:s")?.operations).toEqual([create("turn:a1:s")]);
    expect(byId(revised).get("genui:error:turn:a1:two")).toMatchObject({ status: "error" });
  });

  it("previews whole operations while arguments stream, and settles them when the tool ends", () => {
    const stream = new RenderUiStream("a1");
    const text = JSON.stringify(args(create("a"), create("b")));
    const boundary = text.indexOf(',{"version":', 30);

    const first = surfaces(stream.push("model", [{ index: 0, name: "render_ui", args: text.slice(0, boundary) }]));
    expect(first.map((event) => event.messageId)).toEqual(["genui:turn:a1:a"]);
    expect(first[0]!.content.status).toBe("streaming");
    const second = surfaces(stream.push("model", [{ index: 0, args: text.slice(boundary) }]));
    expect(second.map((event) => event.messageId)).toEqual(["genui:turn:a1:b"]);

    expect(stream.priorCompletedCalls()).toEqual([]);
    stream.start("tool-1", text);
    const ended = byId(stream.end("tool-1", false, "Rendered"));
    expect(ended.get("genui:turn:a1:a")).toMatchObject({ status: "ready" });
    expect(stream.priorCompletedCalls()).toEqual([{ id: "tool-1", input: text, status: "ready", output: "Rendered" }]);
    expect(stream.end("unknown", false)).toEqual([]);
    expect(stream.finish()).toEqual([]);
  });

  it("shows the error of a call again when an earlier parallel call takes the surface that it rendered", () => {
    const stream = new RenderUiStream("a1");
    const errorId = "genui:error:turn:a1:model:index:1";
    const updateA = { version: A2UI_VERSION, updateComponents: { surfaceId: "a", components: [{ id: "root", component: "Text", text: "x" }] } };
    const text = JSON.stringify(args(updateA, create("b")));
    const boundary = text.indexOf(',{"version":', 30);

    expect(byId(stream.push("model", [{ index: 1, name: "render_ui", args: text.slice(0, boundary) }])).get(errorId)).toMatchObject({
      operations: [],
      rejected: [{ index: 0 }]
    });
    // The call now renders surface b, so its error activity goes.
    expect(byId(stream.push("model", [{ index: 1, args: text.slice(boundary) }])).get(errorId)).toMatchObject({
      operations: [{ deleteSurface: { surfaceId: "error:turn:a1:model:index:1" } }]
    });
    // Call 0 comes first and creates b, so call 1 renders nothing again.
    expect(byId(stream.push("model", [{ index: 0, name: "render_ui", args: JSON.stringify(args(create("b"))) }])).get(errorId)).toMatchObject({
      status: "error",
      operations: [],
      rejected: [{ index: 0 }, { index: 1, reason: "Surface id already used in this turn" }]
    });
  });

  it("previews no surface for a target outside the allowlist, and reports the rejection when the tool ends", () => {
    const stream = new RenderUiStream("a1");
    const input = { target: "#main", operations: [create("x")] };

    expect(surfaces(stream.push("model", [{ index: 0, name: "render_ui", args: JSON.stringify(input) }]))).toEqual([]);
    const final = surfaces([...stream.start("bad", JSON.stringify(input)), ...stream.end("bad", true)]);
    expect(final.at(-1)!.content).toMatchObject({
      target: "chat",
      status: "error",
      operations: [],
      rejected: [{ index: 0, reason: expect.stringContaining(GENERATIVE_UI_PANEL_TARGET) }]
    });
  });

  it("handles interleaved parallel indexes and a later model run without mixing calls", () => {
    const stream = new RenderUiStream("a1");
    const a = JSON.stringify(args(create("a")));
    const b = JSON.stringify(args(create("b")));
    stream.push("model", [{ index: 0, name: "render_ui", args: a.slice(0, 40) }]);
    stream.push("model", [{ index: 1, name: "render_ui", args: b }]);
    stream.push("model", [{ index: 0, args: a.slice(40) }]);

    const events = [...stream.start("a", a), ...stream.start("b", b), ...stream.end("b", false), ...stream.end("a", false)];
    expect(new Set(surfaces(events).map((event) => event.messageId))).toEqual(new Set(["genui:turn:a1:a", "genui:turn:a1:b"]));
    expect(surfaces(stream.push("model2", [{ index: 0, name: "render_ui", args: JSON.stringify(args(create("c"))) }]))).toHaveLength(1);
  });

  it("buffers argument chunks whose name arrives later, and ignores chunks of other tools", () => {
    const stream = new RenderUiStream("a1");

    expect(stream.push("model", [{ index: 0, args: JSON.stringify(args(create())) }])).toEqual([]);
    expect(surfaces(stream.push("model", [{ index: 0, name: "render_ui" }]))[0]!.content.operations).toHaveLength(1);
    expect(stream.push("model", [null, "text", { index: 1, name: "write_file", args: JSON.stringify(args(create("w"))) }])).toEqual([]);
    expect(stream.push("model", [{ index: 1, args: "more" }])).toEqual([]);
  });

  it.each([false, true])("keeps provider call IDs separate when indexes are reused: %s", (withIndex) => {
    const stream = new RenderUiStream("a1");
    const inputs = [args(create("a")), args(create("b"))];
    const events = inputs.flatMap((input, index) =>
      stream.push("model", [{ id: `gemini-${index}`, ...(withIndex ? { index: 0 } : {}), name: "render_ui", args: JSON.stringify(input) }])
    );
    inputs.forEach((input, index) =>
      events.push(...stream.start(`tool-${index}`, JSON.stringify(input), `gemini-${index}`), ...stream.end(`tool-${index}`, false))
    );
    events.push(...stream.finish());
    const latest = new Map(surfaces(events).map((event) => [event.messageId, event.content]));
    expect([...latest.keys()]).toEqual(["genui:turn:a1:a", "genui:turn:a1:b"]);
    expect([...latest.values()]).toEqual(
      ["a", "b"].map((surfaceId) => ({
        surfaceId: `turn:a1:${surfaceId}`,
        target: "chat",
        catalogId: "cogniplane/standard@1",
        operations: [create(`turn:a1:${surfaceId}`)],
        status: "ready",
        rejected: []
      }))
    );
  });

  it("gives an id that arrives after the first chunk to the call of that index", () => {
    const stream = new RenderUiStream("a1");
    const text = JSON.stringify(args(create("a")));
    stream.push("model", [{ index: 0, name: "render_ui", args: text.slice(0, 20) }]);
    stream.push("model", [{ id: "late", index: 0, args: text.slice(20) }]);

    // The keys of the tool input are in another order, so only the provider id finds the streamed call.
    const reordered = JSON.stringify({ operations: [create("a")], target: "chat" });
    const events = [...stream.start("tool-a", reordered, "late"), ...stream.end("tool-a", false)];
    expect(byId(events).get("genui:turn:a1:a")).toMatchObject({ status: "ready" });
    expect(stream.priorCompletedCalls()).toEqual([{ id: "tool-a", input: reordered, status: "ready", output: undefined }]);
  });

  it("does not replay the turn for chunks without a complete new operation", () => {
    const stream = new RenderUiStream("a1");
    stream.push("model", [{ index: 0, name: "render_ui", args: JSON.stringify(args(create())).slice(0, -2) }]);
    const rebuild = vi.spyOn(RenderUiTurn.prototype, "activities");
    try {
      for (let i = 0; i < 100; i++) stream.push("model", [{ index: 0, args: " " }]);
      expect(rebuild).not.toHaveBeenCalled();
    } finally {
      rebuild.mockRestore();
    }
  });

  it("withdraws an unclaimed preview at run end with a delete", () => {
    const stream = new RenderUiStream("a1");
    const preview = surfaces(stream.push("model", [{ index: 0, name: "render_ui", args: JSON.stringify(args(create())).slice(0, -2) }]));
    expect(preview[0]!.content.status).toBe("streaming");

    const withdrawn = surfaces(stream.finish());
    expect(withdrawn).toHaveLength(1);
    expect(withdrawn[0]!.content).toMatchObject({
      status: "ready",
      rejected: [],
      operations: [expect.anything(), { version: A2UI_VERSION, deleteSurface: { surfaceId: "turn:a1:s" } }]
    });
    expect(stream.finish()).toEqual([]);
  });

  it("withdraws an oversized preview without a delete, and deletes it at run end", () => {
    const stream = new RenderUiStream("a1");
    const id = "genui:turn:a1:s";
    const input = JSON.stringify(args(create()));
    stream.push("model", [{ index: 0, name: "render_ui", args: input.slice(0, -2) }]);

    const oversized = byId(stream.push("model", [{ index: 0, args: " ".repeat(MAX_RENDER_UI_ARGS_CHARS) }]));
    // The preview goes without a delete, so a retry with the same surface id can still render.
    expect(oversized.get(id)).toMatchObject({ status: "error", operations: [] });
    expect(stream.push("model", [{ index: 0, args: "more" }])).toEqual([]);

    const final = byId(stream.finish());
    expect(final.get(id)).toMatchObject({
      status: "ready",
      operations: [{ version: A2UI_VERSION, deleteSurface: { surfaceId: "turn:a1:s" } }]
    });
  });

  it("supports providers that deliver arguments only at tool start", () => {
    const stream = new RenderUiStream("a1");
    expect(surfaces(stream.start("one", JSON.stringify(args(create()))))[0]!.content.status).toBe("streaming");
    expect(surfaces(stream.end("one", false))[0]!.content.status).toBe("ready");
  });

  it("settles a started call without a result as the same error activity as history", () => {
    const stream = new RenderUiStream("a1");
    stream.start("one", JSON.stringify(args(create())));
    const final = surfaces(stream.finish())[0]!;
    const history = toAguiMessages([
      {
        messageId: "a1",
        role: "assistant",
        status: "interrupted",
        content: "",
        toolResults: [
          { toolResultId: "one", toolName: "render_ui", title: "render_ui", status: "in_progress", input: JSON.stringify(args(create())), output: "" }
        ]
      }
    ]);
    expect(history.find((message) => message.role === "activity")).toEqual({
      id: final.messageId,
      role: "activity",
      activityType: "generative-ui-surface",
      content: final.content
    });
  });
});

describe("render_ui history", () => {
  it("places each final surface and call error once, before its originating tool card", () => {
    const tool = (id: string, textOffset: number, ...operations: unknown[]) => ({
      toolResultId: id, toolName: "render_ui", title: "render_ui", status: "completed" as const,
      input: JSON.stringify(args(...operations)), output: "", textOffset
    });
    const history = toAguiMessages([{
      messageId: "a", role: "assistant", status: "completed", content: "AB",
      toolResults: [
        tool("first", 0, create("x"), create("y")),
        tool("bad", 1, update("missing")),
        tool("last", 1, update("y"), create("z"), update("x"))
      ]
    }]);
    expect(history.map((message) => message.id)).toEqual([
      "genui:turn:a:x", "genui:turn:a:y", "a:call:0", "first:result", "a:text:0",
      "genui:error:turn:a:bad", "a:call:1", "bad:result",
      "genui:turn:a:z", "a:call:2", "last:result", "a:text:tail"
    ]);
    expect(history[0]).toMatchObject({ content: { operations: [create("turn:a:x"), update("turn:a:x")] } });
    expect(history[1]).toMatchObject({ content: { operations: [create("turn:a:y"), update("turn:a:y")] } });
  });

  it("restores side-panel surfaces of several replies in reply order", () => {
    const tool = (surfaceId: string) => ({
      toolResultId: `call-${surfaceId}`,
      toolName: "render_ui",
      title: "render_ui",
      status: "completed" as const,
      input: JSON.stringify({ target: GENERATIVE_UI_PANEL_TARGET, operations: [create(surfaceId)] }),
      output: ""
    });
    const history = toAguiMessages([
      { messageId: "a1", role: "assistant", status: "completed", content: "First", toolResults: [tool("p")] },
      { messageId: "a2", role: "assistant", status: "completed", content: "Second", toolResults: [tool("p")] }
    ]);
    expect(history.filter((message) => message.role === "activity").map((message) => [message.id, message.content.target])).toEqual([
      ["genui:turn:a1:p", GENERATIVE_UI_PANEL_TARGET],
      ["genui:turn:a2:p", GENERATIVE_UI_PANEL_TARGET]
    ]);
  });

  it("leaves legacy MCP tools named render_ui as ordinary history", () => {
    const history = toAguiMessages([
      {
        messageId: "a1",
        role: "assistant",
        status: "completed",
        content: "",
        toolResults: [
          { toolResultId: "old", toolName: "render_ui", title: "Tool: render_ui", status: "completed", input: JSON.stringify(args(create())), output: "legacy" }
        ]
      }
    ]);
    expect(history.some((message) => message.role === "activity")).toBe(false);
    expect(history.find((message) => message.role === "tool")).toMatchObject({ content: "legacy" });
  });

  it.each(["in_progress", "failed", "declined"] as const)(
    "restores %s calls as errors and isolates the same surface id across replies",
    (status) => {
      const tool = { toolResultId: "one", toolName: "render_ui", title: "render_ui", status, input: JSON.stringify(args(create())), output: "" };
      const restored = toAguiMessages(
        ["a1", "a2"].map((messageId) => ({ messageId, role: "assistant", status: "interrupted", content: "", toolResults: [tool] }))
      );
      const activities = restored.filter((message) => message.role === "activity");
      expect(activities.map((message) => message.id)).toEqual(["genui:turn:a1:s", "genui:turn:a2:s"]);
      expect(activities.every((message) => message.content.status === "error")).toBe(true);
    }
  );
});
