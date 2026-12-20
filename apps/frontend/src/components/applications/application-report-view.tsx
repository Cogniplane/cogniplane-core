"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type {
  ApplicationDetailResponse,
  ApplicationRunEventRecord
} from "@cogniplane/shared-types";

import {
  approveApplicationRelease,
  getApplicationDetail,
  listApplicationRunEvents,
  reportApplicationError,
  revokeApplicationMandate,
  rollbackApplicationRelease,
  submitApplicationRelease,
  triggerApplicationRun
} from "../../lib/applications-api";
import { useAuth } from "../../lib/auth-context";
import { Button } from "../ui/button";

function formatAge(iso: string): string {
  const diffMs = Math.max(0, Date.now() - new Date(iso).getTime());
  const hours = Math.floor(diffMs / 3_600_000);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h ago`;
}

export function ApplicationReportView({ applicationId }: { applicationId: string }) {
  const { user } = useAuth();
  const isAdminOrOwner = user?.role === "owner" || user?.role === "admin";

  const [detail, setDetail] = useState<ApplicationDetailResponse | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [runEvents, setRunEvents] = useState<ApplicationRunEventRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [errSummary, setErrSummary] = useState("");
  const [errExpected, setErrExpected] = useState("");

  const refresh = useCallback(async () => {
    try {
      const next = await getApplicationDetail(applicationId);
      setDetail(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load application.");
    } finally {
      setLoading(false);
    }
  }, [applicationId]);

  useEffect(() => {
    let active = true;
    void getApplicationDetail(applicationId)
      .then((next) => {
        if (!active) return;
        setDetail(next);
        setError(null);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : "Failed to load application.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [applicationId]);

  useEffect(() => {
    const hasActive = detail?.recentRuns.some((r) => r.status === "queued" || r.status === "running");
    if (!hasActive) return;
    const id = setInterval(() => {
      void refresh();
    }, 2000);
    return () => clearInterval(id);
  }, [detail, refresh]);

  async function handleInspectRun(runId: string) {
    if (selectedRunId === runId) {
      setSelectedRunId(null);
      setRunEvents([]);
      return;
    }
    setSelectedRunId(runId);
    try {
      const events = await listApplicationRunEvents(applicationId, runId);
      setRunEvents(events);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load run events.");
    }
  }

  async function handleAction(fn: () => Promise<unknown>, successMessage: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      setNotice(successMessage);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Action failed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleReportError(event: React.FormEvent) {
    event.preventDefault();
    if (!detail) return;
    const targetRunId = detail.currentOutput?.runId ?? detail.recentRuns[0]?.runId;
    if (!targetRunId || !errSummary.trim()) return;
    await handleAction(async () => {
      await reportApplicationError(applicationId, {
        runId: targetRunId,
        outputId: detail.currentOutput?.outputId ?? null,
        summary: errSummary.trim(),
        expectedBehavior: errExpected.trim()
      });
      setErrSummary("");
      setErrExpected("");
    }, "Error report recorded for review.");
  }

  if (loading) {
    return (
      <p role="status" className="text-sm text-on-surface-variant">
        Loading application report…
      </p>
    );
  }

  if (!detail) {
    return (
      <div className="space-y-3">
        <p role="alert" className="text-sm text-danger">
          {error ?? "Application not found."}
        </p>
        <Link href="/applications" className="text-sm underline">
          Back to applications
        </Link>
      </div>
    );
  }

  const { application, activeRelease, releases, currentOutput, recentRuns, errorReports } = detail;
  const latestRun = recentRuns[0] ?? null;
  const latestRunFailed = latestRun && (latestRun.status === "failed" || latestRun.status === "refused");
  const producingRelease = currentOutput
    ? releases.find((r) => r.releaseId === currentOutput.releaseId) ?? activeRelease
    : activeRelease;

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="text-xs text-on-surface-faint">
            <Link href="/applications" className="hover:underline">
              Applications
            </Link>{" "}
            / {application.slug}
          </div>
          <h2 className="text-2xl font-semibold text-on-surface">{application.name}</h2>
          <p className="text-sm text-on-surface-variant">{application.description}</p>
          <div className="text-xs text-on-surface-variant">
            Status: <strong>{application.status}</strong> · Mandate v{application.mandateVersion}
            {activeRelease ? ` · Active release v${activeRelease.version} (${activeRelease.revisionHash.slice(0, 12)})` : " · No active release"}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            onClick={() => handleAction(() => triggerApplicationRun(applicationId), "Run queued.")}
            disabled={busy || application.status !== "active" || !application.activeReleaseId}
          >
            Run now
          </Button>
          {isAdminOrOwner ? (
            <Button
              variant="outline"
              onClick={() => handleAction(() => revokeApplicationMandate(applicationId), "Mandate revoked and active runs stopped.")}
              disabled={busy || application.status === "suspended"}
            >
              Revoke mandate
            </Button>
          ) : null}
        </div>
      </div>

      {error ? (
        <p role="alert" className="rounded-lg border border-danger/40 bg-danger/10 px-4 py-3 text-sm text-danger">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="rounded-lg border border-outline-variant bg-surface-container px-4 py-3 text-sm text-on-surface">
          {notice}
        </p>
      ) : null}

      {latestRunFailed ? (
        <div role="alert" className="rounded-xl border border-danger/40 bg-danger/10 p-4 text-sm text-danger">
          Latest run ({latestRun.status}: {latestRun.errorCode}) did not publish. Showing the last valid result below so no false zero is displayed.
        </div>
      ) : null}

      <section className="space-y-3 rounded-xl border border-outline-variant bg-surface-container-lowest p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-base font-semibold text-on-surface">Current report output</h3>
          {currentOutput ? (
            <div className="flex flex-wrap gap-3 text-xs text-on-surface-variant">
              <span>Source snapshot: {new Date(currentOutput.sourceSnapshotAt).toLocaleString()} ({formatAge(currentOutput.sourceSnapshotAt)})</span>
              <span>Reference time: {new Date(currentOutput.referenceTime).toLocaleString()}</span>
              {currentOutput.executedAt ? (
                <span>Executed: {new Date(currentOutput.executedAt).toLocaleString()}</span>
              ) : null}
              <span>Published: {new Date(currentOutput.publishedAt).toLocaleString()}</span>
              <span>Total rows: {currentOutput.rowCount}</span>
            </div>
          ) : null}
        </div>

        {producingRelease?.metricDefinition ? (
          <p className="text-xs text-on-surface-variant">
            <strong>Metric definition (release v{producingRelease.version}):</strong> {producingRelease.metricDefinition}
          </p>
        ) : null}

        {currentOutput && currentOutput.rowCount > currentOutput.previewRows.length ? (
          <p role="note" className="text-xs text-on-surface-variant">
            Showing {currentOutput.previewRows.length} preview rows out of {currentOutput.rowCount} total rows.
          </p>
        ) : null}

        {!currentOutput ? (
          <p className="text-sm text-on-surface-variant">
            No published output yet. Approve a release and trigger a run.
          </p>
        ) : currentOutput.previewRows.length === 0 ? (
          <p className="text-sm text-on-surface-variant">
            Run succeeded with 0 matching rows at reference time {new Date(currentOutput.referenceTime).toLocaleString()}.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-outline-variant text-xs text-on-surface-variant">
                  {currentOutput.columns.map((col) => (
                    <th key={col.name} className="px-3 py-2 font-medium">
                      {col.name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {currentOutput.previewRows.map((row, idx) => (
                  <tr key={idx} className="border-b border-outline-variant/60">
                    {currentOutput.columns.map((col) => (
                      <td key={col.name} className="px-3 py-2 text-on-surface">
                        {row[col.name] === null || row[col.name] === undefined ? "—" : String(row[col.name])}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="grid gap-6 md:grid-cols-2">
        <div className="space-y-3 rounded-xl border border-outline-variant bg-surface-container-lowest p-5">
          <h3 className="text-base font-semibold text-on-surface">Releases (D-3 governance)</h3>
          <div className="space-y-3">
            {releases.map((rel) => (
              <div key={rel.releaseId} className="space-y-2 rounded-lg border border-outline-variant p-3 text-sm">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-on-surface">
                    v{rel.version} · {rel.status}
                    {application.activeReleaseId === rel.releaseId ? " (active)" : ""}
                  </span>
                  <span className="font-mono text-xs text-on-surface-faint">{rel.revisionHash.slice(0, 12)}</span>
                </div>
                <div className="text-xs text-on-surface-variant">
                  Engine: {rel.engineVersion} · Template: {rel.templateVersion} · Mandate v{rel.mandateVersion}
                  {rel.approvedByUserId ? ` · Approved by ${rel.approvedByUserId}` : ""}
                </div>
                {isAdminOrOwner && rel.sqlQuery ? (
                  <details className="rounded border border-outline-variant/70 bg-surface-container p-2 text-xs">
                    <summary className="cursor-pointer font-medium text-on-surface">
                      Review SQL, manifest &amp; digest ({rel.revisionHash.slice(0, 16)}…)
                    </summary>
                    <div className="mt-2 space-y-2">
                      <div className="break-all font-mono text-[11px] text-on-surface-variant">
                        sha256: {rel.revisionHash}
                      </div>
                      <div className="space-y-1 rounded bg-surface-container-lowest p-2 text-[11px] text-on-surface-variant">
                        <div>
                          <span className="font-medium text-on-surface">Executor:</span> {rel.manifest.executor} · max output{" "}
                          {rel.manifest.maxOutputRows} rows · limits {rel.manifest.limits.timeoutMs} ms / {rel.manifest.limits.memoryMb}{" "}
                          MB / {rel.manifest.limits.threads} threads
                        </div>
                        <div>
                          <span className="font-medium text-on-surface">Declared actions:</span>{" "}
                          {rel.manifest.declaredActions.length > 0 ? rel.manifest.declaredActions.join(", ") : "none (read-only report)"}
                        </div>
                        <div>
                          <span className="font-medium text-on-surface">Inputs:</span>{" "}
                          {rel.manifest.inputs
                            .map((inp) => {
                              const parts = [
                                `columns: ${inp.requiredColumns.join(", ")}`,
                                ...(inp.requiredNonNullColumns?.length
                                  ? [`non-null: ${inp.requiredNonNullColumns.join(", ")}`]
                                  : []),
                                ...(inp.columnTypes && Object.keys(inp.columnTypes).length > 0
                                  ? [
                                      `types: ${Object.entries(inp.columnTypes)
                                        .map(([col, typ]) => `${col}:${typ}`)
                                        .join(", ")}`
                                    ]
                                  : []),
                                ...(inp.maxAgeSeconds ? [`maxAge ${inp.maxAgeSeconds}s`] : [])
                              ];
                              return `${inp.alias} (${inp.datasetId} · ${parts.join(" · ")})`;
                            })
                            .join(" | ")}
                        </div>
                        <div>
                          <span className="font-medium text-on-surface">Output columns:</span>{" "}
                          {rel.manifest.outputColumns.map((col) => `${col.name}: ${col.type}`).join(", ")}
                        </div>
                      </div>
                      <pre className="overflow-x-auto whitespace-pre-wrap rounded bg-surface-container-lowest p-2 font-mono text-[11px] text-on-surface">
                        {rel.sqlQuery}
                      </pre>
                    </div>
                  </details>
                ) : null}
                {isAdminOrOwner ? (
                  <div className="flex flex-wrap gap-2 pt-1">
                    {rel.status === "draft" ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => handleAction(() => submitApplicationRelease(applicationId, rel.releaseId), "Release submitted for approval.")}
                      >
                        Submit for approval
                      </Button>
                    ) : null}
                    {rel.status === "pending_approval" ? (
                      <Button
                        size="sm"
                        disabled={busy}
                        onClick={() =>
                          handleAction(
                            () => approveApplicationRelease(applicationId, rel.releaseId, undefined, rel.revisionHash),
                            "Release approved and activated."
                          )
                        }
                      >
                        Approve &amp; activate
                      </Button>
                    ) : null}
                    {rel.status === "approved" && application.activeReleaseId !== rel.releaseId ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => handleAction(() => rollbackApplicationRelease(applicationId, rel.releaseId), `Rolled back to v${rel.version}.`)}
                      >
                        Roll back to v{rel.version}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        </div>

        <div className="space-y-3 rounded-xl border border-outline-variant bg-surface-container-lowest p-5">
          <h3 className="text-base font-semibold text-on-surface">Report an error</h3>
          <form onSubmit={handleReportError} className="space-y-3">
            <div>
              <label htmlFor="err-summary" className="block text-xs font-medium text-on-surface-variant">
                What looks wrong in this output?
              </label>
              <input
                id="err-summary"
                type="text"
                className="mt-1 w-full rounded-md border border-input bg-surface-container-lowest px-3 py-2 text-sm text-on-surface"
                placeholder="e.g. Ticket TCK-102 should be excluded after update"
                value={errSummary}
                onChange={(e) => setErrSummary(e.target.value)}
              />
            </div>
            <div>
              <label htmlFor="err-expected" className="block text-xs font-medium text-on-surface-variant">
                Expected behavior (optional)
              </label>
              <textarea
                id="err-expected"
                rows={2}
                className="mt-1 w-full rounded-md border border-input bg-surface-container-lowest px-3 py-2 text-sm text-on-surface"
                value={errExpected}
                onChange={(e) => setErrExpected(e.target.value)}
              />
            </div>
            <Button
              type="submit"
              variant="outline"
              size="sm"
              disabled={busy || !errSummary.trim() || (!currentOutput && recentRuns.length === 0)}
            >
              Report an error
            </Button>
          </form>

          {errorReports.length > 0 ? (
            <div className="space-y-2 pt-3">
              <div className="text-xs font-medium text-on-surface-variant">Recent error reports</div>
              {errorReports.map((rep) => (
                <div key={rep.reportId} className="rounded-md border border-outline-variant p-2 text-xs">
                  <div className="font-medium text-on-surface">{rep.summary}</div>
                  <div className="text-on-surface-faint">{rep.status} · {new Date(rep.createdAt).toLocaleString()}</div>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </section>

      <section className="space-y-3 rounded-xl border border-outline-variant bg-surface-container-lowest p-5">
        <h3 className="text-base font-semibold text-on-surface">Recent runs &amp; event ledger</h3>
        {recentRuns.length === 0 ? (
          <p className="text-sm text-on-surface-variant">No runs yet.</p>
        ) : (
          <div className="space-y-2">
            {recentRuns.map((run) => (
              <div key={run.runId} className="rounded-lg border border-outline-variant p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-on-surface">
                    {run.status} · {run.triggerKind} · ref {new Date(run.referenceTime).toLocaleString()}
                  </span>
                  {isAdminOrOwner ? (
                    <Button size="sm" variant="ghost" onClick={() => void handleInspectRun(run.runId)}>
                      {selectedRunId === run.runId ? "Hide events" : "Inspect run ledger"}
                    </Button>
                  ) : null}
                </div>
                {run.errorMessage ? <p className="mt-1 text-danger">{run.errorMessage}</p> : null}
                {selectedRunId === run.runId ? (
                  <div className="mt-2 space-y-1 border-t border-outline-variant pt-2 font-mono">
                    {runEvents.map((ev) => (
                      <div key={ev.eventId} className="text-on-surface-variant">
                        [{new Date(ev.occurredAt).toISOString()}] {ev.eventType} ({ev.severity})
                        {ev.durationMs !== null ? ` ${ev.durationMs}ms` : ""}{" "}
                        {Object.keys(ev.attributes).length > 0 ? JSON.stringify(ev.attributes) : ""}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
