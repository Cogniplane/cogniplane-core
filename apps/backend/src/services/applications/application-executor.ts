import { spawn } from "node:child_process";
import { Buffer } from "node:buffer";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ApplicationExecutorKind, DatasetColumn } from "@cogniplane/shared-types";

import { redactSecrets } from "../../lib/redact-secrets.js";
import {
  type E2bSandboxClassLike,
  type E2bSandboxLike,
  loadE2bSandboxClass,
  toE2bCreateOptions
} from "../runtime/e2b-sandbox.js";
import {
  checkReportedNetwork,
  resolveSandboxNetworkPolicy,
  toE2bCreateNetwork
} from "../runtime/sandbox-network-policy.js";
import {
  APPLICATION_DUCKDB_VERSION,
  APPLICATION_ENGINE_VERSION,
  resolveExecutorTemplateVersion
} from "./application-sql.js";

export type ExecutorInputDataset = {
  alias: string;
  format: "csv" | "parquet";
  bytes: Buffer;
  expectedRowCount?: number;
  requiredColumns?: string[];
  requiredNonNullColumns?: string[];
  columnTypes?: Record<string, DatasetColumn["type"]>;
};

export type ExecuteDuckDbInput = {
  tenantId: string;
  applicationId: string;
  runId: string;
  attemptId: string;
  executor?: ApplicationExecutorKind;
  sqlQuery: string;
  /**
   * Runs before `sqlQuery` in the same process. Unless it returns one row
   * whose value is TRUE, `sqlQuery` does not run and `conditionMet` is false.
   */
  conditionSql?: string;
  referenceTime: string;
  timezone: string;
  limits: { timeoutMs: number; memoryMb: number; threads: number };
  maxOutputRows: number;
  fullExportRowLimit?: number;
  inputs: ExecutorInputDataset[];
  onSandboxCreated?: (sandboxId: string) => Promise<void>;
  onSandboxKillFailed?: (sandboxId: string, reason: string) => Promise<void>;
};

export type ExecuteDuckDbResult = {
  /** Set when the input had `conditionSql`. */
  conditionMet?: boolean;
  sandboxId: string | null;
  duckdbVersion?: string;
  columns: Array<{ name: string; type: DatasetColumn["type"] }>;
  rows: Array<Record<string, unknown>>;
  fullRows?: Array<Record<string, unknown>>;
  totalRowCount: number;
  executorStartMs: number;
  executorDurationMs: number;
  inputBytes: number;
  outputBytes: number;
  estimatedCostMicrousd: number;
};

export interface ApplicationExecutor {
  readonly engineVersion: string;
  readonly templateVersion: string;
  getRuntimeDescriptor?(executorKind?: ApplicationExecutorKind): {
    engineVersion: string;
    templateVersion: string;
  };
  executeDuckDb(input: ExecuteDuckDbInput): Promise<ExecuteDuckDbResult>;
  killSandbox?(sandboxId: string): Promise<void>;
}

export class ApplicationExecutorError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "ApplicationExecutorError";
  }
}

