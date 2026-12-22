-- Snapshot retention deletes the stored file of an old snapshot and keeps the
-- row (version, checksum, row count, dates). The time is set in the
-- transaction that queues the file in `application_storage_gc`.
ALTER TABLE dataset_snapshots
  ADD COLUMN IF NOT EXISTS storage_released_at timestamptz;

CREATE INDEX IF NOT EXISTS dataset_snapshots_stored_created_idx
  ON dataset_snapshots(created_at)
  WHERE storage_released_at IS NULL;
