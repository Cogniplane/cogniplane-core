"use client";

import { useId, useState } from "react";
import type { AdminUser, ApplicationEmailAction, ApplicationManifest, ApplicationReleaseRecord } from "@cogniplane/shared-types";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

const TTL_CHOICES = [
  [60, "1 hour"],
  [240, "4 hours"],
  [1_440, "1 day"],
  [4_320, "3 days"],
  [10_080, "7 days"]
] as const;

export function memberLabel(members: readonly AdminUser[], userId: string): string {
  const member = members.find((candidate) => candidate.userId === userId);
  return member ? [member.displayName, member.email].filter(Boolean).join(" · ") || userId : userId;
}

/** What a release does besides its report. The reviewer approves exactly this. */
export function ReleaseEffects({ manifest, members }: { manifest: ApplicationManifest; members: readonly AdminUser[] }) {
  const action = manifest.actions?.[0];
  return (
    <>
      <div>
        <span className="font-medium text-on-surface">External action:</span>{" "}
        {action ? (
          <>
            sends the email “{action.subject}” to {action.recipientUserIds.map((id) => memberLabel(members, id)).join(", ")}
            {action.onlyWhenRows ? ", only when the report has rows" : ", after every report"}.{" "}
            <strong className="font-medium text-on-surface">
              {action.requiresApproval
                ? `A person approves each email within ${TTL_CHOICES.find(([value]) => value === action.approvalTtlMinutes)?.[1] ?? `${action.approvalTtlMinutes} minutes`}.`
                : "It sends without another approval."}
            </strong>
            {action.message ? <span className="mt-1 block whitespace-pre-wrap">{action.message}</span> : null}
          </>
        ) : (
          "none"
        )}
      </div>
      {manifest.eventCondition ? (
        <div>
          <span className="font-medium text-on-surface">Condition for runs that new data starts:</span>
          <pre className="mt-1 whitespace-pre-wrap font-mono text-on-surface">{manifest.eventCondition.sqlQuery}</pre>
        </div>
      ) : null}
    </>
  );
}

