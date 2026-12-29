"use client";

import type { RefreshProblem } from "@cogniplane/shared-types";
import { useState } from "react";
import { triggerApplicationRun, uploadDatasetCsvSnapshot } from "../../lib/applications-api";
import { Button } from "../ui/button";
import { reportTime } from "../reports/report.logic";

const causes = {
  stale: "The CSV was too old for this refresh.",
  input: "The worker could not use the CSV. Check the file and its required columns.",
  review: "Publication needs a new review. Ask the author or an administrator to submit the current terms.",
  failed: "The refresh failed. Check the run history and resolve the cause before retrying.",
  overdue: "The scheduled update is late. Check that a worker is available.",
  access: "You need access to the source."
};

type Props = {
  problem: RefreshProblem;
  datasetId: string;
  timezone?: string;
  available: boolean;
  busy: boolean;
  save: (action: () => Promise<unknown>, message: string) => Promise<void>;
};

export function RefreshRecovery({ problem, datasetId, timezone = "UTC", available, busy, save }: Props) {
  const { runId, canUpload, sourceOwner, sourceVerifiedAt, referenceTime, cause, retrying } = problem;
  const inputIssue = cause === "stale" || cause === "input";
  const [uploaded, setUploaded] = useState(false);
  return (
    <section
      aria-labelledby="recovery-title"
      className="space-y-3 rounded-xl border border-warning/30 bg-warning-surface p-4 text-sm [overflow-wrap:anywhere]"
    >
      <h3 id="recovery-title" className="font-heading text-base font-semibold">
        {retrying ? "Refresh in progress" : "Report update needed"}
      </h3>
      <p>
        {problem.inputIssue
          ? problem.inputIssue + " Correct the CSV or ask the author to revise the input type."
          : (problem.failureAdvice ?? causes[cause])}{" "}
        {referenceTime && (
          <>
            Expected for <time dateTime={referenceTime}>{reportTime(referenceTime, timezone)}</time>.
          </>
        )}
      </p>
      <p>
        {sourceVerifiedAt ? (
          <>
            Last published source verified <time dateTime={sourceVerifiedAt}>{reportTime(sourceVerifiedAt, timezone)}</time>.
          </>
        ) : (
          "No previous publication is available."
        )}
      </p>
      {inputIssue && !canUpload && (
        <p>Ask {sourceOwner || "the data owner"} to upload a current CSV or grant you upload access.</p>
      )}
      {inputIssue && canUpload && !retrying && (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const file = data.get("file");
            if (!(file instanceof File)) return;
            const at = String(data.get("sourceTime"));
            void save(async () => {
              await uploadDatasetCsvSnapshot(datasetId, file, new Date(at).toISOString());
              setUploaded(true);
            }, "CSV uploaded. Retry the refresh to publish a new result.");
          }}
        >
          <p>
            Replace the CSV for <strong>{problem.sourceName}</strong>. Other reports that use this source can also use the
            new file. A CSV with a later source time takes precedence, even if you uploaded it earlier.
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <label className="min-w-0 flex-1 basis-52 font-medium">
              Replacement CSV
              <input
                name="file"
                type="file"
                accept=".csv,text/csv"
                required
                className="mt-1 block w-full rounded-md border border-input bg-control p-2 text-sm file:mr-2 file:font-semibold"
              />
            </label>
            <label className="min-w-0 font-medium">
              Source time (local) · {Intl.DateTimeFormat().resolvedOptions().timeZone}
              <input
                name="sourceTime"
                type="datetime-local"
                required
                className="mt-1 block w-full min-w-0 rounded-md border border-input bg-control p-2 text-sm"
              />
            </label>
            <Button disabled={busy} variant="outline" type="submit">
              Upload CSV
            </Button>
          </div>
        </form>
      )}
      {runId && !retrying && !problem.needsReview && cause !== "review" && (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            disabled={busy || !available}
            onClick={() => void save(() => triggerApplicationRun(problem.applicationId, runId), "Refresh queued.")}
          >
            Retry refresh
          </Button>
          <span>
            {uploaded
              ? "Uses the replacement CSV if it is the latest eligible file."
              : "Uses the latest eligible source and the current time."}
          </span>
        </div>
      )}
    </section>
  );
}
