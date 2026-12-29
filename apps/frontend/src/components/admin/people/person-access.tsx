"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { DepartureReview } from "./departure-review";
import type { AdminUser, ArchiveRequest } from "@cogniplane/shared-types";

import { Button } from "@/components/ui/button";
import { changeMemberRole, removeMember, setUserBetaTester } from "../../../lib/admin-api";
import { DEV_MODE } from "../../../lib/dev-mode";
import { isStepUpRefusal } from "../../../lib/local-auth-api";
import { queryKeys } from "../../../lib/query-keys";
import {
  displayName,
  isMemberGone,
  memberActionError,
  removeLockReason,
  ROLE_INFO,
  roleChoices,
  roleLockReason,
  TEST_ACCESS_SCOPE,
  type Actor,
  type MemberRole
} from "./person-access.logic";
import { PersonSignIn } from "./person-sign-in";
import { StepUpDialog } from "./step-up-dialog";
import { RoleChangeDialog } from "./role-change-dialog";

const ROW = "flex flex-col gap-2 py-4";
const ROW_LABEL = "text-xs font-semibold uppercase tracking-wide text-on-surface-variant";

export function PersonAccess({ person, actor }: { person: AdminUser; actor: Actor }) {
  const queryClient = useQueryClient();
  const router = useRouter();
  const name = displayName(person);
  const [status, setStatus] = useState("");
  const [retiring, setRetiring] = useState(false);
  const own = person.userId === actor.userId;
  const [roleOpen, setRoleOpen] = useState(false);
  // A new key per opening starts the role dialog at its first step.
  const [roleDialogKey, setRoleDialogKey] = useState(0);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const roleButtonRef = useRef<HTMLButtonElement>(null);
  const removeButtonRef = useRef<HTMLButtonElement>(null);

  // The dialogs open without a Radix trigger, so Radix does not know where to
  // return focus. Return it to the button that opened the dialog. If that
  // button is gone (for example, after a promotion to owner), use the heading.
  // Read the refs only in the close event, not during render.
  const restoreFocus = (event: Event, trigger: HTMLElement | null) => {
    event.preventDefault();
    (trigger ?? headingRef.current)?.focus();
  };
  const handleRoleDialogCloseFocus = (event: Event) => restoreFocus(event, roleButtonRef.current);
  const handleRemoveDialogCloseFocus = (event: Event) => restoreFocus(event, removeButtonRef.current);

  const refreshPeople = () => queryClient.invalidateQueries({ queryKey: queryKeys.admin.users() });
  // Test access changes which test-only resources this person gets.
  const refreshPersonAccess = () => queryClient.invalidateQueries({ queryKey: queryKeys.admin.personAccessAll() });

  const testAccess = useMutation({
    mutationFn: (next: boolean) => setUserBetaTester(person.userId, next),
    onMutate: () => setStatus(""),
    onSuccess: async (user) => {
      void refreshPersonAccess();
      await refreshPeople();
      setStatus(user.isBetaTester ? "Test access is on." : "Test access is off.");
    },
    onError: (error) => { if (isMemberGone(error)) void refreshPeople(); }
  });

  const role = useMutation({
    mutationFn: ({ next, stepUpToken }: { next: MemberRole; stepUpToken: string }) =>
      changeMemberRole(person.userId, next, stepUpToken),
    onMutate: () => setStatus(""),
    onSuccess: async (_result, { next }) => {
      await refreshPeople();
      setRoleOpen(false);
      setStatus(_result?.pending ? "A different owner must confirm this role change in People within 24 hours." :
        `Role changed to ${ROLE_INFO[next].label.toLowerCase()}.`);
    },
    onError: (error) => { if (isMemberGone(error)) void refreshPeople(); }
  });

  // A role change and a removal need the manager's proof again.
  const [review, setReview] = useState(false);
  const [plan, setPlan] = useState<ArchiveRequest>();
  const [removeOpen, setRemoveOpen] = useState(false);
  // The role that waits for the manager's proof, after the role dialog.
  const [nextRole, setNextRole] = useState<MemberRole | null>(null);
  const [roleProofOpen, setRoleProofOpen] = useState(false);

  const confirmRole = (next: MemberRole) => {
    setNextRole(next);
    setRoleOpen(false);
    setRoleProofOpen(true);
  };

  const changeRole = async (stepUpToken: string) => {
    if (!nextRole) return;
    try {
      await role.mutateAsync({ next: nextRole, stepUpToken });
    } catch (caught) {
      // A refused proof stays in the step-up dialog, to try again. Other
      // refusals show in the role dialog, at the step the manager left.
      if (isStepUpRefusal(caught)) throw caught;
      setRoleOpen(true);
    }
  };

  function finishRemoval(message: string) {
    queryClient.removeQueries({ queryKey: queryKeys.admin.memberMonthUsage(person.userId) });
    queryClient.removeQueries({ queryKey: queryKeys.admin.personAccessAll() });
    void refreshPeople();
    void queryClient.invalidateQueries({ queryKey: queryKeys.admin.archives() });
    void queryClient.invalidateQueries({ queryKey: queryKeys.admin.invitations() });
    setRemoveOpen(false);
    toast.success(message);
    router.push("/admin/users");
  }

  const choices = roleChoices(actor, person);
  const roleLock = roleLockReason(actor, person);
  const removeLock = removeLockReason(actor, person);

  return (
    <aside aria-labelledby="person-access-heading" className="min-w-0 lg:border-l lg:border-outline-variant lg:pl-8">
      <h3 ref={headingRef} id="person-access-heading" tabIndex={-1} className="text-lg font-semibold text-on-surface outline-none">Access</h3>
      <p role="status" aria-live="polite" className="min-h-5 text-sm text-success">{status}</p>

      <div className="divide-y divide-outline-variant">
        <section aria-label="Role" className={ROW}>
          <h4 className={ROW_LABEL}>Role</h4>
          <p className="text-base font-semibold text-on-surface">{ROLE_INFO[person.role].label}</p>
          <p className="text-sm text-on-surface-variant">{ROLE_INFO[person.role].summary}</p>
          {choices.length > 0 ? (
            <Button ref={roleButtonRef} variant="outline" size="sm" className="self-start" onClick={() => { role.reset(); setRoleDialogKey((key) => key + 1); setRoleOpen(true); }}>
              Change role
            </Button>
          ) : (
            <p className="text-xs text-on-surface-faint">{roleLock}</p>
          )}
          {person.ownershipRequestedBy && <p className="text-sm text-on-surface-variant">
            {person.role === "owner" ? "Step-down requested." : "Owner promotion requested."} A different owner must confirm within 24 hours.
          </p>}
          {!DEV_MODE && actor.role === "owner" && person.role === "owner" && (own || person.ownershipRequestedBy === person.userId) && (
            <Button variant="outline" size="sm" className="self-start" onClick={() => setRetiring(true)}>
              {own ? "Request to step down" : "Approve step-down"}
            </Button>
          )}
        </section>

        <PersonSignIn person={person} actor={actor} onStatus={setStatus} />

        <section aria-label="Test access" className={ROW}>
          <h4 className={ROW_LABEL}>Test access</h4>
          <p className="text-base font-semibold text-on-surface">{person.isBetaTester ? "On" : "Off"}</p>
          <p className="text-sm text-on-surface-variant">{TEST_ACCESS_SCOPE}</p>
          <Button
            variant={person.isBetaTester ? "outline" : "secondary"}
            size="sm"
            className="self-start"
            disabled={testAccess.isPending}
            aria-busy={testAccess.isPending}
            onClick={() => testAccess.mutate(!person.isBetaTester)}
          >
            {testAccess.isPending ? "Saving…" : person.isBetaTester ? "Turn off test access" : "Turn on test access"}
          </Button>
          {testAccess.error ? (
            <p role="alert" className="text-sm text-danger">
              {memberActionError(testAccess.error, "Could not change test access.")}
            </p>
          ) : null}
        </section>
      </div>

      <div className="mt-6 border-t border-dashed border-outline-variant pt-4">
        {removeLock ? (
          <p className="text-xs text-on-surface-faint">{removeLock}</p>
        ) : (
          <>
            <Button
              ref={removeButtonRef}
              variant="ghost"
              size="sm"
              className="-ml-3 text-danger hover:bg-danger-surface hover:text-danger"
              onClick={() => setReview(!review)} aria-expanded={review}
            >
              Archive account…
            </Button>
            {review && <DepartureReview userId={person.userId} owner={actor.role === "owner"}
              cancel={() => setReview(false)} confirm={value => { setPlan(value); setReview(false); setRemoveOpen(true); }} />}
          </>
        )}
      </div>

      <StepUpDialog open={retiring} onOpenChange={setRetiring} action="member.role_change"
        title={own ? "Step down as owner?" : `Approve ${name}'s step-down?`}
        description={own ? "A different owner with recovery codes must approve your request within 24 hours. You will become a member." :
          "This changes the owner to a member only if they requested it within the last 24 hours. Review their responsibilities before archiving."}
        confirmLabel={own ? "Request step-down" : "Approve step-down"}
        run={async token => {
          const result = await changeMemberRole(person.userId, "member", token, true);
          await refreshPeople();
          setStatus(result.pending ? "Another owner must approve the request within 24 hours." : "Role changed to member.");
        }} />
      <RoleChangeDialog
        key={roleDialogKey}
        open={roleOpen}
        onOpenChange={setRoleOpen}
        onCloseAutoFocus={handleRoleDialogCloseFocus}
        name={name}
        currentRole={person.role}
        choices={choices}
        pending={role.isPending}
        error={role.error && !isStepUpRefusal(role.error) ? memberActionError(role.error, "Could not change the role.") : null}
        onConfirm={confirmRole}
      />
      <StepUpDialog
        open={roleProofOpen}
        onOpenChange={setRoleProofOpen}
        onCloseAutoFocus={handleRoleDialogCloseFocus}
        action="member.role_change"
        title={nextRole === "owner" ? `Make ${name} an owner?` : `Change ${name} to ${ROLE_INFO[nextRole ?? "member"].label.toLowerCase()}?`}
        description={`${ROLE_INFO[person.role].label} to ${ROLE_INFO[nextRole ?? "member"].label.toLowerCase()}.${nextRole === "owner" ? " Another active owner must confirm when available." : ""}`}
        confirmLabel={nextRole === "owner" ? "Make owner" : `Change to ${ROLE_INFO[nextRole ?? "member"].label.toLowerCase()}`}
        run={changeRole}
      />
      <StepUpDialog
        open={removeOpen}
        onOpenChange={setRemoveOpen}
        onCloseAutoFocus={handleRemoveDialogCloseFocus}
        action="member.remove"
        title={`Archive ${name}'s account?`}
        description="Transfer the selected responsibilities, end all sessions and retire sign-in methods. Personal credentials never transfer. Check revocation at each external service."
        confirmLabel="Archive account"
        destructive
        run={async (token) => {
          try {
            if (!plan) return;
            await removeMember(person.userId, token, plan);
          } catch (caught) {
            if (!isMemberGone(caught)) throw caught;
            finishRemoval(`${name} is no longer a member of the organization.`);
            return;
          }
          finishRemoval(`${name} was archived.`);
        }}
      />
    </aside>
  );
}
