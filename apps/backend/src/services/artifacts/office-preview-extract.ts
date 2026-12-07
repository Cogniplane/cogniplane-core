import path from "node:path/posix";

import JSZip from "jszip";
import {
  DOCX_MIME_TYPE,
  XLSX_MIME_TYPE,
  type OfficeDocumentBlock,
  type OfficePreview,
  type OfficeSheet
} from "@cogniplane/shared-types";

import { inflateZipEntryPrefix, ZipEntryError, zipEntryCountExceeds } from "../../lib/bounded-zip.js";
import { attrValue, OfficeXmlError, scanXml } from "./office-xml.js";

// Limits of the extraction. They bound the memory and the size of the answer
// for one file, also when the file is large or made to attack the parser.

/** Entries in the zip package. Office files have tens; more is refused before JSZip parses it. */
export const OFFICE_PREVIEW_MAX_ZIP_ENTRIES = 2_000;
/**
 * Inflated bytes read from one XML part. A larger part is read up to this
 * limit, and the preview shows what that first part holds.
 */
export const OFFICE_PREVIEW_MAX_PART_BYTES = 8 * 1024 * 1024;
/** Inflated bytes of all the parts that one preview reads. After it, no more parts are read. */
export const OFFICE_PREVIEW_MAX_TOTAL_PART_BYTES = 24 * 1024 * 1024;
/** Characters of text in the answer, in all blocks or cells. */
export const OFFICE_PREVIEW_MAX_TEXT_CHARS = 500_000;
/** Blocks of a document (a table is one block). */
export const OFFICE_PREVIEW_MAX_BLOCKS = 5_000;
/** Rows of one table or sheet, and columns of one table or sheet. */
export const OFFICE_PREVIEW_MAX_ROWS = 1_000;
export const OFFICE_PREVIEW_MAX_COLUMNS = 50;
/** Worksheets in the answer. */
export const OFFICE_PREVIEW_MAX_SHEETS = 20;
/** Cells in the answer, empty cells included: all tables of a document, or all sheets of a workbook. */
export const OFFICE_PREVIEW_MAX_CELLS = 50_000;
/** Characters of one cell. A longer value is cut and ends with "…". */
export const OFFICE_PREVIEW_MAX_CELL_CHARS = 2_000;

/** The file is not a package that the preview can read. The message holds no file content. */
export class OfficeExtractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OfficeExtractError";
  }
}

/**
 * Extracts the text and structure of a DOCX or XLSX file. It reads the file
 * and never changes it. Throws `OfficeExtractError` for a file that it cannot
 * read, and the reason of `signal` when the signal aborts.
 */
export async function extractOfficePreview(
  file: Buffer,
  mimeType: string,
  signal: AbortSignal
): Promise<OfficePreview> {
  if (mimeType !== DOCX_MIME_TYPE && mimeType !== XLSX_MIME_TYPE) {
    throw new OfficeExtractError("The file type has no Office preview.");
  }
  const pkg = await OfficePackage.open(file);
  try {
    return mimeType === DOCX_MIME_TYPE
      ? await extractDocument(pkg, signal)
      : await extractSpreadsheet(pkg, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ZipEntryError || error instanceof OfficeXmlError) {
      throw new OfficeExtractError(error.message);
    }
    throw error;
  }
}

type Relationship = { type: string; target: string; external: boolean };

type PartText = { text: string; complete: boolean };

/** The parts of an Office (OPC) package. Each part is inflated with a byte bound. */
class OfficePackage {
  private totalBytes = 0;

  private constructor(private readonly entries: Map<string, JSZip.JSZipObject>) {}

  static async open(file: Buffer): Promise<OfficePackage> {
    if (zipEntryCountExceeds(file, OFFICE_PREVIEW_MAX_ZIP_ENTRIES)) {
      throw new OfficeExtractError("The file has too many parts.");
    }
    let zip: JSZip;
    try {
      zip = await JSZip.loadAsync(file);
    } catch {
      throw new OfficeExtractError("The file is not a valid Office package.");
    }
    // Part names are not case sensitive (ECMA-376 Part 2).
    const entries = new Map<string, JSZip.JSZipObject>();
    for (const entry of Object.values(zip.files)) {
      if (!entry.dir) entries.set(entry.name.toLowerCase(), entry);
    }
    return new OfficePackage(entries);
  }

