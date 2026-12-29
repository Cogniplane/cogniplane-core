import { validTimestamp } from "./input-contract.js";
import { createHash } from "node:crypto";
import {
  parse,
  type Expr,
  type From,
  type OrderByStatement,
  type SelectFromStatement,
  type SelectStatement,
  type SelectedColumn,
  type Statement,
  type WithStatementBinding
} from "pgsql-ast-parser";

import {
  APPLICATION_EVENT_CONDITION_COLUMN,
  type ApplicationManifest,
  type ApplicationSqlAstAnalysis,
  type DatasetColumn
} from "@cogniplane/shared-types";

export const APPLICATION_ENGINE_VERSION = "duckdb-e2b-v1";
export const APPLICATION_DUCKDB_VERSION = "1.2.2";
export const APPLICATION_DEFAULT_TEMPLATE_ID = "deep-agents-runtime-dev";
export const APPLICATION_TEMPLATE_VERSION = `${APPLICATION_DEFAULT_TEMPLATE_ID}:duckdb-${APPLICATION_DUCKDB_VERSION}`;

export function resolveExecutorTemplateVersion(templateId: string): string {
  return `${templateId}:duckdb-${APPLICATION_DUCKDB_VERSION}`;
}

const FORBIDDEN_TIME_RANDOM_FUNCTIONS = new Set([
  "now",
  "today",
  "random",
  "uuid",
  "gen_random_uuid",
  "setseed",
  "clock_timestamp",
  "statement_timestamp",
  "transaction_timestamp",
  "timeofday"
]);

const FORBIDDEN_EXTERNAL_FUNCTIONS = new Set([
  "read_csv",
  "read_csv_auto",
  "read_parquet",
  "read_json",
  "read_json_auto",
  "read_text",
  "read_blob",
  "glob",
  "http_get",
  "parquet_scan",
  "csv_scan",
  "sqlite_scan",
  "postgres_scan",
  "current_setting",
  "getenv",
  "which_secret"
]);

/**
 * Reviewed allowlist of pure, deterministic DuckDB scalar, aggregate, window,
 * and string/date functions. Any function not listed is rejected by default (H4).
 */
const ALLOWED_DETERMINISTIC_FUNCTIONS = new Set([
  "abs",
  "acos",
  "asin",
  "atan",
  "atan2",
  "avg",
  "bit_length",
  "btrim",
  "ceil",
  "ceiling",
  "char_length",
  "character_length",
  "coalesce",
  "concat",
  "concat_ws",
  "cos",
  "count",
  "date_diff",
  "date_part",
  "date_sub",
  "date_trunc",
  "datediff",
  "dense_rank",
  "epoch",
  "epoch_ms",
  "epoch_ns",
  "epoch_sec",
  "epoch_us",
  "exp",
  "extract",
  "first_value",
  "floor",
  "greatest",
  "initcap",
  "instr",
  "lag",
  "last_value",
  "lcase",
  "lead",
  "least",
  "left",
  "length",
  "ln",
  "log",
  "log10",
  "log2",
  "lower",
  "lpad",
  "ltrim",
  "max",
  "md5",
  "min",
  "mod",
  "nth_value",
  "ntile",
  "nullif",
  "octet_length",
  "percent_rank",
  "pi",
  "position",
  "pow",
  "power",
  "radians",
  "rank",
  "regexp_extract",
  "regexp_matches",
  "regexp_replace",
  "replace",
  "reverse",
  "right",
  "round",
  "row_number",
  "rpad",
  "rtrim",
  "sha256",
  "sign",
  "sin",
  "split_part",
  "sqrt",
  "stddev",
  "stddev_pop",
  "stddev_samp",
  "strftime",
  "string_agg",
  "strlen",
  "strpos",
  "strptime",
  "substr",
  "substring",
  "sum",
  "tan",
  "to_timestamp",
  "trim",
  "trunc",
  "ucase",
  "upper",
  "var_pop",
  "var_samp",
  "variance"
]);

const FORBIDDEN_AMBIENT_KEYWORDS = new Set([
  "current_timestamp",
  "current_date",
  "current_time",
  "localtimestamp",
  "localtime",
  "current_user",
  "session_user",
  "current_catalog",
  "current_schema",
  "current_role",
  "user"
]);

