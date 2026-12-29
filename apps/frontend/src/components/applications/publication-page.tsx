"use client";

import { ReportLifecycle, type LifecycleDraft } from "./report-lifecycle";
import { useState } from "react";
import { useAuth } from "../../lib/auth-context";
import { isStepUpCancelled } from "../../lib/api-client";
import { isStepUpRefusal } from "../../lib/local-auth-api";
import { reportAccessDenied, useReportQuery } from "../reports/use-report-query";
import Link from "next/link";
import {
  SubmitPublicationSchema,
  reportClassLabels,
  reportClasses,
  reportUseLabels,
  allowedReportUses,
  type PublicationReview,
  type PublicationContract,
  type SubmitPublication,
  type PublicationCandidate
} from "@cogniplane/shared-types";
import {
  closePublicationAudience,
  getPublication,
  submitPublication,
  decidePublication
} from "../../lib/applications-api";
import { displayNumber } from "../reports/report.logic";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

const stage = {
  unsubmitted: "Prepare for review",
  calculation: "Calculation review",
  audience: "Audience review",
  solo: "Sole-owner confirmation",
  ready: "Review complete",
  changes_requested: "Changes requested",
  retired: "Report retired",
  stale: "New review required"
};
const approval = {
  calculation: "Approve calculation",
  audience: "Approve audience",
  solo: "Confirm calculation and audience"
};
const labelStyle = "block space-y-1 text-sm font-medium";
const muted = "text-sm text-on-surface-variant";
type Terms = Pick<
  PublicationContract,
  "title" | "definition" | "labels" | "readers" | "permissions" | "team" | "classification" | "policy" | "candidate"
>;

function dateTime(value: string, timeZone = "UTC") {
  try {
    return (
      new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone }).format(new Date(value)) +
      " " +
      timeZone
    );
  } catch {
    return value;
  }
}

function displayCell(value: string | number | boolean | null | undefined) {
  return typeof value === "number" ? displayNumber(value) : String(value ?? "Empty");
}

function timing(c: PublicationCandidate) {
  const cadence = c.schedule === "0 9 * * 1" ? "Mondays at 09:00" : (c.schedule ?? "Manual");
  const freshness =
    c.maxAgeSeconds === null
      ? "No age limit"
      : c.maxAgeSeconds % 3600 === 0
        ? `Fresh for ${c.maxAgeSeconds / 3600} hours`
        : `Fresh for ${c.maxAgeSeconds} seconds`;
  return `${cadence} (${c.timezone}) · ${freshness}`;
}

function evidenceSummary(candidate: PublicationCandidate) {
  return candidate.evidence
    .map(
      (e) =>
        e.name +
        " · " +
        e.testCaseId +
        " · reference " +
        dateTime(e.referenceTime, e.timezone) +
        " · tested " +
        dateTime(e.testedAt)
    )
    .join(", ");
}

function usesText(terms: Terms) {
  return terms.permissions?.map((p) => reportUseLabels[p]).join(", ") ?? "In-product viewing only";
}
function audienceName(team: Terms["team"]) {
  if (!team) return "Named readers";
  return (
    team.name +
    (team.mode === "subteams"
      ? " · Continuing with subteams"
      : team.mode
        ? " · Continuing direct members"
        : " · Direct members")
  );
}
function optionId(team: Terms["team"]) {
  return team?.mode ? team.rosterHash : (team?.teamId ?? "");
}
function selection(team: Terms["team"]) {
  return team && { teamId: team.teamId, rosterHash: team.rosterHash, ...(team.mode && { mode: team.mode }) };
}