  has(partPath: string): boolean {
    return this.entries.has(partPath.toLowerCase());
  }

  /**
   * The text of a part, up to the part limit and what is left of the total
   * limit, or null when the package has no such part. `complete` is false
   * when the part has more text than was read.
   */
  async read(partPath: string, signal: AbortSignal): Promise<PartText | null> {
    const entry = this.entries.get(partPath.toLowerCase());
    if (!entry) return null;
    const room = Math.min(OFFICE_PREVIEW_MAX_PART_BYTES, OFFICE_PREVIEW_MAX_TOTAL_PART_BYTES - this.totalBytes);
    if (room <= 0) return { text: "", complete: false };
    const { bytes, complete } = await inflateZipEntryPrefix(entry, room, signal);
    this.totalBytes += bytes.byteLength;
    // OPC allows UTF-8 and UTF-16 parts.
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return { text: bytes.subarray(2).toString("utf16le"), complete };
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      throw new OfficeExtractError("The file uses an XML encoding that the preview does not read.");
    }
    return { text: bytes.toString("utf8"), complete };
  }

  /** The relationships of a part (`""` is the package itself), by id. */
  async relationships(partPath: string, signal: AbortSignal): Promise<Map<string, Relationship>> {
    const dir = path.dirname(partPath);
    const relsPath = path.join(dir === "." ? "" : dir, "_rels", `${path.basename(partPath)}.rels`);
    const part = await this.read(relsPath, signal);
    const result = new Map<string, Relationship>();
    if (part === null) return result;
    await scanXml(part.text, (event) => {
      if (event.kind !== "open" || event.name !== "Relationship") return;
      const id = attrValue(event.attrs, "Id");
      const type = attrValue(event.attrs, "Type");
      const target = attrValue(event.attrs, "Target");
      if (!id || !type || target === null) return;
      const external = attrValue(event.attrs, "TargetMode") === "External";
      result.set(id, { type, target: external ? target : resolvePartPath(partPath, target), external });
    }, signal, { partial: !part.complete });
    return result;
  }

  /** The main part (`officeDocument` relationship of the package), or `fallback`. */
  async mainPart(fallback: string, signal: AbortSignal): Promise<string> {
    const rels = await this.relationships("", signal);
    const main = [...rels.values()].find((rel) => !rel.external && rel.type.endsWith("/officeDocument"));
    const partPath = main?.target ?? fallback;
    if (!this.has(partPath)) throw new OfficeExtractError("The file has no main document part.");
    return partPath;
  }
}

/** Resolves a relationship target against the part that holds the relationship. */
export function resolvePartPath(sourcePart: string, target: string): string {
  const joined = target.startsWith("/")
    ? target
    : path.join("/", path.dirname(sourcePart === "" ? "x" : sourcePart), target);
  return path.normalize(joined).replace(/^\/+/, "");
}

/** Counts the text and the cells of the answer against the limits. */
class OutputBudget {
  chars = 0;
  cells = 0;
  truncated = false;

  /** Room for `count` more cells. */
  hasCells(count: number): boolean {
    return this.cells + count <= OFFICE_PREVIEW_MAX_CELLS;
  }

  /** Adds `text` and returns the part of it that fits. Marks the output truncated when it cuts. */
  take(text: string): string {
    const room = OFFICE_PREVIEW_MAX_TEXT_CHARS - this.chars;
    if (text.length <= room) {
      this.chars += text.length;
      return text;
    }
    this.truncated = true;
    this.chars = OFFICE_PREVIEW_MAX_TEXT_CHARS;
    return room > 0 ? `${text.slice(0, room)}…` : "";
  }

  get full(): boolean {
    return this.chars >= OFFICE_PREVIEW_MAX_TEXT_CHARS || this.cells >= OFFICE_PREVIEW_MAX_CELLS;
  }
}

function parseIntAttr(value: string | null): number | null {
  if (value === null || !/^-?\d{1,9}$/.test(value.trim())) return null;
  return Number.parseInt(value, 10);
}

