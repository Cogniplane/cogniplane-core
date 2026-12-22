import { test, expect, vi } from "vitest";

import { createTestConfig } from "../test-helpers/test-config.js";
import { createSilentLogger } from "../test-helpers/silent-logger.js";
import { buildSchedulerWorker } from "./build-scheduler-worker.js";
import type { SchedulerWorkerDeps } from "./scheduler-worker.js";
import type { PiiScanJobHandler } from "./pii/pii-scan-job-handler.js";
import type { PiiScanJobStore } from "./pii/pii-scan-job-store.js";

// The worker must exist when either the cron scheduler or the async PII scan
// drain is active. The cron half has its own gate, so PII scans still drain
// when SCHEDULER_ENABLED=false.

type SchedulerWorkerInput = Parameters<typeof buildSchedulerWorker>[1];

function makeInput(overrides?: Partial<SchedulerWorkerInput>) {
  // Only `userSettings.listDueJobs` runs in tick(). The other members are stubs
  // that tick() never calls. The input has the worker's real parameter type, so a
  // signature change, such as a renamed dependency, fails the build.
  const listDueJobs = vi.fn(async () => []);
  const stub = <T>() => ({}) as T;
  const input: SchedulerWorkerInput = {
    userSettings: {
      listDueJobs,
      disableJob: vi.fn(async () => {}),
      sweepStaleJobRuns: vi.fn(async () => [])
    } as unknown as SchedulerWorkerInput["userSettings"],
    sessions: stub<SchedulerWorkerInput["sessions"]>(),
    messages: stub<SchedulerWorkerInput["messages"]>(),
    toolContexts: stub<SchedulerWorkerInput["toolContexts"]>(),
    executions: stub<SchedulerWorkerInput["executions"]>(),
    limits: stub<SchedulerWorkerInput["limits"]>(),
    runtimeAdapter: stub<SchedulerWorkerInput["runtimeAdapter"]>(),
    dynamicConfig: stub<SchedulerWorkerInput["dynamicConfig"]>(),
    customModels: stub<SchedulerWorkerInput["customModels"]>(),
    providerCredentials: stub<SchedulerWorkerInput["providerCredentials"]>(),
    auditEvents: stub<SchedulerWorkerInput["auditEvents"]>(),
    logger: createSilentLogger(),
    ...overrides
  };
  return { input, listDueJobs };
}

function makePiiSubsystem() {
  const claimDueJobs = vi.fn(async () => []);
  const execute = vi.fn(async () => {});
  return {
    piiScanJobs: { claimDueJobs } as unknown as PiiScanJobStore,
    piiScanJobHandler: { execute } as unknown as PiiScanJobHandler,
    claimDueJobs,
    execute
  };
}

test("returns null when scheduler is disabled and PII provider is disabled", () => {
  const config = createTestConfig({ SCHEDULER_ENABLED: false, PII_PROVIDER_ENABLED: false });
  const { input } = makeInput();
  expect(buildSchedulerWorker(config, input)).toBeNull();
});

test("builds a worker when scheduler is enabled (PII provider off)", () => {
  const config = createTestConfig({ SCHEDULER_ENABLED: true, PII_PROVIDER_ENABLED: false });
  const { input } = makeInput();
  expect(buildSchedulerWorker(config, input)).not.toBeNull();
});

test("builds a worker when scheduler is disabled but the PII drain is enabled", () => {
  const config = createTestConfig({ SCHEDULER_ENABLED: false, PII_PROVIDER_ENABLED: true });
  const pii = makePiiSubsystem();
  const { input } = makeInput({
    piiScanJobs: pii.piiScanJobs,
    piiScanJobHandler: pii.piiScanJobHandler
  });
  expect(buildSchedulerWorker(config, input)).not.toBeNull();
});

test("runs the PII drain without the remote provider", async () => {
  // Rules-only detect still queues artifact scans. Without a drain, those
  // uploads stay pending forever.
  const config = createTestConfig({ SCHEDULER_ENABLED: false, PII_PROVIDER_ENABLED: false });
  const pii = makePiiSubsystem();
  const { input } = makeInput({
    piiScanJobs: pii.piiScanJobs,
    piiScanJobHandler: pii.piiScanJobHandler
  });

  const worker = buildSchedulerWorker(config, input);
  expect(worker).not.toBeNull();
  await worker!.tick();

  expect(pii.claimDueJobs).toHaveBeenCalledTimes(1);
});