const FORBIDDEN_AMBIENT_IDENTIFIERS = new Set(["today", ...FORBIDDEN_AMBIENT_KEYWORDS]);

export class ApplicationSqlValidationError extends Error {
  readonly code = "invalid_application_sql" as const;
}

type ColumnBinding = {
  sourceInputAlias: string | null;
  columns: Set<string>;
};

type AnalysisState = {
  manifestInputsByAlias: Map<string, Set<string>>;
  inputsUsed: Set<string>;
  columnsByInput: Map<string, Set<string>>;
  cteNames: Set<string>;
  hasJoins: boolean;
  hasCtes: boolean;
  hasSubqueries: boolean;
};

const ORDER_REQUIRED_WINDOW_FUNCTIONS = new Set([
  "row_number",
  "rank",
  "dense_rank",
  "lag",
  "lead",
  "first_value",
  "last_value",
  "nth_value",
  "ntile",
  "percent_rank"
]);

const ORDER_REQUIRED_AGGREGATE_FUNCTIONS = new Set([
  "string_agg"
]);

function assertAllowedFunctionName(name: string, schema?: string): void {
  if (schema) {
    throw new ApplicationSqlValidationError(
      `Schema-qualified function "${schema}.${name}" is forbidden in governed application SQL.`
    );
  }
  const lower = name.toLowerCase();
  if (FORBIDDEN_TIME_RANDOM_FUNCTIONS.has(lower)) {
    throw new ApplicationSqlValidationError(
      `Non-deterministic time/random function "${name}()" is forbidden; use __cogniplane_context.ref_time instead.`
    );
  }
  if (
    FORBIDDEN_EXTERNAL_FUNCTIONS.has(lower) ||
    lower.startsWith("duckdb_") ||
    lower.startsWith("pragma_") ||
    lower.endsWith("_scan")
  ) {
    throw new ApplicationSqlValidationError(
      `Direct file, metadata, or network function "${name}()" is forbidden; query registered manifest aliases only.`
    );
  }
  if (!ALLOWED_DETERMINISTIC_FUNCTIONS.has(lower)) {
    throw new ApplicationSqlValidationError(
      `Function "${name}()" is not in the reviewed deterministic function allowlist.`
    );
  }
}

function inferSelectedColumnName(col: SelectedColumn, idx: number): string {
  if (col.alias?.name) return col.alias.name;
  if (col.expr.type === "ref" && col.expr.name !== "*") {
    return col.expr.name;
  }
  return `__col_${idx}`;
}

function isSelectLikeStatement(
  stmt: Statement | WithStatementBinding
): stmt is SelectStatement {
  return (
    stmt.type === "select" ||
    stmt.type === "union" ||
    stmt.type === "union all" ||
    stmt.type === "values" ||
    stmt.type === "with" ||
    stmt.type === "with recursive"
  );
}

function hasTopLevelOrderBy(stmt: SelectStatement): boolean {
  if (stmt.type === "select") {
    return Array.isArray(stmt.orderBy) && stmt.orderBy.length > 0;
  }
  if (stmt.type === "with" || stmt.type === "with recursive") {
    return isSelectLikeStatement(stmt.in) && hasTopLevelOrderBy(stmt.in);
  }
  return false;
}

/** True when a SELECT at any depth has a LIMIT or an OFFSET and no ORDER BY of its own. */
function hasUnorderedLimit(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasUnorderedLimit);
  if (typeof node !== "object" || node === null) return false;
  const { limit, ...rest } = node as { limit?: { limit?: unknown; offset?: unknown }; orderBy?: unknown };
  if (limit) {
    if (!(Array.isArray(rest.orderBy) && rest.orderBy.length > 0)) return true;
    if (hasUnorderedLimit([limit.limit, limit.offset])) return true;
  }
  return Object.values(rest).some(hasUnorderedLimit);
}

