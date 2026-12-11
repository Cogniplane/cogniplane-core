import { describe, expect, test } from "vitest";

import {
  parseBackfillAgentThreadsArguments,
  runBackfillAgentThreads
} from "./backfill-agent-threads-lib.js";

describe("backfill-agent-threads CLI", () => {
  test("parses defaults and optional flags", () => {
    expect(parseBackfillAgentThreadsArguments([])).toEqual({
      tenantId: undefined,
      batchSize: 100,
      lockTimeoutMs: 5_000,
      dryRun: false,
      failOnBusy: false
    });

    expect(
      parseBackfillAgentThreadsArguments([
        "--tenant-id",
        "tenant-1",
        "--batch-size",
        "25",
        "--lock-timeout-ms",
        "2000",
        "--dry-run",
        "--fail-on-busy"
      ])
    ).toEqual({
      tenantId: "tenant-1",
      batchSize: 25,
      lockTimeoutMs: 2_000,
      dryRun: true,
      failOnBusy: true
    });
  });

  test("rejects unknown, duplicate, or invalid flags", () => {
    expect(() => parseBackfillAgentThreadsArguments(["--unknown"])).toThrow("Usage:");
    expect(() => parseBackfillAgentThreadsArguments(["--dry-run", "--dry-run"])).toThrow("Usage:");
    expect(() => parseBackfillAgentThreadsArguments(["--batch-size", "0"])).toThrow("positive integer");
    expect(() => parseBackfillAgentThreadsArguments(["--batch-size", "abc"])).toThrow("positive integer");
    expect(() => parseBackfillAgentThreadsArguments(["--tenant-id"])).toThrow("Usage:");
  });

  test("refuses to run without MIGRATION_DATABASE_URL", async () => {
    await expect(runBackfillAgentThreads([], {})).rejects.toThrow("MIGRATION_DATABASE_URL is required");
  });
});
