import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, test, vi } from "vitest";
import type { DatasetSnapshotRecord, PolicyRule } from "@cogniplane/shared-types";

import { FakePool } from "../../test-helpers/fake-pool.js";
import { ApplicationExecutorError, type ApplicationExecutor } from "./application-executor.js";
import { ApplicationPolicyGuard, checkRunKillSwitchInTx } from "./application-policy.js";
import { ApplicationRunWorker } from "./application-run-worker.js";
import {
  APPLICATION_ENGINE_VERSION,
  APPLICATION_TEMPLATE_VERSION,
  buildPilotManifest,
  computeReleaseHash,
  PILOT_METRIC_DEFINITION,
  PILOT_STALE_TICKETS_SQL
} from "./application-sql.js";
import type { ApplicationStore } from "./application-store.js";
import {
  CsvValidationError,
  DatasetNotFoundError,
  DatasetStore,
  parseCsvRecords,
  validateInputCsvContent
} from "./dataset-store.js";

const TENANT_ID = "t-1";
const DS_ID = "ds-1";
const APP_ID = "app-1";
const REL_ID = "rel-1";
const RUN_ID = "run-1";
const ATT_ID = "att-1";
const NOW = new Date("2026-12-20T12:00:00.000Z");

const silentLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn()
};

function makeSnapshot(csvText: string, overrides: Partial<DatasetSnapshotRecord> = {}): DatasetSnapshotRecord {
  const buf = Buffer.from(csvText, "utf8");
  return {
    snapshotId: "snap-1",
    tenantId: TENANT_ID,
    datasetId: DS_ID,
    version: 1,
    storageBackend: "local",
    storageKey: "tenants/t-1/datasets/ds-1/snap-1.csv",
    sourceFormat: "csv",
    checksumSha256: createHash("sha256").update(buf).digest("hex"),
    rowCount: 1,
    fileSizeBytes: buf.byteLength,
    schema: [
      { name: "ticket_id", type: "text" },
      { name: "title", type: "text" },
      { name: "status", type: "text" },
      { name: "assignee", type: "text" },
      { name: "updated_at", type: "timestamp" }
    ],
    sourceSnapshotAt: "2026-12-20T11:00:00.000Z",
    uploadedByUserId: "u-1",
    createdAt: "2026-12-20T11:00:00.000Z",
    ...overrides
  };
}

