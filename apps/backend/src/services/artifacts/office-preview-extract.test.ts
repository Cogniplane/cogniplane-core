import JSZip from "jszip";
import { describe, expect, test } from "vitest";
import { DOCX_MIME_TYPE, XLSX_MIME_TYPE } from "@cogniplane/shared-types";

import { buildDocx, buildXlsx, docxParagraph } from "../../test-helpers/office-fixtures.js";
import {
  columnIndex,
  dateStyleOfFormatCode,
  extractOfficePreview,
  formatExcelDate,
  OFFICE_PREVIEW_MAX_BLOCKS,
  OFFICE_PREVIEW_MAX_CELLS,
  OFFICE_PREVIEW_MAX_CELL_CHARS,
  OFFICE_PREVIEW_MAX_COLUMNS,
  OFFICE_PREVIEW_MAX_PART_BYTES,
  OFFICE_PREVIEW_MAX_ROWS,
  OFFICE_PREVIEW_MAX_SHEETS,
  OFFICE_PREVIEW_MAX_TEXT_CHARS,
  OfficeExtractError,
  resolvePartPath
} from "./office-preview-extract.js";

const signal = () => new AbortController().signal;

describe("extractOfficePreview: DOCX", () => {
  test("keeps headings, paragraphs, list items and tables in document order", async () => {
    const styles = `
      <w:style w:type="paragraph" w:styleId="Titre1"><w:name w:val="heading 1"/></w:style>
      <w:style w:type="paragraph" w:styleId="Sous"><w:name w:val="Custom"/><w:pPr><w:outlineLvl w:val="2"/></w:pPr></w:style>
      <w:style w:type="paragraph" w:styleId="DocTitle"><w:name w:val="Title"/></w:style>`;
    const body = [
      docxParagraph("Quarterly plan", '<w:pStyle w:val="DocTitle"/>'),
      docxParagraph("Goals", '<w:pStyle w:val="Titre1"/>'),
      docxParagraph("Details", '<w:pStyle w:val="Sous"/>'),
      docxParagraph("Ship the &lt;preview&gt; &amp; tests"),
      docxParagraph("First", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="3"/></w:numPr>'),
      docxParagraph("Nested", '<w:numPr><w:ilvl w:val="1"/><w:numId w:val="3"/></w:numPr>'),
      docxParagraph("Not a list", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="0"/></w:numPr>'),
      `<w:tbl><w:tblPr/><w:tr><w:tc>${docxParagraph("Name")}</w:tc><w:tc>${docxParagraph("Owner")}</w:tc></w:tr>`,
      `<w:tr><w:tc>${docxParagraph("Preview")}${docxParagraph("second line")}</w:tc></w:tr></w:tbl>`,
      "<w:p/>",
      '<w:p><w:r><w:t>A</w:t><w:tab/><w:t>B</w:t><w:br/><w:t>C</w:t></w:r></w:p>'
    ].join("");

    const preview = await extractOfficePreview(await buildDocx(body, { styles }), DOCX_MIME_TYPE, signal());

    expect(preview).toEqual({
      kind: "document",
      truncated: false,
      blocks: [
        { type: "heading", level: 1, text: "Quarterly plan" },
        { type: "heading", level: 1, text: "Goals" },
        { type: "heading", level: 3, text: "Details" },
        { type: "paragraph", text: "Ship the <preview> & tests" },
        { type: "listItem", level: 0, text: "First" },
        { type: "listItem", level: 1, text: "Nested" },
        { type: "paragraph", text: "Not a list" },
        { type: "table", rows: [["Name", "Owner"], ["Preview\nsecond line", ""]] },
        { type: "paragraph", text: "A\tB\nC" }
      ]
    });
  });

  test("reads Heading styles by their id when the file has no styles part", async () => {
    const preview = await extractOfficePreview(
      await buildDocx(docxParagraph("Intro", '<w:pStyle w:val="Heading2"/>')),
      DOCX_MIME_TYPE,
      signal()
    );
    expect(preview).toEqual({ kind: "document", truncated: false, blocks: [{ type: "heading", level: 2, text: "Intro" }] });
  });

  test("leaves out field codes, deleted text, the fallback copy of a text box and earlier properties", async () => {
    const body = [
      '<w:p><w:r><w:instrText>PAGE \\* MERGEFORMAT</w:instrText></w:r><w:r><w:t>Shown</w:t></w:r>',
      '<w:del><w:r><w:delText>Deleted</w:delText></w:r></w:del></w:p>',
      '<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:txbxContent>',
      docxParagraph("Box text"),
      "</w:txbxContent></mc:Choice><mc:Fallback><w:txbxContent>",
      docxParagraph("Box text"),
      "</w:txbxContent></mc:Fallback></mc:AlternateContent></w:r></w:p>",
      '<w:p><w:pPr><w:pPrChange><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr></w:pPrChange></w:pPr><w:r><w:t>Plain</w:t></w:r></w:p>'
    ].join("");

    const preview = await extractOfficePreview(await buildDocx(body), DOCX_MIME_TYPE, signal());

    expect(preview).toEqual({
      kind: "document",
      truncated: false,
      blocks: [
        { type: "paragraph", text: "Shown" },
        { type: "paragraph", text: "Box text" },
        { type: "paragraph", text: "Plain" }
      ]
    });
  });

  test("stops at the block limit and marks the preview truncated", async () => {
    const body = Array.from({ length: OFFICE_PREVIEW_MAX_BLOCKS + 5 }, (_, index) => docxParagraph(`Line ${index}`)).join("");
    const preview = await extractOfficePreview(await buildDocx(body), DOCX_MIME_TYPE, signal());
    expect(preview.kind).toBe("document");
    if (preview.kind !== "document") return;
    expect(preview.blocks).toHaveLength(OFFICE_PREVIEW_MAX_BLOCKS);
    expect(preview.truncated).toBe(true);
  });
});

describe("extractOfficePreview: XLSX", () => {
  test("shows each worksheet as a grid from A1, with shared, inline, number, boolean and error values", async () => {
    const rows = `
      <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
      <row r="2"><c r="A2" t="inlineStr"><is><t>Inline</t></is></c><c r="C2"><v>0.30000000000000004</v></c></row>
      <row r="4"><c r="B4" t="b"><v>1</v></c><c r="C4" t="e"><v>#DIV/0!</v></c><c r="D4" t="str"><f>A1</f><v>Name</v></c></row>`;
    const file = await buildXlsx(
      [{ name: "Data", rows }, { name: "Secret", rows: '<row r="1"><c r="A1"><v>7</v></c></row>', state: "hidden" }],
      { sharedStrings: ["Name", "Q&amp;A"] }
    );

    const preview = await extractOfficePreview(file, XLSX_MIME_TYPE, signal());

    expect(preview).toEqual({
      kind: "spreadsheet",
      truncated: false,
      sheets: [
        {
          name: "Data",
          hidden: false,
          truncated: false,
          rows: [["Name", "Q&A"], ["Inline", "", "0.3"], [], ["", "TRUE", "#DIV/0!", "Name"]]
        },
        { name: "Secret", hidden: true, truncated: false, rows: [["7"]] }
      ]
    });
  });

  test("shows numbers in a date format as ISO dates and times, and elapsed formats as totals", async () => {
    // The `dxfs` format reuses id 165: it must not change the cell format.
    const styles = `<numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm"/><numFmt numFmtId="165" formatCode="[h]:mm"/></numFmts>
      <cellStyleXfs count="1"><xf numFmtId="14"/></cellStyleXfs>
      <cellXfs count="7"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="20"/><xf numFmtId="165"/><xf numFmtId="46"/><xf numFmtId="31"/></cellXfs>
      <dxfs count="1"><dxf><numFmt numFmtId="165" formatCode="0.00"/></dxf></dxfs>`;
    const rows = `<row r="1"><c r="A1"><v>45000</v></c><c r="B1" s="1"><v>45000</v></c><c r="C1" s="2"><v>45000.5</v></c><c r="D1" s="3"><v>0.75</v></c><c r="E1" s="4"><v>1.5</v></c><c r="F1" s="5"><v>1.5</v></c><c r="G1" s="6"><v>45000</v></c></row>`;
    const preview = await extractOfficePreview(await buildXlsx([{ name: "Dates", rows }], { styles }), XLSX_MIME_TYPE, signal());
    expect(preview.kind === "spreadsheet" && preview.sheets[0]!.rows).toEqual([
      ["45000", "2023-03-15", "2023-03-15 12:00:00", "18:00:00", "36:00", "36:00:00", "2023-03-15"]
    ]);
  });

  // A large fixture: slow to build under a full test run.
  test("previews the first rows of a sheet larger than the part limit", { timeout: 30_000 }, async () => {
    const row = (n: number) => `<row r="${n}">${[0, 1, 2, 3, 4, 5, 6, 7].map((c) => `<c r="${String.fromCharCode(65 + c)}${n}"><v>${n * 1000 + c}.125</v></c>`).join("")}</row>`;
    let rows = "";
    for (let n = 1; rows.length < OFFICE_PREVIEW_MAX_PART_BYTES * 1.5; n += 1) rows += row(n);
    const preview = await extractOfficePreview(await buildXlsx([{ name: "Big", rows }]), XLSX_MIME_TYPE, signal());
    if (preview.kind !== "spreadsheet") throw new Error("not a spreadsheet");
    expect(preview.truncated).toBe(true);
    expect(preview.sheets[0]!.truncated).toBe(true);
    expect(preview.sheets[0]!.rows).toHaveLength(OFFICE_PREVIEW_MAX_ROWS);
    expect(preview.sheets[0]!.rows[0]).toEqual(["1000.125", "1001.125", "1002.125", "1003.125", "1004.125", "1005.125", "1006.125", "1007.125"]);
  });

  test("marks a sheet truncated past the row and column limits", async () => {
    const lastColumn = OFFICE_PREVIEW_MAX_COLUMNS; // zero-based: the first column over the limit
    const letters = (index: number) => {
      let name = "";
      for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
      return name;
    };
    const rows = [
      `<row r="1"><c r="A1"><v>1</v></c><c r="${letters(lastColumn)}1"><v>2</v></c></row>`,
      `<row r="${OFFICE_PREVIEW_MAX_ROWS + 1}"><c r="A${OFFICE_PREVIEW_MAX_ROWS + 1}"><v>3</v></c></row>`
    ].join("");
    const preview = await extractOfficePreview(await buildXlsx([{ name: "Wide", rows }]), XLSX_MIME_TYPE, signal());
    expect(preview).toEqual({
      kind: "spreadsheet",
      truncated: true,
      sheets: [{ name: "Wide", hidden: false, truncated: true, rows: [["1"]] }]
    });
  });

  test("cuts a long cell and keeps at most the sheet limit", async () => {
    const long = "x".repeat(OFFICE_PREVIEW_MAX_CELL_CHARS + 50);
    const sheets = Array.from({ length: OFFICE_PREVIEW_MAX_SHEETS + 1 }, (_, index) => ({
      name: `S${index}`,
      rows: `<row r="1"><c r="A1" t="inlineStr"><is><t>${index === 0 ? long : "v"}</t></is></c></row>`
    }));
    const preview = await extractOfficePreview(await buildXlsx(sheets), XLSX_MIME_TYPE, signal());
    if (preview.kind !== "spreadsheet") throw new Error("not a spreadsheet");
    expect(preview.sheets).toHaveLength(OFFICE_PREVIEW_MAX_SHEETS);
    expect(preview.truncated).toBe(true);
    const cell = preview.sheets[0]!.rows[0]![0]!;
    expect(cell.length).toBe(OFFICE_PREVIEW_MAX_CELL_CHARS + 1);
    expect(cell.endsWith("…")).toBe(true);
  });
});

describe("extractOfficePreview: refused files", () => {
  test("refuses bytes that are not a zip package", async () => {
    await expect(extractOfficePreview(Buffer.from("not a zip"), DOCX_MIME_TYPE, signal()))
      .rejects.toBeInstanceOf(OfficeExtractError);
  });

  test("refuses a package without the main part, and a DOCX sent as an XLSX", async () => {
    const zip = new JSZip();
    zip.file("readme.txt", "hello");
    const empty = await zip.generateAsync({ type: "nodebuffer" });
    await expect(extractOfficePreview(empty, DOCX_MIME_TYPE, signal())).rejects.toBeInstanceOf(OfficeExtractError);
    const docx = await buildDocx(docxParagraph("Hello"));
    await expect(extractOfficePreview(docx, XLSX_MIME_TYPE, signal())).rejects.toBeInstanceOf(OfficeExtractError);
  });

  test("refuses a type with no Office preview", async () => {
    const docx = await buildDocx(docxParagraph("Hello"));
    await expect(
      extractOfficePreview(docx, "application/vnd.openxmlformats-officedocument.presentationml.presentation", signal())
    ).rejects.toBeInstanceOf(OfficeExtractError);
  });

  test("refuses a part with a document type declaration, so no entity is expanded", async () => {
    const zip = new JSZip();
    zip.file("_rels/.rels", '<?xml version="1.0"?><Relationships xmlns="x"><Relationship Id="r" Type="x/officeDocument" Target="word/document.xml"/></Relationships>');
    zip.file(
      "word/document.xml",
      '<?xml version="1.0"?><!DOCTYPE d [<!ENTITY a "aaaaaaaaaa">]><w:document xmlns:w="w"><w:body><w:p><w:r><w:t>&a;</w:t></w:r></w:p></w:body></w:document>'
    );
    const file = await zip.generateAsync({ type: "nodebuffer" });
    await expect(extractOfficePreview(file, DOCX_MIME_TYPE, signal())).rejects.toThrow("document type declaration");
  });

  test("refuses malformed XML", async () => {
    const file = await buildDocx("<w:p><w:r><w:t>broken</w:t></w:r></w:p><w:p <");
    await expect(extractOfficePreview(file, DOCX_MIME_TYPE, signal())).rejects.toBeInstanceOf(OfficeExtractError);
  });


  test("reads the first part of a part larger than the part limit, without inflating all of it", async () => {
    const huge = `<w:p><w:r><w:t>${"a".repeat(OFFICE_PREVIEW_MAX_PART_BYTES + 1024)}</w:t></w:r></w:p>`;
    const file = await buildDocx(huge);
    expect(file.byteLength).toBeLessThan(OFFICE_PREVIEW_MAX_PART_BYTES / 100);
    const preview = await extractOfficePreview(file, DOCX_MIME_TYPE, signal());
    if (preview.kind !== "document") throw new Error("not a document");
    expect(preview.truncated).toBe(true);
    expect(preview.blocks).toHaveLength(1);
    expect(preview.blocks[0]!.type).toBe("paragraph");
    expect(JSON.stringify(preview).length).toBeLessThan(OFFICE_PREVIEW_MAX_TEXT_CHARS + 1_000);
  });

  test("takes linear time on a long run of whitespace in a paragraph", { timeout: 30_000 }, async () => {
    // /\s+$/ took 46 s on this 4 KB file; linear time is about 0.1 s. The
    // bound leaves room for a loaded test machine.
    const body = `<w:p><w:r>${"<w:tab/>".repeat(300_000)}<w:t>x</w:t></w:r></w:p>`;
    const started = Date.now();
    const preview = await extractOfficePreview(await buildDocx(body), DOCX_MIME_TYPE, signal());
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(preview.kind === "document" && preview.blocks[0]).toMatchObject({ type: "paragraph" });
  });

  test("counts the empty cells of document tables against the cell limit", async () => {
    // 400 tables, each one wide row and 999 narrow rows: a 23 KB file that
    // gave 20 million padded cells.
    const wide = `<w:tr>${"<w:tc/>".repeat(50)}</w:tr>`;
    const narrow = "<w:tr><w:tc/></w:tr>".repeat(999);
    const body = `<w:tbl>${wide}${narrow}</w:tbl>`.repeat(400);
    const preview = await extractOfficePreview(await buildDocx(body), DOCX_MIME_TYPE, signal());
    if (preview.kind !== "document") throw new Error("not a document");
    const cells = preview.blocks.reduce((sum, block) => sum + (block.type === "table" ? block.rows.flat().length : 0), 0);
    expect(cells).toBeLessThanOrEqual(OFFICE_PREVIEW_MAX_CELLS);
    expect(preview.truncated).toBe(true);
  });

  test("counts the empty cells of sheets against the cell limit", async () => {
    // Each row has one value in the last column that the preview shows.
    const last = String.fromCharCode(64 + Math.floor(OFFICE_PREVIEW_MAX_COLUMNS / 26)) + String.fromCharCode(65 + ((OFFICE_PREVIEW_MAX_COLUMNS - 1) % 26));
    const rows = Array.from({ length: OFFICE_PREVIEW_MAX_ROWS }, (_, i) => `<row r="${i + 1}"><c r="${last}${i + 1}"><v>1</v></c></row>`).join("");
    const sheets = Array.from({ length: 3 }, (_, i) => ({ name: `S${i}`, rows }));
    const preview = await extractOfficePreview(await buildXlsx(sheets), XLSX_MIME_TYPE, signal());
    if (preview.kind !== "spreadsheet") throw new Error("not a spreadsheet");
    expect(preview.sheets[0]!.rows[0]).toHaveLength(OFFICE_PREVIEW_MAX_COLUMNS);
    const cells = preview.sheets.reduce((sum, sheet) => sum + sheet.rows.flat().length, 0);
    expect(cells).toBeLessThanOrEqual(OFFICE_PREVIEW_MAX_CELLS);
    expect(preview.truncated).toBe(true);
  });

  test("stops when the signal aborts", async () => {
    const controller = new AbortController();
    controller.abort(new Error("budget"));
    const body = Array.from({ length: 5_000 }, () => docxParagraph("Line")).join("");
    await expect(extractOfficePreview(await buildDocx(body), DOCX_MIME_TYPE, controller.signal)).rejects.toThrow("budget");
  });
});

describe("office preview helpers", () => {
  test("resolves relationship targets against their source part", () => {
    expect(resolvePartPath("", "word/document.xml")).toBe("word/document.xml");
    expect(resolvePartPath("xl/workbook.xml", "worksheets/sheet1.xml")).toBe("xl/worksheets/sheet1.xml");
    expect(resolvePartPath("xl/workbook.xml", "/xl/worksheets/sheet2.xml")).toBe("xl/worksheets/sheet2.xml");
    expect(resolvePartPath("xl/workbook.xml", "../../../etc/passwd")).toBe("etc/passwd");
  });

  test("reads column letters", () => {
    expect(columnIndex("A1")).toBe(0);
    expect(columnIndex("Z9")).toBe(25);
    expect(columnIndex("AA10")).toBe(26);
    expect(columnIndex("1A")).toBeNull();
  });

  test("tells date formats from number formats", () => {
    expect(dateStyleOfFormatCode("yyyy-mm-dd")).toEqual({ date: true, time: false, elapsed: null, seconds: false });
    expect(dateStyleOfFormatCode("[h]:mm:ss")).toEqual({ date: false, time: true, elapsed: "h", seconds: true });
    expect(dateStyleOfFormatCode("[mm]:ss")).toEqual({ date: false, time: true, elapsed: "m", seconds: true });
    expect(dateStyleOfFormatCode('[$-409]d"."m"."yyyy')).toEqual({ date: true, time: false, elapsed: null, seconds: false });
    expect(dateStyleOfFormatCode("mmm")).toEqual({ date: true, time: false, elapsed: null, seconds: false });
    expect(dateStyleOfFormatCode('#,##0.00 "days"')).toBeNull();
    expect(dateStyleOfFormatCode("[Red]0.00")).toBeNull();
    expect(dateStyleOfFormatCode("General")).toBeNull();
  });

  test("shows elapsed time formats as the total time", () => {
    const hours = { date: false, time: true, elapsed: "h", seconds: false } as const;
    expect(formatExcelDate(1.5, hours, false)).toBe("36:00");
    expect(formatExcelDate(1.5, { ...hours, seconds: true }, false)).toBe("36:00:00");
    expect(formatExcelDate(0.1, { ...hours, elapsed: "m", seconds: true }, false)).toBe("144:00");
    expect(formatExcelDate(0.001, { ...hours, elapsed: "s" }, false)).toBe("86");
  });

  test("converts serial numbers in both date systems", () => {
    const date = { date: true, time: false, elapsed: null, seconds: false };
    expect(formatExcelDate(1, date, false)).toBe("1900-01-01");
    expect(formatExcelDate(59, date, false)).toBe("1900-02-28");
    expect(formatExcelDate(60, date, false)).toBe("1900-02-29");
    expect(formatExcelDate(61, date, false)).toBe("1900-03-01");
    expect(formatExcelDate(0, date, true)).toBe("1904-01-01");
    expect(formatExcelDate(-1, date, false)).toBeNull();
    expect(formatExcelDate(0.999999999, { date: true, time: true, elapsed: null, seconds: true }, false)).toBe("1900-01-01 00:00:00");
  });
});
