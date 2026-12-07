import JSZip from "jszip";
import { describe, expect, test } from "vitest";

import { inflateZipEntryBounded, inflateZipEntryPrefix, ZipEntryError, zipEntryCountExceeds } from "./bounded-zip.js";

async function entryOf(content: string | Buffer, compression: "STORE" | "DEFLATE" = "DEFLATE") {
  const zip = new JSZip();
  zip.file("part.xml", content, { compression });
  const archive = await JSZip.loadAsync(await zip.generateAsync({ type: "nodebuffer", compression }));
  return archive.file("part.xml")!;
}

const signal = () => new AbortController().signal;

describe("inflateZipEntryPrefix", () => {
  test("returns a whole small entry as complete", async () => {
    const result = await inflateZipEntryPrefix(await entryOf("<a>hello</a>"), 1024, signal());
    expect(result).toEqual({ bytes: Buffer.from("<a>hello</a>"), complete: true });
  });

  // JSZip compresses the fixture in JavaScript, which is slow under a full test run.
  test("stops at the limit for a bomb, without inflating all of it", { timeout: 30_000 }, async () => {
    const bomb = await entryOf(Buffer.alloc(32 * 1024 * 1024, 0x61));
    const before = process.memoryUsage().rss;
    const result = await inflateZipEntryPrefix(bomb, 1024 * 1024, signal());
    expect(result.complete).toBe(false);
    expect(result.bytes.byteLength).toBe(1024 * 1024);
    expect(process.memoryUsage().rss - before).toBeLessThan(16 * 1024 * 1024);
  });

  test("cuts a stored entry at the limit", async () => {
    const result = await inflateZipEntryPrefix(await entryOf("abcdefgh", "STORE"), 4, signal());
    expect(result).toEqual({ bytes: Buffer.from("abcd"), complete: false });
  });

  test("rejects with the reason of an aborted signal", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    await expect(inflateZipEntryPrefix(await entryOf("<a/>"), 1024, controller.signal)).rejects.toThrow("stop");
  });
});

describe("inflateZipEntryBounded and zipEntryCountExceeds", () => {
  test("refuses an entry that expands past its limit", async () => {
    const bomb = await entryOf(Buffer.alloc(10 * 1024 * 1024, 0x61));
    expect(() => inflateZipEntryBounded(bomb, 1024)).toThrow(ZipEntryError);
  });

  test("counts central directory records", async () => {
    const zip = new JSZip();
    for (let index = 0; index < 5; index += 1) zip.file(`f${index}.txt`, "x");
    const archive = await zip.generateAsync({ type: "nodebuffer" });
    expect(zipEntryCountExceeds(archive, 5)).toBe(false);
    expect(zipEntryCountExceeds(archive, 4)).toBe(true);
  });
});
