"use client";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ProjectAudienceSchema,
  WorkResultSchema,
  CreateLocalMemberResponseSchema,
  type ProjectAudience,
  type ShareChange
} from "@cogniplane/shared-types";
import { ApiError, requestEmpty, requestJson, isStepUpCancelled } from "../lib/api-client";
import { useAuth } from "../lib/auth-context";
import { Dialog, DialogTrigger, DialogContent, DialogTitle, DialogDescription } from "./ui/dialog";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

type Props = { projectId: string; owner: boolean; name: string };
const select = "block w-full rounded-md border bg-surface p-2";
export function ShareProject(props: Props) {
  return (
    <Dialog>
      <DialogTrigger className="mt-2 underline">
        {props.owner ? "Share and manage access" : "Request access"}
      </DialogTrigger>
      <DialogContent>
        <DialogTitle>{props.name}</DialogTitle>
        <DialogDescription>
          Links open this project for people with access. Referenced data and reports keep their own permissions.
        </DialogDescription>
        <AccessForm key={props.owner ? "manage" : "request"} {...props} />
      </DialogContent>
    </Dialog>
  );
}

function retained(data: ProjectAudience, id: string, omit: string) {
  const roles = [
    data.organization,
    data.people.find((p) => p.id === id)?.direct,
    ...data.shares
      .filter(
        (s) =>
          s.id !== omit &&
          s.state === "granted" &&
          (s.userId === id ||
            data.teams.some((t) => t.id === s.teamId && (s.recursive ? t.descendants : t.members).includes(id)))
      )
      .map((s) => s.role)
  ];
  return ["owner", "editor", "viewer"].find((r) => roles.includes(r)) ?? "no access";
}
function AccessForm({ projectId, owner }: Props) {
  const { user } = useAuth();
  const client = useQueryClient();
  const [status, say] = useState("");
  const [busy, setBusy] = useState(false);
  const [target, setTarget] = useState("person");
  const [recursive, include] = useState(false);
  const [id, pick] = useState("");
  const [role, setRole] = useState<"viewer" | "editor">("viewer");
  const [until, end] = useState("");
  const [manual, setManual] = useState("");
  const [address, setAddress] = useState("");
  const [messageText, setMessage] = useState("");
  const [replace, reissue] = useState<{ invitationId: string; revision: number }>();
  const query = useQuery({
    queryKey: ["audience", user?.tenantId, user?.userId, projectId],
    queryFn: ({ signal }) =>
      requestJson("/work/audience?projectId=" + encodeURIComponent(projectId), ProjectAudienceSchema, {
        signal,
        cache: "no-store"
      }),
    enabled: owner,
    gcTime: 0,
    refetchOnWindowFocus: false
  });
  const data = owner ? query.data : undefined;
  const request = data?.shares.find((s) => s.id === id && s.state === "pending");
  const people = data?.people ?? [];
  const members = (teamId: string | null, all = false) =>
    data?.teams.find((t) => t.id === teamId)?.[all ? "descendants" : "members"] ?? [];
  const name = (key: string | null) => people.find((p) => p.id === key)?.name ?? "Inactive person";
  async function revokeOffer(invitationId: string, revision: number) {
    setBusy(true);
    try {
      await requestEmpty("/tenant/members", {
        method: "POST",
        body: JSON.stringify({ projectId, revoke: { invitationId, revision } })
      });
      setManual("");
      reissue(undefined);
      setAddress("");
      say("Invitation revoked.");
      await query.refetch();
    } catch (error) {
      if (!isStepUpCancelled(error))
        say("Could not revoke this invitation. Check whether it is still pending.");
    } finally {
      setBusy(false);
    }
  }
  async function save(change?: ShareChange, message = "", email = "") {
    setBusy(true);
    say("");
    setManual("");
    try {
      const fields = { role, until: until ? new Date(until).toISOString() : null };
      if (owner && target === "invite" && !change) {
        const result = await requestJson("/tenant/members", CreateLocalMemberResponseSchema, {
          method: "POST",
          body: JSON.stringify({ role: "member", email, projectId, history: true, replace })
        });
        setAddress("");
        reissue(undefined);
        setManual(result.link?.url ?? "");
        await query.refetch();
        say(result.link ? "Send this private invitation to the recipient." : "Invitation queued.");
        return;
      }
      const body = owner
        ? {
            projectId,
            version: data?.version,
            change:
              change ??
              (target === "transfer"
                ? { kind: "transfer", id, history: true }
                : target === "approve"
                  ? { kind: "approve", id, ...fields, history: true }
                  : {
                      kind: "grant",
                      target,
                      id,
                      recursive: target === "team" && recursive,
                      ...fields,
                      message,
                      history: true
                    })
          }
        : { projectId, reason: message, ...fields };
      await requestJson(owner ? "/work/changes" : "/work/requests", WorkResultSchema, {
        method: "POST",
        body: JSON.stringify(body)
      });
      if (!change) setMessage("");
      say(owner ? "Access updated." : "Request sent to project owners.");
      await Promise.all(
        ["work", "projects", "inbox", "audience"].map((key) => client.invalidateQueries({ queryKey: [key] }))
      );
      if (!change || change.id === id) {
        pick("");
        setTarget("person");
        end("");
      }
    } catch (error) {
      if (isStepUpCancelled(error)) return;
      if (error instanceof ApiError && error.code === "request_pending")
        say("You already have a pending request. Review or withdraw it in Inbox.");
      else if (target === "invite")
        say("Could not invite this address. Check for an existing membership or invitation.");
      else say("Could not save. Check current access, the requested role and end date, then try again.");
      if (owner) await query.refetch();
    } finally {
      setBusy(false);
    }
  }
  if (owner && (!data || query.isError))
    return (
      <button onClick={() => void query.refetch()}>
        {query.isError ? "Could not check access. Retry" : "Checking access…"}
      </button>
    );
  const audience = target === "team" ? members(id, recursive) : target === "approve" ? [request?.userId] : [id];
  return (
    <div className="space-y-4 text-sm [overflow-wrap:anywhere]">
      <button
        className="underline"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(location.origin + "/projects?project=" + encodeURIComponent(projectId));
            say("Link copied.");
          } catch {
            say("Could not copy the link.");
          }
        }}
      >
        Copy project link
      </button>
      {data && (
        <>
          <details>
            <summary>Current audience · {people.filter((p) => p.effective).length} active people</summary>
            {data.organization && <p>Organization · {data.organization}</p>}
            {people
              .filter((p) => p.effective)
              .map((p) => (
                <p key={p.id}>
                  {p.name} · {p.effective}
                  {p.direct && " · direct " + p.direct}
                </p>
              ))}
          </details>
          {data.invitations?.map(({ invitationId, revision, email, expiresAt }) => (
            <div className="space-y-2 border-t pt-2" key={invitationId}>
              <p>
                {email} · Viewer invitation · Expires {new Date(expiresAt).toLocaleString()}
              </p>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setTarget("invite");
                  pick("");
                  setAddress(email);
                  reissue({ invitationId, revision });
                  say("Confirm the new invitation below. The previous link will stop working.");
                }}
              >
                Reissue
              </Button>
              <Button variant="outline" disabled={busy} onClick={() => void revokeOffer(invitationId, revision)}>
                Revoke invitation
              </Button>
            </div>
          ))}
          {data.shares.map((s) => (
            <div key={s.id} className="border-t pt-2">
              {s.teamId ? data.teams.find((t) => t.id === s.teamId)?.name : name(s.userId)} · {s.role} · {s.state}{" "}
              {s.until && "until " + new Date(s.until).toLocaleString()}
              {s.reason && <p>{s.reason}</p>}
              {s.state === "pending" && (
                <div className="flex gap-2">
                  <Button
                    disabled={busy}
                    onClick={() => {
                      pick(s.id);
                      setTarget("approve");
                      setRole(s.role);
                      end(
                        s.until
                          ? new Date(Date.parse(s.until) - new Date(s.until).getTimezoneOffset() * 60000)
                              .toISOString()
                              .slice(0, 23)
                          : ""
                      );
                    }}
                  >
                    Review
                  </Button>
                  <Button variant="outline" disabled={busy} onClick={() => void save({ kind: "decline", id: s.id })}>
                    Decline
                  </Button>
                </div>
              )}
              {s.state === "granted" && (
                <details>
                  <summary>Review removal</summary>
                  {(s.userId ? [s.userId] : members(s.teamId, s.recursive)).map((key) => (
                    <p key={key}>
                      {name(key)} · after removal · {retained(data, key, s.id)}
                    </p>
                  ))}
                  <Button disabled={busy} onClick={() => void save({ kind: "revoke", id: s.id })}>
                    Remove grant
                  </Button>
                </details>
              )}
            </div>
          ))}
        </>
      )}
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          e.stopPropagation();
          void save(
            undefined,
            String(new FormData(e.currentTarget).get("message") ?? ""),
            String(new FormData(e.currentTarget).get("email") ?? "")
          );
        }}
      >
        {data && (
          <>
            <label>
              Action
              <select
                className={select}
                value={target}
                onChange={(e) => {
                  include(false);
                  reissue(undefined);
                  setAddress("");
                  setTarget(e.target.value);
                  pick("");
                  end("");
                  setRole("viewer");
                }}
              >
                <option value="person">Share with a person</option>
                <option value="team">Share with a team</option>
                <option value="transfer">Transfer ownership</option>
                {data.canInvite && <option value="invite">Invite a new organization member as viewer</option>}
                {request && <option value="approve">Approve request</option>}
              </select>
            </label>
            {target === "invite" ? (
              <label>
                Email
                <Input
                  type="email"
                  required
                  name="email"
                  value={address}
                  readOnly={!!replace}
                  onChange={(e) => setAddress(e.target.value)}
                />
              </label>
            ) : (
              target !== "approve" && (
                <label>
                  Recipient
                  <select className={select} required value={id} onChange={(e) => pick(e.target.value)}>
                    <option value="">Choose a recipient</option>
                    {(target === "team" ? data.teams : people.filter((p) => p.id !== user?.userId)).map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
              )
            )}
            {target === "team" && (
              <label>
                <input type="checkbox" checked={recursive} onChange={(e) => include(e.target.checked)} /> Include
                subteams and their future members
              </label>
            )}
            {id && target !== "invite" && (
              <p>
                {audience.map((key) => name(key ?? null)).join(", ") || "No current members"}
                {target === "team" && " · Includes future members"}
                {target === "transfer" && " · You will become an editor."}
              </p>
            )}
          </>
        )}
        {target !== "transfer" && target !== "invite" && (
          <>
            <label>
              Role
              <select
                value={role}
                className={select}
                onChange={(e) => setRole(e.target.value === "viewer" ? "viewer" : "editor")}
              >
                <option value="viewer">Viewer</option>
                {request?.role !== "viewer" && <option value="editor">Editor</option>}
              </select>
            </label>
            <label>
              Ends at local time {request?.until ? "(required)" : "(optional)"}
              <Input
                type="datetime-local"
                step="0.001"
                required={!!request?.until}
                value={until}
                onChange={(e) => end(e.target.value)}
              />
            </label>
            {target !== "approve" && (
              <label>
                {owner ? "Message (optional)" : "Reason"}
                <Input
                  name="message"
                  value={messageText}
                  onChange={(e) => setMessage(e.target.value)}
                  required={!owner}
                  maxLength={500}
                />
              </label>
            )}
          </>
        )}
        {owner && (
          <label className="flex gap-2">
            <input
              key={JSON.stringify([target, id, recursive, role, until, address, data?.version])}
              type="checkbox"
              required
            />
            I confirm access to existing files, drafts and conversations.
          </label>
        )}
        <Button disabled={busy || query.isFetching}>
          {owner
            ? target === "transfer"
              ? "Transfer ownership"
              : target === "invite"
                ? replace
                  ? "Replace invitation"
                  : "Send invitation"
                : target === "approve"
                  ? "Approve access"
                  : "Grant access"
            : "Send request"}
        </Button>
      </form>
      <p role="status">{status}</p>
      {manual && (
        <label>
          Private invitation link
          <Input readOnly value={manual} />
        </label>
      )}
    </div>
  );
}
