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
  double (about 15 digits). Cast to `VARCHAR` in the SQL to keep every digit.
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
  flows; grant mutations lock the dataset row and preserve at least one
  `data_owner`, and every authorized read emits
  `application.restricted_dataset_accessed`.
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