function validateExpr(
  expr: Expr,
  state: AnalysisState,
  cteScopes: Map<string, Set<string>>,
  localBindings: Map<string, ColumnBinding>,
  parentScopes: Array<Map<string, ColumnBinding>>,
  options: { allowOutputAliases?: Set<string> } = {}
): void {
  switch (expr.type) {
    case "ref": {
      if (expr.name === "*") {
        throw new ApplicationSqlValidationError(
          "Wildcard SELECT (* or alias.*) is forbidden; select explicit approved output columns."
        );
      }
      const colLower = expr.name.toLowerCase();
      if (expr.table) {
        if (expr.table.schema) {
          throw new ApplicationSqlValidationError(
            `Schema-qualified reference "${expr.table.schema}.${expr.table.name}.${expr.name}" is forbidden.`
          );
        }
        const qual = expr.table.name.toLowerCase();
        const binding =
          localBindings.get(qual) ??
          [...parentScopes].reverse().map((s) => s.get(qual)).find((b) => b !== undefined);
        if (!binding) {
          throw new ApplicationSqlValidationError(
            `Query references undeclared table or alias "${expr.table.name}".`
          );
        }
        if (!binding.columns.has(colLower)) {
          throw new ApplicationSqlValidationError(
            `Query references undeclared column "${qual}.${expr.name}" outside manifest requiredColumns.`
          );
        }
        if (binding.sourceInputAlias) {
          state.columnsByInput.get(binding.sourceInputAlias)?.add(colLower);
        }
        return;
      }

      if (FORBIDDEN_AMBIENT_IDENTIFIERS.has(colLower)) {
        throw new ApplicationSqlValidationError(
          `Ambient time/session expression "${expr.name}" is forbidden; use __cogniplane_context.ref_time instead.`
        );
      }

      const matchingLocal = [...localBindings.values()].filter((b) => b.columns.has(colLower));
      if (matchingLocal.length > 1) {
        throw new ApplicationSqlValidationError(
          `Ambiguous unqualified column reference "${expr.name}". Qualify it with a table alias.`
        );
      }
      if (matchingLocal.length === 1) {
        const match = matchingLocal[0]!;
        if (match.sourceInputAlias) {
          state.columnsByInput.get(match.sourceInputAlias)?.add(colLower);
        }
        return;
      }

      if (options.allowOutputAliases?.has(colLower)) {
        return;
      }

      for (let i = parentScopes.length - 1; i >= 0; i -= 1) {
        const outerMatches = [...parentScopes[i]!.values()].filter((b) => b.columns.has(colLower));
        if (outerMatches.length > 1) {
          throw new ApplicationSqlValidationError(
            `Ambiguous unqualified column reference "${expr.name}". Qualify it with a table alias.`
          );
        }
        if (outerMatches.length === 1) {
          const match = outerMatches[0]!;
          if (match.sourceInputAlias) {
            state.columnsByInput.get(match.sourceInputAlias)?.add(colLower);
          }
          return;
        }
      }

      throw new ApplicationSqlValidationError(`Query references undeclared identifier "${expr.name}".`);
    }
    case "keyword": {
      if (FORBIDDEN_AMBIENT_KEYWORDS.has(expr.keyword.toLowerCase())) {
        throw new ApplicationSqlValidationError(
          `Ambient time/session expression "${expr.keyword}" is forbidden; use __cogniplane_context.ref_time instead.`
        );
      }
      return;
    }
    case "call": {
      const fnName = expr.function.name.toLowerCase();
      assertAllowedFunctionName(expr.function.name, expr.function.schema);
      if (
        ORDER_REQUIRED_WINDOW_FUNCTIONS.has(fnName) &&
        (!expr.over?.orderBy || expr.over.orderBy.length === 0)
      ) {
        throw new ApplicationSqlValidationError(
          `Window function "${expr.function.name}()" requires OVER (... ORDER BY ...) for deterministic output (M1).`
        );
      }
      if (
        ORDER_REQUIRED_AGGREGATE_FUNCTIONS.has(fnName) &&
        (!expr.orderBy || expr.orderBy.length === 0)
      ) {
        throw new ApplicationSqlValidationError(
          `Order-sensitive aggregate "${expr.function.name}(...)" requires an inline ORDER BY clause for deterministic output (M1).`
        );
      }
      const isCountStar =
        fnName === "count" &&
        expr.args.length === 1 &&
        expr.args[0]?.type === "ref" &&
        expr.args[0].name === "*" &&
        !expr.args[0].table;
      if (!isCountStar) {
        for (const arg of expr.args) {
          validateExpr(arg, state, cteScopes, localBindings, parentScopes, options);
        }
      }
      if (expr.filter) {
        validateExpr(expr.filter, state, cteScopes, localBindings, parentScopes, options);
      }
      if (expr.orderBy) {
        for (const ob of expr.orderBy) {
          validateExpr(ob.by, state, cteScopes, localBindings, parentScopes, options);
        }
      }
      if (expr.withinGroup) {
        validateExpr(expr.withinGroup.by, state, cteScopes, localBindings, parentScopes, options);
      }
      if (expr.over) {
        for (const p of expr.over.partitionBy ?? []) {
          validateExpr(p, state, cteScopes, localBindings, parentScopes, options);
        }
        for (const ob of expr.over.orderBy ?? []) {
          validateExpr(ob.by, state, cteScopes, localBindings, parentScopes, options);
        }
      }
      return;
    }
    case "binary":
      validateExpr(expr.left, state, cteScopes, localBindings, parentScopes, options);
      validateExpr(expr.right, state, cteScopes, localBindings, parentScopes, options);
      return;
    case "unary":
      validateExpr(expr.operand, state, cteScopes, localBindings, parentScopes, options);
      return;
    case "cast":
      validateExpr(expr.operand, state, cteScopes, localBindings, parentScopes, options);
      return;
    case "case":
      if (expr.value) validateExpr(expr.value, state, cteScopes, localBindings, parentScopes, options);
      for (const w of expr.whens) {
        validateExpr(w.when, state, cteScopes, localBindings, parentScopes, options);
        validateExpr(w.value, state, cteScopes, localBindings, parentScopes, options);
      }
      if (expr.else) validateExpr(expr.else, state, cteScopes, localBindings, parentScopes, options);
      return;
    case "ternary":
      validateExpr(expr.value, state, cteScopes, localBindings, parentScopes, options);
      validateExpr(expr.lo, state, cteScopes, localBindings, parentScopes, options);
      validateExpr(expr.hi, state, cteScopes, localBindings, parentScopes, options);
      return;
    case "list":
    case "array":
      for (const item of expr.expressions) {
        validateExpr(item, state, cteScopes, localBindings, parentScopes, options);
      }
      return;
    case "arrayIndex":
      validateExpr(expr.array, state, cteScopes, localBindings, parentScopes, options);
      validateExpr(expr.index, state, cteScopes, localBindings, parentScopes, options);
      return;
    case "member":
      validateExpr(expr.operand, state, cteScopes, localBindings, parentScopes, options);
      return;
    case "extract":
      validateExpr(expr.from, state, cteScopes, localBindings, parentScopes, options);
      return;
    case "overlay":
      validateExpr(expr.value, state, cteScopes, localBindings, parentScopes, options);
      validateExpr(expr.placing, state, cteScopes, localBindings, parentScopes, options);
      validateExpr(expr.from, state, cteScopes, localBindings, parentScopes, options);
      if (expr.for) validateExpr(expr.for, state, cteScopes, localBindings, parentScopes, options);
      return;
    case "substring":
      validateExpr(expr.value, state, cteScopes, localBindings, parentScopes, options);
      if (expr.from) validateExpr(expr.from, state, cteScopes, localBindings, parentScopes, options);
      if (expr.for) validateExpr(expr.for, state, cteScopes, localBindings, parentScopes, options);
      return;
    case "array select":
      state.hasSubqueries = true;
      analyzeSelectStatement(expr.select, state, cteScopes, [...parentScopes, localBindings]);
      return;
    case "select":
    case "union":
    case "union all":
    case "values":
    case "with":
    case "with recursive":
      state.hasSubqueries = true;
      analyzeSelectStatement(expr, state, cteScopes, [...parentScopes, localBindings]);
      return;
    case "parameter":
      throw new ApplicationSqlValidationError("Unbound SQL parameters are not allowed in governed application queries.");
    case "null":
    case "integer":
    case "numeric":
    case "string":
    case "boolean":
    case "constant":
    case "default":
      return;
    default: {
      const unknownType = (expr as { type?: unknown }).type;
      throw new ApplicationSqlValidationError(
        `Unsupported SQL expression "${typeof unknownType === "string" ? unknownType : "unknown"}" is forbidden in governed application SQL.`
      );
    }
  }
}

