"use client";

import { useId, useMemo, useState } from "react";
import { ChevronDown, ChevronUp, ChevronsUpDown, Loader2 } from "lucide-react";

import { fetchMessageFeedback } from "../lib/message-feedback-api";
import { isRouteNotFoundError, toRouteUnavailableMessage } from "../lib/error-utils";
import { queryKeys } from "../lib/query-keys";
import { DayRangePicker, ReportStatCard, ViewToggle } from "./report-primitives";
import { HINT } from "../lib/ui-tokens";
import { Button } from "./ui/button";
import { useUsageReport } from "./use-usage-report";

const STAT_CARD =
  "rounded-lg border border-outline-variant bg-surface-container-lowest p-4";

export function MessageFeedbackSection() {
  const [view, setView] = useState<"day" | "model">("day");
  const { days, changeDays, query, report } = useUsageReport(queryKeys.admin.messageFeedback, fetchMessageFeedback);
  const errorId = useId();
  const stats = report?.usage;
  const available = !isRouteNotFoundError(query.error, "GET", "/admin/message-feedback");
  const error = query.error
    ? toRouteUnavailableMessage(query.error, { method: "GET", pathPrefix: "/admin/message-feedback", featureName: "Message feedback reporting", fallback: "Failed to load feedback data." })
    : null;

  const totals = stats?.totals;

  return (
    <section aria-label="Message feedback report" id="message-feedback" className="flex min-w-0 flex-col gap-5 pt-5">
      {available ? (
        <div className="flex flex-wrap items-center gap-3 pt-2 pb-1">
          <DayRangePicker value={days} onChange={changeDays} />
          <ViewToggle options={[{ id: "day", label: "Over time" }, { id: "model", label: "By model" }]} value={view} onChange={setView} />
        </div>
      ) : null}

      <div className="space-y-2 text-sm">
        <Button type="button" variant="outline" className="relative w-44" aria-disabled={query.isFetching} aria-busy={query.isFetching} aria-describedby={error ? errorId : undefined} onClick={() => { if (!query.isFetching) void query.refetch({ cancelRefetch: false }); }}>
          {query.isFetching ? <Loader2 aria-hidden="true" className="absolute left-2 size-4 animate-spin motion-reduce:animate-none" /> : null}
          Reload feedback
        </Button>
        <p role="status" className="text-on-surface-variant">
          {query.isFetching
            ? report ? `Loading the last ${days} days. Showing the previous ${report.days}-day report until the read succeeds.` : `Loading feedback for the last ${days} days.`
            : report ? `Showing the last ${report.days} days. Loaded ${report.loadedAt.replace("T", " ").slice(0, 19)} UTC.` : null}
        </p>
        {error ? <p id={errorId} role="alert" className="max-w-prose text-danger">{error}{report ? ` The last ${days} days could not be loaded. The ${report.days}-day report below has not been updated.` : ""}</p> : null}
        <p className="max-w-prose text-on-surface-variant">Includes rated responses only. The period uses when feedback was given. Daily totals use UTC.</p>
      </div>

      {totals ? (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <ReportStatCard
              label="Positive rate"
              value={totals.ratePercent != null ? `${totals.ratePercent}%` : "—"}
              detail={`${totals.total} rated ${totals.total === 1 ? "response" : "responses"}`}
            />
            <ReportStatCard
              label="Thumbs up"
              value={String(totals.thumbsUp)}
              detail="Positive feedback"
            />
            <ReportStatCard
              label="Thumbs down"
              value={String(totals.thumbsDown)}
              detail="Negative feedback"
            />
          </div>

          {view === "day" && stats && stats.daily.length > 0 ? (
            <div className={`${STAT_CARD} min-w-0 p-4 sm:p-5`}>
              <h2 className="mb-3 font-heading text-base font-semibold">Daily breakdown</h2>
              <FeedbackTable
                rows={stats.daily.map((row) => ({
                  key: row.date,
                  label: row.date,
                  thumbsUp: row.thumbsUp,
                  thumbsDown: row.thumbsDown,
                  rate:
                    row.thumbsUp + row.thumbsDown > 0
                      ? Math.round((row.thumbsUp / (row.thumbsUp + row.thumbsDown)) * 100)
                      : null
                }))}
                firstColLabel="Date"
              />
            </div>
          ) : null}

          {view === "model" && stats && stats.byModel.length > 0 ? (
            <div className={`${STAT_CARD} min-w-0 p-4 sm:p-5`}>
              <h2 className="mb-3 font-heading text-base font-semibold">By model</h2>
              <FeedbackTable
                rows={stats.byModel.map((row) => ({
                  key: row.modelName,
                  label: row.modelName,
                  thumbsUp: row.thumbsUp,
                  thumbsDown: row.thumbsDown,
                  rate: row.ratePercent
                }))}
                firstColLabel="Model"
              />
            </div>
          ) : null}
        </>
      ) : null}

      {report && totals?.total === 0 ? (
        <p className={HINT}>No feedback recorded in the displayed {report.days}-day report.</p>
      ) : null}
    </section>
  );
}

