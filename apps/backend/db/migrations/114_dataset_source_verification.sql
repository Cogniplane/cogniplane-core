-- A sync that finds no change publishes no snapshot, but it proves that the
-- latest snapshot still matches its source. Freshness checks read this time.
-- It is on `datasets` because app_user cannot update `dataset_snapshots`.
-- `source_verified_at` applies only to the snapshot in `verified_snapshot_id`.
ALTER TABLE datasets
  ADD COLUMN IF NOT EXISTS verified_snapshot_id text,
  ADD COLUMN IF NOT EXISTS source_verified_at timestamptz;
