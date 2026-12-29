"use client";

import { reportClassLabels } from "@cogniplane/shared-types";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { listSharedReports, reportPath } from "../../lib/reports-api";
import { summary } from "./report.logic";
import { emptyResultMessage, ReportStatus, ResultValues } from "./report-summary";
import { useReportQuery } from "./use-report-query";

export function SharedReports() {
  const { data, error, retry, offline } = useReportQuery("/reports", listSharedReports);
  if (offline)
    return (
      <p role="status" className="mb-5 text-sm">
        Reconnect to check shared reports.
      </p>
    );
  if (error)
    return (
      <button className="mb-5 text-sm underline" type="button" onClick={retry}>
        Could not check shared reports. Try again
      </button>
    );
  if (!data?.length) return null;
  return (
    <section aria-labelledby="shared-reports" className="mb-7">
      <h2 id="shared-reports" className="mb-3 font-heading font-semibold">
        Reports shared with you
      </h2>
      <div className="divide-y divide-outline-variant rounded-xl border border-outline-variant bg-surface">
        {data.map(({ reportId, latest, timing, title }) => (
          <Link
            key={reportId}
            href={reportPath(reportId, latest?.publicationId)}
            prefetch={false}
            className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 px-4 py-4 first:rounded-t-xl last:rounded-b-xl hover:bg-surface-container-low focus-visible:outline-2 focus-visible:outline-brand sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:px-5"
          >
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="font-semibold [overflow-wrap:anywhere]">{latest?.title ?? title}</h3>
                <ReportStatus timing={timing} />
              </div>
              <p className="mt-1 text-sm text-on-surface-variant">
                {latest ? summary(latest).period : emptyResultMessage(timing)}
              </p>
            </div>
            <div className="min-w-0 sm:max-w-xs sm:text-right">
              {latest && (
                <>
                  <ResultValues result={latest} compact />
                  <p className="mt-1 text-xs text-on-surface-variant">
                    {reportClassLabels[latest.classification]} ·{" "}
                    {latest.permissions?.length ? "Reviewed uses" : "View only"}
                  </p>
                </>
              )}
            </div>
            <ChevronRight
              className="col-start-2 row-span-2 row-start-1 size-5 text-brand-strong sm:col-start-3 sm:row-span-1"
              aria-hidden
            />
          </Link>
        ))}
      </div>
    </section>
  );
}
