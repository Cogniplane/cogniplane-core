"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  WorkResultSchema,
  TeamDirectorySchema,
  TeamPreviewSchema,
  WorkPresetSchema,
  type TeamChange,
  type TeamDirectory,
  type TeamPreview,
  type WorkAction,
  type WorkPreset
} from "@cogniplane/shared-types";
import { ApiError, requestJson, isStepUpCancelled } from "../lib/api-client";
import { useAuth } from "../lib/auth-context";
import { DEV_MODE } from "../lib/dev-mode";
import { queryKeys } from "../lib/query-keys";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

type Team = TeamDirectory["teams"][number];
type Review = (change: TeamChange) => void;
const presets = { consumer: "Consumer", contributor: "Contributor", builder: "Builder" };
const meanings = {
  consumer: "Report access requires separate approval. Continuing report access requires a reviewed membership change.",
  contributor: "Upload snapshots where the data owner has enabled presets.",
  builder: "Create applications and write own drafts on enabled sources. Submission requires a separate grant."
};
const actions: Record<WorkAction, string> = {
  edit: "edit",
  share: "share",
  manage: "manage",
  upload_csv: "upload snapshots",
  create_application: "create applications",
  manage_grants: "manage source access",
  draft: "write drafts",
  open: "open application",
  run: "run",
  submit: "submit",
  offer: "offer maintenance",
  accept: "accept maintenance"
};
const select = "mt-1 block w-full min-w-0 rounded-md border border-input bg-control px-2 py-2 text-sm";

function PresetField({ value, set }: { value: WorkPreset; set: (p: WorkPreset) => void }) {
  return (
    <label className="block">
      Permission preset
      <select className={select} value={value} onChange={(e) => set(WorkPresetSchema.parse(e.target.value))}>
        {WorkPresetSchema.options.map((p) => (
          <option key={p} value={p}>
            {presets[p]}
          </option>
        ))}
      </select>
      <span className="mt-2 block text-on-surface-variant">{meanings[value]}</span>
    </label>
  );
}

function NewTeam({ review }: { review: Review }) {
  const [preset, set] = useState<WorkPreset>("consumer");
  const [name, setName] = useState("");
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        review({ kind: "create", name: name.trim(), preset });
      }}
    >
      <h2 className="text-lg font-semibold">New team</h2>
      <label className="block">
        Team name
        <Input className="mt-1" required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <PresetField value={preset} set={set} />
      <Button disabled={!name.trim()}>Review team</Button>
    </form>
  );
}

function PersonField({
  people,
  userId,
  set
}: {
  people: TeamDirectory["people"];
  userId: string;
  set: (id: string) => void;
}) {
  return (
    <label className="block min-w-0 flex-1 basis-full sm:basis-52">
      Person
      <select className={select} required value={userId} onChange={(e) => set(e.target.value)}>
        <option value="">Choose a person</option>
        {people.map((p) => (
          <option key={p.userId} value={p.userId}>
            {p.name}
            {!p.active && " (inactive)"}
          </option>
        ))}
      </select>
    </label>
  );
}

function Personal({ data, review }: { data: TeamDirectory; review: Review }) {
  const [userId, set] = useState("");
  const [preset, choose] = useState<WorkPreset>("consumer");
  const person = data.people.find((p) => p.userId === userId);
  return (
    <section className="space-y-4">
      <h2 className="text-lg font-semibold">Personal assignments</h2>
      <p>Personal presets add to team access. Manage direct CSV permissions in Applications.</p>
      <PersonField people={data.people} userId={userId} set={set} />
      {person && (
        <>
          {data.owner && (
            <Button
              variant="outline"
              onClick={() => review({ kind: "invite", userId, action: person.canInvite ? "remove" : "add" })}
            >
              {person.canInvite ? "Remove" : "Delegate"} project invitations
            </Button>
          )}
          {person.presets.map((p) => (
            <div key={p} className="flex items-center justify-between">
              {presets[p]}{" "}
              <Button
                variant="outline"
                size="sm"
                onClick={() => review({ kind: "personal", userId, preset: p, action: "remove" })}
              >
                Remove {presets[p]}
              </Button>
            </div>
          ))}
          {person.active && (
            <>
              <PresetField value={preset} set={choose} />
              <Button
                disabled={person.presets.includes(preset)}
                onClick={() => review({ kind: "personal", userId, preset, action: "add" })}
              >
                Review assignment
              </Button>
            </>
          )}
        </>
      )}
    </section>
  );
}

