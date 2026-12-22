const CELL_BREAK = "\u0000";

/**
 * Replaces each unquoted comma and line break with a NUL character. The result
 * has the same length as the input, so an offset in one is valid in the other.
 * PII patterns accept spaces and line breaks inside a match: on the raw text,
 * "250" at the end of a row and "1000002" at the start of the next one look
 * like a phone number. On the masked text, a match stays inside one cell.
 *
 * `bodyStart` is the offset of the first record after the header.
 */
export function maskCsvStructure(csvText: string): { masked: string; headerEnd: number; bodyStart: number } {
  const chunks: string[] = [];
  let copied = 0;
  let inQuotes = false;
  let headerEnd = -1;
  let bodyStart = csvText.length;
  for (let i = 0; i < csvText.length; i += 1) {
    const ch = csvText[i]!;
    if (ch === '"') {
      // An escaped quote ("") toggles twice, so the state stays correct.
      inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes || (ch !== "," && ch !== "\n" && ch !== "\r")) continue;
    chunks.push(csvText.slice(copied, i), CELL_BREAK);
    copied = i + 1;
    if (ch !== "," && headerEnd < 0) {
      headerEnd = i;
      bodyStart = ch === "\r" && csvText[i + 1] === "\n" ? i + 2 : i + 1;
    }
  }
  chunks.push(csvText.slice(copied));
  return { masked: chunks.join(""), headerEnd: headerEnd < 0 ? csvText.length : headerEnd, bodyStart };
}
