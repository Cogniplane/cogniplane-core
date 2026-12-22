"use client";

import { useCallback, useEffect, useId, useState } from "react";
import type {
  ApplicationEventRecord,
  ApplicationTriggerRecord,
  ApplicationTriggersResponse,
  CreateApplicationTriggerRequest
} from "@cogniplane/shared-types";

import { StepUpCancelledError } from "../../lib/api-client";
import {
  createApplicationTrigger,
  getApplicationTriggerEvent,
  listApplicationTriggers,
  rotateApplicationWebhookSecret,
  setApplicationTriggerEnabled,
  webhookUrl
} from "../../lib/applications-api";
import { PILL_GRAY, PILL_GREEN } from "../../lib/ui-tokens";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

// The events that start runs of one application: a refreshed dataset, or a
// signed webhook from another system.

const EVENT_REASONS: Record<string, string> = {
  application_run_queue_full: "waits, the run queue is full",
  newer_refresh: "a newer refresh has the run",
  trigger_disabled: "the trigger was off",
  mandate_revoked: "the mandate was revoked",
  application_not_active: "the application was not active",
  no_active_release: "no release was active",
  release_not_valid: "the release was not valid"
};

function eventText(event: ApplicationEventRecord): string {
  const reason = event.errorCode ? EVENT_REASONS[event.errorCode] ?? event.errorCode : null;
  switch (event.status) {
    case "run_created":
      return "Started a run";
    case "pending":
      return reason ? `Pending: ${reason}` : "Pending";
    case "superseded":
      return "No own run: a newer refresh has the run";
    case "discarded":
      return `No run${reason ? `: ${reason}` : ""}`;
  }
}

function CopyField({ label, value }: { label: string; value: string }) {
  const id = useId();
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-sm text-on-surface-variant">
        {label}
      </label>
      <div className="flex gap-2">
        <Input id={id} readOnly value={value} className="font-mono text-xs" onFocus={(event) => event.target.select()} />
        <Button
          type="button"
          variant="outline"
          aria-label={`Copy: ${label}`}
          onClick={() =>
            void navigator.clipboard.writeText(value).then(
              () => setState("copied"),
              () => setState("failed")
            )
          }
        >
          {state === "copied" ? "Copied" : "Copy"}
        </Button>
      </div>
      <p role="status" className={state === "failed" ? "text-sm text-danger" : "sr-only"}>
        {state === "copied" ? `${label} copied.` : state === "failed" ? "The browser did not copy it. Select the text and copy it." : ""}
      </p>
    </div>
  );
}

