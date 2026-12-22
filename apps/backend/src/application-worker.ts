import Fastify from "fastify";

import { buildAppDependencies } from "./app-dependencies.js";
import { loadConfig } from "./config.js";
import { createDatabase, createMaintenanceDatabase, createTurnControlDatabase } from "./lib/db.js";
import { assertApplicationRole, assertMaintenanceRole } from "./lib/maintenance-db.js";
import { assertSchemaCurrent } from "./schema-version.js";
import { ApplicationRunWorker } from "./services/applications/application-run-worker.js";

// Dedicated standalone process entrypoint for governed application runs (Principle 4).
const config = loadConfig();
const loggerHost = Fastify({ logger: { level: config.LOG_LEVEL } });
const logger = loggerHost.log;

const db = createDatabase(config, logger);
const privilegedDb = config.MAINTENANCE_DATABASE_URL
  ? createMaintenanceDatabase(config.MAINTENANCE_DATABASE_URL, logger)
  : db;
const turnControlDb = createTurnControlDatabase(config, logger);

await assertApplicationRole(db);
await assertMaintenanceRole(privilegedDb);
await assertSchemaCurrent(db);

const deps = buildAppDependencies({
  db,
  schedulerDb: privilegedDb,
  privilegedDb,
  turnControlDb,
  config,
  logger
});

const worker = new ApplicationRunWorker({
  db,
  maintenanceDb: privilegedDb,
  applications: deps.applications,
  datasets: deps.datasets,
  triggers: deps.applicationTriggers,
  actions: deps.applicationActions,
  ingestion: deps.datasetIngestion,
  executor: deps.applicationExecutor,
  policyGuard: deps.applicationPolicyGuard,
  logger,
  pollIntervalMs: config.APPLICATION_WORKER_POLL_INTERVAL_MS
});

worker.start();
logger.info({ workerOwnerId: worker.workerOwnerId }, "application run worker started");

async function shutdown(signal: string): Promise<never> {
  logger.info({ signal }, "stopping application run worker");
  await worker.close();
  await deps.policyService.close();
  await db.end();
  if (privilegedDb !== db) await privilegedDb.end();
  if (turnControlDb !== db) await turnControlDb.end();
  process.exit(0);
}

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
process.on("SIGINT", () => {
  void shutdown("SIGINT");
});