// ---------------------------------------------------------------- DOCX ----

/** Heading level (1-6) of each paragraph style that is a title or a heading. */
async function readHeadingStyles(pkg: OfficePackage, stylesPath: string | null, signal: AbortSignal) {
  const levels = new Map<string, number>();
  const part = stylesPath ? await pkg.read(stylesPath, signal) : null;
  if (part === null) return levels;
  let styleId: string | null = null;
  let level: number | null = null;
  await scanXml(part.text, (event) => {
    if (event.kind === "open" && event.name === "style") {
      styleId = attrValue(event.attrs, "type") === "paragraph" ? attrValue(event.attrs, "styleId") : null;
      level = null;
    } else if (event.kind === "open" && styleId !== null && event.name === "name") {
      // Built-in style names are English in the file, also in a localized Word.
      const name = (attrValue(event.attrs, "val") ?? "").toLowerCase();
      const heading = /^heading\s*([1-9])$/.exec(name);
      if (heading) level = Number(heading[1]);
      else if (name === "title") level = 1;
    } else if (event.kind === "open" && styleId !== null && event.name === "outlineLvl" && level === null) {
      const outline = parseIntAttr(attrValue(event.attrs, "val"));
      if (outline !== null && outline >= 0 && outline < 9) level = outline + 1;
    } else if (event.kind === "close" && event.name === "style") {
      if (styleId !== null && level !== null) levels.set(styleId, Math.min(level, 6));
      styleId = null;
    }
  }, signal, { partial: !part.complete });
  return levels;
}

type Paragraph = { text: string; style: string | null; listLevel: number | null; outline: number | null };

/** `cellsBefore`: the cells of the answer before this table. */
type DocTable = { rows: string[][]; cellsBefore: number };

// Content that repeats other content or is not shown: the fallback of an
// alternate content block (the same text box again), moved-away text, field
// instructions, and the earlier properties that a tracked change keeps.
const DOCX_SKIPPED = new Set(["Fallback", "moveFrom", "instrText", "delText", "pPrChange", "rPrChange"]);

