"use client";

import { useId, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { CreateLocalMemberRequest, Invitation, MemberLinkResponse } from "@cogniplane/shared-types";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { createLocalMember, isStepUpRefusal, localAuthMessage } from "../../../lib/local-auth-api";
import { invitationDestination } from "../../../lib/auth-destination";
import { queryKeys } from "../../../lib/query-keys";
import { IssuedLinkDialog } from "./issued-link-dialog";
import { newPersonRoles } from "./local-account.logic";
import { ROLE_INFO, type Actor, type MemberRole } from "./person-access.logic";
import { StepUpDialog } from "./step-up-dialog";

export type IssuedInvitation = { delivery: MemberLinkResponse; name: string };

export function AddPersonButton({ actor, previous }: { actor: Actor; previous?: Invitation }) {
  const [draft, setDraft] = useState<{ previous?: Invitation } | null>(null);
  const [link, setLink] = useState<IssuedInvitation | null>(null);
  return <>
    <Button size="sm" onClick={() => setDraft({ previous })}>{previous ? "Reissue" : "Invite person"}</Button>
    {draft && <InvitationEditor actor={actor} previous={draft.previous} onIssued={setLink} onClose={() => setDraft(null)} />}
    <IssuedLinkDialog invitation delivery={link?.delivery ?? null} name={link?.name ?? ""} onClose={() => setLink(null)} />
  </>;
}

// Keep one snapshot from the time the manager opened the draft, even if the
// corresponding row changes or disappears during the next refresh.
export function InvitationEditor({ actor, previous, onIssued, onClose }: {
  actor: Actor; previous?: Invitation; onIssued: (link: IssuedInvitation) => void; onClose: () => void
}) {
  const [destination, setDestination] = useState(previous?.destination ?? "");
  const destinationId = useId();
  const action = previous ? "Reissue" : "Invite person";
  const queryClient = useQueryClient();
  const emailId = useId();
  const nameId = useId();
  const roleId = useId();
  const [email, setEmail] = useState(previous?.email ?? "");
  const [name, setName] = useState(previous?.displayName ?? "");
  const [role, setRole] = useState<MemberRole>(previous?.role ?? "member");
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<CreateLocalMemberRequest | null>(null);
  const roles = newPersonRoles(actor);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    const path = invitationDestination(destination.trim() || "/");
    if (!path) return setError("Enter a workspace path such as /projects, or leave it empty for Home.");
    setConfirming({ email, displayName: name.trim() || undefined, role, destination: path || "/",
      replace: previous && { invitationId: previous.invitationId, revision: previous.revision } });
  };

  const create = async (stepUpToken: string) => {
    if (!confirming) return;
    try {
      const created = await createLocalMember(confirming, stepUpToken);
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.invitations() });
      onIssued({ delivery: { link: created.link, email: created.email }, name: confirming.displayName || confirming.email });
      onClose();
    } catch (caught) {
      // A refused proof stays in the step-up dialog, to try again.
      if (isStepUpRefusal(caught)) throw caught;
      setError(localAuthMessage(caught, "The person could not be added. Try again."));
      setConfirming(null);
    }
  };

  return (
    <>
      <Dialog open={!confirming} onOpenChange={open => { if (!open) onClose(); }}>
        <DialogContent>
          <form onSubmit={submit} className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle>{previous ? "Reissue invitation" : "Invite a person"}</DialogTitle>
              <DialogDescription>{previous ? "This replaces the previous link. " : ""}They join only after they accept the invitation and secure their account.</DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={emailId}>Email</Label>
              <Input id={emailId} type="email" required autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={nameId}>Name (optional)</Label>
              <Input id={nameId} type="text" maxLength={200} autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={roleId}>Role</Label>
              <select
                id={roleId}
                value={role}
                onChange={(e) => setRole(e.target.value as MemberRole)}
                disabled={roles.length === 1}
                className="h-9 rounded-md border border-input bg-transparent px-3 text-sm text-on-surface"
              >
                {roles.map((choice) => <option key={choice} value={choice}>{ROLE_INFO[choice].label}</option>)}
              </select>
              <p className="text-xs text-on-surface-variant">{ROLE_INFO[role].summary}</p>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={destinationId}>Page after sign-in (optional)</Label>
              <Input id={destinationId} placeholder="/projects" value={destination} maxLength={2048} onChange={e => setDestination(e.target.value)} />
              <p className="text-xs text-on-surface-variant">A link gives no extra access. Leave blank for Home.</p>
            </div>
            {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
              <Button type="submit">{action}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <StepUpDialog
        open={!!confirming}
        onOpenChange={open => { if (!open) setConfirming(null); }}
        action="member.create"
        title={`Invite ${confirming?.email || "this person"}?`}
        description={`Grant the ${ROLE_INFO[confirming?.role ?? "member"].label.toLowerCase()} role when they accept. This link expires in 72 hours.`}
        confirmLabel={action}
        run={create}
      />
    </>
  );
}
