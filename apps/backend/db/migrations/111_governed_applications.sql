-- Governed applications (Phase 1A): datasets, immutable snapshots,
-- enterprise-owned applications, immutable releases, run queue and attempts
-- with fencing tokens, size-capped outputs, run event ledger, error reports,
-- object storage GC queue, sandbox cleanup queue, and membership role grant time.

ALTER TABLE tenant_memberships
  ADD COLUMN IF NOT EXISTS role_granted_at timestamptz,
  ADD COLUMN IF NOT EXISTS owner_notice_pending boolean NOT NULL DEFAULT false;

UPDATE tenant_memberships
  SET role_granted_at = COALESCE(updated_at, created_at, now())
  WHERE role_granted_at IS NULL;

ALTER TABLE tenant_memberships
  ALTER COLUMN role_granted_at SET NOT NULL,
  ALTER COLUMN role_granted_at SET DEFAULT now();

CREATE TABLE datasets (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  dataset_id text NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  source_kind text NOT NULL CHECK (source_kind IN ('csv_upload')),
  max_freshness_seconds integer CHECK (max_freshness_seconds IS NULL OR max_freshness_seconds > 0),
  created_by_user_id text REFERENCES users(user_id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, dataset_id)
);

CREATE TABLE dataset_snapshots (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  dataset_id text NOT NULL,
  snapshot_id text NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  storage_backend text NOT NULL CHECK (storage_backend IN ('local', 'bucket')),
  storage_key text NOT NULL,
  source_format text NOT NULL CHECK (source_format IN ('parquet', 'csv')),
  checksum_sha256 text NOT NULL,
  row_count integer NOT NULL CHECK (row_count >= 0),
  file_size_bytes bigint NOT NULL CHECK (file_size_bytes >= 0),
  schema_json jsonb NOT NULL,
  source_snapshot_at timestamptz NOT NULL,
  uploaded_by_user_id text REFERENCES users(user_id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, snapshot_id),
  UNIQUE (tenant_id, dataset_id, version),
  FOREIGN KEY (tenant_id, dataset_id) REFERENCES datasets(tenant_id, dataset_id) ON DELETE CASCADE
);

CREATE INDEX dataset_snapshots_latest_idx
  ON dataset_snapshots(tenant_id, dataset_id, version DESC);

CREATE TABLE applications (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  application_id text NOT NULL,
  slug text NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'archived')),
  mandate_version integer NOT NULL DEFAULT 1 CHECK (mandate_version >= 1),
  active_release_id text,
  schedule_cron text,
  schedule_timezone text NOT NULL DEFAULT 'UTC',
  next_run_at timestamptz,
  max_executor_ms_per_day integer CHECK (max_executor_ms_per_day IS NULL OR max_executor_ms_per_day > 0),
  created_by_user_id text REFERENCES users(user_id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, application_id),
  UNIQUE (tenant_id, slug)
);

CREATE INDEX applications_due_schedule_idx
  ON applications(next_run_at)
  WHERE status = 'active' AND active_release_id IS NOT NULL AND next_run_at IS NOT NULL;

CREATE TABLE application_releases (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  application_id text NOT NULL,
  release_id text NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  status text NOT NULL CHECK (status IN ('draft', 'pending_approval', 'approved', 'rejected', 'superseded', 'revoked')),
  revision_hash text NOT NULL,
  mandate_version integer NOT NULL CHECK (mandate_version >= 1),
  sql_query text NOT NULL,
  manifest_json jsonb NOT NULL,
  metric_definition text NOT NULL DEFAULT '',
  engine_version text NOT NULL,
  template_version text NOT NULL,
  created_by_user_id text REFERENCES users(user_id) ON DELETE SET NULL,
  submitted_by_user_id text REFERENCES users(user_id) ON DELETE SET NULL,
  submitted_at timestamptz,
  approved_by_user_id text REFERENCES users(user_id) ON DELETE SET NULL,
  approved_by_role text,
  approved_at timestamptz,
  approval_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, release_id),
  UNIQUE (tenant_id, application_id, version),
  FOREIGN KEY (tenant_id, application_id) REFERENCES applications(tenant_id, application_id) ON DELETE CASCADE
);

ALTER TABLE applications
  ADD CONSTRAINT applications_active_release_fkey
  FOREIGN KEY (tenant_id, active_release_id)
  REFERENCES application_releases(tenant_id, release_id)
  ON DELETE SET NULL;

