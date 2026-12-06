import { describe, expect, it } from "vitest";

import { gifBytes, jpegBytes, pngBytes, webpBytes, webpLosslessBytes, webpLossyBytes } from "../test-helpers/image-fixtures.js";
import { readImageInfo } from "./image-info.js";

describe("readImageInfo", () => {
  it("reads the size of a PNG image", () => {
    expect(readImageInfo(pngBytes(640, 480))).toEqual({ mimeType: "image/png", width: 640, height: 480, animated: false });
  });

  it("reads the size of a JPEG image after other segments and fill bytes", () => {
    expect(readImageInfo(jpegBytes(1920, 1080))).toEqual({ mimeType: "image/jpeg", width: 1920, height: 1080, animated: false });
    const base = jpegBytes(32, 16);
    const withFill = Buffer.concat([base.subarray(0, 2), Buffer.from([0xff]), base.subarray(2)]);
    expect(readImageInfo(withFill)).toMatchObject({ width: 32, height: 16 });
  });

  it("reads the size of each WebP variant", () => {
    expect(readImageInfo(webpBytes(8000, 3))).toEqual({ mimeType: "image/webp", width: 8000, height: 3, animated: false });
    expect(readImageInfo(webpLosslessBytes(300, 200))).toMatchObject({ mimeType: "image/webp", width: 300, height: 200 });
    expect(readImageInfo(webpLossyBytes(120, 90))).toMatchObject({ mimeType: "image/webp", width: 120, height: 90 });
  });

  it("reports an animated WebP image", () => {
    expect(readImageInfo(webpBytes(10, 10, { animated: true }))?.animated).toBe(true);
  });

  it("returns null for other formats and for text", () => {
    expect(readImageInfo(gifBytes(10, 10))).toBeNull();
    expect(readImageInfo(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(readImageInfo(Buffer.alloc(0))).toBeNull();
  });

  it("returns null for a header that is cut or has no size", () => {
    expect(readImageInfo(pngBytes(640, 480).subarray(0, 20))).toBeNull();
    expect(readImageInfo(pngBytes(0, 480))).toBeNull();
    expect(readImageInfo(jpegBytes(640, 480).subarray(0, 24))).toBeNull();
    expect(readImageInfo(webpBytes(10, 10).subarray(0, 28))).toBeNull();
    // A JPEG whose scan starts before a frame header.
    expect(readImageInfo(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0x00, 0x00]))).toBeNull();
    // A PNG signature that another chunk follows.
    const wrongChunk = pngBytes(640, 480);
    wrongChunk.write("IDAT", 12, "ascii");
    expect(readImageInfo(wrongChunk)).toBeNull();
  });

  it("reads a view into a larger buffer at its own offset", () => {
    const image = pngBytes(77, 55);
    const holder = Buffer.concat([Buffer.alloc(7, 0xaa), image]);
    expect(readImageInfo(new Uint8Array(holder.buffer, holder.byteOffset + 7, image.length))).toMatchObject({ width: 77, height: 55 });
  });
});
