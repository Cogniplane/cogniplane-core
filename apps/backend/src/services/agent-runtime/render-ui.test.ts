import { EventType } from "@ag-ui/client";
import { A2UI_VERSION, GENERATIVE_UI_ACTIVITY_TYPE, GENERATIVE_UI_RENDER_TOOL } from "@copilotkit/shared";
import { GENERATIVE_UI_CATALOG_ID, MAX_RENDER_UI_ARGS_CHARS, MAX_RENDER_UI_OPERATIONS } from "@cogniplane/shared-types";
import { describe, expect, test } from "vitest";

import {
  AGUI_INTERRUPTED_RESULT,
  approvalRequiredEvent,
  customEvent,
  interruptedFinishReason,
  interruptedResult,
  isAGUIInterruptedFinish,
  runtimeNoticeEvent,
  turnStopReasonOf
} from "./agui-events.js";
import { labelProjectHistory } from "./project-history.js";
import {
  executeRenderUiTool,
  isCallErrorSurface,
  isGenerativeUiTarget,
  RENDER_UI_TRANSPORT_DISABLED,
  RenderUiTurn
} from "./render-ui.js";
import { RenderUiStream } from "./render-ui-stream.js";

function createSurfaceOp(surfaceId: string) {
  return {
    version: A2UI_VERSION,
    createSurface: {
      surfaceId,
      catalogId: GENERATIVE_UI_CATALOG_ID,
      components: [{ id: "root", component: "Card" }]
    }
  };
}

function updateDataOp(surfaceId: string, value: unknown) {
  return {
    version: A2UI_VERSION,
    updateDataModel: {
      surfaceId,
      path: "/title",
      value
    }
  };
}

function updateComponentsOp(surfaceId: string) {
  return {
    version: A2UI_VERSION,
    updateComponents: {
      surfaceId,
      components: [{ id: "root", component: "Text" }]
    }
  };
}

function deleteSurfaceOp(surfaceId: string) {
  return {
    version: A2UI_VERSION,
    deleteSurface: { surfaceId }
  };
}

describe("RenderUiTurn & executeRenderUiTool", () => {
  test("validates targets, surface lifecycle, duplicate/unknown/mismatched targets, and deletion", () => {
    expect(isGenerativeUiTarget("chat")).toBe(true);
    expect(isGenerativeUiTarget("side-panel")).toBe(true);
    expect(isGenerativeUiTarget("invalid")).toBe(false);
    expect(isCallErrorSurface("error:turn:r1:c1")).toBe(true);
    expect(isCallErrorSurface("turn:r1:s1")).toBe(false);

    const turn = new RenderUiTurn("reply-1");
    turn.set({
      id: "call-1",
      status: "ready",
      input: {
        target: "chat",
        operations: [
          createSurfaceOp("summary"),
          updateComponentsOp("summary"),
          updateDataOp("summary", "Q4"),
          createSurfaceOp("summary"), // duplicate id rejected
          updateDataOp("missing", "x"), // not created yet rejected
          { version: A2UI_VERSION, invalidOp: {} } // invalid schema rejected
        ]
      }
    });
    const res1 = turn.result("call-1");
    expect(res1.rendered).toEqual(["summary"]);
    expect(res1.rejected).toHaveLength(3);
    expect(res1.rejected.map((r) => r.index)).toEqual([3, 4, 5]);

    // Updating an existing surface with a mismatched target fails cleanly.
    turn.set({
      id: "call-2",
      status: "ready",
      input: {
        target: "side-panel",
        operations: [updateDataOp("summary", "wrong-target")]
      }
    });
    const res2 = turn.result("call-2");
    expect(res2.rendered).toEqual([]);
    expect(res2.rejected[0]?.reason).toContain('target "chat"');

    // Deleting the surface removes it from known surfaces.
    turn.set({
      id: "call-3",
      status: "ready",
      input: {
        target: "chat",
        operations: [deleteSurfaceOp("summary"), updateDataOp("summary", "after-delete")]
      }
    });
    const res3 = turn.result("call-3");
    expect(res3.rendered).toEqual(["summary"]);
    expect(res3.rejected).toHaveLength(1);
    expect(res3.rejected[0]?.reason).toContain("Create this surface");

    const activities = turn.activities();
    expect(activities.some((a) => a.activityType === GENERATIVE_UI_ACTIVITY_TYPE && a.content.surfaceId === "turn:reply-1:summary")).toBe(true);
    expect(activities.some((a) => isCallErrorSurface(a.content.surfaceId))).toBe(true);
  });

  test("handles string JSON input, invalid JSON, oversized args, empty/excess operations, transport disabled, and bare error status", () => {
    const turn = new RenderUiTurn("reply-2");
    turn.set({ id: "bad-json", status: "ready", input: "{not-json" });
    expect(turn.result("bad-json").rejected[0]?.reason).toContain("Expected target");

    turn.set({ id: "oversized", status: "ready", input: "x".repeat(MAX_RENDER_UI_ARGS_CHARS + 10) });
    expect(turn.result("oversized").rejected[0]?.reason).toContain("Arguments exceed");

    turn.set({ id: "empty-ops", status: "ready", input: { target: "chat", operations: [] } });
    expect(turn.result("empty-ops").rejected[0]?.reason).toContain(`Use 1 to ${MAX_RENDER_UI_OPERATIONS}`);

    turn.set({
      id: "disabled",
      status: "error",
      input: { target: "chat", operations: [createSurfaceOp("s1")] },
      output: RENDER_UI_TRANSPORT_DISABLED
    });
    expect(turn.result("disabled").rejected[0]?.reason).toBe(RENDER_UI_TRANSPORT_DISABLED);

    turn.set({
      id: "status-err",
      status: "error",
      input: JSON.stringify({ target: "chat", operations: [createSurfaceOp("s2")] })
    });
    expect(turn.result("status-err").rejected[0]?.reason).toContain("did not complete successfully");
    expect(turn.result("unknown-id")).toEqual({ rendered: [], rejected: [] });
  });

  test("executeRenderUiTool returns disabled error when off and builds cumulative turn result when enabled", () => {
    const off = executeRenderUiTool("r1", [], "c1", {}, false);
    expect(off).toEqual({ output: RENDER_UI_TRANSPORT_DISABLED, isError: true });

    const ok = executeRenderUiTool(
      "r1",
      [],
      "c1",
      { target: "chat", operations: [createSurfaceOp("card")] },
      true
    );
    expect(ok.isError).toBe(false);
    expect(JSON.parse(ok.output)).toEqual({ rendered: ["card"], rejected: [] });

    const update = executeRenderUiTool(
      "r1",
      [{ id: "c1", input: { target: "chat", operations: [createSurfaceOp("card")] }, status: "ready" }],
      "c2",
      { target: "chat", operations: [updateDataOp("card", "updated")] },
      true
    );
    expect(update.isError).toBe(false);
    expect(JSON.parse(update.output)).toEqual({ rendered: ["card"], rejected: [] });
  });
});