describe("DatasetStore and CSV validation edge cases", () => {
  test("parses BOM, CRLF, and rejects unterminated quotes, empty headers, and duplicates; validates column types", () => {
    const parsed = parseCsvRecords("\uFEFFticket_id,count\r\nTCK-1,42\r\n");
    expect(parsed).toEqual({ headers: ["ticket_id", "count"], rows: [["TCK-1", "42"]] });

    expect(() => parseCsvRecords('ticket_id\n"unclosed')).toThrow(CsvValidationError);
    expect(() => parseCsvRecords(",title\n1,a\n")).toThrow(CsvValidationError);
    expect(() => parseCsvRecords("a,a\n1,2\n")).toThrow(CsvValidationError);

    expect(() =>
      validateInputCsvContent(Buffer.from("a\n1\n"), { requiredNonNullColumns: ["missing_col"] })
    ).toThrow(/missing/i);
    expect(() =>
      validateInputCsvContent(Buffer.from("n\nabc\n"), { columnTypes: { n: "integer" } })
    ).toThrow(/valid integer/i);
    expect(() =>
      validateInputCsvContent(Buffer.from("Amount,amount,state\n9000,120000,Booked\n"), { columnTypes: { amount: "number" } })
    ).toThrow(/duplicate column/i);
    expect(() =>
      validateInputCsvContent(Buffer.from("day\n2026-11-30T09:00Z\n"), { columnTypes: { day: "timestamp" } })
    ).toThrow(/valid timestamp/i);
    expect(() =>
      validateInputCsvContent(Buffer.from("day\n2026-11-30T09:00:00+01:00\n"), { columnTypes: { day: "timestamp" } })
    ).not.toThrow();
    expect(() =>
      validateInputCsvContent(Buffer.from("day\n2026-02-31\n"), { columnTypes: { day: "timestamp" } })
    ).toThrow(/valid timestamp/i);
    expect(() =>
      validateInputCsvContent(Buffer.from("id,n\nA,   \n"), { columnTypes: { n: "number" } })
    ).toThrow(/valid number/i);
    expect(() =>
      validateInputCsvContent(Buffer.from("n\n12.3x\n"), { columnTypes: { n: "number" } })
    ).toThrow(/valid number/i);
    expect(() =>
      validateInputCsvContent(Buffer.from("flag\nmaybe\n"), { columnTypes: { flag: "boolean" } })
    ).toThrow(/valid boolean/i);
  });

  test("DatasetStore CRUD, snapshot upload/rollback cleanup, readSnapshotBytes integrity, and output artifacts", async () => {
    const csv = "ticket_id,count\nTCK-1,5\n";
    const buf = Buffer.from(csv, "utf8");
    const checksum = createHash("sha256").update(buf).digest("hex");

    const pool = new FakePool();
    pool.onQuery("FROM datasets d", () => ({
      rows: [
        {
          dataset_id: DS_ID,
          source_kind: "csv_upload",
          tenant_id: TENANT_ID,
          name: "Tickets",
          description: "",
          max_freshness_seconds: 3600,
          created_by_user_id: "u-1",
          created_at: NOW,
          updated_at: NOW,
          snapshot_id: "snap-1",
          s_version: 1,
          source_format: "csv",
          row_count: 1,
          file_size_bytes: buf.byteLength,
          checksum_sha256: checksum,
          schema_json: [{ name: "ticket_id", type: "text" }],
          source_snapshot_at: NOW,
          s_created_at: NOW
        }
      ],
      rowCount: 1
    }));
    pool.onQuery("role AS actor_role", () => ({ rows: [{ actor_role: "owner" }], rowCount: 1 }));
    pool.onQuery("INSERT INTO datasets", () => ({
      rows: [
        {
          dataset_id: DS_ID,
          tenant_id: TENANT_ID,
          name: "Tickets",
          description: "Desc",
          max_freshness_seconds: null,
          created_by_user_id: "u-1",
          created_at: NOW,
          updated_at: NOW
        }
      ],
      rowCount: 1
    }));
    pool.onQuery("INSERT INTO audit_events", () => ({ rows: [], rowCount: 1 }));
    pool.onQuery("FROM datasets WHERE tenant_id = $1 AND dataset_id = $2", () => ({
      rows: [{ dataset_id: DS_ID }],
      rowCount: 1
    }));
    pool.onQuery("INSERT INTO application_storage_gc", () => ({ rows: [], rowCount: 1 }));
    pool.onQuery("COALESCE(MAX(version), 0) + 1", () => ({ rows: [{ next_version: 1 }], rowCount: 1 }));
    pool.onQuery("FROM application_triggers t", () => ({ rows: [], rowCount: 0 }));
    pool.onQuery("INSERT INTO dataset_snapshots", () => ({
      rows: [
        {
          snapshot_id: "snap-1",
          tenant_id: TENANT_ID,
          dataset_id: DS_ID,
          version: 1,
          storage_backend: "local",
          storage_key: "tenants/t-1/datasets/ds-1/snap-1.csv",
          source_format: "csv",
          checksum_sha256: checksum,
          row_count: 1,
          file_size_bytes: buf.byteLength,
          schema_json: [{ name: "ticket_id", type: "text" }],
          source_snapshot_at: NOW,
          uploaded_by_user_id: "u-1",
          created_at: NOW
        }
      ],
      rowCount: 1
    }));
    pool.onQuery("SELECT pg_current_xact_id", () => ({ rows: [{ xid: "100" }], rowCount: 1 }));
    pool.onQuery("UPDATE datasets SET updated_at", () => ({ rows: [], rowCount: 1 }));
    pool.onQuery("FROM dataset_snapshots", () => ({
      rows: [
        {
          snapshot_id: "snap-1",
          tenant_id: TENANT_ID,
          dataset_id: DS_ID,
          version: 1,
          storage_backend: "local",
          storage_key: "tenants/t-1/datasets/ds-1/snap-1.csv",
          source_format: "csv",
          checksum_sha256: checksum,
          row_count: 1,
          file_size_bytes: buf.byteLength,
          schema_json: [{ name: "ticket_id", type: "text" }],
          source_snapshot_at: NOW,
          uploaded_by_user_id: "u-1",
          created_at: NOW
        }
      ],
      rowCount: 1
    }));

    const storage = {
      put: vi.fn().mockImplementation(async ({ storageKey }: { storageKey: string }) => ({
        storageBackend: "local" as const,
        storageKey,
        checksumSha256: checksum,
        fileSizeBytes: buf.byteLength
      })),
      openReadStream: vi.fn().mockImplementation(async () => ({
        stream: Readable.from(buf)
      })),
      delete: vi.fn().mockResolvedValue(undefined)
    };

    const store = new DatasetStore(pool.asPool(), storage);
    expect(await store.listDatasets(TENANT_ID)).toHaveLength(1);
    expect((await store.getDataset(TENANT_ID, DS_ID))?.datasetId).toBe(DS_ID);
    expect(await store.getDataset(TENANT_ID, "missing")).toBeNull();

    const created = await store.createDataset(TENANT_ID, { name: "Tickets", description: "Desc" }, "u-1");
    expect(created.name).toBe("Tickets");

    const snap = await store.uploadCsvSnapshot(TENANT_ID, DS_ID, buf, { uploadedByUserId: "u-1" });
    expect(snap.version).toBe(1);
    expect((await store.getSnapshotById(TENANT_ID, "snap-1"))?.snapshotId).toBe("snap-1");
    expect((await store.getLatestSnapshot(TENANT_ID, DS_ID))?.snapshotId).toBe("snap-1");

    const readBytes = await store.readSnapshotBytes(snap);
    expect(readBytes.toString("utf8")).toBe(csv);

    await expect(store.readSnapshotBytes({ ...snap, checksumSha256: "bad-hash" })).rejects.toThrow(/checksum verification/i);

    const outObj = await store.putOutputArtifact(TENANT_ID, APP_ID, RUN_ID, ATT_ID, Buffer.from("{}"));
    expect(outObj.storageKey).toContain("outputs/run-1-att-1.json");

    // Missing dataset throws DatasetNotFoundError
    const missPool = new FakePool();
    missPool.onQuery("FROM datasets WHERE tenant_id = $1 AND dataset_id = $2", () => ({ rows: [], rowCount: 0 }));
    await expect(
      new DatasetStore(missPool.asPool(), storage).uploadCsvSnapshot(TENANT_ID, DS_ID, buf, { uploadedByUserId: "u-1" })
    ).rejects.toBeInstanceOf(DatasetNotFoundError);

    // Failed DB insert after storage.put deletes orphaned blob
    const failPool = new FakePool();
    failPool.onQuery("role AS actor_role", () => ({ rows: [{ actor_role: "owner" }], rowCount: 1 }));
    failPool.onQuery("FROM datasets d", () => ({
      rows: [{ dataset_id: DS_ID, tenant_id: TENANT_ID, source_kind: "csv_upload" }],
      rowCount: 1
    }));
    failPool.onQuery("FROM datasets WHERE tenant_id = $1 AND dataset_id = $2", () => ({
      rows: [{ dataset_id: DS_ID }],
      rowCount: 1
    }));
    failPool.onQuery("INSERT INTO application_storage_gc", () => ({ rows: [], rowCount: 1 }));
    failPool.onQuery("COALESCE(MAX(version), 0) + 1", () => {
      throw new Error("db failure");
    });
    await expect(
      new DatasetStore(failPool.asPool(), storage).uploadCsvSnapshot(TENANT_ID, DS_ID, buf, { uploadedByUserId: "u-1" })
    ).rejects.toThrow("db failure");
    expect(storage.delete).toHaveBeenCalledTimes(1);
  });
});

