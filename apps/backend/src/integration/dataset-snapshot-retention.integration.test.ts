import { randomUUID } from "node:crypto";
import { describe, expect, onTestFinished, test } from "vitest";

import { DatasetSnapshotRetention } from "../services/applications/dataset-snapshot-retention.js";
import { DatasetStore } from "../services/applications/dataset-store.js";
import type { ArtifactStorage } from "../services/artifacts/artifact-storage.js";
import { StorageGc } from "../services/storage/storage-gc.js";
import { adminDatabaseUrl, appPool, maintenancePool, superuserPool } from "./support/database.js";
import { seedTenantGraph, type TenantFixture } from "./support/fixtures.js";

// Snapshot retention deletes the stored file of a snapshot that was replaced
// more than 30 days ago and that no current or recent report uses. The row
// stays. The job runs on the maintenance pool, with its real grants.

const RETENTION_DAYS = 30;
const release = () => new DatasetSnapshotRetention(maintenancePool()).releaseExpired(RETENTION_DAYS, 10_000);

async function seedDataset(fixture: TenantFixture): Promise<string> {
  const datasetId = randomUUID();
  await superuserPool().query(
    `INSERT INTO datasets (tenant_id, dataset_id, name, source_kind, created_by_user_id)
     VALUES ($1, $2, 'Retention test', 'csv_upload', $3)`,
    [fixture.tenantId, datasetId, fixture.userId]
  );
  return datasetId;
}

async function seedSnapshot(
  fixture: TenantFixture,
  datasetId: string,
  version: number,
  ageDays: number,
  sourceAgeDays = ageDays
): Promise<string> {
  const snapshotId = randomUUID();
  await superuserPool().query(
    `INSERT INTO dataset_snapshots (
       tenant_id, dataset_id, snapshot_id, version, storage_backend, storage_key, source_format,
       checksum_sha256, row_count, file_size_bytes, schema_json, created_at, source_snapshot_at
     )
     VALUES ($1, $2, $3, $4, 'local', $5, 'csv', 'sum', 1, 10, '[]'::jsonb,
       NOW() - make_interval(days => $6::int), NOW() - make_interval(days => $7::int))`,
    [fixture.tenantId, datasetId, snapshotId, version, `retention/${snapshotId}.csv`, ageDays, sourceAgeDays]
  );
  return snapshotId;
}

