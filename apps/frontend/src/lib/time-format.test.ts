import { describe, expect, test } from "vitest";

import { withUtcDateLocale } from "../test-helpers/date-locale";

import { formatMediumDateTime, formatRelativeTime, formatTimestamp } from "./time-format";

withUtcDateLocale();

describe("formatTimestamp", () => {
  test("nullish returns em dash", () => {
    expect(formatTimestamp(null)).toBe("—");
    expect(formatTimestamp(undefined)).toBe("—");
    expect(formatTimestamp("")).toBe("—");
  });

  test("custom fallback is used for nullish input", () => {
    expect(formatTimestamp(null, "never")).toBe("never");
  });

  test("invalid date returns input verbatim", () => {
    expect(formatTimestamp("not-a-date")).toBe("not-a-date");
  });

  test("valid ISO renders its calendar date and time", () => {
    const out = formatTimestamp("2026-04-30T12:00:00Z");
    expect(out).toBe("4/30/2026, 12:00:00 PM");
  });
});

describe("formatMediumDateTime", () => {
  test("nullish returns the provided fallback", () => {
    expect(formatMediumDateTime(null, "Not available")).toBe("Not available");
    expect(formatMediumDateTime(undefined, "Not scheduled yet")).toBe("Not scheduled yet");
  });

  test("invalid date returns input verbatim", () => {
    expect(formatMediumDateTime("garbage", "x")).toBe("garbage");
  });

  test("valid ISO renders the fixed en-US medium/short format", () => {
    const out = formatMediumDateTime("2026-04-30T12:00:00Z", "x");
    expect(out).toBe("Apr 30, 2026, 12:00 PM");
  });
});

describe("formatRelativeTime", () => {
  test("<30s shows 'just now'", () => {
    const now = Date.parse("2026-04-30T12:00:00Z");
    expect(formatRelativeTime("2026-04-30T11:59:55Z", now)).toBe("just now");
  });

  test("<60s shows seconds-ago", () => {
    const now = Date.parse("2026-04-30T12:01:00Z");
    // 45s ago.
    expect(formatRelativeTime("2026-04-30T12:00:15Z", now)).toBe("45s ago");
  });

  test("<1h shows minutes-ago", () => {
    const now = Date.parse("2026-04-30T12:00:00Z");
    expect(formatRelativeTime("2026-04-30T11:30:00Z", now)).toBe("30m ago");
  });

  test("<24h shows hours-ago", () => {
    const now = Date.parse("2026-04-30T12:00:00Z");
    expect(formatRelativeTime("2026-04-30T07:00:00Z", now)).toBe("5h ago");
  });

  test("≥24h falls back to a locale date", () => {
    const now = Date.parse("2026-04-30T12:00:00Z");
    expect(formatRelativeTime("2026-04-27T12:00:00Z", now)).toBe("Apr 27");
  });

  test("future timestamp uses 'from now'", () => {
    const now = Date.parse("2026-04-30T12:00:00Z");
    expect(formatRelativeTime("2026-04-30T12:30:00Z", now)).toBe("30m from now");
  });

  test("nullish returns em dash", () => {
    expect(formatRelativeTime(null)).toBe("—");
  });

  test("invalid input returns input verbatim", () => {
    expect(formatRelativeTime("not-a-date")).toBe("not-a-date");
  });
});
