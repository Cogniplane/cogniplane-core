import { describe, expect, test } from "vitest";

import { isoTimestamp, isoTimestampOrNull, isUtcMicrosText } from "./db-mappers.js";

describe("isUtcMicrosText", () => {
  test.each(["2026-06-10T12:00:00.000000Z", "2026-02-28T23:59:59.999999Z", "2028-02-29T00:00:00.123456Z", "9999-12-31T23:59:59.999999Z"])(
    "accepts %s",
    (value) => {
      expect(isUtcMicrosText(value)).toBe(true);
    }
  );

  // Date.parse accepts each of these strings. PostgreSQL refuses them as
  // timestamptz, or the format is not the one of utcMicrosText.
  test.each([
    ["a number as text", "1"],
    ["a date in words", "May 5"],
    ["milliseconds only", "2026-06-10T12:00:00.000Z"],
    ["no fraction", "2026-06-10T12:00:00Z"],
    ["an offset instead of Z", "2026-06-10T12:00:00.000000+00:00"],
    ["31 February", "2026-02-31T00:00:00.000000Z"],
    ["29 February of a common year", "2026-02-29T00:00:00.000000Z"],
    ["hour 24", "2026-06-10T24:00:00.000000Z"],
    ["year zero", "0000-01-01T00:00:00.000000Z"],
    ["text after the time", "2026-06-10T12:00:00.000000Z; DROP TABLE messages"]
  ])("refuses %s", (_label, value) => {
    expect(isUtcMicrosText(value)).toBe(false);
  });

  test.each([null, undefined, 1767261600123, new Date("2026-06-10T12:00:00Z")])("refuses a value that is not text: %s", (value) => {
    expect(isUtcMicrosText(value)).toBe(false);
  });
});

describe("isoTimestamp", () => {
  test("normalizes a date string to ISO", () => {
    expect(isoTimestamp("2026-06-10T12:00:00Z")).toBe("2026-06-10T12:00:00.000Z");
  });

  test("accepts Date objects (pg driver may return them)", () => {
    expect(isoTimestamp(new Date("2026-06-10T12:00:00.789Z"))).toBe("2026-06-10T12:00:00.789Z");
  });

  test.each([{}, true, null, undefined, "not-a-date", new Date(NaN)])("rejects invalid timestamp %s", (value) => {
    expect(() => isoTimestamp(value)).toThrow();
  });
});

describe("isoTimestampOrNull", () => {
  test("null and undefined map to null", () => {
    expect(isoTimestampOrNull(null)).toBeNull();
    expect(isoTimestampOrNull(undefined)).toBeNull();
  });

  test("present values are normalized to ISO", () => {
    expect(isoTimestampOrNull("2026-06-10T12:00:00Z")).toBe("2026-06-10T12:00:00.000Z");
  });

  test("preserves epoch zero and fractional seconds", () => {
    expect(isoTimestampOrNull(0)).toBe("1970-01-01T00:00:00.000Z");
    expect(isoTimestampOrNull(new Date("2026-06-10T12:00:00.789Z"))).toBe("2026-06-10T12:00:00.789Z");
    expect(() => isoTimestampOrNull("")).toThrow();
  });
});