async function extractDocument(pkg: OfficePackage, signal: AbortSignal): Promise<OfficePreview> {
  const mainPath = await pkg.mainPart("word/document.xml", signal);
  const rels = await pkg.relationships(mainPath, signal);
  const stylesRel = [...rels.values()].find((rel) => !rel.external && rel.type.endsWith("/styles"));
  const headingStyles = await readHeadingStyles(pkg, stylesRel?.target ?? "word/styles.xml", signal);
  const part = await pkg.read(mainPath, signal);
  if (part === null) throw new OfficeExtractError("The file has no main document part.");

  const budget = new OutputBudget();
  const blocks: OfficeDocumentBlock[] = [];
  let truncated = !part.complete;

  let skipDepth = 0;
  let inText = false;
  let paragraphDepth = 0;
  let paragraph: Paragraph | null = null;
  // Inside `pPr`. Only the properties of the outer paragraph are read.
  let inParagraphProps = false;
  // A stack with one entry for each open `tbl`: true when it is the table that
  // the preview shows as a table (outside a paragraph and not nested).
  const tables: boolean[] = [];
  let table: DocTable | null = null;
  let cell: string | null = null;

  let root: string | null = null;
  const full = () => blocks.length >= OFFICE_PREVIEW_MAX_BLOCKS || budget.full;
  const outerProps = () => inParagraphProps && paragraphDepth === 1;

  const finishParagraph = (done: Paragraph) => {
    // Not a regular expression: /\s+$/ takes quadratic time on a long run of
    // spaces or tabs that is not at the end.
    const text = done.text.trimEnd();
    if (text.trim() === "") return;
    if (table && cell !== null) {
      cell = cell === "" ? text : `${cell}\n${text}`;
      return;
    }
    const kept = budget.take(text);
    if (kept === "") return;
    const headingLevel = done.outline ?? (done.style ? headingStyles.get(done.style) ?? fallbackHeadingLevel(done.style) : null);
    if (headingLevel !== null && done.listLevel === null) {
      blocks.push({ type: "heading", level: Math.min(Math.max(headingLevel, 1), 6), text: kept });
    } else if (done.listLevel !== null) {
      blocks.push({ type: "listItem", level: Math.min(Math.max(done.listLevel, 0), 8), text: kept });
    } else {
      blocks.push({ type: "paragraph", text: kept });
    }
  };

  const finishCell = () => {
    if (!table || cell === null) return;
    const row = table.rows.at(-1);
    if (row) {
      if (row.length < OFFICE_PREVIEW_MAX_COLUMNS) {
        row.push(budget.take(capCell(cell)));
        budget.cells += 1;
      } else truncated = true;
    }
    cell = null;
  };

  // Adds the shown table as a block. Its empty cells count against the cell
  // limit too, so rows that do not fit are left out.
  const finishTable = () => {
    if (!table) return;
    const { cellsBefore } = table;
    const rows = table.rows.filter((row) => row.length > 0);
    table = null;
    cell = null;
    if (rows.length === 0) return;
    const width = Math.max(...rows.map((row) => row.length));
    const fitting = Math.min(rows.length, Math.floor((OFFICE_PREVIEW_MAX_CELLS - cellsBefore) / width));
    if (fitting < rows.length) truncated = true;
    budget.cells = cellsBefore + fitting * width;
    if (fitting > 0) blocks.push({ type: "table", rows: padRows(rows.slice(0, fitting), width) });
  };

  await scanXml(part.text, (event) => {
    if (skipDepth > 0) {
      if (event.kind === "open") skipDepth += 1;
      else if (event.kind === "close") skipDepth -= 1;
      return;
    }
    if (event.kind === "text") {
      if (inText && paragraph) paragraph.text += event.text;
      return;
    }
    if (event.kind === "open") {
      if (root === null) {
        root = event.name;
        if (root !== "document") throw new OfficeExtractError("The main part is not a document.");
      }
      if (DOCX_SKIPPED.has(event.name)) {
        skipDepth = 1;
        return;
      }
      switch (event.name) {
        case "p":
          paragraphDepth += 1;
          if (paragraphDepth === 1) paragraph = { text: "", style: null, listLevel: null, outline: null };
          else if (paragraph && paragraph.text !== "" && !paragraph.text.endsWith("\n")) paragraph.text += "\n";
          return;
        case "pPr":
          inParagraphProps = true;
          return;
        case "pStyle":
          if (outerProps() && paragraph) paragraph.style = attrValue(event.attrs, "val");
          return;
        case "numPr":
          if (outerProps() && paragraph) paragraph.listLevel = 0;
          return;
        case "ilvl":
          if (outerProps() && paragraph && paragraph.listLevel !== null) {
            paragraph.listLevel = parseIntAttr(attrValue(event.attrs, "val")) ?? 0;
          }
          return;
        case "numId":
          // Numbering id 0 removes the numbering that a style gives.
          if (outerProps() && paragraph && attrValue(event.attrs, "val") === "0") paragraph.listLevel = null;
          return;
        case "outlineLvl":
          if (outerProps() && paragraph) {
            const outline = parseIntAttr(attrValue(event.attrs, "val"));
            if (outline !== null && outline >= 0 && outline < 9) paragraph.outline = outline + 1;
          }
          return;
        case "t":
          inText = paragraphDepth > 0;
          return;
        case "tab":
          if (paragraph && !inParagraphProps) paragraph.text += "\t";
          return;
        case "br":
        case "cr":
          if (paragraph) paragraph.text += "\n";
          return;
        case "noBreakHyphen":
          if (paragraph) paragraph.text += "-";
          return;
        case "tbl": {
          const shown = paragraphDepth === 0 && table === null;
          tables.push(shown);
          if (shown) table = { rows: [], cellsBefore: budget.cells };
          return;
        }
        case "tr":
          if (table && tables.length === 1) {
            if (table.rows.length < OFFICE_PREVIEW_MAX_ROWS) table.rows.push([]);
            else {
              truncated = true;
              skipDepth = event.selfClosing ? 0 : 1;
            }
          }
          return;
        case "tc":
          if (table && tables.length === 1) {
            if (budget.full) {
              truncated = true;
              return false;
            }
            cell = "";
          }
          return;
        default:
          return;
      }
    }
    // Close.
    switch (event.name) {
      case "t":
        inText = false;
        return;
      case "pPr":
        inParagraphProps = false;
        return;
      case "p":
        if (paragraphDepth === 0) return;
        paragraphDepth -= 1;
        if (paragraphDepth === 0 && paragraph) {
          const done = paragraph;
          paragraph = null;
          finishParagraph(done);
          if (full()) {
            truncated = true;
            return false;
          }
        }
        return;
      case "tc":
        if (tables.length === 1) finishCell();
        return;
      case "tbl": {
        const shown = tables.pop();
        if (shown && table) {
          finishTable();
          if (full()) {
            truncated = true;
            return false;
          }
        }
        return;
      }
      default:
        return;
    }
  }, signal, { partial: !part.complete });

  // A limit or the end of the part read can stop the scan inside a
  // paragraph or a table: keep what was read.
  if (paragraph) {
    const open: Paragraph = paragraph;
    paragraph = null;
    finishParagraph(open);
  }
  finishCell();
  finishTable();
  if (root === null) throw new OfficeExtractError("The main part is not a document.");
  return { kind: "document", blocks, truncated: truncated || budget.truncated };
}