function Changes({ before, after, activeIds }: { before: PublicationContract; after: Terms; activeIds?: string[] }) {
  const fields = [
    ["Title", before.title, after.title],
    ["Definition", before.definition, after.definition],
    ["Labels", before.labels.join(", "), after.labels.join(", ")],
    ["Classification", reportClassLabels[before.classification], reportClassLabels[after.classification]],
    ["Audience", audienceName(before.team), audienceName(after.team)],
    ["Permitted uses", usesText(before), usesText(after)],
    ["Review policy", before.policy, after.policy],
    ["Release", before.candidate.revisionHash, after.candidate.revisionHash],
    ["Schedule and freshness", timing(before.candidate), timing(after.candidate)],
    ["Source", before.candidate.sourceName, after.candidate.sourceName],
    ["SQL", before.candidate.sql, after.candidate.sql],
    [
      "Test evidence",
      evidenceSummary(before.candidate),
      before.candidate.candidateHash === after.candidate.candidateHash
        ? evidenceSummary(before.candidate)
        : evidenceSummary(after.candidate)
    ]
  ].filter(([, old, next]) => old !== next);
  const changedRoster = before.team && after.team && before.team.rosterHash !== after.team.rosterHash;
  const added = after.readers.filter((r) => !before.readers.some((b) => b.userId === r.userId));
  const returning = after.readers.filter(
    (r) => activeIds && !activeIds.includes(r.userId) && before.readers.some((b) => b.userId === r.userId)
  );
  const removed = before.readers.filter((r) => !after.readers.some((b) => b.userId === r.userId));
  return (
    <section className="space-y-2 border-l-2 border-brand pl-4 text-sm">
      <h3 className="font-semibold">Changes since revision {before.revision}</h3>
      {(before.team?.mode || after.team?.mode) &&
        (before.team?.mode !== after.team?.mode || before.team?.teamId !== after.team?.teamId) && (
          <p>Changing the continuing rule closes access to all earlier results.</p>
        )}
      {changedRoster && <p>The team membership changed. Check each reader again.</p>}
      {returning.map((r) => (
        <p key={r.userId}>Renew access for future results · {r.name}</p>
      ))}
      {added.map((r) => (
        <p key={r.userId}>Added reader · {r.name}</p>
      ))}
      {removed.map((r) => (
        <p key={r.userId}>Removed reader · {r.name}</p>
      ))}
      {fields.map(([field, old, next]) => (
        <p key={field}>
          <strong>{field}</strong> <del className="text-on-surface-variant">{old}</del> to {next}
        </p>
      ))}
      {!changedRoster && !returning.length && !added.length && !removed.length && !fields.length && (
        <p>Review starts again even when the terms stay the same.</p>
      )}
    </section>
  );
}

