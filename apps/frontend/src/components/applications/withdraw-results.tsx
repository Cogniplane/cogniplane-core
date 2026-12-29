"use client";

import type { DatasetRecord, WithdrawalScope } from "@cogniplane/shared-types";
import { useReportQuery } from "../reports/use-report-query";
import { useState } from "react";
import { previewWithdrawal, withdrawResults } from "../../lib/applications-api";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "../ui/dialog";
import { Textarea } from "../ui/textarea";
import { reportTime } from "../reports/report.logic";

function count(value: number, noun: string) {
  return value + " " + noun + (value === 1 ? "" : "s");
}

export function WithdrawResults({ dataset }: { dataset: DatasetRecord }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        setOpen(next);
        setDone(false);
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          Withdraw results
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto [overflow-wrap:anywhere]">
        <DialogHeader>
          <DialogTitle>Withdraw results · {dataset.name}</DialogTitle>
          <DialogDescription>
            Withdrawal is permanent. Copies already outside Core cannot be recalled.
          </DialogDescription>
        </DialogHeader>
        {done ? (
          <p role="status">Withdrawal recorded. The selected links no longer show results.</p>
        ) : (
          open && (
            <WithdrawalPreview
              key={dataset.datasetId}
              datasetId={dataset.datasetId}
              onBusy={setBusy}
              onSuccess={() => setDone(true)}
            />
          )
        )}
      </DialogContent>
    </Dialog>
  );
}

function WithdrawalPreview({
  datasetId,
  onBusy,
  onSuccess
}: {
  datasetId: string;
  onBusy: (busy: boolean) => void;
  onSuccess: () => void;
}) {
  const [scope, setScope] = useState<WithdrawalScope>();
  const [reason, setReason] = useState<{ hash: string; text: string } | null>(null);
  const [message, setMessage] = useState("");

  const [busy, setBusy] = useState(false);
  const { data, error, offline, recheck } = useReportQuery(JSON.stringify(["withdrawal", datasetId, scope]), (signal) =>
    previewWithdrawal(datasetId, scope ?? { kind: "source" }, signal)
  );
  const impact = scope && data;
  const list = !scope && data;
  const text = reason && impact?.impactHash === reason.hash ? reason.text : "";
  async function confirm() {
    if (!impact || !text.trim()) return;
    onBusy(true);
    setBusy(true);
    try {
      await withdrawResults(datasetId, {
        scope: impact.scope,
        impactHash: impact.impactHash,
        reason: text.trim()
      });
      onSuccess();
    } catch {
      setMessage("Could not confirm withdrawal. Review the latest impact before trying again.");
      setReason(null);
      recheck();
    } finally {
      onBusy(false);
      setBusy(false);
    }
  }
  if (error || offline)
    return (
      <p role="alert">
        Could not check the impact. Close and reopen this window to check access and the latest results.
      </p>
    );
  return (
    <>
      {(busy || !data) && <p role="status">Checking withdrawal…</p>}
      {message && <p role="status">{message}</p>}
      {list && !impact && !busy && (
        <>
          <label className="space-y-2 text-sm font-medium">
            Choose what to withdraw
            <select
              className="block w-full min-w-0 rounded-md border bg-control p-2"
              value=""
              onChange={(e) => {
                const selected = e.target.value;
                if (selected)
                  setScope(
                    selected === "source" ? { kind: "source" } : { kind: "publication", publicationId: selected }
                  );
              }}
            >
              <option value="">Select a result or source</option>
              {list.publications.map((p) => (
                <option key={p.publicationId} value={p.publicationId}>
                  {p.title} · {p.referenceTime && reportTime(p.referenceTime, "UTC")} · {p.publicationId.slice(-8)}
                </option>
              ))}
              <option value="source">All reports on this CSV</option>
            </select>
          </label>
          <p className="text-sm">
            If the data is unsafe, withdraw the source. Withdrawing one result leaves other links and future runs in
            place, including runs with the same data.
          </p>
        </>
      )}
      {impact && !busy && (
        <div className="space-y-4 text-sm">
          <h3 className="font-semibold">
            {impact.scope.kind === "source" ? "All reports on this CSV" : "One published result"}
          </h3>
          {impact.scope.kind === "source" ? (
            <p>
              Stop delivery for {count(impact.affectedReports.length, "report")} through CSV version{" "}
              {impact.throughVersion}. Future delivery requires a replacement CSV and new approval.
            </p>
          ) : (
            <p>Future runs can publish the same data again. Withdraw the source if it is unsafe.</p>
          )}
          <p>
            {count(impact.publications.length, "result")} ·{" "}
            {count(new Set(impact.publications.flatMap((p) => p.readerIds)).size, "approved reader")}
          </p>
          <ul className="max-h-44 space-y-2 overflow-auto">
            {impact.publications.map((p) => (
              <li key={p.publicationId}>
                {p.title} · {p.referenceTime && reportTime(p.referenceTime, "UTC")} · {p.publicationId.slice(-8)}
                <details>
                  <summary className="cursor-pointer">Reader IDs ({p.readerIds.length})</summary>
                  {p.readerIds.join(", ")}
                  {p.additionalReaders && <p>Other people who received values · {p.additionalReaders.join(", ")}</p>}
                  {p.exportedBy && <p>CSV exports issued to · {p.exportedBy.join(", ")}</p>}
                </details>
              </li>
            ))}
          </ul>
          <label className="block">
            Reason for withdrawal
            <Textarea
              required
              maxLength={1000}
              value={text}
              onChange={(e) => setReason({ hash: impact.impactHash, text: e.target.value })}
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              onClick={() => {
                setScope(undefined);
                setReason(null);
                setMessage("");
              }}
            >
              Back
            </Button>
            <Button disabled={!text.trim()} onClick={() => void confirm()}>
              Confirm withdrawal
            </Button>
          </div>
        </div>
      )}
    </>
  );
}
