"use client";

import type { InvitationPreview, InstallationChallenge, InstallationRecovery, InstallationStart } from "@cogniplane/shared-types";
import { Building2, Check, UserRound } from "lucide-react";
import Image from "next/image";
import { useEffect, useRef, useState, type FormEvent } from "react";

import {
  claimInstallation, confirmInstallationCode, localAuthErrorCode, localAuthMessage,
  registerInstallationPasskey, startInvitation, startInstallation, verifyInstallation
} from "../../lib/local-auth-api";
import { authHref } from "../../lib/auth-destination";
import { passkeysSupported } from "../../lib/passkey-browser";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { AuthDisclosure, AuthMessage, NewPasswordInput, PendingButton, focusIfOwned, usePendingAction } from "./auth-ui";
import { RecoveryCodesPanel } from "./recovery-codes-panel";
import { TotpQr } from "./totp-qr";

const installationSteps = ["Verify installation", "Create workspace", "Secure account", "Save recovery codes"];
const choices = [
  { mode: "personal", title: "Just me", description: "Start with your own work. Add people later.", Icon: UserRound },
  { mode: "organization", title: "My organization", description: "Start with onboarding for colleagues.", Icon: Building2 }
] as const;

function SetupRail({ step, invited }: { step: number; invited: boolean }) {
  const steps = invited ? ["Review invitation", "Secure account", "Save recovery codes"] : installationSteps;
  return (
    <aside className="flex flex-col justify-between gap-5 bg-[#0f172a] p-5 text-white md:gap-10 md:p-8">
      <div className="flex items-center gap-3 font-heading font-semibold">
        <Image src="/brand/cogniplane.svg" width={32} height={32} alt="" priority />
        Cogniplane
      </div>
      <div>
        <p className="mb-5 hidden font-heading text-xl font-semibold md:block">{invited ? "Join your workspace" : "Set up Cogniplane"}</p>
        <p className="text-sm md:hidden">Step {step + 1} of {steps.length} · {steps[step]}</p>
        <ol className="hidden flex-col gap-4 text-sm md:flex" aria-label="Setup progress">
          {steps.map((label, i) => (
            <li key={label} aria-current={step === i ? "step" : undefined} className={`flex items-center gap-2.5 ${i === step ? "font-semibold" : "text-slate-300"}`}>
              <span className={`grid size-6 shrink-0 place-items-center rounded-full border text-xs ${i <= step ? "border-teal-200 bg-teal-200 text-slate-950" : "border-slate-500"}`}>
                {i < step ? <Check aria-label="Complete" size={15} /> : i + 1}
              </span>
              <span>{label}</span>
            </li>
          ))}
        </ol>
      </div>
      <svg className="hidden w-full md:block" viewBox="0 0 300 185" aria-hidden="true" fill="none">
        <defs>
          <pattern id="dots" width="13" height="13" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r="1" fill="#81bbb9" opacity=".5" /></pattern>
          <linearGradient id="plane" x2="1" y2="1"><stop stopColor="#73e1d5" /><stop offset="1" stopColor="#289192" /></linearGradient>
        </defs>
        <rect width="300" height="185" fill="url(#dots)" />
        {[75, 45, 15].map((y, i) => (
          <g key={y} transform={`translate(0 ${y})`} stroke="#97e7da" strokeWidth="1.3">
            <path d="M45 47 150 0l105 47-105 47z" fill={["#183950", "#205465", "url(#plane)"][i]} />
            <path d="M45 47v7l105 47 105-47v-7L150 94z" fill="#158386" />
          </g>
        ))}
        <path d="m106 62 44-19 44 19-44 20z" stroke="white" strokeWidth="1.6" />
        <path d="m129 62 21-9 21 9-21 9z" fill="white" />
      </svg>
    </aside>
  );
}