test("a partially-wired PII subsystem does not enable the drain", () => {
  // Only one of the two halves present — not enough to drive the drain.
  const config = createTestConfig({ SCHEDULER_ENABLED: false, PII_PROVIDER_ENABLED: true });
  const pii = makePiiSubsystem();
  const { input } = makeInput({ piiScanJobs: pii.piiScanJobs });
  expect(buildSchedulerWorker(config, input)).toBeNull();
});

test("scheduler-disabled PII-only worker skips the cron half on tick", async () => {
  const config = createTestConfig({ SCHEDULER_ENABLED: false, PII_PROVIDER_ENABLED: true });
  const pii = makePiiSubsystem();
  const { input, listDueJobs } = makeInput({
    piiScanJobs: pii.piiScanJobs,
    piiScanJobHandler: pii.piiScanJobHandler
  });

  const worker = buildSchedulerWorker(config, input);
  expect(worker).not.toBeNull();
  await worker!.tick();

  // Cron half is gated off: no due-job query at all.
  expect(listDueJobs).not.toHaveBeenCalled();
  // PII half still drains.
  expect(pii.claimDueJobs).toHaveBeenCalledTimes(1);
});

// The session store serves both session retention jobs. Each job has its own
// switch, and either one alone keeps the worker.
function makeSessionRetention() {
  const removed = { deletedSessions: 0, deletedObjects: 0, purgedRuntimes: 0 };
  const cleanupExpired = vi.fn(async () => removed);
  const cleanupExpiredScheduled = vi.fn(async () => removed);
  const store = { cleanupExpired, cleanupExpiredScheduled } as unknown as SchedulerWorkerInput["sessions"];
  const sessionStorage = { delete: vi.fn(async () => undefined) };
  return {
    overrides: { sessionTrash: store, scheduledSessions: store, sessionStorage },
    cleanupExpired,
    cleanupExpiredScheduled,
    sessionStorage
  };
}

const ONLY_SESSION_RETENTION = {
  SCHEDULER_ENABLED: false,
  PII_PROVIDER_ENABLED: false,
  PROJECT_FILE_RETENTION_ENABLED: false
} as const;

test("scheduled session retention alone keeps the worker and passes the configured window", async () => {
  const config = createTestConfig({
    ...ONLY_SESSION_RETENTION,
    SESSION_TRASH_RETENTION_ENABLED: false,
    SCHEDULED_SESSION_RETENTION_ENABLED: true,
    SCHEDULED_SESSION_RETENTION_DAYS: 45
  });
  const retention = makeSessionRetention();
  const { input, listDueJobs } = makeInput(retention.overrides);

  const worker = buildSchedulerWorker(config, input);
  expect(worker).not.toBeNull();
  await worker!.tick();
  expect(await worker!.drain(1_000)).toBe(true);

  expect(retention.cleanupExpiredScheduled).toHaveBeenCalledWith(
    retention.sessionStorage,
    expect.objectContaining({ retentionDays: 45 })
  );
  expect(retention.cleanupExpired).not.toHaveBeenCalled();
  expect(listDueJobs).not.toHaveBeenCalled();
});

test("SCHEDULED_SESSION_RETENTION_ENABLED=false keeps scheduled sessions and leaves Trash retention on", async () => {
  const config = createTestConfig({
    ...ONLY_SESSION_RETENTION,
    SESSION_TRASH_RETENTION_ENABLED: true,
    SCHEDULED_SESSION_RETENTION_ENABLED: false
  });
  const retention = makeSessionRetention();
  const { input } = makeInput(retention.overrides);

  const worker = buildSchedulerWorker(config, input);
  expect(worker).not.toBeNull();
  await worker!.tick();
  expect(await worker!.drain(1_000)).toBe(true);

  expect(retention.cleanupExpired).toHaveBeenCalledTimes(1);
  expect(retention.cleanupExpiredScheduled).not.toHaveBeenCalled();
});

test("returns null when both session retention jobs are off and nothing else runs", () => {
  const config = createTestConfig({
    ...ONLY_SESSION_RETENTION,
    SESSION_TRASH_RETENTION_ENABLED: false,
    SCHEDULED_SESSION_RETENTION_ENABLED: false
  });
  const { input } = makeInput(makeSessionRetention().overrides);
  expect(buildSchedulerWorker(config, input)).toBeNull();
});

