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
- **Removal sequence:**
  1. Replace any new run telemetry with `application_run_events`.
  2. Keep existing `tool_events` rows under the current retention window, then
     remove `admin-session-timeline.ts` reads of `tool_events`, `ToolEventStore`,
     and drop `tool_events` via deferred SQL after all backend replicas stop
     referencing it.
