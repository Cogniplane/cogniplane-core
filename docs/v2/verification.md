# Verification plan for v2

[Backlog](backlog.md) · [Current security model](../security.md)

**Status.** See [A01 evidence](#a01-evidence), [A02 and A05 evidence](#a02-and-a05-evidence),
[A03 evidence](#a03-evidence), [A04 evidence](#a04-evidence),
[A06–A09 evidence](#a06-through-a09-evidence), [B01 evidence](#b01-evidence),
[B02 and B03 evidence](#b02-and-b03-evidence), [B04–B07 delivery](#b04-through-b07-delivery-evidence)
and [reader evidence](#b04-through-b07-reader-evidence), and [B08 and B09 evidence](#b08-and-b09-evidence).
See also [M2.1](#m21), [M2.2 through M2.6](#m22-through-m26) and [M3.1](#m31).
Product and sequencing review did not assess security.

## M1A

Use two isolated organizations, two browser sessions and a separate sole
operator fixture. Exercise real PostgreSQL transactions and Redis where the
scenario depends on them. Use a controlled mailbox and test credentials.

| ID | Exercise | Pass condition |
|---|---|---|
| A01 | Boot with no mail, model, sandbox or execution worker. Repeat with partial and complete configuration. | Core works in the first case. Invalid enabled configurations fail clearly. No unsafe fallback. Configured chat and application execution still work. |
| A02 | Race two organizations claiming one normalized email, change a verified address, then reuse a released address. | One current claim. No membership switch or other organization disclosure. New holder has a new ID and no old content. |
| A03 | Compete browser and CLI claims. Interrupt enrollment, retry, then attempt setup after completion. | Exactly one initial organization and recoverable owner. No usable partial privileged session. First setup closes. |
| A04 | Follow a protected deep link signed out. Try MFA, passkey, expired invitation, external target and a resource that was withdrawn during sign-in. | Arrive only at an authorized internal destination or a safe fallback. No open redirect or loop. |
| A05 | Change credentials or policy, lose a factor, exercise operator recovery, replay an old refresh and interrupt the account lookup. | Existing revocation and replay protections hold. Recovery requires strong reenrollment. An outage is retryable. |
| A06 | Redeem twice, edit, resend, revoke, expire, remove issuer authority and test SMTP off and on. | Only the current authorized offer succeeds once. Manual delivery never verifies a mailbox. No live secret in logs or audit records. |
| A07 | Suspend during a turn with a queued personal job. Reactivate, then archive and reinstate. | Suspended sessions and new tool effects stop at the documented boundary. Assigned rights survive only suspension. Old sessions and jobs do not restart on return. |
| A08 | Transfer the last project, dataset or application responsibility while another manager changes it. | Stale preview is refused. Planned departure leaves an eligible successor. Emergency suspension can precede recovery. No personal credentials transfer. |
| A09 | Attempt a last-owner departure, operator recovery and a cross-organization read with installation responsibilities only. | Preserve recoverable control, log the operating action and grant no implicit business access from the platform assignment. |

### A01 evidence

On 27 December 2026, a fresh PostgreSQL database and Redis instance ran
the JWT API without SMTP, provider keys, E2B or an application worker.
The readiness check returned 200. An operator created the owner with the
existing CLI. In Chromium the owner used the setup link, opened Home and
People, refreshed the session and opened Applications. Home fit at 320,
390 and 1240 CSS pixels. This run predates the mandatory strong
enrollment in [A3](#a03-evidence).

- [Configuration tests](../../apps/backend/src/config.test.ts) check absent
  and incomplete settings and keep the loopback and Redis requirements.
- [Worker availability tests](../../apps/backend/src/services/applications/execution-capacity.test.ts)
  check explicit local opt-in, heartbeat expiry and outages. A separate
  process with test settings advertised its matching template through Redis.
- PostgreSQL tests cover [queued runs and stored results](../../apps/backend/src/integration/governed-applications.integration.test.ts),
  [schedules and events](../../apps/backend/src/integration/application-events.integration.test.ts)
  and [restricted maintenance reads](../../apps/backend/src/integration/maintenance-role.integration.test.ts).
- [Home tests](../../apps/frontend/src/components/workspace-home.test.tsx) cover
  role-specific links, status failures, retry and direct chat links.
  [Quick Jump tests](../../apps/frontend/src/components/quick-jump/quick-jump.test.tsx)
  check that people can still find saved sessions when Chat is off. The
  [report tests](../../apps/frontend/src/components/applications/applications-view.test.tsx)
  check that a paused refresh keeps the previous output visible.

The production frontend build passed with development authentication off.
The PostgreSQL integration suite passed. A separate run with Redis covered
the six skipped suites and the application schedule and event tests.

Still to verify with live services are a provider turn, an E2B job and
delivery through SMTP. The database tests use a controlled executor.
The two local DuckDB tests need Python with DuckDB 1.2.2 and were skipped.
The Compose file passed validation. The local Docker smoke test applied
migrations through 124 and received HTTP 200 from API readiness and login.
All six operator commands loaded in the backend image. Against an isolated
database, the return command issued one private link and refused the same
invitation revision a second time.

### A02 and A05 evidence

On 27 December 2026 the [account tests](../../apps/backend/src/integration/account-lifecycle.integration.test.ts)
upgraded a populated database from 118 to 119. Password sign-in kept the
same user, tenant, role, security version and recovery flag. The migration
expired a mailed reset link and preserved a manual one. Two organizations
raced to claim the same normalized address. One succeeded. Changing a
verified address invalidated the previous link. Removal retained the address
until operator release. The new holder had a different ID and could not
read the previous session. Neither runtime role could provision a platform
assignment or use it to gain membership.

- [Security change tests](../../apps/backend/src/integration/security-change-sites.integration.test.ts)
  cover the version change, tool context, active lease and sandbox after
  operator verification. A concurrent revocation also stops password sign-in.
- [Passkey tests](../../apps/backend/src/integration/local-passkeys.integration.test.ts)
  cover reactivation of a passkey-only account. Removing its last passkey
  and resetting all factors both fail. The member can still sign in.
- [Mail tests](../../apps/backend/src/integration/mail-outbox.integration.test.ts)
  cover direct setup proof, old-address warnings, reuse, stale delivery
  and reset links issued before promotion to administrator.
  A local Mailpit SMTP server received a security notice and a working reset link.

In Chromium, the owner completed setup against the JWT API with PostgreSQL
and Redis. After the operator changed the address, the previous session could
no longer refresh. The old email failed and the new one worked. Operator
recovery ended that session too. Home opened after authenticator enrollment
and recovery code confirmation, then the new session refreshed successfully.

The operator checks address proof outside the product. A4 owns the profile
UI. A5 owns invitation redemption. A6 owns the full departure flow.

### A03 evidence

On 27 December 2026 the [installation tests](../../apps/backend/src/integration/installation-setup.integration.test.ts)
used PostgreSQL and the application role. Two concurrent claims through
the browser and CLI service paths produced one organization, one active
owner, one platform assignment and one audit event. Only the winning
recovery codes worked. Invalid, rotated and expired proofs failed. A
failed commit left setup open. Upgrading an existing organization closed
setup without granting a platform role. The first owner could not remove
the last factor after the tenant policy changed to optional.

- [Route tests](../../apps/backend/src/routes/auth.test.ts) cover mode,
  origin, JSON input and throttling. [Wizard tests](../../apps/frontend/src/components/auth/installation-wizard.test.tsx)
  check retry and confirmation before claim. [Home tests](../../apps/frontend/src/components/workspace-home.test.tsx)
  cover both defaults and dismissal failure.
- Chromium ran against the JWT API with PostgreSQL and Redis, without
  email or execution services. Both an authenticator app code and a virtual
  WebAuthn authenticator worked. Reloading during enrollment left no account.
  Ten codes appeared before commit. Home opened and dismissal survived a
  refresh. A second browser saw sign-in. The setup screen fit at 320 CSS pixels.
- Chromium dropped the response after a successful claim. With cookies
  cleared, the owner used the password and one saved code, enrolled a new
  authenticator, received fresh codes and reached Home.
- A separate run held the setup row lock until PostgreSQL reported both
  Chromium and the interactive CLI waiting on the claim. The CLI won.
  Chromium received HTTP 409 and showed that setup was complete. The
  database contained one account, one membership and one platform assignment.
- In a private test terminal, the operator issued a code. With the migration
  connection removed, the bundled CLI completed personal setup with an
  authenticator and recovery codes. Code rotation then failed as expected.
  The operator created another organization with its own owner. The
  platform assignment count stayed at one.

Physical passkey devices and deployed images remain unverified. Independent
security review of the setup functions, proof handling and recovery is pending.

### A04 evidence

On 27 December 2026 Chromium used the JWT API with PostgreSQL and Redis.
The browser opened a protected profile link on an unclaimed installation.
First setup with a virtual WebAuthn authenticator returned to the profile.
The saved display name survived a reload. The branded sign-in form fit
at 320 CSS pixels.

- A passkey and a password with a recovery code led to the same profile.
  Recovery required a new authenticator and confirmation of ten replacement
  codes. An invalid activation link lost its secret and kept the requested
  page on the way back to sign-in.
- A passkey opened a shared project. On a second visit the user reloaded
  sign-in and lost the project grant before completing authentication.
  The destination hid the project name and offered Home.
- A second organization used an activation link and enrolled an authenticator.
  Both activation and a later password plus authenticator sign-in reached
  the requested security page. Unavailable chat and report links showed a
  safe explanation. The report's Home link worked.
- An external target resolved to Home. A simulated 503 from `/auth/me`
  left the page hidden. Retry opened the requested profile. After the
  account was disabled, a reload returned to sign-in.

[Destination tests](../../apps/frontend/src/lib/auth-destination.test.ts)
cover unsafe and ambiguous URLs. [Guard tests](../../apps/frontend/src/lib/auth-guard.test.tsx)
cover stale hints, outages and role checks. [Activation tests](../../apps/frontend/src/components/auth/set-password-form.test.tsx)
cover expired links. [Account tests](../../apps/backend/src/integration/account-lifecycle.integration.test.ts)
check tenant isolation, stale versions, grants and profile audit records.
[API client tests](../../apps/frontend/src/lib/api-client.test.ts) and
[session tests](../../apps/frontend/src/lib/auth-context.test.tsx) check
that a pending name change cannot replay or update the next user's profile.

### A06 through A09 evidence

On 27 December 2026 Chromium used a local JWT API, PostgreSQL, Redis and
a virtual passkey. Issuing a manual invitation left one membership.
A signed-in owner had to switch accounts. An incorrect email revealed no
workspace name. The invited user enrolled a password and authenticator,
saved recovery codes and reached the requested profile with an unverified
mailbox.

In two browser sessions, the owner suspended and reactivated that person.
The old session returned to sign-in. Archive required a new owner for the
sole project. The operator verified the return request in the private CLI.
After a fresh enrollment the original ID had a member role and no explicit
project grant. The rapid test sequence reached the shared sign-in limit.
Repeating with the normal cooldown completed the return.

A second browser run promoted an enrolled colleague with a passkey
confirmation from the first owner. The first owner then requested a
step-down. The role remained unchanged until the new owner approved with
an authenticator code in a separate browser session. The first owner
became a member and retained the separate platform assignment.

- [Invitation and mail tests](../../apps/backend/src/integration/mail-outbox.integration.test.ts)
  cover Mailpit SMTP delivery, manual proof, competing organizations, single
  consumption, replacement, expiry, revocation, issuer changes and audit data.
- [Departure tests](../../apps/backend/src/integration/member-removal.integration.test.ts)
  cover stale account and grant revisions, blocked jobs and turns, reassigning
  projects, datasets and applications, cancelling reviews, and return.
  Concurrent release submission and archive ran in both orders. Neither
  left a pending review. A project creation queued behind archive failed
  without assigning a role. The [dataset tests](../../apps/backend/src/integration/governed-applications.integration.test.ts)
  cover recovery when the only data owner is suspended.
- [Invitation acceptance tests](../../apps/frontend/src/app/auth/invite/accepted.test.tsx)
  cover an account lookup outage after acceptance. The sign-in retry
  keeps the original destination and does not require a second invitation.
- [Ownership tests](../../apps/backend/src/integration/local-accounts.integration.test.ts)
  cover last-owner protection and independent approval.
  [Account lifecycle tests](../../apps/backend/src/integration/account-lifecycle.integration.test.ts)
  cover operator recovery, address release and isolation of platform roles.

Physical authenticators, external provider revocation, production SMTP and
deployment remain unverified. Independent security review is still pending.

## M1B

Use the [specific Acme figures and people](m1b.md#reproducible-example).
Run with the E2B DuckDB executor, no configured model and no chat.
Check API responses as well as visible UI.

| ID | Exercise | Pass condition |
|---|---|---|
| B01 | Author as Priya, then try the same operations as Sarah. | Priya can build within her grants without administrative powers. Sarah has only the named reader experience. |
| B02 | Approve only the release, then complete the publication decisions. Try a changed revision, author self-review and an ineligible reviewer. | Only current, complete and independent evidence permits distribution. Rejected or stale decisions cannot activate wider scope. |
| B03 | Run the solo fixture, then repeat in a multi-person organization after removing reviewer access. | Explicit solo confirmation is recorded. Membership or grant changes cannot silently turn the second case into a solo decision. |
| B04 | Read the result, history and previews. Try source, detail, run, export, direct link and another organization's similarly named result. | Sarah gets exactly CAD 120,000 for the fixture week and permitted metadata. No input rows, operation controls or internal payloads are returned. |
| B05 | Retry a publication, change a release in flight, lose the worker lease and revoke the mandate. | At most one publication for a successful run and revision. Superseded or unauthorized work cannot publish. Prior authorized history follows its own terms. |
| B06 | Fail refresh, then supply valid zero, invalid shape and no previous publication. | Dates and explanation distinguish each state. The last valid result keeps its original source time. |
| B07 | Remove Sarah, withdraw a result by source and reopen a saved link, existing tab and history. | Revalidated surfaces no longer disclose it. Record scope and external copies that cannot be recalled. |
| B08 | Transfer to Noor and archive Priya. Have Noor upload the next week's CSV before the scheduled run. Let the following refresh miss its source update. Repeat without an active maintainer. | The first run succeeds. Noor sees the later failure on Home, replaces the CSV with a separate grant and retries successfully. Without a maintainer Alex sees a reassignment task. Priya's personal work stays paused. |
| B09 | Reuse the UI on keyboard, screen reader, zoomed desktop and narrow mobile. | A reader finds the same week again, understands freshness and identifies the successor without AI. Reviewers can explain who sees what. |

### B01 evidence

- [Builder integration tests](../../apps/backend/src/integration/builder-access.integration.test.ts)
  use Fastify, PostgreSQL and local storage. They exercise separate CSV,
  authoring and submission grants, cross-organization denial, grant removal
  during upload, Consumer denial, stale handovers and a maintainer retry.
  The retry uses a seeded approved release and stops at the run queue.
- [Interface tests](../../apps/frontend/src/components/applications/applications-view.test.tsx)
  cover the first draft, submission and acceptance of a versioned offer.
- A local Chromium run at 390 and 1200 CSS pixels exercised grant assignment,
  Priya's upload and submission, denial of Sarah's direct link and Noor's
  acceptance without upload rights. Sign-in and the member directory used
  fixtures. Application requests went through Fastify and PostgreSQL.

### B02 and B03 evidence

- [Publication integration tests](../../apps/backend/src/integration/publication-review.integration.test.ts)
  cover the two decisions, conflict of interest, cooling-off, concurrent
  decisions, rejection, changed terms and test results, cross-tenant denial,
  grant revocation, rejoining, release rollback and sole-owner eligibility.
  Identical passing reruns preserve approval. A failure followed by a pass
  requires new approval. Archive previews include pending decisions.
  [RLS tests](../../apps/backend/src/integration/rls-write-paths.integration.test.ts)
  exercise the contract and decision writers as the application role.
- [Step-up tests](../../apps/backend/src/routes/step-up-routes.test.ts) check
  the action binding, owner notice, password-only refusal for solo review,
  strong confirmation and replay refusal.
- [Interface tests](../../apps/frontend/src/components/applications/publication-page.test.tsx)
  cover revision comparison, the decision payload and explicit solo policy.
  [Home tests](../../apps/frontend/src/components/workspace-home.test.tsx)
  check the assigned review link.
- At 390 and 1200 CSS pixels, Chromium exercised Priya's submission, David's
  calculation approval, Léa's audience approval, denial of Sarah's review
  link and a new audience revision with no inherited decisions. Browser
  sign-in used fixtures and development authentication. Fastify and PostgreSQL
  handled the reviews. The fixture recorded a passing CAD 120,000 test result.

### B04 through B07 delivery evidence

- [Delivery integration tests](../../apps/backend/src/integration/publication-delivery.integration.test.ts)
  exercise Fastify, PostgreSQL, local file storage and the application
  worker. The executor supplies a fixed response for the Acme CSV. The
  tests check the exact dates, CAD 120,000 and reader fields, plus denial
  of dataset, application, event, raw output and cross-tenant access.
- The same suite covers a run queued before approval, concurrent replay,
  lease loss, a release switch, reviewer revocation, wrong snapshot, invalid
  row count, zero, retained history and ordinary mandate revocation.
  A scheduled run still delivers after the author loses the source grant
  and the account is disabled.
  It checks narrowing, rejoining, suspension, stale withdrawal previews,
  single and source withdrawal, and recovery with a replacement whose
  source time predates the withdrawn file. Release activation cancels the
  older queue and sends a new review task. The [application UI tests](../../apps/frontend/src/components/applications/applications-view.test.tsx)
  check that the data owner confirms the exact withdrawal preview.
  [RLS tests](../../apps/backend/src/integration/rls-write-paths.integration.test.ts)
  exercise both new writers as the application role.
- Chromium opened the result and history API responses against the local
  Fastify fixture. After a source withdrawal, reloading the result in the
  same tab and opening history both returned 404 without the amount.
  This check used fixture authentication and a simulated executor.

### B04 through B07 reader evidence

- The [delivery integration suite](../../apps/backend/src/integration/publication-delivery.integration.test.ts)
  checks Home and period links, the author’s copy link, missing results,
  failed updates, zero, paused processing, contact removal, changed audiences,
  organization isolation and withdrawal. [Timing tests](../../apps/backend/src/services/applications/report-reader.test.ts)
  check the exact weekly deadline and next scheduled update.
- [Reader tests](../../apps/frontend/src/components/reports/report-reader.test.tsx)
  cover period selection, copy fallback, maintainer email, dates, zero,
  hidden pages, failed access checks and withdrawal. [Home tests](../../apps/frontend/src/components/workspace-home.test.tsx)
  check the link with AI off. [Destination tests](../../apps/frontend/src/lib/auth-destination.test.ts)
  check both paths through sign-in.
- Chromium followed the saved week through the sign-in redirect and session
  restoration, copied its URL, opened an earlier week by keyboard, returned
  to the latest result and reopened the same week from Home with AI off.
  It showed CAD 120,000 after a failed refresh. Source withdrawal cleared
  the amount on focus and, in a separate run, during the periodic check.
  Reload and Home also showed no amount. Checks covered 320, 390 and 1200
  CSS pixels and both themes. Fastify and PostgreSQL served the reports.
  Authentication, service status and execution results used fixtures.

### B08 and B09 evidence

- [Continuity integration tests](../../apps/backend/src/integration/report-continuity.integration.test.ts)
  use Fastify, PostgreSQL, local CSV storage and the application worker.
  The fixture sets the schedule and reference clock. PostgreSQL records the
  actual execution and publication dates. The executor simulates the E2B
  response from the worker's CSV bytes. The separate synthetic test uses
  the application test runner. To execute the Acme SQL on DuckDB 1.2.2,
  point the test at a Python interpreter with that package installed,
  for example `export APPLICATION_TEST_DUCKDB_PYTHON=/path/to/venv/bin/python`.
  The team and solo fixtures passed this check in a disposable container.
- With the team, publish CAD 120,000 and keep the link. Transfer maintenance
  to Noor, archive Priya and verify her personal job stays paused. Grant
  upload separately. The scheduled run publishes CAD 130,000.50. The next
  run rejects the stale input before execution. Upload a new CSV, retry
  and check CAD 140,000. The original link still opens CAD 120,000 with
  Noor as contact. The sole operator repeats publication, failure and
  recovery under the explicit self-only policy.
- The suite also checks duplicate and outdated retries, missing source access,
  a suspended maintainer, owner reassignment without report values, a changed
  archive revision and a departed reviewer blocking future publication.
  [Archive](../../apps/frontend/src/components/admin/people/departure-review.test.tsx),
  [Home](../../apps/frontend/src/components/workspace-home.test.tsx) and
  [application tests](../../apps/frontend/src/components/applications/applications-view.test.tsx)
  cover the corresponding warnings and actions.
- Chromium exercised both team and sole-operator recovery with AI off.
  Noor accepted on Home, opened the missed run by keyboard, uploaded the
  replacement file with its source time and retried. Sarah opened the
  recovered result, moved to the previous week and reopened the original
  saved link. The maintainer and contact action appeared in the browser
  accessibility tree. After suspension, Alex saw a reassignment task.
  Offering maintenance to a reader without source access failed.
  Checks covered 320, 390 and 1200 CSS pixels and 200% page zoom.
  The application and report requests used Fastify and PostgreSQL. The
  archive used the tenant API. Authentication, step-up, directory,
  service status and the executor used fixtures.

Live E2B execution, physical authenticators, production mail, independent
security review, a real screen reader and human comprehension checks remain
unverified. Before release, have a reader explain the week, freshness and
contact and have reviewers explain the audience without guidance.

## M2.1

The [team rules](../architecture/auth.md#teams-and-permission-presets) apply to
the B1 CSV and application path. Other resource families retain their current
checks. Start with two independent team managers, an organization owner and
a member with a restricted CSV grant.

- [Builder integration tests](../../apps/backend/src/integration/builder-access.integration.test.ts)
  exercise approval, stale previews, competing confirmations, a retired
  manager, overlapping assignments, direct exceptions, CSV uploads, draft
  access and the archive inventory. Recreating the membership restores no
  team or personal preset.
- [RLS write paths](../../apps/backend/src/integration/rls-write-paths.integration.test.ts)
  use the team store to create both a team and an assignment. Only the
  appropriate organization can read or change those rows.
- [Interface tests](../../apps/frontend/src/components/teams.test.tsx)
  check the pending member view, manager controls, retained access and
  recovery after a stale confirmation.
- Chromium exercised the Teams page at 320, 390 and 1200 CSS pixels.
  Alex created Finance and assigned Noor as manager. Noor requested Builder
  membership for Priya. Priya saw the pending request. Alex reviewed the
  affected CSV and approved. Noor then reviewed the loss of access and
  removed Priya. Team requests used Fastify and PostgreSQL. Authentication
  and the step-up challenge used fixtures. Check physical authenticators
  and screen reader behavior separately.

## M2.2 through M2.6

- [Project membership tests](../../apps/backend/src/integration/project-memberships.integration.test.ts)
  compare Access with project reads. They cover stale confirmation, request
  limits, grant expiry, overlapping roles, moving subteams, cycles and
  credential rotation after a manager leaves.
- [Mail delivery tests](../../apps/backend/src/integration/mail-outbox.integration.test.ts)
  cover delegated invitations through enrollment and redemption. Withdrawing
  delegation or transferring ownership ends the pending offer. Reissue from
  the project preserves the viewer grant and invalidates the old link.
- [Account tests](../../apps/backend/src/integration/local-accounts.integration.test.ts)
  exercise verified mailboxes, code checks and device ownership.
  [MFA tests](../../apps/backend/src/integration/local-mfa.integration.test.ts)
  cover recovery when a member can no longer receive a code.
- [Admin session tests](../../apps/backend/src/integration/admin-project-content-access.integration.test.ts)
  cover denied reads, independent review, closure, files and downloads.
  [RLS tests](../../apps/backend/src/integration/rls-write-paths.integration.test.ts)
  use the application writers for shares, devices and reviews.
- In Chromium a member requested editor access on a mobile viewport.
  An owner reviewed the request on desktop and approved viewer access.
  The test used Next.js, Fastify and PostgreSQL with simulated authentication
  and step-up. Check physical devices, mailbox delivery with the production
  provider and large team directories separately.

## M3.1

- [Review tests](../../apps/backend/src/integration/publication-review.integration.test.ts)
  check direct membership, pending assignments, managers, a child team,
  tenant isolation, mismatched proposals and a change between decisions.
- [Delivery tests](../../apps/backend/src/integration/publication-delivery.integration.test.ts)
  exercise a stale removal preview, membership loss during a run, Home,
  history, direct links, withdrawal recipients and a return after removal.
  The worker receives a controlled result for the approved CSV release.
- In Chromium, Priya selected Sales on a 390-pixel screen. David checked the
  calculation on desktop. Lea approved the audience on mobile. Sarah could
  not open the review. Priya switched to named readers and submitted a new
  revision. In a second run Sarah read CAD 120,000. After team removal,
  the open report cleared on focus. Rejoining and reloading left the result
  unavailable. These tests used Next.js, Fastify and PostgreSQL with
  simulated authentication, step-up and executor output.

## M3.2 through M3.6

- [Delivery tests](../../apps/backend/src/integration/publication-delivery.integration.test.ts)
  cover delegated admission, subteam moves, suspension, changes to the
  history rule, explicit confirmation, tighter classification, Inbox removal,
  CSV safety, export evidence and cross-organization denial.
- The same tests check project roles, repeated publication, answer selection,
  a missing transaction, invalid model output and withdrawal while awaiting
  a model response. [Writer tests](../../apps/backend/src/integration/rls-write-paths.integration.test.ts)
  exercise the project link through the application role.
- In Chromium, Priya selected continuing direct members and the four
  optional uses. David checked the calculation and Lea confirmed the
  audience. On a 390-pixel screen Sarah read CAD 120,000, asked for the
  value and then an absent transaction, published the result link to Finance
  and downloaded the CSV. Removal cleared the report on focus. A fresh
  approved assignment restored continuing history. This used Next.js,
  Fastify and PostgreSQL with simulated identity, step-up, executor output
  and model selection. A live utility endpoint and its retention behavior
  still need operator verification.

## M3 security review

- A continuing team change grants access to history. The [delivery tests](../../apps/backend/src/integration/publication-delivery.integration.test.ts)
  cover an intervening suspension, loss of either reviewer, mandate
  revocation, a stale move after reassignment, pending approval, a valid
  empty team, removal and
  the audit of gains and losses. Current readers keep authorized history.
- The same tests distinguish reads and exports from permission checks
  and HEAD requests. Reader activity can update the evidence during
  withdrawal without delaying removal. A new publication requires a new
  preview. Review and withdrawal previews can run under a shared reader lock.
- [Review tests](../../apps/frontend/src/components/applications/publication-page.test.tsx)
  and [withdrawal tests](../../apps/frontend/src/components/applications/applications-view.test.tsx)
  check page exit, return, denied access and changes of application.
  Already delivered data and downloaded copies cannot be recalled.
- Operators must verify the utility endpoint's transport and retention
  before enabling questions. The tests use a simulated selector and
  check refusal of recognizable credentials in all three text inputs.
  Backend maintainers still need to measure large directories, deep
  teams and long disclosure histories with representative workloads.

## M4.1

- [Delivery tests](../../apps/backend/src/integration/publication-delivery.integration.test.ts)
  cover closure by the data owner, stale previews, overlapping assignments,
  subteam moves, rejoining, suspension, an empty audience, an in-flight run
  and a proposal pending at closure. Compare the new reader's publication ID
  with the edition delivered after fresh approval.
- [Review tests](../../apps/frontend/src/components/applications/publication-page.test.tsx)
  check the live roster, owner confirmation, conflict recovery and closed status.
  [Tenant write tests](../../apps/backend/src/integration/rls-write-paths.integration.test.ts)
  exercise both closure tables through the application role.
- In Chromium at 390 pixels wide, Lea opened the published report from
  the dataset and closed its audience. A later team addition left both
  deliveries at one recipient. Sarah could read the result until removal.
  Adding Sarah again left the report unavailable. The check used Next.js,
  Fastify and PostgreSQL with simulated identity, step-up and run output.

## M4.2 through M4.6

- [Delivery tests](../../apps/backend/src/integration/publication-delivery.integration.test.ts)
  exercise the scheduler, queued and in-flight runs, internal validation,
  resumption, loss of reviewer authority, retirement with pending review,
  withdrawal and readers with different access to predecessor and successor.
  Tests also cover a validation request from a stale page, expired leases,
  event triggers, replacement after retirement, links through multiple
  replacements and loss of earlier editions through one of several team seats.
  Two simultaneous changes on the same preview can commit only once.
  A failed notice rolls back the decision.
- [Route tests](../../apps/backend/src/routes/step-up-routes.test.ts) check
  single-use verification and owner notices.
  [Tenant write tests](../../apps/backend/src/integration/rls-write-paths.integration.test.ts)
  exercise the append-only lifecycle ledger as the application role.
- The frontend tests cover owner filters, the confirmed successor,
  owner history and keeping the old edition open.
- In Chromium at 390 pixels wide, Lea found the approved report in the
  dashboard, paused it, confirmed a manual check stayed internal, resumed
  it and closed admissions. She then retired the report and selected a
  delivered successor. Sarah saw the pause, opened the retired edition
  and followed the replacement link. The check used Next.js, Fastify
  and PostgreSQL with simulated identity, step-up and calculation results.

## M4.7

- [Delivery tests](../../apps/backend/src/integration/publication-delivery.integration.test.ts)
  cover unresolved failures across pause and resume, a transaction that
  starts before resume, recovery by a successful retry, invalid output on
  a held run and calculation without a valid approval. They check the
  current and historical output labels, expired handover offers, team
  departures after source withdrawal, a failed first delivery to an
  expanded audience and a backdated delivery after resume. They cover
  withdrawal during a lock wait and after a failed manual run, reapproval
  after a missed update with a withdrawn edition, and delivery alongside
  a newer internal calculation.
  Replacement tests check readers with and without access before the
  first edition and after withdrawal. A direct link to
  a withdrawn edition still shows only the withdrawal notice.
- [Timing tests](../../apps/backend/src/services/applications/report-reader.test.ts)
  distinguish skipped updates from failures and overdue work.
- [Owner tests](../../apps/frontend/src/components/applications/publication-page.test.tsx)
  check draft recovery after cancelled verification and temporary errors,
  renewed confirmation, blocked resume and the replacement link in delivery
  history. [Dashboard tests](../../apps/frontend/src/components/applications/applications-view.test.tsx)
  check that filters survive an access check failure and retry. They
  simulate window focus before the selected file arrives, then check
  the file, source time, SQL draft and loss of upload access.
  [Reader tests](../../apps/frontend/src/components/reports/report-reader.test.tsx)
  cover the replacement link when the old report has no results. The
  reader and [Home tests](../../apps/frontend/src/components/workspace-home.test.tsx)
  check that after reapproval, both views describe what is available
  without making claims about past editions.
- The PostgreSQL test counted the same number of queries for previews
  with one, two and three eligible named-audience successors. Teams
  use one additional query for all eligible seats.
- In Chromium, the dashboard retained the CSV selected after a simulated
  focus event and enabled **Save snapshot**. At 390 pixels, returning to
  the owner page restored the pause reason and cleared confirmation. The delivery history linked
  to the replacement review. The reader link opened its own edition.
  This check used Next.js, Fastify and PostgreSQL with simulated identity,
  step-up and calculation results.

## Release checks across milestones

- [Destination tests](../../apps/frontend/src/lib/auth-destination.test.ts)
  preserve the team selected in Inbox and the team filter in Access across
  sign-in. [Team tests](../../apps/frontend/src/components/teams.test.tsx)
  verify that an unavailable link cannot select another team's requests.
- [Archive tests](../../apps/backend/src/integration/member-removal.integration.test.ts)
  check overlapping project grants, expiry and stale confirmations.
  [Project tests](../../apps/backend/src/integration/project-memberships.integration.test.ts)
  also check inherited shares when a team moves.
- [Delivery tests](../../apps/backend/src/integration/publication-delivery.integration.test.ts)
  check access to saved editions after mandate suspension, withdrawal of
  the last edition and the archive preview. They also check the internal
  label after a worker loses approval and a calculation that finishes
  after a newer validation.
- A PostgreSQL 18.7 upgrade from migration 117 through 143 retained a
  fixture owner's role and account version. The address remained unverified
  and first setup was closed. This check used a temporary database.

## Outstanding security review

Review the concrete designs before relying on their new authority boundaries.
Record decisions, test evidence, residual risks and owners for unresolved items.

- M1A needs review of installation claim and recovery, separation of platform and
  organization operations, manual proof versus verified email, address reuse,
  privileged role changes, active-session invalidation and isolation during outages.
- B1 uses the existing dataset grant policy. CSV permissions and an accepted
  handover persist after sign-out. Review whether either change needs fresh
  proof of identity. See the [route classifications](../../apps/backend/src/test-helpers/step-up-classifications.ts).
- M1B also needs review of restricted aggregates, repeated queries across periods,
  release binding, review independence and solo transitions, audience change
  races, withdrawal, disclosure through metadata and in-flight actions.
- M2 and any additional M3 integrations need review of recursive grants,
  shared history, assistant context, team
  credentials, delivery-time checks and revocation across search and caches.
  Include permitted and denied cases, cross-tenant tests, concurrency and
  performance for large directories and many grants.

## Completion checks

For each package, link acceptance cases to automated tests and record any
manual evidence still required. Run [repository checks](../development.md)
including unit tests, type checks and lint. Use real PostgreSQL/RLS integration
tests for migrations, stores and SQL. Exercise browser journeys against the
actual API and workers. Run the applicable frontend build, contract build and
route or configuration generators. Preserve existing chat, projects, integrations,
scheduled work and applications. Check audit events and notices alongside
outcomes. Update the current architecture, decisions and operator instructions
only when each behavior ships. Mark any unverified provider or deployment path.
