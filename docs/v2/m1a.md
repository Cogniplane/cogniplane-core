# M1A — Essential identity and onboarding

[Plan](README.md) · [Work packages](backlog.md#m1a) · [Verification](verification.md#m1a)

**Exit condition.** On a fresh installation, a sole operator completes setup,
invites a colleague without SMTP and can later hand over shared work. The
colleague can sign in on a second device and return to the intended page.
The same installation also supports email delivery when configured.

## Startup and setup

The [startup checks](../../apps/backend/src/config.ts) now accept a core-only installation. See [A01 evidence](verification.md#a01-evidence).
The [browser and CLI](../architecture/local-accounts.md#first-setup) use
the same claim transaction under the application role. Only the operator
can run migrations and issue a setup code. See [A03 evidence](verification.md#a03-evidence).

| Capability | Absent at startup | When available |
|---|---|---|
| Core services | Retain required database, storage, secrets, origin and Redis checks. Report configuration errors to the operator. | Serve setup, accounts, administration and stored content. |
| SMTP | Use manual invitation delivery, in-app notices and operator-assisted recovery. Explain unavailable email functions. | Send through the existing outbox. Offer an administrative test email. |
| Model provider | Omit AI entry points. | Enable permitted model features when their other dependencies are ready. |
| Agent sandbox | Disable operations that require the sandbox. | Run only in a configured, permitted environment. |
| Application executor | Keep published results readable. Expose unavailable execution and delayed refreshes. | Admit runs on a separately configured executor, without requiring a model. |

Validate partial configurations and reject invalid enabled configurations.
Do not use the migration runner's relaxed checks to start the API. Check the
API, worker registration, background schedules, readiness, Compose and CLI
together. Missing execution capacity must not enqueue endless retries, fabricate
a publication or silently select a local executor.

1. After migrations, an unclaimed installation accepts a one-time operator
   setup secret at the browser wizard. Only an operator can obtain or rotate
   that secret. Never place it in a URL, logs or analytics.
2. The operator selects personal or organizational defaults, creates the first
   account, enrolls a strong method and saves recovery codes. Personal defaults
   create a one-member organization.
3. Commit the installation claim, organization, active owner membership and
   separate platform assignment together. Serialize competing browser and CLI
   claims. One succeeds. An interrupted attempt leaves no active partial owner.
4. Close public setup. Show Home with a dismissible checklist for mail, a model,
   invitations and other available features. Show teams and dataset setup only
   when those actions exist. A later organization uses an explicit platform
   operation and its own owner, never a repeat of first setup.

## Account and membership

The [account decision](../adr/0003-v2-accounts.md) and
[current implementation](../architecture/local-accounts.md) describe the
shared account, [invitations](../architecture/local-accounts.md#invitations)
and [handover](../architecture/local-accounts.md#handover-and-archive).

| Record | Durable facts and constraints |
|---|---|
| User and profile | Stable user ID, display name and current email claim. Keep the original ID in history. Normalize email consistently for lookup and uniqueness. |
| Account | One home organization, lifecycle state, security version and recovery requirements. Keep credentials in method-specific records. |
| Membership | At most one current organization relationship for an account, matching its home organization. Store role and grant time. Separate platform assignments. |
| Email claim | One current holder per installation. Record proof level and time. Archive retains the claim until explicit release. |
| Invitation | Organization, normalized address, issuer, proposed assignments, destination, delivery state, expiry, revision and redemption status. No membership before acceptance. |
| Sign-in session | Bind sign-in methods, account version and refresh family. Preserve current revocation semantics. Device history and individual device controls arrive in M2.5. |

A method proves identity. It cannot create a second organization relationship
or silently merge accounts by email. A change of address requires fresh proof,
proof of the new address and a unique claim in the same transaction. Notify
the old address when possible. With no way to verify a new address, keep the
old claim until operator-assisted verification. Preserve historical attribution.

## Invitation and account activation

- The issuer chooses one address, intended role and optional internal destination.
  Check authority on issue and again on acceptance. No invitation directly
  creates an owner. Use a separate, verified transfer or promotion.
- Keep one live invitation per organization and address. A reissue, edit or
  resend invalidates the previous secret. Track delivery separately from
  acceptance. A mail retry must not create another account or invitation.
- Use an expiring, single-use secret. Store only its digest in the invitation.
  With SMTP, deliver directly to the intended address. Without SMTP, show the
  issuer a copy-once link after fresh verification. Explain that the issuer
  must deliver it privately. Possession of a manually delivered link does
  **not** establish mailbox ownership. Record operator attestation separately.
  Never use an unverified mailbox for passwordless login or recovery.
- Before proof, show only the information needed to continue. The recipient
  reviews the intended organization and role, enrolls a permitted method and
  accepts. A signed-in person with a different identity must explicitly switch
  accounts. Never attach the invitation to the current session by default.
- Lock and recheck the invitation revision, expiry, issuer, address claim,
  organization status and assignments. Consume the invitation and create
  the account, membership and audit record atomically. Concurrent redemption
  creates one identity. A competing claim from another organization cannot
  move an account or reveal the other organization's name. Allow a safe login
  retry if session delivery fails after commit.
- Show pending, expired, revoked and accepted invitations. Revoke or reissue
  from People. Reserve team and resource assignments for their M2 workflows.
  An invitation destination conveys no access by itself.

## Sign-in and recovery

A4 implements [sign-in and profile](../architecture/local-accounts.md#sign-in-and-profile)
and [returning to a link](../architecture/frontend.md#returning-to-a-link).
See [A04 evidence](verification.md#a04-evidence). A5 adds invitation redemption.

Use the current [session flow](../architecture/auth.md) and [local
methods](../architecture/local-accounts.md). Offer a passkey immediately
when available and email-first entry otherwise. Password and passkey enrollment
are alternatives where policy permits. Keep authenticator MFA, one-time recovery
codes, throttling, request origin checks, refresh rotation and step-up.
The authenticator supplies a second factor. Email codes come in M2.5 and
cannot substitute for strong verification.

- One-organization installations can display the configured name and logo.
  A known organization URL may use its branding. Generic entry must not reveal
  registration or organization membership from an email probe.
- Privileged accounts enroll a qualifying passkey or password plus authenticator
  before gaining authority. Prevent removal of the last usable required method.
  Recovery codes require reenrollment. Preserve operator recovery with audit,
  notification and session revocation. A mailbox alone cannot recover privilege.
- Preserve a validated internal destination across middleware, sign-in,
  enrollment, MFA and account activation. Recheck access at the destination.
  Reject external targets and authentication loops. If unavailable, show a
  safe explanation, offer a request only when allowed and provide Home.
  Login without a destination goes to Home. Continue to support chat links.
- Offer profile, methods, recovery codes and sign out everywhere. Preserve
  existing controls for scheduled jobs, tool contexts and personal connections
  on an account security change. A temporary service outage must not masquerade
  as a revoked account.

## People and departure

| Transition | Immediate result | Later action |
|---|---|---|
| Active → Suspended | End sessions and block new work immediately. Retain assignments, invalidate outstanding proofs and pause personal jobs. | Reactivate after review. Require fresh sign-in. Recheck paused work and connections separately. |
| Active or suspended → Archived | Record the handover, revoke access, remove assignments and retire usable methods. Keep attribution and the address claim. | Reinstatement requires a new proof and explicit grants. Erasure is a separate retention process. |
| Archived → Active | Reuse the same ID only for the same verified person. Reenroll methods and create a reviewed membership in the original organization. | Restore no old privilege, invitation, connection, job or session automatically. |
| Archived → Address released | Preserve the historical ID. Remove the claim in an audited operation after checking outstanding links and delivery. | Another person gets a fresh ID. Reinstatement of the original person requires a new verified address. |

Before planned archive show projects, datasets, applications, schedules,
connections, pending reviews and privileged assignments. Name the successor
for each last responsibility. Require an active, eligible successor and recheck
under lock when committing. Replace or cancel decisions that can no longer
be made. Transfer operational responsibility without transferring personal
credentials. Preserve an application's approved mandate. If it would lose a
required connection, identify it as blocked until replaced.

Keep at least one active, recoverable owner. Require strong proof, notices
and independent review when available for ownership changes. A compromise
must permit immediate containment even for a sole owner. Use operator recovery
to restore control, never keep a compromised session alive for continuity.
For an unplanned departure, record orphaned work for explicit recovery.
Track platform responsibilities separately so no archived or suspended account
continues to operate the installation.

## Proposed interfaces

These are operation contracts for planning. Final paths and Zod names belong
in the implementation and generated route reference.

| Operation | Inputs | Result or conflict |
|---|---|---|
| Read setup state and claim installation | Setup proof, organization defaults, first identity and enrollment proof | One completed claim or already initialized. Public state contains no account directory. |
| Issue, list, reissue or revoke invitation | Address, proposed role, destination, expected revision for changes | Delivery receipt or manual link once. Conflict on outdated revision. |
| Accept invitation | Single-use proof, enrollment and acceptance | Membership and sign-in continuation, or generic unusable invitation. |
| Preview departure and apply lifecycle change | User, transition, reviewed version, successor choices and fresh proof | Effects and audit reference. Changed responsibilities require a new preview. Suspension remains immediate. |
| Read and update account | Profile or method change and required proof | Updated profile, method list and session consequences. |

Extend [tenant administration](../../apps/backend/src/routes/tenant-local-members.ts),
[session handling](../../apps/backend/src/routes/auth-session.ts) and the
[removal transaction](../../apps/backend/src/services/tenant-member-removal.ts).
Route both setup and login through a single destination resolver shared by
[middleware](../../apps/frontend/src/middleware.ts), [login](../../apps/frontend/src/app/login/page.tsx)
and [account setup](../../apps/frontend/src/components/auth/set-password-form.tsx).