const RUNNER_PYTHON_SCRIPT = `import csv, json, math, os, sys
from datetime import date, datetime
from decimal import Decimal
import duckdb

with open(sys.argv[1], "r", encoding="utf-8") as f:
    spec = json.load(f)

expected_ver = spec.get("expectedDuckdbVersion")
if expected_ver and duckdb.__version__ != expected_ver:
    raise RuntimeError(f"Unexpected DuckDB version {duckdb.__version__}, expected {expected_ver}")

con = duckdb.connect(database=":memory:")
con.execute("SET enable_progress_bar = false")
con.execute(f"SET threads = {int(spec['limits']['threads'])}")
con.execute(f"SET memory_limit = '{int(spec['limits']['memoryMb'])}MB'")
tz = spec.get("timezone", "UTC")
con.execute("SET TimeZone = ?", [tz])

TYPE_SQL = {
    "integer": "BIGINT",
    "number": "DOUBLE",
    "boolean": "BOOLEAN",
    "timestamp": "TIMESTAMPTZ",
    "text": "VARCHAR",
    "unknown": "VARCHAR",
}

def quote_ident(name):
    return '"' + name.replace('"', '""') + '"'

for idx, item in enumerate(spec["inputs"]):
    alias = item["alias"]
    path = item["path"]
    raw_name = f"__raw_input_{idx}"
    if item["format"] == "parquet":
        con.execute(f'CREATE TEMP TABLE {quote_ident(raw_name)} AS SELECT * FROM read_parquet(?)', [path])
    else:
        # Reject renamed or reinterpreted headers, including legacy snapshots.
        with open(path, encoding="utf-8-sig", newline="") as source:
            headers = next((row for row in csv.reader(source) if row), [])
        # Match the upload parser. Guessing comments or quotes silently
        # drops records whose identifiers start with # or an apostrophe.
        con.execute(f"""CREATE TEMP TABLE {quote_ident(raw_name)} AS SELECT * FROM read_csv_auto(
            ?, delim=',', header=true, all_varchar=true, quote='"', escape='"', comment='', skip=0)""", [path])
        description = con.execute(f'SELECT * FROM {quote_ident(raw_name)} LIMIT 0').description
        if [column[0].strip() for column in description] != [name.strip() for name in headers]:
            raise ValueError("CSV header names must be unambiguous")
        # The upload parser ignores empty records, including a single
        # quoted empty field. In one-column files DuckDB retains these.
        if len(headers) == 1:
            col = quote_ident(description[0][0])
            con.execute(f"DELETE FROM {quote_ident(raw_name)} WHERE {col} IS NULL OR {col} = ''")
        expected = item.get("expectedRowCount")
        if expected is not None and con.execute(f'SELECT count(*) FROM {quote_ident(raw_name)}').fetchone()[0] != expected:
            raise ValueError("CSV row count differs from the validated input")
    req_cols = item.get("requiredColumns") or []
    col_types = item.get("columnTypes") or {}
    if req_cols:
        empty_sql = "''"
        projections = []
        for col in req_cols:
            qcol = quote_ident(col)
            sql_t = TYPE_SQL.get(col_types.get(col, "text"), "VARCHAR")
            projections.append(f'CAST(NULLIF(CAST({qcol} AS VARCHAR), {empty_sql}) AS {sql_t}) AS {qcol}')
        con.execute(f'CREATE TEMP TABLE {quote_ident(alias)} AS SELECT {", ".join(projections)} FROM {quote_ident(raw_name)}')
    else:
        con.execute(f'CREATE TEMP TABLE {quote_ident(alias)} AS SELECT * FROM {quote_ident(raw_name)}')
    for nn_col in (item.get("requiredNonNullColumns") or []):
        qnn = quote_ident(nn_col)
        null_cnt = con.execute(f'SELECT COUNT(*) FROM {quote_ident(alias)} WHERE {qnn} IS NULL').fetchone()[0]
        if null_cnt > 0:
            raise RuntimeError(f'Required non-null column {nn_col} contains {null_cnt} null values')
    con.execute(f'DROP TABLE {quote_ident(raw_name)}')

con.execute("CREATE TEMP TABLE __cogniplane_context AS SELECT CAST(? AS TIMESTAMPTZ) AS ref_time, CAST(? AS VARCHAR) AS tz", [spec["referenceTime"], spec["timezone"]])

con.execute("SET autoinstall_known_extensions = false")
con.execute("SET autoload_known_extensions = false")
con.execute("SET enable_external_access = false")
con.execute("SET lock_configuration = true")

condition_sql = spec.get("conditionSql")
if condition_sql:
    condition_rows = con.execute(condition_sql).fetchmany(2)
    if len(condition_rows) > 1:
        raise RuntimeError("The event condition returned more than one row")
    if len(condition_rows) == 0 or condition_rows[0][0] is not True:
        with open(sys.argv[2], "w", encoding="utf-8") as out:
            json.dump({"duckdbVersion": duckdb.__version__, "conditionMet": False, "columns": [], "rows": [], "fullRows": [], "totalRowCount": 0}, out)
        sys.exit(0)

cur = con.execute(spec["sqlQuery"])
desc = cur.description or []
max_rows = int(spec["maxOutputRows"])
export_limit = max(max_rows, int(spec.get("fullExportRowLimit", 25000)))
capped_rows = []
total_rows = 0
while True:
    batch = cur.fetchmany(500)
    if not batch:
        break
    total_rows += len(batch)
    if len(capped_rows) < export_limit:
        need = export_limit - len(capped_rows)
        capped_rows.extend(batch[:need])

# The cursor reports every numeric type as NUMBER, so the exact types come from DESCRIBE.
INTEGER_TYPES = {"TINYINT", "SMALLINT", "INTEGER", "BIGINT", "HUGEINT", "UTINYINT", "USMALLINT", "UINTEGER", "UBIGINT", "UHUGEINT"}

def map_col_type(type_name):
    base = str(type_name).upper().split("(")[0].strip()
    if base in INTEGER_TYPES:
        return "integer"
    if base in ("FLOAT", "DOUBLE", "DECIMAL"):
        return "number"
    if base == "BOOLEAN":
        return "boolean"
    if base == "DATE" or (base.startswith("TIMESTAMP") and "[" not in base):
        return "timestamp"
    return "text"

def json_val(v):
    if v is None or isinstance(v, (bool, int, str)):
        return v
    if isinstance(v, float):
        return None if (math.isnan(v) or math.isinf(v)) else v
    # A DECIMAL column is a "number" of the output contract: the nearest double, about 15 digits.
    if isinstance(v, Decimal):
        return float(v)
    if isinstance(v, (datetime, date)):
        return v.isoformat()
    return str(v)

column_types = [row[1] for row in con.execute("DESCRIBE " + spec["sqlQuery"]).fetchall()]
columns = [{"name": desc[i][0], "type": map_col_type(column_types[i])} for i in range(len(desc))]
full_rows = [{columns[i]["name"]: json_val(r[i]) for i in range(len(columns))} for r in capped_rows]
rows = full_rows[:max_rows]

with open(sys.argv[2], "w", encoding="utf-8") as out:
    json.dump({"duckdbVersion": duckdb.__version__, "conditionMet": True if condition_sql else None, "columns": columns, "rows": rows, "fullRows": full_rows, "totalRowCount": total_rows}, out, ensure_ascii=False)
`;

