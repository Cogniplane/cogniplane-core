-- Indexes for cross-tenant storage GC reference lookups and 2-second
-- ApplicationRunWorker / StorageGc polling queries.
--
-- Storage GC (`storage-references.ts`) checks `dataset_snapshots.storage_key`
-- and `application_run_outputs.output_storage_key` across all tenants before
-- deleting any artifact object. Without these indexes, every deleted object
-- triggers full sequential scans on both tables.

CREATE INDEX IF NOT EXISTS dataset_snapshots_storage_key_live_idx
  ON dataset_snapshots (storage_key)
  WHERE storage_released_at IS NULL;

CREATE INDEX IF NOT EXISTS dataset_snapshots_tenant_dataset_source_version_idx
  ON dataset_snapshots (tenant_id, dataset_id, source_snapshot_at DESC, version DESC);

CREATE INDEX IF NOT EXISTS application_run_outputs_storage_key_idx
  ON application_run_outputs (output_storage_key)
  WHERE output_storage_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS application_runs_running_idx
  ON application_runs (tenant_id, current_attempt_id)
  WHERE status = 'running';

CREATE INDEX IF NOT EXISTS application_run_attempts_active_lease_idx
  ON application_run_attempts (lease_expires_at)
  WHERE status IN ('claimed', 'running', 'fenced');

CREATE INDEX IF NOT EXISTS application_storage_gc_due_idx
  ON application_storage_gc (next_attempt_at, created_at, tenant_id, application_id, storage_key);

CREATE INDEX IF NOT EXISTS application_sandbox_cleanup_due_idx
  ON application_sandbox_cleanup (next_attempt_at);

-- Distinguish pre-write upload reservations from collector leases on the
-- session and project-file storage GC queues. The collector atomically clears
-- `pending_upload` when claiming an expired row, and `app_user` consumes only
-- its own unexpired pending-upload claims via the narrow SECURITY DEFINER
-- functions below without widening direct table grants beyond INSERT.
ALTER TABLE session_storage_gc
  ADD COLUMN IF NOT EXISTS pending_upload boolean NOT NULL DEFAULT false;

ALTER TABLE project_file_storage_gc
  ADD COLUMN IF NOT EXISTS pending_upload boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.consume_session_storage_gc_claim(
  p_session_id text,
  p_storage_key text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  DELETE FROM public.session_storage_gc
  WHERE tenant_id = current_setting('app.current_tenant_id', true)
    AND session_id = p_session_id
    AND storage_key = p_storage_key
    AND pending_upload = true
    AND next_attempt_at > NOW();
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION public.consume_session_storage_gc_claim(text, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.consume_project_file_storage_gc_claim(
  p_project_id text,
  p_storage_key text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  DELETE FROM public.project_file_storage_gc
  WHERE tenant_id = current_setting('app.current_tenant_id', true)
    AND project_id = p_project_id
    AND storage_key = p_storage_key
    AND pending_upload = true
    AND next_attempt_at > NOW();
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION public.consume_project_file_storage_gc_claim(text, text) FROM PUBLIC;
