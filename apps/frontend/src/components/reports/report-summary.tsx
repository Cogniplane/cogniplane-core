import type { PublishedResult, ReportTiming } from "@cogniplane/shared-types";
import { CircleCheck, Clock3, History, PauseCircle } from "lucide-react";
import { displayField, summary } from "./report.logic";

const labels = {
  current: "Current",
  skipped: "Update skipped",
  late: "Refresh late",
  failed: "Refresh failed",
  paused: "Updates paused",
  retired: "Retired",
  unscheduled: "On demand",
  latest_withdrawn: "Latest result withdrawn",
  waiting: "Awaiting result"
};

export function emptyResultMessage(timing: ReportTiming) {
  if (timing.state === "retired") return "No result is available.";
  return timing.latestWithdrawn ? "No replacement result is available." : "No result is available yet.";
}

export function ReportStatus({ timing, earlier = false }: { timing: ReportTiming; earlier?: boolean }) {
  const current = !earlier && timing.state === "current";
  const warning = !earlier && ["failed", "late", "skipped", "latest_withdrawn"].includes(timing.state);
  const Icon = earlier ? History : current ? CircleCheck : timing.state === "paused" ? PauseCircle : Clock3;
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium ${current ? "bg-success-surface text-success" : warning ? "bg-warning-surface text-warning" : "bg-surface-container text-on-surface-variant"}`}
    >
      <Icon className="size-4 shrink-0" aria-hidden />
      {earlier ? "Earlier period" : labels[timing.state]}
      {!earlier && timing.latestWithdrawn && " · Latest result withdrawn"}
    </span>
  );
}

export function ResultValues({ result, compact = false }: { result: PublishedResult; compact?: boolean }) {
  const { fields } = summary(result);
  return (
    <dl className="flex flex-wrap gap-x-7 gap-y-3 [overflow-wrap:anywhere]">
      {(compact ? fields.slice(0, 1) : fields).map((field) => (
        <div key={field.label} className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <dt className="font-medium text-on-surface-variant">{field.label}</dt>
          <dd
            className={`font-heading font-semibold tabular-nums tracking-tight ${compact || fields.length > 1 ? "text-xl" : "text-3xl"}`}
          >
            {displayField(field)}
          </dd>
        </div>
      ))}
    </dl>
  );
}
