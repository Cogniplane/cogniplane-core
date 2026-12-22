import { type Pool, withTransaction } from "../../lib/db.js";
import { AuditEventStore } from "../audit-event-store.js";
import { enqueueApplicationStorageGc } from "../storage/storage-gc.js";

export type DatasetSnapshotRetentionResult = { releasedSnapshots: number };

/** The snapshot ids of a `{ alias: value }` map; a value that is not an object map gives no rows. */
const jsonMapSql = (column: string) =>
  `jsonb_each(CASE WHEN jsonb_typeof(${column}) = 'object' THEN ${column} ELSE '{}'::jsonb END)`;

/**
 * Deletes the stored files of old dataset snapshots, in every tenant. The row
 * stays, so a report still names the version and the checksum of its input.
 *
 * A file goes only when all of these are true:
 * - the snapshot was replaced more than `retentionDays` ago. Two orders count,
 *   because a CSV upload can carry an earlier source time: the version (the
 *   next sync reads the last one) and the source time (a run reads the last
 *   one at its reference time);
 * - no queued or running run pinned it;
 * - no current output, and no output published in the last `retentionDays`,
 *   used it.
 *
 * A run that an administrator starts for a past time can pin a snapshot while
 * this job releases it. That run fails with `expired_dataset_snapshot`.
 *
 * `maintenanceDb` is the maintenance pool: the job reads every tenant.
 */
export class DatasetSnapshotRetention {
  constructor(private readonly maintenanceDb: Pool) {}

  async releaseExpired(retentionDays: number, batchSize = 100): Promise<DatasetSnapshotRetentionResult> {
    return withTransaction(this.maintenanceDb, async (db) => {
      const released = await db.query<{
        tenant_id: string;
        dataset_id: string;
        snapshot_id: string;
        version: number;
        storage_key: string;
      }>(
        `WITH cutoff AS MATERIALIZED (
           SELECT now() - make_interval(days => $1::int) AS at
         ), in_use AS MATERIALIZED (
           SELECT r.tenant_id, pinned.value->>'snapshotId' AS snapshot_id
           FROM application_runs r, ${jsonMapSql("r.pinned_inputs_json")} pinned
           WHERE r.status IN ('queued', 'running')
           UNION
           SELECT o.tenant_id, used.value #>> '{}'
           FROM application_run_outputs o, ${jsonMapSql("o.input_snapshot_ids")} used
           WHERE o.is_current OR o.published_at >= (SELECT at FROM cutoff)
         ), expired AS (
           SELECT s.tenant_id, s.snapshot_id
           FROM dataset_snapshots s
           WHERE s.storage_released_at IS NULL
             AND s.created_at < (SELECT at FROM cutoff)
             AND EXISTS (
               SELECT 1 FROM dataset_snapshots newer
               WHERE newer.tenant_id = s.tenant_id AND newer.dataset_id = s.dataset_id
                 AND newer.version > s.version
                 AND newer.created_at < (SELECT at FROM cutoff)
             )
             AND EXISTS (
               SELECT 1 FROM dataset_snapshots newer
               WHERE newer.tenant_id = s.tenant_id AND newer.dataset_id = s.dataset_id
                 AND (newer.source_snapshot_at, newer.version) > (s.source_snapshot_at, s.version)
                 AND GREATEST(newer.created_at, newer.source_snapshot_at) < (SELECT at FROM cutoff)
             )
             AND NOT EXISTS (
               SELECT 1 FROM in_use
               WHERE in_use.tenant_id = s.tenant_id AND in_use.snapshot_id = s.snapshot_id
             )
           ORDER BY s.created_at, s.tenant_id, s.snapshot_id
           LIMIT $2
           FOR UPDATE OF s SKIP LOCKED
         )
         UPDATE dataset_snapshots s
         SET storage_released_at = now()
         FROM expired
         WHERE s.tenant_id = expired.tenant_id AND s.snapshot_id = expired.snapshot_id
         RETURNING s.tenant_id, s.dataset_id, s.snapshot_id, s.version, s.storage_key`,
        [retentionDays, batchSize]
      );

      const byDataset = new Map<string, { tenantId: string; datasetId: string; snapshots: Array<{ snapshotId: string; version: number }> }>();
      for (const row of released.rows) {
        await enqueueApplicationStorageGc(db, {
          tenantId: row.tenant_id,
          applicationId: row.dataset_id,
          storageKey: row.storage_key
        });
        const key = JSON.stringify([row.tenant_id, row.dataset_id]);
        const group = byDataset.get(key) ?? { tenantId: row.tenant_id, datasetId: row.dataset_id, snapshots: [] };
        group.snapshots.push({ snapshotId: row.snapshot_id, version: Number(row.version) });
        byDataset.set(key, group);
      }
      for (const { tenantId, datasetId, snapshots } of byDataset.values()) {
        await AuditEventStore.createInTransaction(db, {
          tenantId,
          sessionId: null,
          userId: null,
          type: "application.dataset_snapshots_expired",
          payload: { datasetId, retentionDays, snapshots: snapshots.sort((a, b) => a.version - b.version) }
        });
      }
      return { releasedSnapshots: released.rows.length };
    });
  }
}
