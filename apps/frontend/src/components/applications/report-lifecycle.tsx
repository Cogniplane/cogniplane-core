"use client";

import Link from "next/link";
import { useState } from "react";
import type { PublicationReview, ReportLifecycleChange } from "@cogniplane/shared-types";
import { changeReportLifecycle } from "../../lib/applications-api";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

const labels = {
  pause: "Pause delivery",
  resume: "Resume delivery",
  retire: "Retire report",
  replace: "Replace report"
};
const effects = {
  pause:
    "Scheduled and event-triggered calculations stop. Readers keep their saved results. Runs already in progress and manual checks stay internal, even after you resume.",
  resume:
    "Delivery resumes under the current approval. The next scheduled run skips missed dates. Closed audiences stay closed.",
  retire:
    "Automatic calculations and publication stop permanently. Current readers keep history while eligible. New members cannot join. Pending reviews end.",
  replace:
    "This report retires permanently. Readers keep eligible history. Only readers who can open the successor will see its link. Access does not transfer."
};

export type LifecycleDraft = {
  action?: ReportLifecycleChange["action"];
  targetId: string;
  reason: string;
};

export function ReportLifecycle({
  review,
  busy,
  draft,
  update,
  save
}: {
  draft: LifecycleDraft;
  update: (draft: LifecycleDraft) => void;
  review: PublicationReview;
  busy: boolean;
  save: (action: () => Promise<void>) => Promise<void>;
}) {
  const { action, targetId, reason } = draft;
  const [confirmed, setConfirmed] = useState(false);
  const { lifecycle } = review;
  if (!lifecycle) return null;
  const { state, version } = lifecycle;
  const choices: ReportLifecycleChange["action"][] =
    state === "retired" ? [] : [state === "active" ? "pause" : "resume", "retire"];
  const target = lifecycle.targets?.find((t) => t.contractId === targetId);
  if (lifecycle.targets?.length && !lifecycle.successorId) choices.push("replace");
  const select = (next?: ReportLifecycleChange["action"]) => {
    update({ action: next, targetId: "", reason: "" });
    setConfirmed(false);
  };
  return (
    <section className="space-y-3 border-t border-outline-variant pt-4">
      <h2 className="font-semibold">Delivery · Approved revision {review.approvedRevision}</h2>
      {state !== "active" && (
        <p role="status">
          {state === "paused" ? "Delivery paused" : lifecycle.successorId ? "Report replaced" : "Report retired"}. Scheduled calculations have stopped.
        </p>
      )}
      {lifecycle.resumeBlocked && <p role="status" className="text-warning">{lifecycle.resumeBlocked}</p>}
      {!!lifecycle.events?.length && (
        <details>
          <summary className="cursor-pointer font-medium text-brand-strong">
            Delivery changes · {lifecycle.events.length} most recent
          </summary>
          <ol className="mt-2 max-h-96 divide-y divide-outline-variant overflow-auto">
            {lifecycle.events.map((event, index) => (
              <li className="space-y-1 py-2" key={index}>
                <strong>
                  {
                    {
                      pause: "Paused",
                      resume: "Resumed",
                      retire: "Retired",
                      replace: "Replaced",
                      close: "Closed to new readers"
                    }[event.action]
                  }{" "}
                  · Revision {event.revision}
                </strong>
                <p>
                  {event.actor} · <time dateTime={event.changedAt}>{new Date(event.changedAt).toLocaleString()}</time>
                </p>
                <p className="whitespace-pre-wrap">{event.reason}</p>
                {event.successorId && event.successorId === lifecycle.successorId && lifecycle.successorTitle && (
                  <Link prefetch={false} className="text-brand-strong underline"
                    href={`/applications/${encodeURIComponent(event.successorId)}/publication`}>
                    Replacement · {lifecycle.successorTitle}
                  </Link>
                )}
              </li>
            ))}
          </ol>
        </details>
      )}
      {version &&
        (action ? (
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (!confirmed || !reason.trim() || busy) return;
              const common = { version, reason: reason.trim() };
              if (action === "replace") {
                if (target)
                  void save(() =>
                    changeReportLifecycle(review.applicationId, {
                      ...common,
                      action,
                      successorId: target.applicationId,
                      successorContractId: target.contractId
                    })
                  );
              } else void save(() => changeReportLifecycle(review.applicationId, { ...common, action }));
            }}
          >
            <h3 className="font-semibold">{labels[action]}</h3>
            <p>{effects[action]}</p>
            {action === "replace" && !target && (targetId || !lifecycle.targets?.length) && (
              <p role="alert" className="text-warning">
                {lifecycle.targets?.length
                  ? "The selected report is no longer eligible. Choose another replacement."
                  : "No eligible replacement remains. Cancel this change or refresh the review."}
              </p>
            )}
            {action === "replace" && (
              <label className="block space-y-1 font-medium">
                Successor on this dataset
                <select
                  required
                  className="block w-full rounded-md border bg-surface p-2"
                  value={target?.contractId ?? ""}
                  onChange={(e) => {
                    update({ ...draft, targetId: e.target.value });
                    setConfirmed(false);
                  }}
                >
                  <option value="">Select a delivered report</option>
                  {lifecycle.targets?.map((t) => (
                    <option key={t.contractId} value={t.contractId}>
                      {t.title} · {t.applicationId.slice(-8)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="block space-y-1 font-medium">
              Reason for this change
              <Textarea required maxLength={1000} value={reason} onChange={(e) => update({ ...draft, reason: e.target.value })} />
            </label>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                className="mt-1"
                required
                checked={confirmed}
                onChange={(e) => setConfirmed(e.target.checked)}
              />
              I understand the effect on delivery and access.
            </label>
            <div className="flex flex-wrap gap-2">
              <Button
                type="submit"
                disabled={busy || !confirmed || !reason.trim() || (action === "replace" && !target)}
              >
                {labels[action]}
              </Button>
              <Button type="button" variant="outline" disabled={busy} onClick={() => select()}>
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <div className="flex flex-wrap gap-2">
            {choices.map((choice) => (
              <Button key={choice} type="button" variant="outline" disabled={busy || (choice === "resume" && !!lifecycle.resumeBlocked)} onClick={() => select(choice)}>
                {labels[choice]}
              </Button>
            ))}
          </div>
        ))}
    </section>
  );
}
