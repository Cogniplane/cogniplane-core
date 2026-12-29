"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { NextStepResponse } from "@cogniplane/shared-types";

import { Fingerprint } from "lucide-react";
import { authHref } from "../../lib/auth-destination";
import { isNextStep, localAuthMessage } from "../../lib/local-auth-api";
import { passkeysSupported } from "../../lib/passkey-browser";
import { AuthFrame } from "./auth-frame";
import { WorkspaceLoadFailure } from "./workspace-load-failure";
import { authFlowActions, type AuthFlowActions } from "./auth-flow-actions";
import { SignInSteps } from "./sign-in-steps";
import { AuthLink, AuthMessage, PendingButton, focusIfOwned, pendingFieldProps, usePendingAction } from "./auth-ui";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

function SignInForm({
  actions,
  onWorkspaceFailure,
  onSignedIn,
  passkeys,
  passwordRecovery,
  destination
}: {
  destination: string;
  actions: AuthFlowActions;
  onWorkspaceFailure: () => void;
  onSignedIn: (accessToken: string) => Promise<boolean>;
  passkeys: boolean;
  passwordRecovery: boolean;
}) {
  const emailId = useId();
  const passwordId = useId();
  const passwordInput = useRef<HTMLInputElement>(null);
  const [enterPassword, setEnterPassword] = useState(false);
  const passkeyErrorId = useId();
  const passwordErrorId = useId();
  const emailInput = useRef<HTMLInputElement>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const { pending, busy, run } = usePendingAction<"password" | "passkey">();
  // Each sign-in action owns its error, so the message sits by the control that failed.
  const [error, setError] = useState<{ source: "password" | "passkey"; message: string } | null>(null);
  const [nextStep, setNextStep] = useState<NextStepResponse | null>(null);
  const canUsePasskey = passkeys && passkeysSupported();

  // Start again returns here with the email kept and the password cleared.
  const restarted = useRef(false);
  useEffect(() => {
    if (nextStep === null && restarted.current) {
      restarted.current = false;
      focusIfOwned(emailInput.current);
    }
    if (!nextStep && enterPassword) focusIfOwned(passwordInput.current);
  }, [nextStep, enterPassword]);

  const finish = async (accessToken: string) => {
    if (!(await onSignedIn(accessToken))) onWorkspaceFailure();
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!enterPassword) {
      setError(null);
      setEnterPassword(true);
      return;
    }
    void run("password", async () => {
      setError(null);
      try {
        const result = await actions.signInWithPassword(email, password);
        if (isNextStep(result)) {
          setPassword("");
          setNextStep(result);
        } else {
          await finish(result.accessToken);
        }
      } catch (caught) {
        setError({ source: "password", message: localAuthMessage(caught, "Sign-in is unavailable right now.") });
      }
    });
  };

  // Passwordless: the browser offers the passkeys it has for this site, so no
  // email is needed and the page reveals nothing about any account.
  const signInWithPasskeyNow = () => {
    void run("passkey", async () => {
      setError(null);
      try {
        await finish((await actions.signInWithPasskey()).accessToken);
      } catch (caught) {
        setError({ source: "passkey", message: localAuthMessage(caught, "Sign-in with a passkey is unavailable right now.") });
      }
    });
  };

  if (nextStep) {
    return <SignInSteps actions={actions} first={nextStep} passkeys={passkeys} onSession={finish} onRestart={() => { restarted.current = true; setEnterPassword(false); setError(null); setNextStep(null); }} />;
  }

  const fieldsWait = pending === "password";
  const otherWaits = pending === "passkey";
  return (
    <form onSubmit={submit} className="flex flex-col gap-3" aria-label="Sign in with email and password">
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between">
          <Label htmlFor={emailId}>Email</Label>
          {enterPassword && <button type="button" className="text-sm font-medium text-brand-strong underline underline-offset-4" disabled={busy} onClick={() => {
            restarted.current = true;
            setEnterPassword(false);
            setPassword("");
            setError(null);
          }}>Change email</button>}
        </div>
        <Input ref={emailInput} id={emailId} type="email" autoComplete="username" required maxLength={320}
          disabled={otherWaits} readOnly={enterPassword || fieldsWait} value={email} onChange={e => { if (!busy && !enterPassword) setEmail(e.target.value); }} />
      </div>
      {enterPassword ? <>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={passwordId}>Password</Label>
          <Input ref={passwordInput} id={passwordId} type="password" autoComplete="current-password" required disabled={otherWaits} {...pendingFieldProps(fieldsWait)} value={password} onChange={(e) => { if (!busy) setPassword(e.target.value); }} />
        </div>
        <PendingButton type="submit" pending={pending === "password"} pendingLabel="Signing in…" disabled={otherWaits} className="w-full" aria-describedby={error?.source === "password" ? passwordErrorId : undefined}>
          Sign in
        </PendingButton>
        {error?.source === "password" ? <AuthMessage id={passwordErrorId} tone="error">{error.message}</AuthMessage> : null}
      </> : (
        <PendingButton type="submit" pending={false} pendingLabel="Continuing…" disabled={busy}>Continue</PendingButton>
      )}
      {canUsePasskey ? (
        <>
          <PendingButton
            type="button"
            variant="outline"
            className="w-full"
            pending={pending === "passkey"}
            pendingLabel="Waiting for the passkey…"
            disabled={pending === "password"}
            aria-describedby={error?.source === "passkey" ? passkeyErrorId : undefined}
            onClick={signInWithPasskeyNow}
          >
            <Fingerprint aria-hidden="true" />Sign in with a passkey
          </PendingButton>
          {pending === "passkey" ? <AuthMessage tone="note">Follow the passkey prompt from your browser.</AuthMessage> : null}
          {error?.source === "passkey" ? <AuthMessage tone="error" id={passkeyErrorId}>{error.message}</AuthMessage> : null}
        </>
      ) : null}
      {passwordRecovery ? (
        <AuthLink href={authHref("/auth/forgot-password", destination)}>Forgot your password?</AuthLink>
      ) : (
        <p className="text-xs text-on-surface-variant">Forgot your password? Ask your administrator for a reset link.</p>
      )}
    </form>
  );
}