function Preview({
  terms,
  live,
  admissions,
  activeIds
}: {
  terms: Terms;
  live: PublicationCandidate | null;
  admissions: "ended" | "closed" | "open";
  activeIds?: string[];
}) {
  const c = terms.candidate;
  return (
    <article className="min-w-0 space-y-5">
      <section className="rounded-xl border border-outline-variant bg-surface p-5 sm:p-6">
        <p className="text-sm font-medium text-brand-strong">Reader preview · synthetic data</p>
        <h2 className="mb-2 mt-3 text-2xl font-semibold tracking-tight">{terms.title}</h2>
        <p className="whitespace-pre-wrap text-sm">{terms.definition}</p>
        {live?.candidateHash === c.candidateHash ? (
          live.evidence.map((test) => (
            <div key={test.testCaseId} className="mt-5 border-t border-outline-variant pt-4">
              <p className={muted}>
                {test.name} · Reference {dateTime(test.referenceTime, test.timezone)}
              </p>
              <dl className="mt-3 flex flex-wrap gap-x-8 gap-y-3">
                {c.columns.map((col, i) => (
                  <div key={col.name}>
                    <dt className={muted}>{terms.labels[i]}</dt>
                    <dd className="text-xl font-semibold tabular-nums">{displayCell(test.row[col.name])}</dd>
                  </div>
                ))}
              </dl>
              <p className="mt-3 text-xs text-on-surface-variant">Passed {dateTime(test.testedAt)}</p>
            </div>
          ))
        ) : (
          <p className="mt-4">The reviewed test results are no longer current.</p>
        )}
      </section>
      <section className="space-y-2 text-sm">
        <h3 id="report-readers" className="scroll-mt-20 font-semibold">
          {audienceName(terms.team)} · {activeIds?.length ?? terms.readers.length}
        </h3>
        {admissions === "ended" ? (
          <p>Admissions ended for this revision. New members cannot join this audience.</p>
        ) : admissions === "closed" ? (
          <p>Only the remaining readers can access this revision. Losing the last qualifying membership ends access.</p>
        ) : terms.team?.mode ? (
          <p>
            Current and future members approved in Teams can read results under this rule. Earlier closures still
            protect past results. Removing the last qualifying membership ends access.
          </p>
        ) : (
          terms.team && (
            <p className={muted}>
              Only the listed direct members can read this report. Leaving ends access immediately. New and returning
              members need a new approval and can only read future results.
            </p>
          )
        )}
        {terms.readers.length ? (
          terms.readers.map((r) => (
            <p key={r.userId}>
              {r.name}
              {activeIds && !activeIds.includes(r.userId) && <span className={muted}> · Access ended</span>}
            </p>
          ))
        ) : (
          <p>{activeIds ? "No eligible readers remain." : "Select at least one active member."}</p>
        )}
        <p>
          One {reportClassLabels[terms.classification]} row per run. {usesText(terms)}. Source access stays separate.
        </p>
        <p>
          {terms.policy === "sole_owner_self_only"
            ? "Sole owner, self only"
            : "Independent calculation and audience reviews"}
        </p>
      </section>
      <section className="space-y-2 border-t border-outline-variant pt-4 text-sm">
        <h3 className="font-semibold">Calculation · Release {c.releaseVersion}</h3>
        <p>{c.metric}</p>
        <p>
          {c.sourceName} · {c.sourceClassification} CSV
        </p>
        <p>{timing(c)}</p>
        <pre className="whitespace-pre-wrap rounded-lg bg-surface-container p-3 text-xs">{c.sql}</pre>
        {c.columns.map((col, i) => (
          <p key={col.name}>
            <code>{col.name}</code> ({col.type}) shown as {terms.labels[i]}
          </p>
        ))}
        <p className="text-xs text-on-surface-variant">
          Mandate {c.mandateVersion} · Release hash {c.revisionHash}
        </p>
      </section>
    </article>
  );
}

function AudienceControl({
  review,
  busy,
  reason,
  setReason,
  save
}: {
  reason: string;
  setReason: (value: string) => void;
  review: PublicationReview;
  busy: boolean;
  save: (action: () => Promise<void>) => Promise<void>;
}) {
  const [initiallyOpen] = useState(Boolean(reason));
  const [confirmed, setConfirmed] = useState(false);
  const { audienceClosure, liveReaders, current, previous } = review;
  if (!audienceClosure || !liveReaders) return null;
  const { contractId, closedAt, version } = audienceClosure;
  const approved = current?.contractId === contractId ? current : previous;
  if (approved?.contractId !== contractId || (!closedAt && !version)) return null;
  return (
    <section className="space-y-2 border-t border-outline-variant pt-4">
      <h2 className="font-semibold">Approved audience · Revision {approved.revision}</h2>
      <p>{audienceName(approved.team)}</p>
      {closedAt ? (
        <>
          <p role="status">Closed to new readers on {dateTime(closedAt)}</p>
          {review.status !== "retired" && (
            <p>Adding readers requires a new approval. They can only read future editions.</p>
          )}
          {current !== approved && <p>Remaining readers · {liveReaders.map((r) => r.name).join(", ") || "None"}</p>}
        </>
      ) : (
        version && (
          <details open={initiallyOpen}>
            <summary className="cursor-pointer font-medium text-brand-strong">Close to new readers</summary>
            <form
              className="mt-3 space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                if (confirmed && reason.trim() && !busy)
                  void save(() =>
                    closePublicationAudience(review.applicationId, { contractId, version, reason: reason.trim() })
                  );
              }}
            >
              {liveReaders.length ? (
                <>
                  <p>These readers keep history and future deliveries while eligible.</p>
                  <ul className="max-h-48 list-disc overflow-auto pl-5">
                    {liveReaders.map((r) => (
                      <li key={r.userId}>{r.name}</li>
                    ))}
                  </ul>
                </>
              ) : (
                <p>No readers remain. Delivery will stay paused.</p>
              )}
              <p>New and returning members need a new approval for future editions. They cannot read this history.</p>
              {current !== approved && (
                <p>Closing also ends review of revision {current?.revision}. Submit a new revision to continue.</p>
              )}
              <label className={labelStyle}>
                Reason for closing
                <Textarea required maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} />
              </label>
              <label className="flex items-start gap-2">
                <input
                  className="mt-1"
                  type="checkbox"
                  required
                  checked={confirmed}
                  onChange={(e) => setConfirmed(e.target.checked)}
                />
                I checked who will keep access.
              </label>
              <Button type="submit" variant="outline" disabled={busy || !confirmed || !reason.trim()}>
                Close audience
              </Button>
            </form>
          </details>
        )
      )}
    </section>
  );
}

