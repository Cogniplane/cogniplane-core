import Fastify from "fastify";

import { loadConfig } from "./config.js";
import { createDatabase, createMaintenanceDatabase, createTurnControlDatabase } from "./lib/db.js";
import { assertApplicationRole, assertMaintenanceRole } from "./lib/maintenance-db.js";
import { closeRedis } from "./lib/redis.js";
import { SHUTDOWN_DEADLINE_MS } from "./lib/shutdown-budget.js";
import { buildApplicationWorkerDependencies } from "./services/applications/build-worker-dependencies.js";
import { configuredExecutors } from "./services/applications/execution-capacity.js";
import { assertSchemaCurrent } from "./schema-version.js";
import { ApplicationRunWorker } from "./services/applications/application-run-worker.js";

// Dedicated standalone process entrypoint for governed application runs (Principle 4).
const config = loadConfig();
if (!configuredExecutors(config).length) {
  throw new Error("The application worker requires a configured application executor.");
}
if (!config.MAINTENANCE_DATABASE_URL) throw new Error("The application worker requires MAINTENANCE_DATABASE_URL.");
const loggerHost = Fastify({ logger: { level: config.LOG_LEVEL } });
const logger = loggerHost.log;

const db = createDatabase(config, logger);
const privilegedDb = createMaintenanceDatabase(config.MAINTENANCE_DATABASE_URL, logger);
const turnControlDb = createTurnControlDatabase(config, logger);

async function closePools(): Promise<void> {
  await db.end();
  if (privilegedDb !== db) await privilegedDb.end();
  if (turnControlDb !== db) await turnControlDb.end();
}

try {
  await assertApplicationRole(db);
  await assertApplicationRole(turnControlDb);
  await assertMaintenanceRole(privilegedDb);
  await assertSchemaCurrent(db);
} catch (err) {
  await closePools().catch(() => undefined);
  throw err;
}

const deps = buildApplicationWorkerDependencies({
  db,
  config,
  logger
});

await deps.policyService.start();

const worker = new ApplicationRunWorker({
  db,
  maintenanceDb: privilegedDb,
  applications: deps.applications,
  datasets: deps.datasets,
  triggers: deps.applicationTriggers,
  actions: deps.applicationActions,
  ingestion: deps.datasetIngestion,
  executors: deps.capacity.configured,
  healthyExecutors: deps.capacity.healthy,
  executor: deps.applicationExecutor,
  policyGuard: deps.applicationPolicyGuard,
  logger,
  pollIntervalMs: config.APPLICATION_WORKER_POLL_INTERVAL_MS
});

worker.start();
const stopAdvertising = deps.capacity.announce((err) => logger.warn({ err }, "worker heartbeat failed"));
logger.info({ workerOwnerId: worker.workerOwnerId }, "application run worker started");

let shuttingDown = false;
let shutdownExitCode = 0;
async function shutdown(signal: string, exitCode = 0): Promise<void> {
  shutdownExitCode = Math.max(shutdownExitCode, exitCode);
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal, exitCode: shutdownExitCode }, "stopping application run worker");
  const forceExit = setTimeout(() => {
    logger.error(`Application worker shutdown exceeded ${SHUTDOWN_DEADLINE_MS / 1000} seconds`);
    process.exit(1);
  }, SHUTDOWN_DEADLINE_MS);
  forceExit.unref?.();
  try {
    stopAdvertising();
    await worker.close();
    await deps.policyService.close();
    await closeRedis().catch((err) => logger.warn({ err }, "Failed to close Redis client"));
    await closePools();
    clearTimeout(forceExit);
    process.exit(shutdownExitCode);
  } catch (err) {
    logger.error({ err }, "Error during application worker shutdown");
    clearTimeout(forceExit);
    process.exit(1);
  }
}

process.on("unhandledRejection", (reason) => {
  logger.fatal({ err: reason }, "Unhandled promise rejection in application worker");
  void shutdown("unhandledRejection", 1);
});
process.on("uncaughtException", (err) => {
  logger.fatal({ err }, "Uncaught exception in application worker");
  void shutdown("uncaughtException", 1);
});
process.on("SIGTERM", () => {
  void shutdown("SIGTERM", 0);
});
process.on("SIGINT", () => {
  void shutdown("SIGINT", 0);
});
