"use client";

import Link from "next/link";
import { permits } from "@cogniplane/shared-types";
import { useDraftSlot } from "./use-draft-slot";
import { RefreshRecovery } from "./refresh-recovery";
import { CopyReportLink } from "../reports/copy-report-link";
import { SyntheticCase } from "./synthetic-case";
import { CsvDraft } from "./csv-draft";
import { useEffect, useState } from "react";
import type {
  AdminUser,
  ApplicationErrorReportRecord,
  ApplicationManifest,
  ApplicationReleaseRecord
} from "@cogniplane/shared-types";

import {
  approveApplicationRelease,
  convertErrorReportToTestCase,
  createApplicationReleaseDraft,
  eraseApplicationTestFixture,
  getApplicationDetail,
  listApplicationRunEvents,
  listDatasets,
  reportApplicationError,
  revokeApplicationMandate,
  rollbackApplicationRelease,
  runApplicationReleaseTests,
  submitApplicationRelease,
  triggerApplicationRun
} from "../../lib/applications-api";
import { useReportQuery } from "../reports/use-report-query";
import { listAdminUsers } from "../../lib/admin-api";
import { useAuth } from "../../lib/auth-context";
import { Button } from "../ui/button";
import { ApplicationTriggers } from "./application-triggers";
import { ReleaseDraftForm, ReleaseEffects } from "./release-draft-form";

const RUN_STATUS: Record<string, string> = { awaiting_approval: "report published, email waits for approval" };
const TRIGGER_KIND: Record<string, string> = { data_event: "new data" };