function fallbackHeadingLevel(styleId: string): number | null {
  const heading = /^heading\s*([1-9])$/i.exec(styleId);
  if (heading) return Math.min(Number(heading[1]), 6);
  return /^title$/i.test(styleId) ? 1 : null;
}

function capCell(text: string): string {
  return text.length > OFFICE_PREVIEW_MAX_CELL_CHARS ? `${text.slice(0, OFFICE_PREVIEW_MAX_CELL_CHARS)}…` : text;
}

/** Gives every row `width` cells. */
function padRows(rows: string[][], width: number): string[][] {
  return rows.map((row) => (row.length < width ? [...row, ...Array<string>(width - row.length).fill("")] : row));
}

// ---------------------------------------------------------------- XLSX ----

type SheetRef = { name: string; hidden: boolean; path: string };

async function readWorkbook(pkg: OfficePackage, workbookPath: string, signal: AbortSignal) {
  const rels = await pkg.relationships(workbookPath, signal);
  const part = await pkg.read(workbookPath, signal);
  if (part === null) throw new OfficeExtractError("The file has no workbook part.");
  const sheets: SheetRef[] = [];
  let date1904 = false;
  let root: string | null = null;
  await scanXml(part.text, (event) => {
    if (event.kind !== "open") return;
    root ??= event.name;
    if (event.name === "workbookPr") {
      const value = attrValue(event.attrs, "date1904");
      date1904 = value === "1" || value === "true";
    } else if (event.name === "sheet") {
      const rel = rels.get(attrValue(event.attrs, "id") ?? "");
      // Chart sheets and dialog sheets have no cells.
      if (!rel || rel.external || !rel.type.endsWith("/worksheet")) return;
      const state = attrValue(event.attrs, "state");
      sheets.push({
        name: attrValue(event.attrs, "name") ?? `Sheet ${sheets.length + 1}`,
        hidden: state === "hidden" || state === "veryHidden",
        path: rel.target
      });
    }
  }, signal, { partial: !part.complete });
  if (root !== "workbook") throw new OfficeExtractError("The main part is not a workbook.");
  const find = (suffix: string) => [...rels.values()].find((rel) => !rel.external && rel.type.endsWith(suffix))?.target ?? null;
  return {
    sheets,
    sheetsComplete: part.complete,
    date1904,
    sharedStringsPath: find("/sharedStrings"),
    stylesPath: find("/styles")
  };
}

/** The shared strings. `complete` is false when the part was read only in part. */
async function readSharedStrings(
  pkg: OfficePackage,
  partPath: string | null,
  signal: AbortSignal
): Promise<{ strings: string[]; complete: boolean }> {
  const part = partPath ? await pkg.read(partPath, signal) : null;
  const strings: string[] = [];
  if (part === null) return { strings, complete: true };
  let current: string | null = null;
  let inText = false;
  let phoneticDepth = 0;
  await scanXml(part.text, (event) => {
    if (event.kind === "open") {
      if (event.name === "si") current = "";
      // Phonetic runs (furigana) are a reading aid, not cell text.
      else if (event.name === "rPh") phoneticDepth += 1;
      else if (event.name === "t") inText = phoneticDepth === 0;
    } else if (event.kind === "close") {
      if (event.name === "si") {
        strings.push(current ?? "");
        current = null;
      } else if (event.name === "rPh") phoneticDepth -= 1;
      else if (event.name === "t") inText = false;
    } else if (inText && current !== null && current.length <= OFFICE_PREVIEW_MAX_CELL_CHARS) {
      current += event.text;
    }
  }, signal, { partial: !part.complete });
  return { strings, complete: part.complete };
}

