import { expect, test } from "vitest";

import { LocalDuckDbApplicationExecutor } from "./application-executor.js";
import { validateExecutionOutputAgainstManifest } from "./application-sql.js";

// Runs the runner script on the real engine. Set APPLICATION_TEST_DUCKDB_PYTHON
// to a Python that has the pinned DuckDB version (docs/development.md).
const PYTHON = process.env.APPLICATION_TEST_DUCKDB_PYTHON;

function run(sqlQuery: string, conditionSql?: string) {
  const executor = new LocalDuckDbApplicationExecutor({ enabled: true, pythonCommand: PYTHON!, maxReadBytes: 1024 * 1024 });
  return executor.executeDuckDb({
    tenantId: "t-1", applicationId: "app-1", runId: "run-1", attemptId: "att-1", executor: "local_duckdb",
    sqlQuery, ...(conditionSql ? { conditionSql } : {}),
    referenceTime: "2026-12-20T06:00:00Z", timezone: "UTC",
    limits: { timeoutMs: 30_000, memoryMb: 512, threads: 2 }, maxOutputRows: 100,
    inputs: [{ alias: "tickets", format: "csv", bytes: Buffer.from("ticket_id,hours\nTCK-1,3\nTCK-2,4\n") }]
  });
}

test.skipIf(!PYTHON)("real DuckDB: each output column keeps the type that the manifest declares", async () => {
  const out = await run(
    `SELECT COUNT(*) AS n, SUM(CAST(hours AS INTEGER)) AS total, AVG(CAST(hours AS INTEGER)) AS mean, 1.25 AS price,
            CAST(12.5 AS DECIMAL(18, 3)) AS cost, COUNT(*) > 1 AS many, DATE '2026-12-01' AS day, 'x' AS label, [1, 2] AS list
     FROM tickets ORDER BY n`
  );
  const types = Object.fromEntries(out.columns.map((column) => [column.name, column.type]));
  expect(types).toEqual({
    n: "integer", total: "integer", mean: "number", price: "number", cost: "number", many: "boolean", day: "timestamp", label: "text", list: "text"
  });
  expect(out.rows).toEqual([
    { n: 2, total: 7, mean: 3.5, price: 1.25, cost: 12.5, many: true, day: "2026-12-01", label: "x", list: "[1, 2]" }
  ]);
  expect(() =>
    validateExecutionOutputAgainstManifest(out.columns, out.rows, { outputColumns: out.columns, maxOutputRows: 10 } as never)
  ).not.toThrow();
});

test.skipIf(!PYTHON)("real DuckDB: only a TRUE condition runs the report", async () => {
  const report = "SELECT ticket_id FROM tickets ORDER BY ticket_id";
  for (const [condition, met] of [
    ["SELECT COUNT(*) > 1 AS should_run FROM tickets", true],
    ["SELECT COUNT(*) > 9 AS should_run FROM tickets", false],
    ["SELECT CAST(NULL AS BOOLEAN) AS should_run", false],
    ["SELECT 1 AS should_run", false],
    ["SELECT TRUE AS should_run FROM tickets WHERE ticket_id = 'none'", false]
  ] as const) {
    const out = await run(report, condition);
    expect([condition, out.conditionMet, out.rows.length]).toEqual([condition, met, met ? 2 : 0]);
  }
  await expect(run(report, "SELECT TRUE AS should_run FROM tickets")).rejects.toMatchObject({ code: "duckdb_execution_failed" });
});
