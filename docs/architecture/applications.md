# Governed applications

Scope: enterprise-owned programs, immutable releases, run execution, dataset
snapshots, the run event ledger, and retirement of `tool_events`. Decisions:
[D18–D21](../decisions.md#d18-application-principal-and-run-context).

## Architecture

- **Enterprise ownership:** an application belongs to the `tenant` (not to an
  individual user account) with one enterprise scope. Multi-team per-audience
  slicing is deferred.
- **Three-step execution:**
  1. Backend resolves pinned `dataset_snapshots` and checks the live release,
     mandate (`mandate_version`), and Policy Center kill-switch.
  2. Isolated executor (E2B sandbox with `deny-all` egress network, no
     credentials, hardened DuckDB with `enable_external_access=false` and
     `lock_configuration=true`) runs the deterministic SQL over staged inputs
     using a pinned `reference_time` and writes staged outputs.
  3. Backend validates outputs against the manifest schema/caps and publishes
     the result in a single PostgreSQL transaction fenced by `attempt_id` and
     `fencing_token`.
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
  `redactSecrets()` and `PiiProtectionService` checks.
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

## Phase 2 real data sources, PII silver tier, and interim local executor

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
    limit](projects-and-files.md) also applies, and the [PII scan size
    limit](pii.md) when the PII policy covers uploads. A sync over a limit
    fails and saves no progress.
  - **No change:** a sync that finds no change, or that gives identical content
    with the same PII verdict, publishes no snapshot. It records
    `source_verified_at`.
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
- **Bronze -> Silver PII classification and multi-window CSV sampling (`fact 12`):**
  CSV uploads and synced snapshots run `PiiProtectionService.evaluateDatasetCsv`
  (full-file `RuleBasedPiiDetector.detectCsv` locally plus a single bounded
  multi-window `strategy: "sampled"` preview sent to any provider), stamping
  `quality_tier = 'silver'` and `pii_summary_json` on `dataset_snapshots`
  (legacy un-evaluated snapshots retain `'unclassified'`). In `transform` mode
  the provider only reports findings: the redaction is local and literal, and it
  fails closed on a reported value that no cell contains.
  Silver normalization also verifies CSV structure and rejects `proxy_mcp`
  redactions that mutate or collapse `idColumn` (`id_column_pii_conflict`).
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