CREATE TABLE application_runs (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  run_id text NOT NULL,
  application_id text NOT NULL,
  release_id text NOT NULL,
  mandate_version integer NOT NULL CHECK (mandate_version >= 1),
  trigger_kind text NOT NULL CHECK (trigger_kind IN ('manual', 'schedule', 'webhook', 'data_event', 'agent_call')),
  human_presence boolean NOT NULL DEFAULT false,
  initiated_by_user_id text REFERENCES users(user_id) ON DELETE SET NULL,
  reference_time timestamptz NOT NULL,
  timezone text NOT NULL DEFAULT 'UTC',
  status text NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'refused', 'cancelled')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
  pinned_inputs_json jsonb,
  schedule_slot_at timestamptz,
  current_attempt_id text,
  winning_attempt_id text,
  source_snapshot_at timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  published_at timestamptz,
  error_code text,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, run_id),
  FOREIGN KEY (tenant_id, application_id) REFERENCES applications(tenant_id, application_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, release_id) REFERENCES application_releases(tenant_id, release_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX application_runs_schedule_slot_idx
  ON application_runs(tenant_id, application_id, schedule_slot_at)
  WHERE schedule_slot_at IS NOT NULL;

CREATE INDEX application_runs_queue_idx
  ON application_runs(status, created_at)
  WHERE status = 'queued';

CREATE INDEX application_runs_app_created_idx
  ON application_runs(tenant_id, application_id, created_at DESC);

CREATE TABLE application_run_attempts (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  run_id text NOT NULL,
  attempt_id text NOT NULL,
  attempt_number integer NOT NULL CHECK (attempt_number >= 1),
  fencing_token bigint NOT NULL CHECK (fencing_token >= 1),
  worker_owner_id text NOT NULL,
  lease_expires_at timestamptz NOT NULL,
  reserved_ms integer NOT NULL DEFAULT 0 CHECK (reserved_ms >= 0),
  status text NOT NULL CHECK (status IN ('claimed', 'running', 'succeeded', 'failed', 'refused', 'fenced', 'cancelled', 'expired')),
  sandbox_id text,
  executor_start_ms integer,
  executor_duration_ms integer,
  input_bytes bigint,
  output_bytes bigint,
  estimated_cost_microusd bigint,
  error_code text,
  error_message text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (tenant_id, attempt_id),
  UNIQUE (tenant_id, run_id, attempt_number),
  FOREIGN KEY (tenant_id, run_id) REFERENCES application_runs(tenant_id, run_id) ON DELETE CASCADE
);

CREATE TABLE application_run_outputs (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  output_id text NOT NULL,
  application_id text NOT NULL,
  release_id text NOT NULL,
  run_id text NOT NULL,
  attempt_id text NOT NULL,
  is_current boolean NOT NULL DEFAULT false,
  input_snapshot_ids jsonb NOT NULL,
  source_snapshot_at timestamptz NOT NULL,
  reference_time timestamptz NOT NULL,
  executed_at timestamptz,
  row_count integer NOT NULL CHECK (row_count >= 0),
  columns_json jsonb NOT NULL,
  preview_rows_json jsonb NOT NULL,
  output_storage_key text,
  output_checksum_sha256 text,
  published_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, output_id),
  UNIQUE (tenant_id, run_id),
  FOREIGN KEY (tenant_id, application_id) REFERENCES applications(tenant_id, application_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, release_id) REFERENCES application_releases(tenant_id, release_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, run_id) REFERENCES application_runs(tenant_id, run_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, attempt_id) REFERENCES application_run_attempts(tenant_id, attempt_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX application_run_outputs_current_idx
  ON application_run_outputs(tenant_id, application_id)
  WHERE is_current = true;

CREATE TABLE application_run_events (
  id bigserial NOT NULL,
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  event_id text NOT NULL,
  run_id text NOT NULL,
  attempt_id text,
  trace_id text NOT NULL,
  span_id text NOT NULL,
  parent_span_id text,
  event_type text NOT NULL,
  severity text NOT NULL DEFAULT 'info' CHECK (severity IN ('debug', 'info', 'warn', 'error')),
  attributes_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  duration_ms integer,
  error_class text,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, event_id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES application_runs(tenant_id, run_id) ON DELETE CASCADE
);

CREATE INDEX application_run_events_run_idx
  ON application_run_events(tenant_id, run_id, id);

CREATE TABLE application_error_reports (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  report_id text NOT NULL,
  application_id text NOT NULL,
  release_id text NOT NULL,
  run_id text NOT NULL,
  output_id text,
  reported_by_user_id text REFERENCES users(user_id) ON DELETE SET NULL,
  summary text NOT NULL,
  expected_behavior text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'triaged', 'resolved', 'dismissed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, report_id),
  FOREIGN KEY (tenant_id, application_id) REFERENCES applications(tenant_id, application_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, release_id) REFERENCES application_releases(tenant_id, release_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, run_id) REFERENCES application_runs(tenant_id, run_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, output_id) REFERENCES application_run_outputs(tenant_id, output_id) ON DELETE SET NULL
);

CREATE TABLE application_storage_gc (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  application_id text NOT NULL,
  storage_key text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, application_id, storage_key)
);

CREATE TABLE application_sandbox_cleanup (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  sandbox_id text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, sandbox_id)
);

DO $$ DECLARE name text; BEGIN
  FOREACH name IN ARRAY ARRAY[
    'datasets',
    'dataset_snapshots',
    'applications',
    'application_releases',
    'application_runs',
    'application_run_attempts',
    'application_run_outputs',
    'application_run_events',
    'application_error_reports',
    'application_storage_gc',
    'application_sandbox_cleanup'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', name);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_setting(''app.current_tenant_id'', true)) WITH CHECK (tenant_id = current_setting(''app.current_tenant_id'', true))', name);
  END LOOP;
END $$;