/** A run of a new application that used `snapshotId`; a finished run also gets an output. */
async function seedRun(
  fixture: TenantFixture,
  snapshotId: string,
  shape: { status: "queued" | "running" | "succeeded" | "failed"; output?: { current: boolean; ageDays: number } }
): Promise<void> {
  const [applicationId, releaseId, runId, attemptId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const db = superuserPool();
  await db.query(
    `INSERT INTO applications (tenant_id, application_id, slug, name) VALUES ($1, $2, $3, 'Retention app')`,
    [fixture.tenantId, applicationId, `retention-${applicationId.slice(0, 8)}`]
  );
  await db.query(
    `INSERT INTO application_releases (
       tenant_id, application_id, release_id, version, status, revision_hash,
       mandate_version, sql_query, manifest_json, engine_version, template_version
     )
     VALUES ($1, $2, $3, 1, 'approved', 'hash', 1, 'SELECT 1 ORDER BY 1', '{}'::jsonb, 'v1', 'tpl')`,
    [fixture.tenantId, applicationId, releaseId]
  );
  await db.query(
    `INSERT INTO application_runs (
       tenant_id, run_id, application_id, release_id, mandate_version, trigger_kind, reference_time, status, pinned_inputs_json
     )
     VALUES ($1, $2, $3, $4, 1, 'manual', NOW(), $5, jsonb_build_object('tickets', jsonb_build_object('snapshotId', $6::text)))`,
    [fixture.tenantId, runId, applicationId, releaseId, shape.status, snapshotId]
  );
  if (!shape.output) return;
  await db.query(
    `INSERT INTO application_run_attempts (
       tenant_id, run_id, attempt_id, attempt_number, fencing_token, worker_owner_id, lease_expires_at, status
     )
     VALUES ($1, $2, $3, 1, 1, 'w1', NOW(), 'succeeded')`,
    [fixture.tenantId, runId, attemptId]
  );
  await db.query(
    `INSERT INTO application_run_outputs (
       tenant_id, output_id, application_id, release_id, run_id, attempt_id, is_current, input_snapshot_ids,
       source_snapshot_at, reference_time, row_count, columns_json, preview_rows_json, published_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, jsonb_build_object('tickets', $8::text),
       NOW(), NOW(), 0, '[]'::jsonb, '[]'::jsonb, NOW() - make_interval(days => $9::int))`,
    [fixture.tenantId, randomUUID(), applicationId, releaseId, runId, attemptId,
      shape.output.current, snapshotId, shape.output.ageDays]
  );
}

async function releasedIds(fixture: TenantFixture): Promise<string[]> {
  return (await superuserPool().query<{ snapshot_id: string }>(
    `SELECT snapshot_id FROM dataset_snapshots WHERE tenant_id = $1 AND storage_released_at IS NOT NULL`,
    [fixture.tenantId]
  )).rows.map((row) => row.snapshot_id);
}

describe.skipIf(!adminDatabaseUrl())("dataset snapshot retention", () => {
  test("deletes the file of a snapshot replaced more than 30 days ago, and keeps its row", async () => {
    const fixture = await seedTenantGraph();
    const datasetId = await seedDataset(fixture);
    const old = await seedSnapshot(fixture, datasetId, 1, 90);
    // Created 60 days ago, but the last snapshot until 5 days ago.
    const replacedRecently = await seedSnapshot(fixture, datasetId, 2, 60);
    const latest = await seedSnapshot(fixture, datasetId, 3, 5);

    expect((await release()).releasedSnapshots).toBeGreaterThanOrEqual(1);
    expect(await releasedIds(fixture)).toEqual([old]);

    const deleted: string[] = [];
    const remove = async (locator: string) => { deleted.push(locator); };
    await new StorageGc({
      maintenanceDb: maintenancePool(),
      artifactStorage: { delete: remove },
      skillBundleStorage: { deleteBundle: remove }
    }).drain(10_000);
    expect(deleted).toContain(`retention/${old}.csv`);
    expect(deleted).not.toContain(`retention/${replacedRecently}.csv`);
    expect(deleted).not.toContain(`retention/${latest}.csv`);

    const store = new DatasetStore(appPool(), {} as ArtifactStorage);
    const row = await store.getSnapshotById(fixture.tenantId, old);
    expect(row).toMatchObject({ version: 1, checksumSha256: "sum", rowCount: 1, storageReleasedAt: expect.any(String) });
    expect((await store.getLatestSnapshot(fixture.tenantId, datasetId))).toMatchObject({ snapshotId: latest, storageReleasedAt: null });

    const audit = await superuserPool().query<{ payload: unknown }>(
      `SELECT payload FROM audit_events WHERE tenant_id = $1 AND event_type = 'application.dataset_snapshots_expired'`,
      [fixture.tenantId]
    );
    expect(audit.rows).toEqual([
      { payload: { datasetId, retentionDays: RETENTION_DAYS, snapshots: [{ snapshotId: old, version: 1 }] } }
    ]);

    // A second pass has nothing left to do for this tenant.
    await release();
    expect(await releasedIds(fixture)).toEqual([old]);
  });

  test("never deletes the only snapshot of a dataset, whatever its age", async () => {
    const fixture = await seedTenantGraph();
    await seedSnapshot(fixture, await seedDataset(fixture), 1, 400);
    await release();
    expect(await releasedIds(fixture)).toEqual([]);
  });

  test("keeps the snapshot with the latest source time, also when a later upload has an earlier one", async () => {
    const fixture = await seedTenantGraph();
    const datasetId = await seedDataset(fixture);
    await seedSnapshot(fixture, datasetId, 1, 90, 90);
    const backdated = await seedSnapshot(fixture, datasetId, 2, 80, 200);
    await seedSnapshot(fixture, datasetId, 3, 70, 150);
    await release();
    expect(await releasedIds(fixture)).toEqual([backdated]);
  });

  test("keeps snapshots of unfinished runs, current reports and reports of the last 30 days", async () => {
    const fixture = await seedTenantGraph();
    // Workers in other suites scan unfinished runs across all tenants.
    onTestFinished(async () => {
      await superuserPool().query(
        "UPDATE application_runs SET status = 'cancelled' WHERE tenant_id = $1 AND status IN ('queued', 'running')",
        [fixture.tenantId]
      );
    });
    const datasetId = await seedDataset(fixture);
    const seed = async (version: number, shape: Parameters<typeof seedRun>[2]) => {
      const snapshotId = await seedSnapshot(fixture, datasetId, version, 100 - version);
      await seedRun(fixture, snapshotId, shape);
      return snapshotId;
    };
    await seed(1, { status: "queued" });
    await seed(2, { status: "running" });
    await seed(3, { status: "succeeded", output: { current: true, ageDays: 80 } });
    await seed(4, { status: "succeeded", output: { current: false, ageDays: 10 } });
    const oldReport = await seed(5, { status: "succeeded", output: { current: false, ageDays: 40 } });
    const failedRun = await seed(6, { status: "failed" });
    await seedSnapshot(fixture, datasetId, 7, 50);

    await release();
    expect((await releasedIds(fixture)).sort()).toEqual([oldReport, failedRun].sort());
  });

  test("app_user cannot release a snapshot, and maintenance_user can change no other column", async () => {
    await expect(appPool().query("UPDATE dataset_snapshots SET storage_released_at = NOW()")).rejects.toMatchObject({ code: "42501" });
    await expect(maintenancePool().query("UPDATE dataset_snapshots SET checksum_sha256 = 'x'")).rejects.toMatchObject({ code: "42501" });
    await expect(maintenancePool().query("DELETE FROM dataset_snapshots")).rejects.toMatchObject({ code: "42501" });
  });
});
