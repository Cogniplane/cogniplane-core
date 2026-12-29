import { expect, test } from "vitest";

import { LocalDuckDbApplicationExecutor } from "./application-executor.js";
import { validateExecutionOutputAgainstManifest } from "./application-sql.js";

// Runs the runner script on the real engine. Set APPLICATION_TEST_DUCKDB_PYTHON
// to a Python that has the pinned DuckDB version (docs/development.md).
const PYTHON = process.env.APPLICATION_TEST_DUCKDB_PYTHON;

function run(sqlQuery: string, conditionSql?: string, csv = "ticket_id,hours\nTCK-1,3\nTCK-2,4\n", expectedRowCount?: number) {
  const executor = new LocalDuckDbApplicationExecutor({ enabled: true, pythonCommand: PYTHON!, maxReadBytes: 1024 * 1024 });
  return executor.executeDuckDb({
    tenantId: "t-1", applicationId: "app-1", runId: "run-1", attemptId: "att-1", executor: "local_duckdb",
    sqlQuery, ...(conditionSql ? { conditionSql } : {}),
    referenceTime: "2026-12-20T06:00:00Z", timezone: "UTC",
    limits: { timeoutMs: 30_000, memoryMb: 512, threads: 2 }, maxOutputRows: 100,
    inputs: [{ alias: "tickets", format: "csv", bytes: Buffer.from(csv), expectedRowCount }]
  });
}

test.skipIf(!PYTHON)("real DuckDB: identifiers cannot turn into comments or quotes", async () => {
  const sql = "SELECT SUM(CAST(amount AS DOUBLE)) AS total FROM tickets WHERE state = 'Booked' ORDER BY total";
  for (const [first,second] of [["#1041","1042"],["'1041","1042'"],['"line\nbreak"','"a,b"']]) {
    const csv = `id,amount,state\n${first},60000,Booked\n${second},45000,Booked\n1043,15000,Booked\n1044,9000,Pending\n`;
    expect((await run(sql,undefined,csv,4)).rows).toEqual([{total:120000}]);
  }
  await expect(run(sql,undefined,"id,amount,state\nA,120000,Booked\n",2)).rejects.toMatchObject({code:"duckdb_execution_failed"});
});

test.skipIf(!PYTHON)("real DuckDB: blank lines in a one-column CSV match the validated count", async () => {
  const csv = 'amount\n1\n2\n\n""\n';
  expect((await run("SELECT COUNT(*) AS n FROM tickets ORDER BY n", undefined, csv, 2)).rows).toEqual([{ n: 2 }]);
});

test.skipIf(!PYTHON)("real DuckDB: reject headers the engine would silently rename", async () => {
  const sql = "SELECT SUM(CAST(amount AS DOUBLE)) AS total FROM tickets ORDER BY total";
  await expect(run(sql, undefined, "Amount,amount,state\n9000,120000,Booked\n"))
    .rejects.toMatchObject({ code: "duckdb_execution_failed" });
  expect((await run(sql, undefined, "Other,amount,state\n9000,120000,Booked\n")).rows).toEqual([{ total: 120000 }]);
});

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
