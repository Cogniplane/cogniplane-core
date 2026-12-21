# Governed Datasets: Warehouse Direct-Read & Lakehouse Extension Note

This design note defines how the Phase 2 `Dataset` contract extends cleanly to **read-only cloud warehouse queries** (such as PostgreSQL, BigQuery, or Snowflake read-only replicas) and **open-table lakehouse formats** (Apache Iceberg / DuckLake) without changing the governed execution or approval model.

## Why immutable snapshots remain the default in Phase 2

Phase 1A/1B and Phase 2 store every dataset snapshot as an immutable object-storage file (`dataset_snapshots`, Silver tier) with an explicit `checksum_sha256` and `source_snapshot_at`. During execution, `ApplicationRunWorker` and `ApplicationTestRunner` fetch only the pinned snapshot bytes and run DuckDB with `enable_external_access = false` inside an egress-denied boundary. Reproducibility, two-person approval digests, and offline synthetic testing never depend on live external connectivity.

## Adding warehouse direct-read sources (`source_kind` extension)

When organizations connect read-only SQL warehouses instead of exporting CSV snapshots:

1. **Snapshot materialization first (recommended default):** A scheduled organization ingestion job (extending `DatasetIngestionService`) executes an allowlisted read-only extract query using a vault-held read-only credential, enforces Bronze -> Silver PII policy and byte caps, writes an immutable Parquet/CSV `dataset_snapshots` version, and stamps `source_snapshot_at` and `cursor_after` (`updated_at` watermark or transaction snapshot LSN). Production DuckDB runs stay network-isolated.
2. **Scoped live-read mode (future warehouse read-only mode):** If low-latency or multi-GB tables preclude snapshot copying:
   - `datasets.source_config_json` binds an organization-owned warehouse connector ID, allowlisted schema/table/column projection, and read-only role.
   - `ApplicationManifest.inputs[]` pins an immutable snapshot/timestamp watermark or AS-OF version per run so retries and historical audit inspect the exact same logical cut.
   - Sensitive (`sensitivity = 'restricted'`) column/table enforcement (`dataset_access_grants` + `application.restricted_dataset_accessed`) runs before credential minting or route admission.

## Open-table lakehouse interface (`iceberg` / `ducklake`)

Because DuckDB runs natively against local and object-store Parquet files, extending `dataset_snapshots.source_format` from `'csv' | 'parquet'` to open table metadata pointers follows a single narrow interface:

- **Metadata pointer:** `dataset_snapshots` records a pinned table metadata location / Iceberg `snapshot_id` alongside `storage_backend`, `checksum_sha256`, `schema_json`, and `pii_summary_json` (`quality_tier = 'silver' | 'gold'`).
- **Time-travel pinning:** `application_run_outputs` records the resolved `input_snapshot_ids` (and underlying table snapshot ID) alongside the execution attempt, preserving the Phase 1A deterministic retry guarantee.
- **Catalog boundary:** Catalog credential exchange stays strictly inside the control plane / organization ingestion worker (`DatasetIngestionService`); query sandboxes only receive short-lived scoped read credentials for the approved prefix (never broad tenant/org secrets).
