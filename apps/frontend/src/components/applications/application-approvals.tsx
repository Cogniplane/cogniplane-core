"use client";

import { Clock3 } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ApplicationActionRecord, ApplicationActionStatus } from "@cogniplane/shared-types";

import { decideApplicationAction, listApplicationActions } from "../../lib/applications-api";
import { useAuth } from "../../lib/auth-context";
import { PILL_AMBER, PILL_GRAY, PILL_GREEN, PILL_RED } from "../../lib/ui-tokens";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

// The approval inbox of external actions, outside chat. Each request shows all
// that the approval does: the exact email, who gets it, and until when.

const STATUS: Record<ApplicationActionStatus, { label: string; pill: string }> = {
  pending_approval: { label: "Waiting", pill: PILL_AMBER },
  dispatched: { label: "Approved for sending", pill: PILL_GREEN },
  rejected: { label: "Rejected", pill: PILL_GRAY },
  expired: { label: "Expired, not sent", pill: PILL_GRAY },
  cancelled: { label: "Cancelled, not sent", pill: PILL_GRAY },
  failed: { label: "Failed, not sent", pill: PILL_RED }
};

const REASONS: Record<string, string> = {
  superseded_by_newer_run: "A newer report replaced this request.",
  mandate_revoked: "The application mandate was revoked.",
  mandate_or_release_changed: "The active release or the mandate changed.",
  policy_kill_switch: "A Policy Center rule stopped it.",
  email_unavailable: "Email is off on this server.",
  no_eligible_recipients: "No recipient could receive it."
};

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

