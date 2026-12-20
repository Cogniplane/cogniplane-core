import { createHash } from "node:crypto";

import type { ApplicationManifest, DatasetColumn } from "@cogniplane/shared-types";

export const APPLICATION_ENGINE_VERSION = "duckdb-e2b-v1";
export const APPLICATION_DUCKDB_VERSION = "1.2.2";
export const APPLICATION_DEFAULT_TEMPLATE_ID = "deep-agents-runtime-dev";
export const APPLICATION_TEMPLATE_VERSION = `${APPLICATION_DEFAULT_TEMPLATE_ID}:duckdb-${APPLICATION_DUCKDB_VERSION}`;

export function resolveExecutorTemplateVersion(templateId: string): string {
  return `${templateId}:duckdb-${APPLICATION_DUCKDB_VERSION}`;
}

const FORBIDDEN_SQL_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /\b(insert|update|delete|merge|replace|create|alter|drop|truncate|grant|revoke|vacuum|attach|detach|copy|export|import|pragma|install|load|set|reset|call|use)\b/i, reason: "Only read-only SELECT/WITH queries are allowed." },
  { pattern: /\b(now|random|uuid|gen_random_uuid|setseed)\s*\(/i, reason: "Non-deterministic time/random functions are forbidden; use __cogniplane_context.ref_time instead." },
  { pattern: /\b(current_timestamp|current_date|current_time|localtimestamp|today|current_user|session_user|current_catalog|current_schema|current_role)\b/i, reason: "Ambient time/session expressions are forbidden; use __cogniplane_context.ref_time instead." },
  { pattern: /\b(read_csv|read_csv_auto|read_parquet|read_json|read_json_auto|read_text|read_blob|glob|http_get|parquet_scan|csv_scan|sqlite_scan|postgres_scan|duckdb_[a-z0-9_]*|pragma_[a-z0-9_]*|current_setting|getenv|which_secret)\s*\(/i, reason: "Direct file, metadata, or network functions are forbidden; query registered manifest aliases only." }
];

const SQL_KEYWORDS_AND_TYPES = new Set([
  "select", "with", "recursive", "from", "where", "and", "or", "not", "in", "is", "null", "true", "false",
  "as", "order", "by", "asc", "desc", "nulls", "first", "last", "group", "having", "limit", "offset",
  "distinct", "all", "case", "when", "then", "else", "end", "cast", "interval", "over", "partition",
  "filter", "within", "join", "inner", "left", "right", "full", "outer", "cross", "on", "using",
  "union", "intersect", "except", "exists", "between", "like", "ilike", "similar", "to", "escape",
  "bigint", "integer", "int", "int4", "int8", "smallint", "tinyint", "double", "float", "real", "numeric",
  "decimal", "varchar", "text", "boolean", "bool", "date", "time", "timestamp", "timestamptz",
  "year", "month", "day", "hour", "minute", "second", "epoch", "rows", "range", "preceding", "following",
  "unbounded", "current", "row", "__cogniplane_context", "ref_time", "tz"
]);

export class ApplicationSqlValidationError extends Error {
  readonly code = "invalid_application_sql" as const;
}

function stripParenthesizedSubexpressions(strippedSql: string): string {
  let out = "";
  let depth = 0;
  for (let i = 0; i < strippedSql.length; i += 1) {
    const ch = strippedSql[i]!;
    if (ch === "(") {
      depth += 1;
      out += " ";
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      out += " ";
    } else if (depth === 0) {
      out += ch;
    } else {
      out += " ";
    }
  }
  return out;
}

/**
 * Strips SQL comments, single-quoted string literals, and optionally double-quoted
 * identifiers so identifier names like `"order by"` cannot satisfy keyword checks.
 */
function stripSqlCommentsAndLiterals(sql: string, stripDoubleQuoted = false): string {
  let out = sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:''|[^'])*'/g, "''");
  if (stripDoubleQuoted) {
    out = out.replace(/"(?:""|[^"])*"/g, '""');
  }
  return out;
}

function hasSelectWildcard(structuralSql: string): boolean {
  return (
    /\.\s*\*/.test(structuralSql) ||
    /(?:\bselect\s+(?:distinct\s+)?|,\s*)\*(?=\s*(?:,|\bfrom\b|$))/i.test(structuralSql)
  );
}