// Built-in number formats (ECMA-376 Part 1, 18.8.30) that show a date or a
// time. 27-36 and 50-58 are the East Asian date and time formats.
const BUILT_IN_DATE_FORMATS = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 36, 50, 51, 52, 53, 54, 57, 58]);
const BUILT_IN_TIME_FORMATS = new Set([18, 19, 20, 21, 22, 32, 33, 34, 35, 45, 47, 55, 56]);
/** `[h]:mm:ss`: elapsed hours. */
const BUILT_IN_ELAPSED_HOURS = 46;

/**
 * How a number shows as a date or a time. `elapsed` is the unit of an elapsed
 * time format (`[h]`, `[mm]`, `[ss]`): the total time, not the time of day.
 */
type DateStyle = { date: boolean; time: boolean; elapsed: "h" | "m" | "s" | null; seconds: boolean };

/** For each cell format index, how a number in that format shows as a date, or null. */
async function readDateStyles(pkg: OfficePackage, partPath: string | null, signal: AbortSignal): Promise<Array<DateStyle | null>> {
  const part = partPath ? await pkg.read(partPath, signal) : null;
  if (part === null) return [];
  const customFormats = new Map<number, string>();
  const styleFormats: number[] = [];
  let inCellXfs = false;
  // `numFmt` elements also appear in differential formats (`dxfs`), where an
  // id can be reused. Only those in `numFmts` define the formats of cells.
  let inNumFmts = false;
  await scanXml(part.text, (event) => {
    if (event.kind === "open" && event.name === "numFmts") {
      inNumFmts = !event.selfClosing;
    } else if (event.kind === "close" && event.name === "numFmts") {
      inNumFmts = false;
    } else if (event.kind === "open" && event.name === "numFmt" && inNumFmts) {
      const id = parseIntAttr(attrValue(event.attrs, "numFmtId"));
      if (id !== null) customFormats.set(id, attrValue(event.attrs, "formatCode") ?? "");
    } else if (event.kind === "open" && event.name === "cellXfs") {
      inCellXfs = !event.selfClosing;
    } else if (event.kind === "close" && event.name === "cellXfs") {
      inCellXfs = false;
    } else if (event.kind === "open" && event.name === "xf" && inCellXfs) {
      styleFormats.push(parseIntAttr(attrValue(event.attrs, "numFmtId")) ?? 0);
    }
  }, signal, { partial: !part.complete });
  return styleFormats.map((id) => {
    const code = customFormats.get(id);
    if (code === undefined) {
      if (id === BUILT_IN_ELAPSED_HOURS) return { date: false, time: true, elapsed: "h", seconds: true };
      const date = BUILT_IN_DATE_FORMATS.has(id);
      const time = BUILT_IN_TIME_FORMATS.has(id);
      return date || time ? { date, time, elapsed: null, seconds: time } : null;
    }
    return dateStyleOfFormatCode(code);
  });
}

/** How a custom number format shows a date, or null for a format that is not a date. */
export function dateStyleOfFormatCode(code: string): DateStyle | null {
  // Remove literal text and escaped characters.
  const unquoted = code.split(";")[0]!.replace(/"[^"]*"/g, "").replace(/\\./g, "");
  // The first elapsed time part ([h], [mm], [ss]) gives the unit of the total.
  const elapsedUnit = /\[(h+|m+|s+)\]/i.exec(unquoted)?.[1]?.[0]?.toLowerCase();
  // Keep elapsed time parts as letters; remove the other bracketed parts
  // (colors, conditions, locales).
  const plain = unquoted.replace(/\[(h+|m+|s+)\]/gi, "$1").replace(/\[[^\]]*\]/g, "");
  if (!/[dmyhs]/i.test(plain)) return null;
  const date = /[dy]/i.test(plain);
  const time = /[hs]/i.test(plain);
  const seconds = /s/i.test(plain);
  if (elapsedUnit === "h" || elapsedUnit === "m" || elapsedUnit === "s") {
    return { date: false, time: true, elapsed: elapsedUnit, seconds };
  }
  // "mmm" alone is a month: a date.
  return { date: date || !time, time, elapsed: null, seconds };
}

