-- Governed applications (Phase 2): proxy MCP live data sources with
-- incremental cursor sync, dataset sensitivity & explicit access grants (D17 / fact 22),
-- Bronze -> Silver PII classification tagging, and leased sync run telemetry.

ALTER TABLE datasets
  DROP CONSTRAINT IF EXISTS datasets_source_kind_check,
  ADD CONSTRAINT datasets_source_kind_check CHECK (source_kind IN ('csv_upload', 'proxy_mcp')),
  ADD COLUMN IF NOT EXISTS sensitivity text NOT NULL DEFAULT 'standard'
    CHECK (sensitivity IN ('standard', 'restricted')),
  ADD COLUMN IF NOT EXISTS source_config_json jsonb,
  ADD COLUMN IF NOT EXISTS sync_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS sync_interval_seconds integer
    CHECK (sync_interval_seconds IS NULL OR sync_interval_seconds >= 60),
  ADD COLUMN IF NOT EXISTS next_sync_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_cursor text,
  ADD COLUMN IF NOT EXISTS last_synced_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_sync_status text NOT NULL DEFAULT 'idle'
    CHECK (last_sync_status IN ('idle', 'running', 'succeeded', 'failed', 'revoked')),
  ADD COLUMN IF NOT EXISTS last_sync_error text,
  ADD COLUMN IF NOT EXISTS sync_consecutive_failures integer NOT NULL DEFAULT 0 CHECK (sync_consecutive_failures >= 0);

CREATE INDEX IF NOT EXISTS datasets_due_sync_idx
  ON datasets(next_sync_at)
  WHERE source_kind = 'proxy_mcp' AND sync_enabled = true AND next_sync_at IS NOT NULL;

ALTER TABLE dataset_snapshots
  ADD COLUMN IF NOT EXISTS quality_tier text NOT NULL DEFAULT 'unclassified'
    CHECK (quality_tier IN ('unclassified', 'bronze', 'silver', 'gold')),
  ADD COLUMN IF NOT EXISTS pii_summary_json jsonb,
  ADD COLUMN IF NOT EXISTS sync_run_id text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'dataset_snapshots_scope_uidx'
  ) THEN
    ALTER TABLE dataset_snapshots
      ADD CONSTRAINT dataset_snapshots_scope_uidx UNIQUE (tenant_id, dataset_id, snapshot_id);
  END IF;
END $$;

CREATE TABLE dataset_access_grants (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  dataset_id text NOT NULL,
  user_id text NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('data_owner', 'reader')),
  granted_by_user_id text REFERENCES users(user_id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, dataset_id, user_id),
  FOREIGN KEY (tenant_id, dataset_id) REFERENCES datasets(tenant_id, dataset_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES tenant_memberships(tenant_id, user_id) ON DELETE CASCADE
);

CREATE INDEX dataset_access_grants_user_idx ON dataset_access_grants(user_id);
CREATE INDEX dataset_access_grants_tenant_user_idx ON dataset_access_grants(tenant_id, user_id);
CREATE INDEX dataset_access_grants_granted_by_idx ON dataset_access_grants(granted_by_user_id);

ALTER TABLE dataset_access_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE dataset_access_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON dataset_access_grants
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

CREATE TABLE dataset_sync_runs (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  sync_run_id text NOT NULL,
  dataset_id text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('proxy_mcp')),
  status text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'revoked')),
  fencing_token bigint NOT NULL DEFAULT 1 CHECK (fencing_token >= 1),
  lease_owner text,
  lease_expires_at timestamptz,
  cursor_before text,
  cursor_after text,
  rows_upserted integer NOT NULL DEFAULT 0 CHECK (rows_upserted >= 0),
  rows_deleted integer NOT NULL DEFAULT 0 CHECK (rows_deleted >= 0),
  snapshot_id text,
  pii_summary_json jsonb,
  error_code text,
  error_message text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (tenant_id, sync_run_id),
  CONSTRAINT dataset_sync_runs_scope_uidx UNIQUE (tenant_id, dataset_id, sync_run_id),
  FOREIGN KEY (tenant_id, dataset_id) REFERENCES datasets(tenant_id, dataset_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, dataset_id, snapshot_id)
    REFERENCES dataset_snapshots(tenant_id, dataset_id, snapshot_id)
    DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX dataset_sync_runs_dataset_idx
  ON dataset_sync_runs(tenant_id, dataset_id, started_at DESC);

CREATE INDEX dataset_sync_runs_snapshot_idx
  ON dataset_sync_runs(tenant_id, dataset_id, snapshot_id)
  WHERE snapshot_id IS NOT NULL;

CREATE UNIQUE INDEX dataset_sync_runs_one_running_idx
  ON dataset_sync_runs(tenant_id, dataset_id)
  WHERE status = 'running';

ALTER TABLE dataset_snapshots
  ADD CONSTRAINT dataset_snapshots_sync_run_fk
    FOREIGN KEY (tenant_id, dataset_id, sync_run_id)
    REFERENCES dataset_sync_runs(tenant_id, dataset_id, sync_run_id)
    DEFERRABLE INITIALLY DEFERRED;

CREATE INDEX dataset_snapshots_sync_run_idx
  ON dataset_snapshots(tenant_id, dataset_id, sync_run_id)
  WHERE sync_run_id IS NOT NULL;

ALTER TABLE dataset_sync_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE dataset_sync_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON dataset_sync_runs
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