function accessDenied(error: unknown) {
  return reportAccessDenied(error)
    && !isStepUpCancelled(error) && !isStepUpRefusal(error);
}

type ReviewForm = {
  busy: boolean;
  error: string;
  attempt: number;
  lifecycle: LifecycleDraft;
  closureReason: string;
  key: string;
  edit: boolean;
  draft: SubmitPublication | null;
  reason: string;
};

function initialDraft(review: PublicationReview): SubmitPublication | null {
  const { candidate, current } = review;
  const originalTeam = review.teams.find((t) => t.teamId === current?.team?.teamId && t.mode === current?.team?.mode);
  return candidate
    ? {
        expectedRevision: current?.revision ?? 0,
        releaseId: candidate.releaseId,
        candidateHash: candidate.candidateHash,
        title: current?.title ?? review.name,
        definition: current?.candidate.revisionHash === candidate.revisionHash ? current.definition : candidate.metric,
        labels: candidate.columns.map((col, i) =>
          current?.candidate.columns[i]?.name === col.name
            ? current.labels[i]!
            : /^(week|period)_(start|end)$/i.test(col.name)
              ? col.name[0]!.toUpperCase() + col.name.slice(1).toLowerCase().replace("_", " ")
              : col.name
        ),
        team: selection(originalTeam),
        readerIds: current?.team
          ? (originalTeam?.readerIds ?? [])
          : (current?.readers.map((r) => r.userId).filter((id) => review.members.some((m) => m.userId === id)) ?? []),
        policy: "independent",
        permissions: review.soloAvailable ? undefined : current?.permissions,
        classification: current?.classification ?? "restricted"
      }
    : null;
}

