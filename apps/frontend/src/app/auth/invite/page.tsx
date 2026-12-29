"use client";

import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { InvitationPreview } from "@cogniplane/shared-types";
import { AuthFrame } from "@/components/auth/auth-frame";
import { AuthLink, AuthMessage, PendingButton, usePendingAction } from "@/components/auth/auth-ui";
import { InstallationWizard } from "@/components/auth/installation-wizard";
import { readLinkToken } from "@/components/auth/set-password-form";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAuth } from "@/lib/auth-context";
import { authHref, resolveDestination } from "@/lib/auth-destination";
import { fetchAuthConfig, localAuthMessage, previewInvitation } from "@/lib/local-auth-api";
import { queryKeys } from "@/lib/query-keys";

export default function InvitationPage() {
  const { user, isLoading, sessionUnavailable, retrySession, logout, completeLogin } = useAuth();
  const config = useQuery({ queryKey: queryKeys.auth.config(), queryFn: fetchAuthConfig });
  const captured = useRef<string | null | undefined>(undefined);
  const [secret, setSecret] = useState<string | null>();
  const [email, setEmail] = useState("");
  const [preview, setPreview] = useState<InvitationPreview>();
  const [accepted, setAccepted] = useState(false);
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState("");
  const { busy, run } = usePendingAction();
  useEffect(() => {
    if (captured.current === undefined) {
      captured.current = readLinkToken(window.location.hash);
      window.history.replaceState(null, "", window.location.pathname);
    }
    setSecret(captured.current);
  }, []);

  if (accepted) return <AuthFrame title="Invitation accepted">
    <p role="status">Opening your workspace…</p>
    <a className="underline" href={authHref("/login", preview?.destination ?? "/")}>Continue to sign-in</a>
  </AuthFrame>;
  if (isLoading || secret === undefined) return <AuthFrame title="Checking your session…"><p role="status">Please wait.</p></AuthFrame>;
  if (user) return <AuthFrame title="Switch accounts to join">
    <p className="mb-4 break-words">You are signed in as {user.email}. Sign out and reopen the original invitation to create a separate account.</p>
    <div className="flex items-center gap-4"><Button onClick={() => void logout()}>Sign out</Button><AuthLink href="/">Go to Home</AuthLink></div>
  </AuthFrame>;
  if (sessionUnavailable && secret) return <AuthFrame title="Could not check your session">
    <p role="alert">Check your connection. Your invitation is still here.</p>
    <Button disabled={busy} onClick={() => void run("retry", retrySession)}>Try again</Button>
  </AuthFrame>;
  if (!secret) return <AuthFrame title="Open the original link">
    <p role="alert" className="mb-4">Reopen the private invitation to try again. If you already joined, sign in.</p>
    <AuthLink href="/login">Go to sign-in</AuthLink>
  </AuthFrame>;
  if (preview && joining && !config.data) return <AuthFrame title="Checking sign-in methods">
    {config.isError ? <Button onClick={() => void config.refetch()}>Try again</Button> : <p role="status">Please wait.</p>}
  </AuthFrame>;
  if (preview && joining && config.data) return <InstallationWizard passkeys={config.data.passkeys}
    invitation={{ ...preview, email, secret, back: () => setJoining(false) }}
    onSignedIn={async token => {
      // The invitation is consumed. On a failed account lookup, let login
      // restore the session cookie and keep the original destination.
      setAccepted(true);
      const ok = await completeLogin(token);
      location.replace(ok ? resolveDestination(preview.destination) : authHref("/login", preview.destination));
      return ok;
    }} />;
  return (
    <AuthFrame title={preview ? "Join " + preview.tenantName : "Review your invitation"}>
      {preview ? (
        <div className="flex flex-col gap-4 text-sm">
          <p className="break-words">{email} will join as {preview.role === "admin" ? "an administrator with access to people and workspace settings" : "a member"}.</p>
          {preview.returning && <p>You will keep your account history. Previous roles, grants and connections will stay closed.</p>}
          <p>Set up a passkey or an authenticator and save your recovery codes to accept.</p>
          <Button onClick={() => setJoining(true)}>Accept and set up account</Button>
          <AuthLink href="/login">Go to sign-in</AuthLink>
        </div>
      ) : (
        <form className="flex flex-col gap-3" onSubmit={event => {
          event.preventDefault();
          void run("review", async () => {
            setError("");
            try { setPreview(await previewInvitation(secret, email)); }
            catch (e) { setError(localAuthMessage(e, "Could not check the invitation. Try again.")); }
          });
        }}>
          <Label htmlFor="invited-email">Invited email</Label>
          <Input id="invited-email" type="email" autoComplete="email" required readOnly={busy}
            value={email} onChange={event => setEmail(event.target.value)} />
          {error && <AuthMessage tone="error">{error}</AuthMessage>}
          <PendingButton type="submit" pending={busy} pendingLabel="Checking…">Review invitation</PendingButton>
          <AuthLink href="/login">Go to sign-in</AuthLink>
        </form>
      )}
    </AuthFrame>
  );
}
