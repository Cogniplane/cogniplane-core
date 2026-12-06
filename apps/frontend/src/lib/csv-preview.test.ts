import { test, expect } from "vitest";

import { TEXT_PREVIEW_MAX_BYTES } from "./artifact-preview";
import {
  CSV_PREVIEW_MAX_COLUMNS,
  CSV_PREVIEW_MAX_ROWS,
  detectCsvDelimiter,
  parseCsvPreview
} from "./csv-preview.js";

test("parseCsvPreview handles basic CSV", () => {
  const csv = "a,b,c\n1,2,3\n4,5,6\n";
  const result = parseCsvPreview(csv);
  expect(result.header).toEqual(["a", "b", "c"]);
  expect(result.rows).toEqual([["1", "2", "3"], ["4", "5", "6"]]);
  expect(result.totalRowsSeen).toBe(2);
  expect(result.truncated).toBe(false);
});

test("parseCsvPreview handles quoted fields with embedded commas and newlines", () => {
  const csv = 'name,note\n"Smith, John","hello\nworld"\n"O\'Brien","x,y"\n';
  const result = parseCsvPreview(csv);
  expect(result.header).toEqual(["name", "note"]);
  expect(result.rows).toEqual([
        ["Smith, John", "hello\nworld"],
        ["O'Brien", "x,y"]
      ]);
});

test("parseCsvPreview handles escaped quotes", () => {
  const csv = 'a\n"she said ""hi"""\n';
  const result = parseCsvPreview(csv);
  expect(result.rows).toEqual([['she said "hi"']]);
});

test("parseCsvPreview truncates at maxRows and reports totals", () => {
  const lines = ["h1,h2"];
  for (let i = 0; i < 250; i++) lines.push(`${i},x`);
  const csv = lines.join("\n") + "\n";
  const result = parseCsvPreview(csv, { maxRows: 100 });
  expect(result.rows.length).toBe(100);
  expect(result.truncated).toBe(true);
  expect(result.totalRowsSeen).toBe(250);
});

test("parseCsvPreview handles files without trailing newline", () => {
  const result = parseCsvPreview("a,b\n1,2");
  expect(result.rows).toEqual([["1", "2"]]);
  expect(result.totalRowsSeen).toBe(1);
});

test("parseCsvPreview tolerates CRLF line endings", () => {
  const result = parseCsvPreview("a,b\r\n1,2\r\n3,4\r\n");
  expect(result.rows).toEqual([["1", "2"], ["3", "4"]]);
});

test("parseCsvPreview keeps a CRLF and a delimiter that are in a quoted field", () => {
  const result = parseCsvPreview('id,note\r\n1,"line one\r\nline two; a, b"\r\n2,plain\r\n');
  expect(result.rows).toEqual([["1", "line one\r\nline two; a, b"], ["2", "plain"]]);
  expect(result.totalRowsSeen).toBe(2);
  expect(result.unterminatedQuote).toBe(false);
});

test("parseCsvPreview tolerates CR line endings", () => {
  const result = parseCsvPreview("a,b\r1,2\r3,4");
  expect(result.header).toEqual(["a", "b"]);
  expect(result.rows).toEqual([["1", "2"], ["3", "4"]]);
});

test.each([
  ["a comma", "name,score\nana,3\n", ","],
  ["a semicolon", "name;score\nana;3\n", ";"],
  ["a tab", "name\tscore\nana\t3\n", "\t"]
])("parseCsvPreview finds %s as the delimiter", (_label, csv, delimiter) => {
  const result = parseCsvPreview(csv);
  expect(result.delimiter).toBe(delimiter);
  expect(result.header).toEqual(["name", "score"]);
  expect(result.rows).toEqual([["ana", "3"]]);
});

test("detectCsvDelimiter prefers the delimiter that divides each record the same way", () => {
  // Decimal commas: the comma divides only some records.
  expect(detectCsvDelimiter("item;price\ntea;1,5\ncoffee;2\n")).toBe(";");
  // Free text with semicolons in a comma file.
  expect(detectCsvDelimiter("id,note\n1,first; second\n2,third\n")).toBe(",");
  // A delimiter in a quoted header cell does not count.
  expect(detectCsvDelimiter('"last, first"\tage\n"Doe, Ana"\t41\n')).toBe("\t");
  // A tie: each delimiter divides each record into two cells. The comma is
  // more often data, so the tab or the semicolon wins.
  expect(detectCsvDelimiter("Name, first\tAge\nDoe, Ana\t41\n")).toBe("\t");
  expect(detectCsvDelimiter("name;price, EUR\na;1,5\nb;2,0\n")).toBe(";");
  expect(detectCsvDelimiter("a;b\tc\n1;2\t3\n")).toBe("\t");
  // No tie: the delimiter that gives more cells wins.
  expect(detectCsvDelimiter("a,b,c;d\n1,2,3;4\n")).toBe(",");
  // No delimiter at all: one column, and the default.
  expect(detectCsvDelimiter("name\nana\n")).toBe(",");
  expect(detectCsvDelimiter("")).toBe(",");
});

test("parseCsvPreview uses a delimiter that the caller gives", () => {
  const result = parseCsvPreview("a,b;c\n1,2;3\n", { delimiter: ";" });
  expect(result.header).toEqual(["a,b", "c"]);
  expect(result.rows).toEqual([["1,2", "3"]]);
});

test("parseCsvPreview reads a quote as data when it does not start the field", () => {
  const result = parseCsvPreview('size,note\n5" nails,"quoted" tail\n');
  // The first quote is in the middle of a field. The comma after it still ends the field.
  expect(result.rows).toEqual([['5" nails', "quoted tail"]]);
  expect(result.unterminatedQuote).toBe(false);
});

