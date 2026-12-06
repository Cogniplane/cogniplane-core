// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { CsvTablePreview } from "./csv-table-preview";
import { CSV_PREVIEW_MAX_COLUMNS, CSV_PREVIEW_MAX_ROWS } from "../lib/csv-preview";

// The real code block pulls in a syntax highlighter; a stub shows what it receives.
vi.mock("next/dynamic", () => ({
  default: () => (props: { language: string; code: string }) => <pre data-language={props.language}>{props.code}</pre>
}));

afterEach(cleanup);

const delimiterSelect = () => screen.getByLabelText<HTMLSelectElement>("Delimiter");
const headers = () => screen.getAllByRole("columnheader").map((cell) => cell.textContent);
const bodyRows = () =>
  screen.getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("cell").map((cell) => cell.textContent));

it("shows the first record as the header and the other records as rows", () => {
  render(<CsvTablePreview name="people.csv"
    content={'name,note\n"Smith, John","said ""hi""\nthen left"\nAna,plain\n'} />);

  expect(screen.getByRole("table", { name: "people.csv" })).toBeTruthy();
  expect(headers()).toEqual(["name", "note"]);
  expect(bodyRows()).toEqual([["Smith, John", 'said "hi"\nthen left'], ["Ana", "plain"]]);
  expect(screen.getByText("2 rows")).toBeTruthy();
  expect(screen.getByText("2 columns")).toBeTruthy();
  expect(delimiterSelect().value).toBe("auto");
  expect(delimiterSelect().selectedOptions[0]!.textContent).toBe("Automatic (comma)");
  // A complete, regular table has no notice.
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByText(/same number of cells/)).toBeNull();
});

it("names the delimiter that it found", () => {
  render(<CsvTablePreview name="prices.csv" content={"item;price\ntea;1,5\n"} />);

  expect(headers()).toEqual(["item", "price"]);
  expect(bodyRows()).toEqual([["tea", "1,5"]]);
  expect(delimiterSelect().selectedOptions[0]!.textContent).toBe("Automatic (semicolon)");
  expect(screen.getByText("1 row")).toBeTruthy();
});

it("lets the user correct the delimiter that it found", () => {
  // The header divides the same way with each of the two delimiters.
  render(<CsvTablePreview name="names.csv" content={"last, first;age\nDoe, Ana;41\n"} />);
  expect(headers()).toEqual(["last, first", "age"]);

  fireEvent.change(delimiterSelect(), { target: { value: "," } });
  expect(headers()).toEqual(["last", " first;age"]);
  expect(bodyRows()).toEqual([["Doe", " Ana;41"]]);
  expect(delimiterSelect().selectedOptions[0]!.textContent).toBe("Comma");

  fireEvent.change(delimiterSelect(), { target: { value: "\t" } });
  expect(headers()).toEqual(["last, first;age"]);
  expect(screen.getByText("1 column")).toBeTruthy();

  fireEvent.change(delimiterSelect(), { target: { value: "auto" } });
  expect(headers()).toEqual(["last, first", "age"]);
});

it("fills uneven rows with empty cells, names the columns without a header, and says so", () => {
  render(<CsvTablePreview name="uneven.csv" content={"name,,score\nana\nbo,x,5,extra\n"} />);

  expect(headers()).toEqual(["name", "Column 2", "score", "Column 4"]);
  expect(bodyRows()).toEqual([["ana", "", "", ""], ["bo", "x", "5", "extra"]]);
  expect(screen.getByRole("status").textContent).toContain("do not all have the same number of cells");
});

it("lets the keyboard scroll a wide table", () => {
  const wide = Array.from({ length: 30 }, (_, i) => `column_${i}`).join(",");
  render(<CsvTablePreview name="wide.csv" content={`${wide}\n${wide}\n`} />);

  // A focusable region with a name: the arrow keys scroll it in both directions.
  const region = screen.getByRole("region", { name: "Table of wide.csv" });
  expect(region.tabIndex).toBe(0);
  expect(region.className).toContain("overflow-auto");
  region.focus();
  expect(document.activeElement).toBe(region);
  expect(within(region).getAllByRole("columnheader").length).toBe(30);
  expect(within(region).getAllByRole("columnheader")[0]!.getAttribute("scope")).toBe("col");
});

