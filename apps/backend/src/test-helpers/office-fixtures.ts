import JSZip from "jszip";

// Small DOCX and XLSX packages for tests. Each has only the parts that the
// preview reads, with the relationship layout that Word and Excel write.

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";

function relationships(rels: Array<{ id: string; type: string; target: string }>): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${PKG_REL}">${rels
    .map((rel) => `<Relationship Id="${rel.id}" Type="${REL}/${rel.type}" Target="${rel.target}"/>`)
    .join("")}</Relationships>`;
}

/** A DOCX with `body` as the content of `w:body`, and an optional styles part. */
export async function buildDocx(body: string, options: { styles?: string; extraFiles?: Record<string, string> } = {}): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("_rels/.rels", relationships([{ id: "rId1", type: "officeDocument", target: "word/document.xml" }]));
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W} xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:body>${body}</w:body></w:document>`
  );
  if (options.styles !== undefined) {
    zip.file("word/_rels/document.xml.rels", relationships([{ id: "rId1", type: "styles", target: "styles.xml" }]));
    zip.file("word/styles.xml", `<?xml version="1.0" encoding="UTF-8"?><w:styles ${W}>${options.styles}</w:styles>`);
  }
  for (const [name, content] of Object.entries(options.extraFiles ?? {})) zip.file(name, content);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

/** A paragraph with text, and optional paragraph properties. */
export function docxParagraph(text: string, props = ""): string {
  return `<w:p>${props ? `<w:pPr>${props}</w:pPr>` : ""}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
}

export type XlsxSheet = { name: string; rows: string; state?: "hidden" };

/** An XLSX with the given sheets (`rows` is the content of `sheetData`). */
export async function buildXlsx(
  sheets: XlsxSheet[],
  options: { sharedStrings?: string[]; styles?: string; date1904?: boolean } = {}
): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("_rels/.rels", relationships([{ id: "rId1", type: "officeDocument", target: "xl/workbook.xml" }]));
  const workbookRels = sheets.map((_, index) => ({
    id: `rId${index + 1}`,
    type: "worksheet",
    target: `worksheets/sheet${index + 1}.xml`
  }));
  if (options.sharedStrings) workbookRels.push({ id: "rIdS", type: "sharedStrings", target: "sharedStrings.xml" });
  if (options.styles) workbookRels.push({ id: "rIdT", type: "styles", target: "styles.xml" });
  zip.file("xl/_rels/workbook.xml.rels", relationships(workbookRels));
  zip.file(
    "xl/workbook.xml",
    `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL}">${
      options.date1904 ? '<workbookPr date1904="1"/>' : ""
    }<sheets>${sheets
      .map((sheet, index) => `<sheet name="${sheet.name}" sheetId="${index + 1}"${sheet.state ? ` state="${sheet.state}"` : ""} r:id="rId${index + 1}"/>`)
      .join("")}</sheets></workbook>`
  );
  sheets.forEach((sheet, index) => {
    zip.file(
      `xl/worksheets/sheet${index + 1}.xml`,
      `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheet.rows}</sheetData></worksheet>`
    );
  });
  if (options.sharedStrings) {
    zip.file(
      "xl/sharedStrings.xml",
      `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${options.sharedStrings
        .map((text) => `<si><t>${text}</t></si>`)
        .join("")}</sst>`
    );
  }
  if (options.styles) {
    zip.file("xl/styles.xml", `<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${options.styles}</styleSheet>`);
  }
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
