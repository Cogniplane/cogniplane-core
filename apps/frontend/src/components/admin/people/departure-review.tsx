"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ArchiveRequest, Departure } from "@cogniplane/shared-types";
import { previewDeparture } from "../../../lib/admin-api";
import { queryKeys } from "../../../lib/query-keys";
import { Button } from "../../ui/button";

type Props = {
  userId: string;
  owner: boolean;
  confirm: (plan: ArchiveRequest) => void;
  cancel: () => void;
};

export function DepartureReview(props: Props) {
  const { data, isError, isFetching, refetch } = useQuery({
    queryKey: queryKeys.admin.departure(props.userId),
    queryFn: () => previewDeparture(props.userId),
    gcTime: 0, refetchOnWindowFocus: false, retry: false
  });
  if (isError) return <p role="alert">Could not load responsibilities. <button className="underline" onClick={() => void refetch()}>Retry</button></p>;
  if (!data || isFetching) return <p role="status">Checking responsibilities…</p>;
  return <Handover key={data.revision} {...props} data={data} />;
}

function Handover({ data, owner, confirm, cancel }: Props & { data: Departure }) {
  const [choices, setChoices] = useState<Record<string,string>>({});
  const required = data.resources.filter(r => r.needsSuccessor);
  const eligibleFor = (r: Departure["resources"][number]) => data.candidates.filter(c =>
    r.kind !== "application" || r.maintainers?.some(m => m.userId === c.userId &&
      m.requiredTransfers.every(id => choices["dataset" + id] === c.userId)));
  const successors = required.map(r => ({ kind: r.kind, id: r.id,
    userId: eligibleFor(r).find(c => c.userId === choices[r.kind + r.id])?.userId ?? "" }));
  const needsOwner = !owner && required.some(r => r.restricted);
  return (
    <section aria-label="Handover" className="space-y-3 text-sm">
      <h4 className="font-semibold">Review before archiving</h4>
      <p>Access ends immediately. The account keeps its history and email address. A return requires new sign-in methods and grants.</p>
      <p className="text-on-surface-variant">Ends {data.role} access{data.testAccess && ", test access"}{data.platform && ", platform administration"}. Personal jobs paused · {data.jobs}. Reviews cancelled · {data.reviews}. Invitations revoked · {data.invitations}.</p>
      <p className="break-words">Connections to remove · {data.connections.join(", ") || "None"}</p>
      {data.teamAssignments?.length ? (
        <section aria-label="Team access ending" className="space-y-1 [overflow-wrap:anywhere]">
          <h5 className="font-semibold">Team access ending</h5>
          <ul>{data.teamAssignments.map(assignment => <li key={assignment}>{assignment}</li>)}</ul>
          <p>Organization administrators can still manage these teams. A return requires new assignments.</p>
        </section>
      ) : null}
      {data.publications?.length ? (
        <section aria-label="Published reports" className="space-y-2 rounded-lg border border-outline-variant p-3">
          <h5 className="font-semibold">Published reports</h5>
          {data.publications.map((report, index) => (
            <div key={index} className="space-y-1 [overflow-wrap:anywhere]">
              <p className="font-medium">{report.name} · Revision {report.revision}</p>
              {report.maintains && <p>Transfer maintenance below. This does not grant CSV upload access.</p>}
              {report.pendingHandover && <p>The pending handover will end. Make a new offer if needed.</p>}
              {report.pendingReview ? <p className="text-warning">A review is in progress. Ask the author or an administrator to submit a new revision after archive if this member submitted, reviewed or was named as a reader.</p> : <>
              {report.reads && <p>Access to all published periods ends.</p>}
              {report.historyOnly ? <p>Delivery has stopped. This member can still read saved results until archive.</p> : report.retired ? <p>Report retired. Publication has ended permanently.</p> : report.sourceWithdrawn ? (
                <p className="text-warning">Source withdrawn. Upload a replacement CSV and get a new approval before publishing.</p>
              ) : report.reviews ? (
                <p className="text-warning">Future publication needs a new review. This member approved the report.</p>
              ) : report.readerImpact === "team_remaining" ? (
                <p>Other eligible team readers keep access. This departure does not require a new review.</p>
              ) : report.readerImpact === "open_empty" ? (
                <p className="text-warning">Delivery stops until an eligible reader joins the team.</p>
              ) : report.readerImpact === "team_empty" ? (
                <p className="text-warning">No eligible readers will remain. Future publication needs a new review.</p>
              ) : report.reads ? (
                <p className="text-warning">Future publication needs a new review. This member is a named reader.</p>
              ) : report.scheduled && <p>The organization schedule continues under its existing mandate.</p>}
              {report.submitted && <p>The submission keeps its original author.</p>}
              </>}
              {report.uploads && <p>{report.otherUploader ? "Other members can still upload the CSV." : "No other active member can upload the CSV. Ask a data owner to grant upload access."}</p>}
            </div>
          ))}
        </section>
      ) : null}
      {data.resources.length === 0 && <p>No project, dataset or application assignments.</p>}
      <ul className="divide-y divide-outline-variant">
        {data.resources.map(r => {
          const key = r.kind + r.id;
          const eligible = eligibleFor(r);
          return <li key={key} className="space-y-1 py-2">
            <p className="break-words font-medium">{r.name}</p>
            <p className="text-on-surface-variant">{r.kind} · {r.role.replace("_"," ")}{r.restricted && " · restricted"}{r.scheduled && " · scheduled"}</p>
            {r.needsSuccessor && !eligible.length && <p role="alert">{r.kind === "application"
              ? "Select the dataset successors first. An active admin or owner must have access to every restricted input."
              : "An active member is required. Invite or reactivate a member first."}</p>}
            {r.needsSuccessor && eligible.length > 0 && <label className="block">Successor for {r.name}
              <select aria-label={`Successor for ${r.name}`} className="mt-1 block w-full rounded-md border border-outline-variant bg-surface p-2"
                value={successors.find(s => s.kind === r.kind && s.id === r.id)?.userId ?? ""} onChange={e => setChoices({ ...choices, [key]: e.target.value })}>
                <option value="">Select an active {r.kind === "application" ? "admin or owner" : "member"}</option>
                {eligible.map(c => <option key={c.userId} value={c.userId}>{c.name} · {c.role}</option>)}
              </select>
            </label>}
          </li>;
        })}
      </ul>
      {needsOwner && <p role="alert">An owner must transfer the last restricted dataset assignment.</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={needsOwner || successors.some(s => !s.userId)}
          onClick={() => confirm({ revision: data.revision, successors })}>Continue to archive</Button>
        <Button size="sm" variant="ghost" onClick={cancel}>Cancel</Button>
      </div>
    </section>
  );
}