function bindFromItem(
  from: From,
  state: AnalysisState,
  cteScopes: Map<string, Set<string>>,
  localBindings: Map<string, ColumnBinding>,
  parentScopes: Array<Map<string, ColumnBinding>>
): void {
  if ((from as { lateral?: boolean }).lateral) {
    throw new ApplicationSqlValidationError("LATERAL FROM clauses are not supported in governed application SQL.");
  }

  let joinUsing: Array<{ name: string }> | null = null;
  if (from.join) {
    state.hasJoins = true;
    if (from.join.using && from.join.using.length > 0) {
      joinUsing = from.join.using;
    }
  }

  if (from.type === "call") {
    throw new ApplicationSqlValidationError(
      `Direct file, metadata, or table-valued function "${from.function.name}()" is forbidden; query registered manifest aliases only.`
    );
  }

  let bindingKey: string;
  let newBinding: ColumnBinding;

  if (from.type === "table") {
    if (from.name.schema) {
      throw new ApplicationSqlValidationError(
        `Schema-qualified table "${from.name.schema}.${from.name.name}" is forbidden; query registered manifest aliases only.`
      );
    }
    if (from.name.columnNames && from.name.columnNames.length > 0) {
      throw new ApplicationSqlValidationError(
        `Column alias lists on table "${from.name.name}" are forbidden; alias columns explicitly in SELECT.`
      );
    }
    const tableName = from.name.name.toLowerCase();
    bindingKey = (from.name.alias ?? from.name.name).toLowerCase();

    if (tableName === "__cogniplane_context") {
      newBinding = { sourceInputAlias: null, columns: new Set(["ref_time", "tz"]) };
    } else {
      const cteCols = cteScopes.get(tableName);
      if (cteCols) {
        newBinding = { sourceInputAlias: null, columns: cteCols };
      } else {
        const manifestCols = state.manifestInputsByAlias.get(tableName);
        if (!manifestCols) {
          throw new ApplicationSqlValidationError(`Query references undeclared table "${from.name.name}".`);
        }
        state.inputsUsed.add(tableName);
        newBinding = { sourceInputAlias: tableName, columns: manifestCols };
      }
    }
  } else {
    state.hasSubqueries = true;
    const subCols = analyzeSelectStatement(from.statement, state, cteScopes, parentScopes);
    if (from.columnNames && from.columnNames.length > 0 && from.columnNames.length !== subCols.length) {
      throw new ApplicationSqlValidationError(
        `Subquery column alias count (${from.columnNames.length}) does not match subquery output count (${subCols.length}).`
      );
    }
    const effectiveCols =
      from.columnNames && from.columnNames.length > 0
        ? from.columnNames.map((c) => c.name.toLowerCase())
        : subCols.map((c) => c.toLowerCase());
    bindingKey = from.alias.toLowerCase();
    newBinding = { sourceInputAlias: null, columns: new Set(effectiveCols) };
  }

  if (localBindings.has(bindingKey)) {
    throw new ApplicationSqlValidationError(`Duplicate table alias "${bindingKey}" in FROM clause.`);
  }

  if (joinUsing) {
    if (localBindings.size === 0) {
      throw new ApplicationSqlValidationError("JOIN USING has no preceding table binding.");
    }
    for (const u of joinUsing) {
      const colLower = u.name.toLowerCase();
      const leftMatches = [...localBindings.values()].filter((b) => b.columns.has(colLower));
      if (leftMatches.length !== 1) {
        throw new ApplicationSqlValidationError(
          leftMatches.length === 0
            ? `JOIN USING references undeclared left column "${u.name}".`
            : `Ambiguous JOIN USING column "${u.name}" in left join operands.`
        );
      }
      if (!newBinding.columns.has(colLower)) {
        throw new ApplicationSqlValidationError(
          `JOIN USING references undeclared right column "${u.name}" on "${bindingKey}".`
        );
      }
      const leftMatch = leftMatches[0]!;
      if (leftMatch.sourceInputAlias) {
        state.columnsByInput.get(leftMatch.sourceInputAlias)?.add(colLower);
      }
      if (newBinding.sourceInputAlias) {
        state.columnsByInput.get(newBinding.sourceInputAlias)?.add(colLower);
      }
    }
  }

  localBindings.set(bindingKey, newBinding);

  if (from.join?.on) {
    // Validate JOIN ... ON immediately against the left prefix + newly joined
    // table so earlier joins cannot reference later FROM items (M2).
    validateExpr(from.join.on, state, cteScopes, localBindings, parentScopes);
  }
}

