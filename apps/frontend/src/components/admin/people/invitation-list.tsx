"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Invitation, InvitationRevision } from "@cogniplane/shared-types";

import { createLocalMember, listArchives, listInvitations, revokeInvitation } from "../../../lib/local-auth-api";
import { queryKeys } from "../../../lib/query-keys";
import { Button } from "../../ui/button";
import { IssuedLinkDialog } from "./issued-link-dialog";
import { InvitationEditor, type IssuedInvitation } from "./add-person-dialog";
import { formatExpiry } from "./local-account.logic";
import type { Actor } from "./person-access.logic";
import { StepUpDialog } from "./step-up-dialog";

export function InvitationList({ actor, search }: { actor: Actor; search: string }) {
  const client = useQueryClient();
  const [link, setLink] = useState<IssuedInvitation | null>(null);
  const [history, setHistory] = useState(false);
  const [editing, setEditing] = useState<Invitation | null>(null);
  const [page, setPage] = useState({ search, offset: 0, archiveOffset: 0 });
  const current = page.search === search ? page : { search, offset: 0, archiveOffset: 0 };
  if (current !== page) setPage(current);
  const { offset, archiveOffset } = current;
  const [selected, setSelected] = useState<Invitation | null>(null);
  const { data, isError, refetch } = useQuery({
    queryKey: [...queryKeys.admin.invitations(), history, offset, search],
    queryFn: () => listInvitations(history, offset, search.trim()), refetchInterval: history ? false : 30_000
  });
  const archives = useQuery({
    queryKey: [...queryKeys.admin.archives(), archiveOffset, search],
    queryFn: () => listArchives(archiveOffset, search.trim()), enabled: actor.role === "owner", refetchInterval: 30_000
  });
  const [returning, setReturning] = useState<{ userId: string; email: string; previous?: InvitationRevision }>();
  const archived = archives.data?.slice(0, 25);
  const shown = data?.slice(0,25);
  return (
    <section className="border-b border-outline-variant pb-3">
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">Invitations{archived?.length ? " and archived accounts" : ""}</h3>
        <Button size="sm" variant="ghost" onClick={() => {
          void refetch();
          void client.invalidateQueries({ queryKey: queryKeys.admin.users() });
          if (actor.role === "owner") void archives.refetch();
        }}>Refresh</Button>
      </div>
      {editing && <InvitationEditor actor={actor} previous={editing} onIssued={setLink} onClose={() => setEditing(null)} />}
      <IssuedLinkDialog invitation delivery={link?.delivery ?? null} name={link?.name ?? ""} onClose={() => setLink(null)} />
      <Button size="sm" variant="ghost" onClick={() => { setHistory(!history); setPage({...current, offset: 0}); }}>
        {history ? "Open invitations" : "Invitation history"}
      </Button>
      {isError && <p role="alert">Could not load invitations. <button className="underline" onClick={() => void refetch()}>Retry</button></p>}
      {archives.isError && <p role="alert">Could not load archived accounts. <button className="underline" onClick={() => void archives.refetch()}>Retry</button></p>}
      {history && shown?.length === 0 && <p>No matching history.</p>}
      <ul className="divide-y divide-outline-variant text-sm">
        {archived?.map(account => {
          const { userId, email, displayName } = account;
          const previous = account.invitationId && account.revision
            ? { invitationId: account.invitationId, revision: account.revision } : undefined;
          return <li key={userId} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div className="min-w-0 break-words">
              <p className="font-medium">{displayName || email || userId} · Archived</p>
              <p className="text-on-surface-variant">{email ?? "Address released. An operator must verify a new address."}</p>
              {previous && account.needsOperator &&
                <p className="text-xs">Operator verification required · Account {userId} · Invitation {previous.invitationId} · Revision {previous.revision}</p>}
            </div>
            {email && <Button size="sm" variant="outline" onClick={() => setReturning({ userId, email, previous })}>
              {previous ? "Restart return" : "Invite back"}
            </Button>}
          </li>;
        })}
      </ul>
      {archiveOffset > 0 && <Button variant="ghost" size="sm" onClick={() => setPage({...current, archiveOffset: archiveOffset-25})}>Previous archived accounts</Button>}
      {archives.data && archives.data.length > 25 && <Button variant="ghost" size="sm" onClick={() => setPage({...current, archiveOffset: archiveOffset+25})}>More archived accounts</Button>}
      <ul className="divide-y divide-outline-variant text-sm">
        {shown?.map(item => (
          <li key={item.invitationId} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div className="min-w-0">
              {item.projectId && <p>Project viewer · The original inviter can reissue from the project.</p>}
              <p className="break-words font-medium">{item.email} · {item.returnUserId ? "return as member" : item.role}</p>
              <p className="text-on-surface-variant">
                <span className="capitalize">{item.status}</span> · {item.delivery === "operator" ? "Awaiting verification" : item.delivery === "manual" ? "Private link" : item.delivery === "unknown" ? "Delivery history unavailable" : "Email " + item.delivery}
                {item.status === "pending" && " · Expires " + formatExpiry(item.expiresAt)}
              </p>
            </div>
            {item.status !== "accepted" && (actor.role === "owner" || (!item.returnUserId && item.role === "member")) && (
              <div className="flex gap-2">
                {!item.returnUserId && !item.projectId && <Button size="sm" variant="outline" onClick={() => setEditing(item)}>Reissue</Button>}
                {item.status === "pending" && <Button size="sm" variant="ghost" onClick={() => setSelected(item)}>Revoke</Button>}
              </div>
            )}
          </li>
        ))}
      </ul>
      {offset > 0 && <Button variant="ghost" size="sm" onClick={() => setPage({...current, offset: offset-25})}>Previous invitations</Button>}
      {data && data.length > 25 && <Button variant="ghost" size="sm" onClick={() => setPage({...current, offset: offset+25})}>More invitations</Button>}
      <StepUpDialog open={!!returning} onOpenChange={open => { if (!open) setReturning(undefined); }}
        title="Invite this person back?" action="member.create" confirmLabel="Request return"
        description={`An operator must verify the original person before sending a new link to ${returning?.email}. They return as a member with no previous grants. Any previous return link will expire.`}
        run={async token => {
          if (!returning) return;
          const { userId, email, previous } = returning;
          // Retain the previous profile without resubmitting a legacy name as a new one.
          await createLocalMember({ email, returnUserId: userId, role: "member",
            replace: previous && { invitationId: previous.invitationId, revision: previous.revision } }, token);
          await Promise.all([client.invalidateQueries({ queryKey: queryKeys.admin.invitations() }),
            client.invalidateQueries({ queryKey: queryKeys.admin.archives() })]);
        }} />
      <StepUpDialog open={!!selected} onOpenChange={open => { if (!open) setSelected(null); }}
        title="Revoke invitation?" action="member.create" confirmLabel="Revoke invitation" destructive
        description={"The link for " + selected?.email + " will stop working immediately."}
        run={async token => {
          if (!selected) return;
          await revokeInvitation({ invitationId: selected.invitationId, revision: selected.revision }, token);
          await Promise.all([client.invalidateQueries({ queryKey: queryKeys.admin.invitations() }),
            client.invalidateQueries({ queryKey: queryKeys.admin.archives() })]);
        }} />
    </section>
  );
}