const pad2 = (value: number) => String(value).padStart(2, "0");

/** The total time of an elapsed time format, as Excel shows it: "36:00" for 1.5 in [h]:mm. */
function formatElapsed(serial: number, unit: "h" | "m" | "s", seconds: boolean): string {
  const total = Math.round(serial * 86_400);
  if (unit === "s") return String(total);
  if (unit === "m") return `${Math.floor(total / 60)}:${pad2(total % 60)}`;
  const clock = `${Math.floor(total / 3600)}:${pad2(Math.floor((total % 3600) / 60))}`;
  return seconds ? `${clock}:${pad2(total % 60)}` : clock;
}

const MAX_EXCEL_SERIAL = 2_958_465; // 9999-12-31

/** Shows a date serial number as an ISO date, a time, or both. Null when the number is not a date. */
export function formatExcelDate(serial: number, style: DateStyle, date1904: boolean): string | null {
  if (!Number.isFinite(serial) || serial < 0 || serial > MAX_EXCEL_SERIAL) return null;
  if (style.elapsed) return formatElapsed(serial, style.elapsed, style.seconds);
  let days = Math.floor(serial);
  const seconds = Math.round((serial - days) * 86_400);
  let datePart: string;
  if (!date1904 && days === 60) {
    // Day 60 of the 1900 date system is 29 February 1900, a day that did not exist.
    datePart = "1900-02-29";
  } else {
    // The 1900 system counts that day, so later serials are one day ahead.
    const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, days > 60 ? 30 : 31);
    if (seconds === 86_400) days += 1;
    datePart = new Date(epoch + days * 86_400_000).toISOString().slice(0, 10);
  }
  const clock = seconds % 86_400;
  const timePart = [Math.floor(clock / 3600), Math.floor((clock % 3600) / 60), clock % 60].map(pad2).join(":");
  if (style.date && style.time) return `${datePart} ${timePart}`;
  if (style.time && !style.date) return timePart;
  return datePart;
}

/** Shows a stored number about as the General format does: at most 15 significant digits. */
function formatNumber(value: number): string {
  return String(Number.parseFloat(value.toPrecision(15)));
}

/** The column index (0 is A) of a cell reference such as "BC12", or null. */
export function columnIndex(reference: string): number | null {
  const letters = /^([A-Za-z]{1,3})\d*$/.exec(reference)?.[1];
  if (!letters) return null;
  let index = 0;
  for (const letter of letters.toUpperCase()) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index - 1;
}

