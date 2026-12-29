-- A worker must skip incompatible releases before applying the batch limit.
-- Expose only the routing field to maintenance, keeping SQL and input data private.
ALTER TABLE application_releases ADD COLUMN executor_kind text
  GENERATED ALWAYS AS (COALESCE(manifest_json->>'executor', 'e2b_duckdb')) STORED;
