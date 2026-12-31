"use client";

import { useCallback, useContext, useState } from "react";
import { reportClassLabels } from "@cogniplane/shared-types";
import { listSharedReports, reportPath } from "../lib/reports-api";
import { reportTime, summary } from "./reports/report.logic";
import { ReportStatus, ResultValues } from "./reports/report-summary";
import { useReportQuery } from "./reports/use-report-query";
import { COMMAND_HELP, sessionCommand, type SessionCommand } from "./session-commands";
import { SessionActions } from "./workspace-session";
import { Button } from "./ui/button";

// Never insert publication data in the transcript, draft or model context.
// The reader query hides data on tab restore until access is checked again.
export function PublishedReports({ title }: { title: string }) {
  const { data, error, offline, retry } = useReportQuery("/reports", listSharedReports);
  if (offline || error) return <button type="button" className="underline" onClick={retry}>Reports unavailable. Retry</button>;
  if (!data) return <p>Checking shared reports…</p>;
  const reports = title ? data.filter(r => (r.latest?.title ?? r.title) === title) : data;
  if (!reports.length) return <p>{title ? "No shared report matches that title." : "No shared reports."}</p>;
  return <div className="space-y-3">
    {reports.map(({ reportId, latest, title: name, timing }) => (
      <section key={reportId} className="space-y-1">
        <a className="font-medium underline" href={reportPath(reportId, latest?.publicationId)}>
          {latest?.title ?? name ?? "Open report"}
        </a>{" "}
        <ReportStatus timing={timing} />
        {latest && !timing.latestWithdrawn && timing.state !== "latest_withdrawn" && <>
          <p>{summary(latest).period} · {reportClassLabels[latest.classification]} · Source verified {reportTime(latest.sourceVerifiedAt, timing.timezone)}</p>
          <ResultValues result={latest} />
        </>}
      </section>
    ))}
  </div>;
}

export function useSessionCommands(value: string) {
  const actions = useContext(SessionActions);
  const [command, setCommand] = useState<SessionCommand | "failed" | null>(null);
  const dismiss = useCallback(() => setCommand(null), []);
  function runCommand(text: string) {
    const local = actions && sessionCommand(text);
    if (!local) return false;
    setCommand(local);
    if (local === "/refresh") {
      void actions.refresh().catch(() => setCommand(current => current === local ? "failed" : current));
    }
    return true;
  }

  const report = command === "/help" ? COMMAND_HELP
    : command === "failed" ? "Could not refresh session details."
    : command === "/files" ? actions?.reports?.files
    : command === "/usage" ? actions?.reports?.usage
    : command === "/reports" || command === "/report" || command?.startsWith("/report ")
      ? <PublishedReports key={command} title={command.startsWith("/report ") ? command.slice(8) : ""} />
    : command ? actions?.reports?.overview : null;
  const result = actions && (command || value.startsWith("/")) ? (
    <div role="status" className="flex items-start gap-2 py-1 text-sm text-on-surface-variant">
      <div className="min-w-0 flex-1 break-words">
        {command ? report ?? "Session details unavailable. Try /refresh."
          : sessionCommand(value) ? "This shortcut runs here without sending a message." : COMMAND_HELP}
      </div>
      {command && <Button type="button" size="sm" variant="ghost" onClick={dismiss}>Dismiss</Button>}
    </div>
  ) : null;
  return { runCommand, dismiss, result };
}
