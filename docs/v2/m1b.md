# M1B — Acme financial reporting

[Plan](README.md) · [Work packages](backlog.md#m1b) · [Verification](verification.md#m1b)

**Exit condition.** An analyst without an administrative role publishes an
approved weekly summary to an executive who has no source grant. The executive
can read it without AI, tell when it is stale and find a responsible person.
After the analyst leaves, a new maintainer handles the next refresh.

## Reuse and change

Keep the [existing application worker](../../apps/backend/src/services/applications/application-run-worker.ts),
immutable releases, snapshot selection, mandate checks, fenced publication,
scheduled runs and event ledger. Existing runs already operate without chat.
The new work is to authorize business authors, assign maintainers and deliver
a distinct result to a reviewed audience.

In B1, a data owner can grant a member permission to build applications on
one CSV. Upload and submission each need a separate grant. The first author
maintains the application until a successor accepts a handover or a manager
reassigns the work during archive. See [Builder and maintainer access](../architecture/applications.md#builder-and-maintainer-access).

B2 adds [publication review](../architecture/applications.md#publication-review).
The existing release check still governs internal execution. After it passes,
the Builder can propose a one-row result for named readers. Home links
eligible reviewers to a separate page. Completing both decisions records
the approved terms. B3 adds [result delivery and withdrawal](../architecture/applications.md#result-delivery-and-withdrawal).
The worker checks those terms at claim and commit. Readers can retrieve
an authorized result and history through the API. B4 adds [shared reports on Home and a reader page](../architecture/frontend.md#shared-reports).
An author can copy a link to one published week. Readers can move between
authorized weeks or open the latest result. Each visit checks access again.
B5 adds [report recovery](../architecture/applications.md#report-continuity-and-recovery)
and [departure impact](../architecture/local-accounts.md#handover-and-archive).
The [continuity fixture](../../apps/backend/src/integration/report-continuity.integration.test.ts)
checks the original CAD 120,000 link after the handover, the next CAD 130,000
publication and the CAD 140,000 recovery.

[Application detail](../../apps/backend/src/services/applications/application-store.ts)
checks input access. The [detail response](../../packages/shared-types/src/schemas/applications.ts)
combines outputs, release records, runs and tests. Keep that interface for
authorized work on the application. Give readers a separate contract and a
dedicated page, as described in the [publication decision](../adr/0001-v2-publication.md).

## Reproducible example

Use test data only. Set the reference time to Monday 7 December 2026 at 09:00
UTC. Acme's reporting week is the preceding Monday through Sunday in UTC.
The restricted CSV contains three booked transactions and one pending item.

| Date | Transaction | State | Amount in CAD |
|---|---|---|---:|
| 2026-11-30 | AC-01 | Booked | 60,000 |
| 2026-12-02 | AC-02 | Booked | 45,000 |
| 2026-12-06 | AC-03 | Booked | 15,000 |
| 2026-12-06 | AC-04 | Pending | 9,000 |

The single approved row for **Weekly booked revenue** is 30 November to
6 December, **CAD 120,000**. Sum booked amounts only. State the currency,
date interval and excluded pending items. The source was verified at 08:30
UTC. The run used 09:00 as reference time and published at 09:05. These times
have different meanings. Use an illustrative 24-hour input freshness limit
for this weekly run. Show the next expected publication separately.

| Person | Responsibilities in this example |
|---|---|
| Alex, organization owner | Provides accounts and assigns the initial capabilities. Has no implied right to inspect transactions in the target model. |
| Priya, Finance analyst | Builder who uploads the approved source, authors and submits the calculation. Initial maintainer. |
| David, reviewer | Verifies definition, expected result and release evidence with the required data grant. |
| Léa, data owner | Controls the input grants and approves what information may reach which readers. |
| Sarah, executive | Named Consumer. Reads the summary and freshness, with no source or operation rights. |
| Noor, successor | Accepts operational responsibility. Léa separately authorizes Noor to upload a replacement CSV for this dataset. Noor can retry this application's refresh. |

Also seed a second organization with a similarly named report and a separate
one-person installation for isolation and solo tests. Keep fixtures out of
production setup.

## Publication contract

A report has a stable identity. Each approved contract defines which future
runs of one immutable release may supply results. Each publication identifies
one specific output and the contract revision that allowed it. A link to a
particular week must never silently follow the latest run.

| Contract field | Acme example |
|---|---|
| Identity and provenance | Organization, application, immutable release ID and hash, mandate version, source references, contract revision and responsible people |
| Permitted shape | Week start, week end, booked revenue in CAD. One aggregate row per week. No transaction IDs, free text, drill-down or arbitrary filters. |
| Meaning | Booked items in the specified UTC week. Currency, exclusions, metric definition and approved reader-facing labels. |
| Distribution | Named Sarah by immutable user ID. In-product viewing only. Export, email delivery and assistant access disabled for this trial. |
| Classification | Restricted inputs. Data owner explicitly approves the bounded result and its target classification. Unreviewed outputs inherit source restrictions. |
| Timeliness | Expected schedule, input freshness limit, timezone and last-good-result behavior. |
| Evidence | Submitter, exact reviewed revision, independent decisions, timestamps, reason, test results, supersession and withdrawal history. |

The sample demonstrates a permitted aggregate. A column allowlist alone
cannot establish whether the values disclose sensitive details. Review the
calculation, aggregation level, small groups, differences between periods,
metadata and error messages before approving any wider audience.

## Author, review and publish

First invite the participants through M1A. Sarah accepts organization membership
before Priya names her account in the contract. After approval and a successful
run, Priya copies the link for that week and shares it with Sarah. The link
points to an existing publication. A pending invitation cannot receive a grant.

1. Grant Priya only the selected dataset operations and application authoring
   capabilities. Separate dataset upload, application creation, submission,
   approval and publication. Apply these checks to the API and UI. Keep the
   same restrictions on alternate paths such as creation from chat.
2. Validate a candidate against synthetic fixtures. Display the exact proposed
   output, definition, recipients, data classification, permitted uses and
   changes from the previous revision. A draft is invisible to readers.
3. David approves the calculation and evidence. Léa approves the publication
   terms for the restricted source. In the Acme case these are distinct people,
   independent of the author. Recheck eligibility, source grants, conflicts,
   cooling-off and revision before applying decisions. Retain existing release
   checks until a reviewed replacement is in effect. Never promote David to
   administrator merely to obtain approval.
4. Bind both decisions to the reviewed release and contract. An approved
   calculation can run internally without granting anyone a publication.
   Activate distribution only when all required decisions are current.
   Reject stale decisions and record why. In the single-person case require
   a recorded solo policy and action-bound strong confirmation. Denying source
   grants or removing a reviewer must not manufacture a solo exception.
5. The organization application executes with its own valid mandate and approved
   input rights. Run Acme on the existing [isolated E2B DuckDB executor](../architecture/applications.md).
   No model is required. Never fall back to the local executor. Check the
   active release, policy, current authority and input snapshots before work
   and again before commit. Verify the output against the contract. Publish
   the exact approved projection once per contract revision and run. Preserve
   the worker's attempt fence. A retry cannot duplicate a publication.
6. Home lists live publications for Sarah. Opening a report checks the current
   organization, account, audience, contract and withdrawal state. Apply the
   same rules to detail, history, previews, links and any future delivery.
   A URL never grants rights. A reader cannot traverse to run internals.
7. Transfer responsibility to Noor, archive Priya and run the next cycle.
   Confirm that personal jobs stop, the organization schedule continues and
   failures reach Noor. If Priya supplied the only usable personal credential,
   identify the dependency and require a replacement before resuming work.

## Review and recovery before the unified Inbox

Home links David and Léa to their pending reviews on the application page.
For the current maintainer, a missed refresh appears on Home with a link to
the failed run. The application page shows the last successful source time,
the cause and permitted recovery actions. No SMTP or M2 Inbox is needed.
Noor can replace stale input and retry. If Noor lacks the source assignment,
the page directs Noor to Léa. A successful retry clears the alert.

After an unplanned departure with no active maintainer, the organization
owner sees an unassigned responsibility on Home and can designate a successor.
The notice exposes no report values or source rows. Valid organization
schedules continue under the mandate. A missing required dependency blocks
the run and stays visible until repaired.

## Changes, failures and withdrawal

| Event | Required outcome |
|---|---|
| Source stale, execution unavailable or run fails | Keep the last valid authorized result with its original dates. Show the missed refresh, its impact and the maintainer. With no previous result, show unavailable. Never turn failure into zero. |
| Empty result | Follow the reviewed metric definition. A valid empty result differs from a failed run. Reject an invalid shape. |
| Later release or changed calculation | Revalidate the result and obtain fresh relevant approvals. No transfer of distribution rights to another release by name. |
| Wider audience, new input, different granularity, new column or export permission | Require a new reviewed revision. Continue to enforce the prior scope until authorization changes. |
| Typographic presentation change | Preserve reviewed meaning and data. A change to units, labels that alter meaning or definition requires review. |
| Audience narrowed or account suspended | Stop affected reads immediately, including old links. An older approval cannot restore removed recipients. |
| Ordinary input mandate revoked | Stop future processing. Existing publications remain subject to their own live terms. |
| Unsafe source or disclosure | Withdraw affected publications using lineage. Block existing links, listings, previews, cached responses and queued delivery. Record impacted outputs and recipients. Copies already outside Core cannot be recalled. |

## Proposed operations and data

- **Submit publication** takes a release reference, expected revision, output
  terms and named readers. Return a review preview and outstanding decisions.
- **Record decision** takes the exact revision, decision kind, evidence and
  actor proof. Return the current review status or a conflict requiring review.
- **Read Home and report** returns only approved labels, values, definitions,
  safe freshness information, audience description and contact. No raw SQL,
  input identifiers, storage keys, release tests, internal error text or run
  controls. Return an unavailable state without exposing hidden resources.
- **Withdraw** takes a publication or source scope, reason and reviewed
  impact. Apply denial immediately and reconcile dependent items durably.
- **Transfer maintenance** takes successor and expected responsibility version.
  Recheck the successor and report schedule before confirmation.

Store maintainer assignments, versioned terms, decisions and published-result
references in organization-scoped domain records. Link contract, release, run,
output and input snapshots for impact analysis. Keep separate timestamps for
source verification, execution and publication. A published result must remain
readable for its approved lifetime even if input snapshots age out. Follow
[storage and retention rules](../architecture/data.md) for new stored objects.
Record who initiated, executed, reviewed, received, read and withdrew results
without logging the source rows.

## Boundary of this milestone

Use named readers and a single reviewed output. No self-service filtering,
external distribution, general row masking, dynamic audiences or contextual AI
in the acceptance path. Test the reader experience first. Later questions
about this report may use only its authorized result and approved definition,
with an explicit answer when the report lacks the requested information.
