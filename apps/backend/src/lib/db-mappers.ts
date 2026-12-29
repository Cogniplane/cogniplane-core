/**
 * Row-mapper coercion helpers shared by the store layer. Postgres returns
 * timestamps as driver-dependent values. The stores convert them to ISO
 * strings here, so the date parsing stays the same in every store.
 */

/**
 * SQL that formats the timestamp expression as UTC ISO text with six fraction
 * digits. A JS Date keeps only milliseconds. Paging cursors and exact bounds
 * use this text instead of a Date.
 */
export function utcMicrosText(expression: string): string {
  return `to_char(${expression} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

const UTC_MICROS_TEXT = /^[1-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/**
 * True for text in the format of `utcMicrosText` that names a real time. A
 * paging cursor is client input that goes into `$n::timestamptz`: a value that
 * `Date.parse` accepts and PostgreSQL refuses (`"1"`, 31 February) would fail
 * the query with a 500. `Date` rolls such a day or hour 24 over, so the check
 * compares the parsed time with the text.
 */
export function isUtcMicrosText(value: unknown): value is string {
  if (typeof value !== "string" || !UTC_MICROS_TEXT.test(value)) return false;
  const millis = Date.parse(value);
  return !Number.isNaN(millis) && new Date(millis).toISOString().slice(0, 19) === value.slice(0, 19);
}

export function isoTimestamp(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" || typeof value === "number") {
    return new Date(value).toISOString();
  }
  throw new TypeError("Expected a Date, timestamp string, or epoch milliseconds");
}

export function isoTimestampOrNull(value: unknown): string | null {
  return value == null ? null : isoTimestamp(value);
}

export function toStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

export function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}