export function InstallationWizard({ passkeys, onSignedIn, invitation }: {
  invitation?: InvitationPreview & { email: string; secret: string; back: () => void };
  passkeys: boolean;
  onSignedIn: (accessToken: string) => Promise<boolean>;
}) {
  const [step, setStep] = useState(invitation ? 2 : 0);
  const [secret, setSecret] = useState("");
  const [mode, setMode] = useState<InstallationStart["mode"]>("personal");
  const [workspace, setWorkspace] = useState("");
  const [email, setEmail] = useState(invitation?.email ?? "");
  const [name, setName] = useState(invitation?.displayName ?? "");
  const [method, setMethod] = useState<InstallationStart["method"]>(() => passkeys && passkeysSupported() ? "passkey" : "totp");
  const [challenge, setChallenge] = useState<InstallationChallenge | null>(null);
  const [recovery, setRecovery] = useState<InstallationRecovery | null>(null);
  const [error, setError] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const { busy, run } = usePendingAction();

  useEffect(() => { focusIfOwned(heading.current); }, [step, challenge]);

  const restart = (code?: string) => {
    setSecret("");
    setChallenge(null);
    setRecovery(null);
    if (invitation) setStep(code === "link_invalid" || code === "account_state_conflict" ? -1 : 2);
    else setStep(0);
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void run("continue", async () => {
      setError("");
      try {
        if (step === 0) {
          if (!/^[A-Za-z0-9_-]{43}$/.test(secret.trim())) {
            setError("Enter the complete setup code from the installation terminal.");
            return;
          }
          await verifyInstallation(secret.trim());
          setStep(1);
        } else if (step === 1) {
          if (!workspace.trim()) return setError("Enter a workspace name.");
          setStep(2);
        } else if (!challenge) {
          const password = String(fields.get("password"));
          if (password !== fields.get("repeat")) return setError("The passwords do not match.");
          const result = invitation ? await startInvitation({
            setupSecret: invitation.secret, email, ownerName: name.trim() || null, method, password
          }) : await startInstallation({
            setupSecret: secret.trim(), mode, tenantName: workspace.trim(), ownerEmail: email.trim(),
            ownerName: name.trim() || null, method, password
          });
          setChallenge(result);
        } else {
          const result = challenge.method === "totp"
            ? await confirmInstallationCode(challenge.enrollmentToken, String(fields.get("code")))
            : await registerInstallationPasskey(challenge.enrollmentToken, challenge.options);
          setRecovery(result);
          setChallenge(null);
          setSecret("");
          setStep(3);
        }
      } catch (caught) {
        const code = localAuthErrorCode(caught);
        if (code === "setup_invalid" || code === "link_invalid" || code === "account_state_conflict") restart(code);
        setError(localAuthMessage(caught, "Could not continue. Check your details and try again."));
      }
    });
  };

  const finish = async () => {
    if (!recovery) return;
    setError("");
    try {
      const session = await claimInstallation(recovery.claimToken);
      if (!await onSignedIn(session.accessToken)) setError("Setup is complete. Reload the page to sign in.");
    } catch (caught) {
      const code = localAuthErrorCode(caught);
      if (code === "setup_invalid" || code === "email_in_use" || code === "passkey_exists" || code === "link_invalid" || code === "account_state_conflict") restart(code);
      // A network failure can occur after the server committed the account.
      const uncertain = "Keep your saved codes. Reload the page to check whether setup finished. If you see sign-in, use your new credentials.";
      setError(code === "network_error" || code === "setup_unavailable" ? uncertain : localAuthMessage(caught, uncertain));
    }
  };

  if (step === -1 && invitation) return (
    <main className="mx-auto flex min-h-svh max-w-md flex-col justify-center gap-4 px-6">
      <h1 className="text-2xl font-semibold">Could not finish joining</h1>
      <p role="alert">Sign in if you already joined. Otherwise, ask your administrator to check the account and send a new invitation.</p>
      <a className="underline" href={authHref("/login", invitation.destination)}>Go to sign-in</a>
    </main>
  );

  const title = challenge ? (challenge.method === "totp" ? "Set up your authenticator" : "Create your passkey")
    : ["Verify this installation", "Create your workspace", "Secure your account", "One last step"][step];

  return (
    <main className="grid min-h-svh place-items-center bg-background px-3 py-5 text-on-surface sm:p-8">
      <div data-auth-scope="" className="grid w-full max-w-4xl overflow-hidden rounded-2xl border border-outline-variant bg-surface-container-lowest md:grid-cols-[19rem_minmax(0,1fr)]">
        <SetupRail invited={!!invitation} step={invitation ? step - 1 : step} />
        <section className="flex min-w-0 flex-col justify-center gap-5 p-5 text-sm sm:p-10">
          <h1 ref={heading} tabIndex={-1} className="font-heading text-2xl font-semibold tracking-tight outline-none">{title}</h1>
          {recovery ? (
            <RecoveryCodesPanel codes={recovery.recoveryCodes} onDone={finish} />
          ) : (
            <form key={challenge?.method ?? step} onSubmit={submit} method="post" className="flex min-w-0 flex-col gap-4">
              {step === 0 && <>
                <p className="text-on-surface-variant">Use the one-time code from your installation terminal to create the first workspace.</p>
                <Label htmlFor="setup-code">Setup code</Label>
                <Input id="setup-code" required type="password" autoComplete="off" spellCheck={false} value={secret} onChange={e => setSecret(e.target.value)} readOnly={busy} />
                <AuthDisclosure summary="Where do I get a code?">
                  <p className="mt-2">Run <code>auth:setup-code</code> in a private operator terminal. Each code expires after 30 minutes and replaces the previous one.</p>
                </AuthDisclosure>
              </>}
              {step === 1 && <>
                <fieldset className="space-y-2">
                  <legend className="mb-1 font-medium">Who will use this workspace?</legend>
                  {choices.map(({ mode: value, title: label, description, Icon }) => (
                    <label key={value} className={`flex cursor-pointer items-center gap-3 rounded-lg border p-3 ${mode === value ? "border-brand bg-brand-surface" : "border-outline-variant"}`}>
                      <Icon className="size-5 shrink-0 text-brand-strong" aria-hidden />
                      <span className="flex-1"><strong className="block font-medium">{label}</strong><span className="text-on-surface-variant">{description}</span></span>
                      <input type="radio" name="mode" checked={value === mode} onChange={() => setMode(value)} className="accent-brand" />
                    </label>
                  ))}
                </fieldset>
                <Label htmlFor="workspace">Workspace name</Label>
                <Input id="workspace" value={workspace} onChange={e => setWorkspace(e.target.value)} maxLength={200} required />
              </>}
              {step === 2 && !challenge && <>
                <p className="break-words text-on-surface-variant">{invitation
                  ? `You are joining ${invitation.tenantName} as ${invitation.role === "admin" ? "an administrator" : "a member"}. Save your recovery codes to finish joining.`
                  : `You will own ${workspace} and manage this installation. Both roles require strong sign-in.`}</p>
                <div className="grid gap-2">
                  <Label htmlFor="name">Your name (optional)</Label>
                  <Input id="name" autoComplete="name" maxLength={200} value={name} onChange={e => setName(e.target.value)} readOnly={busy} />
                  <Label htmlFor="email">Email</Label>
                  <Input type="email" id="email" autoComplete="username" maxLength={254} required value={email} onChange={e => setEmail(e.target.value)} readOnly={busy || !!invitation} />
                </div>
                {passkeys && passkeysSupported() && (
                  <fieldset className="flex flex-wrap gap-4">
                    <legend className="mb-2 font-medium">Sign-in method</legend>
                    <label><input type="radio" name="method" checked={method === "passkey"} disabled={busy} onChange={() => setMethod("passkey")} /> Passkey</label>
                    <label><input type="radio" name="method" checked={method === "totp"} disabled={busy} onChange={() => setMethod("totp")} /> Password and authenticator</label>
                  </fieldset>
                )}
                <div className="grid gap-2">
                  <Label htmlFor="password">{method === "passkey" ? "Recovery password" : "New password"}</Label>
                  <p className="text-xs text-on-surface-variant">{method === "passkey" && "Use this with a recovery code if you lose your passkey. "}Use 15 to 128 characters.</p>
                  <NewPasswordInput id="password" name="password" autoComplete="new-password" required revealLabel="Show password" readOnly={busy} />
                  <Label htmlFor="repeat">Repeat password</Label>
                  <NewPasswordInput id="repeat" name="repeat" autoComplete="new-password" required revealLabel="Show repeated password" readOnly={busy} />
                </div>
              </>}
              {challenge?.method === "totp" && <>
                <p>Scan this QR code with an authenticator app. Enter the six-digit code it shows.</p>
                <TotpQr uri={challenge.otpauthUri} />
                <AuthDisclosure summary="Cannot scan? Type this key">
                  <code className="mt-3 block select-text break-all">{challenge.secret}</code>
                </AuthDisclosure>
                <Label htmlFor="code">Code from the app</Label>
                <Input id="code" name="code" autoComplete="one-time-code" inputMode="numeric" required pattern="[0-9]{6}" maxLength={6} readOnly={busy} />
              </>}
              {challenge?.method === "passkey" && <p className="break-words">Use your device lock for {email}. You can sign in with this passkey on your next visit.</p>}
              <PendingButton type="submit" pending={busy} pendingLabel="Checking…">
                {challenge?.method === "passkey" ? "Create passkey" : "Continue"}
              </PendingButton>
              {step > 0 && <Button type="button" disabled={busy} variant="ghost" onClick={() => {
                setError("");
                if (challenge) setChallenge(null);
                else if (invitation) invitation.back();
                else setStep(step - 1);
              }}>Back</Button>}
            </form>
          )}
          {error && <AuthMessage tone="error">{error}</AuthMessage>}
          {invitation && error && <a className="underline" href={authHref("/login", invitation.destination)}>Go to sign-in</a>}
        </section>
      </div>
    </main>
  );
}
