"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { UpdateProfileSchema } from "@cogniplane/shared-types";
import { useId, useState } from "react";

import { useAuth } from "../lib/auth-context";
import { fetchProfile } from "../lib/local-auth-api";
import { queryKeys } from "../lib/query-keys";
import { AuthMessage, PendingButton, usePendingAction } from "./auth/auth-ui";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

export function ProfileSection() {
  const { user, updateDisplayName } = useAuth();
  const client = useQueryClient();
  const key = queryKeys.settings.profile();
  const profile = useQuery({ queryKey: key, queryFn: fetchProfile });
  const [draft, setDraft] = useState<string | null>(null);
  const [message, setMessage] = useState<"saved" | "failed" | "invalid" | null>(null);
  const { busy, run } = usePendingAction();
  const id = useId();
  const name = draft ?? profile.data?.displayName ?? "";

  return (
    <section aria-labelledby={id} className="mt-6 flex max-w-xl flex-col gap-3">
      <h2 id={id} className="text-lg font-semibold">Profile</h2>
      {profile.isPending ? <p role="status">Loading profile…</p> : profile.isError ? (
        <div role="alert">
          <p>Could not load your profile.</p>
          <Button variant="outline" onClick={() => void profile.refetch()}>Try again</Button>
        </div>
      ) : (
        <>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-2 text-sm">
            <dt className="text-on-surface-variant">Workspace</dt>
            <dd className="break-words">{user?.tenantName} · {user?.role}</dd>
            <dt className="text-on-surface-variant">Email</dt>
            <dd className="break-words">{profile.data.email ?? "No email"} · {profile.data.mailboxVerified ? "Verified" : "Unverified"}</dd>
          </dl>
          <p className="text-sm text-on-surface-variant">
            {profile.data.mailboxVerified ? "Contact your operator to change your email." :
              "Ask your operator to verify your email before you use it for password recovery."}
          </p>
          <form className="flex flex-col items-start gap-2" onSubmit={event => {
            event.preventDefault();
            void run("save", async () => {
              const parsed = UpdateProfileSchema.safeParse({ displayName: name });
              if (!parsed.success) return setMessage("invalid");
              setMessage(null);
              try {
                const saved = await updateDisplayName(parsed.data.displayName);
                await client.cancelQueries({ queryKey: key });
                client.setQueryData(key, saved);
                setDraft(null);
                setMessage("saved");
              } catch {
                setMessage("failed");
              }
            });
          }}>
            <Label htmlFor={id + "-name"}>Display name</Label>
            <Input id={id + "-name"} autoComplete="name" required maxLength={200} value={name} readOnly={busy}
              aria-invalid={message === "invalid"} onChange={event => { setDraft(event.target.value); setMessage(null); }} />
            <p className="text-sm text-on-surface-variant">People in your workspace see this name on shared work.</p>
            <PendingButton type="submit" pending={busy} pendingLabel="Saving…" disabled={!busy && name.trim() === profile.data.displayName}>Save name</PendingButton>
            {message === "saved" && <AuthMessage tone="success">Display name saved.</AuthMessage>}
            {message === "invalid" && <AuthMessage tone="error">Enter a name with 1 to 200 characters on one line.</AuthMessage>}
            {message === "failed" && <AuthMessage tone="error">Could not save your name. Try again.</AuthMessage>}
          </form>
        </>
      )}
    </section>
  );
}