describe("RenderUiStream", () => {
  test("streams incremental operations, claims on start, finalizes on end, and cleans up on finish", () => {
    const stream = new RenderUiStream("reply-stream");
    const fullArgs = JSON.stringify({
      target: "chat",
      operations: [createSurfaceOp("live"), updateDataOp("live", "v1")]
    });

    // Non-object and non-render_ui chunks are ignored.
    expect(stream.push("run-1", [null, { id: "other", index: 0, name: "read_file", args: "{}" }])).toEqual([]);

    // Split render_ui JSON across incremental chunks (unnamed first by index, then id + name).
    const splitAt = Math.floor(fullArgs.length / 2);
    stream.push("run-1", [{ index: 1, args: fullArgs.slice(0, splitAt) }]);
    const streamedEvents = stream.push("run-1", [
      { id: "mc-1", index: 1, name: GENERATIVE_UI_RENDER_TOOL, args: fullArgs.slice(splitAt) }
    ]);
    expect(streamedEvents.length).toBeGreaterThanOrEqual(1);
    expect(streamedEvents[0]?.type).toBe(EventType.ACTIVITY_SNAPSHOT);

    // Start claims the streamed call by modelCallId.
    const startEvents = stream.start("tc-1", fullArgs, "mc-1");
    expect(Array.isArray(startEvents)).toBe(true);

    // End marks the call ready and exposes it via priorCompletedCalls().
    const endEvents = stream.end("tc-1", false, JSON.stringify({ rendered: ["live"], rejected: [] }));
    expect(endEvents.some((e) => e.type === EventType.ACTIVITY_SNAPSHOT)).toBe(true);
    expect(stream.priorCompletedCalls()).toHaveLength(1);
    expect(stream.end("nonexistent", false)).toEqual([]);

    // Unclaimed streamed call gets removed on finish() with a deleteSurface tombstone.
    const orphanArgs = JSON.stringify({ target: "chat", operations: [createSurfaceOp("orphan")] });
    const orphanEvents = stream.push("run-2", [
      { id: "mc-orphan", index: 0, name: GENERATIVE_UI_RENDER_TOOL, args: orphanArgs }
    ]);
    expect(orphanEvents.length).toBe(1);

    // Unfinished claimed call transitions to error on finish().
    stream.start("tc-stuck", JSON.stringify({ target: "chat", operations: [createSurfaceOp("stuck")] }));
    const finishEvents = stream.finish();
    expect(
      finishEvents.some((ev) => {
        const content = (ev as { content?: { operations?: Array<Record<string, unknown>> } }).content;
        return Boolean(content?.operations?.some((op) => "deleteSurface" in op));
      })
    ).toBe(true);
    expect(
      finishEvents.some((ev) => {
        const content = (ev as { content?: { surfaceId?: string; status?: string } }).content;
        return content?.surfaceId === "turn:reply-stream:stuck" && content?.status === "error";
      })
    ).toBe(true);
  });

  test("handles oversized streamed arguments and canonical JSON matching without modelCallId", () => {
    const stream = new RenderUiStream("reply-big");
    const overEvents = stream.push("run-1", [
      { id: "mc-big", index: 0, name: GENERATIVE_UI_RENDER_TOOL, args: "x".repeat(MAX_RENDER_UI_ARGS_CHARS + 50) }
    ]);
    expect(overEvents.length).toBe(1);
    // Subsequent chunks on an oversized call are ignored.
    expect(stream.push("run-1", [{ id: "mc-big", index: 0, args: "more" }])).toEqual([]);

    // Canonical matching when modelCallId is omitted.
    const prettyArgs = JSON.stringify({ target: "chat", operations: [createSurfaceOp("canon")] }, null, 2);
    const compactArgs = JSON.stringify({ target: "chat", operations: [createSurfaceOp("canon")] });
    stream.push("run-2", [{ id: "mc-canon", index: 0, name: GENERATIVE_UI_RENDER_TOOL, args: prettyArgs }]);
    stream.start("tc-canon", compactArgs);
    const endEvents = stream.end("tc-canon", true, "failed");
    expect(endEvents.length).toBeGreaterThanOrEqual(1);
  });
});

