import { setImmediate as yieldToEventLoop } from "node:timers/promises";

// A small XML scanner for the parts of an Office package (OOXML). It reads
// the markup that the preview needs and nothing else: no DTD, no external
// entity, no namespace resolution. Names are compared by their local part
// (after the prefix), because generators use different prefixes.

/** The XML of a part is not well formed, or uses a DTD. The message holds no file content. */
export class OfficeXmlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OfficeXmlError";
  }
}

export type XmlEvent =
  | { kind: "open"; name: string; attrs: string; selfClosing: boolean }
  | { kind: "close"; name: string }
  | { kind: "text"; text: string };

/** Return false to stop the scan. */
export type XmlEventHandler = (event: XmlEvent) => boolean | void;

// One token at the current position (sticky). The groups, in order:
// 1 CDATA, 2 declaration (`<!...>`), 3 end tag name, 4 start tag name,
// 5 start tag attributes, 6 self-closing slash, 7 text. Comments and
// processing instructions have no group. A position that matches nothing is
// malformed markup.
const TOKEN =
  /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!([^>]*)>|<\/([A-Za-z_][\w.:-]*)\s*>|<([A-Za-z_][\w.:-]*)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/y;

/** Tokens between two yields to the event loop. */
const TOKENS_PER_SLICE = 2048;

/**
 * Scans `xml` and calls `handler` for each start tag, end tag and text. Every
 * slice of tokens it yields to the event loop and checks `signal`, so a large
 * part does not block other requests and stops at the time budget.
 *
 * Throws `OfficeXmlError` for malformed markup or a DTD (OOXML forbids DTDs,
 * and refusing them removes entity expansion). With `partial`, `xml` is the
 * first part of a longer part: markup cut at the end stops the scan without
 * an error.
 */
export async function scanXml(
  xml: string,
  handler: XmlEventHandler,
  signal: AbortSignal,
  options: { partial?: boolean } = {}
): Promise<void> {
  TOKEN.lastIndex = 0;
  let position = 0;
  let tokens = 0;
  const source = xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml;
  while (position < source.length) {
    if (++tokens % TOKENS_PER_SLICE === 0) {
      await yieldToEventLoop();
      signal.throwIfAborted();
    }
    TOKEN.lastIndex = position;
    const match = TOKEN.exec(source);
    if (!match) {
      if (options.partial) return;
      throw new OfficeXmlError("The XML is not well formed.");
    }
    position = TOKEN.lastIndex;
    const [, cdata, declaration, endName, startName, attrs, slash, text] = match;
    let keepGoing: boolean | void = true;
    if (cdata !== undefined) {
      keepGoing = handler({ kind: "text", text: cdata });
    } else if (declaration !== undefined) {
      throw new OfficeXmlError("The XML has a document type declaration.");
    } else if (endName !== undefined) {
      keepGoing = handler({ kind: "close", name: localName(endName) });
    } else if (startName !== undefined) {
      const name = localName(startName);
      const selfClosing = slash === "/";
      keepGoing = handler({ kind: "open", name, attrs: attrs ?? "", selfClosing });
      if (keepGoing !== false && selfClosing) keepGoing = handler({ kind: "close", name });
    } else if (text !== undefined) {
      keepGoing = handler({ kind: "text", text: decodeXmlText(text) });
    }
    if (keepGoing === false) return;
  }
  signal.throwIfAborted();
}

export function localName(name: string): string {
  const colon = name.indexOf(":");
  return colon < 0 ? name : name.slice(colon + 1);
}

// One attribute. `TOKEN` checked that the attributes of a tag are a sequence
// of these, so a scan from the start reads each attribute in turn and never
// looks inside a quoted value.
const ATTRIBUTE = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/** The value of the attribute with this local name, or null. */
export function attrValue(attrs: string, name: string): string | null {
  ATTRIBUTE.lastIndex = 0;
  for (let match = ATTRIBUTE.exec(attrs); match; match = ATTRIBUTE.exec(attrs)) {
    if (localName(match[1]!) === name) return decodeXmlText(match[2] ?? match[3] ?? "");
  }
  return null;
}

const NAMED_ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: "\"", apos: "'" };

/** Decodes the predefined entities and character references. Other references stay as they are. */
export function decodeXmlText(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|lt|gt|amp|quot|apos);/g, (whole, ref: string) => {
    if (ref[0] !== "#") return NAMED_ENTITIES[ref] ?? whole;
    const code = ref[1] === "x" ? Number.parseInt(ref.slice(2), 16) : Number.parseInt(ref.slice(1), 10);
    const valid = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
    return valid ? String.fromCodePoint(code) : "�";
  });
}