async function extractSpreadsheet(pkg: OfficePackage, signal: AbortSignal): Promise<OfficePreview> {
  const workbookPath = await pkg.mainPart("xl/workbook.xml", signal);
  const workbook = await readWorkbook(pkg, workbookPath, signal);
  const shared = await readSharedStrings(pkg, workbook.sharedStringsPath, signal);
  const dateStyles = await readDateStyles(pkg, workbook.stylesPath, signal);
  const budget = new OutputBudget();
  const sheets: OfficeSheet[] = [];
  let truncated = workbook.sheets.length > OFFICE_PREVIEW_MAX_SHEETS || !workbook.sheetsComplete;

  for (const ref of workbook.sheets.slice(0, OFFICE_PREVIEW_MAX_SHEETS)) {
    if (budget.full) {
      truncated = true;
      break;
    }
    const part = await pkg.read(ref.path, signal);
    if (part === null) throw new OfficeExtractError("A worksheet part is missing.");
    if (!part.complete && part.text === "") {
      // The total read limit is used up: the later sheets are not read.
      truncated = true;
      break;
    }
    const rows: string[][] = [];
    // Only the first part of a large sheet was read.
    let sheetTruncated = !part.complete;

    let rowNumber = 0;
    let column = -1;
    let cellType: string | null = null;
    let cellStyle = 0;
    let value = "";
    let inline = "";
    let inValue = false;
    let inInlineText = false;
    let phoneticDepth = 0;
    let inSheetData = false;

    const finishCell = () => {
      const shown = cellText(cellType, value, inline, cellStyle);
      if (shown === "") return;
      if (column >= OFFICE_PREVIEW_MAX_COLUMNS) {
        sheetTruncated = true;
        return;
      }
      const row = (rows[rowNumber - 1] ??= []);
      // The empty cells before this one in its row are cells of the answer too.
      const added = Math.max(0, column + 1 - row.length);
      if (!budget.hasCells(added) || budget.full) {
        sheetTruncated = true;
        return false;
      }
      budget.cells += added;
      row[column] = budget.take(capCell(shown));
    };

    const cellText = (type: string | null, raw: string, inlineText: string, style: number): string => {
      switch (type) {
        case "s": {
          const index = parseIntAttr(raw);
          if (index === null) return "";
          const text = shared.strings[index];
          if (text !== undefined) return text;
          if (shared.complete) return "";
          // The string is past the part of the shared strings that was read.
          sheetTruncated = true;
          return "…";
        }
        case "inlineStr":
          return inlineText;
        case "str":
        case "e":
        case "d":
          return raw;
        case "b":
          return raw.trim() === "1" ? "TRUE" : raw.trim() === "0" ? "FALSE" : raw;
        default: {
          const trimmed = raw.trim();
          if (trimmed === "") return "";
          const number = Number(trimmed);
          if (!Number.isFinite(number)) return trimmed;
          const dateStyle = dateStyles[style];
          return (dateStyle && formatExcelDate(number, dateStyle, workbook.date1904)) ?? formatNumber(number);
        }
      }
    };

    await scanXml(part.text, (event) => {
      if (event.kind === "text") {
        if (inValue) value += event.text;
        else if (inInlineText && inline.length <= OFFICE_PREVIEW_MAX_CELL_CHARS) inline += event.text;
        return;
      }
      if (event.kind === "open") {
        switch (event.name) {
          case "sheetData":
            inSheetData = true;
            return;
          case "row": {
            if (!inSheetData) return;
            const declared = parseIntAttr(attrValue(event.attrs, "r"));
            rowNumber = declared !== null && declared > rowNumber ? declared : rowNumber + 1;
            column = -1;
            if (rowNumber > OFFICE_PREVIEW_MAX_ROWS) {
              sheetTruncated = true;
              return false;
            }
            return;
          }
          case "c": {
            if (!inSheetData || rowNumber === 0) return;
            const reference = attrValue(event.attrs, "r");
            const declared = reference ? columnIndex(reference) : null;
            column = declared !== null && declared > column ? declared : column + 1;
            cellType = attrValue(event.attrs, "t");
            cellStyle = parseIntAttr(attrValue(event.attrs, "s")) ?? 0;
            value = "";
            inline = "";
            return;
          }
          case "v":
            inValue = inSheetData;
            return;
          case "rPh":
            phoneticDepth += 1;
            return;
          case "t":
            inInlineText = inSheetData && cellType === "inlineStr" && phoneticDepth === 0;
            return;
          default:
            return;
        }
      }
      switch (event.name) {
        case "sheetData":
          inSheetData = false;
          return false;
        case "v":
          inValue = false;
          return;
        case "t":
          inInlineText = false;
          return;
        case "rPh":
          phoneticDepth -= 1;
          return;
        case "c":
          if (inSheetData && rowNumber > 0) return finishCell();
          return;
        default:
          return;
      }
    }, signal, { partial: !part.complete });

    // Fill the empty rows and cells, which are holes in the arrays.
    const dense = Array.from(rows, (row) => Array.from(row ?? [], (text) => text ?? ""));
    sheets.push({ name: ref.name, hidden: ref.hidden, rows: dense, truncated: sheetTruncated });
    if (sheetTruncated) truncated = true;
  }

  return { kind: "spreadsheet", sheets, truncated: truncated || budget.truncated };
}