function validateDeclaredColumnsReferenced(strippedWithoutStrings: string, manifest: ApplicationManifest): void {
  const inputColsByAlias = new Map<string, Set<string>>();
  const allDeclaredCols = new Set<string>();
  for (const input of manifest.inputs) {
    inputColsByAlias.set(input.alias.toLowerCase(), new Set(input.requiredColumns.map((c) => c.toLowerCase())));
    for (const col of input.requiredColumns) allDeclaredCols.add(col.toLowerCase());
  }

  const cteNames = new Set<string>();
  for (const m of strippedWithoutStrings.matchAll(/\bwith\s+(?:recursive\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\s+as\b/gi)) {
    cteNames.add(m[1]!.toLowerCase());
  }
  for (const m of strippedWithoutStrings.matchAll(/,\s*([a-zA-Z_][a-zA-Z0-9_]*)\s+as\s*\(/gi)) {
    cteNames.add(m[1]!.toLowerCase());
  }

  const tableAliases = new Set<string>();
  for (const m of strippedWithoutStrings.matchAll(/\b(?:from|join)\s+([a-zA-Z_][a-zA-Z0-9_]*)(?:\s+as)?\s+([a-zA-Z_][a-zA-Z0-9_]*)\b/gi)) {
    const source = m[1]!.toLowerCase();
    const alias = m[2]!.toLowerCase();
    if (!SQL_KEYWORDS_AND_TYPES.has(alias)) {
      tableAliases.add(alias);
      const sourceCols = inputColsByAlias.get(source);
      if (sourceCols && !inputColsByAlias.has(alias)) {
        inputColsByAlias.set(alias, sourceCols);
      }
    }
  }

  // Reject qualified references `<alias>.<col>` where `<col>` is outside requiredColumns.
  const qualifiedMatches = strippedWithoutStrings.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]*)\s*\.\s*([a-zA-Z_][a-zA-Z0-9_]*)/g);
  for (const match of qualifiedMatches) {
    const qual = match[1]!.toLowerCase();
    const col = match[2]!.toLowerCase();
    const cols = inputColsByAlias.get(qual);
    if (cols && !cols.has(col)) {
      throw new ApplicationSqlValidationError(`Query references undeclared column "${qual}.${match[2]}" outside manifest requiredColumns.`);
    }
  }

  const structural = stripSqlCommentsAndLiterals(strippedWithoutStrings, true);
  const outAliases = new Set(manifest.outputColumns.map((c) => c.name.toLowerCase()));
  const asAliases = new Set<string>();
  for (const m of structural.matchAll(/\bas\s+([a-zA-Z_][a-zA-Z0-9_]*)/gi)) {
    asAliases.add(m[1]!.toLowerCase());
  }
  const cleanForTokens = structural.replace(/\bas\s+[a-zA-Z_][a-zA-Z0-9_]*/gi, " ");
  for (const m of cleanForTokens.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]*)\b(?!\s*\()/g)) {
    const ident = m[1]!.toLowerCase();
    if (
      SQL_KEYWORDS_AND_TYPES.has(ident) ||
      inputColsByAlias.has(ident) ||
      cteNames.has(ident) ||
      tableAliases.has(ident) ||
      allDeclaredCols.has(ident) ||
      outAliases.has(ident) ||
      asAliases.has(ident)
    ) {
      continue;
    }
    throw new ApplicationSqlValidationError(`Query references undeclared identifier "${m[1]}".`);
  }
}

/**
 * Validates that `sqlQuery` is a single deterministic read-only query over the
 * manifest inputs, with an outer ORDER BY clause for stable row ordering (D-5).
 */
