"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useReportQuery } from "../reports/use-report-query";
import { useDraftSlot } from "./use-draft-slot";
import { ReportGovernance } from "./report-governance";
import { WithdrawResults } from "./withdraw-results";
import { CreateWork, Maintenance, SourceGrants } from "./work-controls";
import { permits } from "@cogniplane/shared-types";

import {
  listApplicationActions,
  listApplications,
  listDatasets,
  seedPilotApplication,
  setDatasetSyncEnabled,
  syncProxyMcpDataset,
  uploadDatasetCsvSnapshot
} from "../../lib/applications-api";
import { useAuth } from "../../lib/auth-context";
import { Button } from "../ui/button";

export function ApplicationsConsole() {
  const { user } = useAuth();
  return <Console key={JSON.stringify([user?.tenantId, user?.userId, user?.role])} />;
}

function Console() {
  const { user } = useAuth();
  const isAdminOrOwner = user?.role === "owner" || user?.role === "admin";

  const {data, error: loadError, refresh, offline, keepDraft} = useReportQuery("/applications", (signal) =>
    Promise.all([listApplications(signal), listDatasets(signal)])
  );
  const [applications, datasets] = data ?? [[], []];
  const loading = !data && !loadError && !offline;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [csvTargetId, setCsvTargetId] = useState<string | null>(null);
  const [csvFile, setCsvFile] = useState<File | null>(null);
  const [csvText, setCsvText] = useState("");
  const [csvSourceSnapshotAt, setCsvSourceSnapshotAt] = useState("");

  const [waiting, setWaiting] = useState(0);
  useEffect(() => {
    if (!isAdminOrOwner) return;
    let active = true;
    void listApplicationActions({ view: "pending" }).then((actions) => active && setWaiting(actions.length), () => undefined);
    return () => {
      active = false;
    };
  }, [isAdminOrOwner]);

  async function handleSeedPilot() {
    setBusy(true);
    setError(null);
    try {
      await seedPilotApplication();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to seed pilot application.");
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncDataset(datasetId: string) {
    setBusy(true);
    setError(null);
    try {
      await syncProxyMcpDataset(datasetId);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to sync proxy MCP dataset.");
    } finally {
      setBusy(false);
    }
  }

  async function handleSetSyncEnabled(datasetId: string, syncEnabled: boolean) {
    setBusy(true);
    setError(null);
    try {
      await setDatasetSyncEnabled(datasetId, syncEnabled);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to change the sync schedule.");
    } finally {
      setBusy(false);
    }
  }

  async function handleUploadCsv(event: React.FormEvent) {
    event.preventDefault();
    if (!csvTargetId || (!csvFile && !csvText.trim())) return;
    setBusy(true);
    setError(null);
    try {
      const sourceSnapshotIso = csvSourceSnapshotAt.trim() ? new Date(csvSourceSnapshotAt).toISOString() : undefined;
      await uploadDatasetCsvSnapshot(csvTargetId, csvFile ?? csvText, sourceSnapshotIso);
      setCsvTargetId(null);
      setCsvFile(null);
      setCsvText("");
      setCsvSourceSnapshotAt("");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to upload CSV snapshot.");
    } finally {
      setBusy(false);
    }
  }

  const target = datasets.find(ds => ds.datasetId === csvTargetId && permits(ds.access, "upload_csv"));
  const checking = !data && keepDraft;
  if (csvTargetId && !checking && !target) {
    setCsvTargetId(null);
    setCsvFile(null);
    setCsvText("");
    setCsvSourceSnapshotAt("");
  }
  const upload = useDraftSlot(checking, target ? (
    <form key={csvTargetId} onSubmit={handleUploadCsv} className="space-y-3 rounded-xl border border-outline-variant bg-surface-container-low p-4">
      <label className="block space-y-2 text-sm font-medium">
        CSV file
        <input type="file" accept=".csv,text/csv" className="block w-full" disabled={!!csvText.trim()} onChange={e => setCsvFile(e.target.files?.[0] ?? null)} />
      </label>
      <label htmlFor="csv-snapshot-input" className="block text-sm font-medium text-on-surface">
        Paste CSV content for {target.name}
      </label>
      <textarea
        disabled={!!csvFile}
        id="csv-snapshot-input"
        rows={6}
        className="w-full rounded-md border border-input bg-surface-container-lowest p-2.5 font-mono text-xs text-on-surface"
        placeholder="ticket_id,title,status,assignee,updated_at"
        value={csvText}
        onChange={(e) => setCsvText(e.target.value)}
      />
      <div className="space-y-1">
        <label htmlFor="csv-source-snapshot-at" className="block text-xs font-medium text-on-surface-variant">
          Source extract timestamp (local, defaults to upload time). Refresh uses the latest eligible source time.
        </label>
        <input
          id="csv-source-snapshot-at"
          type="datetime-local"
          className="rounded-md border border-input bg-surface-container-lowest px-2.5 py-1.5 text-xs text-on-surface"
          value={csvSourceSnapshotAt}
          onChange={(e) => setCsvSourceSnapshotAt(e.target.value)}
        />
      </div>
      <div className="flex justify-end gap-2">
        <Button type="submit" disabled={busy || (!csvFile && !csvText.trim())}>
          {busy ? "Uploading…" : "Save snapshot"}
        </Button>
      </div>
    </form>
  ) : null);
  function withUpload(page: React.ReactNode) {
    return <>{upload.draft}{page}</>;
  }

  // Keep the filters mounted across transient errors but hide all records
  // until the same user has revalidated access.
  const governance = (
    <ReportGovernance key="governance" datasets={datasets} />
  );
  if (loadError || offline) {
    return withUpload(
      <div className="space-y-8">
        {governance}
        <p role="alert">
          Could not check application and dataset access.{" "}
          <Button variant="link" onClick={() => void refresh()}>Try again</Button>
        </p>
      </div>
    );
  }

  return withUpload(
    <div className="space-y-8">
      {error ? (
        <p role="alert" className="rounded-lg border border-danger/40 bg-danger/10 px-4 py-3 text-sm text-danger">
          {error}
        </p>
      ) : null}

      {governance}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-on-surface">Enterprise applications</h2>
            <p className="text-sm text-on-surface-variant">
              Autonomous programs governed by two-person release approvals and organization datasets.
            </p>
          </div>
          {isAdminOrOwner ? (
            <div className="flex flex-wrap gap-2">
              <Button asChild variant={waiting > 0 ? "secondary" : "outline"}>
                <Link href="/applications/approvals">{waiting > 0 ? `Approvals (${waiting} waiting)` : "Approvals"}</Link>
              </Button>
              <Button onClick={handleSeedPilot} disabled={busy}>
                {busy ? "Working…" : "Seed pilot: Stale Open Tickets (168h)"}
              </Button>
            </div>
          ) : null}
        </div>

        {loading ? (
          <p role="status" className="text-sm text-on-surface-variant">
            Loading applications…
          </p>
        ) : applications.length === 0 ? (
          <div className="rounded-xl border border-outline-variant bg-surface-container-low p-6 text-sm text-on-surface-variant">
            No applications are available to you here. To build one, choose a CSV dataset with Builder access below.
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {applications.map((app) => (
              <div
                key={app.applicationId}
                className="flex flex-col justify-between gap-3 rounded-xl border border-outline-variant bg-surface-container-lowest p-5"
              >
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="font-semibold text-on-surface">{app.name}</h3>
                    <span className="rounded-full bg-surface-container px-2.5 py-0.5 text-xs font-medium text-on-surface-variant">
                      {app.status} · mandate v{app.mandateVersion}
                    </span>
                  </div>
                  <p className="text-xs text-on-surface-faint">{app.slug}</p>
                  {app.description ? (
                    <p className="text-sm text-on-surface-variant">{app.description}</p>
                  ) : null}
                  <p className="text-xs text-on-surface-variant">
                    {app.activeReleaseId ? "Active release published" : "No active release (awaiting approval)"}
                    {app.reportState && app.reportState !== "active" ? ` · Delivery ${app.reportState}` : app.scheduleCron ? ` · Cron: ${app.scheduleCron} (${app.scheduleTimezone})` : ""}
                  </p>
                </div>
                <p className="text-sm">Maintainer · {app.maintainerName ?? "Unassigned"}</p>
                <div className="flex flex-wrap justify-end gap-2">
                  <Maintenance key={app.responsibilityVersion} app={app} refresh={refresh} />
                  {(!app.access || permits(app.access,"open")) && <Button asChild variant="outline" size="sm">
                    <Link href={`/applications/${encodeURIComponent(app.applicationId)}`}>Open report &amp; governance</Link>
                  </Button>}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="space-y-4">
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-lg font-semibold text-on-surface">Organization datasets</h2>
            {isAdminOrOwner && <CreateWork refresh={refresh} />}
          </div>
          <p className="text-sm text-on-surface-variant">
            Immutable snapshots stored in object storage with versioned schemas and freshness timestamps.
          </p>
        </div>

        {datasets.length === 0 ? (
          <p className="text-sm text-on-surface-variant">No datasets registered yet.</p>
        ) : (
          <div className="space-y-3">
            {datasets.map((ds) => (
              <div
                key={ds.datasetId}
                className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-outline-variant bg-surface-container-lowest p-4"
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-on-surface">{ds.name}</span>
                    <span className="rounded-full bg-surface-container px-2 py-0.5 text-[11px] font-medium text-on-surface-variant">
                      {ds.sourceKind === "proxy_mcp" ? "proxy MCP" : "CSV upload"}
                    </span>
                    {ds.sensitivity === "restricted" ? (
                      <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[11px] font-medium text-warning">
                        restricted (grant required)
                      </span>
                    ) : null}
                    {ds.latestSnapshot?.qualityTier ? (
                      <span className="rounded-full bg-surface-container px-2 py-0.5 text-[11px] text-on-surface-variant">
                        {ds.latestSnapshot.qualityTier}
                      </span>
                    ) : null}
                  </div>
                  <div className="text-xs text-on-surface-variant">
                    {ds.latestSnapshot
                      ? `Snapshot v${ds.latestSnapshot.version} · ${ds.latestSnapshot.rowCount} rows · source time ${new Date(ds.latestSnapshot.sourceSnapshotAt).toLocaleString()}`
                      : "No snapshots uploaded yet"}
                    {ds.sourceKind === "proxy_mcp"
                      ? ` · Sync: ${ds.lastSyncStatus ?? "idle"}${ds.lastSyncError ? ` (${ds.lastSyncError})` : ""} · Scheduled sync ${ds.syncEnabled ? "on" : "off"}`
                      : ""}
                    {ds.sourceVerifiedAt && ds.verifiedSnapshotId === ds.latestSnapshot?.snapshotId
                      ? ` · No source changes as of ${new Date(ds.sourceVerifiedAt).toLocaleString()}`
                      : ""}
                  </div>
                  {ds.continuingReports?.map((report) => (
                    <Link key={report.applicationId} className="block text-sm text-brand-strong underline [overflow-wrap:anywhere]"
                      href={`/applications/${encodeURIComponent(report.applicationId)}/publication`}>
                      Review audience · {report.title}{report.closed ? " (closed to new readers)" : ""}
                    </Link>
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    {ds.sourceKind === "csv_upload" && permits(ds.access,"manage_grants") && <SourceGrants dataset={ds} refresh={refresh} />}
                    {ds.sourceKind === "csv_upload" && ds.access?.decisions.some(d => d.action==="manage_grants" && d.via==="data_owner") && <WithdrawResults dataset={ds} />}
                    {permits(ds.access,"create_application") && <CreateWork dataset={ds} refresh={refresh} />}
                    {ds.sourceKind === "proxy_mcp" ? isAdminOrOwner && (
                      <>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy}
                          onClick={() => void handleSyncDataset(ds.datasetId)}
                        >
                          Sync now
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy}
                          onClick={() => void handleSetSyncEnabled(ds.datasetId, !ds.syncEnabled)}
                        >
                          {ds.syncEnabled ? "Turn off scheduled sync" : "Turn on scheduled sync"}
                        </Button>
                      </>
                    ) : permits(ds.access,"upload_csv") && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setCsvText("");
                          setCsvFile(null);
                          setCsvSourceSnapshotAt("");
                          setCsvTargetId(csvTargetId === ds.datasetId ? null : ds.datasetId);
                        }}
                      >
                        {csvTargetId === ds.datasetId ? "Cancel" : "Upload new CSV snapshot"}
                      </Button>
                    )}
                  </div>
              </div>
            ))}
          </div>
        )}

        {upload.slot}
      </section>
    </div>
  );
}