type FeedbackRow = {
  key: string;
  label: string;
  thumbsUp: number;
  thumbsDown: number;
  rate: number | null;
};

type FeedbackSortColumn = "label" | "thumbsUp" | "thumbsDown" | "rate";
type FeedbackSortCriterion = { column: FeedbackSortColumn; dir: "asc" | "desc" };

const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function toggleSortCriterion(
  current: readonly FeedbackSortCriterion[],
  column: FeedbackSortColumn,
  descFirst: boolean,
  multi: boolean
): FeedbackSortCriterion[] {
  const first: "asc" | "desc" = descFirst ? "desc" : "asc";
  const second: "asc" | "desc" = descFirst ? "asc" : "desc";
  const existing = current.find((entry) => entry.column === column);
  const nextEntry: FeedbackSortCriterion | null = !existing
    ? { column, dir: first }
    : existing.dir === first
      ? { column, dir: second }
      : null;
  if (!multi) return nextEntry ? [nextEntry] : [];
  if (!existing) return [...current, { column, dir: first }];
  if (!nextEntry) return current.filter((entry) => entry.column !== column);
  return current.map((entry) => (entry.column === column ? nextEntry : entry));
}

function compareFeedbackColumn(a: FeedbackRow, b: FeedbackRow, criterion: FeedbackSortCriterion): number {
  const factor = criterion.dir === "asc" ? 1 : -1;
  switch (criterion.column) {
    case "label":
      return naturalCollator.compare(a.label, b.label) * factor;
    case "thumbsUp":
      return (a.thumbsUp - b.thumbsUp) * factor;
    case "thumbsDown":
      return (a.thumbsDown - b.thumbsDown) * factor;
    case "rate": {
      // null rates always sort last regardless of direction.
      if (a.rate === null && b.rate === null) return 0;
      if (a.rate === null) return 1;
      if (b.rate === null) return -1;
      return (a.rate - b.rate) * factor;
    }
  }
}

function FeedbackTable(props: { rows: FeedbackRow[]; firstColLabel: string }) {
  const [sorting, setSorting] = useState<FeedbackSortCriterion[]>([]);

  const columns = useMemo(
    () => [
      { id: "label" as const, header: props.firstColLabel, descFirst: false },
      { id: "thumbsUp" as const, header: "Up", descFirst: true },
      { id: "thumbsDown" as const, header: "Down", descFirst: true },
      { id: "rate" as const, header: "Rate", descFirst: true }
    ],
    [props.firstColLabel]
  );

  const sortedRows = useMemo(() => {
    if (sorting.length === 0) return props.rows;
    return [...props.rows].sort((a, b) => {
      for (const criterion of sorting) {
        const diff = compareFeedbackColumn(a, b, criterion);
        if (diff !== 0) return diff;
      }
      return 0;
    });
  }, [props.rows, sorting]);

  return (
    <table className="w-full table-fixed border-collapse text-sm tabular-nums">
      <caption className="sr-only">Feedback by {props.firstColLabel.toLowerCase()}. Rate is the percentage of rated responses that are positive.</caption>
      <colgroup><col className="w-[34%]" /><col className="w-[22%]" /><col className="w-[22%]" /><col className="w-[22%]" /></colgroup>
      <thead>
        <tr className="text-left text-on-surface-faint">
          {columns.map((column) => {
            const sorted = sorting.find((entry) => entry.column === column.id)?.dir ?? false;
            return (
              <th key={column.id} scope="col" aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : "none"} className="p-1 text-left font-medium">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={`${column.header}${sorted ? `, sorted ${sorted === "asc" ? "ascending" : "descending"}` : ", not sorted"}`}
                  onClick={(event) =>
                    setSorting((current) => toggleSortCriterion(current, column.id, column.descFirst, event.shiftKey))
                  }
                  className="max-w-full gap-0.5 px-0 text-on-surface-variant has-[>svg]:px-0"
                >
                  {column.header}
                  {sorted === "asc" ? (
                    <ChevronUp className="size-2.5" aria-hidden="true" />
                  ) : sorted === "desc" ? (
                    <ChevronDown className="size-2.5" aria-hidden="true" />
                  ) : (
                    <ChevronsUpDown className="size-2.5 opacity-40" aria-hidden="true" />
                  )}
                </Button>
              </th>
            );
          })}
        </tr>
      </thead>
      <tbody>
        {sortedRows.map((row) => (
          <tr key={row.key} className="border-t border-outline-variant">
            <td className="p-1 py-2 align-top [overflow-wrap:anywhere]">{row.label}</td>
            <td className="p-1 py-2 align-top [overflow-wrap:anywhere]">
              <span className="text-success">{row.thumbsUp}</span>
            </td>
            <td className="p-1 py-2 align-top [overflow-wrap:anywhere]">
              <span className="text-danger">{row.thumbsDown}</span>
            </td>
            <td className="p-1 py-2 align-top [overflow-wrap:anywhere]">
              {row.rate != null ? `${row.rate}%` : "—"}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
