import { describe, expect, test } from "vitest";

import { attrValue, decodeXmlText, OfficeXmlError, scanXml, type XmlEvent } from "./office-xml.js";

async function events(xml: string): Promise<XmlEvent[]> {
  const seen: XmlEvent[] = [];
  await scanXml(xml, (event) => {
    seen.push(event);
  }, new AbortController().signal);
  return seen;
}

describe("scanXml", () => {
  test("reports start tags, end tags and decoded text by local name", async () => {
    expect(await events('﻿<?xml version="1.0"?><!-- note --><w:p a="1 > 0"><w:t>a &amp; b</w:t><w:br/><![CDATA[<raw>]]></w:p>'))
      .toEqual([
        { kind: "open", name: "p", attrs: ' a="1 > 0"', selfClosing: false },
        { kind: "open", name: "t", attrs: "", selfClosing: false },
        { kind: "text", text: "a & b" },
        { kind: "close", name: "t" },
        { kind: "open", name: "br", attrs: "", selfClosing: true },
        { kind: "close", name: "br" },
        { kind: "text", text: "<raw>" },
        { kind: "close", name: "p" }
      ]);
  });

  test("stops without an error at markup cut by a partial read", async () => {
    const seen: string[] = [];
    await scanXml('<a><b x="1"/><c y="', (event) => {
      if (event.kind === "open") seen.push(event.name);
    }, new AbortController().signal, { partial: true });
    expect(seen).toEqual(["a", "b"]);
    await expect(events('<a><b x="1"/><c y="')).rejects.toBeInstanceOf(OfficeXmlError);
  });

  test("stops when the handler returns false", async () => {
    const seen: string[] = [];
    await scanXml("<a><b/><c/></a>", (event) => {
      if (event.kind === "open") seen.push(event.name);
      return event.kind === "open" && event.name === "b" ? false : undefined;
    }, new AbortController().signal);
    expect(seen).toEqual(["a", "b"]);
  });

  test.each([
    ["a DTD", '<!DOCTYPE x [<!ENTITY e "e">]><x>&e;</x>'],
    ["a stray <", "<a>1 < 2</a>"],
    ["an attribute without a value", "<a b></a>"]
  ])("refuses %s", async (_name, xml) => {
    await expect(events(xml)).rejects.toBeInstanceOf(OfficeXmlError);
  });

  test("checks the signal while it scans", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    await expect(scanXml("<a/>".repeat(10_000), () => {}, controller.signal)).rejects.toThrow("stop");
  });
});

describe("attrValue and decodeXmlText", () => {
  test("never reads an attribute from inside the value of another", () => {
    expect(attrValue(` name="a r:id='rId2' b" r:id="rId1"`, "id")).toBe("rId1");
    expect(attrValue(` name="x id='evil'"`, "id")).toBeNull();
  });

  test("reads an attribute by local name only, not as part of a longer name", () => {
    expect(attrValue(' sheetId="1" r:id="rId2"', "id")).toBe("rId2");
    expect(attrValue(" name='A &amp; B'", "name")).toBe("A & B");
    expect(attrValue(' sheetId="1"', "id")).toBeNull();
  });

  test("decodes character references and keeps unknown entities", () => {
    expect(decodeXmlText("&#65;&#x42;&lt;&unknown;&#xD800;")).toBe("AB<&unknown;�");
  });
});