describe("ApplicationPolicyGuard monitor & checkRunKillSwitchInTx", () => {
  const killRule: PolicyRule = {
    ruleId: "rule-kill",
    tenantId: TENANT_ID,
    name: "Kill app",
    description: null,
    priority: 1,
    enabled: true,
    effect: "block",
    conditions: { categories: ["applications"], turnContexts: ["application"] },
    reason: "Maintenance pause",
    createdBy: "u-1",
    revision: 1,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z"
  };

  test("monitor mode records decision without blocking and swallows decision write failures", async () => {
    const guard = new ApplicationPolicyGuard({
      rules: { list: vi.fn().mockResolvedValue([killRule]) } as never,
      decisions: { record: vi.fn().mockRejectedValue(new Error("audit down")) } as never,
      tenantSettings: { get: vi.fn().mockResolvedValue({ policyEnforcementMode: "monitor" }) } as never
    });
    const res = await guard.checkRunKillSwitch({
      tenantId: TENANT_ID,
      applicationId: APP_ID,
      slug: "stale-open-tickets-168h",
      runId: RUN_ID
    });
    expect(res).toEqual({ allowed: true, matchedRuleId: "rule-kill", mode: "monitor" });
  });

  test("checkRunKillSwitchInTx blocks under enforce and allows under monitor", async () => {
    const pool = new FakePool();
    pool.onQuery("FROM policy_rule", () => ({
      rows: [
        {
          rule_id: "rule-kill",
          tenant_id: TENANT_ID,
          name: "Kill app",
          description: null,
          priority: 1,
          enabled: true,
          effect: "block",
          conditions_json: { categories: ["applications"], turnContexts: ["application"] },
          reason: "Emergency stop",
          created_by: null,
          revision: 1,
          created_at: NOW,
          updated_at: NOW
        }
      ],
      rowCount: 1
    }));
    pool.onQuery("FROM tenant_settings", () => ({
      rows: [{ policy_enforcement_mode: "enforce" }],
      rowCount: 1
    }));
    const client = await pool.connect();
    const blocked = await checkRunKillSwitchInTx(client, {
      tenantId: TENANT_ID,
      applicationId: APP_ID,
      slug: "stale-open-tickets-168h"
    });
    expect(blocked).toEqual({
      allowed: false,
      matchedRuleId: "rule-kill",
      reason: "Emergency stop",
      mode: "enforce"
    });

    const monPool = new FakePool();
    monPool.onQuery("FROM policy_rule", () => ({ rows: [], rowCount: 0 }));
    monPool.onQuery("FROM tenant_settings", () => ({ rows: [{ policy_enforcement_mode: "monitor" }], rowCount: 1 }));
    const allowed = await checkRunKillSwitchInTx(await monPool.connect(), {
      tenantId: TENANT_ID,
      applicationId: APP_ID,
      slug: "stale-open-tickets-168h"
    });
    expect(allowed).toEqual({ allowed: true, matchedRuleId: null, mode: "monitor" });
  });
});