export function LoginView({ destination = "/", config, configError, onConfigRetry, onSignedIn, onReload = () => window.location.reload(), actions = authFlowActions }: {
  destination?: string;
  config: Awaited<ReturnType<AuthFlowActions["fetchAuthConfig"]>> | null;
  configError: boolean;
  onConfigRetry: () => unknown;
  onSignedIn: (accessToken: string) => Promise<boolean>;
  onReload?: () => void;
  actions?: AuthFlowActions;
}) {
  const [workspaceFailed, setWorkspaceFailed] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const retry = usePendingAction<"config">();
  // Try again keeps focus while the options load again. When they load, the
  // button leaves, so the title takes focus.
  const awaitingRetry = useRef(false);
  useEffect(() => {
    if (awaitingRetry.current && config) {
      awaitingRetry.current = false;
      focusIfOwned(heading.current);
    }
  }, [config]);
  const showConfigError = configError || (retry.busy && !config);

  if (workspaceFailed) return <WorkspaceLoadFailure onReload={onReload} />;

  return (
    <AuthFrame title="Sign in to your workspace" headingRef={heading}>
        {showConfigError ? (
          <div className="flex flex-col gap-3">
            <AuthMessage tone="error">The sign-in options could not load.</AuthMessage>
            <PendingButton
              variant="outline"
              pending={retry.busy}
              pendingLabel="Trying again…"
              onClick={() => void retry.run("config", async () => {
                awaitingRetry.current = true;
                // A failed retry shows through configError; the button keeps focus.
                try { await onConfigRetry(); } catch { /* the error state stays visible */ }
              })}
            >
              Try again
            </PendingButton>
          </div>
        ) : null}

        {!config && !showConfigError ? <AuthMessage tone="progress">Loading sign-in…</AuthMessage> : null}

        {config?.mode === "dev-headers" ? (
          <>
            <AuthMessage tone="note">Development mode has no sign-in: the request headers name the user.</AuthMessage>
            <AuthLink href="/">Open the workspace</AuthLink>
          </>
        ) : null}

        {config?.mode === "jwt" ? (
          <SignInForm destination={destination} onWorkspaceFailure={() => setWorkspaceFailed(true)} actions={actions} onSignedIn={onSignedIn} passkeys={config.passkeys} passwordRecovery={config.passwordRecovery} />
        ) : null}
    </AuthFrame>
  );
}
