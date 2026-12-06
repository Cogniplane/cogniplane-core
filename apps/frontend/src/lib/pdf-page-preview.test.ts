import { describe, expect, it } from "vitest";

import { ApiError } from "./api-client";
import {
  describePdfPreviewError,
  isAbortError,
  parsePageNumber,
  PDF_ZOOM_LEVELS,
  PdfPageImageCache,
  zoomIn,
  zoomOut
} from "./pdf-page-preview";

const apiError = (status: number, code?: string) =>
  new ApiError({ status, code, method: "GET", path: "/artifacts/a/preview-pages/1", message: "server text" });

describe("zoom steps", () => {
  it("moves one step at a time and stops at each end", () => {
    expect(zoomIn(100)).toBe(125);
    expect(zoomOut(100)).toBe(75);
    expect(zoomIn(PDF_ZOOM_LEVELS.at(-1)!)).toBe(PDF_ZOOM_LEVELS.at(-1));
    expect(zoomOut(PDF_ZOOM_LEVELS[0])).toBe(PDF_ZOOM_LEVELS[0]);
  });

  it("goes through every level in both directions", () => {
    const up: number[] = [PDF_ZOOM_LEVELS[0]];
    while (zoomIn(up.at(-1)!) !== up.at(-1)) up.push(zoomIn(up.at(-1)!));
    expect(up).toEqual([...PDF_ZOOM_LEVELS]);

    const down: number[] = [PDF_ZOOM_LEVELS.at(-1)!];
    while (zoomOut(down.at(-1)!) !== down.at(-1)) down.push(zoomOut(down.at(-1)!));
    expect(down).toEqual([...PDF_ZOOM_LEVELS].reverse());
  });
});

describe("parsePageNumber", () => {
  it.each([["1", 1], [" 12 ", 12], ["007", 7]])("reads %j as a page of the preview", (text, page) => {
    expect(parsePageNumber(text, 12)).toBe(page);
  });

  it.each(["", "0", "13", "-2", "1.5", "2e1", "two", "1 2", "9999999"])("refuses %j", (text) => {
    expect(parsePageNumber(text, 12)).toBeNull();
  });
});

describe("describePdfPreviewError", () => {
  it.each([
    ["pdf_preview_too_large", "This PDF is too large to show as pages."],
    ["pdf_preview_failed", "The pages of this PDF cannot be shown."],
    ["not_a_pdf", "The pages of this file cannot be shown."]
  ])("%s means that the pages are unavailable, so the viewer shows the text", (code, message) => {
    expect(describePdfPreviewError(apiError(422, code))).toEqual({ kind: "unavailable", message });
  });

  it.each([
    [apiError(429, "limit_exceeded"), "Too many preview requests. Wait a moment, then try again."],
    [apiError(503, "pdf_preview_busy"), "The page preview is busy. Try again in a moment."],
    [apiError(404, "artifact_not_found"), "This file is not available. It was removed, or your access changed."],
    [apiError(409, "project_file_changed"), "The file changed. Try again."],
    [apiError(422, "artifact_not_ready"), "The page could not be loaded. Try again, or download the file."],
    [apiError(500), "The page could not be loaded. Try again, or download the file."],
    [new TypeError("Failed to fetch"), "The page could not be loaded. Try again, or download the file."]
  ])("a failure that can pass offers a retry and never shows the error text", (error, message) => {
    expect(describePdfPreviewError(error)).toEqual({ kind: "retry", message });
  });
});

describe("isAbortError", () => {
  it("is true only for the error of a cancelled request", () => {
    expect(isAbortError(new DOMException("The operation was aborted.", "AbortError"))).toBe(true);
    expect(isAbortError(new Error("network"))).toBe(false);
    expect(isAbortError("AbortError")).toBe(false);
  });
});

describe("PdfPageImageCache", () => {
  function tracked(maxPages: number) {
    const live = new Set<string>();
    let created = 0;
    const cache = new PdfPageImageCache(maxPages, {
      create: () => {
        const url = `blob:page-${created += 1}`;
        live.add(url);
        return url;
      },
      revoke: (url) => {
        live.delete(url);
      }
    });
    return { cache, live };
  }
  const image = new Blob(["png"], { type: "image/png" });

  it("keeps the pages shown last and releases the image of each page that it drops", () => {
    const { cache, live } = tracked(2);

    cache.add(1, image);
    cache.add(2, image);
    // Page 1 is shown again, so page 2 is now the oldest.
    cache.touch(1);
    cache.add(3, image);

    expect([...cache.snapshot().keys()]).toEqual([1, 3]);
    expect(cache.has(2)).toBe(false);
    expect(live).toEqual(new Set(cache.snapshot().values()));
    expect(live.size).toBe(2);
  });

  it("replaces the image of a page that is loaded again", () => {
    const { cache, live } = tracked(2);

    cache.add(1, image);
    const first = cache.snapshot().get(1);
    cache.add(1, image);

    expect(cache.snapshot().get(1)).not.toBe(first);
    expect(live).toEqual(new Set(cache.snapshot().values()));
  });

  it("releases every image when it is cleared, and a snapshot is a copy", () => {
    const { cache, live } = tracked(4);
    cache.add(1, image);
    cache.add(2, image);
    const before = cache.snapshot();

    cache.clear();

    expect(live.size).toBe(0);
    expect(cache.has(1)).toBe(false);
    expect(before.size).toBe(2);
    cache.touch(9);
    expect(cache.snapshot().size).toBe(0);
  });
});
