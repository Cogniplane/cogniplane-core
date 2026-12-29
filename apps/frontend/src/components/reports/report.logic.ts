import type { PublishedResult } from "@cogniplane/shared-types";

type Field = PublishedResult["fields"][number];
const dates = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const number = new Intl.NumberFormat("en-CA", { maximumSignificantDigits: 15 });
const integer = new Intl.NumberFormat("en-CA");

export function displayNumber(value: number) {
  return (Number.isInteger(value) ? integer : number).format(value);
}

// Only collapse UTC midnight to a date. Preserve all other times and offsets.
function periodDate(value: Field["value"]) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:[T ]00:00:00(?:\.0+)?(?:Z|[+-]00:?00))?$/.test(value)) return null;
  const day = value.slice(0, 10);
  const parsed = new Date(day);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(day) ? parsed : null;
}

export function displayField(field: Field) {
  if (field.value === null) return "No value";
  if (typeof field.value === "boolean") return field.value ? "Yes" : "No";
  if (typeof field.value === "number") return displayNumber(field.value);
  const day = periodDate(field.value);
  if (day) return dates.format(day);
  return field.value;
}

export function reportTime(value: string, timezone: string) {
  try {
    return (
      new Intl.DateTimeFormat("en-GB", {
        day: "numeric",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        timeZone: timezone
      }).format(new Date(value)) +
      " " +
      timezone
    );
  } catch {
    return value;
  }
}

// Preserve arbitrary date fields as labelled values. Only combine a pair
// explicitly approved as the bounds of the reporting period.
export function summary(result: PublishedResult) {
  const [start, end] = result.fields;
  const from = periodDate(start?.value ?? null),
    through = periodDate(end?.value ?? null);
  if (
    start?.type === "timestamp" &&
    end?.type === "timestamp" &&
    /^(week|period) start$/i.test(start.label) &&
    end.label.toLowerCase() === start.label.toLowerCase().replace("start", "end") &&
    from &&
    through &&
    from <= through
  ) {
    return { period: dates.formatRange(from, through), fields: result.fields.slice(2) };
  }
  return { period: "Published " + dates.format(new Date(result.publishedAt)), fields: result.fields };
}

// Multiple publications may correct the same period. Keep each link distinct.
export function periodLabels(periods: PublishedResult[]) {
  const labels = periods.map((result) => summary(result).period);
  const counts = new Map<string, number>();
  return labels.map((label, i) => {
    if (labels.indexOf(label) === i && labels.lastIndexOf(label) === i) return label;
    const position = (counts.get(label) ?? 0) + 1;
    counts.set(label, position);
    return label + " · " + position;
  });
}

export function series(periods: PublishedResult[], selected: PublishedResult) {
  const { fields } = summary(selected);
  if (fields.length !== 1 || typeof fields[0]?.value !== "number") return [];
  const index = periods.indexOf(selected);
  const start = Math.max(0, Math.min(index - 3, periods.length - 8));
  const matching = periods.slice(start, start + 8).reverse();
  const points = [];
  const seen = new Set<string>();
  for (const result of matching) {
    const { period, fields: values } = summary(result);
    const value = values[0];
    if (
      seen.has(period) ||
      result.classification !== selected.classification ||
      result.title !== selected.title ||
      result.definition !== selected.definition ||
      values.length !== 1 ||
      !value ||
      value.label !== fields[0].label ||
      value.type !== fields[0].type ||
      typeof value.value !== "number"
    )
      return [];
    seen.add(period);
    points.push({
      period,
      label: value.label,
      value: value.value,
      formatted: displayField(value),
      id: result.publicationId
    });
  }
  return points;
}
