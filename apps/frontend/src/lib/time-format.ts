/**
 * Shared timestamp formatters. Two date+time display families exist on
 * purpose: `formatTimestamp` renders in the viewer's locale (admin tables,
 * session detail), while `formatMediumDateTime` renders a fixed en-US
 * medium/short stamp (integration-connection and scheduled-job status lines).
 * `formatRelativeTime` renders the distance from now.
 */

/**
 * Locale-aware absolute timestamp. Returns `fallback` for nullish input and
 * the raw string for an unparseable date, so a malformed API response never
 * renders "Invalid Date".
 */
export function formatTimestamp(iso: string | null | undefined, fallback = "—"): string {
  if (!iso) return fallback;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

/**
 * Fixed en-US "May 9, 2026, 2:35 PM"-style stamp. Same null/invalid handling
 * as `formatTimestamp`, but the caller supplies the fallback copy (e.g.
 * "Not available", "Not scheduled yet").
 */
export function formatMediumDateTime(iso: string | null | undefined, fallback: string): string {
  if (!iso) return fallback;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short"
  }).format(date);
}

/**
 * A short distance from now ("30m ago", "5h from now"), or the locale date
 * from 24 hours. Returns an em dash for null, and the raw string for an
 * unparseable date.
 */
export function formatRelativeTime(iso: string | null, now: number = Date.now()): string {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const deltaMs = now - t;
  const absSec = Math.abs(deltaMs) / 1000;
  const direction = deltaMs >= 0 ? "ago" : "from now";
  if (absSec < 30) return "just now";
  if (absSec < 60) return `${Math.round(absSec)}s ${direction}`;
  if (absSec < 3600) return `${Math.round(absSec / 60)}m ${direction}`;
  if (absSec < 86_400) return `${Math.round(absSec / 3600)}h ${direction}`;
  // ≥24h — locale absolute date is more useful than "32h ago".
  try {
    return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  } catch {
    return iso;
  }
}
