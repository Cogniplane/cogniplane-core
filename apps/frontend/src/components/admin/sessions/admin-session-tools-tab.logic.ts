import {
  displayedToolStatus,
  type AdminSessionDetailMessageToolResult,
  type AdminSessionDetailToolEvent
} from "@cogniplane/shared-types";

export type UnifiedRow =
  | {
      source: "event";
      key: string;
      title: string;
      kind: string;
      createdAt: string;
      durationMs: number | null;
      data: AdminSessionDetailToolEvent;
    }
  | {
      source: "result";
      key: string;
      title: string;
      kind: string;
      createdAt: string;
      durationMs: number | null;
      data: AdminSessionDetailMessageToolResult;
      /** From displayedToolStatus. `data.status` keeps what was stored. */
      displayStatus: string;
    };

export type ToolListKey = "toolEvents" | "messageToolResults";

export type ToolTimelineWindow = {
  /**
   * Time (epoch ms) of the last row that the tab can show, or null when it
   * can show all loaded rows.
   */
  until: number | null;
  /** The lists whose next page moves `until` forward. */
  next: ToolListKey[];
};

/**
 * The part of the merged tool timeline that is complete.
 *
 * The backend pages tool events and tool results apart, and their pages have
 * different lengths. Past the last loaded row of a list that has more rows,
 * the other list can show calls without the rows between them. The window
 * ends at the earliest such row, so the tab shows a continuous timeline and a
 * later page only adds rows at its end. `next` names the list or lists that
 * end there: loading them moves the window forward.
 */
export function toolTimelineWindow(input: {
  toolEvents: Pick<AdminSessionDetailToolEvent, "createdAt">[];
  messageToolResults: Pick<AdminSessionDetailMessageToolResult, "createdAt">[];
  hasMore: Record<ToolListKey, boolean>;
}): ToolTimelineWindow {
  const ends: { key: ToolListKey; end: number }[] = [];
  for (const key of ["toolEvents", "messageToolResults"] as const) {
    if (!input.hasMore[key]) continue;
    const last = input[key][input[key].length - 1];
    // A list with a next page has loaded rows. Without one, show nothing of
    // the other list until this list loads.
    ends.push({ key, end: last ? Date.parse(last.createdAt) : Number.NEGATIVE_INFINITY });
  }
  if (ends.length === 0) return { until: null, next: [] };
  const until = Math.min(...ends.map((entry) => entry.end));
  return { until, next: ends.filter((entry) => entry.end === until).map((entry) => entry.key) };
}

/**
 * Merge tool events (runtime lifecycle signals) and message tool results
 * (per-message redacted payloads) into a single time-ordered list. Two
 * sources, one timeline. Sort by createdAt ascending so the operator
 * reads top-down chronologically.
 *
 * Each tool result carries the status of its message (`messageStatus`). The
 * messages are paged apart from the tool results, so the loaded messages
 * cannot tell whether the turn of a call has ended.
 *
 * `until` (see toolTimelineWindow) drops the rows after that time.
 */
export function buildToolRows(
  toolEvents: AdminSessionDetailToolEvent[],
  toolResults: AdminSessionDetailMessageToolResult[],
  until: number | null = null
): UnifiedRow[] {
  const rows: UnifiedRow[] = [
    ...toolEvents.map(
      (evt, idx): UnifiedRow => ({
        source: "event",
        key: `event-${evt.toolCallId}-${idx}`,
        title: evt.title,
        kind: evt.kind,
        createdAt: evt.createdAt,
        durationMs: evt.durationMs,
        data: evt
      })
    ),
    ...toolResults.map(
      (tr): UnifiedRow => ({
        source: "result",
        key: `result-${tr.toolResultId}`,
        title: tr.title || tr.toolName || tr.commandText || "tool",
        kind: tr.kind,
        createdAt: tr.createdAt,
        durationMs: tr.durationMs,
        data: tr,
        displayStatus: displayedToolStatus(tr.status, tr.messageStatus)
      })
    )
  ];
  const shown = until == null ? rows : rows.filter((row) => Date.parse(row.createdAt) <= until);
  shown.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  return shown;
}

/** Pretty-print a duration in ms — sub-second as "Xms", else "X.XXs". */
export function formatToolDuration(ms: number | null): string {
  if (ms == null) return "—";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}
