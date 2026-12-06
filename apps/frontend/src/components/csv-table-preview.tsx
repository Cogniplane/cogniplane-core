"use client";

import dynamic from "next/dynamic";
import { useId, useMemo, useState } from "react";
import { Download } from "lucide-react";

import { Button } from "./ui/button";
import { getPreviewLanguage } from "../lib/artifact-preview";
import { CSV_DELIMITERS, parseCsvPreview, type CsvDelimiter } from "../lib/csv-preview";
import { CHIP } from "../lib/ui-tokens";

// The same lazy chunk as the code fallback of the preview modal.
const CodeBlock = dynamic(() => import("./artifact-code-block"), { ssr: false });

const DELIMITER_NAMES: Record<CsvDelimiter, string> = {
  ",": "comma",
  ";": "semicolon",
  "\t": "tab"
};

const DELIMITER_LABELS: Record<CsvDelimiter, string> = {
  ",": "Comma",
  ";": "Semicolon",
  "\t": "Tab"
};

const NOTICE = "text-sm text-on-surface-variant";

function count(value: number, unit: string): string {
  return `${value} ${unit}${value === 1 ? "" : "s"}`;
}

/**
 * Shows a CSV text as a table. The Text view shows the same text as it is in
 * the file, for a file that the table shows wrongly.
 *
 * The first record is the header. A cell that a row does not have is empty,
 * and a column that the header does not name gets the name "Column N". The
 * table shows the rows and the columns up to the limits of `parseCsvPreview`,
 * and says when it shows only a part. The delimiter is a guess from the first
 * records, so the user can select a different one.
 *
 * Mount it with a key that changes with the file, so each file starts in the
 * Table view.
 */
export function CsvTablePreview(props: {
  content: string;
  /** The file name, for the accessible name of the table. */
  name: string;
  onDownload?: () => void;
}) {
  const { content, name, onDownload } = props;
  const [view, setView] = useState<"table" | "text">("table");
  // "auto" lets the parser find the delimiter.
  const [delimiter, setDelimiter] = useState<CsvDelimiter | "auto">("auto");
  const delimiterId = useId();
  const parsed = useMemo(
    () => parseCsvPreview(content, delimiter === "auto" ? {} : { delimiter }),
    [content, delimiter]
  );

  // The widest record that the table shows gives the number of columns.
  const shownColumns = Math.max(parsed.header.length, ...parsed.rows.map((row) => row.length));
  const columns = Array.from({ length: shownColumns }, (_, index) => index);
  const isEmpty = shownColumns === 0;
  // What the limits cut, for a table that shows only a part of the file.
  const cutParts = [
    parsed.truncated ? `the first ${parsed.rows.length} of ${count(parsed.totalRowsSeen, "row")}` : null,
    parsed.columnCount > shownColumns ? `the first ${shownColumns} of ${count(parsed.columnCount, "column")}` : null
  ].filter((part) => part !== null);
  const partNotice = cutParts.length === 0
    ? null
    : `This preview shows only a part of the table: ${cutParts.join(" and ")}.${onDownload ? " Download the file to see all of it." : ""}`;
  const notices: Array<{ text: string; warning?: boolean }> = [];
  if (partNotice) notices.push({ text: partNotice });
  if (parsed.unterminatedQuote) {
    notices.push({
      text: "A quoted field in this file has no closing quote, so the table can be wrong. The Text view shows the file as it is.",
      warning: true
    });
  }
  if (parsed.unevenRows) {
    notices.push({
      text: "The rows of this file do not all have the same number of cells. A cell that a row does not have is empty."
    });
  }
  if (!isEmpty && parsed.rows.length === 0) {
    notices.push({ text: "This file has a header row and no data rows." });
  }

  return (
    <div className="flex flex-col gap-3">
      <div role="group" aria-label="CSV preview controls" className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div role="group" aria-label="View" className="flex items-center gap-1">
          <Button type="button" size="sm" variant={view === "table" ? "secondary" : "ghost"}
            aria-pressed={view === "table"} onClick={() => setView("table")}>
            Table
          </Button>
          <Button type="button" size="sm" variant={view === "text" ? "secondary" : "ghost"}
            aria-pressed={view === "text"} onClick={() => setView("text")}>
            Text
          </Button>
        </div>

        {view === "table" && !isEmpty ? (
          <div className="flex flex-wrap gap-1.5">
            <span className={CHIP}>
              {parsed.truncated
                ? `First ${parsed.rows.length} of ${count(parsed.totalRowsSeen, "row")}`
                : count(parsed.rows.length, "row")}
            </span>
            <span className={CHIP}>
              {parsed.columnCount > shownColumns
                ? `First ${shownColumns} of ${count(parsed.columnCount, "column")}`
                : count(shownColumns, "column")}
            </span>
          </div>
        ) : null}

        {view === "table" && !isEmpty ? (
          <div className="flex items-center gap-1.5">
            <label htmlFor={delimiterId} className="text-sm text-on-surface-variant">Delimiter</label>
            <select id={delimiterId} value={delimiter}
              onChange={(event) => setDelimiter(event.target.value as CsvDelimiter | "auto")}
              className="h-8 rounded-md border border-input bg-surface-container-lowest px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50">
              <option value="auto">
                {delimiter === "auto" ? `Automatic (${DELIMITER_NAMES[parsed.delimiter]})` : "Automatic"}
              </option>
              {CSV_DELIMITERS.map((value) => (
                <option key={value} value={value}>{DELIMITER_LABELS[value]}</option>
              ))}
            </select>
          </div>
        ) : null}

        {onDownload ? (
          <Button type="button" size="sm" variant="outline" className="ml-auto" onClick={onDownload}>
            <Download aria-hidden="true" />
            Download
          </Button>
        ) : null}
      </div>

      {view === "text" ? (
        <CodeBlock language={getPreviewLanguage("text/csv")} code={content} />
      ) : isEmpty ? (
        <p className={NOTICE}>This CSV file is empty.</p>
      ) : (
        <>
          {/* One status group, in the reading order before the table. */}
          {notices.length > 0 ? (
            <div role="status" className="flex flex-col gap-1">
              {notices.map((notice) => (
                <p key={notice.text} className={notice.warning ? "text-sm text-warning" : NOTICE}>{notice.text}</p>
              ))}
            </div>
          ) : null}
          {/* Focusable, so the keyboard can scroll a table that is wider or
              longer than the viewer. */}
          <div tabIndex={0} role="region" aria-label={`Table of ${name}`}
            className="max-h-[calc(85dvh-16rem)] min-h-24 overflow-auto rounded-md border border-outline-variant outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
            {/* w-max keeps the width of each column, so a wide table scrolls
                and does not compress its cells. */}
            <table className="w-max min-w-full border-collapse text-xs">
              <caption className="sr-only">{name}</caption>
              <thead className="sticky top-0 bg-surface-container-low">
                <tr>
                  {columns.map((index) => (
                    <th key={index} scope="col"
                      className="max-w-80 border-b border-outline-variant px-3 py-2 text-left align-top font-semibold whitespace-pre-wrap text-on-surface [overflow-wrap:anywhere]">
                      {parsed.header[index]?.trim() ? parsed.header[index] : `Column ${index + 1}`}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {parsed.rows.map((row, rowIndex) => (
                  <tr key={rowIndex} className="border-b border-outline-variant last:border-b-0">
                    {columns.map((index) => (
                      <td key={index}
                        className="max-w-80 px-3 py-1.5 align-top tabular-nums whitespace-pre-wrap text-on-surface-variant [overflow-wrap:anywhere]">
                        {row[index] ?? ""}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