function analyzeSelectFromStatement(
  stmt: SelectFromStatement,
  state: AnalysisState,
  cteScopes: Map<string, Set<string>>,
  parentScopes: Array<Map<string, ColumnBinding>>
): string[] {
  if (stmt.for) {
    throw new ApplicationSqlValidationError("Row-locking SELECT ... FOR clauses are forbidden in read-only queries.");
  }

  const localBindings = new Map<string, ColumnBinding>();

  for (const from of stmt.from ?? []) {
    bindFromItem(from, state, cteScopes, localBindings, parentScopes);
  }

  if (stmt.where) {
    validateExpr(stmt.where, state, cteScopes, localBindings, parentScopes);
  }

  const projectedColumns: string[] = [];
  const outputAliasSet = new Set<string>();
  const columns = stmt.columns ?? [];
  if (columns.length === 0) {
    throw new ApplicationSqlValidationError("SELECT query must project explicit output columns.");
  }

  for (let i = 0; i < columns.length; i += 1) {
    const col = columns[i]!;
    validateExpr(col.expr, state, cteScopes, localBindings, parentScopes);
    const outName = inferSelectedColumnName(col, i);
    projectedColumns.push(outName);
    outputAliasSet.add(outName.toLowerCase());
  }

  if (Array.isArray(stmt.distinct)) {
    for (const d of stmt.distinct) {
      validateExpr(d, state, cteScopes, localBindings, parentScopes);
    }
  }

  for (const gb of stmt.groupBy ?? []) {
    validateExpr(gb, state, cteScopes, localBindings, parentScopes, { allowOutputAliases: outputAliasSet });
  }

  if (stmt.having) {
    validateExpr(stmt.having, state, cteScopes, localBindings, parentScopes, { allowOutputAliases: outputAliasSet });
  }

  for (const ob of stmt.orderBy ?? ([] as OrderByStatement[])) {
    validateExpr(ob.by, state, cteScopes, localBindings, parentScopes, { allowOutputAliases: outputAliasSet });
  }

  if (stmt.limit?.limit) {
    validateExpr(stmt.limit.limit, state, cteScopes, localBindings, parentScopes);
  }
  if (stmt.limit?.offset) {
    validateExpr(stmt.limit.offset, state, cteScopes, localBindings, parentScopes);
  }

  return projectedColumns;
}