export function ApplicationTriggers({
  applicationId,
  datasets
}: {
  applicationId: string;
  /** The inputs of the releases: only these can start a run. */
  datasets: Array<{ datasetId: string; name: string }>;
}) {
  const [data, setData] = useState<ApplicationTriggersResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState<CreateApplicationTriggerRequest["kind"]>("dataset_refresh");
  const [name, setName] = useState("");
  const [datasetId, setDatasetId] = useState("");
  const [secret, setSecret] = useState<{ trigger: ApplicationTriggerRecord; secret: string } | null>(null);
  const [rotating, setRotating] = useState<ApplicationTriggerRecord | null>(null);
  const [revokePrevious, setRevokePrevious] = useState(false);
  const [payload, setPayload] = useState<{ eventId: string; text: string } | null>(null);
  const fieldId = useId();

  const refresh = useCallback(async () => {
    try {
      setData(await listApplicationTriggers(applicationId));
    } catch (err) {
      setError(err instanceof Error ? err.message : "The triggers did not load.");
    }
  }, [applicationId]);

  useEffect(() => {
    const first = setTimeout(() => void refresh(), 0);
    return () => clearTimeout(first);
  }, [refresh]);

  /** Returns false when the change was not made. */
  async function change(work: () => Promise<unknown>): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      await work();
      await refresh();
      return true;
    } catch (err) {
      if (!(err instanceof StepUpCancelledError)) setError(err instanceof Error ? err.message : "The change was not saved.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  const usedDatasets = new Set(data?.triggers.map((trigger) => trigger.datasetId));
  const freeDatasets = datasets.filter((dataset) => !usedDatasets.has(dataset.datasetId));
  const selectedDataset = datasetId || freeDatasets[0]?.datasetId || "";
  const datasetName = (id: string | null) => datasets.find((dataset) => dataset.datasetId === id)?.name ?? id ?? "";
  const triggerName = (id: string) => data?.triggers.find((trigger) => trigger.triggerId === id)?.name ?? "Trigger";

  async function add(event: React.FormEvent) {
    event.preventDefault();
    const input: CreateApplicationTriggerRequest =
      kind === "webhook"
        ? { kind, name: name.trim() }
        : { kind, name: name.trim() || `${datasetName(selectedDataset)} refreshed`, datasetId: selectedDataset };
    const done = await change(async () => {
      const created = await createApplicationTrigger(applicationId, input);
      if (created.secret) setSecret({ trigger: created.trigger, secret: created.secret });
    });
    if (!done) return;
    setAdding(false);
    setName("");
    setDatasetId("");
  }

  async function togglePayload(eventId: string) {
    if (payload?.eventId === eventId) return setPayload(null);
    try {
      const detail = await getApplicationTriggerEvent(applicationId, eventId);
      setPayload({ eventId, text: detail.payloadText ?? "The payload was deleted after 30 days." });
    } catch (err) {
      setError(err instanceof Error ? err.message : "The payload did not load.");
    }
  }

  return (
    <section className="space-y-4 rounded-xl border border-outline-variant bg-surface-container-lowest p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-on-surface">Events that start a run</h3>
          <p className="max-w-[70ch] text-sm text-on-surface-variant">
            New data or a signed webhook can start the active release. The same event never starts two runs.
          </p>
        </div>
        <Button size="sm" variant="outline" disabled={busy} aria-expanded={adding} onClick={() => setAdding((open) => !open)}>
          {adding ? "Cancel" : "Add trigger"}
        </Button>
      </div>

      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}

      {secret ? (
        <div className="space-y-3 rounded-lg bg-warning-surface p-4">
          <div>
            <h4 className="text-sm font-semibold text-on-surface">Copy the signing secret of “{secret.trigger.name}” now</h4>
            <p className="max-w-[70ch] text-sm text-on-surface-variant">
              This is the only time it is shown. The sender signs each request with it, as in Standard Webhooks.
            </p>
          </div>
          <CopyField label="Signing secret" value={secret.secret} />
          <Button size="sm" variant="outline" onClick={() => setSecret(null)}>
            I saved the secret
          </Button>
        </div>
      ) : null}

      {adding ? (
        <form onSubmit={add} className="grid gap-3 rounded-lg bg-surface-container-low p-4 sm:grid-cols-2">
          <div className="space-y-1 text-sm">
            <label htmlFor={`${fieldId}-kind`} className="block text-on-surface-variant">
              Start a run when
            </label>
            <select
              id={`${fieldId}-kind`}
              value={kind}
              onChange={(event) => setKind(event.target.value as typeof kind)}
              className="h-9 w-full rounded-md border border-input bg-surface-container-lowest px-3 text-on-surface"
            >
              <option value="dataset_refresh">A dataset gets new data</option>
              <option value="webhook">Another system sends a webhook</option>
            </select>
          </div>
          {kind === "dataset_refresh" ? (
            <div className="space-y-1 text-sm">
              <label htmlFor={`${fieldId}-dataset`} className="block text-on-surface-variant">
                Dataset
              </label>
              <select
                id={`${fieldId}-dataset`}
                value={selectedDataset}
                disabled={freeDatasets.length === 0}
                onChange={(event) => setDatasetId(event.target.value)}
                className="h-9 w-full rounded-md border border-input bg-surface-container-lowest px-3 text-on-surface"
              >
                {freeDatasets.length === 0 ? <option value="">Every input dataset has a trigger</option> : null}
                {freeDatasets.map((dataset) => (
                  <option key={dataset.datasetId} value={dataset.datasetId}>
                    {dataset.name}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <div className="space-y-1 text-sm">
              <label htmlFor={`${fieldId}-name`} className="block text-on-surface-variant">
                Name of the sender
              </label>
              <Input id={`${fieldId}-name`} required maxLength={120} value={name} onChange={(event) => setName(event.target.value)} />
            </div>
          )}
          <div className="sm:col-span-2">
            <Button type="submit" size="sm" disabled={busy || (kind === "webhook" ? !name.trim() : !selectedDataset)}>
              {busy ? "Adding…" : kind === "webhook" ? "Create webhook" : "Add trigger"}
            </Button>
          </div>
        </form>
      ) : null}

      {data === null ? (
        error ? null : <p className="text-sm text-on-surface-variant">Loading triggers…</p>
      ) : data.triggers.length === 0 ? (
        <p className="text-sm text-on-surface-variant">No triggers. Runs start from the schedule or from “Run now”.</p>
      ) : (
        <ul className="divide-y divide-outline-variant">
          {data.triggers.map((trigger) => (
            <li key={trigger.triggerId} className="space-y-2 py-3 first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 text-sm">
                  <p className="flex flex-wrap items-center gap-2 font-medium text-on-surface">
                    <span className="break-words">{trigger.name}</span>
                    <span className={trigger.enabled ? PILL_GREEN : PILL_GRAY}>{trigger.enabled ? "On" : "Off"}</span>
                  </p>
                  <p className="text-on-surface-variant">
                    {trigger.kind === "webhook" ? "Webhook" : `New data in ${datasetName(trigger.datasetId)}`}
                    {trigger.previousSecretExpiresAt && new Date(trigger.previousSecretExpiresAt) > new Date()
                      ? ` · The old secret works until ${new Date(trigger.previousSecretExpiresAt).toLocaleString()}`
                      : ""}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {trigger.kind === "webhook" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      aria-label={`Replace the secret of ${trigger.name}`}
                      onClick={() => {
                        setRevokePrevious(false);
                        setRotating(trigger);
                      }}
                    >
                      Replace secret
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    aria-label={`Turn ${trigger.enabled ? "off" : "on"} ${trigger.name}`}
                    onClick={() => void change(() => setApplicationTriggerEnabled(applicationId, trigger.triggerId, !trigger.enabled))}
                  >
                    {trigger.enabled ? "Turn off" : "Turn on"}
                  </Button>
                </div>
              </div>
              {trigger.webhookPath ? <CopyField label="Webhook address" value={webhookUrl(trigger.webhookPath)} /> : null}
            </li>
          ))}
        </ul>
      )}

      {data && data.recentEvents.length > 0 ? (
        <details>
          <summary className="cursor-pointer text-sm font-medium text-on-surface">Recent events ({data.recentEvents.length})</summary>
          <ul className="mt-2 divide-y divide-outline-variant text-sm">
            {data.recentEvents.map((event) => (
              <li key={event.eventId} className="py-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 break-words text-on-surface-variant">
                    <span className="text-on-surface">{eventText(event)}</span> · {triggerName(event.triggerId)} ·{" "}
                    {new Date(event.receivedAt).toLocaleString()}
                    {event.piiAction === "transform" ? " · Personal data removed" : event.piiAction === "report" ? " · Personal data found" : ""}
                  </span>
                  {event.kind === "webhook" ? (
                    <Button size="sm" variant="ghost" aria-expanded={payload?.eventId === event.eventId} onClick={() => void togglePayload(event.eventId)}>
                      {payload?.eventId === event.eventId ? "Hide payload" : "Show payload"}
                    </Button>
                  ) : null}
                </div>
                {payload?.eventId === event.eventId ? (
                  <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-all rounded bg-surface-container p-2 font-mono text-xs text-on-surface">
                    {payload.text}
                  </pre>
                ) : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      <AlertDialog open={rotating !== null} onOpenChange={(open) => (open ? undefined : setRotating(null))}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Replace the secret of “{rotating?.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              You get a new secret to give to the sender. The old one works for 24 more hours, so the sender can change over.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <label className="flex items-start gap-2 text-sm text-on-surface">
            <input type="checkbox" className="mt-1" checked={revokePrevious} onChange={(event) => setRevokePrevious(event.target.checked)} />
            <span>The old secret leaked: stop it now. The sender fails until it has the new secret.</span>
          </label>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep the secret</AlertDialogCancel>
            <Button
              onClick={() => {
                const trigger = rotating;
                setRotating(null);
                if (!trigger) return;
                void change(async () => {
                  const rotated = await rotateApplicationWebhookSecret(applicationId, trigger.triggerId, revokePrevious);
                  if (rotated.secret) setSecret({ trigger: rotated.trigger, secret: rotated.secret });
                });
              }}
            >
              Replace secret
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
