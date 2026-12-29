# Governed applications

Scope: enterprise-owned programs, immutable releases, run execution, dataset
snapshots, events that start runs, external actions and their approvals, the
run event ledger, and retirement of `tool_events`. Decisions:
[D18–D22](../decisions.md#d18-application-principal-and-run-context).

## Architecture

A manual request, a schedule or an [event](#events-that-start-a-run) can
start a run without a chat session or a model call. The queue records the
active release and reference time. If the release changes before execution,
the worker refuses the run.

![An application worker checks the approved release and dataset snapshots, runs DuckDB, then publishes the report and records any email action.](./application-run.svg)

Readers can open the report while an email waits for [approval](#approval).
A reviewer can turn a [reported error into a regression test](#phase-1b-authoring-ast-verification-and-regression-loop).
The author can then fix the SQL and test a candidate release without changing
the active version.

- **Enterprise ownership:** an application belongs to the `tenant` (not to an
  individual user account) with one enterprise scope. Multi-team per-audience
  slicing is deferred.
- **Three-step execution:**
  1. Backend resolves pinned `dataset_snapshots` and checks the live release,
     mandate (`mandate_version`), and Policy Center kill-switch.
  2. The backend stages the inputs and keeps the credentials. DuckDB runs
     the approved SQL with a fixed `reference_time`, `enable_external_access=false`
     and `lock_configuration=true`. By default, the worker verifies that the
     E2B sandbox blocks outbound traffic before uploading any data. The
     [opt-in local executor](#phase-2-real-data-sources-and-interim-local-executor)
     relies on the worker host for isolation.
  3. Backend validates outputs against the manifest schema/caps and publishes
     the result in a single PostgreSQL transaction fenced by `attempt_id` and
     `fencing_token`.
- **Output types:** the runner reads the column types with `DESCRIBE`. A
  `DECIMAL`, `FLOAT` or `DOUBLE` column is a `number`, sent as the nearest
  double (about 15 digits). The synthetic test comparison and the reader
  use 15 significant digits for fractional numbers and preserve whole integers.
  Round financial totals to the required scale in SQL. Cast to `VARCHAR` in
  internal SQL to keep every digit.
- **No false zero:** if inputs fail freshness or execution fails, the previous
  valid output remains current while displaying `source_snapshot_at`, `run`
  time, and `published_at` separately.
- **Freshness:** a run measures the age of an input from `source_snapshot_at`,
  or from `datasets.source_verified_at` when a later sync found that same
  snapshot (`verified_snapshot_id`) unchanged. The pinned inputs record both.
- **Configuration:** `APPLICATION_WORKER_ENABLED` defaults to `false` in the
  API process so execution runs in the separate standalone worker process
  (`apps/backend/src/application-worker.ts`) unless explicitly enabled
  in-process for single-process deployments; `APPLICATION_WORKER_POLL_INTERVAL_MS`
  sets the polling interval, and `APPLICATION_APPROVER_COOLING_OFF_MS` sets
  the minimum time in role before a newly promoted owner or admin may approve
  a release.

### Builder and maintainer access

In **Applications**, a manager (organization owner or admin) can create a
restricted CSV dataset. Its data owner uses **Manage access** to give an
active member read access and select any additional permissions.

- **Apply current and future team and personal presets** lets this person's
  [active presets](auth.md#teams-and-permission-presets) add upload or Builder
  rights on this CSV. Migration 132 leaves this off for every existing grant.
  Uncheck the option to stop applying presets here. Direct permissions remain.
  Grant submission, review and data ownership separately.
- **Upload** lets the member replace the CSV with a new snapshot. The store
  checks access before storage and again before it commits the snapshot.
- **Builder** lets the member create applications on this CSV and write
  drafts for the applications they created. Each release must use that one
  source and the E2B DuckDB executor. Event conditions and external actions
  are disabled. Creation from chat and pilot setup still require a manager.
- **Submit** lets a Builder send their own drafts for approval. The existing
  release approval rules still apply. Submission gives no reader access.

The [access decisions](../../apps/backend/src/services/applications/work-access.ts)
identify the organization, resource type, resource ID, action and reason.
The interface uses them to show controls. The API checks authority again
on writes under the membership lock. A restricted source still requires an
explicit grant, including for a manager. A source grant alone does not open
a Builder's application. Existing applications keep their member read rules.
Only managers and current maintainers can start manual runs. Only managers
can override the reference time or timezone.

The creator starts as maintainer. A manager uses **Transfer maintenance**
to offer the role to an active member. Only that person can accept. The
[handover](../../apps/backend/src/services/applications/maintenance.ts) checks
both accounts, the manager's authority and the successor's access to all
restricted inputs, including the source before the first draft. Changes to
the schedule, active release, mandate, status or maintainer invalidate an
offer. Pausing, resuming, retiring or replacing a report also cancels the
offer. A new offer identifies a paused or retired report so the recipient
knows whether deliveries are running. A manager can cancel a blocked
offer before the recipient regains access. The audit log records offers,
cancellations and acceptances.
Acceptance preserves the creator, schedule and mandate. It grants no source,
upload or authoring rights. Archive clears the former member's Builder
assignment. Rejoining does not restore it.

### Publication review

Use this workflow for a Builder application on one CSV. In the draft,
choose the input columns and types. Ignore unused columns. Use number for
amounts that can include cents and text for identifiers. Publication requires
a known type for every required column, even for releases created by API.
CSV headers must be unique when comparing ASCII letters without regard to
case. Each required header must match the release exactly in synthetic
and live inputs. Include seconds in CSV timestamps that have a time zone.
The worker also checks older snapshots before running the calculation.
The runner uses commas and double quotes with no comment prefix. It checks
the parsed row count before execution. A leading # is part of the value.
Even before the first release, tests and webhooks require access to the
Builder source. A dataset trigger still requires an input of a release.

1. In **Manage access**, the data owner grants **Review calculations for
   publication** to an independent member. A different data owner reviews
   the audience. Neither reviewer needs organization administration rights.
2. A manager adds a synthetic CSV, a reference time and one expected result
   row under **Regression test suite**. Run the test suite for the release.
   The normal release approval still controls internal runs. All active cases
   must pass against the active E2B release and each must produce one row.
   Adding a test, even for a draft, pauses publication until the active release
   passes the suite and reviewers approve the new evidence.
3. A Builder with submission rights or a manager with source access opens
   **Publication review**. Set the title, definition, labels, classification
   and active readers. Compare the proposal with the last approved revision.
   If none was approved, compare with the preceding proposal. Inspect the synthetic preview.
   Viewing is the default. Select each additional use for independent review.
4. Home links eligible reviewers to the calculation and then to the audience
   decision. Each reviewer gives a reason and either approves or requests
   changes. A request for changes ends that revision. Each new submission
   starts fresh reviews.

The [review service](../../apps/backend/src/services/applications/publication-review.ts)
excludes the application creator, release author, release submitter and
publication submitter from independent review. It applies
`APPLICATION_APPROVER_COOLING_OFF_MS` to both the organization role and
the start of the relevant reviewer or data-owner grant. Changing upload
permission or signing out preserves pending and completed decisions.
Until review ends, the submitter must retain the same membership, role and
submission rights. Migration 130 records when those rights began. A pending
submission from an earlier version requires resubmission. Removing and
restoring a review grant requires a new decision. A reviewer can inspect the SQL and synthetic
evidence here without getting access to the application's run history.

For a single-account organization, the sole organization owner who also
owns the dataset can select the self-only policy for that revision. A
second account, even one that has been archived, rules out this policy.
Removing a reviewer grant cannot enable it. Sole-owner confirmation always
requires a passkey or authenticator app.

The application role can only read and append contracts and decisions.
Each revision binds the release ID and hash, mandate, source, schedule,
test results, output and approved readers. The preview reads synthetic
values from current test results. The contract retains their references and
digest. Identical passing reruns keep the approval. A failed test, changed
fixture or result, fixture removal, release, schedule, named reader membership or reviewer authority
invalidates earlier decisions. The worker, tests and review use the same
input types and the stricter of the source and release freshness limits.
After migration 129, existing contracts with the previous evidence digest
require fresh review for future deliveries. Authorized history remains available. Switching back to an
earlier release requires a new review. The audit log records submissions,
decisions and stale revisions without test rows.

### Team report audiences

In **Publication review**, choose named readers or one team under **Report
audience**. A submitter can select a team they manage. Organization owners
and admins with submission rights can select any team in their organization.
The list shows rules with 1 to 100 active readers. Only organization owners
and admins can include subteams. Pending seats and manager-only assignments
give no access. The preview
shows each reader. Both independent reviewers must approve the revision.

The [audience service](../../apps/backend/src/services/applications/publication-audience.ts)
checks the roster at submission and before each decision. A change to the
eligible roster requires another preview and submission. Migration 137 gives
each assignment a unique ID. A **fixed direct** revision requires the same team
assignment and account membership at delivery and on each read. The
membership key includes the assignment ID so older services that only
recognize named readers deny these grants.

- Removing a member ends access to that team's report history immediately.
  The removal preview counts reports the person will lose. It separately
  counts reports where only earlier results depend on this assignment.
  Remaining readers keep access. Delivery pauses if none remain.
- Adding or reinstating a member gives no report access. Submit a new revision
  to include them. After approval they can read new results. Old links stay
  closed. The revision comparison identifies people who need renewed access.
- A named audience is independent of a team. Switching to named readers
  clears the team selection and requires a new decision for each revision.
  Neither audience gives access to the CSV, application or review.

**Continuing direct members** includes current and future members.
**Continuing with subteams** also includes members at every depth.
These rules grant earlier editions signed under the same uninterrupted
rule. A change of team or mode closes the earlier history. A member with
two paths keeps access through the remaining path when one ends. Switching
between fixed and continuing audiences closes earlier links as well.

Teams previews the people who will gain or lose continuing access before
a roster change or move. A delegated addition that grants access waits
for an owner or admin. A change that would raise a continuing audience
above 100 readers is refused. Source withdrawal retires that rule and
its limit. Withdrawing one edition leaves the rule in effect. While the audience
is open, rejoining through a new approved seat can restore continuing
history. Reactivating an account alone cannot. Migration 139
binds eligibility to the account's audience epoch on assignment or approval.
Suspension also invalidates an outstanding admission preview. For each
report that gains readers, the preview and commit check the signed
approval against the proposed roster, current reviewer authority, mandate,
release and evidence. A stale approval blocks new admissions. Existing
readers retain authorized history and can still be removed. A valid
approval can admit the first member after a team becomes empty. The team
change audit records contract and member IDs for continuing access gains
and losses. Fixed team removals record the team and member. A subteam
move also checks that affected seats and account epochs are unchanged.

### Close a continuing audience

In **Applications**, the CSV data owner can select **Review audience**
under the dataset. In **Publication review**, select **Close to new readers**
on the last approved revision. Check the readers, give a reason
and confirm. The owner can close an empty audience or a suspended report
so the rule no longer blocks a team addition. Closing cannot restart a
suspended report or restore a withdrawn edition.

- Eligible readers keep history and receive future editions. A reader
  keeps access while at least one assignment they held at closure still
  qualifies. A removal, a move out of scope or account suspension ends
  the affected access. Rejoining or moving back cannot restore it.
- New team members gain no access. If no eligible readers remain, delivery
  pauses. To expand the audience, submit a new revision for calculation
  and audience approval. A proposal pending at closure must be resubmitted.
  New readers can see editions from the new approval onward. The closure
  still protects older editions, even if the new approval uses the same team.
  When a team change removes access only to those editions, the preview
  shows this loss separately and the audit records the affected approvals.
- The server checks the owner, signed revision, latest proposal and every
  eligible assignment under the membership and application locks. A change
  requires another preview. Migration 142 stores the decision and reason
  separately from the remaining assignments. The audit event records the
  report, revision, contract and reader count. See the [upgrade steps](../operations.md#upgrade-to-report-audience-closure).

### Report lifecycle

Open **Applications → Report governance**. CSV data owners can search by
dataset or report, filter by delivery setting and open the signed report.
The list shows the last delivery time, including deliveries later withdrawn.
**Enabled** means the owner permits delivery. Approval, eligibility, input
quality and execution checks still apply. A new approval or release does
not clear a pause.

In **Publication review**, check the approved revision. Select a change,
give a reason and confirm the effect. Each change requires
[identity verification](sensitive-changes.md#data-routes).

- **Pause delivery** stops scheduled calculations and event triggers.
  Core cancels queued automatic runs and discards pending events.
  Runs already executing can finish. Their results stay internal, even
  after a retry or resume. The validation button sends `internalOnly`
  so a concurrent resume cannot turn a manual check into a delivery.
  If the signed revision from enqueue time is still valid and matches
  the release and time zone, a manual check validates the source snapshot
  and the single result row against that revision. Otherwise the run
  checks the calculation only. The history and saved output mark held
  runs **Internal only**. The current and historical outputs show
  which check ran for a manual validation. A newer validation can remain
  the maintainer's current calculation while an eligible scheduled run
  delivers a separate result to readers.
  The audience rule continues to apply. Use
  [Close to new readers](#close-a-continuing-audience) to stop admissions.
- **Resume delivery** checks the latest signed approval, current reviewer
  authority, evidence and eligible readers. The next scheduled run uses
  the next future slot in the report time zone. Core uses the database
  clock for the resume time and next slot. It skips missed dates.
  A skipped update is visible on the saved result. A failed refresh
  remains unresolved until a delivery covers the missed reference time.
  Manual reports still require a manual run. If the signed revision cannot
  resume, the review page explains why before identity verification.
- **Retire report** permanently stops publication and automatic runs,
  ends pending review and closes an open continuing audience. Eligible
  readers keep access to saved editions. Removal and withdrawal still
  apply. The review page shows the last approved revision and identifies
  any later proposal that never received approval. A new report requires
  a separate application.
- **Replace report** retires the report and links one successor. A data
  owner can also add a successor after retirement. Select a different
  active report on the same CSV with a current approval and an available
  delivery under that approval. Old links keep their original destination.
  The reader sees a separate link only while authorized to read a live
  edition under the successor's current approval. A pause or retirement
  can stop future deliveries without removing this link to saved editions.
  The general report link can point to the replacement before the first
  delivery or after all editions have been withdrawn. If the old approval
  is stale and no edition is available, the page omits the old report
  details. An exact withdrawn link still shows only the withdrawal.
  No access transfers.

Returning to the tab checks access again. If the review is unchanged,
the page restores the owner's draft reasons and selected successor.
Cancelling verification also preserves the draft. If the access check
fails temporarily, the page hides report data until access is confirmed.
Loss of access clears the draft. The owner must confirm the change again.

The owner can inspect the 100 most recent **Delivery changes** for a report.
Each entry shows the actor, time, approved revision, action and reason.
The general audit event and organization owner notice omit the reason.
[Migration 143](../../apps/backend/db/migrations/143_report_lifecycle.sql)
stores the setting, held runs and decision history. The lifecycle write
uses the same membership and application locks as delivery. A stale
confirmation requires another review. See the [upgrade steps](../operations.md#upgrade-to-report-audience-closure).

### Reviewed uses

An independent calculation reviewer checks the query. The data owner checks
the result class, audience and each selected use. A continuing rule or an
additional use requires explicit confirmation. A sole owner can approve
only a view for themselves. The source keeps its existing restrictions.

| Result class | Optional uses |
|---|---|
| Internal | Inbox, project link, private question, CSV |
| Confidential | Inbox, project link |
| Restricted | Inbox |
| Highly restricted | None |

For each edition, Core applies the highest classification and the intersection
of uses across all subsequent approvals including its own. A new permission
requires a new delivery. Every route checks live membership and withdrawal.

- **Inbox** shows up to 30 recent links from the last 30 days to recipients
  at delivery. Later admissions can read continuing history without receiving
  retroactive notifications. This channel sends no email. The edition
  suffix distinguishes corrections with the same reference time in Inbox,
  projects and the reader.
- **Download CSV** exports the class, reference time, labels and values for
  one approved edition. The resource read limit applies to downloads.
  The audit records the export. An external copy cannot
  be recalled.
- **Ask privately** sends one question, the report title and approved field
  labels to the configured utility endpoint. Configure an endpoint trusted
  for Internal data and tell users about its retention policy. Core sends
  no field values, conversation, source records or SQL. Core declines the
  request if the question, title or labels match a known credential pattern.
  This check cannot detect every secret. The model selects
  a field or the definition. The UI shows that exact content after another
  access check. Unsupported requests and model failures return a fixed
  message. There is no provider fallback. The audit records the publication
  ID. Core stores no conversation for this operation.
- **Share in a project** lets an editor choose an active project and confirm
  the destination and audience rule. Migration 140 stores one reference per
  project and edition. The project lists the link only while the viewer has
  both project access and the reviewed report permission. Following a link
  checks report access again. The link grants no rights and includes no
  question or answer. Editors who can read the result can remove the link
  without changing the report audience. Tenant or project deletion removes
  its references.

**Delivery history** in Publication review traces up to 50 deliveries from
CSV version through release and revision to run, output and publication.
It shows the recipient count at delivery, recorded exports and withdrawal state.
Use the maintainer's refresh tasks to investigate missed runs. The withdrawal
preview also identifies additional readers recorded after delivery and
people who received an export. This evidence depends on retained audit events.

### Result delivery and withdrawal

**Review complete** permits future runs to publish one result row to the
approved readers. A pending revision leaves the last completed review in effect.
At enqueue, the [store](../../apps/backend/src/services/applications/application-store.ts)
records that contract on the run. A queued run cannot acquire a later
approval, even on retry. The worker checks the signatures, authority, test
evidence, release and audience at claim and again at commit. If the approval
is stale at claim, only internal execution remains available. Migration 131
keeps the original audience for refresh status and stores the permanent
delivery block separately. Older runs whose audience was already cleared
cannot recover that history. If approval changes
during execution, the attempt cannot publish. The failure records that
review is required. Activating or rolling back a release cancels queued runs
on older releases. A timezone override runs internally only. The run list and saved
output mark calculations without a bound approval and those blocked at
claim as **Internal only**. A newer validation can remain current while
an older run saves its calculation in history.

The [delivery service](../../apps/backend/src/services/applications/publication-delivery.ts)
requires one row in the complete result and one in the preview. It checks
the pinned CSV version, checksum, time and freshness, then pairs each value
with its approved label and type. Only numeric, boolean and date or timestamp
columns qualify. The worker checks the lease again when it settles the
winning attempt. The internal output, reader result and audit events commit
together. Migration 138 records the eligible team readers at delivery so
the withdrawal preview can list them after a roster change. A unique run
key prevents duplicate results. Retention can release
the input file without changing the publication or its dates.

- `GET /publications/:publicationId` reads one exact result.
  `GET /reports/:applicationId/publications` returns up to 100 authorized
  results in descending reference time. Both use the same permission
  check and send `private, no-store`. A fixed reader must still hold the original
  membership and appear in every subsequent approved audience. Suspension
  ends the grant. Reinstatement and a later audience expansion cannot
  reopen an earlier result. Ordinary mandate revocation stops new work
  and preserves authorized history. Source, review and run routes keep
  their own access checks.
- On **Applications**, the data owner selects **Withdraw results** on the
  CSV. Select a result or the whole source. Check the affected reports,
  results and recipients, give a reason and confirm. If a result contains
  unsafe source data, withdraw the source. Otherwise the next run can
  publish the same data again. To change the audience, submit a new revision.
  When approved, it immediately closes old links for removed readers.
- Through the API, a dataset owner sends `{ "kind": "source" }` or
  `{ "kind": "publication", "publicationId": "…" }` to
  `POST /datasets/:datasetId/withdrawals/preview`. Inspect the affected
  reports, outputs and recipient IDs. Send the same scope as `scope`,
  the returned `impactHash` and a `reason` to
  `POST /datasets/:datasetId/withdrawals`. Review the impact again on
  conflict. A new read or export does not invalidate the confirmation.
  The transaction records the latest recipients, exports, reason and impact, and blocks
  reads immediately. It cannot recall copies outside Core.
- Withdrawing a single result leaves other results and future runs alone.
  Source withdrawal covers every report on that CSV through the reviewed
  snapshot version. Upload a replacement and obtain fresh approvals to
  resume delivery. The worker excludes withdrawn versions even when a
  correction has an earlier source time. The source owner can withdraw access without a new
  step-up. This operation can only restrict distribution.

Reader checks use a shared membership lock. For five minutes after a read,
repeated checks by the same member for the same list of results reuse the
read record. The audit covers the full response, including history.
Questions and project operations check access without recording a result
read. Routes that issue audited values or CSV do not serve HEAD requests.
Migration 141 indexes disclosure events by organization and event type.

The audit trail identifies deliveries, reads, questions, project links, exports and withdrawals
without recording values. The immutable contract identifies the recipients
and reviewed release. The publication links the run, output and snapshot.

### Reading a shared report

The [reader service](../../apps/backend/src/services/applications/report-reader.ts)
uses the same audience and withdrawal checks as result delivery. These GET
responses use `private, no-store`. Reads of results record the publication IDs.

- `/reports` lists one live result per report for the signed-in reader. Home
  links to that exact publication. When the first refresh fails or is late,
  Home links to the approved title without a value. This includes the first
  update after replacement approval when all earlier results were withdrawn.
  If a new approval adds readers without history, the maintainer can retry
  their first failed delivery. Existing readers can still see prior editions.
  A queued or running job keeps its due time until it finishes.
  Withdrawal leaves earlier resolved failures closed. A later missed refresh
  can appear alongside the withdrawal warning. An internal output that
  supersedes a scheduled run does not count as a delivery. A corrected
  release or approval preserves outstanding scheduled updates. Only a result
  covering the missed reference time or a later time resolves the failure.
  This also applies to a failed first delivery followed by a backdated result.
  A manual failure counts as a first failure on a weekly report only for
  readers who had no available edition at the time of the failure.
  The database records the finish time after the run acquires its locks.
  A withdrawal during the wait counts when the run finishes.
  Withdrawing an edition later cannot create a new retry task for that run.
  Readers must have retained access across every intervening revision.
  If a newer result was withdrawn, the
  remaining result carries a warning.
- `/reports/:applicationId` selects the latest permitted result. Before the
  first delivery an approved reader can see the title, schedule and contact
  while the contract is valid. A failed first refresh leaves the value absent.
- `/reports/:applicationId/periods/:publicationId` selects exactly that result.
  The reader can browse up to 100 recent authorized results. An older direct
  link also includes its requested result. An eligible reader opening a
  withdrawn result receives only its withdrawn status. An unknown link,
  mismatched report or missing audience grant returns the same 404.
- The reader sees the approved definition, values, classification, source
  verification, reference, execution and publication times. A failed refresh
  preserves those times. The approved schedule determines when a refresh is
  late. The input age limit applies when the worker runs. A paused schedule
  or revoked mandate has no next update.
- The contact comes from the current active maintainer. The email link
  leaves the subject and message blank. When no maintainer is available,
  the page directs the reader to the organization owner.
- An authorized author or current maintainer can copy the period link from the application when
  its current output has a live publication. The author needs a separate
  reader grant to follow the link.

### Report continuity and recovery

Home loads [report tasks](../../apps/backend/src/services/applications/report-continuity.ts)
from `GET /report-tasks` independently of chat. A maintenance offer appears
for the proposed successor. If a CSV application has no active maintainer,
the organization owner can use **Transfer maintenance** from Home. This task
contains the application name, schedule and handover information. It gives
no access to source data or report values. A valid schedule continues while
the successor considers the offer.

When an administrator checks a departure, the preview distinguishes a
named reader from a team reader. Other eligible team readers can continue
under the existing approval. If the last reader leaves an open continuing
audience, delivery needs another eligible member. A closed or fixed
audience with no readers needs a new approval. A departing reviewer
always requires a new review for future publication. If the source was
withdrawn, the preview excludes reader-only assignments and invalidated
proposals. For remaining responsibilities it calls for a replacement CSV
and a new approval.

For a reviewed report, the current maintainer sees a late schedule, a failed
refresh or an internal calculation that did not publish. A failed ad hoc
run does not mark a delivered weekly report as failed. If delivery loses
approval, readers see paused updates. Home routes a new review to eligible
submitters. The maintainer can retry after approval. A lost source grant
leaves only a request to contact the data owner. To recover a missed update:

1. Open the report under **Reports that need attention**. Compare the failed
   run time with the source time of the last publication.
2. For stale or invalid input, check the dataset name. Choose the replacement
   CSV and enter its source time in your local time zone. Select **Upload CSV**.
   This updates the shared source. If the control is absent, ask the data
   owner to upload the file or grant you upload access.
3. If the calculation succeeded without delivery, ask the author or an
   administrator to check the current approval. A departed reviewer or reader
   can require a new revision. A missing worker must be restored before retry.
4. Select **Retry refresh**. This starts a new manual run at the current
   time with the latest eligible snapshot. Check the reporting period if
   the original deadline was in a different week. The alert stays during
   execution and clears when a new publication covers the missed update.

The retry sends `retryRunId` to `POST /applications/:applicationId/runs`.
Under the application lock, the store checks the current maintainer, failed
run, source access, approval and absence of another pending run. A stale
retry returns a conflict. The run ledger records the original run ID. Normal
worker checks still apply at claim and publication. A maintainer cannot set
an arbitrary reference time or timezone.

### Execution availability

Configure the same executor and template on the API and worker. E2B needs
both sandbox settings. The local executor requires explicit opt-in and a
release that names it. Neither executor requires a model. A standalone
worker and its API use the same dedicated Redis database. The worker
announces each runtime every 15 seconds. A signal expires after 45 seconds.
For development without Redis, use the in-process worker.

Before advertising E2B capacity or taking work, the worker checks that its
API key can read the configured template and that a ready build exists.
For a tagged template it checks that tag. A rebuild can leave the previous
default build available. The check uses a read-only E2B request with a
three-second timeout. It sends no tenant data and creates no sandbox.
Each process shares the result for 30 seconds. The API checks its own
credentials before running release tests. A failed check returns HTTP 503
for those tests without recording a failed calculation.

If E2B refuses to start a sandbox after a successful check, the process
marks E2B unavailable immediately. The worker releases the reservation and
returns the run to the queue without using a retry, unless the release
changed or automatic delivery was stopped. The attempt remains in the
ledger. Repeated launch failures double the delay between checks from 30
seconds to 15 minutes per process. A successful launch resets the delay.
After launch, the worker does not replay a failed execution automatically.

Release tests return HTTP 503 and keep the prior evidence when the sandbox
cannot start, its network cannot be verified or the result cannot be read.
A started test still counts against the time budget. Invalid fixtures,
Python command failures, oversized results and output mismatches count as
failed tests and can invalidate approval.

If the check fails, the worker stops renewing its E2B signal. Other workers
can still serve the same template. The last signal can remain visible for
up to 45 seconds. An embedded worker uses its most recent check and drops
a result older than one minute. Local execution remains independent.
During an upgrade, replace the workers as well as the API. The updated API
ignores E2B signals from older workers that did not check the template.

The API checks availability before admitting a manual run. It returns 503
if there is no matching worker. A worker can still stop after admission.
Pending runs, schedules and events wait for a compatible worker. Workers
compare executor kind, engine version and template version before taking
a batch, so paused work cannot fill all the slots. If local execution is
enabled, startup checks the configured Python interpreter in isolated mode
for DuckDB 1.2.2. Install that version in the interpreter environment
before enabling local execution.
Stored reports remain readable. The report page shows paused updates and
lets readers check again. The public readiness probe checks core service
availability independently of these optional services.

## Run event ledger and `tool_events` retirement

### Run event ledger (`application_run_events`)

- Every application run and attempt records structured OpenTelemetry-shaped
  events (`trace_id`, `span_id`, `parent_span_id`, `event_type`, `severity`,
  `duration_ms`, `error_class`, `attributes_json`) in the tenant-scoped table
  `application_run_events`.
- `attributes_json` is passed through `redactSecrets()` before persistence
  ([persistence invariant](../security.md#persistence)).
- Events record run claim, attempt fence/lease, input snapshot selection,
  executor startup/duration/byte telemetry (for D-10 measurement), Policy Center
  kill-switch checks, transactional publication, and user error reports.

### Retirement plan for `tool_events`

- **Why `tool_events` cannot be reused:** `tool_events` requires non-null
  `session_id`, `user_id`, and `runtime_id` with `ON DELETE CASCADE` to
  `sessions` (`001_init.sql`, `036_tenant_scoped_session_foreign_keys.sql`), and
  no production code writes to `ToolEventStore.create`.
- **Retirement plan for `tool_events`:**
  1. Replace any new run telemetry with `application_run_events`.
  2. Keep existing `tool_events` rows under the current retention window, then
     remove `admin-session-timeline.ts` reads of `tool_events`, `ToolEventStore`,
     and drop `tool_events` via deferred SQL after all backend replicas stop
     referencing it.

## Phase 1B authoring, AST verification, and regression loop

- **AI authoring from chat (`POST /applications/from-session`):** extracts
  deterministic DuckDB SQL, typed manifests (`requiredColumns`,
  `requiredNonNullColumns`, `columnTypes`, `outputColumns`, `limits`), metric
  definitions, and proposed test cases from an authorized chat session after
  `redactSecrets()` removes the credentials.
- **SQL AST validation (`analyzeApplicationSqlAst`):** parses queries with
  `pgsql-ast-parser` (MIT) and enforces single-statement read-only `SELECT`/`WITH`,
  top-level `ORDER BY`, strict wildcard and ambient-time bans, and lexical
  column/table lineage across CTEs, joins, and subqueries.
- **Principle 12 test cases and error-report loop:** synthetic test fixtures
  live in `application_test_fixtures`, separate from `application_releases`.
  Reviewers convert `application_error_reports` into active test cases via
  `POST /applications/:applicationId/error-reports/:reportId/convert-to-test-case`,
  run them against candidate releases via `POST .../releases/:releaseId/run-tests`
  before D-3 approval, and can erase fixtures (`.../erase-fixture`) to mark the
  test `unavailable` without modifying any immutable release revision.
- **D-10 E2B measurement protocol:** run
  `E2B_API_KEY=<key> E2B_TEMPLATE_ID=<pinned-duckdb-template-id> pnpm --filter @cogniplane/backend exec tsx src/scripts/measure-e2b-duckdb.ts`
  (single-sample measurement per dataset size; repeat across multiple trials for
  production capacity planning) to benchmark startup latency, execution duration,
  input/output volume, and estimated cost across 100 / 1,000 / 10,000 rows.

## Phase 2 real data sources and interim local executor

- **Organization-owned proxy MCP ingestion (`DatasetIngestionService`):** `datasets`
  with `source_kind = 'proxy_mcp'` require step-up (`dataset.proxy_create`) + owner
  notice on registration, pull incremental pages from a published, enabled,
  organization-scoped (`credential_scope = 'organization'`) proxy MCP server using
  `v3` application-principal signatures (`signProxyHeadersV3`), verify
  `readOnlyHint = true` (`ProxyToolMetadataCache`) and live Policy Center
  rules (`ApplicationPolicyGuard.checkDatasetSyncPolicy`) before every RPC page,
  enforce fenced sync leases (`lease_expires_at`, `fencing_token`) and
  monotonic cursors, deduplicate upserts and `deletedColumn` tombstones by
  `idColumn`, preserve `last_cursor` across outages, and record fixed
  operator-safe error messages without exposing raw upstream diagnostics.
  - **Pages:** `hasMore` decides when the source sends it. Without it, a
    non-empty page with a new `nextCursor` means more data, whatever the page
    size. A source time more than 60 seconds in the future fails the sync.
  - **Limits:** a sync reads at most 250 pages (`DEFAULT_MAX_PAGES_PER_SYNC`)
    and a dataset holds at most 50,000 rows (`DEFAULT_MAX_ROWS_PER_SYNC`), so
    the default page size of 200 can fill it. The [upload size
    limit](projects-and-files.md) also applies. A sync over a limit fails and
    saves no progress.
  - **No change:** a sync that finds no change, or that gives identical content
    (the same checksum), publishes no snapshot. It records `source_verified_at`.
  - **Retention:** the file of a replaced snapshot is deleted after 30 days
    by default; its row stays ([retention](data.md#retention-and-deletion)).
  - **Scheduling:** `ApplicationRunWorker.syncTick` runs due syncs apart from
    application runs: at most 4 at a time in a worker, one for each tenant. A
    shutdown aborts them, and they are due again at once. A sync that loses its
    lease retries at once, then backs off.
  - **Revocation:** a revoked source (server disabled, policy block, tool not
    read-only) turns `sync_enabled` off. A manager turns it on again with
    `PUT /datasets/:datasetId/sync-schedule`: step-up (`dataset.sync_enable`),
    owner notice and audit event. Turning it off needs no step-up.
  - **Connector settings:** only managers and the dataset's `data_owner` read
    `sourceConfig` and the cursors.
- **CSV checks and quality tier:** `DatasetStore.uploadCsvSnapshot` checks the
  structure of each CSV (one header row, unique column names, the same number of
  columns in each row), infers the column types, and stamps `quality_tier =
  'silver'`. Older snapshots can have `'unclassified'`.
- **Restricted dataset sensitivity & explicit grants (`fact 22` vs D17):**
  datasets with `sensitivity = 'restricted'` require an explicit row in
  `dataset_access_grants` (`data_owner` or `reader`, joined to live
  `tenant_memberships`) even for tenant owners and admins across catalog listing,
  detail, authoring, release lifecycle, run outputs/events, and error/test
  flows. Every authorized read emits `application.restricted_dataset_accessed`.
  Grant changes lock membership before the dataset. A suspended owner retains
  the grant and does not count toward the minimum of one active data owner.
  If all data owners are unavailable, an organization owner can assign an
  active member. Application creation and release submission also check the
  caller's current role, session and applicable grants under the membership lock.
- **Interim `local_duckdb` executor (`D-10` interim option):** when E2B sandbox
  capacity benchmarks are not yet completed, manifests may select
  `executor: 'local_duckdb'`, routed by `CompositeApplicationExecutor` to
  `LocalDuckDbApplicationExecutor` (opt-in via
  `APPLICATION_LOCAL_EXECUTOR_ENABLED=true`, default `false`, using
  `APPLICATION_LOCAL_EXECUTOR_PYTHON` defaulting to `python3`). It resolves its
  own runtime template metadata (`local-duckdb`), runs the DuckDB runner script
  via `python3 -I` in an ephemeral secret-free directory with wall-timeout
  process-group termination, and keeps `e2b_duckdb` as the default isolated
  executor. **Security caveat:** `local_duckdb` executes inside the worker OS
  context without kernel network namespaces or container cgroup memory limits,
  so enable it only in local dev or worker-isolated deployments.
- **Warehouse direct-read & lakehouse roadmap:** see
  [dataset-warehouse-and-lakehouse.md](./dataset-warehouse-and-lakehouse.md).

## Phase 3 events, approvals and external actions

Migration: `apps/backend/db/migrations/116_application_events.sql`. [Upgrade
order](../operations.md#upgrade-to-application-events-and-actions-migration-116).

### Events that start a run

- `application_triggers` holds two kinds, at most 20 for each application:
  - `dataset_refresh`: a new snapshot of an input dataset. The run has the
    trigger kind `data_event`.
  - `webhook`: a signed request from a system outside. The run has the trigger
    kind `webhook`.
- A trigger can be turned off, not deleted, because its events hold the keys
  that find duplicates.
- An event is a row in `application_events`. It exists before anything acts on
  it: the refresh event is written in the transaction that publishes the
  snapshot, and the webhook event is committed before the sender gets `202`.
- **At most one run per event:** the key (tenant, trigger, `dedup_key`) is unique. The
  `dedup_key` is the snapshot id or the `webhook-id` header. The key
  (tenant, `application_runs.trigger_event_id`) is unique too, so two workers
  cannot make two runs from one event.
- `ApplicationTriggerStore.processEvent` turns an event into a run:
  - The run queue is full (20 runs): the event waits and is tried again, after
    at most 5 minutes.
  - A newer refresh of the same dataset waits or has its run already: the older
    event becomes `superseded`, because a run reads the latest snapshot.
  - The application cannot run, or the trigger is off: the event becomes
    `discarded`, with the reason in `error_code`.
- Only owners and admins manage triggers and read events. They need a grant for
  each restricted input dataset, as for the application page. Turning a trigger
  off needs no grant. Each change reads the role and the session again under the
  membership lock.
- A run does not read the webhook payload. The payload is for people who check
  what arrived.

### SQL condition

`eventCondition.sqlQuery` in the manifest returns one row with one boolean
column, `should_run`. It passes the same SQL checks as the report, but needs no
`ORDER BY`. A `LIMIT` or an `OFFSET` needs an `ORDER BY` in the same `SELECT`,
because an arbitrary row must not decide. The condition runs in the same sandbox
before the report, and only for a `data_event` run.

| Answer | Run |
|---|---|
| `TRUE` | The report runs. |
| `FALSE`, `NULL`, no row, or a value that is not a boolean | `cancelled`, `event_condition_not_met`. The previous report stays. |
| More than one row, or an SQL error | `failed`. |
| The executor gives no answer | `failed`, `event_condition_not_checked`. |

### Signed webhooks

`POST /webhooks/:tenantId/:triggerId` (`routes/application-webhooks.ts`) follows
[Standard Webhooks](https://www.standardwebhooks.com): the headers `webhook-id`,
`webhook-timestamp` and `webhook-signature` (`v1,` and HMAC-SHA256 in base64),
and a secret that starts with `whsec_`.

The route has no session. It works in this order:

1. The IP limit. Then the path and the headers (`400`).
2. The signature over the exact bytes, with a tolerance of 5 minutes. An unknown
   webhook, a webhook that is off and a bad signature all get the same `401`.
3. The limits of the webhook and the tenant (`429`).
4. The duplicate check. A duplicate gets `202` with `duplicate: true`, also when
   the application is stopped.
5. The application can run (`409`), and the body is JSON (`400`) of at most
   256 KB (`413`).
6. Credentials are removed with `redactSecrets()`, on the parsed JSON, so also
   by field name. A number with more than 15 digits is kept as a string.
7. The event is stored, if the secret that signed it is still valid (`401`
   otherwise). Only then the sender gets `202`.

More rules:

- A webhook with 1,000 events that wait refuses new ones (`429`,
  `event_backlog_full`).
- When the rate limiter fails, the route answers `503`
  ([rate limits](data.md#rate-limits-and-quotas)).
- The secret is [encrypted](../security.md#secrets-and-encryption). The API returns it
  once, on creation and on rotation. After a rotation the old secret works for
  24 hours, unless the manager stops it at once (`revokePrevious`).
- To create a webhook, to turn it on or to replace its secret needs step-up and
  tells the owners ([data routes](sensitive-changes.md#data-routes)).

### External action

A manifest can hold one action (`actions`, at most one entry). The only kind is
`email`: a fixed subject, a fixed message and 1 to 20 members as recipients. The
email adds the application name, the report time and the row count. It holds no
report rows and no link.

- The action is in the release, so two people review it before it can run
  ([D19](../decisions.md#d19-application-release-approval-and-two-person-governance)).
  A release with a new or changed action counts as wider.
- Members do not see the action or the condition: the API removes both from the
  releases that it sends them.
- The action row (`application_run_actions`) is written in the transaction that
  publishes the report. The report is current at once, also when the action
  waits.
- `onlyWhenRows` skips the action for an empty report.
- **Idempotency:** each email has the key `<action id>:<user id>`, unique in
  `email_outbox`. The outbox delivers at least once, so a process that stops at
  the wrong moment can send an email twice. Both have the same `Message-ID`, and
  many mail servers then show one.
- Before it queues the emails, the backend reads the recipients again. It leaves
  out a person who left, whose account is not active, or who has no grant for a
  restricted input dataset. With nobody left, the action is `failed`
  (`no_eligible_recipients`).
- Email must be [on](email.md). With email off, the API refuses a release draft
  that has an action (`409 email_unavailable`).

### Approval

An action with `requiresApproval` waits. Its run has the status
`awaiting_approval`, and holds no worker, sandbox or run slot.

- Managers decide in `/applications/approvals`, or with
  `POST /application-actions/:actionId/decision`. They get an email with no
  details, at most one every 15 minutes.
- The approver is an active owner or admin past the cooling-off time. The person
  who started the run cannot approve while another such manager exists. To
  approve or to reject, a manager needs a grant for each restricted input
  dataset. A manager without one still counts, so the approval waits until a
  data owner gives the grant ([D19](../decisions.md#d19-application-release-approval-and-two-person-governance)).
- An approval checks again, in one transaction with the emails: the deadline,
  the release hash, the mandate, the active release and Policy Center.

| What happens | Action | Run |
|---|---|---|
| Approved | `dispatched` | `succeeded` |
| Rejected | `rejected` | `refused` |
| Deadline passed (`approvalTtlMinutes`) | `expired` | `refused` |
| A newer report is published | `cancelled` | `cancelled` |
| Mandate revoked, or another release is active | `cancelled` | `cancelled` |
| A Policy Center rule blocks it | `cancelled` | `cancelled` |

- The deadline does not depend on the worker: the approval checks the database
  clock just before it queues the emails, after every wait for a lock. The worker
  only closes old requests.
- A revoked mandate also takes back approved emails that are not sent yet.
- To stop only the actions, and keep the reports, add a Policy Center `block`
  rule for the category `application_actions`, in the mode `enforce`
  ([Policy Center](policy-center.md#rules)). A rule that blocks the severity
  `file_change` for every tool stops them too.
