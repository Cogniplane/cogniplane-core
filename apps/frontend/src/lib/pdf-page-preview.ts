import type { PdfPreviewInfo } from "@cogniplane/shared-types";

import { ApiError } from "./api-client";

/**
 * Where the PDF page viewer gets its data. The artifact preview and the
 * project file version preview each supply one. Every call goes to the
 * backend, which checks access each time.
 */
export type PdfPageSource = {
  /** Identifies the document. A viewer is mounted for one key. */
  key: string;
  loadInfo(signal: AbortSignal): Promise<PdfPreviewInfo>;
  /** One page (1 is the first) as an image. */
  loadPage(pageNumber: number, signal: AbortSignal): Promise<Blob>;
  /** The extracted text: the fallback when pages cannot be shown. */
  loadText(signal: AbortSignal): Promise<string>;
};

/** Zoom steps in percent. 100 fits the page to the width of the viewer. */
export const PDF_ZOOM_LEVELS = [50, 75, 100, 125, 150, 200, 300] as const;
export const PDF_DEFAULT_ZOOM = 100;

export function zoomIn(zoom: number): number {
  return PDF_ZOOM_LEVELS.find((level) => level > zoom) ?? zoom;
}

export function zoomOut(zoom: number): number {
  return PDF_ZOOM_LEVELS.filter((level) => level < zoom).at(-1) ?? zoom;
}

/**
 * The page that the text of the page field names, or null when the text is
 * not a whole page number of the preview.
 */
export function parsePageNumber(text: string, pageCount: number): number | null {
  const trimmed = text.trim();
  if (!/^\d{1,6}$/.test(trimmed)) return null;
  const page = Number(trimmed);
  return page >= 1 && page <= pageCount ? page : null;
}

/**
 * What the viewer does about a failed load.
 * - `unavailable`: the backend cannot show the pages of this file. The viewer
 *   shows the extracted text.
 * - `retry`: the failure can pass. The viewer offers a retry, the text and
 *   the download.
 */
export type PdfPreviewProblem = { kind: "unavailable" | "retry"; message: string };

const UNAVAILABLE_MESSAGES: Record<string, string> = {
  pdf_preview_too_large: "This PDF is too large to show as pages.",
  pdf_preview_failed: "The pages of this PDF cannot be shown.",
  not_a_pdf: "The pages of this file cannot be shown."
};

/** Fixed text for each failure; the text of the error is not shown. */
export function describePdfPreviewError(error: unknown): PdfPreviewProblem {
  if (error instanceof ApiError) {
    const unavailable = error.code ? UNAVAILABLE_MESSAGES[error.code] : undefined;
    if (unavailable) return { kind: "unavailable", message: unavailable };
    if (error.status === 429) {
      return { kind: "retry", message: "Too many preview requests. Wait a moment, then try again." };
    }
    if (error.code === "pdf_preview_busy") {
      return { kind: "retry", message: "The page preview is busy. Try again in a moment." };
    }
    if (error.status === 404) {
      return { kind: "retry", message: "This file is not available. It was removed, or your access changed." };
    }
    if (error.code === "project_file_changed") {
      return { kind: "retry", message: "The file changed. Try again." };
    }
  }
  return { kind: "retry", message: "The page could not be loaded. Try again, or download the file." };
}

/** True for the error of a request that the viewer cancelled itself. */
export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

type ObjectUrls = { create(blob: Blob): string; revoke(url: string): void };

const browserObjectUrls: ObjectUrls = {
  create: (blob) => URL.createObjectURL(blob),
  revoke: (url) => URL.revokeObjectURL(url)
};

/**
 * The page images that one viewer holds, as object URLs. It keeps the pages
 * shown last, up to `maxPages`, and releases the URL of each page that it
 * drops, so a long document does not fill the memory of the browser.
 */
export class PdfPageImageCache {
  private readonly pages = new Map<number, string>();

  constructor(
    private readonly maxPages = 6,
    private readonly urls: ObjectUrls = browserObjectUrls
  ) {}

  has(pageNumber: number): boolean {
    return this.pages.has(pageNumber);
  }

  /** Marks the page as shown last, so it is the last one to be dropped. */
  touch(pageNumber: number): void {
    const url = this.pages.get(pageNumber);
    if (url === undefined) return;
    this.pages.delete(pageNumber);
    this.pages.set(pageNumber, url);
  }

  add(pageNumber: number, image: Blob): void {
    const previous = this.pages.get(pageNumber);
    if (previous !== undefined) {
      this.pages.delete(pageNumber);
      this.urls.revoke(previous);
    }
    this.pages.set(pageNumber, this.urls.create(image));
    while (this.pages.size > this.maxPages) {
      const [oldest, url] = this.pages.entries().next().value as [number, string];
      this.pages.delete(oldest);
      this.urls.revoke(url);
    }
  }

  /** A copy for React state: page number to object URL. */
  snapshot(): ReadonlyMap<number, string> {
    return new Map(this.pages);
  }

  clear(): void {
    for (const url of this.pages.values()) this.urls.revoke(url);
    this.pages.clear();
  }
}
