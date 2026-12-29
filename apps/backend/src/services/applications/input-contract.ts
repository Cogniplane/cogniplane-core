import type { ApplicationManifest, DatasetColumn } from "@cogniplane/shared-types";

// Date.parse rolls e.g. 29 February to 1 March in a non-leap year.
// Check the calendar day separately so a timezone offset may cross midnight.
export function validTimestamp(value: string): boolean {
  const day = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(value))) return false;
  const parsed = new Date(day);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(day);
}

// DuckDB resolves identifiers without regard to case. Both synthetic
// and live inputs must have the exact names recorded in the release.
export function hasRequiredColumns(spec: ApplicationManifest["inputs"][number], schema: DatasetColumn[]) {
  const names = new Set(schema.map((column) => column.name));
  return spec.requiredColumns.every((name) => names.has(name));
}

export function inputTypes(spec: ApplicationManifest["inputs"][number], schema: DatasetColumn[]) {
  const types = new Map(schema.map((c) => [c.name, c.type]));
  return Object.fromEntries(
    spec.requiredColumns.map((name) => [name, spec.columnTypes?.[name] ?? types.get(name) ?? "text"])
  );
}

export function freshnessLimit(release?: number | null, source?: number | null) {
  const limits = [release, source].filter((v): v is number => typeof v === "number" && v > 0);
  return limits.length ? Math.min(...limits) : null;
}