export function ReleaseDraftForm({
  base,
  members,
  busy,
  onSave
}: {
  base: ApplicationReleaseRecord;
  members: readonly AdminUser[];
  busy: boolean;
  onSave: (input: { sqlQuery: string; metricDefinition: string; manifest: ApplicationManifest }) => void;
}) {
  const baseAction = base.manifest.actions?.[0];
  const [sql, setSql] = useState(base.sqlQuery);
  const [metric, setMetric] = useState(base.metricDefinition);
  const [condition, setCondition] = useState(base.manifest.eventCondition?.sqlQuery ?? "");
  const [sendsEmail, setSendsEmail] = useState(Boolean(baseAction));
  const [action, setAction] = useState<ApplicationEmailAction>(
    baseAction ?? {
      key: "notify", kind: "email", recipientUserIds: [], subject: "", message: "", onlyWhenRows: true, requiresApproval: true, approvalTtlMinutes: 1_440
    }
  );
  const id = useId();
  const change = (next: Partial<ApplicationEmailAction>) => setAction((current) => ({ ...current, ...next }));

  // A recipient who left the organization has no checkbox, and the save would be refused.
  const known = new Set(members.map((member) => member.userId));
  const departed = members.length === 0 ? [] : action.recipientUserIds.filter((userId) => !known.has(userId));
  const recipientUserIds = action.recipientUserIds.filter((userId) => !departed.includes(userId));

  function submit(event: React.FormEvent) {
    event.preventDefault();
    const { eventCondition: _condition, actions: _actions, ...manifest } = base.manifest;
    onSave({
      sqlQuery: sql.trim(),
      metricDefinition: metric.trim(),
      manifest: {
        ...manifest,
        ...(condition.trim() ? { eventCondition: { sqlQuery: condition.trim() } } : {}),
        ...(sendsEmail ? { actions: [{ ...action, recipientUserIds, subject: action.subject.trim(), message: action.message.trim() }] } : {})
      }
    });
  }

  const incomplete = !sql.trim() || (sendsEmail && (!action.subject.trim() || recipientUserIds.length === 0));
  return (
    <form onSubmit={submit} className="space-y-4 rounded-lg bg-surface-container-low p-4 text-sm">
      <p className="font-medium text-on-surface">New release draft from v{base.version}</p>
      <div className="space-y-1">
        <label htmlFor={`${id}-metric`} className="block text-on-surface-variant">Metric definition</label>
        <Input id={`${id}-metric`} value={metric} onChange={(event) => setMetric(event.target.value)} />
      </div>
      <div className="space-y-1">
        <label htmlFor={`${id}-sql`} className="block text-on-surface-variant">Report SQL (checked on save)</label>
        <Textarea id={`${id}-sql`} rows={6} value={sql} onChange={(event) => setSql(event.target.value)} className="font-mono text-xs" />
      </div>
      <div className="space-y-1">
        <label htmlFor={`${id}-condition`} className="block text-on-surface-variant">Condition for runs that new data starts (optional SQL)</label>
        <Textarea
          id={`${id}-condition`}
          rows={2}
          value={condition}
          placeholder={`SELECT COUNT(*) > 0 AS should_run FROM ${base.manifest.inputs[0]?.alias ?? "tickets"}`}
          aria-describedby={`${id}-condition-help`}
          onChange={(event) => setCondition(event.target.value)}
          className="font-mono text-xs"
        />
        <p id={`${id}-condition-help`} className="text-xs text-on-surface-variant">
          One row with the column should_run. Unless it is TRUE, no report is published. Schedules, webhooks and “Run now” ignore it.
        </p>
      </div>

      <div className="space-y-3">
        <label className="flex items-start gap-2 text-on-surface">
          <input type="checkbox" className="mt-0.5" checked={sendsEmail} onChange={(event) => setSendsEmail(event.target.checked)} />
          <span>Send an email after the report</span>
        </label>
        {sendsEmail ? (
          <div className="space-y-3 pl-6">
            <div className="space-y-1">
              <label htmlFor={`${id}-subject`} className="block text-on-surface-variant">Subject</label>
              <Input id={`${id}-subject`} maxLength={150} value={action.subject} onChange={(event) => change({ subject: event.target.value })} />
            </div>
            <div className="space-y-1">
              <label htmlFor={`${id}-message`} className="block text-on-surface-variant">Message (optional)</label>
              <Textarea id={`${id}-message`} rows={3} maxLength={2000} value={action.message} onChange={(event) => change({ message: event.target.value })} />
              <p className="text-xs text-on-surface-variant">The email adds the row count and the report time. It never holds report rows.</p>
            </div>
            <fieldset className="space-y-1">
              <legend className="text-on-surface-variant">Recipients ({recipientUserIds.length} of 20 at most)</legend>
              {departed.length > 0 ? (
                <p className="text-xs text-warning">
                  Left out because they are no longer members: {departed.join(", ")}
                </p>
              ) : null}
              <div className="max-h-44 space-y-1 overflow-y-auto rounded-md border border-outline-variant bg-surface-container-lowest p-2">
                {members.length === 0 ? <p className="text-on-surface-variant">The members did not load.</p> : null}
                {members.map((member) => {
                  const checked = recipientUserIds.includes(member.userId);
                  return (
                    <label key={member.userId} className="flex items-start gap-2 text-on-surface">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={checked}
                        disabled={!checked && recipientUserIds.length >= 20}
                        onChange={(event) =>
                          change({
                            recipientUserIds: event.target.checked
                              ? [...recipientUserIds, member.userId]
                              : recipientUserIds.filter((userId) => userId !== member.userId)
                          })
                        }
                      />
                      <span className="min-w-0 break-words">{memberLabel(members, member.userId)}</span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
            <label className="flex items-start gap-2 text-on-surface">
              <input type="checkbox" className="mt-0.5" checked={action.onlyWhenRows} onChange={(event) => change({ onlyWhenRows: event.target.checked })} />
              <span>Only when the report has rows</span>
            </label>
            <label className="flex items-start gap-2 text-on-surface">
              <input type="checkbox" className="mt-0.5" checked={action.requiresApproval} onChange={(event) => change({ requiresApproval: event.target.checked })} />
              <span>An owner or admin approves each email before it is sent</span>
            </label>
            {action.requiresApproval ? (
              <div className="flex flex-wrap items-center gap-2">
                <label htmlFor={`${id}-ttl`} className="text-on-surface-variant">Without an approval, drop it after</label>
                <select
                  id={`${id}-ttl`}
                  value={action.approvalTtlMinutes}
                  onChange={(event) => change({ approvalTtlMinutes: Number(event.target.value) })}
                  className="h-9 rounded-md border border-input bg-surface-container-lowest px-3 text-on-surface"
                >
                  {TTL_CHOICES.some(([value]) => value === action.approvalTtlMinutes) ? null : (
                    <option value={action.approvalTtlMinutes}>{action.approvalTtlMinutes} minutes</option>
                  )}
                  {TTL_CHOICES.map(([value, label]) => (
                    <option key={value} value={value}>{label}</option>
                  ))}
                </select>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
      <Button type="submit" size="sm" disabled={busy || incomplete}>
        {busy ? "Saving…" : "Save draft"}
      </Button>
    </form>
  );
}