function timeLeft(iso: string, now: number): string {
  const minutes = Math.floor((new Date(iso).getTime() - now) / 60_000);
  if (minutes < 1) return "less than a minute left";
  if (minutes < 60) return `${plural(minutes, "minute")} left`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${plural(hours, "hour")} left` : `${plural(Math.floor(hours / 24), "day")} left`;
}

function person(recipient: ApplicationActionRecord["recipients"][number]): string {
  if (recipient.displayName && recipient.email) return `${recipient.displayName} (${recipient.email})`;
  return recipient.displayName ?? recipient.email ?? `${recipient.userId} (no longer a member)`;
}

function deliveryText({ queued, sent, failed }: ApplicationActionRecord["deliveries"]): string | null {
  const parts = [sent ? `${sent} sent` : "", queued ? `${queued} waiting to send` : "", failed ? `${failed} not sent` : ""].filter(Boolean);
  return parts.length ? `Emails: ${parts.join(", ")}` : null;
}

function PendingRequest({
  action,
  now,
  onDecided
}: {
  action: ApplicationActionRecord;
  now: number;
  onDecided: (message: string) => Promise<void>;
}) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function decide(decision: "approve" | "reject") {
    setBusy(decision);
    setError(null);
    try {
      const decided = await decideApplicationAction(action.actionId, { decision, note: note.trim() || null });
      await onDecided(
        decision === "reject"
          ? `Rejected "${action.subject}". No email was sent.`
          : decided.status === "dispatched"
            ? `Approved "${action.subject}". The emails are on their way.`
            : `"${action.subject}" was not sent. ${REASONS[decided.errorCode ?? ""] ?? ""}`.trim()
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "The decision was not saved. Try again.");
      setBusy(null);
    }
  }

  const titleId = `approval-${action.actionId}`;
  return (
    <li aria-labelledby={titleId} className="rounded-xl border border-warning/30 bg-warning-surface p-4 md:p-5">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
        <h3 id={titleId} className="min-w-0 break-words text-base font-semibold text-on-surface">
          Send “{action.subject}” to {plural(action.recipients.length, "person").replace("persons", "people")}
        </h3>
        {action.expiresAt ? (
          <p className="flex items-center gap-1.5 text-sm font-medium text-warning">
            <Clock3 aria-hidden="true" className="size-4" />
            <time dateTime={action.expiresAt} title={new Date(action.expiresAt).toLocaleString()}>
              {timeLeft(action.expiresAt, now)}
            </time>
          </p>
        ) : null}
      </div>
      <p className="mt-1 text-sm text-on-surface-variant">
        <Link href={`/applications/${encodeURIComponent(action.applicationId)}`} className="font-medium text-brand-strong underline underline-offset-2">
          {action.applicationName}
        </Link>{" "}
        found {plural(action.rowCount, "row")} at {new Date(action.referenceTime).toLocaleString()} (release v{action.releaseVersion}).
      </p>

      <dl className="mt-4 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[7rem_minmax(0,1fr)] sm:gap-y-3">
        <dt className="text-on-surface-variant">To</dt>
        <dd className="break-words text-on-surface">{action.recipients.map(person).join(", ")}</dd>
        <dt className="mt-2 text-on-surface-variant sm:mt-0">Message</dt>
        <dd className="max-w-[70ch] whitespace-pre-wrap break-words text-on-surface">{action.message || "No message text."}</dd>
      </dl>
      <p className="mt-3 max-w-[70ch] text-sm text-on-surface-variant">
        The email gives the row count and the report time, not the rows. If nobody approves in time, nothing is sent.
      </p>

      {error ? (
        <p role="alert" className="mt-3 text-sm font-medium text-danger">
          {error}
        </p>
      ) : null}
      <div className="mt-4 flex flex-wrap items-end gap-2">
        <label className="w-full space-y-1 text-sm text-on-surface-variant sm:w-auto sm:min-w-48 sm:flex-1">
          <span>Note (optional)</span>
          <Input value={note} maxLength={500} disabled={busy !== null} onChange={(event) => setNote(event.target.value)} />
        </label>
        <Button variant="outline" disabled={busy !== null} onClick={() => void decide("reject")}>
          {busy === "reject" ? "Rejecting…" : "Reject"}
        </Button>
        <Button disabled={busy !== null} onClick={() => void decide("approve")}>
          {busy === "approve" ? "Approving…" : "Approve and send"}
        </Button>
      </div>
    </li>
  );
}

export function ApplicationApprovals() {
  const { user } = useAuth();
  const canDecide = user?.role === "owner" || user?.role === "admin";
  const [pending, setPending] = useState<ApplicationActionRecord[] | null>(null);
  const [recent, setRecent] = useState<ApplicationActionRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const heading = useRef<HTMLHeadingElement>(null);

  const refresh = useCallback(async () => {
    try {
      const [waiting, all] = await Promise.all([
        listApplicationActions({ view: "pending" }),
        listApplicationActions({ view: "recent" })
      ]);
      setPending(waiting);
      setRecent(all.filter((action) => action.status !== "pending_approval").slice(0, 20));
      setNow(Date.now());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "The requests did not load.");
    }
  }, []);

  // Another manager can decide first, and deadlines pass while the page is open.
  useEffect(() => {
    if (!canDecide) return;
    const first = setTimeout(() => void refresh(), 0);
    const timer = setInterval(() => void refresh(), 30_000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [canDecide, refresh]);

  if (!canDecide) {
    return <p className="text-sm text-on-surface-variant">Only owners and admins can approve the actions of applications.</p>;
  }

  return (
    <div className="space-y-8">
      <div>
        <Link href="/applications" className="text-sm text-on-surface-variant underline underline-offset-2">
          Back to applications
        </Link>
        <h2 ref={heading} tabIndex={-1} className="mt-2 text-lg font-semibold text-on-surface outline-none">
          Approvals
        </h2>
        <p className="max-w-[70ch] text-sm text-on-surface-variant">
          Actions of approved applications that reach people outside the report. Each one waits for an owner or an admin.
        </p>
      </div>

      <p role="status" className={notice ? "rounded-lg border border-outline-variant bg-surface-container px-4 py-3 text-sm text-on-surface" : "sr-only"}>
        {notice}
      </p>
      {error ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-danger/40 bg-danger-surface px-4 py-3 text-sm text-danger">
          <span>{error}</span>
          <Button variant="outline" size="sm" onClick={() => void refresh()}>
            Try again
          </Button>
        </div>
      ) : null}

      <section aria-label="Waiting for a decision">
        {pending === null ? (
          error ? null : <p className="text-sm text-on-surface-variant">Loading requests…</p>
        ) : pending.length === 0 ? (
          <p className="text-sm text-on-surface-variant">
            Nothing waits for approval. When a report has an email to send, you get a notice and the request shows here.
          </p>
        ) : (
          <ul className="space-y-4">
            {pending.map((action) => (
              <PendingRequest
                key={action.actionId}
                action={action}
                now={now}
                onDecided={async (message) => {
                  setNotice(message);
                  await refresh();
                  // The decided request and its focused button are gone.
                  heading.current?.focus();
                }}
              />
            ))}
          </ul>
        )}
      </section>

      {recent.length > 0 ? (
        <section className="space-y-3">
          <h3 className="text-base font-semibold text-on-surface">Recent</h3>
          <ul className="divide-y divide-outline-variant rounded-lg border border-outline-variant bg-surface-container-lowest">
            {recent.map((action) => {
              const details = [
                action.decidedAt ? `Decided ${new Date(action.decidedAt).toLocaleString()}` : `Requested ${new Date(action.createdAt).toLocaleString()}`,
                REASONS[action.errorCode ?? ""],
                deliveryText(action.deliveries),
                action.decisionNote ? `Note: ${action.decisionNote}` : null
              ].filter(Boolean);
              return (
                <li key={action.actionId} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 p-3 text-sm">
                  <div className="min-w-0">
                    <p className="break-words font-medium text-on-surface">{action.subject}</p>
                    <p className="break-words text-on-surface-variant">
                      {action.applicationName} · {details.join(" · ")}
                    </p>
                  </div>
                  <span className={STATUS[action.status].pill}>{STATUS[action.status].label}</span>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