function analyzeSelectStatement(
  stmt: SelectStatement,
  state: AnalysisState,
  cteScopes: Map<string, Set<string>>,
  parentScopes: Array<Map<string, ColumnBinding>>
): string[] {
  switch (stmt.type) {
    case "select":
      return analyzeSelectFromStatement(stmt, state, cteScopes, parentScopes);
    case "union":
    case "union all": {
      const leftCols = analyzeSelectStatement(stmt.left, state, cteScopes, parentScopes);
      analyzeSelectStatement(stmt.right, state, cteScopes, parentScopes);
      return leftCols;
    }
    case "values":
      for (const row of stmt.values) {
        for (const expr of row) {
          validateExpr(expr, state, cteScopes, new Map(), parentScopes);
        }
      }
      return stmt.values[0]?.map((_, i) => `column${i + 1}`) ?? [];
    case "with": {
      state.hasCtes = true;
      const childCtes = new Map(cteScopes);
      for (const binding of stmt.bind) {
        if (!isSelectLikeStatement(binding.statement)) {
          throw new ApplicationSqlValidationError("Only read-only SELECT/WITH queries are allowed inside CTEs.");
        }
        const cteName = binding.alias.name.toLowerCase();
        if (childCtes.has(cteName)) {
          throw new ApplicationSqlValidationError(`Duplicate CTE name "${cteName}" in WITH clause.`);
        }
        state.cteNames.add(cteName);
        const cols = analyzeSelectStatement(binding.statement, state, childCtes, parentScopes);
        childCtes.set(cteName, new Set(cols.map((c) => c.toLowerCase())));
      }
      if (!isSelectLikeStatement(stmt.in)) {
        throw new ApplicationSqlValidationError("Only read-only SELECT/WITH queries are allowed.");
      }
      return analyzeSelectStatement(stmt.in, state, childCtes, parentScopes);
    }
    case "with recursive": {
      throw new ApplicationSqlValidationError("Recursive CTEs (WITH RECURSIVE) are forbidden in governed application SQL.");
    }
  }
}