it("says that only a part is visible when the file has more rows than the limit", () => {
  const onDownload = vi.fn();
  const lines = ["id,value", ...Array.from({ length: CSV_PREVIEW_MAX_ROWS + 25 }, (_, i) => `${i},x`)];
  render(<CsvTablePreview name="big.csv" content={lines.join("\n")} onDownload={onDownload} />);

  expect(bodyRows().length).toBe(CSV_PREVIEW_MAX_ROWS);
  expect(screen.getByRole("status").textContent).toBe(
    `This preview shows only a part of the table: the first ${CSV_PREVIEW_MAX_ROWS} of ${CSV_PREVIEW_MAX_ROWS + 25} rows. Download the file to see all of it.`
  );
  expect(screen.getByText(`First ${CSV_PREVIEW_MAX_ROWS} of ${CSV_PREVIEW_MAX_ROWS + 25} rows`)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Download" }));
  expect(onDownload).toHaveBeenCalledTimes(1);
});

it("says that only a part is visible when the file has more columns than the limit", () => {
  const wide = Array.from({ length: CSV_PREVIEW_MAX_COLUMNS + 10 }, (_, i) => `c${i}`).join(",");
  render(<CsvTablePreview name="wide.csv" content={`${wide}\n${wide}\n`} />);

  expect(headers().length).toBe(CSV_PREVIEW_MAX_COLUMNS);
  // No download is available here, so the notice does not point to one.
  expect(screen.getByRole("status").textContent).toBe(
    `This preview shows only a part of the table: the first ${CSV_PREVIEW_MAX_COLUMNS} of ${CSV_PREVIEW_MAX_COLUMNS + 10} columns.`
  );
  expect(screen.queryByRole("button", { name: "Download" })).toBeNull();
});

it("shows no table for an empty file", () => {
  render(<CsvTablePreview name="empty.csv" content={"\n\n"} />);

  expect(screen.getByText("This CSV file is empty.")).toBeTruthy();
  expect(screen.queryByRole("table")).toBeNull();
  expect(screen.queryByLabelText("Delimiter")).toBeNull();
});

it("shows the header of a file that has no data rows", () => {
  render(<CsvTablePreview name="header.csv" content={"name,score\n"} />);

  expect(headers()).toEqual(["name", "score"]);
  expect(screen.getByRole("status").textContent).toBe("This file has a header row and no data rows.");
  expect(screen.getByText("0 rows")).toBeTruthy();
});

it("warns about a quoted field with no closing quote and still shows the file", () => {
  render(<CsvTablePreview name="broken.csv" content={'a,b\n1,"open\n2,3\n'} />);

  // One status group holds each notice of the table.
  const status = screen.getByRole("status");
  expect(within(status).getByText(/no closing quote/).className).toContain("text-warning");
  expect(bodyRows()).toEqual([["1", "open\n2,3\n"]]);
});

it("changes between the table and the text of the file", () => {
  const csv = "name,score\nana,3\n";
  render(<CsvTablePreview name="data.csv" content={csv} />);
  const table = screen.getByRole("button", { name: "Table" });
  const text = screen.getByRole("button", { name: "Text" });
  expect(table.getAttribute("aria-pressed")).toBe("true");

  fireEvent.click(text);
  expect(screen.queryByRole("table")).toBeNull();
  const code = document.querySelector("pre")!;
  expect(code.textContent).toBe(csv);
  expect(code.getAttribute("data-language")).toBe("csv");
  expect(text.getAttribute("aria-pressed")).toBe("true");

  fireEvent.click(table);
  expect(screen.getByRole("table")).toBeTruthy();
});
