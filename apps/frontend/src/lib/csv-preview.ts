/** The largest number of data rows that the table preview shows. */
export const CSV_PREVIEW_MAX_ROWS = 100;

/** The largest number of columns that the table preview shows. One line of
 *  delimiters can hold as many cells as it has bytes, so the table needs this
 *  limit as well as the row limit. */
export const CSV_PREVIEW_MAX_COLUMNS = 50;

/** The delimiters that the preview supports. */
export const CSV_DELIMITERS = [",", ";", "\t"] as const;
export type CsvDelimiter = (typeof CSV_DELIMITERS)[number];

/** The order of the delimiter detection. On a tie, the first one wins. A tab
 *  or a semicolon is rarely data, but a comma often is: "Doe, Ana" in a tab
 *  file, or the decimal comma "1,5" in a semicolon file. */
const DETECTION_ORDER: readonly CsvDelimiter[] = ["\t", ";", ","];

/** The number of records that the delimiter detection reads. */
const DELIMITER_SAMPLE_RECORDS = 10;

export type ParsedCsv = {
  /** The first record, cut to the column limit. Empty for an empty file. */
  header: string[];
  /** The data rows, cut to the row limit and the column limit. */
  rows: string[][];
  /** The number of data rows in the full input. */
  totalRowsSeen: number;
  /** True when the input has more data rows than `rows`. */
  truncated: boolean;
  delimiter: CsvDelimiter;
  /** The number of cells in the widest record of `header` and `rows`, before
   *  the column limit. It is larger than `header.length` when the limit cut
   *  the columns. */
  columnCount: number;
  /** True when the records of `header` and `rows`, as cut to the column
   *  limit, do not all have the same number of cells. The table then has
   *  cells that no record gives. */
  unevenRows: boolean;
  /** True when the input ends in a quoted field that has no closing quote. */
  unterminatedQuote: boolean;
};

/**
 * Parses a CSV text for the table preview.
 *
 * - Header: the first record is the header. The parser does not guess.
 * - Delimiter: `options.delimiter`, or the one that `detectCsvDelimiter` finds.
 * - Quotes (RFC 4180): a quote opens a quoted field only as the first
 *   character of the field. In a quoted field, a delimiter and a line break
 *   are data, and two quotes are one quote. A quote at a different position
 *   is data. Text after the closing quote stays in the field.
 * - Records end at LF, CRLF or CR. A line with no characters is not a record.
 * - Uneven rows: each record keeps its own cells. The caller adds the empty
 *   cells. `unevenRows` reports the condition.
 * - Malformed input: the parser does not throw. A quoted field with no
 *   closing quote takes the remaining text, and `unterminatedQuote` is true.
 * - A byte order mark at the start is not data.
 */
export function parseCsvPreview(
  input: string,
  options: { maxRows?: number; maxColumns?: number; delimiter?: CsvDelimiter } = {}
): ParsedCsv {
  const maxRows = options.maxRows ?? CSV_PREVIEW_MAX_ROWS;
  const maxColumns = options.maxColumns ?? CSV_PREVIEW_MAX_COLUMNS;
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const delimiter = options.delimiter ?? detectCsvDelimiter(text);

  const scan = scanRecords(text, delimiter, { maxStored: maxRows + 1, maxColumns, countAll: true });
  const widths = scan.widths;

  return {
    header: scan.records[0] ?? [],
    rows: scan.records.slice(1),
    totalRowsSeen: Math.max(scan.total - 1, 0),
    truncated: scan.total > scan.records.length,
    delimiter,
    columnCount: widths.length === 0 ? 0 : Math.max(...widths),
    unevenRows: scan.records.some((record) => record.length !== scan.records[0]!.length),
    unterminatedQuote: scan.unterminatedQuote
  };
}

/**
 * Finds the delimiter from the first records. A delimiter is a candidate when
 * it divides the header into two or more cells. A candidate that gives each
 * sampled record the same number of cells wins over one that does not. Then
 * the candidate with the most header cells wins, and then the first one in
 * `DETECTION_ORDER`. With no candidate, the result is a comma.
 *
 * The result is a guess. The table lets the user select a different delimiter.
 */
export function detectCsvDelimiter(input: string): CsvDelimiter {
  let best: { delimiter: CsvDelimiter; consistent: boolean; cells: number } | null = null;
  for (const delimiter of DETECTION_ORDER) {
    const { widths } = scanRecords(input, delimiter, {
      maxStored: DELIMITER_SAMPLE_RECORDS,
      maxColumns: 0,
      countAll: false
    });
    const cells = widths[0] ?? 0;
    if (cells < 2) continue;
    const consistent = widths.every((width) => width === cells);
    if (
      !best ||
      (consistent && !best.consistent) ||
      (consistent === best.consistent && cells > best.cells)
    ) {
      best = { delimiter, consistent, cells };
    }
  }
  return best?.delimiter ?? ",";
}

type RecordScan = {
  /** The first `maxStored` records, each cut to `maxColumns` cells. */
  records: string[][];
  /** The full number of cells of each record in `records`. */
  widths: number[];
  /** The number of records read. With `countAll`, all records of the input. */
  total: number;
  unterminatedQuote: boolean;
};

/**
 * One state machine reads the records and counts them, so the count of the
 * rows that are not shown obeys the same quote rules as the rows that are.
 * It keeps text only for the cells that the caller shows.
 */
function scanRecords(
  input: string,
  delimiter: CsvDelimiter,
  limits: { maxStored: number; maxColumns: number; countAll: boolean }
): RecordScan {
  const records: string[][] = [];
  const widths: number[] = [];
  let total = 0;

  let record: string[] = [];
  let field = "";
  let width = 0;
  let inQuotes = false;
  // True until the field gets its first character.
  let atFieldStart = true;
  // False for a line with no characters, which is not a record.
  let hasContent = false;

  const endField = () => {
    if (width < limits.maxColumns) record.push(field);
    width += 1;
    field = "";
    atFieldStart = true;
  };
  const endRecord = () => {
    if (hasContent) {
      endField();
      if (total < limits.maxStored) {
        records.push(record);
        widths.push(width);
      }
      total += 1;
    }
    record = [];
    width = 0;
    hasContent = false;
    atFieldStart = true;
  };

  for (let i = 0; i < input.length; i++) {
    if (!limits.countAll && total >= limits.maxStored) break;
    const ch = input[i]!;
    // Text is kept only for a cell that the caller shows.
    const keep = total < limits.maxStored && width < limits.maxColumns;

    if (inQuotes) {
      if (ch !== '"') {
        if (keep) field += ch;
      } else if (input[i + 1] === '"') {
        if (keep) field += '"';
        i += 1;
      } else {
        inQuotes = false;
      }
      continue;
    }

    if (ch === '"' && atFieldStart) {
      inQuotes = true;
      atFieldStart = false;
      hasContent = true;
    } else if (ch === delimiter) {
      hasContent = true;
      endField();
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && input[i + 1] === "\n") i += 1;
      endRecord();
    } else {
      if (keep) field += ch;
      atFieldStart = false;
      hasContent = true;
    }
  }

  const unterminatedQuote = inQuotes;
  // The last record has no line break after it.
  if (limits.countAll || total < limits.maxStored) endRecord();

  return { records, widths, total, unterminatedQuote };
}