/**
 * Parses `sqlQuery` into a real SQL AST and validates read-only invariants,
 * deterministic ordering, absence of wildcards/ambient expressions, and full
 * column lineage across CTEs, joins, and subqueries against `manifest` (D-5, Phase 1B).
 */
export function analyzeApplicationSqlAst(
  sqlQuery: string,
  manifest: Pick<ApplicationManifest, "inputs" | "outputColumns">,
  /** `condition`: the query returns one value, so it needs no order and can leave inputs out. */
  options: { condition?: boolean } = {}
): ApplicationSqlAstAnalysis {
  const trimmed = sqlQuery.trim().replace(/;+\s*$/, "");
  if (!trimmed) {
    throw new ApplicationSqlValidationError("SQL query must not be empty.");
  }

  const outputNames = new Set<string>();
  for (const col of manifest.outputColumns) {
    if (outputNames.has(col.name)) {
      throw new ApplicationSqlValidationError(`Manifest outputColumns contains duplicate column "${col.name}".`);
    }
    outputNames.add(col.name);
  }

  const manifestInputsByAlias = new Map<string, Set<string>>();
  const columnsByInput = new Map<string, Set<string>>();
  for (const input of manifest.inputs) {
    const aliasLower = input.alias.toLowerCase();
    if (manifestInputsByAlias.has(aliasLower)) {
      throw new ApplicationSqlValidationError(`Manifest inputs contains duplicate alias "${input.alias}".`);
    }
    manifestInputsByAlias.set(aliasLower, new Set(input.requiredColumns.map((c) => c.toLowerCase())));
    columnsByInput.set(aliasLower, new Set<string>());
  }

  let statements: Statement[];
  try {
    statements = parse(trimmed);
  } catch (error) {
    throw new ApplicationSqlValidationError(
      error instanceof Error
        ? `SQL syntax error: ${error.message.split("\n")[0]}`
        : "SQL query could not be parsed."
    );
  }

  if (statements.length !== 1) {
    throw new ApplicationSqlValidationError(
      statements.length === 0 ? "SQL query must not be empty." : "Multiple SQL statements are not allowed."
    );
  }

  const root = statements[0]!;
  if (root.type === "with recursive") {
    throw new ApplicationSqlValidationError("Recursive CTEs (WITH RECURSIVE) are forbidden in governed application SQL.");
  }
  if (!isSelectLikeStatement(root) || root.type === "values") {
    throw new ApplicationSqlValidationError("Only read-only SELECT/WITH queries are allowed.");
  }

  // A condition decides if a report and its email happen, so it must not read an arbitrary row.
  if (options.condition && hasUnorderedLimit(root)) {
    throw new ApplicationSqlValidationError("LIMIT and OFFSET need an ORDER BY in the same SELECT.");
  }
  if (!options.condition && !hasTopLevelOrderBy(root)) {
    throw new ApplicationSqlValidationError("Query must include a top-level ORDER BY clause for deterministic results.");
  }

  const state: AnalysisState = {
    manifestInputsByAlias,
    inputsUsed: new Set<string>(),
    columnsByInput,
    cteNames: new Set<string>(),
    hasJoins: false,
    hasCtes: false,
    hasSubqueries: false
  };

  const projectedColumns = analyzeSelectStatement(root, state, new Map(), []);

  if (projectedColumns.length !== manifest.outputColumns.length) {
    throw new ApplicationSqlValidationError(
      `Projected column count (${projectedColumns.length}) does not match manifest outputColumns (${manifest.outputColumns.length}).`
    );
  }
  for (let i = 0; i < manifest.outputColumns.length; i += 1) {
    const expected = manifest.outputColumns[i]!.name;
    const actual = projectedColumns[i]!;
    if (actual !== expected) {
      throw new ApplicationSqlValidationError(
        `Projected column ${i + 1} ("${actual}") does not match manifest outputColumns["${expected}"].`
      );
    }
  }

  for (const input of options.condition ? [] : manifest.inputs) {
    if (!state.inputsUsed.has(input.alias.toLowerCase())) {
      throw new ApplicationSqlValidationError(`Query must reference declared input alias "${input.alias}".`);
    }
  }

  return {
    readOnly: true,
    ordered: !options.condition,
    deterministic: true,
    hasJoins: state.hasJoins,
    hasCtes: state.hasCtes,
    hasSubqueries: state.hasSubqueries,
    inputsUsed: [...state.inputsUsed].sort(),
    columnsByInput: Object.fromEntries(
      [...state.columnsByInput.entries()].map(([alias, cols]) => [alias, [...cols].sort()])
    ),
    cteNames: [...state.cteNames].sort(),
    projectedColumns
  };
}

