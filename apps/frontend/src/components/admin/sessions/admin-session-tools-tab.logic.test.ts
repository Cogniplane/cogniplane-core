import { describe, expect, test } from "vitest";

import type {
  AdminSessionDetailMessageToolResult,
  AdminSessionDetailToolEvent
} from "@cogniplane/shared-types";

import {
  buildToolRows,
  toolTimelineWindow,
  formatToolDuration
} from "./admin-session-tools-tab.logic";

function makeEvent(
  partial: Partial<AdminSessionDetailToolEvent> & { createdAt: string; toolCallId: string }
): AdminSessionDetailToolEvent {
  return {
    toolCallId: partial.toolCallId,
    title: partial.title ?? "evt",
    kind: partial.kind ?? "function",
    phase: partial.phase ?? "completed",
    status: partial.status ?? "ok",
    createdAt: partial.createdAt,
    durationMs: partial.durationMs ?? null,
    messageId: partial.messageId ?? null,
    approvalId: partial.approvalId ?? null,
    payload: partial.payload ?? null
  } as AdminSessionDetailToolEvent;
}

function makeResult(
  partial: Partial<AdminSessionDetailMessageToolResult> & { createdAt: string; toolResultId: string }
): AdminSessionDetailMessageToolResult {
  return {
    toolResultId: partial.toolResultId,
    messageId: partial.messageId ?? "m1",
    messageStatus: partial.messageStatus ?? null,
    title: partial.title ?? "",
    kind: partial.kind ?? "function",
    status: partial.status ?? "completed",
    createdAt: partial.createdAt,
    durationMs: partial.durationMs ?? null,
    toolName: partial.toolName ?? null,
    serverName: partial.serverName ?? null,
    commandText: partial.commandText ?? null,
    cwd: partial.cwd ?? null,
    exitCode: partial.exitCode ?? null,
    inputText: partial.inputText ?? null,
    outputText: partial.outputText ?? null
  } as AdminSessionDetailMessageToolResult;
}

describe("buildToolRows", () => {
  test("merges events and results sorted ascending by createdAt", () => {
    const events = [
      makeEvent({ toolCallId: "c1", createdAt: "2026-05-09T10:00:00Z", title: "first" }),
      makeEvent({ toolCallId: "c2", createdAt: "2026-05-09T12:00:00Z", title: "third" })
    ];
    const results = [
      makeResult({ toolResultId: "r1", createdAt: "2026-05-09T11:00:00Z", title: "second" })
    ];
    const rows = buildToolRows(events, results);
    expect(rows.map((r) => r.title)).toEqual(["first", "second", "third"]);
  });

  test("falls back through title → toolName → commandText → 'tool' for results", () => {
    const results = [
      makeResult({ toolResultId: "a", createdAt: "1", title: "explicit" }),
      makeResult({ toolResultId: "b", createdAt: "2", toolName: "named-tool" }),
      makeResult({ toolResultId: "c", createdAt: "3", commandText: "ls -la" }),
      makeResult({ toolResultId: "d", createdAt: "4" })
    ];
    const rows = buildToolRows([], results);
    expect(rows.map((r) => r.title)).toEqual(["explicit", "named-tool", "ls -la", "tool"]);
  });

  test("preserves source discriminator on each row", () => {
    const rows = buildToolRows(
      [makeEvent({ toolCallId: "c1", createdAt: "1" })],
      [makeResult({ toolResultId: "r1", createdAt: "2" })]
    );
    expect(rows.map((r) => r.source)).toEqual(["event", "result"]);
  });

  test("derives the shown status of a result from the message status that comes with the row", () => {
    const rows = buildToolRows([], [
      makeResult({ toolResultId: "ended", createdAt: "1", status: "in_progress", messageStatus: "completed" }),
      makeResult({ toolResultId: "running", createdAt: "2", status: "in_progress", messageStatus: "streaming" }),
      // An older backend sends no message status: the stored status is shown.
      makeResult({ toolResultId: "unknown", createdAt: "3", status: "in_progress", messageStatus: null }),
      makeResult({ toolResultId: "done", createdAt: "4", status: "failed", messageStatus: "completed" })
    ]);
    expect(rows.map((row) => row.source === "result" && row.displayStatus)).toEqual([
      "interrupted", "in_progress", "in_progress", "failed"
    ]);
  });
});

describe("toolTimelineWindow", () => {
  const at = (iso: string) => ({ createdAt: iso });
  const events = [at("2026-05-09T10:00:00Z"), at("2026-05-09T10:10:00Z")];
  const results = [at("2026-05-09T10:01:00Z"), at("2026-05-09T10:04:00Z")];

  test("has no end when both lists are complete", () => {
    expect(toolTimelineWindow({ toolEvents: events, messageToolResults: results, hasMore: { toolEvents: false, messageToolResults: false } }))
      .toEqual({ until: null, next: [] });
  });

  test("ends at the last row of the only list that has more rows", () => {
    // The events are complete to the end of the session. The results stop at 10:04.
    expect(toolTimelineWindow({ toolEvents: events, messageToolResults: results, hasMore: { toolEvents: false, messageToolResults: true } }))
      .toEqual({ until: Date.parse("2026-05-09T10:04:00Z"), next: ["messageToolResults"] });
  });

  test("ends at the list that stops first, and names that list as the next to load", () => {
    expect(toolTimelineWindow({ toolEvents: events, messageToolResults: results, hasMore: { toolEvents: true, messageToolResults: true } }))
      .toEqual({ until: Date.parse("2026-05-09T10:04:00Z"), next: ["messageToolResults"] });
    expect(toolTimelineWindow({
      toolEvents: [at("2026-05-09T10:00:00Z")], messageToolResults: results, hasMore: { toolEvents: true, messageToolResults: true }
    })).toEqual({ until: Date.parse("2026-05-09T10:00:00Z"), next: ["toolEvents"] });
  });

  test("names both lists when they stop at the same time", () => {
    expect(toolTimelineWindow({
      toolEvents: [at("2026-05-09T10:04:00Z")], messageToolResults: results, hasMore: { toolEvents: true, messageToolResults: true }
    })).toEqual({ until: Date.parse("2026-05-09T10:04:00Z"), next: ["toolEvents", "messageToolResults"] });
  });

  test("buildToolRows keeps the rows up to the end of the window, the end included", () => {
    const rows = buildToolRows(
      [
        makeEvent({ toolCallId: "c1", createdAt: "2026-05-09T10:00:00Z", title: "event before" }),
        makeEvent({ toolCallId: "c2", createdAt: "2026-05-09T10:10:00Z", title: "event after" })
      ],
      [
        makeResult({ toolResultId: "r1", createdAt: "2026-05-09T10:01:00Z", title: "result before" }),
        makeResult({ toolResultId: "r2", createdAt: "2026-05-09T10:04:00Z", title: "result at the end" })
      ],
      Date.parse("2026-05-09T10:04:00Z")
    );
    expect(rows.map((row) => row.title)).toEqual(["event before", "result before", "result at the end"]);
  });
});

describe("formatToolDuration", () => {
  test("nullish renders as em dash", () => {
    expect(formatToolDuration(null)).toBe("—");
  });

  test("sub-second renders as integer ms", () => {
    expect(formatToolDuration(120)).toBe("120ms");
    expect(formatToolDuration(0)).toBe("0ms");
    expect(formatToolDuration(999)).toBe("999ms");
  });

  test("≥1s renders as two-decimal seconds", () => {
    expect(formatToolDuration(1000)).toBe("1.00s");
    expect(formatToolDuration(2345)).toBe("2.35s");
  });
});