test("scheduled session retention without storage does not keep the worker", () => {
  const config = createTestConfig({
    ...ONLY_SESSION_RETENTION,
    SESSION_TRASH_RETENTION_ENABLED: false,
    SCHEDULED_SESSION_RETENTION_ENABLED: true
  });
  const { sessionStorage: _storage, ...withoutStorage } = makeSessionRetention().overrides;
  const { input } = makeInput(withoutStorage);
  expect(buildSchedulerWorker(config, input)).toBeNull();
});

test("dataset snapshot retention gets its window, and its setting turns it off", async () => {
  for (const enabled of [true, false]) {
    const config = createTestConfig({
      ...ONLY_SESSION_RETENTION,
      DATASET_SNAPSHOT_RETENTION_ENABLED: enabled,
      DATASET_SNAPSHOT_RETENTION_DAYS: 45
    });
    const releaseExpired = vi.fn(async () => ({ releasedSnapshots: 0 }));
    const { input } = makeInput({
      datasetSnapshots: { releaseExpired },
      storageGc: { drain: vi.fn(async () => ({ deletedObjects: 0, deletedBundles: 0, pending: 0 })) }
    });
    const worker = buildSchedulerWorker(config, input)!;
    await worker.tick();
    expect(await worker.drain(1_000)).toBe(true);
    expect(releaseExpired.mock.calls).toEqual(enabled ? [[45]] : []);
  }
});

test("scheduler-enabled worker runs the cron half on tick", async () => {
  const config = createTestConfig({ SCHEDULER_ENABLED: true });
  const { input, listDueJobs } = makeInput();

  const worker = buildSchedulerWorker(config, input);
  expect(worker).not.toBeNull();
  await worker!.tick();

  expect(listDueJobs).toHaveBeenCalledTimes(1);
});

test("scheduled turns get the lease store, the quota and the turn limits of interactive turns", () => {
  const config = createTestConfig({
    SCHEDULER_ENABLED: true,
    SESSION_EXECUTION_LEASE_MS: 40_000,
    SESSION_EXECUTION_HEARTBEAT_MS: 6_000,
    MAX_RUNNING_TURNS_PER_USER: 3,
    MAX_RUNNING_TURNS_PER_TENANT: 7
  });
  const { input } = makeInput();

  const worker = buildSchedulerWorker(config, input);

  const admission = (worker as unknown as { deps: SchedulerWorkerDeps }).deps.turnAdmission;
  expect(admission.executions).toBe(input.executions);
  expect(admission.limits).toBe(input.limits);
  expect(admission).toMatchObject({ leaseMs: 40_000, heartbeatMs: 6_000, caps: { perUser: 3, perTenant: 7 } });
});

test("the storage cleanup queues alone keep the worker, with every other workload off", async () => {
  // A PII rejection or a skill revision cleanup queues object deletes while
  // retention and the scheduler are off; a failed delete must still be retried.
  const config = createTestConfig({
    ...ONLY_SESSION_RETENTION,
    SESSION_TRASH_RETENTION_ENABLED: false,
    SCHEDULED_SESSION_RETENTION_ENABLED: false
  });
  const drain = vi.fn(async () => ({ deletedObjects: 1, deletedBundles: 0, pending: 0 }));
  const { input, listDueJobs } = makeInput({ storageGc: { drain } });

  const worker = buildSchedulerWorker(config, input);
  expect(worker).not.toBeNull();
  await worker!.tick();
  expect(await worker!.drain(1_000)).toBe(true);

  expect(drain).toHaveBeenCalledTimes(1);
  expect(listDueJobs).not.toHaveBeenCalled();
});

test("a failed storage queue drain is logged and the next tick tries again", async () => {
  const config = createTestConfig({ ...ONLY_SESSION_RETENTION, SESSION_TRASH_RETENTION_ENABLED: false,
    SCHEDULED_SESSION_RETENTION_ENABLED: false });
  const drain = vi.fn()
    .mockRejectedValueOnce(new Error("maintenance pool unavailable"))
    .mockResolvedValue({ deletedObjects: 0, deletedBundles: 0, pending: 0 });
  const logger = createSilentLogger();
  const error = vi.spyOn(logger, "error");
  const { input } = makeInput({ storageGc: { drain }, logger });

  const worker = buildSchedulerWorker(config, input)!;
  await worker.tick();
  expect(await worker.drain(1_000)).toBe(true);
  expect(error).toHaveBeenCalledWith(
    { error: expect.objectContaining({ message: "maintenance pool unavailable" }) },
    "Storage cleanup queue drain failed; will retry"
  );
  await worker.tick();
  expect(await worker.drain(1_000)).toBe(true);
  expect(drain).toHaveBeenCalledTimes(2);
});