/**
 * Validates that `sqlQuery` is a single deterministic read-only query over the
 * manifest inputs, with an outer ORDER BY clause for stable row ordering (D-5).
 */
export function validateSqlForApplication(sqlQuery: string, manifest: ApplicationManifest): void {
  analyzeApplicationSqlAst(sqlQuery, manifest);
  if (manifest.eventCondition) {
    try {
      analyzeApplicationSqlAst(
        manifest.eventCondition.sqlQuery,
        { inputs: manifest.inputs, outputColumns: [{ name: APPLICATION_EVENT_CONDITION_COLUMN, type: "boolean" }] },
        { condition: true }
      );
    } catch (error) {
      if (!(error instanceof ApplicationSqlValidationError)) throw error;
      throw new ApplicationSqlValidationError(`Event condition: ${error.message}`);
    }
  }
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

/**
 * Verifies a release's SHA-256 revision hash and deployed engine/template
 * version compatibility before production or regression test execution (D-3, H5).
 */
export function verifyReleaseRuntimeAndHash(
  release: {
    sqlQuery: string;
    manifest: ApplicationManifest;
    metricDefinition: string;
    mandateVersion: number;
    engineVersion: string;
    templateVersion: string;
    revisionHash: string;
  },
  executor: {
    engineVersion: string;
    templateVersion: string;
    getRuntimeDescriptor?: (executorKind?: ApplicationManifest["executor"]) => {
      engineVersion: string;
      templateVersion: string;
    };
  }
): { ok: true } | { ok: false; reason: string } {
  const runtime = executor.getRuntimeDescriptor
    ? executor.getRuntimeDescriptor(release.manifest.executor)
    : executor;
  const recomputedHash = computeReleaseHash({
    sqlQuery: release.sqlQuery,
    manifest: release.manifest,
    metricDefinition: release.metricDefinition,
    mandateVersion: release.mandateVersion,
    engineVersion: release.engineVersion,
    templateVersion: release.templateVersion
  });
  if (
    recomputedHash !== release.revisionHash ||
    release.engineVersion !== runtime.engineVersion ||
    release.templateVersion !== runtime.templateVersion
  ) {
    return {
      ok: false,
      reason: "Approved release digest or runtime version does not match the deployed executor."
    };
  }
  return { ok: true };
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

  // A condition only limits data-event runs, so a new one on a release without
  // one narrows it. A changed or removed condition can start more runs.
  const currentCondition = current.manifest.eventCondition?.sqlQuery.trim();
  if (currentCondition !== undefined && candidate.manifest.eventCondition?.sqlQuery.trim() !== currentCondition) return true;

  // Any difference in an external action needs a new review.
  const currentActionSpecs = new Set((current.manifest.actions ?? []).map((action) => JSON.stringify(canonicalizeJsonValue(action))));
  for (const action of candidate.manifest.actions ?? []) {
    if (!currentActionSpecs.has(JSON.stringify(canonicalizeJsonValue(action)))) return true;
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
      return typeof value === "string" && validTimestamp(value);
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