function formatAge(iso: string): string {
  const diffMs = Math.max(0, Date.now() - new Date(iso).getTime());
  const hours = Math.floor(diffMs / 3_600_000);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h ago`;
}

function buildDefaultFixtureInputs(
  release: ApplicationReleaseRecord | null
): Array<{ alias: string; csvText: string }> {
  const inputs = release?.manifest.inputs ?? [];
  if (inputs.length === 0) {
    return [
      {
        alias: "tickets",
        csvText: "ticket_id,title,status,assignee,updated_at\nTCK-999,sample,open,sample,2026-12-10T00:00:00.000Z\n"
      }
    ];
  }
  return inputs.map((inp) => {
    const sampleRow = inp.requiredColumns.map((col) => {
      const colType = inp.columnTypes?.[col];
      if (col === "ticket_id") return "TCK-999";
      if (col === "status") return "open";
      if (col === "updated_at" || colType === "timestamp") return "2026-12-10T00:00:00.000Z";
      if (colType === "integer") return "1";
      if (colType === "number") return "1.5";
      if (colType === "boolean") return "true";
      return "sample";
    });
    return {
      alias: inp.alias,
      csvText: `${inp.requiredColumns.join(",")}\n${sampleRow.join(",")}\n`
    };
  });
}

type ReportProps = { applicationId: string; linkedRun?: string | null };

export function ApplicationReportView(props: ReportProps) {
  const { user } = useAuth();
  return <ReportView key={JSON.stringify([user?.tenantId, user?.userId, user?.role, props.applicationId])} {...props} />;
}

function ReportView({ applicationId, linkedRun }: ReportProps) {
  const { user } = useAuth();
  const isAdminOrOwner = user?.role === "owner" || user?.role === "admin";

  const { data: detail, error: loadError, refresh, keepDraft } = useReportQuery(
    "/applications/" + encodeURIComponent(applicationId),
    (signal) => getApplicationDetail(applicationId, signal)
  );
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [errSummary, setErrSummary] = useState("");
  const [errExpected, setErrExpected] = useState("");

  // D-3 reviewer sign-off confirmation bound to release hash + test evidence key (M9)
  const [reviewedReleaseKeys, setReviewedReleaseKeys] = useState<Record<string, boolean>>({});
  const [approvalNotes, setApprovalNotes] = useState<Record<string, string>>({});

  // Draft release authoring form
  const [draftOpen, setDraftOpen] = useState(false);

  // Names for the IDs in a release. Without them the page shows the IDs.
  const [members, setMembers] = useState<AdminUser[]>([]);
  const [datasetNames, setDatasetNames] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!isAdminOrOwner) return;
    let active = true;
    void listAdminUsers().then((users) => active && setMembers(users), () => undefined);
    void listDatasets().then(
      (datasets) => active && setDatasetNames(Object.fromEntries(datasets.map((dataset) => [dataset.datasetId, dataset.name]))),
      () => undefined
    );
    return () => {
      active = false;
    };
  }, [isAdminOrOwner]);

  // Error report -> reproducible test case conversion state (L2: multi-input + reported run ref/tz)
  const [convertingReport, setConvertingReport] = useState<ApplicationErrorReportRecord | null>(null);
  const [tcName, setTcName] = useState("");
  const [tcRefTime, setTcRefTime] = useState("2026-12-20T12:00:00.000Z");
  const [tcTimezone, setTcTimezone] = useState("UTC");
  const [tcFixtureInputs, setTcFixtureInputs] = useState<Array<{ alias: string; csvText: string }>>([]);
  const [tcExpectedRowsJson, setTcExpectedRowsJson] = useState("[]");

  useEffect(() => {
    const hasActive = detail?.recentRuns.some((r) => r.status === "queued" || r.status === "running");
    if (!hasActive || detail?.executionAvailable === false) return;
    const id = setInterval(() => {
      void refresh();
    }, 2000);
    return () => clearInterval(id);
  }, [detail, refresh]);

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
    }, "Error report recorded for human review.");
  }

  function openConvertModal(report: ApplicationErrorReportRecord) {
    const reportedRun = detail?.recentRuns.find((r) => r.runId === report.runId) ?? null;
    const refRelease =
      detail?.releases.find((r) => r.releaseId === report.releaseId) ?? detail?.activeRelease ?? detail?.releases[0] ?? null;
    setConvertingReport(report);
    setTcName(`Regression: ${report.summary.slice(0, 80)}`);
    setTcRefTime(reportedRun?.referenceTime ?? new Date().toISOString());
    setTcTimezone(reportedRun?.timezone ?? detail?.application.scheduleTimezone ?? "UTC");
    setTcFixtureInputs(buildDefaultFixtureInputs(refRelease));
    setTcExpectedRowsJson("[]");
  }

  async function handleConvertReport(event: React.FormEvent) {
    event.preventDefault();
    if (!detail || !convertingReport) return;
    const refRelease =
      detail.releases.find((r) => r.releaseId === convertingReport.releaseId) ?? detail.activeRelease ?? detail.releases[0];
    if (!refRelease) return;

    let parsedRows: Array<Record<string, unknown>>;
    try {
      const val = JSON.parse(tcExpectedRowsJson);
      if (!Array.isArray(val)) throw new Error("Expected rows must be a JSON array.");
      parsedRows = val as Array<Record<string, unknown>>;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invalid expected rows JSON.");
      return;
    }

    const descriptionText = (convertingReport.expectedBehavior || convertingReport.summary).slice(0, 1000);

    await handleAction(async () => {
      await convertErrorReportToTestCase(applicationId, convertingReport.reportId, {
        name: tcName.trim(),
        description: descriptionText,
        referenceTime: new Date(tcRefTime).toISOString(),
        timezone: tcTimezone.trim() || "UTC",
        fixtureInputs: tcFixtureInputs.map((fi) => ({
          alias: fi.alias.trim(),
          format: "csv" as const,
          csvText: fi.csvText
        })),
        expectedColumns: refRelease.manifest.outputColumns,
        expectedRows: parsedRows
      });
      setConvertingReport(null);
    }, "Error report reviewed and converted into a regression test case.");
  }

  async function handleCreateDraft(input: { sqlQuery: string; metricDefinition: string; manifest: ApplicationManifest }) {
    await handleAction(async () => {
      await createApplicationReleaseDraft(applicationId, input);
      setDraftOpen(false);
    }, "Draft release created and checked.");
  }

  const checking = !detail && keepDraft;
  const baseForDraft = detail?.releases[0] ?? detail?.activeRelease;
  const access = detail?.application.access;
  const canRun = permits(access, "run") || (!access && isAdminOrOwner);
  const canDraft = permits(access, "draft") || (!access && isAdminOrOwner);
  const recovery = useDraftSlot(checking, detail?.refreshProblem && detail.application.builderDatasetId && canRun ? (
    <RefreshRecovery
      key={JSON.stringify([detail.application.builderDatasetId, detail.refreshProblem.runId])}
      problem={detail.refreshProblem}
      timezone={detail.application.scheduleTimezone}
      datasetId={detail.application.builderDatasetId}
      available={detail.executionAvailable !== false}
      busy={busy}
      save={handleAction}
    />
  ) : null);
  const editor = useDraftSlot(checking, draftOpen && canDraft && detail?.application.builderDatasetId ? (
    <CsvDraft
      key={JSON.stringify([detail.application.builderDatasetId, baseForDraft?.releaseId])}
      id={detail.application.builderDatasetId}
      base={baseForDraft?.sqlQuery ? baseForDraft : null}
      busy={busy}
      onSave={input => void handleCreateDraft(input)}
    />
  ) : draftOpen && canDraft && isAdminOrOwner && baseForDraft ? (
    <ReleaseDraftForm key={baseForDraft.releaseId} base={baseForDraft} members={members} busy={busy}
      onSave={input => void handleCreateDraft(input)} />
  ) : null);
  const synthetic = useDraftSlot(checking, isAdminOrOwner && detail?.application.builderDatasetId && baseForDraft && (
    <SyntheticCase key={baseForDraft.releaseId} release={baseForDraft} busy={busy}
      save={action => handleAction(action, "Test case added. Run the test suite for this release.")} />
  ));
  function withDrafts(page: React.ReactNode) {
    return <>{recovery.draft}{editor.draft}{synthetic.draft}{page}</>;
  }

  if (checking && !loadError) {
    return withDrafts(
      <p role="status" className="text-sm text-on-surface-variant">
        Loading application report…
      </p>
    );
  }

  if (!detail) {
    return withDrafts(
      <div className="space-y-3">
        <p role="alert" className="text-sm text-danger">
          This report could not be opened. It may be unavailable or your access may have changed.
        </p>
        <div className="flex flex-wrap gap-4 text-sm">
          <button className="underline" onClick={() => void refresh()}>Try again</button>
          <Link href="/applications" className="underline">Back to applications</Link>
          <Link href="/" className="underline">Go to Home</Link>
        </div>
      </div>
    );
  }

  const { application, activeRelease, releases, currentOutput, recentRuns, errorReports } = detail;
  const testCases = detail.testCases ?? [];
  const testResults = detail.testResults ?? [];
  const latestRun = recentRuns[0] ?? null;
  // A run whose email was rejected or expired is `refused` too, but its report is published.
  const latestRunFailed = latestRun && !latestRun.publishedAt && (latestRun.status === "failed" || latestRun.status === "refused");
  const latestActionRefused = latestRun?.publishedAt && latestRun.status === "refused";
  const producingRelease = currentOutput
    ? releases.find((r) => r.releaseId === currentOutput.releaseId) ?? activeRelease
    : activeRelease;
  const waitsForApproval = recentRuns.some((run) => run.status === "awaiting_approval");
  const triggerDatasets = [...new Set(releases.flatMap((rel) => rel.manifest.inputs.map((input) => input.datasetId)))].map(
    (datasetId) => ({ datasetId, name: datasetNames[datasetId] ?? datasetId })
  );

  return withDrafts(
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
          <p className="text-sm">Maintainer · {application.maintainerName ?? "Unassigned"}</p>
          {!application.builderDatasetId && canDraft && (
            <p className="text-sm text-on-surface-variant">
              Publication review requires a CSV dataset linked at creation. To share a report, select
              {" "}<strong>Create application</strong> on the CSV dataset in{" "}
              <Link className="underline" href="/applications">Applications</Link>.
            </p>
          )}
          <div className="text-xs text-on-surface-variant">
            Status: <strong>{application.status}</strong> · Scope: <strong>Enterprise (tenant-owned)</strong> · Mandate v
            {application.mandateVersion}
            {activeRelease ? ` · Active release v${activeRelease.version} (${activeRelease.revisionHash.slice(0, 12)})` : " · No active release"}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {application.reportState && application.reportState !== "active" && (
            <p role="status" className="text-sm">Report {application.reportState}. Manual runs stay internal.</p>
          )}
          {detail.currentPublicationId && (
            <CopyReportLink reportId={applicationId} publicationId={detail.currentPublicationId} />
          )}
          {application.builderDatasetId && permits(application.access, "submit") && (
            <Button asChild variant="outline">
              <Link href={`/applications/${encodeURIComponent(applicationId)}/publication`}>Publication review</Link>
            </Button>
          )}
          {canRun && !detail.refreshProblem?.runId && <Button
            onClick={() => handleAction(
              () => application.reportState && application.reportState !== "active"
                ? triggerApplicationRun(applicationId, undefined, true)
                : triggerApplicationRun(applicationId),
              application.reportState && application.reportState !== "active" ? "Internal validation queued. Readers will not receive this run." : "Run queued."
            )}
            disabled={busy || application.status !== "active" || !application.activeReleaseId || detail.executionAvailable === false}
          >
            {application.reportState && application.reportState !== "active" ? "Run for internal validation" : "Run now"}
          </Button>}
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

      {application.status === "active" && detail.executionAvailable === false ? (
        <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-surface-container px-4 py-3 text-sm">
          <p>Updates are paused. No worker is ready to run this release.{currentOutput?.internalOnly ? " The saved calculation is internal only." : currentOutput ? " The last published report is still available." : ""}</p>
          <Button size="sm" variant="outline" onClick={() => void refresh()}>Check again</Button>
        </div>
      ) : null}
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

      {waitsForApproval ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning/30 bg-warning-surface p-4 text-sm text-on-surface">
          <p>The report below is current. Its email waits for the approval of an owner or an admin.</p>
          {isAdminOrOwner ? (
            <Button asChild size="sm" variant="outline">
              <Link href="/applications/approvals">Review the request</Link>
            </Button>
          ) : null}
        </div>
      ) : null}

      {latestActionRefused ? (
        <div role="status" className="rounded-xl border border-outline-variant bg-surface-container-low p-4 text-sm text-on-surface">
          The report below is current. {latestRun.errorMessage ?? "Its email was not sent."}
        </div>
      ) : null}

      {linkedRun && linkedRun !== detail.refreshProblem?.runId && (
        <p role="status" className="text-sm text-on-surface-variant">
          The linked run is no longer the current refresh problem. Check the run history below.
        </p>
      )}
      {recovery.slot ?? (latestRunFailed ? (
        <div role="alert" className="rounded-xl border border-danger/40 bg-danger/10 p-4 text-sm text-danger">
          Latest run ({latestRun.status}: {latestRun.errorCode}) did not publish. Showing the last valid result below so no false zero is displayed.
        </div>
      ) : null)}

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
              {currentOutput.internalOnly ? (
                <span className="font-medium text-warning">
                  Internal only · Saved {new Date(currentOutput.publishedAt).toLocaleString()}
                  {currentOutput.approvalChecked === true && " · Checked against the approval"}
                  {currentOutput.approvalChecked === false && " · Calculation only. No matching approval."}
                </span>
              ) : <span>Published: {new Date(currentOutput.publishedAt).toLocaleString()}</span>}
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
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-base font-semibold text-on-surface">Releases (D-3 governance)</h3>
            {canDraft && (baseForDraft || application.builderDatasetId) ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setDraftOpen((v) => !v)}
              >
                {draftOpen ? "Cancel draft" : "New release draft"}
              </Button>
            ) : null}
          </div>

          {editor.slot}

          <div className="space-y-3">
            {releases.map((rel) => {
              const activeTestCaseIds = new Set(
                testCases.filter((tc) => tc.status === "active" && tc.fixtureStatus === "present").map((tc) => tc.testCaseId)
              );
              const releaseResults = testResults.filter(
                (tr) =>
                  tr.releaseId === rel.releaseId &&
                  tr.revisionHash === rel.revisionHash &&
                  (activeTestCaseIds.size === 0 || activeTestCaseIds.has(tr.testCaseId))
              );
              const summary = detail.releaseTestSummaries?.[rel.releaseId];
              const totalActiveCount = summary?.totalActiveCases ?? activeTestCaseIds.size;
              const passedCount = summary?.passedCount ?? releaseResults.filter((r) => r.passed).length;
              const failedCount = summary?.failedCount ?? releaseResults.filter((r) => !r.passed).length;
              const reviewKey = `${rel.releaseId}:${rel.revisionHash}:${passedCount}:${failedCount}:${totalActiveCount}`;
              const isReviewed = Boolean(reviewedReleaseKeys[reviewKey]);

              return (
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
                  {!isAdminOrOwner && canDraft && rel.sqlQuery && (
                    <div className="space-y-2">
                      <p>{rel.metricDefinition}</p>
                      <pre className="overflow-x-auto whitespace-pre-wrap font-mono text-xs">{rel.sqlQuery}</pre>
                      {rel.status === "draft" && (permits(application.access,"submit") ?
                        <Button size="sm" disabled={busy} onClick={() => handleAction(
                          () => submitApplicationRelease(applicationId,rel.releaseId), "Release submitted for approval."
                        )}>Submit for approval</Button>
                        : <p>Ask the data owner for permission to submit drafts.</p>)}
                    </div>
                  )}
                  {isAdminOrOwner && rel.sqlQuery ? (
                    <details
                      open={rel.status === "pending_approval"}
                      className="rounded border border-outline-variant/70 bg-surface-container p-2 text-xs"
                    >
                      <summary className="cursor-pointer font-medium text-on-surface">
                        Review SQL, AST lineage, manifest, limits &amp; tests ({rel.revisionHash.slice(0, 16)}…)
                      </summary>
                      <div className="mt-2 space-y-2">
                        <div className="break-all font-mono text-[11px] text-on-surface-variant">
                          sha256: {rel.revisionHash}
                        </div>
                        {rel.astAnalysis ? (
                          <div className="space-y-1 rounded bg-surface-container-lowest p-2 text-[11px] text-on-surface-variant">
                            <div>
                              <span className="font-medium text-on-surface">AST Checks:</span>{" "}
                              {rel.astAnalysis.readOnly ? "read-only" : "invalid"} ·{" "}
                              {rel.astAnalysis.deterministic ? "deterministic" : "non-deterministic"} ·{" "}
                              {rel.astAnalysis.ordered ? "top-level ORDER BY" : "unordered"}
                              {rel.astAnalysis.hasCtes ? " · CTEs" : ""}
                              {rel.astAnalysis.hasJoins ? " · Joins" : ""}
                              {rel.astAnalysis.hasSubqueries ? " · Subqueries" : ""}
                            </div>
                            <div>
                              <span className="font-medium text-on-surface">AST Column Lineage:</span>{" "}
                              {Object.entries(rel.astAnalysis.columnsByInput)
                                .map(([alias, cols]) => `${alias} [${cols.join(", ")}]`)
                                .join(" · ")}
                            </div>
                          </div>
                        ) : null}
                        <div className="space-y-1 rounded bg-surface-container-lowest p-2 text-[11px] text-on-surface-variant">
                          <div>
                            <span className="font-medium text-on-surface">Enterprise scope:</span> Single tenant scope (
                            {application.tenantId}), no personal connections
                          </div>
                          <div>
                            <span className="font-medium text-on-surface">Executor &amp; limits:</span> {rel.manifest.executor} · max output{" "}
                            {rel.manifest.maxOutputRows} rows · {rel.manifest.limits.timeoutMs} ms / {rel.manifest.limits.memoryMb}{" "}
                            MB / {rel.manifest.limits.threads} threads
                          </div>
                          {rel.manifest.declaredActions.length > 0 || !rel.manifest.actions?.length ? (
                            <div>
                              <span className="font-medium text-on-surface">Declared actions:</span>{" "}
                              {rel.manifest.declaredActions.length > 0 ? rel.manifest.declaredActions.join(", ") : "none"}
                            </div>
                          ) : null}
                          <ReleaseEffects manifest={rel.manifest} members={members} />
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
                        <div className="space-y-1 rounded bg-surface-container-lowest p-2 text-[11px]">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-on-surface">
                              Release test suite: {passedCount} passed, {failedCount} failed (of {totalActiveCount} active)
                            </span>
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={busy || totalActiveCount === 0}
                              onClick={() =>
                                handleAction(
                                  () => runApplicationReleaseTests(applicationId, rel.releaseId),
                                  `Test suite executed for v${rel.version}.`
                                )
                              }
                            >
                              Run test suite
                            </Button>
                          </div>
                          {releaseResults.map((tr) => {
                            const tc = testCases.find((t) => t.testCaseId === tr.testCaseId);
                            return (
                              <div key={tr.resultId} className={tr.passed ? "text-on-surface-variant" : "text-danger"}>
                                {tr.passed ? "PASS" : "FAIL"} · {tc?.name ?? tr.testCaseId}: {tr.diffSummary}
                              </div>
                            );
                          })}
                        </div>
                        <pre className="overflow-x-auto whitespace-pre-wrap rounded bg-surface-container-lowest p-2 font-mono text-[11px] text-on-surface">
                          {rel.sqlQuery}
                        </pre>
                      </div>
                    </details>
                  ) : null}
                  {isAdminOrOwner ? (
                    <div className="space-y-2 pt-1">
                      {rel.status === "pending_approval" ? (
                        <div className="space-y-2 rounded border border-outline-variant/60 bg-surface-container p-2 text-xs">
                          <label className="flex items-start gap-2 text-on-surface">
                            <input
                              type="checkbox"
                              checked={isReviewed}
                              onChange={(e) =>
                                setReviewedReleaseKeys((cur) => ({ ...cur, [reviewKey]: e.target.checked }))
                              }
                            />
                            <span>
                              I inspected the SQL, AST lineage, enterprise scope, external action, resource limits, and test suite for SHA-256{" "}
                              <code className="font-mono">{rel.revisionHash.slice(0, 12)}</code>.
                            </span>
                          </label>
                          <input
                            type="text"
                            placeholder="Approval note (optional)"
                            value={approvalNotes[rel.releaseId] ?? ""}
                            onChange={(e) =>
                              setApprovalNotes((cur) => ({ ...cur, [rel.releaseId]: e.target.value }))
                            }
                            className="w-full rounded border border-input bg-surface-container-lowest px-2.5 py-1 text-xs text-on-surface"
                          />
                        </div>
                      ) : null}
                      <div className="flex flex-wrap gap-2">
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
                            disabled={busy || !isReviewed}
                            onClick={() =>
                              handleAction(
                                () =>
                                  approveApplicationRelease(
                                    applicationId,
                                    rel.releaseId,
                                    approvalNotes[rel.releaseId]?.trim() || undefined,
                                    rel.revisionHash
                                  ),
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
                    </div>
                  ) : null}
                </div>
              );
            })}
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
              {errorReports.map((rep) => {
                const hasActiveCase = testCases.some(
                  (tc) => tc.sourceErrorReportId === rep.reportId && tc.status === "active"
                );
                const canConvert =
                  isAdminOrOwner && (rep.status === "open" || (rep.status === "triaged" && !hasActiveCase));
                return (
                  <div key={rep.reportId} className="space-y-1.5 rounded-md border border-outline-variant p-2.5 text-xs">
                    <div className="flex items-start justify-between gap-2">
                      <div className="font-medium text-on-surface">{rep.summary}</div>
                      {canConvert ? (
                        <Button size="sm" variant="outline" onClick={() => openConvertModal(rep)}>
                          Convert to test case
                        </Button>
                      ) : null}
                    </div>
                    {rep.expectedBehavior ? <div className="text-on-surface-variant">{rep.expectedBehavior}</div> : null}
                    <div className="text-on-surface-faint">{rep.status} · {new Date(rep.createdAt).toLocaleString()}</div>
                  </div>
                );
              })}
            </div>
          ) : null}

          {convertingReport && isAdminOrOwner ? (
            <form onSubmit={handleConvertReport} className="space-y-2 rounded-lg border border-outline-variant bg-surface-container p-3 text-xs">
              <div className="font-medium text-on-surface">
                Review &amp; convert report into synthetic test case (Principle 12)
              </div>
              <label className="block space-y-1">
                <span className="text-on-surface-variant">Test case name</span>
                <input
                  type="text"
                  required
                  value={tcName}
                  onChange={(e) => setTcName(e.target.value)}
                  className="w-full rounded border border-input bg-surface-container-lowest px-2.5 py-1 text-on-surface"
                />
              </label>
              <div className="grid gap-2 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="text-on-surface-variant">Reference time (ISO)</span>
                  <input
                    type="text"
                    required
                    value={tcRefTime}
                    onChange={(e) => setTcRefTime(e.target.value)}
                    className="w-full rounded border border-input bg-surface-container-lowest px-2.5 py-1 font-mono text-on-surface"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-on-surface-variant">Timezone</span>
                  <input
                    type="text"
                    required
                    value={tcTimezone}
                    onChange={(e) => setTcTimezone(e.target.value)}
                    className="w-full rounded border border-input bg-surface-container-lowest px-2.5 py-1 font-mono text-on-surface"
                  />
                </label>
              </div>
              {tcFixtureInputs.map((fixture, idx) => (
                <div key={fixture.alias || idx} className="space-y-1">
                  <label className="block space-y-1">
                    <span className="text-on-surface-variant">Input alias</span>
                    <input
                      type="text"
                      required
                      value={fixture.alias}
                      onChange={(e) =>
                        setTcFixtureInputs((cur) =>
                          cur.map((item, i) => (i === idx ? { ...item, alias: e.target.value } : item))
                        )
                      }
                      className="w-full rounded border border-input bg-surface-container-lowest px-2.5 py-1 font-mono text-on-surface"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-on-surface-variant">Minimal / synthetic CSV fixture ({fixture.alias || "input"})</span>
                    <textarea
                      rows={3}
                      required
                      value={fixture.csvText}
                      onChange={(e) =>
                        setTcFixtureInputs((cur) =>
                          cur.map((item, i) => (i === idx ? { ...item, csvText: e.target.value } : item))
                        )
                      }
                      className="w-full rounded border border-input bg-surface-container-lowest p-2 font-mono text-[11px] text-on-surface"
                    />
                  </label>
                </div>
              ))}
              <label className="block space-y-1">
                <span className="text-on-surface-variant">Expected output rows (JSON array)</span>
                <textarea
                  rows={2}
                  required
                  value={tcExpectedRowsJson}
                  onChange={(e) => setTcExpectedRowsJson(e.target.value)}
                  className="w-full rounded border border-input bg-surface-container-lowest p-2 font-mono text-[11px] text-on-surface"
                />
              </label>
              <div className="flex justify-end gap-2">
                <Button type="button" size="sm" variant="outline" onClick={() => setConvertingReport(null)}>
                  Cancel
                </Button>
                <Button type="submit" size="sm" disabled={busy}>
                  Save test case
                </Button>
              </div>
            </form>
          ) : null}
        </div>
      </section>

      {isAdminOrOwner ? (
        <section className="space-y-3 rounded-xl border border-outline-variant bg-surface-container-lowest p-5">
          <h3 className="text-base font-semibold text-on-surface">Regression test suite (Principle 12)</h3>
          {synthetic.slot}
          {testCases.length === 0 ? (
            <p className="text-sm text-on-surface-variant">
              No test cases registered yet.
            </p>
          ) : (
            <div className="space-y-2">
              {testCases.map((tc) => {
                const latestRes = testResults.find((tr) => tr.testCaseId === tc.testCaseId) ?? null;
                return (
                  <div key={tc.testCaseId} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-outline-variant p-3 text-xs">
                    <div className="space-y-1">
                      <div className="font-medium text-on-surface">
                        {tc.name} · <span className="uppercase">{tc.status}</span>
                        {tc.sourceErrorReportId ? ` · from report ${tc.sourceErrorReportId.slice(0, 8)}` : ""}
                      </div>
                      <div className="text-on-surface-variant">
                        Fixture: {tc.fixtureStatus} · ref {new Date(tc.referenceTime).toISOString()} · expected {tc.expectedRows.length} row(s)
                      </div>
                      {latestRes ? (
                        <div className={latestRes.passed ? "text-on-surface-variant" : "text-danger"}>
                          Latest result ({latestRes.revisionHash.slice(0, 8)}): {latestRes.passed ? "PASS" : "FAIL"} — {latestRes.diffSummary}
                        </div>
                      ) : null}
                    </div>
                    {tc.fixtureStatus === "present" ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() =>
                          handleAction(
                            () => eraseApplicationTestFixture(applicationId, tc.testCaseId),
                            "Test fixture erased and case marked unavailable without changing any release."
                          )
                        }
                      >
                        Erase fixture
                      </Button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      ) : null}

      {isAdminOrOwner ? <ApplicationTriggers applicationId={applicationId} datasets={triggerDatasets} /> : null}

      <section className="space-y-3 rounded-xl border border-outline-variant bg-surface-container-lowest p-5">
        <h3 className="text-base font-semibold text-on-surface">Recent runs &amp; event ledger</h3>
        {recentRuns.length === 0 ? (
          <p className="text-sm text-on-surface-variant">No runs yet.</p>
        ) : (
          <div className="space-y-2">
            {recentRuns.map((run) => (
              <div key={run.runId} id={`run-${run.runId}`} tabIndex={-1}
                className={`rounded-lg border p-3 text-xs ${linkedRun === run.runId ? "border-brand" : "border-outline-variant"}`}>
                {linkedRun === run.runId && <p className="mb-1 font-medium text-brand-strong">Run linked from Home</p>}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-on-surface">
                    {RUN_STATUS[run.status] ?? run.status}{run.internalOnly && " · Internal only"} · {TRIGGER_KIND[run.triggerKind] ?? run.triggerKind} · ref {new Date(run.referenceTime).toLocaleString()}
                  </span>
                  {isAdminOrOwner ? (
                    <Button size="sm" variant="ghost" onClick={() => setSelectedRunId(selectedRunId === run.runId ? null : run.runId)}>
                      {selectedRunId === run.runId ? "Hide events" : "Inspect run ledger"}
                    </Button>
                  ) : null}
                </div>
                {run.errorMessage ? <p className={run.status === "cancelled" ? "mt-1 text-on-surface-variant" : "mt-1 text-danger"}>{run.errorMessage}</p> : null}
                {isAdminOrOwner && selectedRunId === run.runId ? (
                  <RunLedger applicationId={applicationId} runId={run.runId} />
                ) : null}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function RunLedger({ applicationId, runId }: { applicationId: string; runId: string }) {
  const path = "/applications/" + encodeURIComponent(applicationId) + "/runs/" + encodeURIComponent(runId) + "/events";
  const { data, error, retry } = useReportQuery(path, (signal) => listApplicationRunEvents(applicationId, runId, signal));
  if (error) return <Button size="sm" variant="link" onClick={retry}>Could not check run events. Try again</Button>;
  if (!data) return <p role="status">Checking run events…</p>;
  return (
    <div className="mt-2 space-y-1 border-t border-outline-variant pt-2 font-mono">
      {data.map((ev) => (
        <div key={ev.eventId} className="text-on-surface-variant">
          [{new Date(ev.occurredAt).toISOString()}] {ev.eventType} ({ev.severity})
          {ev.durationMs !== null ? ` ${ev.durationMs}ms` : ""}{" "}
          {Object.keys(ev.attributes).length > 0 ? JSON.stringify(ev.attributes) : ""}
        </div>
      ))}
    </div>
  );
}