function Roster({ data, team, review }: { data: TeamDirectory; team: Team; review: Review }) {
  const [userId, set] = useState("");
  const [duty, setDuty] = useState<"manager" | "member">("member");
  const people = new Map(data.people.map((p) => [p.userId, p]));
  const assigned = new Set(team.assignments.filter((a) => a.duty === duty).map((a) => a.userId));
  const { teamId } = team;
  const descendants = new Set([teamId]);
  for (const id of descendants) {
    for (const child of data.teams) if (child.parentId === id) descendants.add(child.teamId);
  }
  return (
    <section className="min-w-0 space-y-4">
      <div>
        <h2 className="text-lg font-semibold">{team.name}</h2>
        <p className="mt-1 text-on-surface-variant">
          <strong>{presets[team.preset]}</strong> · {meanings[team.preset]}
        </p>
      </div>
      {data.admin && (
        <label>
          Parent team
          <select
            className={select}
            value={team.parentId ?? ""}
            onChange={(e) => review({ kind: "parent", teamId, parentId: e.target.value || null })}
          >
            <option value="">No parent</option>
            {data.teams
              .filter((t) => !descendants.has(t.teamId))
              .map((t) => (
                <option key={t.teamId} value={t.teamId}>
                  {t.name}
                </option>
              ))}
          </select>
        </label>
      )}
      {(["manager", "member"] as const).map((role) => {
        const seats = team.assignments.filter((a) => a.duty === role);
        return (
          <div key={role}>
            <h3 className="border-b border-outline-variant pb-2 font-semibold">
              {role === "manager" ? "Managers" : "Members"} ({seats.length})
            </h3>
            {role === "manager" && (
              <p className="mt-2 text-on-surface-variant">
                Managers can change membership. They only receive this preset if they also join.
              </p>
            )}
            <ul className="divide-y divide-outline-variant">
              {seats.map((a) => {
                const person = people.get(a.userId);
                const change = { kind: "roster", teamId, userId: a.userId, duty: role } as const;
                return (
                  <li key={a.userId} className="flex flex-wrap items-center gap-2 py-2">
                    <div className="min-w-0 flex-1 basis-40">
                      {person?.name}
                      {!person?.active && " (inactive)"}
                      {a.needsRenewal && <p>Continuing reports exclude this seat after reactivation. Remove and add the membership again to renew access to open audiences. Closed audiences require a new report approval.</p>}
                      {a.pending && <p className="font-medium text-brand-strong">Pending administrator approval</p>}
                    </div>
                    {a.pending && data.admin && person?.active && (
                      <Button size="sm" onClick={() => review({ ...change, action: "approve" })}>
                        Review request
                      </Button>
                    )}
                    {(data.admin || role === "member") && (
                      <Button
                        size="sm"
                        variant="outline"
                        aria-label={`Remove ${role} ${person?.name}`}
                        onClick={() => review({ ...change, action: "remove" })}
                      >
                        {a.pending ? "Cancel request" : "Remove"}
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
      <div className="flex flex-wrap items-end gap-3">
        <PersonField
          people={data.people.filter((p) => p.active && !assigned.has(p.userId))}
          userId={userId}
          set={set}
        />
        {data.admin && (
          <label>
            Assignment
            <select
              className={select}
              value={duty}
              onChange={(e) => {
                set("");
                setDuty(e.target.value === "member" ? "member" : "manager");
              }}
            >
              <option value="member">Member</option>
              <option value="manager">Manager</option>
            </select>
          </label>
        )}
        <Button
          disabled={!userId || assigned.has(userId)}
          onClick={() => review({ kind: "roster", teamId, userId, duty, action: "add" })}
        >
          Review addition
        </Button>
      </div>
      {data.admin &&
        !team.assignments.length &&
        descendants.size === 1 &&
        !data.connections?.some((c) => c.teamId === teamId) && (
          <Button variant="link" onClick={() => review({ kind: "delete", teamId })}>
            Delete empty team
          </Button>
        )}
    </section>
  );
}

type Reviewed = { change: TeamChange; preview: TeamPreview };
function ReviewChange({ change, preview, save, cancel }: Reviewed & { save: () => void; cancel: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  const title =
    change.kind === "create"
      ? "Create team"
      : change.kind === "parent"
        ? "Change parent team"
        : change.kind === "connection"
          ? "Change connection managers"
          : change.kind === "delete"
            ? "Delete team"
            : preview.pending
              ? "Request membership"
              : change.action === "approve"
                ? "Approve membership"
                : (change.action === "remove" ? "Remove " : "Add ") +
                  (change.kind === "personal"
                    ? "personal preset"
                    : change.kind === "invite"
                      ? "project invitations"
                      : change.duty);
  return (
    <section className="space-y-4">
      <h2 ref={heading} tabIndex={-1} className="text-lg font-semibold">
        {title}
      </h2>
      <p>
        {[
          preview.person,
          preview.team,
          change.kind === "invite" || change.kind === "connection" ? null : presets[preview.preset]
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {change.kind === "parent" ? (
        <p>
          Moving this team changes recursive project access for all its members and subteams. Direct presets and
          managers stay the same.
        </p>
      ) : change.kind === "connection" ? (
        <p>
          Managers of the selected team can replace the shared credential. They cannot read it or change the server
          address. Removing management leaves the credential in place.
        </p>
      ) : change.kind === "invite" ? (
        <p>
          This permission lets a member invite new organization members as viewers of projects they own. Removing it
          cancels outstanding project invitations.
        </p>
      ) : change.kind === "roster" && change.duty === "manager" ? (
        <p>
          Managers can change the roster and rotate credentials for the connections listed below. Membership stays the
          same.
        </p>
      ) : (
        <p>{meanings[preview.preset]}</p>
      )}
      {preview.pending && (
        <p className="border-l-2 border-brand pl-3">
          An administrator must approve this request. The changes below take effect only after approval.
        </p>
      )}
      {preview.retainedBy.length > 0 && <p>Also assigned through {preview.retainedBy.join(", ")}.</p>}
      {preview.continuing?.map((r, i) => (
        <p key={i}>
          <strong>{r.person}</strong> · Continuing reports, including history. Gains {r.gained}, loses {r.lost}.
          {r.historiesLost && ` Loses earlier results for ${r.historiesLost} ${r.historiesLost === 1 ? "report" : "reports"} while keeping access to new results.`}
        </p>
      ))}
      {preview.reportsLost && (
        <p className="text-destructive">
          Loses access to {preview.reportsLost} {preview.reportsLost === 1 ? "report" : "reports"}, including past
          results. Rejoining will require a new report approval.
        </p>
      )}
      {preview.reportHistoriesLost && (
        <p className="text-destructive">
          Loses earlier results for {preview.reportHistoriesLost}{" "}
          {preview.reportHistoriesLost === 1 ? "report" : "reports"}. Access to new results stays in place.
        </p>
      )}
      {preview.resources.length === 0 ? (
        !preview.continuing && !preview.reportsLost && !preview.reportHistoriesLost && <p>No current resource permissions change.</p>
      ) : (
        <ul className="divide-y divide-outline-variant">
          {preview.resources.map((r, i) => (
            <li key={i} className="space-y-1 py-3">
              <strong>
                {r.name ??
                  (r.kind === "project"
                    ? "Shared project"
                    : r.kind === "dataset"
                      ? "Restricted CSV"
                      : "Restricted application")}
              </strong>
              {r.gained.length > 0 && (
                <p className="text-brand-strong">Gains · {r.gained.map((a) => actions[a]).join(", ")}</p>
              )}
              {r.lost.length > 0 && (
                <p className="text-destructive">Loses · {r.lost.map((a) => actions[a]).join(", ")}</p>
              )}
              {r.retained.length > 0 && <p>Keeps · {r.retained.map((a) => actions[a]).join(", ")}</p>}
              {!r.lost.length && !r.gained.length && !r.retained.length && <p>Unchanged</p>}
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        <Button onClick={save}>{title}</Button>
        <Button variant="outline" onClick={cancel}>
          Cancel
        </Button>
      </div>
    </section>
  );
}

export function Teams({ initialTeam = "" }: { initialTeam?: string }) {
  const { user } = useAuth();
  const directory = useQuery({
    queryKey: queryKeys.teams(user?.tenantId, user?.userId),
    queryFn: ({ signal }) => requestJson("/teams", TeamDirectorySchema, { signal, cache: "no-store" }),
    enabled: !!user,
    gcTime: 0,
    refetchOnWindowFocus: "always"
  });
  const [selected, selectTeam] = useState(initialTeam);
  const [reviewed, setReview] = useState<Reviewed>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  async function changeAccess(change: TeamChange, version?: string) {
    setBusy(true);
    setMessage("");
    setError("");
    try {
      const preview = await requestJson(version ? "/teams/changes" : "/teams/preview", TeamPreviewSchema, {
        method: "POST",
        body: JSON.stringify(version ? { change, version } : change)
      });
      if (!version) {
        setReview({ change, preview });
        return;
      }
      setReview(undefined);
      const result = await directory.refetch();
      if (change.kind === "delete") selectTeam("");
      if (change.kind === "create") selectTeam(result.data?.teams.find((t) => t.name === change.name)?.teamId ?? "");
      setMessage(preview.pending ? "Membership requested. An administrator must approve it." : "Change saved.");
    } catch (err) {
      if (isStepUpCancelled(err)) return;
      setReview(undefined);
      setError(
        err instanceof ApiError && err.code === "team_name_taken"
          ? "This team name is in use. Choose another name."
          : err instanceof ApiError && err.code === "team_in_use"
            ? "Remove assignments, child teams, managed connections and active project grants before deleting this team."
            : err instanceof ApiError && err.code === "team_report_limit"
              ? "A continuing report would exceed 100 readers. Review its audience first."
            : err instanceof ApiError && err.code === "team_report_stale"
              ? "A continuing report needs new approval before this team can gain readers. Ask the report owner to check the active release and request a new review."
            : err instanceof ApiError && err.status === 409
              ? "Access changed. Review the current assignments and try again."
              : "Could not apply this change. Check your access and try again."
      );
      await directory.refetch();
    } finally {
      setBusy(false);
    }
  }
  if (directory.isError)
    return (
      <p role="alert">
        Could not load teams.{" "}
        <Button variant="link" onClick={() => void directory.refetch()}>
          Try again
        </Button>
      </p>
    );
  const data = directory.data;
  if (!data) return <p role="status">Loading teams…</p>;
  const team = selected ? data.teams.find((t) => t.teamId === selected) : data.teams[0];
  const unavailable = !!selected && selected !== "new" && selected !== "personal" && !team;
  const review: Review = (change) => void changeAccess(change);
  const choose = (id: string) => {
    selectTeam(id);
    setReview(undefined);
    setMessage("");
    setError("");
  };
  return (
    <div className="mt-7 space-y-6 text-sm [overflow-wrap:anywhere]">
      <section>
        <h2 className="font-semibold">Your assignments</h2>
        {data.mine.length ? (
          <ul className="mt-2 space-y-1">
            {data.mine.map((a) => (
              <li key={JSON.stringify(a)}>
                {a.team ?? "Personal"} · {presets[a.preset]}
                {a.pending ? " · Pending approval" : " · " + meanings[a.preset]}
                {a.team && !a.pending && (
                  <Link className="ml-2 underline" href={"/access?team=" + encodeURIComponent(a.team)}>
                    Work shared with {a.team}
                  </Link>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-1 text-on-surface-variant">
            No team or personal presets. Your direct access stays in effect.
          </p>
        )}
      </section>
      {!DEV_MODE && !!data.connections?.length && (
        <section className="space-y-3">
          <h2 className="font-semibold">Organization connections</h2>
          {data.connections.map((c) => (
            <div key={c.id} className="space-y-2">
              <p>
                {c.name} · {data.teams.find((t) => t.teamId === c.teamId)?.name ?? "No delegated team"}
              </p>
              {data.owner && (
                <label>
                  Managing team
                  <select
                    className={select}
                    disabled={busy}
                    value={c.teamId ?? ""}
                    onChange={(e) => review({ kind: "connection", teamId: e.target.value || null, serverId: c.id })}
                  >
                    <option value="">No delegated team</option>
                    {data.teams.map((t) => (
                      <option key={t.teamId} value={t.teamId}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {c.canRotate && (
                <p>
                  To rotate credentials, set up a passkey or authenticator in{" "}
                  <Link href="/settings/security" className="underline">
                    Security
                  </Link>
                  .
                </p>
              )}
              {c.canRotate && (
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const form = e.currentTarget;
                    const upstreamAuthSecret = String(new FormData(form).get("secret"));
                    setBusy(true);
                    setError("");
                    setMessage("");
                    try {
                      await requestJson("/work/credentials", WorkResultSchema, {
                        method: "POST",
                        body: JSON.stringify({ serverId: c.id, version: c.version, upstreamAuthSecret })
                      });
                      form.reset();
                      setMessage("Credential replaced.");
                    } catch (error) {
                      if (isStepUpCancelled(error)) return;
                      setError("Could not replace the credential. Check your sign-in methods and access.");
                    } finally {
                      setBusy(false);
                      await directory.refetch();
                    }
                  }}
                >
                  <label>
                    New shared credential
                    <Input required name="secret" type="password" autoComplete="new-password" />
                  </label>
                  <Button disabled={busy}>Replace credential</Button>
                </form>
              )}
            </div>
          ))}
        </section>
      )}
      {unavailable && <p role="status">The selected team is unavailable.</p>}
      {!DEV_MODE && (data.admin || data.teams.length > 0) && (
        <fieldset
          disabled={busy}
          aria-busy={busy}
          className="grid min-w-0 gap-6 border-t border-outline-variant pt-5 md:grid-cols-[14rem_minmax(0,1fr)]"
        >
          <nav aria-label="Manage teams" className="min-w-0 space-y-1">
            {data.teams.map((t) => (
              <button
                key={t.teamId}
                type="button"
                onClick={() => choose(t.teamId)}
                aria-pressed={team === t}
                className="block w-full rounded-md px-3 py-2 text-left hover:bg-surface-container-low aria-pressed:bg-brand-surface aria-pressed:font-semibold aria-pressed:text-brand-strong"
              >
                {t.name}
                {t.assignments.some((a) => a.pending) && " · Pending"}
              </button>
            ))}
            {data.admin && (
              <div className="flex flex-wrap gap-2 pt-2">
                <Button variant="outline" size="sm" onClick={() => choose("new")}>
                  New team
                </Button>
                <Button variant="link" size="sm" onClick={() => choose("personal")}>
                  Personal assignments
                </Button>
              </div>
            )}
          </nav>
          <div className="min-w-0 space-y-3">
            {message && <p role="status">{message}</p>}
            {error && <p role="alert">{error}</p>}
            {reviewed && (!unavailable || reviewed.change.kind === "connection") ? (
              <ReviewChange
                {...reviewed}
                cancel={() => setReview(undefined)}
                save={() => void changeAccess(reviewed.change, reviewed.preview.version)}
              />
            ) : unavailable ? null : team ? (
              <Roster key={team.teamId} team={team} data={data} review={review} />
            ) : (
              data.admin &&
              (selected === "personal" ? <Personal data={data} review={review} /> : <NewTeam review={review} />)
            )}
          </div>
        </fieldset>
      )}
    </div>
  );
}