describe("labelProjectHistory & agui-events helpers", () => {
  test("labels current user and assigns stable ordinals to other project members while leaving assistant turns plain", () => {
    const labeled = labelProjectHistory(
      [
        { role: "user", content: "First from Bob", userId: "bob" },
        { role: "assistant", content: "Hi Bob", userId: "assistant" },
        { role: "user", content: "From Alice", userId: "alice" },
        { role: "user", content: "From Carol", userId: "carol" },
        { role: "user", content: "Second from Bob", userId: "bob" }
      ],
      "alice"
    );

    expect(labeled[0]?.content).toContain("member 1");
    expect(labeled[0]?.content).toContain("First from Bob");
    expect(labeled[1]).toEqual({ role: "assistant", content: "Hi Bob" });
    expect(labeled[2]?.content).toContain("member you are helping now");
    expect(labeled[3]?.content).toContain("member 2");
    expect(labeled[4]?.content).toContain("member 1");
  });

  test("classifies interrupted RUN_FINISHED events, stop reasons, and custom events", () => {
    expect(interruptedResult()).toBe(AGUI_INTERRUPTED_RESULT);
    expect(interruptedResult("security_change")).toEqual({ interrupted: true, reason: "security_change" });

    const normalFinish = { type: EventType.RUN_FINISHED, threadId: "t", runId: "r" };
    const plainInterrupt = { type: EventType.RUN_FINISHED, threadId: "t", runId: "r", result: { interrupted: true } };
    const reasonInterrupt = {
      type: EventType.RUN_FINISHED,
      threadId: "t",
      runId: "r",
      result: { interrupted: true, reason: "security_change" }
    };
    const badReasonInterrupt = {
      type: EventType.RUN_FINISHED,
      threadId: "t",
      runId: "r",
      result: { interrupted: true, reason: "not_a_real_reason" }
    };

    expect(isAGUIInterruptedFinish({ type: EventType.RUN_STARTED })).toBe(false);
    expect(isAGUIInterruptedFinish(normalFinish)).toBe(false);
    expect(isAGUIInterruptedFinish(plainInterrupt)).toBe(true);
    expect(interruptedFinishReason(normalFinish)).toBeUndefined();
    expect(interruptedFinishReason(plainInterrupt)).toBeUndefined();
    expect(interruptedFinishReason(reasonInterrupt)).toBe("security_change");
    expect(interruptedFinishReason(badReasonInterrupt)).toBeUndefined();
    expect(turnStopReasonOf("tool_context_ended")).toBe("tool_context_ended");
    expect(turnStopReasonOf("bogus")).toBeUndefined();

    expect(
      approvalRequiredEvent({
        approvalId: "a1",
        itemId: "item-1",
        kind: "file_change",
        title: "Write file",
        summary: "Write file /a.txt"
      })
    ).toMatchObject({ type: EventType.CUSTOM, name: "approval_required" });
    expect(
      runtimeNoticeEvent({
        noticeId: "n1",
        title: "Notice",
        message: "Info",
        level: "info",
        createdAt: "2026-12-10T00:00:00.000Z"
      })
    ).toMatchObject({
      type: EventType.CUSTOM,
      name: "runtime_notice"
    });
    expect(
      customEvent("runtime_notice", {
        noticeId: "n2",
        title: "T",
        message: "M",
        level: "warning",
        createdAt: "2026-12-10T00:00:00.000Z"
      })
    ).toMatchObject({
      type: EventType.CUSTOM,
      name: "runtime_notice"
    });
  });
});
