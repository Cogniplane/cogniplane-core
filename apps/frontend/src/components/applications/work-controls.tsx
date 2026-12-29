"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  permits,
  type ReportTasks,
  type DatasetAccessGrantRecord,
  type DatasetGrantInput,
  type DatasetRecord
} from "@cogniplane/shared-types";
import { listAdminUsers } from "../../lib/admin-api";
import {
  createCsvApplication,
  createDataset,
  deleteDatasetGrant,
  getDatasetDetail,
  grantCandidates,
  updateMaintenance,
  upsertDatasetGrant
} from "../../lib/applications-api";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "../ui/dialog";

type Member = { userId: string; name: string };
type Refresh = () => Promise<void>;
const selectStyle = "mt-1 block h-10 w-full rounded-md border border-input bg-surface-container-lowest px-2 text-sm";

function useChange(refresh: Refresh) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);
  async function save(fn: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await fn();
      await refresh();
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the change.");
    } finally {
      setBusy(false);
    }
  }
  return {
    busy,
    error,
    save,
    open,
    toggle: (next: boolean) => {
      if (!busy) {
        setOpen(next);
        setError("");
      }
    }
  };
}

export function CreateWork({ dataset, refresh }: { dataset?: DatasetRecord; refresh: Refresh }) {
  const router = useRouter();
  const form = useChange(refresh);
  const title = dataset ? "Create application" : "New CSV dataset";
  return (
    <Dialog open={form.open} onOpenChange={form.toggle}>
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          {title}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {dataset
              ? `Use only ${dataset.name}. You will maintain this application. A reviewer must approve the calculation before it can run.`
              : "Only people with a grant can read this source. You will be its first data owner."}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4 text-sm"
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const name = String(data.get("name")).trim();
            void form.save(async () => {
              if (!dataset)
                return createDataset({
                  name,
                  sourceKind: "csv_upload",
                  sensitivity: "restricted",
                  maxFreshnessSeconds: 86400
                });
              const app = await createCsvApplication({
                name,
                slug: String(data.get("slug")),
                builderDatasetId: dataset.datasetId,
                scheduleCron: data.has("weekly") ? "0 9 * * 1" : null
              });
              router.push(`/applications/${encodeURIComponent(app.applicationId)}`);
            });
          }}
        >
          <label className="block">
            {dataset ? "Application name" : "Dataset name"}
            <Input required name="name" maxLength={120} />
          </label>
          {dataset ? (
            <>
              <label className="block">
                Short identifier
                <Input
                  required
                  name="slug"
                  pattern={"[a-z0-9][a-z0-9\\-]{1,62}[a-z0-9]"}
                  placeholder="weekly-booked-revenue"
                />
                <span className="text-xs text-on-surface-variant">
                  Use 3 to 64 lowercase letters, numbers or hyphens. Start and end with a letter or number.
                </span>
              </label>
              <label className="flex items-center gap-2">
                <input type="checkbox" name="weekly" /> Run every Monday at 09:00 UTC
              </label>
            </>
          ) : (
            <p>Each CSV snapshot is fresh for 24 hours.</p>
          )}
          {form.error && (
            <p role="alert" className="text-danger">
              {form.error}
            </p>
          )}
          <Button type="submit" disabled={form.busy}>
            {dataset ? "Continue to draft" : "Create restricted dataset"}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function SourceGrants({ dataset, refresh }: { dataset: DatasetRecord; refresh: Refresh }) {
  const form = useChange(refresh);
  const [data, setData] = useState<{ members: Member[]; grants: DatasetAccessGrantRecord[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const [grant, setGrant] = useState<DatasetGrantInput>({ userId: "", role: "reader" });
  const id = dataset.datasetId;
  useEffect(() => {
    if (!form.open) return;
    let active = true;
    void Promise.all([grantCandidates(id), getDatasetDetail(id)]).then(
      ([members, detail]) => {
        if (active) setData({ members, grants: detail.grants });
      },
      () => {
        if (active) setFailed(true);
      }
    );
    return () => {
      active = false;
    };
  }, [id, form.open]);
  return (
    <Dialog
      open={form.open}
      onOpenChange={(open) => {
        if (open) {
          setData(null);
          setGrant({ userId: "", role: "reader" });
          setFailed(false);
        }
        form.toggle(open);
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          Manage access
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Access to {dataset.name}</DialogTitle>
          <DialogDescription>
            Saving gives this person read access. Choose their additional permissions for this CSV.
          </DialogDescription>
        </DialogHeader>
        {failed ? (
          <p role="alert">Could not load access. Close this window and try again.</p>
        ) : !data ? (
          <p role="status">Loading members…</p>
        ) : (
          <form
            className="space-y-4 text-sm"
            onSubmit={(event) => {
              event.preventDefault();
              void form.save(() => upsertDatasetGrant(id, grant));
            }}
          >
            <label className="block">
              Member
              <select
                required
                className={selectStyle}
                value={grant.userId}
                onChange={(event) => {
                  const userId = event.target.value;
                  const current = data.grants.find((g) => g.userId === userId);
                  setGrant({
                    userId,
                    role: current?.role ?? "reader",
                    allowPresets: !!current?.allowPresets,
                    canUpload: !!current?.canUpload,
                    canBuild: !!current?.canBuild,
                    canReview: !!current?.canReview,
                    canSubmit: !!current?.canSubmit
                  });
                }}
              >
                <option value="">Choose an active member</option>
                {data.members.map((m) => (
                  <option key={m.userId} value={m.userId}>
                    {m.name}
                    {data.grants.some((g) => g.userId === m.userId) ? " · Has access" : ""}
                  </option>
                ))}
              </select>
            </label>
            <fieldset className="space-y-3" disabled={!grant.userId || form.busy}>
              <label className="flex gap-2">
                <input
                  type="checkbox"
                  checked={grant.role === "data_owner"}
                  onChange={(e) => setGrant({ ...grant, role: e.target.checked ? "data_owner" : "reader" })}
                />{" "}
                Data owner · Manage source access
              </label>
              <label className="flex gap-2">
                <input
                  type="checkbox"
                  checked={!!grant.allowPresets}
                  onChange={(e) => setGrant({ ...grant, allowPresets: e.target.checked })}
                />
                <span>Apply current and future team and personal presets to this CSV.
                  Contributors can upload. Builders can create applications and write drafts.
                  Direct permissions below stay in effect.</span>
              </label>
              <label className="flex gap-2">
                <input
                  type="checkbox"
                  checked={!!grant.canUpload}
                  onChange={(e) => setGrant({ ...grant, canUpload: e.target.checked })}
                />{" "}
                Upload new CSV snapshots
              </label>
              <label className="flex gap-2">
                <input
                  type="checkbox"
                  checked={!!grant.canBuild}
                  onChange={(e) =>
                    setGrant({ ...grant, canBuild: e.target.checked, canSubmit: e.target.checked && !!grant.canSubmit })
                  }
                />{" "}
                Builder · Create applications and write drafts
              </label>
              <label className="flex gap-2">
                <input
                  type="checkbox"
                  checked={!!grant.canSubmit}
                  disabled={!grant.canBuild}
                  onChange={(e) => setGrant({ ...grant, canSubmit: e.target.checked })}
                />{" "}
                Submit own drafts for approval
              </label>
              <label className="flex gap-2">
                <input
                  type="checkbox"
                  checked={!!grant.canReview}
                  onChange={(e) => setGrant({ ...grant, canReview: e.target.checked })}
                />
                Review calculations for publication
              </label>
              <p className="text-xs text-on-surface-variant">
                These permissions do not include release approval. Organization managers retain their existing duties.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button type="submit">Save access</Button>
                {data.grants.some((g) => g.userId === grant.userId) && (
                  <Button
                    variant="outline"
                    type="button"
                    onClick={() => void form.save(() => deleteDatasetGrant(id, grant.userId))}
                  >
                    Remove grant
                  </Button>
                )}
              </div>
            </fieldset>
            {form.error && (
              <p role="alert" className="text-danger">
                {form.error}
              </p>
            )}
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function Maintenance({ app, refresh }: { app: ReportTasks["assignments"][number]; refresh: Refresh }) {
  const form = useChange(refresh);
  const [members, setMembers] = useState<Member[] | null>(null);
  const [failed, setFailed] = useState(false);
  const canOffer = permits(app.access, "offer");
  const canAccept = permits(app.access, "accept");
  useEffect(() => {
    if (!form.open || !canOffer || canAccept) return;
    let active = true;
    void listAdminUsers().then(
      (users) => {
        if (active)
          setMembers(
            users
              .filter((u) => u.accountStatus === "active" && u.userId !== app.maintainerUserId)
              .map((u) => ({ userId: u.userId, name: [u.displayName, u.email].filter(Boolean).join(" · ") || u.userId }))
          );
      },
      () => {
        if (active) setFailed(true);
      }
    );
    return () => {
      active = false;
    };
  }, [form.open, canOffer, canAccept, app.maintainerUserId]);
  const version = app.responsibilityVersion;
  if (!version || (!canOffer && !canAccept)) return null;
  return (
    <Dialog
      open={form.open}
      onOpenChange={(open) => {
        if (open) {
          setFailed(false);
          setMembers(null);
        }
        form.toggle(open);
      }}
    >
      <DialogTrigger asChild>
        <Button variant={canAccept ? "default" : "outline"} size="sm">
          {canAccept ? "Review handover" : app.offerBlocked ? "Handover blocked" : app.offeredTo ? "Handover pending" : "Transfer maintenance"}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{app.name}</DialogTitle>
          <DialogDescription>
            The maintainer can retry runs. Source access, CSV upload, authorship and personal credentials stay separate.
          </DialogDescription>
        </DialogHeader>
        <p className="text-sm">Current maintainer · {app.maintainerName ?? "Unassigned"}</p>
        <p className="text-sm">
          {app.reportState === "retired" ? "Report retired. Delivery has ended."
            : app.reportState === "paused" ? "Delivery paused. Scheduled refreshes have stopped."
            : app.scheduleCron ? `Schedule · ${app.scheduleCron} (${app.scheduleTimezone})` : "No scheduled refresh"}
        </p>
        {canAccept ? (
          <>
            <Button
              disabled={form.busy}
              onClick={() => void form.save(() => updateMaintenance(app.applicationId, { action: "accept", version }))}
            >
              Accept handover
            </Button>
            {canOffer && (
              <Button
                disabled={form.busy}
                variant="outline"
                onClick={() => void form.save(() => updateMaintenance(app.applicationId, { action: "cancel", version }))}
              >
                Cancel offer
              </Button>
            )}
          </>
        ) : app.offeredTo ? (
          <>
            <p>
              {app.offerBlocked
                ? "This offer cannot be accepted now. Cancel it to prevent acceptance if access returns."
                : `Waiting for ${members?.find((m) => m.userId === app.offeredTo)?.name ?? "the proposed maintainer"} to accept.`}
            </p>
            <Button
              disabled={form.busy}
              variant="outline"
              onClick={() => void form.save(() => updateMaintenance(app.applicationId, { action: "cancel", version }))}
            >
              Cancel offer
            </Button>
          </>
        ) : failed ? (
          <p role="alert">Could not load members. Close this window and try again.</p>
        ) : !members ? (
          <p role="status">Loading members…</p>
        ) : (
          <form
            className="space-y-3 text-sm"
            onSubmit={(event) => {
              event.preventDefault();
              const userId = String(new FormData(event.currentTarget).get("successor"));
              void form.save(() => updateMaintenance(app.applicationId, { action: "offer", userId, version }));
            }}
          >
            <label>
              New maintainer
              <select className={selectStyle} name="successor" required>
                <option value="">Choose a member with source access</option>
                {members.map((m) => (
                  <option key={m.userId} value={m.userId}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
            <Button type="submit" disabled={form.busy}>
              Offer handover
            </Button>
          </form>
        )}
        {form.error && (
          <p role="alert" className="text-danger">
            {form.error}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}