export function validateSqlForApplication(sqlQuery: string, manifest: ApplicationManifest): void {
  const trimmed = sqlQuery.trim().replace(/;+\s*$/, "");
  if (!trimmed) {
    throw new ApplicationSqlValidationError("SQL query must not be empty.");
  }
  const stripped = stripSqlCommentsAndLiterals(trimmed, false);
  const structural = stripSqlCommentsAndLiterals(trimmed, true);
  if (structural.includes(";")) {
    throw new ApplicationSqlValidationError("Multiple SQL statements are not allowed.");
  }
  if (!/^(select|with)\b/i.test(structural.trimStart())) {
    throw new ApplicationSqlValidationError("Query must start with SELECT or WITH.");
  }
  if (hasSelectWildcard(structural)) {
    throw new ApplicationSqlValidationError("Wildcard SELECT (* or alias.*) is forbidden; select explicit approved output columns.");
  }
  for (const rule of FORBIDDEN_SQL_PATTERNS) {
    if (rule.pattern.test(stripped)) {
      throw new ApplicationSqlValidationError(rule.reason);
    }
  }
  const topLevel = stripParenthesizedSubexpressions(structural);
  if (!/\border\s+by\b/i.test(topLevel)) {
    throw new ApplicationSqlValidationError("Query must include a top-level ORDER BY clause for deterministic results.");
  }
  const outputNames = new Set<string>();
  for (const col of manifest.outputColumns) {
    if (outputNames.has(col.name)) {
      throw new ApplicationSqlValidationError(`Manifest outputColumns contains duplicate column "${col.name}".`);
    }
    outputNames.add(col.name);
  }
  const aliasSet = new Set<string>();
  const lowerStructural = structural.toLowerCase();
  for (const input of manifest.inputs) {
    if (aliasSet.has(input.alias)) {
      throw new ApplicationSqlValidationError(`Manifest inputs contains duplicate alias "${input.alias}".`);
    }
    aliasSet.add(input.alias);
    const aliasRegex = new RegExp(`\\b${input.alias.toLowerCase()}\\b`);
    if (!aliasRegex.test(lowerStructural)) {
      throw new ApplicationSqlValidationError(`Query must reference declared input alias "${input.alias}".`);
    }
  }
  validateDeclaredColumnsReferenced(stripped, manifest);
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const next = record[key];
      if (next !== undefined) {
        sorted[key] = canonicalizeJsonValue(next);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Computes the deterministic SHA-256 revision hash bound to D-3 release
 * approval, surviving JSONB round-trips and including engine/template versions.
 */
export function computeReleaseHash(input: {
  sqlQuery: string;
  manifest: ApplicationManifest;
  metricDefinition: string;
  mandateVersion: number;
  engineVersion: string;
  templateVersion: string;
}): string {
  const canonical = JSON.stringify(
    canonicalizeJsonValue({
      sqlQuery: input.sqlQuery.trim(),
      manifest: input.manifest,
      metricDefinition: input.metricDefinition.trim(),
      mandateVersion: input.mandateVersion,
      engineVersion: input.engineVersion,
      templateVersion: input.templateVersion
    })
  );
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function maxAgeScore(maxAgeSeconds: number | null | undefined): number {
  return maxAgeSeconds == null ? Number.POSITIVE_INFINITY : maxAgeSeconds;
}

export type GovernedReleaseShape = {
  sqlQuery?: string;
  manifest: ApplicationManifest;
  mandateVersion: number;
  engineVersion?: string;
  templateVersion: string;
};

/**
 * Returns true if activating `candidate` over `current` widens inputs,
 * output columns, limits, declared actions, engine/template, or SQL logic (D19).
 */
export function isReleaseWider(candidate: GovernedReleaseShape, current: GovernedReleaseShape): boolean {
  if (candidate.mandateVersion > current.mandateVersion) return true;
  if (candidate.engineVersion && current.engineVersion && candidate.engineVersion !== current.engineVersion) return true;
  if (candidate.templateVersion !== current.templateVersion) return true;
  if (candidate.manifest.executor !== current.manifest.executor) return true;
  if (candidate.sqlQuery !== undefined && current.sqlQuery !== undefined && candidate.sqlQuery.trim() !== current.sqlQuery.trim()) {
    return true;
  }

  const currentInputs = new Map(current.manifest.inputs.map((i) => [i.alias, i]));
  for (const input of candidate.manifest.inputs) {
    const prev = currentInputs.get(input.alias);
    if (!prev || prev.datasetId !== input.datasetId) return true;
    const prevCols = new Set(prev.requiredColumns);
    for (const col of input.requiredColumns) {
      if (!prevCols.has(col)) return true;
    }
    const candNonNull = new Set(input.requiredNonNullColumns ?? []);
    for (const col of prev.requiredNonNullColumns ?? []) {
      if (!candNonNull.has(col)) return true;
    }
    const prevTypes = prev.columnTypes ?? {};
    const candTypes = input.columnTypes ?? {};
    for (const [col, prevType] of Object.entries(prevTypes)) {
      if (candTypes[col] !== prevType) return true;
    }
    for (const [col, candType] of Object.entries(candTypes)) {
      if (prevTypes[col] !== candType) return true;
    }
    if (maxAgeScore(input.maxAgeSeconds) > maxAgeScore(prev.maxAgeSeconds)) return true;
  }

  if (candidate.manifest.outputColumns.length !== current.manifest.outputColumns.length) return true;
  for (let i = 0; i < candidate.manifest.outputColumns.length; i += 1) {
    const candCol = candidate.manifest.outputColumns[i]!;
    const currCol = current.manifest.outputColumns[i]!;
    if (candCol.name !== currCol.name || candCol.type !== currCol.type) return true;
  }

  const currentActions = new Set(current.manifest.declaredActions);
  for (const action of candidate.manifest.declaredActions) {
    if (!currentActions.has(action)) return true;
  }
  if (candidate.manifest.limits.timeoutMs > current.manifest.limits.timeoutMs) return true;
  if (candidate.manifest.limits.memoryMb > current.manifest.limits.memoryMb) return true;
  if (candidate.manifest.limits.threads > current.manifest.limits.threads) return true;
  if (candidate.manifest.maxOutputRows > current.manifest.maxOutputRows) return true;
  return false;
}

export class ApplicationOutputContractError extends Error {
  readonly code = "output_contract_mismatch" as const;
}

function isValidCellValue(value: unknown, expectedType: DatasetColumn["type"]): boolean {
  if (value === null) return true;
  switch (expectedType) {
    case "text":
      return typeof value === "string";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "timestamp":
      return typeof value === "string" && !Number.isNaN(Date.parse(value));
    case "unknown":
      return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
  }
}

/**
 * Verifies returned columns, cell value types, and rows strictly match the approved
 * manifest's `outputColumns` schema and `maxOutputRows` cap before publication (C1).
 */
export function validateExecutionOutputAgainstManifest(
  columns: Array<{ name: string; type: DatasetColumn["type"] }>,
  rows: Array<Record<string, unknown>>,
  manifest: ApplicationManifest,
  options?: { maxRowsOverride?: number }
): void {
  const maxAllowed = options?.maxRowsOverride ?? manifest.maxOutputRows;
  if (rows.length > maxAllowed) {
    throw new ApplicationOutputContractError(
      `Executor returned ${rows.length} output rows, exceeding cap (${maxAllowed}).`
    );
  }
  if (columns.length !== manifest.outputColumns.length) {
    throw new ApplicationOutputContractError(
      `Output column count (${columns.length}) does not match approved manifest (${manifest.outputColumns.length}).`
    );
  }
  const expectedNames: string[] = [];
  for (let i = 0; i < manifest.outputColumns.length; i += 1) {
    const expected = manifest.outputColumns[i]!;
    const actual = columns[i]!;
    if (actual.name !== expected.name) {
      throw new ApplicationOutputContractError(
        `Output column ${i} name "${actual.name}" does not match approved manifest "${expected.name}".`
      );
    }
    if (expected.type !== "unknown" && actual.type !== expected.type && !(expected.type === "number" && actual.type === "integer")) {
      throw new ApplicationOutputContractError(
        `Output column "${actual.name}" type "${actual.type}" does not match approved manifest "${expected.type}".`
      );
    }
    expectedNames.push(expected.name);
  }
  const expectedKeySet = new Set(expectedNames);
  for (let r = 0; r < rows.length; r += 1) {
    const row = rows[r]!;
    const keys = Object.keys(row);
    if (keys.length !== expectedKeySet.size || keys.some((k) => !expectedKeySet.has(k))) {
      throw new ApplicationOutputContractError(`Output row ${r} shape does not match approved manifest outputColumns.`);
    }
    for (const col of manifest.outputColumns) {
      if (!isValidCellValue(row[col.name], col.type)) {
        throw new ApplicationOutputContractError(
          `Output row ${r} column "${col.name}" value does not match expected type "${col.type}".`
        );
      }
    }
  }
}

export const PILOT_STALE_TICKETS_SQL = `SELECT
  ticket_id,
  title,
  status,
  assignee,
  CAST(updated_at AS TIMESTAMPTZ) AS updated_at,
  CAST(DATE_DIFF('hour', CAST(updated_at AS TIMESTAMPTZ), (SELECT ref_time FROM __cogniplane_context)) AS BIGINT) AS hours_since_update
FROM tickets
WHERE LOWER(TRIM(status)) = 'open'
  AND CAST(updated_at AS TIMESTAMPTZ) <= (SELECT ref_time FROM __cogniplane_context) - INTERVAL '168 hours'
ORDER BY CAST(updated_at AS TIMESTAMPTZ) ASC, ticket_id ASC`;

export const PILOT_METRIC_DEFINITION =
  "Open tickets (case-insensitive status = 'open') whose updated_at timestamp is at least 168 hours before reference_time, ordered oldest-first by updated_at then ticket_id.";

export function buildPilotManifest(datasetId: string): ApplicationManifest {
  return {
    inputs: [
      {
        alias: "tickets",
        datasetId,
        requiredColumns: ["ticket_id", "title", "status", "assignee", "updated_at"],
        requiredNonNullColumns: ["ticket_id", "title", "status", "updated_at"],
        columnTypes: {
          ticket_id: "text",
          title: "text",
          status: "text",
          assignee: "text",
          updated_at: "timestamp"
        },
        maxAgeSeconds: 7 * 24 * 3600
      }
    ],
    outputColumns: [
      { name: "ticket_id", type: "text" },
      { name: "title", type: "text" },
      { name: "status", type: "text" },
      { name: "assignee", type: "text" },
      { name: "updated_at", type: "timestamp" },
      { name: "hours_since_update", type: "integer" }
    ],
    maxOutputRows: 1000,
    declaredActions: [],
    limits: {
      timeoutMs: 60_000,
      memoryMb: 512,
      threads: 2
    },
    executor: "e2b_duckdb"
  };
}