describe("ApplicationRunWorker", () => {
  const manifest = buildPilotManifest(DS_ID);
  const validHash = computeReleaseHash({
    sqlQuery: PILOT_STALE_TICKETS_SQL,
    manifest,
    metricDefinition: PILOT_METRIC_DEFINITION,
    mandateVersion: 1,
    engineVersion: APPLICATION_ENGINE_VERSION,
    templateVersion: APPLICATION_TEMPLATE_VERSION
  });

  function makeClaimed(overrides: Record<string, unknown> = {}) {
    return {
      run: {
        runId: RUN_ID,
        tenantId: TENANT_ID,
        applicationId: APP_ID,
        releaseId: REL_ID,
        mandateVersion: 1,
        triggerKind: "manual" as const,
        humanPresence: true,
        initiatedByUserId: "u-1",
        referenceTime: NOW.toISOString(),
        timezone: "UTC",
        status: "running" as const,
        attemptCount: 1,
        maxAttempts: 3,
        currentAttemptId: ATT_ID,
        winningAttemptId: null,
        sourceSnapshotAt: null,
        startedAt: NOW.toISOString(),
        finishedAt: null,
        publishedAt: null,
        errorCode: null,
        errorMessage: null,
        createdAt: NOW.toISOString()
      },
      attempt: {
        attemptId: ATT_ID,
        tenantId: TENANT_ID,
        runId: RUN_ID,
        attemptNumber: 1,
        fencingToken: 1,
        workerOwnerId: "w-1",
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        status: "running" as const,
        sandboxId: null,
        executorStartMs: null,
        executorDurationMs: null,
        inputBytes: null,
        outputBytes: null,
        estimatedCostMicrousd: null,
        errorCode: null,
        errorMessage: null,
        startedAt: NOW.toISOString(),
        finishedAt: null
      },
      release: {
        releaseId: REL_ID,
        tenantId: TENANT_ID,
        applicationId: APP_ID,
        version: 1,
        status: "approved" as const,
        revisionHash: validHash,
        mandateVersion: 1,
        sqlQuery: PILOT_STALE_TICKETS_SQL,
        manifest,
        metricDefinition: PILOT_METRIC_DEFINITION,
        engineVersion: APPLICATION_ENGINE_VERSION,
        templateVersion: APPLICATION_TEMPLATE_VERSION,
        createdByUserId: "u-1",
        submittedByUserId: "u-1",
        submittedAt: NOW.toISOString(),
        approvedByUserId: "u-2",
        approvedByRole: "owner",
        approvedAt: NOW.toISOString(),
        approvalNote: null,
        createdAt: NOW.toISOString()
      },
      application: {
        applicationId: APP_ID,
        tenantId: TENANT_ID,
        slug: "stale-open-tickets-168h",
        name: "Stale Open Tickets",
        description: "",
        status: "active" as "active" | "suspended" | "archived",
        mandateVersion: 1,
        activeReleaseId: REL_ID,
        scheduleCron: "0 8 * * *",
        scheduleTimezone: "UTC",
        nextRunAt: NOW.toISOString(),
        maxExecutorMsPerDay: null,
        createdByUserId: "u-1",
        createdAt: NOW.toISOString(),
        updatedAt: NOW.toISOString()
      },
      pinnedInputs: null,
      ...overrides
    };
  }

  function makeWorkerPools() {
    const maintenanceDb = new FakePool();
    maintenanceDb.onQuery("FROM application_runs r", () => ({
      rows: [{ tenant_id: TENANT_ID, run_id: RUN_ID, attempt_id: ATT_ID }],
      rowCount: 1
    }));
    maintenanceDb.onQuery("UPDATE application_test_executions", () => ({ rows: [], rowCount: 0 }));
    maintenanceDb.onQuery("FROM application_sandbox_cleanup", () => ({
      rows: [{ tenant_id: TENANT_ID, sandbox_id: "sbx-orphan" }],
      rowCount: 1
    }));
    maintenanceDb.onQuery("UPDATE application_sandbox_cleanup", () => ({ rows: [], rowCount: 1 }));
    maintenanceDb.onQuery("DELETE FROM application_sandbox_cleanup", () => ({ rows: [], rowCount: 1 }));
    maintenanceDb.onQuery("FROM applications", () => ({
      rows: [{ tenant_id: TENANT_ID, application_id: APP_ID }],
      rowCount: 1
    }));
    maintenanceDb.onQuery("FROM application_runs", () => ({
      rows: [{ tenant_id: TENANT_ID, run_id: RUN_ID }],
      rowCount: 1
    }));
    return { db: new FakePool().asPool(), maintenanceDb: maintenanceDb.asPool() };
  }

  test("tick orchestrates lease reclaim, sandbox cleanup, scheduled enqueue, and successful run publication", async () => {
    const csv = "ticket_id,title,status,assignee,updated_at\nTCK-1,Stale,open,a@b.c,2026-12-01T00:00:00Z\n";
    const snap = makeSnapshot(csv);
    const { db, maintenanceDb } = makeWorkerPools();

    const applications = {
      reclaimExpiredAttempt: vi.fn().mockResolvedValue({ reclaimed: true, requeued: true, orphanedSandboxId: null }),
      enqueueDueScheduledRun: vi.fn().mockResolvedValue({ runId: "sched-1" }),
      claimRunAttempt: vi.fn().mockResolvedValue(makeClaimed()),
      renewRunLease: vi.fn().mockResolvedValue(true),
      recordRunEvent: vi.fn().mockResolvedValue(undefined),
      savePinnedInputs: vi.fn().mockResolvedValue(true),
      attachAttemptSandbox: vi.fn().mockResolvedValue(true),
      queueSandboxCleanup: vi.fn().mockResolvedValue(undefined),
      publishAttemptOutput: vi.fn().mockResolvedValue({ published: true, output: { outputId: "out-1" } }),
      failAttempt: vi.fn().mockResolvedValue(undefined)
    } as unknown as ApplicationStore;

    const datasets = {
      getDataset: vi.fn().mockResolvedValue({ datasetId: DS_ID, maxFreshnessSeconds: null }),
      getLatestSnapshot: vi.fn().mockResolvedValue(snap),
      getSnapshotById: vi.fn().mockResolvedValue(snap),
      readSnapshotBytes: vi.fn().mockResolvedValue(Buffer.from(csv, "utf8")),
      putOutputArtifact: vi.fn().mockResolvedValue({ storageKey: "k", checksumSha256: "h" })
    } as unknown as DatasetStore;

    const executor: ApplicationExecutor = {
      engineVersion: APPLICATION_ENGINE_VERSION,
      templateVersion: APPLICATION_TEMPLATE_VERSION,
      executeDuckDb: vi.fn().mockImplementation(async (req) => {
        await req.onSandboxCreated?.("sbx-new");
        return {
          columns: manifest.outputColumns,
          rows: [
            {
              ticket_id: "TCK-1",
              title: "Stale",
              status: "open",
              assignee: "a@b.c",
              updated_at: "2026-12-01T00:00:00Z",
              hours_since_update: 200
            }
          ],
          fullRows: [
            {
              ticket_id: "TCK-1",
              title: "Stale",
              status: "open",
              assignee: "a@b.c",
              updated_at: "2026-12-01T00:00:00Z",
              hours_since_update: 200
            }
          ],
          totalRowCount: 1,
          executorStartMs: 50,
          executorDurationMs: 120,
          inputBytes: 60,
          outputBytes: 120,
          estimatedCostMicrousd: 10
        };
      }),
      killSandbox: vi.fn().mockResolvedValue(undefined)
    };

    const policyGuard = {
      checkRunKillSwitch: vi.fn().mockResolvedValue({ allowed: true, matchedRuleId: null, mode: "enforce" })
    } as unknown as ApplicationPolicyGuard;

    const worker = new ApplicationRunWorker({
      executors: ["e2b_duckdb"],
      db,
      maintenanceDb,
      applications,
      datasets,
      executor,
      policyGuard,
      logger: silentLogger as never,
      pollIntervalMs: 60_000
    });

    const summary = await worker.tick();
    expect(summary).toEqual({ enqueued: 1, reclaimed: 1, processed: 1 });
    expect(executor.killSandbox).toHaveBeenCalledWith("sbx-orphan");
    expect(applications.publishAttemptOutput).toHaveBeenCalledTimes(1);

    worker.start();
    await worker.close();
    expect(await worker.tick()).toEqual({ enqueued: 0, reclaimed: 0, processed: 0 });
  });

  test("handles pre-execution refusals and input validation failures cleanly", async () => {
    const csv = "ticket_id,title,status,assignee,updated_at\nTCK-1,Stale,open,a@b.c,2026-12-01T00:00:00Z\n";
    const snap = makeSnapshot(csv);

    async function runWithOverrides(opts: {
      claimed?: ReturnType<typeof makeClaimed>;
      policyAllowed?: boolean;
      snapshot?: DatasetSnapshotRecord | null;
      bytes?: Buffer;
      maxAggregateInputBytes?: number;
      executeError?: Error;
    }) {
      const mDb = new FakePool();
      mDb.onQuery("FROM application_runs r", () => ({ rows: [], rowCount: 0 }));
      mDb.onQuery("UPDATE application_test_executions", () => ({ rows: [], rowCount: 0 }));
      mDb.onQuery("FROM application_sandbox_cleanup", () => ({ rows: [], rowCount: 0 }));
      mDb.onQuery("FROM applications", () => ({ rows: [], rowCount: 0 }));
      mDb.onQuery("FROM application_runs", () => ({ rows: [{ tenant_id: TENANT_ID, run_id: RUN_ID }], rowCount: 1 }));

      const failAttempt = vi.fn().mockResolvedValue(undefined);
      const applications = {
        reclaimExpiredAttempt: vi.fn(),
        enqueueDueScheduledRun: vi.fn(),
        claimRunAttempt: vi.fn().mockResolvedValue(opts.claimed ?? makeClaimed()),
        renewRunLease: vi.fn().mockResolvedValue(true),
        recordRunEvent: vi.fn().mockResolvedValue(undefined),
        savePinnedInputs: vi.fn().mockResolvedValue(true),
        attachAttemptSandbox: vi.fn().mockResolvedValue(false),
        queueSandboxCleanup: vi.fn().mockResolvedValue(undefined),
        publishAttemptOutput: vi.fn(),
        failAttempt
      } as unknown as ApplicationStore;

      const datasets = {
        getDataset: vi.fn().mockResolvedValue({ datasetId: DS_ID, maxFreshnessSeconds: 7200 }),
        getLatestSnapshot: vi.fn().mockResolvedValue(opts.snapshot === undefined ? snap : opts.snapshot),
        getSnapshotById: vi.fn().mockResolvedValue(opts.snapshot === undefined ? snap : opts.snapshot),
        readSnapshotBytes: vi.fn().mockResolvedValue(opts.bytes ?? Buffer.from(csv, "utf8"))
      } as unknown as DatasetStore;

      const executor: ApplicationExecutor = {
        engineVersion: APPLICATION_ENGINE_VERSION,
        templateVersion: APPLICATION_TEMPLATE_VERSION,
        executeDuckDb: opts.executeError
          ? vi.fn().mockRejectedValue(opts.executeError)
          : vi.fn().mockImplementation(async (req) => {
              await req.onSandboxCreated?.("sbx-1");
              return {
                columns: manifest.outputColumns,
                rows: [],
                fullRows: [],
                totalRowCount: 5,
                executorStartMs: 10,
                executorDurationMs: 10,
                inputBytes: 10,
                outputBytes: 10,
                estimatedCostMicrousd: 1
              };
            })
      };

      const policyGuard = {
        checkRunKillSwitch: vi.fn().mockResolvedValue(
          opts.policyAllowed === false
            ? { allowed: false, matchedRuleId: "r-1", reason: "Blocked", mode: "enforce" }
            : { allowed: true, matchedRuleId: null, mode: "enforce" }
        )
      } as unknown as ApplicationPolicyGuard;

      const worker = new ApplicationRunWorker({
        executors: ["e2b_duckdb"],
        db: new FakePool().asPool(),
        maintenanceDb: mDb.asPool(),
        applications,
        datasets,
        executor,
        policyGuard,
        logger: silentLogger as never,
        maxAggregateInputBytes: opts.maxAggregateInputBytes
      });
      await worker.tick();
      return failAttempt;
    }

    // 1. Runtime version mismatch
    let claimed = makeClaimed();
    claimed.release.engineVersion = "old";
    expect((await runWithOverrides({ claimed })).mock.calls[0]?.[0]).toMatchObject({
      status: "refused",
      errorCode: "runtime_version_mismatch"
    });

    // 2. Inactive mandate/release
    claimed = makeClaimed();
    claimed.application.status = "suspended";
    expect((await runWithOverrides({ claimed })).mock.calls[0]?.[0]).toMatchObject({
      status: "refused",
      errorCode: "mandate_or_release_invalid"
    });

    // 3. Policy kill-switch
    expect((await runWithOverrides({ policyAllowed: false })).mock.calls[0]?.[0]).toMatchObject({
      status: "refused",
      errorCode: "policy_kill_switch"
    });

    // 4. Missing snapshot
    expect((await runWithOverrides({ snapshot: null })).mock.calls[0]?.[0]).toMatchObject({
      status: "failed",
      errorCode: "missing_dataset_snapshot"
    });

    // 5. Pinned snapshot checksum mismatch
    claimed = makeClaimed({
      pinnedInputs: {
        tickets: {
          snapshotId: "snap-1",
          datasetId: DS_ID,
          version: 1,
          checksumSha256: "other-hash",
          sourceFormat: "csv",
          sourceSnapshotAt: snap.sourceSnapshotAt,
          schema: snap.schema
        }
      }
    });
    expect((await runWithOverrides({ claimed })).mock.calls[0]?.[0]).toMatchObject({
      status: "failed",
      errorCode: "snapshot_checksum_mismatch"
    });

    // 5b. Snapshot whose file retention deleted
    expect(
      (await runWithOverrides({ snapshot: makeSnapshot(csv, { storageReleasedAt: NOW.toISOString() }) })).mock.calls[0]?.[0]
    ).toMatchObject({ status: "failed", errorCode: "expired_dataset_snapshot" });

    // 6. Future snapshot
    expect(
      (await runWithOverrides({ snapshot: makeSnapshot(csv, { sourceSnapshotAt: "2099-01-01T00:00:00.000Z" }) })).mock.calls[0]?.[0]
    ).toMatchObject({ status: "failed", errorCode: "future_dataset_snapshot" });

    // 7. Stale snapshot
    expect(
      (await runWithOverrides({ snapshot: makeSnapshot(csv, { sourceSnapshotAt: "2020-01-01T00:00:00.000Z" }) })).mock.calls[0]?.[0]
    ).toMatchObject({ status: "failed", errorCode: "stale_dataset_snapshot" });

    // 7b. The same old snapshot, found unchanged by a later sync, passes the freshness check
    const oldSnapshot = makeSnapshot(csv, { sourceSnapshotAt: "2020-01-01T00:00:00.000Z" });
    const verifiedPin = (sourceVerifiedAt: string) => makeClaimed({
      pinnedInputs: {
        tickets: {
          snapshotId: oldSnapshot.snapshotId, datasetId: DS_ID, version: 1, checksumSha256: oldSnapshot.checksumSha256,
          sourceFormat: "csv", sourceSnapshotAt: oldSnapshot.sourceSnapshotAt, sourceVerifiedAt, schema: oldSnapshot.schema
        }
      }
    });
    expect(
      (await runWithOverrides({ claimed: verifiedPin(NOW.toISOString()), snapshot: oldSnapshot })).mock.calls[0]?.[0]?.errorCode
    ).not.toBe("stale_dataset_snapshot");
    expect(
      (await runWithOverrides({ claimed: verifiedPin("2020-01-02T00:00:00.000Z"), snapshot: oldSnapshot })).mock.calls[0]?.[0]
    ).toMatchObject({ errorCode: "stale_dataset_snapshot" });

    // 8. Missing required columns
    expect(
      (await runWithOverrides({ snapshot: makeSnapshot(csv, { schema: [{ name: "ticket_id", type: "text" }] }) })).mock.calls[0]?.[0]
    ).toMatchObject({ status: "failed", errorCode: "missing_required_columns" });

    // 9. Aggregate size exceeded
    expect((await runWithOverrides({ maxAggregateInputBytes: 5 })).mock.calls[0]?.[0]).toMatchObject({
      status: "failed",
      errorCode: "input_size_limit_exceeded"
    });

    // 10. Invalid CSV values
    expect(
      (await runWithOverrides({ bytes: Buffer.from("ticket_id,title,status,assignee,updated_at\n,Stale,open,a@b.c,2026-12-01T00:00:00Z\n") })).mock
        .calls[0]?.[0]
    ).toMatchObject({ status: "failed", errorCode: "invalid_dataset_values" });

    // 11. Failed sandbox attach throws ApplicationExecutorError
    expect((await runWithOverrides({})).mock.calls[0]?.[0]).toMatchObject({
      status: "refused",
      errorCode: "mandate_or_release_invalid"
    });

    // 12. Unexpected execution error
    expect(
      (await runWithOverrides({ executeError: new ApplicationExecutorError("e2b_timeout", "Timed out") })).mock.calls[0]?.[0]
    ).toMatchObject({ status: "failed", errorCode: "e2b_timeout" });
  });

  type SyncCall = { tenantId: string; datasetId: string; options: { onlyIfDue?: boolean; signal?: AbortSignal } };

  /** A worker with `due` datasets, whose syncs run `sync`. `calls` holds each started sync. */
  function makeSyncWorker(
    due: Array<{ tenant_id: string; dataset_id: string }>,
    sync: (call: SyncCall) => Promise<unknown>,
    logger: Record<string, unknown> = silentLogger as never
  ) {
    const maintenanceDb = new FakePool();
    maintenanceDb.onQuery("FROM datasets", (_sql, params) => {
      const busyTenants = (params?.[1] ?? []) as string[];
      const rows = due.filter((row) => !busyTenants.includes(row.tenant_id));
      return { rows, rowCount: rows.length };
    });
    maintenanceDb.onQuery(/.*/, () => ({ rows: [], rowCount: 0 }));
    const calls: SyncCall[] = [];
    const worker = new ApplicationRunWorker({
      executors: ["e2b_duckdb"],
      db: new FakePool().asPool(),
      maintenanceDb: maintenanceDb.asPool(),
      applications: {} as ApplicationStore,
      datasets: {} as DatasetStore,
      ingestion: {
        syncProxyMcpDataset: (tenantId: string, datasetId: string, options: SyncCall["options"]) => {
          const call = { tenantId, datasetId, options };
          calls.push(call);
          return sync(call);
        }
      } as never,
      executor: {
        engineVersion: APPLICATION_ENGINE_VERSION,
        templateVersion: APPLICATION_TEMPLATE_VERSION,
        executeDuckDb: vi.fn()
      },
      policyGuard: {} as ApplicationPolicyGuard,
      logger: logger as never
    });
    return { worker, calls };
  }

  test("syncTick runs due syncs with onlyIfDue and survives a failed one", async () => {
    const warn = vi.fn();
    const { worker, calls } = makeSyncWorker(
      [{ tenant_id: "t-1", dataset_id: "ds-1" }, { tenant_id: "t-2", dataset_id: "ds-2" }],
      async ({ tenantId }) => {
        if (tenantId === "t-2") throw new Error("transient network error");
        return null;
      },
      { ...silentLogger, warn }
    );
    expect(await worker.syncTick()).toBe(1);
    expect(calls.map((c) => [c.tenantId, c.datasetId, c.options.onlyIfDue])).toEqual([["t-1", "ds-1", true], ["t-2", "ds-2", true]]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test("a slow sync does not delay runs, holds one slot per tenant, and stops on close", async () => {
    const due = ["t-1", "t-1", "t-2", "t-3", "t-4", "t-5"].map((tenant_id, i) => ({ tenant_id, dataset_id: `ds-${i}` }));
    const { worker, calls } = makeSyncWorker(due, ({ options }) =>
      new Promise((_resolve, reject) => {
        options.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      })
    );
    const syncing = worker.syncTick();
    await vi.waitFor(() => expect(calls.map((c) => c.tenantId)).toEqual(["t-1", "t-2", "t-3", "t-4"]));
    // Every slot is in use, and the run loop still completes.
    expect(await worker.tick()).toEqual({ enqueued: 0, reclaimed: 0, processed: 0 });
    expect(await worker.syncTick()).toBe(0);
    expect(calls).toHaveLength(4);

    await worker.close();
    expect(await syncing).toBe(0);
    expect(await worker.syncTick()).toBe(0);
  });
});
