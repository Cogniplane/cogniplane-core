# Local accounts

Scope: the accounts that people sign in with, passwords, revocation,
serialization of account changes, second factors, passkeys and operator
commands. Modes, tokens and roles are in [auth](auth.md).

Use [first setup](#first-setup) once per installation. Managers invite other
people in Admin > People (`routes/tenant-local-members.ts`).

## First setup

Run migrations first. Use `AUTH_MODE=jwt` and a private operator terminal.
Use HTTPS outside local development. Keep secrets out of URLs, command lines,
logs and terminal recordings. Disable request and response body capture
on authentication routes.

1. With `MIGRATION_DATABASE_URL` set in the operator shell, run
   `pnpm --filter @cogniplane/backend auth:setup-code`. The code expires
   in 30 minutes. Running the command again cancels all unfinished attempts.
2. Open `/login` and enter the code. Choose **Just me** or **My organization**.
   Both create an organization with one owner and require MFA for administrators.
   Personal setup puts projects first on Home. Organization setup puts People first.
3. Enter the owner's details. Use a password and an authenticator app, or
   register a passkey when available. With a passkey, keep the recovery
   password for use with a recovery code. The owner's email starts as
   `operator_attested`. Email recovery requires [mailbox proof](#email-claims).
4. Save all ten recovery codes in a secure place and confirm. Home opens
   after the transaction commits. The owner can dismiss the setup checklist.

For terminal setup, replace steps 2–4 with the following command. Use the
backend's JWT configuration and `DATABASE_URL` for the application role.
The command needs no migration credentials.

```sh
pnpm --filter @cogniplane/backend auth:bootstrap \
  --tenant-name Acme --owner-email owner@example.test
```

Enter the operator code, workspace type and password when prompted. Add the
key to an authenticator app, enter a current code, save the recovery codes
and type `SAVED`. Sign in at `/login`. The CLI creates no browser session.

[InstallationSetup](../../apps/backend/src/services/auth/installation-setup.ts)
keeps unfinished enrollment in encrypted tokens for up to ten minutes.
If interrupted, restart with a valid operator code. Discard any unused
authenticator entry, passkey and recovery codes from that attempt. If the
final response is lost, reload `/login`. When sign-in appears, try the
saved credentials. Use [owner recovery](#operator-commands) if needed.

[Migration 120](../../apps/backend/db/migrations/120_first_setup.sql) stores
only the operator code digest. A conditional update serializes claims and
code rotation. The transaction creates the tenant, owner, email claim,
membership, credentials, recovery code hashes and audit event. A deferred
trigger checks the owner and grants the separate platform assignment.
An incomplete transaction rolls back. Deleting a tenant never reopens setup.
The migration closes setup on databases with existing accounts, non-seed
tenants or tenant deletion receipts. It grants no platform role retroactively.

## Accounts and methods

[Migration 119](../../apps/backend/db/migrations/119_accounts.sql) renames
`local_identities` to `accounts` in place. The stable user ID identifies one
account with one home tenant. The existing membership foreign key still
requires both IDs to match. The membership row carries the role and its
creation time. A password, passkeys, an authenticator and recovery codes
remain in separate tables that reference the same account. No method can
grant membership. Enabling a disabled account with a passkey alone returns
it to active status. A member cannot remove the last sign-in method.
Before a manager resets all factors on a passkey-only active account,
the member must set a password.

`installation_assignments` records platform administrator assignments.
Only the operator role can access the table directly. First setup assigns
`platform_admin` once.
Tenant roles and request admission ignore platform assignments.

## Invitations

In Admin > People, choose **Invite person**. Enter the address, an optional
name and an optional workspace path. An admin can invite members. An owner
can also invite admins. Verify the action. **Reissue** replaces the previous
link, including when editing an address or role. **Revoke** ends the offer.
People shows open invitations, including expired links that you can reissue.
**Invitation history** includes accepted and revoked invitations and expired
links replaced by a new offer. Search applies to the selected list and to
archived accounts. Each list shows up to 25 results per page.
Status and delivery are separate. If SMTP is off, copy the link once and
deliver it privately after checking the recipient.

An invitation expires after 72 hours. The recipient opens the original link,
enters the invited address and checks the organization and role. If a session
is open, sign out first and reopen the original link. Enroll a passkey and
recovery password or a password and authenticator. Save the recovery codes.
If the last response is lost, try signing in with the new credentials.

[Migration 122](../../apps/backend/db/migrations/122_invitations.sql) stores
a digest and a revision. [Invitations](../../apps/backend/src/services/auth/invitations.ts)
checks the issuer on issue and redemption. A change in issuer role or security
version retires the offer. Acceptance locks the offer, reserves the normalized
address and writes the account, methods, membership and audit event together.
A competing claim never joins a second organization. A destination passes
through the [same resolver](../../packages/shared-types/src/auth-destination.ts)
as sign-in. The destination still checks access. Earlier pending accounts
keep their existing setup flow.

## Handover and archive

Use **Suspend account** for immediate containment. The account keeps its
assignments. Its sessions and outstanding links stop working. Jobs pause.
After **Reactivate account**, the person signs in again and reviews paused
jobs and connections separately.

Use **Archive account** for a planned departure. Check assignments, scheduled
work, connections, reviews and invitations. Each project shows the strongest
direct or team assignment. Changing a live share requires a new preview,
even when another grant gives the same role. The preview also lists saved
results the member can still read after a mandate stops delivery.
Choose an active successor for
each last project or dataset owner and each application maintainer. Only an
organization owner can transfer a last restricted dataset assignment.
An application needs an admin or owner who can read the restricted inputs
of all releases and the current output. Select dataset successors first.
If no eligible maintainer appears, ask the data owner for a separate grant. The [handover](../../apps/backend/src/services/departure.ts)
rechecks the revision and choices under lock. If they changed, open the
review again. The application keeps its creator, mandate and schedule.

The preview includes approved reports, pending publication reviews, handovers, CSV upload
coverage and decisions that need a new review. A change to the approved
revision or a new decision on a pending review invalidates the preview. To hand a report to a member, make an offer
and wait for acceptance before archiving the former maintainer. The direct
archive assignment is limited to eligible managers. Removing a submitter
alone does not end the mandate. Removing an approver or named reader requires
a new review for future delivery. See [report recovery](applications.md#report-continuity-and-recovery).

Current proxy ingestion requires organization credentials. Personal passwords,
passkeys, tokens and connections never transfer.

Archive retires methods and current grants, cancels outstanding decisions
and invalidates older sessions. The archive transaction deletes stored GitHub,
Notion and Microsoft credentials and records the disconnects. A return
request also clears any of these credentials left by an older archive.
Scheduled jobs stay paused. Check external revocation at each provider. The API also accepts
`{"emergency":true}` for unplanned archive when only projects need recovery.
It records their IDs. Assign owners in Admin > Project owners.
If an application or dataset still needs a successor, suspend first.

[Migration 123](../../apps/backend/db/migrations/123_departure.sql) separates
application responsibility from authorship. The tenant can check whether a
member has a platform assignment during review. Archiving ends that assignment.
Ordinary role changes grant no installation privileges.

### Change ownership

An owner uses **Change role** on an active account with a second factor and
unused recovery codes. Confirm with a passkey or authenticator. If another
active owner exists, a different owner must confirm the same promotion within
24 hours. Both account versions must still match. With only one owner the
promotion takes effect immediately.

To leave, open your own People entry and choose **Request to step down**.
A different owner with a second factor and recovery codes must open your
entry and **Approve step-down**. You become a member. A manager can now
review the handover and archive the account. Ownership decisions are audited
and use the configured owner notices. For a compromised owner, use
[operator recovery](#operator-commands) immediately, including for a sole owner.

### Invite a person back

An owner selects **Invite back** on the archived account. Check that the
account ID and organization match the original person. The owner receives
no link. An operator must independently verify the person's identity and
the requested destination address. Use a private terminal with the operator
database and the invitation ID and revision shown in People.

```sh
pnpm --filter @cogniplane/backend auth:return \
  --tenant-id "$TENANT_ID" --user-id "$USER_ID" --email "$CURRENT_EMAIL" \
  --invitation "$INVITATION_ID" --revision "$REVISION" --confirm same-person
```

With SMTP the operator queues a new link to the address. Otherwise give
the printed link directly to the verified person. **Restart return** cancels
the old link and requires a new check. The person enrolls fresh methods and
returns under the original ID as a member. Grant any additional access
explicitly. An ordinary invitation can never restore an archived identity.

## Sign-in and profile

At `/login`, choose a passkey on a supported browser or enter an email.
**Continue** opens the password field locally. It sends no address lookup.
Changing the email clears the password. After a correct password the server
selects the next step according to the account's methods and policy.
See [second factors and passkeys](#second-factors-and-passkeys) and
[returning to a link](frontend.md#returning-to-a-link).

Open **Profile and security** in the account menu to see the workspace,
role, email, mailbox verification and sign-in methods. Members can change
their own display name. Use the [operator commands](#operator-commands)
to change or verify an address.

`GET /me/profile` and `PATCH /me/profile` require an active local account,
membership and the current session version. The patch accepts only
`displayName` (one line, 1 to 200 characters after trimming). A change
writes `auth.profile_updated` in the same transaction without recording
the name. It leaves credentials, the security version and sessions intact.

## Email claims

`account_email_claims` records one address per account and one holder per
installation. A foreign key binds the claim to the current profile address.
`users.email_key` also reserves addresses of profiles with no account.
The service normalizes input to NFC, trims it and converts it to lowercase.
Lookup uses the same database key as registration. Competing registrations
return `email_in_use` to the losing manager without identifying the holder.

| Proof | Meaning |
|---|---|
| `unverified` | An existing or manager-created account holds the address. |
| `operator_attested` | The bootstrap operator supplied the address. |
| `mailbox_verified` | The person redeemed a setup link sent directly to the current address, or the operator checked independent mailbox proof. |

A manual link never raises the proof level. An email password reset requires
a verified mailbox. Administrators and owners also need an existing passkey or
confirmed authenticator. Removal retires credentials and leaves the address
reserved. See [operator commands](#operator-commands) for explicit release.

## Passwords and links

- Passwords: Argon2id with `crypto.argon2` (Node version: [startup
  rules](../configuration.md#startup-rules); parameters in
  `lib/password-hash.ts`). Rules in `lib/password-policy.ts`: length limits
  after NFKC, a block list, no email address, no composition rules. Unknown
  emails run the same hash work.
- Hash concurrency: `LOCAL_AUTH_HASH_CONCURRENCY` caps parallel hashes per
  process, default 2. A request past it gets a retryable `503 busy`; it does not
  wait in a queue. Each hash holds 19 MiB and one thread of the libuv thread
  pool. That pool also runs `fs`, `dns.lookup`, `zlib` and other asynchronous
  crypto, and it has 4 threads unless `UV_THREADPOOL_SIZE` sets another size
  ([Node.js CLI](https://nodejs.org/api/cli.html#uv_threadpool_sizesize)). With
  the default, a sign-in burst leaves 2 threads for that work. To allow more
  parallel hashes, set `UV_THREADPOOL_SIZE` in the environment that starts the
  backend, and keep the concurrency below it. Node creates the pool before
  application code runs, so the backend does not set the size itself. A lower
  value gives more `503 busy` answers in a burst. A value at or above the pool
  size makes file and DNS work of all tenants wait behind hashes.
- A wrong password and an unknown, disabled, removed or not-set-up account all
  return `401 invalid_credentials`. A throttled request returns `429
  too_many_attempts`; no hashing capacity or a throttle store failure returns
  `503 busy`.
- Throttle: per email (HMAC key in Redis; `services/auth/login-throttle.ts`) and
  per IP (the [sign-in limit](data.md#rate-limits-and-quotas)). Both fail
  closed.
- Links (setup, reset; TTLs in `local-account-service.ts`): 32 random bytes;
  each token row holds a digest, the account version and, for a mailed link,
  the destination key. Each link works once. A reset link
  changes the password only and starts no sign-in session.
- Lookups before the tenant is known (account by email, link by hash, passkey by
  credential id) use `privilegedDb` with SELECT only. All other reads and writes
  run as `app_user` in the tenant scope.

## Security version and revocation

- `accounts.security_version` increments on: password change or reset,
  operator email verification, change or release, manager reset, disable,
  enable, sign out everywhere, removal, the first second
  factor (or an enrolment after a recovery code), and a stricter MFA policy for
  an account without a factor. A further passkey and new recovery codes do not
  change it. The change sites call `bumpSecurityVersion`
  (`services/auth/security-change-sites.test.ts` lists them).
- The middleware and refresh refuse a token whose `sv` differs. After the
  commit, the replica that made the change stops the account's runtimes. Tool
  contexts keep the version that admitted the turn
  (`tool_execution_contexts.owner_security_version`), so the gateway refuses
  older calls on every replica. A call reads its context again immediately
  before the tool action starts. A tool action whose last check came before the
  commit is not stopped ([tools](tools.md#mcp-gateway)).
- Scheduled jobs and personal connections keep the version of the sign-in
  session that saved them; a change pauses or suspends them (see
  [tools](tools.md#personal-connections-after-a-security-change)).
- The transaction of the change also stops the lease of each normal chat of the
  account and takes the sandboxes that the account's chats saved. After the
  commit, the process that made the change kills them by id. Details and limits:
  [sandbox](sandbox.md#e2b-sandbox).

## Serialization of account changes

- A new change of an account takes the locks in one order: the tenant's
  membership advisory lock (manager actions only), the identity row, the
  membership row, then scheduled jobs (`routes/tenant.ts`,
  `lockLocalIdentityForMembershipChange`). Recheck status, version and both
  roles under the identity lock. For one of the events above, increment the
  version with a conditional update.
- A manager action reads the caller's role in the transaction, after the
  advisory lock (`services/member-authority.ts`). It also compares the caller's
  own `security_version` with the session's.
- In manager actions, nobody acts on their own account or on an owner, and only
  an owner acts on an admin.
- Only an existing, active account can be promoted to owner
  (`account_not_active`). A new account cannot get the owner role when it is
  created.
- A role change cancels the target's open links.

## Second factors and passkeys

- TOTP (`local-mfa-service.ts`, `lib/totp.ts`, migration `072`): RFC 6238,
  SHA-1, `TOTP_DIGITS`, `TOTP_PERIOD_SECONDS`, one step of drift. The secret is
  encrypted with `DATA_ENCRYPTION_SECRET`. `last_used_step` makes each code
  single use.
- Recovery codes (`lib/recovery-codes.ts`): `RECOVERY_CODE_COUNT` codes, shown
  once, stored as HMAC-SHA256 under an HKDF key. A recovery code starts no
  sign-in session; the person must enrol a new factor, and that enrolment spends
  the code.
- Sign-in flow (`login-flow-store.ts`): after a correct password, the flow lives
  in Redis (`LOGIN_FLOW_TTL_SECONDS`, `LOGIN_FLOW_MAX_FAILURES`), bound to an
  httpOnly cookie on `/auth/local`. A step that spends a secret takes the flow
  with `GETDEL` first and restores it only on failure. An enrolment prepares its
  sign-in session before commit, so a Redis failure rolls it back.
- Passkeys (`local-passkey-service.ts`, `passkey-challenge-store.ts`, migration
  `073`): on only when `WEBAUTHN_RP_ID` is set. `@simplewebauthn/server` checks
  the exact frontend origin (`API_ORIGIN`), RP id, challenge and user
  verification. Challenges are single use (`PASSKEY_CHALLENGE_TTL_SECONDS`), one
  purpose, and bound to the browser, the sign-in flow, or the sign-in session.
  The signature counter must increase (0 is accepted for synced passkeys).
  Changing `WEBAUTHN_RP_ID` invalidates every registered passkey.
  `WEBAUTHN_RP_NAME` is the site name that authenticators show.
- A passkey counts as a second factor everywhere an authenticator does.
- Owners and admins must use a passkey or a password plus authenticator.
  The legacy `optional` policy has the same minimum as `required_for_admins`.
  Use `required_for_all` to cover members too. Only an owner with fresh
  verification can relax that rule.
- Adding a factor in signed-in settings needs step-up and an active sign-in
  session; enrolment during sign-in or after a recovery code uses the sign-in
  flow instead. Removing a factor needs strong step-up and ends every sign-in
  session. The first owner, all managers and members covered by a required policy
  must keep at least one factor. Step-up
  rules: [sensitive changes](sensitive-changes.md#step-up).
- Manager reset (`POST /tenant/members/:userId/mfa-reset`) deletes the member's
  factors, requires a new enrolment and ends the member's sign-in sessions.

## Operator commands

Use [first setup](#first-setup) for the initial organization. The following
operations require `MIGRATION_DATABASE_URL` in the operator shell.

- `pnpm --filter @cogniplane/backend auth:create-organization --tenant-name <name>
  --owner-email <email>` creates a later organization with MFA required for
  administrators. Give its owner the private setup link printed in the terminal.
  This command requires closed first setup and grants no platform role.
- `pnpm --filter @cogniplane/backend auth:recover-owner --tenant-id <id> --email
  <email>` ends the owner's sign-in sessions, removes the password and factors, writes
  an audit event and prints a new setup link. The owner must enroll a new
  factor. With mail configured, a verified address receives a notice.
  When its environment configures E2B,
  it also kills the sandboxes of the owner's chats; its log on stderr names each
  one ([sandbox](sandbox.md#e2b-sandbox)).

In the backend image, run `node apps/backend/dist/scripts/<script>.js` from
`/app`. The script names are `auth-setup-code`, `auth-bootstrap`,
`auth-create-organization`, `auth-recover-owner`, `auth-return` and `auth-email`.

### Verify, change or release an address

Use a trusted operator terminal. Check the account ID, home tenant, current
address, status and security version immediately before the operation.

```sql
SELECT a.tenant_id, a.user_id, a.security_version, a.status, c.proof
FROM account_email_claims c JOIN accounts a USING (tenant_id, user_id)
WHERE c.email_key = lower(btrim(:'email'));
```

For an active member, independently check the person's identity and recent
proof that they control the destination mailbox. The operator performs those
checks outside Cogniplane. The confirmation flag records that decision.
Use the same address twice to verify the existing claim.

```sh
pnpm --filter @cogniplane/backend auth:email \
  --tenant-id "$TENANT_ID" --user-id "$USER_ID" --version "$VERSION" \
  --email "$CURRENT_EMAIL" --verified-email "$VERIFIED_EMAIL" \
  --confirm identity-and-mailbox
```

To release an address for reuse, first check that removal is complete,
including delivery of any outstanding messages. Release requires a removed
account without membership or live links. The original ID stays in history.

```sh
pnpm --filter @cogniplane/backend auth:email \
  --tenant-id "$TENANT_ID" --user-id "$USER_ID" --version "$VERSION" \
  --email "$CURRENT_EMAIL" --confirm release-removed
```

If the original person returns after release, verify both their identity and a
new, unclaimed mailbox. Check the archived ID and version in `accounts`.
Attach the new address before the owner [invites the person back](#invite-a-person-back).

```sh
pnpm --filter @cogniplane/backend auth:email \
  --tenant-id "$TENANT_ID" --user-id "$USER_ID" --version "$VERSION" \
  --email released --verified-email "$VERIFIED_EMAIL" --confirm reclaim-released
```

A change or release waits for queued and in-flight mail to clear. Retry
after delivery or expiry. If the account changed, review it again before
retrying. Each successful command invalidates open links, revokes sessions,
stops active work and records an audit event without an address.

### Invitations and devices

In People, paste up to 50 email addresses or upload a one-column CSV with an
optional email header. Review the addresses once. Each invitation creates a
member offer and has its own result. Send each manual link privately. Check
the invitation list before you retry a batch after an interrupted response.

Settings shows sign-in time and browser family for sessions established since
migration 134. The server checks each recorded family against Redis and the
current account version. Signing out another device ends that family. An
authenticated request checks the family again. Sign out everywhere remains
available for older sessions and account recovery.

With mail enabled, a person with a verified mailbox can add a six-digit code
after the password. The code is bound to a single browser flow and expires
in five minutes. Invalid codes count against the sign-in limit. The server
then runs the ordinary authenticator, passkey or enrollment checks. An email
code cannot authorize sensitive changes. If delivery stops, restore mail
or use the existing factor reset procedure. A factor reset clears this
preference and requires new enrollment.