test("parseCsvPreview reports a quoted field that has no closing quote", () => {
  const result = parseCsvPreview('a,b\n1,"open\n2,3\n4,5\n');
  expect(result.unterminatedQuote).toBe(true);
  // The open field takes the remaining text, as one row.
  expect(result.rows).toEqual([["1", "open\n2,3\n4,5\n"]]);
  expect(result.totalRowsSeen).toBe(1);
});

test("parseCsvPreview reports uneven rows and the widest record", () => {
  const result = parseCsvPreview("a,b\n1\n1,2,3\n");
  expect(result.header).toEqual(["a", "b"]);
  expect(result.rows).toEqual([["1"], ["1", "2", "3"]]);
  expect(result.unevenRows).toBe(true);
  expect(result.columnCount).toBe(3);

  expect(parseCsvPreview("a,b\n1,2\n").unevenRows).toBe(false);
});

test("parseCsvPreview does not report uneven rows when the column limit hides the difference", () => {
  const cells = (count: number) => Array.from({ length: count }, (_, i) => `c${i}`).join(",");
  const result = parseCsvPreview(`${cells(60)}\n${cells(70)}\n`);
  // Each record shows the same 50 cells, so the table has no empty cell to explain.
  expect(result.unevenRows).toBe(false);
  expect(result.columnCount).toBe(70);

  // A record that is shorter than the limit still leaves empty cells.
  expect(parseCsvPreview(`${cells(60)}\n${cells(3)}\n`).unevenRows).toBe(true);
});

test.each([
  ["no characters", ""],
  ["only line breaks", "\n\r\n\n"],
  ["only a byte order mark", "﻿"]
])("parseCsvPreview gives an empty table for a file with %s", (_label, csv) => {
  const result = parseCsvPreview(csv);
  expect(result).toMatchObject({
    header: [], rows: [], totalRowsSeen: 0, truncated: false, columnCount: 0,
    unevenRows: false, unterminatedQuote: false
  });
});

test("parseCsvPreview gives a header and no rows for a file with one record", () => {
  const result = parseCsvPreview("name,score\n");
  expect(result.header).toEqual(["name", "score"]);
  expect(result.rows).toEqual([]);
  expect(result.totalRowsSeen).toBe(0);
});

test("parseCsvPreview does not read a line with no characters as a record", () => {
  const result = parseCsvPreview("\na,b\n\n1,2\n\r\n,\n\n", { maxRows: 1 });
  expect(result.header).toEqual(["a", "b"]);
  expect(result.rows).toEqual([["1", "2"]]);
  // The line of one delimiter is a row of two empty cells. The empty lines are not rows.
  expect(result.totalRowsSeen).toBe(2);
  expect(result.truncated).toBe(true);
});

test("parseCsvPreview removes a byte order mark from the first header cell", () => {
  expect(parseCsvPreview("﻿name,score\nana,3\n").header).toEqual(["name", "score"]);
});

test("parseCsvPreview counts a row with a quoted line break as one row after the row limit", () => {
  const csv = 'id,note\n1,a\n2,"b\nstill b"\n3,"c\n\nstill c"\n';
  const result = parseCsvPreview(csv, { maxRows: 1 });
  expect(result.rows).toEqual([["1", "a"]]);
  expect(result.totalRowsSeen).toBe(3);
  expect(result.truncated).toBe(true);
});

test("parseCsvPreview cuts the columns at the column limit and reports the full count", () => {
  const wide = Array.from({ length: 120 }, (_, i) => `c${i}`).join(",");
  const result = parseCsvPreview(`${wide}\n${wide}\n`);
  expect(result.header.length).toBe(CSV_PREVIEW_MAX_COLUMNS);
  expect(result.rows[0]!.length).toBe(CSV_PREVIEW_MAX_COLUMNS);
  expect(result.header[CSV_PREVIEW_MAX_COLUMNS - 1]).toBe(`c${CSV_PREVIEW_MAX_COLUMNS - 1}`);
  expect(result.columnCount).toBe(120);
  expect(result.unevenRows).toBe(false);
});

test("parseCsvPreview holds a line of delimiters as large as the byte limit", () => {
  const result = parseCsvPreview(",".repeat(TEXT_PREVIEW_MAX_BYTES));
  expect(result.header.length).toBe(CSV_PREVIEW_MAX_COLUMNS);
  expect(result.columnCount).toBe(TEXT_PREVIEW_MAX_BYTES + 1);
});

test("parseCsvPreview shows a part of a file that is in the byte limit and over the row limit", () => {
  const lines = ["id,value"];
  for (let i = 0; i < CSV_PREVIEW_MAX_ROWS + 50; i++) lines.push(`${i},x`);
  const csv = lines.join("\n");
  expect(new TextEncoder().encode(csv).byteLength).toBeLessThan(TEXT_PREVIEW_MAX_BYTES);

  const result = parseCsvPreview(csv);
  expect(result.rows.length).toBe(CSV_PREVIEW_MAX_ROWS);
  expect(result.rows.at(-1)).toEqual([String(CSV_PREVIEW_MAX_ROWS - 1), "x"]);
  expect(result.totalRowsSeen).toBe(CSV_PREVIEW_MAX_ROWS + 50);
  expect(result.truncated).toBe(true);

  // A file with exactly the row limit is complete.
  const exact = parseCsvPreview(lines.slice(0, CSV_PREVIEW_MAX_ROWS + 1).join("\n"));
  expect(exact.rows.length).toBe(CSV_PREVIEW_MAX_ROWS);
  expect(exact.truncated).toBe(false);
});