function Review({
  review,
  refresh,
  form,
  update
}: {
  review: PublicationReview;
  refresh: () => void;
  form: ReviewForm;
  update: (change: Partial<ReviewForm>) => void;
}) {
  const { candidate, current, canDecide, applicationId } = review;
  const { draft, edit, reason } = form;
  const setDraft = (draft: SubmitPublication) => update({ draft });
  const setEdit = (edit: boolean) => update({ edit });
  const setReason = (reason: string) => update({ reason });
  const { busy, error } = form;
  const setError = (message: string) => update({ error: message });
  const [confirmed, setConfirmed] = useState(false);
  const editing = edit && draft && candidate && review.canSubmit;
  const originalTeam = review.teams.find((t) => t.teamId === current?.team?.teamId && t.mode === current?.team?.mode);
  const selectedTeam = review.teams.find((t) => t.teamId === draft?.team?.teamId && t.mode === draft?.team?.mode);
  const terms = editing
    ? {
        ...draft,
        team: selectedTeam,
        candidate,
        readers: review.members.filter((m) => draft.readerIds.includes(m.userId))
      }
    : current && current.revision === review.approvedRevision && review.liveReaders
      ? { ...current, readers: review.liveReaders }
      : current;
  // The server includes the admission rule for every continuing approval
  // until the source is withdrawn. Drafts describe a proposed audience.
  const admissionsEnded = review.status === "retired" || Boolean(
    !editing && current?.team?.mode && current.revision === review.approvedRevision && !review.audienceClosure
  );
  const before =
    editing && (!review.approvedRevision || review.approvedRevision === current?.revision) ? current : review.previous;
  async function save(action: () => Promise<void>) {
    if (busy) return;
    update({ busy: true, error: "" });
    try {
      await action();
      refresh();
    } catch (e) {
      if (accessDenied(e)) return refresh();
      const message = isStepUpCancelled(e)
        ? "Verification cancelled. Your change was not saved."
        : isStepUpRefusal(e)
          ? "Verify with an authenticator app or passkey to save this change."
          : e instanceof Error ? e.message : "Could not record this change. Refresh the review.";
      update({ busy: false, error: message, attempt: form.attempt + 1 });
    }
  }
  return (
    <div className="space-y-5 text-on-surface [overflow-wrap:anywhere]">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-outline-variant pb-4">
        <div>
          <Link href="/" className="text-sm text-brand-strong underline">
            Home
          </Link>
          <h1 className="mt-2 text-xl font-semibold">{review.name} · Publication review</h1>
          <p role="status" className={muted}>
            {stage[review.status]}
            {current ? ` · Revision ${current.revision}` : ""}
          </p>
        </div>
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => {
            if ((!editing && !reason && !form.closureReason && !form.lifecycle.action) || window.confirm("Discard your unsaved changes and reload this review?"))
              refresh();
          }}
        >
          Refresh review
        </Button>
      </header>
      {review.explanation && <p className="rounded bg-surface-container p-3 text-sm">{review.explanation}</p>}
      <div className="grid items-start gap-7 lg:grid-cols-[minmax(0,1fr)_23rem]">
        <div className="min-w-0 space-y-5">
          {review.approvedRevision && <p className={muted}>Last approved revision · {review.approvedRevision}</p>}
          {!!review.deliveries?.length && (
            <details className="rounded-xl border border-outline-variant bg-surface px-4 py-3 text-sm">
              <summary className="cursor-pointer font-semibold">
                Delivery history · {review.deliveries.length} most recent
              </summary>
              <ol className="mt-2 max-h-96 divide-y divide-outline-variant overflow-auto">
                {review.deliveries.map((d) => (
                  <li key={d.publicationId} className="space-y-1 py-3">
                    <strong>
                      {d.withdrawn ? "Withdrawn" : "Delivered"} · {dateTime(d.publishedAt)}
                    </strong>
                    <p>
                      Reference time {dateTime(d.referenceTime)} · {d.trigger}
                    </p>
                    <p>
                      CSV v{d.snapshotVersion} verified {dateTime(d.sourceVerifiedAt)} → Release {d.releaseVersion} →
                      Revision {d.revision}
                    </p>
                    <p>
                      At delivery · {reportClassLabels[d.classification]} · {d.recipients} recipients
                    </p>
                    <p>Recorded CSV exports · {d.exports}</p>
                    <details className={muted}>
                      <summary className="cursor-pointer">Trace result</summary>
                      <p>Snapshot {d.snapshotId}</p>
                      <p>Run {d.runId}</p>
                      <p>Output {d.outputId}</p>
                      <p>Publication {d.publicationId}</p>
                    </details>
                  </li>
                ))}
              </ol>
            </details>
          )}
          {!admissionsEnded && review.audienceClosure?.closedAt &&
            (editing || current?.revision !== review.approvedRevision) &&
            terms?.team?.mode && (
              <p className="text-sm">
                Approving this continuing audience will allow new members to read editions from this revision onward.
                The earlier closure still applies to older editions.
              </p>
            )}
          {!admissionsEnded && terms && before && (
            <Changes
              before={
                before.revision === review.approvedRevision && review.liveReaders
                  ? { ...before, readers: review.liveReaders }
                  : before
              }
              after={terms}
              activeIds={before.revision === review.approvedRevision ? review.activeTeamReaderIds : undefined}
            />
          )}
          {terms && (
            <Preview
              terms={terms}
              live={candidate}
              admissions={
                admissionsEnded ? "ended" :
                  review.audienceClosure?.closedAt && !editing && current?.contractId === review.audienceClosure.contractId
                    ? "closed" : "open"
              }
              activeIds={
                !editing && current?.revision === review.approvedRevision ? review.activeTeamReaderIds : undefined
              }
            />
          )}
          {review.canSubmit && (
            <Link
              href={`/applications/${encodeURIComponent(applicationId)}`}
              className="block text-sm text-brand-strong underline"
            >
              Back to releases and tests
            </Link>
          )}
        </div>
        <aside className="min-w-0 space-y-5 rounded-xl bg-surface-container-low p-5 text-sm">
          {current && (
            <section className="space-y-3">
              <h2 className="font-semibold">Review history · Revision {current.revision}</h2>
              <p>
                Submitted by {current.submittedBy.name}
                <br />
                {dateTime(current.submittedAt)}
              </p>
              {review.abandonedRevision && (
                <p>Revision {review.abandonedRevision} was never approved. Retirement ended its review.</p>
              )}
              {review.decisions.map((d) => (
                <div key={d.kind} className="border-t border-outline-variant pt-3">
                  <strong>
                    {stage[d.kind]} · {d.outcome === "approve" ? "Approved" : "Changes requested"}
                  </strong>
                  <p>
                    {d.actor.name} · {dateTime(d.decidedAt)}
                  </p>
                  <p className="mt-1">{d.reason}</p>
                </div>
              ))}
            </section>
          )}
          {editing ? (
            <form
              className="space-y-4"
              onSubmit={(event) => {
                event.preventDefault();
                const parsed = SubmitPublicationSchema.safeParse(draft);
                if (!parsed.success) {
                  setError("Choose readers and use a different non-empty label for each column.");
                  return;
                }
                void save(() => submitPublication(applicationId, parsed.data));
              }}
            >
              <h2 className="font-semibold">Prepare revision {draft.expectedRevision + 1}</h2>
              <label className={labelStyle}>
                Report title
                <Input
                  required
                  maxLength={100}
                  value={draft.title}
                  onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                />
              </label>
              <label className={labelStyle}>
                Reader definition
                <Textarea
                  required
                  rows={4}
                  maxLength={2000}
                  value={draft.definition}
                  onChange={(e) => setDraft({ ...draft, definition: e.target.value })}
                />
              </label>
              {candidate.columns.map((col, i) => (
                <label key={col.name} className={labelStyle}>
                  Label for {col.name}
                  <Input
                    required
                    maxLength={100}
                    value={draft.labels[i]}
                    onChange={(e) =>
                      setDraft({ ...draft, labels: draft.labels.map((v, j) => (i === j ? e.target.value : v)) })
                    }
                  />
                </label>
              ))}
              <label className={labelStyle}>
                Result classification
                <select
                  className="block w-full rounded-md border bg-surface p-2"
                  value={draft.classification}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      permissions: undefined,
                      classification: e.target.value as SubmitPublication["classification"]
                    })
                  }
                >
                  {reportClasses.map((c) => (
                    <option key={c} value={c}>
                      {reportClassLabels[c]}
                    </option>
                  ))}
                </select>
              </label>
              {candidate.sourceClassification === "restricted" &&
                ["internal", "confidential"].includes(draft.classification) && (
                  <p className={muted}>
                    The source is restricted. The data owner must approve this less restrictive result.
                  </p>
                )}
              {!review.soloAvailable && (
                <fieldset className="space-y-2">
                  <legend className="font-semibold">Additional uses</legend>
                  {allowedReportUses[draft.classification].map((use) => (
                    <label key={use} className="flex gap-2">
                      <input
                        type="checkbox"
                        checked={draft.permissions?.includes(use) ?? false}
                        onChange={(e) => {
                          const permissions = e.target.checked
                            ? [...(draft.permissions ?? []), use]
                            : draft.permissions?.filter((p) => p !== use);
                          setDraft({ ...draft, permissions: permissions?.length ? permissions : undefined });
                        }}
                      />
                      {reportUseLabels[use]}
                    </label>
                  ))}
                  <p className={muted}>
                    Changing the classification clears these selections. Downloaded copies cannot be recalled.
                  </p>
                </fieldset>
              )}
              {review.teams.length > 0 && (
                <label className={labelStyle}>
                  Report audience
                  <select
                    className="block w-full rounded-md border bg-surface p-2"
                    value={optionId(selectedTeam)}
                    onChange={(event) => {
                      const team = review.teams.find((t) => optionId(t) === event.target.value);
                      setDraft({
                        ...draft,
                        team: selection(team),
                        readerIds: team?.readerIds ?? []
                      });
                    }}
                  >
                    <option value="">Named readers</option>
                    <optgroup label="Teams">
                      {review.teams.map((t) => (
                        <option key={optionId(t)} value={optionId(t)}>
                          {t.name} ({t.readerIds.length}) ·{" "}
                          {t.mode === "subteams"
                            ? "Continuing with subteams"
                            : t.mode
                              ? "Continuing direct members"
                              : "Fixed direct members"}
                        </option>
                      ))}
                    </optgroup>
                  </select>
                </label>
              )}
              {current?.team && !originalTeam && (
                <p role="alert">The previous team is unavailable. Select a new audience.</p>
              )}
              {selectedTeam ? (
                <p className={muted}>
                  <a className="text-brand-strong underline" href="#report-readers">
                    Check the reader list
                  </a>
                  . Pending members are excluded.{" "}
                  {selectedTeam.mode === "subteams" ? "Includes all descendant teams." : "Direct members only."}
                </p>
              ) : (
                <fieldset className="max-h-60 space-y-2 overflow-y-auto">
                  <legend className="mb-2 font-semibold">Choose readers</legend>
                  {review.members.map((m) => (
                    <label key={m.userId} className="flex items-start gap-2">
                      <input
                        type="checkbox"
                        className="mt-1"
                        checked={draft.readerIds.includes(m.userId)}
                        disabled={draft.policy === "sole_owner_self_only"}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            readerIds: e.target.checked
                              ? [...draft.readerIds, m.userId]
                              : draft.readerIds.filter((id) => id !== m.userId)
                          })
                        }
                      />
                      {m.name}
                    </label>
                  ))}
                </fieldset>
              )}
              {review.soloAvailable && (
                <label className="flex gap-2">
                  <input
                    type="checkbox"
                    required
                    checked={draft.policy === "sole_owner_self_only"}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        policy: e.target.checked ? "sole_owner_self_only" : "independent",
                        readerIds: e.target.checked ? review.members.map((m) => m.userId) : draft.readerIds
                      })
                    }
                  />
                  Use the sole-owner policy for this revision. Only I can read it. A passkey or authenticator app is
                  required.
                </label>
              )}
              {!review.soloAvailable && review.members.length < 3 && (
                <p role="alert">
                  Independent review requires a submitter and two other eligible people. Invite reviewers before
                  submission.
                </p>
              )}
              <p>Submitting starts a new review. Prior decisions cannot authorize this revision.</p>
              <div className="flex flex-wrap gap-2">
                <Button disabled={busy} type="submit">
                  Submit for publication review
                </Button>
                {current && (
                  <Button disabled={busy} type="button" variant="outline" onClick={() => setEdit(false)}>
                    Cancel
                  </Button>
                )}
              </div>
            </form>
          ) : (
            <>
              {!admissionsEnded && review.status === "ready" && (!review.lifecycle || review.lifecycle.state === "active") && (
                <p>All required decisions are current. Future runs can publish results to the approved readers.</p>
              )}
              {current && canDecide && (
                <form
                  className="space-y-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const outcome = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value");
                    if (outcome !== "approve" && outcome !== "request_changes") return;
                    void save(() =>
                      decidePublication(applicationId, {
                        contractId: current.contractId,
                        revision: current.revision,
                        kind: canDecide,
                        ...(outcome === "approve" && confirmed && { confirmDistribution: true as const }),
                        outcome,
                        reason
                      })
                    );
                  }}
                >
                  <h2 className="font-semibold">{stage[canDecide]}</h2>
                  <p>
                    {canDecide === "calculation"
                      ? "Check the SQL, units, exclusions and synthetic totals."
                      : canDecide === "audience"
                        ? "Check each reader, the classification and the risk of disclosing individual transactions."
                        : "Confirm both the calculation and self-only audience with your second factor."}
                  </p>
                  <label className={labelStyle}>
                    Decision reason
                    <Textarea required maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} />
                  </label>
                  {canDecide === "audience" && (current.team?.mode || current.permissions) && (
                    <label className="flex gap-2">
                      <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />I
                      checked the audience, history and permitted uses.
                    </label>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      disabled={
                        busy ||
                        !reason.trim() ||
                        (!!(current.team?.mode || current.permissions) && canDecide === "audience" && !confirmed)
                      }
                      type="submit"
                      value="approve"
                    >
                      {approval[canDecide]}
                    </Button>
                    <Button variant="outline" disabled={busy || !reason.trim()} type="submit" value="request_changes">
                      Request changes
                    </Button>
                  </div>
                </form>
              )}
              {review.canSubmit && candidate && (
                <Button variant="outline" disabled={busy} onClick={() => setEdit(true)}>
                  Prepare new revision
                </Button>
              )}
            </>
          )}
          {!editing && <ReportLifecycle review={review} busy={busy} save={save} draft={form.lifecycle} update={(lifecycle) => update({ lifecycle })} />}
          {!editing && <AudienceControl review={review} busy={busy} save={save} reason={form.closureReason} setReason={(closureReason) => update({ closureReason })} />}
          {error && (
            <p role="alert" className="text-danger">
              {error}{" "}
              <button type="button" className="underline" onClick={refresh}>
                Reload current review
              </button>
            </p>
          )}
        </aside>
      </div>
    </div>
  );
}

