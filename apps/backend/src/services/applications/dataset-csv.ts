import type { DatasetColumn } from "@cogniplane/shared-types";

import { validTimestamp } from "./input-contract.js";

export class CsvValidationError extends Error {
  readonly code = "invalid_csv_dataset" as const;
}

/** Escapes one RFC-4180 CSV field. */
export function escapeCsvField(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/** Parses RFC-4180 CSV text into header + data rows without external deps. */
export function parseCsvRecords(
  csvText: string,
  options?: { allowEmpty?: boolean }
): { headers: string[]; rows: string[][] } {
  const input = csvText.replace(/^\uFEFF/, "");
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  // Copy runs of ordinary text together. Only quotes and delimiters change the parser state.
  const boundary = /[,"\r\n]/g;
  let start = 0;
  while (boundary.test(input)) {
    const index = boundary.lastIndex - 1;
    field += input.slice(start, index);
    const ch = input[index]!;
    if (ch === '"') {
      start = index + 1;
      for (;;) {
        const quote = input.indexOf('"', start);
        if (quote < 0) throw new CsvValidationError("Unterminated quoted field in CSV.");
        field += input.slice(start, quote);
        start = quote + 1;
        if (input[start] !== '"') break;
        field += '"';
        start += 1;
      }
    } else {
      row.push(field);
      field = "";
      start = index + 1;
      if (ch !== ",") {
        if (ch === "\r" && input[start] === "\n") start += 1;
        records.push(row);
        row = [];
      }
    }
    boundary.lastIndex = start;
  }
  field += input.slice(start);
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    records.push(row);
  }
  const nonEmpty = records.filter((r) => !(r.length === 1 && r[0] === ""));
  if (nonEmpty.length === 0) {
    throw new CsvValidationError("CSV file is empty.");
  }
  const headers = nonEmpty[0]!.map((h) => h.trim());
  if (headers.length === 0 || headers.some((h) => !h)) {
    throw new CsvValidationError("CSV header row contains an empty column name.");
  }
  // DuckDB folds ASCII identifiers and silently renames duplicate headers.
  // A duplicate could bind an approved column to another column's values.
  const identifiers = headers.map((name) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase()));
  if (new Set(identifiers).size !== headers.length) {
    throw new CsvValidationError("CSV header row contains duplicate column names.");
  }
  const dataRows = nonEmpty.slice(1);
  if (dataRows.length === 0 && !options?.allowEmpty) {
    throw new CsvValidationError("CSV dataset must contain at least one data row.");
  }
  for (let i = 0; i < dataRows.length; i += 1) {
    if (dataRows[i]!.length !== headers.length) {
      throw new CsvValidationError(`CSV row ${i + 2} has ${dataRows[i]!.length} columns, expected ${headers.length}.`);
    }
  }
  return { headers, rows: dataRows };
}

// DuckDB requires seconds when a timestamp includes a zone.
function validCsvTimestamp(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?)?$/.test(value)
    && validTimestamp(value);
}

function inferColumnType(values: string[]): DatasetColumn["type"] {
  const nonBlank = values.map((v) => v.trim()).filter((v) => v.length > 0);
  if (nonBlank.length === 0) return "text";
  if (nonBlank.every((v) => /^(true|false)$/i.test(v))) return "boolean";
  // Preserve leading-zero numeric identifiers like "001" as text rather than integers (M2).
  if (nonBlank.some((v) => /^-?0\d+$/.test(v))) return "text";
  if (nonBlank.every((v) => /^-?\d+$/.test(v))) return "integer";
  if (nonBlank.every((v) => /^-?\d+(\.\d+)?$/.test(v))) return "number";
  if (nonBlank.every(validCsvTimestamp)) {
    return "timestamp";
  }
  return "text";
}

export function validateInputCsvContent(
  csvBuffer: Buffer,
  contract: {
    requiredNonNullColumns?: string[];
    columnTypes?: Record<string, DatasetColumn["type"]>;
    allowEmpty?: boolean;
  }
): void {
  const { headers, rows } = parseCsvRecords(csvBuffer.toString("utf8"), { allowEmpty: contract.allowEmpty });
  const headerIdx = new Map(headers.map((h, i) => [h, i]));
  const nonNullCols = contract.requiredNonNullColumns ?? [];
  for (const col of nonNullCols) {
    const idx = headerIdx.get(col);
    if (idx === undefined) {
      throw new CsvValidationError(`Required non-null column "${col}" is missing.`);
    }
    for (let r = 0; r < rows.length; r += 1) {
      const val = (rows[r]![idx] ?? "").trim();
      if (val.length === 0) {
        throw new CsvValidationError(`Row ${r + 2} has blank required value for column "${col}".`);
      }
    }
  }
  const colTypes = contract.columnTypes ?? {};
  for (const [col, expectedType] of Object.entries(colTypes)) {
    const idx = headerIdx.get(col);
    if (idx === undefined) continue;
    for (let r = 0; r < rows.length; r += 1) {
      const cell = rows[r]![idx] ?? "";
      if (cell === "") continue;
      const val = cell.trim();
      if (expectedType === "integer" && !/^-?\d+$/.test(val)) {
        throw new CsvValidationError(`Row ${r + 2} column "${col}" is not a valid integer.`);
      }
      if (expectedType === "number" && !/^-?\d+(\.\d+)?$/.test(val)) {
        throw new CsvValidationError(`Row ${r + 2} column "${col}" is not a valid number.`);
      }
      if (expectedType === "boolean" && !/^(true|false)$/i.test(val)) {
        throw new CsvValidationError(`Row ${r + 2} column "${col}" is not a valid boolean.`);
      }
      if (
        expectedType === "timestamp" &&
        !validCsvTimestamp(val)
      ) {
        throw new CsvValidationError(`Row ${r + 2} column "${col}" is not a valid timestamp.`);
      }
    }
  }
}

export function inspectCsvBuffer(
  buffer: Buffer,
  options?: { allowEmpty?: boolean }
): {
  schema: DatasetColumn[];
  rowCount: number;
} {
  const { headers, rows } = parseCsvRecords(buffer.toString("utf8"), options);
  // A sliced column name can retain the entire CSV after the rows are gone.
  // Copy only the headers that will outlive this inspection.
  const schema: DatasetColumn[] = structuredClone(headers).map((name, idx) => ({
    name,
    type: rows.length > 0 ? inferColumnType(rows.map((r) => r[idx] ?? "")) : "text"
  }));
  return { schema, rowCount: rows.length };
}
