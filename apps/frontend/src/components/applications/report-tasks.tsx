"use client";

import { permits } from "@cogniplane/shared-types";
import { useReportQuery } from "../reports/use-report-query";
import Link from "next/link";
import { reportTasks } from "../../lib/applications-api";
import { Maintenance } from "./work-controls";

const labels = {
  stale: "CSV is out of date",
  input: "Check the CSV",
  review: "Check publication approval",
  failed: "Refresh failed",
  overdue: "Scheduled update is late",
  access: "Source access needed"
};

export function ReportTasks() {
  const query = useReportQuery("/report-tasks", reportTasks);
  if (query.error)
    return (
      <button type="button" className="mb-4 text-sm underline" onClick={query.retry}>
        Could not check report tasks. Try again
      </button>
    );
  const data = query.data;
  if (!data || (!data.assignments.length && !data.refreshes.length)) return null;
  return (
    <section aria-labelledby="report-tasks" className="mb-6 border-l-2 border-warning pl-4 text-sm">
      <h2 id="report-tasks" className="font-heading text-base font-semibold">
        Reports that need attention
      </h2>
      <ul className="divide-y divide-outline-variant">
        {data.assignments.map((app) => (
          <li key={app.applicationId} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div className="min-w-0 [overflow-wrap:anywhere]">
              <p className="font-semibold">{app.name}</p>
              <p className="text-on-surface-variant">
                {permits(app.access, "accept")
                  ? "You have a maintenance offer."
                  : "No active maintainer. Choose a successor with source access."}
              </p>
            </div>
            <Maintenance
              key={app.responsibilityVersion}
              app={app}
              refresh={async () => {
                query.recheck();
              }}
            />
          </li>
        ))}
        {data.refreshes.map((item) => (
          <li key={item.applicationId} className="py-3 [overflow-wrap:anywhere]">
            {item.cause === "access" ? (
              <>
                <p className="font-semibold">{item.name}</p>
                <p>Ask {item.sourceOwner || "your data owner"} for source access before you can maintain this report.</p>
              </>
            ) : (
              <Link
                prefetch={false}
                className="group flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-sm focus-visible:outline-2 focus-visible:outline-brand"
                href={
                  "/applications/" +
                  encodeURIComponent(item.applicationId) +
                  (item.runId ? "?run=" + encodeURIComponent(item.runId) : "")
                }
              >
                <span className="font-semibold text-brand-strong group-hover:underline">{item.name}</span>
                <span className="text-on-surface-variant">{item.retrying ? "Refreshing…" : labels[item.cause]}</span>
              </Link>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