export function PublicationPage({ applicationId }: { applicationId: string }) {
  const { user } = useAuth();
  const {
    data: review,
    error,
    offline,
    recheck
  } = useReportQuery("/applications/" + encodeURIComponent(applicationId) + "/publication", (signal) =>
    getPublication(applicationId, signal)
  );
  const [form, setForm] = useState<ReviewForm | null>(null);
  function refresh() {
    setForm(null);
    recheck();
  }
  if (error) {
    if (form && (accessDenied(error) || offline || !user)) setForm(null);
    return (
      <div className="space-y-3">
        <p role="alert">
          {accessDenied(error) ? "This review is unavailable. Check your source access." : "Could not check this review. Try again."}
        </p>
        <Button onClick={recheck}>Try again</Button>
      </div>
    );
  }
  if (offline || !user) {
    if (form) setForm(null);
    return <p role="status">Reconnect to check review access.</p>;
  }
  if (!review) return <p role="status">Loading publication review…</p>;
  // A focus check can restore unsaved edits only for the same evidence,
  // decision and audience. Do not carry a confirmation into a changed review.
  const key = JSON.stringify([
    user.tenantId,
    user.userId,
    applicationId,
    review.current?.contractId,
    review.candidate?.candidateHash,
    review.status,
    review.canDecide,
    review.canSubmit,
    review.soloAvailable,
    review.liveReaders?.map(r => r.userId).sort(),
    review.lifecycle?.resumeBlocked,
    review.lifecycle?.version,
    review.lifecycle?.state,
    review.audienceClosure,
    review.activeTeamReaderIds
  ]);
  if (!form || form.key !== key) {
    setForm({
      key, draft: initialDraft(review), edit: !review.current && review.canSubmit, reason: "",
      busy: false, error: "", attempt: 0, closureReason: "", lifecycle: { targetId: "", reason: "" }
    });
    return null;
  }
  // Directory changes alone do not invalidate a reason or an unrelated
  // draft. Never silently convert a lost team to named readers.
  const draft = form.draft;
  const selected = draft?.team;
  if (form.edit && draft && (selected
    ? !review.teams.some(team => team.teamId === selected.teamId && team.mode === selected.mode &&
        team.rosterHash === selected.rosterHash)
    : draft.readerIds.some(id => !review.members.some(member => member.userId === id)))) {
    setForm({
      ...form, draft: { ...draft, team: undefined, readerIds: [] },
      error: "The selected audience changed. Select and check the readers again.", attempt: form.attempt + 1
    });
    return null;
  }
  return (
    <Review
      key={JSON.stringify([key, form.attempt, review.members, review.teams, review.liveReaders])}
      review={review}
      refresh={refresh}
      form={form}
      update={(patch) => setForm((current) => current?.key === key ? { ...current, ...patch } : current)}
    />
  );
}