async function readSandboxFileBytes(
  sandbox: E2bSandboxLike,
  filePath: string,
  maxBytes: number
): Promise<Buffer> {
  const info = await sandbox.files.getInfo(filePath);
  if (info.size > maxBytes) {
    throw new ApplicationExecutorError("output_too_large", "Application output exceeds maximum readable byte limit.");
  }
  const stream = await sandbox.files.read(filePath, { format: "stream" });
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const buf = Buffer.from(value);
    total += buf.length;
    if (total > maxBytes) {
      throw new ApplicationExecutorError("output_too_large", "Application output exceeds maximum readable byte limit.");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

// Rough E2B sandbox-second rate estimate in micro-USD for Phase 1A D-10 telemetry.
const ESTIMATED_MICROUSD_PER_SANDBOX_SECOND = 15;

export class E2bApplicationExecutor implements ApplicationExecutor {
  readonly engineVersion = APPLICATION_ENGINE_VERSION;
  readonly templateVersion: string;

  constructor(
    private readonly deps: {
      apiKey: string | undefined;
      templateId: string;
      sandboxTimeoutMs: number;
      networkConfirmTimeoutMs: number;
      networkRequestTimeoutMs: number;
      maxReadBytes: number;
      sandboxClass?: E2bSandboxClassLike;
      onUnavailable?: () => void;
      onStarted?: () => void;
    }
  ) {
    this.templateVersion = resolveExecutorTemplateVersion(deps.templateId);
  }

  async killSandbox(sandboxId: string): Promise<void> {
    if (!this.deps.apiKey) return;
    const SandboxClass = this.deps.sandboxClass ?? (await loadE2bSandboxClass());
    await SandboxClass.kill(sandboxId, {
      apiKey: this.deps.apiKey,
      requestTimeoutMs: this.deps.networkRequestTimeoutMs
    });
  }

  async executeDuckDb(input: ExecuteDuckDbInput): Promise<ExecuteDuckDbResult> {
    if (!this.deps.apiKey) {
      throw new ApplicationExecutorError(
        "executor_not_configured",
        "E2B_API_KEY is required to run application DuckDB jobs."
      );
    }

    const startWall = Date.now();
    const SandboxClass = this.deps.sandboxClass ?? (await loadE2bSandboxClass());
    const denyAllPolicy = resolveSandboxNetworkPolicy([]);
    const e2bNetwork = toE2bCreateNetwork(denyAllPolicy);

    // Only a failed start is safe to retry. Once a sandbox exists, an
    // execution error must not cause the worker to replay the calculation.
    let sandbox: E2bSandboxLike;
    try {
      sandbox = await SandboxClass.create(
        this.deps.templateId,
        toE2bCreateOptions({
          apiKey: this.deps.apiKey,
          timeoutMs: Math.max(this.deps.sandboxTimeoutMs, input.limits.timeoutMs + 30_000),
          metadata: {
            cogniplane_kind: "application_run",
            tenant_id: input.tenantId,
            application_id: input.applicationId,
            run_id: input.runId,
            attempt_id: input.attemptId
          },
          network: e2bNetwork
        })
      );
    } catch {
      this.deps.onUnavailable?.();
      throw new ApplicationExecutorError("executor_unavailable", "The report executor is unavailable. Try again later.");
    }

    const sandboxId = sandbox.sandboxId;
    const executorStartMs = Date.now() - startWall;

    try {
      this.deps.onStarted?.();
      await input.onSandboxCreated?.(sandboxId);

      // Verify deny-all network policy before uploading any tenant data (Principle 2).
      const info = await SandboxClass.getInfo(sandboxId, {
        apiKey: this.deps.apiKey,
        requestTimeoutMs: this.deps.networkRequestTimeoutMs,
        signal: AbortSignal.timeout(this.deps.networkConfirmTimeoutMs)
      });
      const netCheck = checkReportedNetwork(info, denyAllPolicy);
      if (!netCheck.ok) {
        throw new ApplicationExecutorError(
          "sandbox_network_mismatch",
          `Refused to run in sandbox with unconfirmed deny-all network: ${netCheck.reason}`
        );
      }

      const workDir = `/home/user/workspace/app-${input.attemptId}`;
      const specPath = `${workDir}/spec.json`;
      const scriptPath = `${workDir}/run_duckdb.py`;
      const outputPath = `${workDir}/output.json`;

      const filesToWrite: Array<{ path: string; data: string | ArrayBuffer }> = [];
      let inputBytes = 0;
      const specInputs: Array<{
        alias: string;
        format: "csv" | "parquet";
        path: string;
        expectedRowCount?: number;
        requiredColumns?: string[];
        requiredNonNullColumns?: string[];
        columnTypes?: Record<string, DatasetColumn["type"]>;
      }> = [];

      for (const item of input.inputs) {
        const ext = item.format === "parquet" ? "parquet" : "csv";
        const path = `${workDir}/inputs/${item.alias}.${ext}`;
        inputBytes += item.bytes.byteLength;
        const copy = new Uint8Array(item.bytes.byteLength);
        copy.set(item.bytes);
        filesToWrite.push({ path, data: copy.buffer });
        specInputs.push({
          alias: item.alias,
          format: item.format,
          path,
          expectedRowCount: item.expectedRowCount,
          ...(item.requiredColumns ? { requiredColumns: item.requiredColumns } : {}),
          ...(item.requiredNonNullColumns ? { requiredNonNullColumns: item.requiredNonNullColumns } : {}),
          ...(item.columnTypes ? { columnTypes: item.columnTypes } : {})
        });
      }

      filesToWrite.push({
        path: specPath,
        data: JSON.stringify({
          expectedDuckdbVersion: APPLICATION_DUCKDB_VERSION,
          inputs: specInputs,
          sqlQuery: input.sqlQuery,
          ...(input.conditionSql ? { conditionSql: input.conditionSql } : {}),
          referenceTime: input.referenceTime,
          timezone: input.timezone,
          limits: input.limits,
          maxOutputRows: input.maxOutputRows,
          fullExportRowLimit: input.fullExportRowLimit ?? 25_000
        })
      });
      filesToWrite.push({ path: scriptPath, data: RUNNER_PYTHON_SCRIPT });

      await sandbox.commands.run(`mkdir -p "${workDir}/inputs"`, { timeoutMs: 10_000 });
      await sandbox.files.write(filesToWrite);

      const execStart = Date.now();
      const cmdResult = await sandbox.commands.run(`python3 "${scriptPath}" "${specPath}" "${outputPath}"`, {
        cwd: workDir,
        timeoutMs: input.limits.timeoutMs
      }).catch(async error => {
        // The SDK throws on nonzero exit. Only the Python command's
        // exit status is calculation evidence, never a transport error.
        if (error instanceof (await import("e2b")).CommandExitError) return error;
        throw error;
      });
      const executorDurationMs = Date.now() - execStart;

      if (cmdResult.exitCode !== 0) {
        throw new ApplicationExecutorError(
          "duckdb_execution_failed",
          redactSecrets(`DuckDB execution failed (exit ${cmdResult.exitCode})`)
        );
      }

      const rawOutput = await readSandboxFileBytes(sandbox, outputPath, this.deps.maxReadBytes);
      const parsed = JSON.parse(rawOutput.toString("utf8")) as {
        duckdbVersion?: string;
        conditionMet?: boolean | null;
        columns: Array<{ name: string; type: DatasetColumn["type"] }>;
        rows: Array<Record<string, unknown>>;
        fullRows?: Array<Record<string, unknown>>;
        totalRowCount: number;
      };
      if (parsed.duckdbVersion && parsed.duckdbVersion !== APPLICATION_DUCKDB_VERSION) {
        throw new ApplicationExecutorError(
          "runtime_version_mismatch",
          `Unexpected DuckDB runtime version "${parsed.duckdbVersion}".`
        );
      }

      const totalMs = Date.now() - startWall;
      const estimatedCostMicrousd = Math.max(1, Math.ceil((totalMs / 1000) * ESTIMATED_MICROUSD_PER_SANDBOX_SECOND));

      return {
        sandboxId,
        duckdbVersion: parsed.duckdbVersion,
        ...(typeof parsed.conditionMet === "boolean" ? { conditionMet: parsed.conditionMet } : {}),
        columns: parsed.columns,
        rows: parsed.rows,
        fullRows: parsed.fullRows ?? parsed.rows,
        totalRowCount: Number(parsed.totalRowCount ?? parsed.rows.length),
        executorStartMs,
        executorDurationMs,
        inputBytes,
        outputBytes: rawOutput.byteLength,
        estimatedCostMicrousd
      };
    } finally {
      try {
        await sandbox.kill({ requestTimeoutMs: this.deps.networkRequestTimeoutMs });
      } catch (killErr) {
        const reason = redactSecrets(killErr instanceof Error ? killErr.message : String(killErr));
        await input.onSandboxKillFailed?.(sandboxId, reason).catch(() => undefined);
      }
    }
  }
}

export type LocalDuckDbProcessRunner = (input: {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}) => Promise<{ exitCode: number | null; timedOut: boolean }>;

async function defaultLocalProcessRunner(input: {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}): Promise<{ exitCode: number | null; timedOut: boolean }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(input.command, input.args, {
      cwd: input.cwd,
      env: input.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let timedOut = false;
    let settled = false;

    const killGroup = () => {
      try {
        if (child.pid) {
          process.kill(-child.pid, "SIGKILL");
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, input.timeoutMs);

    // Drain pipes so a chatty subprocess cannot deadlock on buffer limits.
    child.stdout?.resume();
    child.stderr?.resume();

    child.once("error", (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    child.once("exit", (code) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({ exitCode: code, timedOut });
      }
    });
  });
}

/**
 * Local subprocess DuckDB executor behind the ApplicationExecutor interface
 * (D-10 interim option when E2B benchmarks are not yet completed). Opt-in via
 * APPLICATION_LOCAL_EXECUTOR_ENABLED; executes `python3 -I` in an ephemeral temp
 * directory with an empty secret-free environment and wall timeout enforcement.
 */
export class LocalDuckDbApplicationExecutor implements ApplicationExecutor {
  readonly engineVersion = APPLICATION_ENGINE_VERSION;
  readonly templateVersion: string;

  constructor(
    private readonly deps: {
      enabled: boolean;
      pythonCommand?: string;
      templateId?: string;
      maxReadBytes: number;
      processRunner?: LocalDuckDbProcessRunner;
    }
  ) {
    this.templateVersion = resolveExecutorTemplateVersion(deps.templateId ?? "local-duckdb");
  }

  async executeDuckDb(input: ExecuteDuckDbInput): Promise<ExecuteDuckDbResult> {
    if (!this.deps.enabled) {
      throw new ApplicationExecutorError(
        "executor_not_configured",
        "Local DuckDB executor is disabled in this environment (enable APPLICATION_LOCAL_EXECUTOR_ENABLED)."
      );
    }

    const startWall = Date.now();
    const workDir = await mkdtemp(path.join(os.tmpdir(), "cogniplane-duckdb-"));
    const inputsDir = path.join(workDir, "inputs");
    const specPath = path.join(workDir, "spec.json");
    const outputPath = path.join(workDir, "output.json");
    const scriptPath = path.join(workDir, "runner.py");

    try {
      await mkdir(inputsDir, { recursive: true });
      const specInputs: Array<{
        alias: string;
        format: string;
        path: string;
        expectedRowCount?: number;
        requiredColumns?: string[];
        requiredNonNullColumns?: string[];
        columnTypes?: Record<string, DatasetColumn["type"]>;
      }> = [];
      let inputBytes = 0;

      for (let i = 0; i < input.inputs.length; i += 1) {
        const item = input.inputs[i]!;
        const ext = item.format === "parquet" ? "parquet" : "csv";
        const filePath = path.join(inputsDir, `input_${i}.${ext}`);
        inputBytes += item.bytes.byteLength;
        await writeFile(filePath, item.bytes);
        specInputs.push({
          alias: item.alias,
          format: item.format,
          path: filePath,
          expectedRowCount: item.expectedRowCount,
          ...(item.requiredColumns ? { requiredColumns: item.requiredColumns } : {}),
          ...(item.requiredNonNullColumns ? { requiredNonNullColumns: item.requiredNonNullColumns } : {}),
          ...(item.columnTypes ? { columnTypes: item.columnTypes } : {})
        });
      }

      await writeFile(
        specPath,
        JSON.stringify({
          expectedDuckdbVersion: APPLICATION_DUCKDB_VERSION,
          inputs: specInputs,
          sqlQuery: input.sqlQuery,
          ...(input.conditionSql ? { conditionSql: input.conditionSql } : {}),
          referenceTime: input.referenceTime,
          timezone: input.timezone,
          limits: input.limits,
          maxOutputRows: input.maxOutputRows,
          fullExportRowLimit: input.fullExportRowLimit ?? 25_000
        }),
        "utf8"
      );
      await writeFile(scriptPath, RUNNER_PYTHON_SCRIPT, "utf8");

      const executorStartMs = Date.now() - startWall;
      const execStart = Date.now();
      const runner = this.deps.processRunner ?? defaultLocalProcessRunner;
      const result = await runner({
        command: this.deps.pythonCommand ?? "python3",
        args: ["-I", scriptPath, specPath, outputPath],
        cwd: workDir,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          LANG: "C.UTF-8",
          LC_ALL: "C.UTF-8",
          HOME: workDir,
          TMPDIR: workDir
        },
        timeoutMs: input.limits.timeoutMs
      });
      const executorDurationMs = Date.now() - execStart;

      if (result.timedOut) {
        throw new ApplicationExecutorError(
          "duckdb_execution_failed",
          `Local DuckDB execution timed out after ${input.limits.timeoutMs} ms.`
        );
      }
      if (result.exitCode !== 0) {
        throw new ApplicationExecutorError(
          "duckdb_execution_failed",
          redactSecrets(`Local DuckDB execution failed (exit ${String(result.exitCode)})`)
        );
      }

      const info = await stat(outputPath);
      if (info.size > this.deps.maxReadBytes) {
        throw new ApplicationExecutorError("output_too_large", "Application output exceeds maximum readable byte limit.");
      }
      const rawOutput = await readFile(outputPath);
      if (rawOutput.byteLength > this.deps.maxReadBytes) {
        throw new ApplicationExecutorError("output_too_large", "Application output exceeds maximum readable byte limit.");
      }
      const parsed = JSON.parse(rawOutput.toString("utf8")) as {
        duckdbVersion?: string;
        conditionMet?: boolean | null;
        columns: Array<{ name: string; type: DatasetColumn["type"] }>;
        rows: Array<Record<string, unknown>>;
        fullRows?: Array<Record<string, unknown>>;
        totalRowCount: number;
      };
      if (parsed.duckdbVersion && parsed.duckdbVersion !== APPLICATION_DUCKDB_VERSION) {
        throw new ApplicationExecutorError(
          "runtime_version_mismatch",
          `Unexpected DuckDB runtime version "${parsed.duckdbVersion}".`
        );
      }

      return {
        sandboxId: null,
        duckdbVersion: parsed.duckdbVersion,
        ...(typeof parsed.conditionMet === "boolean" ? { conditionMet: parsed.conditionMet } : {}),
        columns: parsed.columns,
        rows: parsed.rows,
        fullRows: parsed.fullRows ?? parsed.rows,
        totalRowCount: Number(parsed.totalRowCount ?? parsed.rows.length),
        executorStartMs,
        executorDurationMs,
        inputBytes,
        outputBytes: rawOutput.byteLength,
        estimatedCostMicrousd: 0
      };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export class CompositeApplicationExecutor implements ApplicationExecutor {
  readonly engineVersion: string;
  readonly templateVersion: string;

  constructor(
    private readonly deps: {
      e2b: ApplicationExecutor;
      local: ApplicationExecutor;
    }
  ) {
    this.engineVersion = deps.e2b.engineVersion;
    this.templateVersion = deps.e2b.templateVersion;
  }

  getRuntimeDescriptor(executorKind?: ApplicationExecutorKind): {
    engineVersion: string;
    templateVersion: string;
  } {
    if (executorKind === "local_duckdb") {
      return {
        engineVersion: this.deps.local.engineVersion,
        templateVersion: this.deps.local.templateVersion
      };
    }
    return {
      engineVersion: this.deps.e2b.engineVersion,
      templateVersion: this.deps.e2b.templateVersion
    };
  }

  async executeDuckDb(input: ExecuteDuckDbInput): Promise<ExecuteDuckDbResult> {
    if (input.executor === "local_duckdb") {
      return this.deps.local.executeDuckDb(input);
    }
    return this.deps.e2b.executeDuckDb(input);
  }

  async killSandbox(sandboxId: string): Promise<void> {
    await this.deps.e2b.killSandbox?.(sandboxId);
  }
}
