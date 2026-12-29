import type { ArtifactStorage } from "./artifacts/artifact-storage.js";
import type { ProjectFileStore } from "./project-file-store.js";
import type { ReleasedSandbox, SandboxDisposalOutcome } from "./runtime/e2b-sandbox-disposal.js";
import type { SessionStore, SessionTrashCleanupOptions } from "./session-store.js";
import type { StorageGcDrainResult } from "./storage/storage-gc.js";

const DATASET_SNAPSHOT_CLEANUP_INTERVAL_MS = 60 * 60_000;

export type MaintenanceSweeperDeps = {
  logger: {
    error(payload: unknown, message: string): void;
    info(payload: unknown, message: string): void;
  };
  runtimeAdapter: {
    purgeSessionData(input: { tenantId: string; sessionId: string; userId: string }): Promise<void>;
    destroySandbox(input: ReleasedSandbox): Promise<SandboxDisposalOutcome>;
  };
  projectFiles?: Pick<ProjectFileStore, "cleanupExpired">;
  projectFileStorage?: Pick<ArtifactStorage, "delete">;
  sessionTrash?: Pick<SessionStore, "cleanupExpired">;
  scheduledSessions?: Pick<SessionStore, "cleanupExpiredScheduled">;
  sessionStorage?: Pick<ArtifactStorage, "delete">;
  storageGc?: { drain(batchSize?: number): Promise<StorageGcDrainResult> };
  datasetSnapshots?: { releaseExpired(retentionDays: number): Promise<{ releasedSnapshots: number }> };
};

export type MaintenanceSweeperOptions = {
  scheduledSessionRetentionDays?: number;
  datasetSnapshotRetentionDays?: number;
};

/**
 * Runs periodic background retention and storage-GC sweepers with single-flight
 * overlap protection so slow ticks never stack duplicate cleanup passes.
 */
export class MaintenanceSweeper {
  private readonly inFlight = new Set<string>();
  private nextDatasetSnapshotCleanupAt = 0;

  constructor(
    private readonly deps: MaintenanceSweeperDeps,
    private readonly options: MaintenanceSweeperOptions
  ) {}

  private async runSingleFlight(key: string, errorMessage: string, fn: () => Promise<void>): Promise<void> {
    if (this.inFlight.has(key)) return;
    this.inFlight.add(key);
    try {
      await fn();
    } catch (error) {
      this.deps.logger.error({ error }, errorMessage);
    } finally {
      this.inFlight.delete(key);
    }
  }

  // Both session retention jobs purge through the runtime adapter.
  private sessionPurgeHandlers(): SessionTrashCleanupOptions {
    return {
      purgeRuntime: (input) => this.deps.runtimeAdapter.purgeSessionData(input),
      // The adapter logs a failed kill. This catches only an unexpected throw: the row is gone, so nothing tries again.
      destroySandbox: async (input) => {
        try {
          await this.deps.runtimeAdapter.destroySandbox(input);
        } catch (error) {
          this.deps.logger.error(
            { error, sessionId: input.sessionId, sandboxId: input.sandboxId },
            "Failed to kill the sandbox of a purged session; it runs until the provider expires it"
          );
        }
      }
    };
  }

  /** Launches every configured sweeper concurrently and returns their promises for lifecycle tracking. */
  launchAll(): Promise<void>[] {
    return [
      this.cleanupExpiredProjectFiles(),
      this.cleanupExpiredSessions(),
      this.cleanupExpiredScheduledSessions(),
      this.drainStorageGc(),
      this.releaseExpiredDatasetSnapshots()
    ];
  }

  private cleanupExpiredSessions(): Promise<void> {
    if (!this.deps.sessionTrash || !this.deps.sessionStorage) return Promise.resolve();
    const sessionTrash = this.deps.sessionTrash;
    const sessionStorage = this.deps.sessionStorage;
    return this.runSingleFlight("sessionTrash", "Expired session Trash cleanup failed; will retry", async () => {
      const result = await sessionTrash.cleanupExpired(sessionStorage, this.sessionPurgeHandlers());
      if (result.deletedSessions || result.deletedObjects || result.purgedRuntimes) {
        this.deps.logger.info(result, "Expired session Trash cleaned up");
      }
    });
  }

  private cleanupExpiredScheduledSessions(): Promise<void> {
    const retentionDays = this.options.scheduledSessionRetentionDays;
    if (!this.deps.scheduledSessions || !this.deps.sessionStorage || !retentionDays) return Promise.resolve();
    const scheduledSessions = this.deps.scheduledSessions;
    const sessionStorage = this.deps.sessionStorage;
    return this.runSingleFlight(
      "scheduledSessions",
      "Expired scheduled session cleanup failed; will retry",
      async () => {
        const result = await scheduledSessions.cleanupExpiredScheduled(sessionStorage, {
          ...this.sessionPurgeHandlers(),
          retentionDays
        });
        if (result.deletedSessions || result.deletedObjects || result.purgedRuntimes) {
          this.deps.logger.info(result, "Expired scheduled sessions cleaned up");
        }
      }
    );
  }

  /** Hourly, but on each tick while a backlog or an error remains. */
  private releaseExpiredDatasetSnapshots(): Promise<void> {
    const retentionDays = this.options.datasetSnapshotRetentionDays;
    if (!this.deps.datasetSnapshots || !retentionDays) return Promise.resolve();
    if (Date.now() < this.nextDatasetSnapshotCleanupAt) return Promise.resolve();
    const datasetSnapshots = this.deps.datasetSnapshots;
    return this.runSingleFlight(
      "datasetSnapshots",
      "Expired dataset snapshot cleanup failed; will retry",
      async () => {
        const result = await datasetSnapshots.releaseExpired(retentionDays);
        if (result.releasedSnapshots) {
          this.deps.logger.info(result, "Expired dataset snapshots released");
        } else {
          this.nextDatasetSnapshotCleanupAt = Date.now() + DATASET_SNAPSHOT_CLEANUP_INTERVAL_MS;
        }
      }
    );
  }

  private drainStorageGc(): Promise<void> {
    if (!this.deps.storageGc) return Promise.resolve();
    const storageGc = this.deps.storageGc;
    return this.runSingleFlight("storageGc", "Storage cleanup queue drain failed; will retry", async () => {
      const result = await storageGc.drain();
      if (result.deletedObjects || result.deletedBundles || result.pending) {
        this.deps.logger.info(result, "Storage cleanup queues drained");
      }
    });
  }

  private cleanupExpiredProjectFiles(): Promise<void> {
    if (!this.deps.projectFiles || !this.deps.projectFileStorage) return Promise.resolve();
    const projectFiles = this.deps.projectFiles;
    const projectFileStorage = this.deps.projectFileStorage;
    return this.runSingleFlight(
      "projectFiles",
      "Expired project file cleanup failed; will retry",
      async () => {
        const result = await projectFiles.cleanupExpired(projectFileStorage);
        if (result.deletedFiles || result.deletedObjects) {
          this.deps.logger.info(result, "Expired project files cleaned up");
        }
      }
    );
  }
}
