# Email

Scope: SMTP transport, account emails (links, security notices, forgot
password), application emails, and the email outbox worker. Owner notices are in [sensitive
changes](sensitive-changes.md#owner-notices).

`services/mail/`, `lib/smtp-settings.ts`, migrations `074`, `075`, `082`, `116`, `119`, `122`, `123`, `124`. When
email is on: [startup rules](../configuration.md#startup-rules).

## Transport

- Transport: `smtps://`, or `smtp://` with STARTTLS required; TLS 1.2 or later;
  certificate checks on. `SMTP_ALLOW_PLAINTEXT` is for a local test server and
  is refused in production.
- Recipient: one plain address (`lib/email-address.ts` refuses list syntax).
  Database names are cleaned of control and Unicode format characters and
  escaped in HTML.

## Test delivery

When SMTP is configured, an owner or admin can choose **Send me a test
email** on Home. The outbox sends a fixed message to the manager's current
address. **Check delivery** shows the latest result. A sent status means
the mail server accepted the message. Check the inbox separately.
Concurrent requests reuse the same message. Wait at least one minute
after sending a test before you request another. A test grants no proof
of mailbox ownership.

The worker checks for active membership before delivering application
mail. Approval requests and test messages also require a current manager.

## Account emails

- [Invitations](local-accounts.md#invitations) can precede an account.
  The outbox references the issuer. Before sending, the worker checks the
  recipient against the live invitation, its delivery ID, expiry and the
  issuer's current authority and version.
- Security notices to accounts: password changed, factor added or removed,
  manager password reset, manager MFA reset, operator recovery and sign-in
  address change. Notices have no link.
- With email on, setup and reset links go only to the person; the manager's
  answer never holds the link. With email off, the manager gets the link.
  Bootstrap and owner recovery print the link. See [email claims](local-accounts.md#email-claims)
  for verification requirements.
- Forgot password (`POST /auth/local/password/forgot`, with email on only):
  always `202` before any lookup. The work runs after the answer; when too many
  requests wait or the process stops, the request is dropped and logged, so a
  `202` does not promise an email. Each account has a cooldown
  (`SELF_RESET_COOLDOWN_MS` in `services/auth/local-account-service.ts`). The
  link sets the password only.

## Application emails

`services/mail/application-emails.ts`. Neither kind has a link.

- `application_action`: the [external
  action](applications.md#external-action) of an application. The text is plain
  text from the approved release. It expires after `NOTICE_TTL_MS`.
- `application_approval_requested`: tells a manager that a request waits. It
  names no application. A manager gets at most one in
  `APPROVAL_REQUEST_WINDOW_MS`, and it expires with the request.

## Outbox

- Outbox: `email_outbox` rows are written in the change's transaction, encrypted
  with `DATA_ENCRYPTION_SECRET`, under RLS.
- `MailOutboxWorker` (`mail-outbox-worker.ts`) claims rows on `privilegedDb`
  with `SKIP LOCKED`. It sends link emails first and rotates between tenants.
- It retries with backoff, expires old notices (`NOTICE_TTL_MS` in
  `mail-outbox.ts`) and purges finished rows. Delivery is at least once.
- A row with an `idempotency_key` is queued once for each key in a tenant. Its
  `Message-ID` is fixed, so a second delivery is the same message.
- A link email is sent only while its link still works. The final check
  compares the recipient with the current profile. The change notice goes to
  the previous verified address only while it remains unclaimed. A message
  already handed to SMTP cannot be recalled.

