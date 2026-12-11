import { createMigrationDatabase } from "../lib/db.js";
import {
  backfillLegacyThreads,
  type LegacyBackfillSummary
} from "../services/agent-runtime/legacy-thread-backfill.js";

export type BackfillAgentThreadsArguments = {
  tenantId?: string;
  batchSize: number;
  lockTimeoutMs: number;
  dryRun: boolean;
  failOnBusy: boolean;
};

const VALUE_FLAGS = new Set(["--tenant-id", "--batch-size", "--lock-timeout-ms"]);
const BARE_FLAGS = new Set(["--dry-run", "--fail-on-busy"]);

function usage(): never {
  throw new Error(
    "Usage: backfill-agent-threads [--tenant-id <id>] [--batch-size <n>] " +
      "[--lock-timeout-ms <ms>] [--dry-run] [--fail-on-busy]"
  );
}

function parsePositiveInt(flag: string, raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${flag} must be a positive integer.`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${flag} must be a positive integer.`);
  }
  return value;
}

export function parseBackfillAgentThreadsArguments(argv: string[]): BackfillAgentThreadsArguments {
  const values = new Map<string, string>();
  const bare = new Set<string>();

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag && BARE_FLAGS.has(flag)) {
      if (bare.has(flag)) usage();
      bare.add(flag);
      continue;
    }
    if (!flag || !VALUE_FLAGS.has(flag) || values.has(flag)) usage();
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) usage();
    values.set(flag, value);
    index += 1;
  }

  const batchSizeRaw = values.get("--batch-size");
  const lockTimeoutRaw = values.get("--lock-timeout-ms");
  return {
    tenantId: values.get("--tenant-id"),
    batchSize: batchSizeRaw ? parsePositiveInt("--batch-size", batchSizeRaw) : 100,
    lockTimeoutMs: lockTimeoutRaw ? parsePositiveInt("--lock-timeout-ms", lockTimeoutRaw) : 5_000,
    dryRun: bare.has("--dry-run"),
    failOnBusy: bare.has("--fail-on-busy")
  };
}

export async function runBackfillAgentThreads(
  argv: string[],
  env: NodeJS.ProcessEnv,
  options: { print?: (text: string) => void; signal?: AbortSignal } = {}
): Promise<{ exitCode: number; summary: LegacyBackfillSummary }> {
  const args = parseBackfillAgentThreadsArguments(argv);
  const print = options.print ?? ((text: string) => console.log(text));

  const databaseUrl = env.MIGRATION_DATABASE_URL;
  if (!databaseUrl) {
    throw new Error(
      "MIGRATION_DATABASE_URL is required; legacy thread backfill reads deep_agents.* across tenants and cannot run as app_user."
    );
  }

  const db = createMigrationDatabase(databaseUrl);
  try {
    const summary = await backfillLegacyThreads(db, {
      tenantId: args.tenantId,
      batchSize: args.batchSize,
      lockTimeoutMs: args.lockTimeoutMs,
      dryRun: args.dryRun,
      signal: options.signal
    });
    print(JSON.stringify(summary, null, 2));
    const exitCode =
      summary.failed > 0 || summary.aborted || (args.failOnBusy && summary.skippedBusy > 0) ? 1 : 0;
    return { exitCode, summary };
  } finally {
    await db.end();
  }
}
