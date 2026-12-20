import { Buffer } from "node:buffer";
import { loadConfig } from "../config.js";
import { E2bApplicationExecutor } from "../services/applications/application-executor.js";
import { buildPilotManifest, PILOT_STALE_TICKETS_SQL } from "../services/applications/application-sql.js";

function generateSyntheticTicketCsv(rowCount: number, now: Date): Buffer {
  const lines = ["ticket_id,title,status,assignee,updated_at"];
  for (let i = 0; i < rowCount; i += 1) {
    const hoursAgo = i % 3 === 0 ? 240 : 12;
    const status = i % 5 === 0 ? "closed" : "open";
    const updatedAt = new Date(now.getTime() - hoursAgo * 3_600_000).toISOString();
    lines.push(`TCK-${i + 1},Synthetic benchmark ticket ${i + 1},${status},bench@acme.test,${updatedAt}`);
  }
  return Buffer.from(lines.join("\n") + "\n", "utf8");
}

async function main(): Promise<void> {
  if (!process.env.E2B_API_KEY?.trim() || !process.env.E2B_TEMPLATE_ID?.trim()) {
    console.error(
      "Both E2B_API_KEY and E2B_TEMPLATE_ID are required to run live D-10 E2B DuckDB measurements."
    );
    process.exitCode = 1;
    return;
  }
  const config = loadConfig();

  const executor = new E2bApplicationExecutor({
    apiKey: config.E2B_API_KEY,
    templateId: config.E2B_TEMPLATE_ID,
    sandboxTimeoutMs: config.E2B_SANDBOX_TIMEOUT_MS,
    networkConfirmTimeoutMs: config.E2B_NETWORK_CONFIRM_TIMEOUT_MS,
    networkRequestTimeoutMs: config.E2B_NETWORK_REQUEST_TIMEOUT_MS,
    maxReadBytes: config.ARTIFACT_MAX_UPLOAD_BYTES
  });

  const manifest = buildPilotManifest("bench-ds");
  const now = new Date();
  const sizes = [100, 1_000, 10_000];
  const measurements: Array<Record<string, unknown>> = [];

  for (const rowCount of sizes) {
    const csvBytes = generateSyntheticTicketCsv(rowCount, now);
    const result = await executor.executeDuckDb({
      tenantId: "bench-tenant",
      applicationId: "bench-app",
      runId: `bench-${rowCount}`,
      attemptId: `bench-att-${rowCount}`,
      sqlQuery: PILOT_STALE_TICKETS_SQL,
      referenceTime: now.toISOString(),
      timezone: "UTC",
      limits: manifest.limits,
      maxOutputRows: manifest.maxOutputRows,
      inputs: [
        {
          alias: "tickets",
          format: "csv",
          bytes: csvBytes,
          requiredColumns: manifest.inputs[0]!.requiredColumns,
          requiredNonNullColumns: manifest.inputs[0]!.requiredNonNullColumns,
          columnTypes: manifest.inputs[0]!.columnTypes
        }
      ]
    });

    measurements.push({
      rowCount,
      inputBytes: result.inputBytes,
      outputBytes: result.outputBytes,
      totalOutputRows: result.totalRowCount,
      executorStartMs: result.executorStartMs,
      executorDurationMs: result.executorDurationMs,
      estimatedCostMicrousd: result.estimatedCostMicrousd,
      duckdbVersion: result.duckdbVersion ?? null
    });
  }

  console.log(
    JSON.stringify(
      { sampleKind: "single-sample-per-size", templateVersion: executor.templateVersion, measurements },
      null,
      2
    )
  );
}

void main();
