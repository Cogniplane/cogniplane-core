"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Download, ZoomIn, ZoomOut } from "lucide-react";
import type { PdfPreviewInfo } from "@cogniplane/shared-types";

import { Button } from "./ui/button";
import { Input } from "./ui/input";
import {
  describePdfPreviewError,
  isAbortError,
  parsePageNumber,
  PDF_DEFAULT_ZOOM,
  PdfPageImageCache,
  zoomIn,
  zoomOut,
  type PdfPageSource
} from "../lib/pdf-page-preview";

// The same lazy chunk as the code fallback of the preview modal.
const CodeBlock = dynamic(() => import("./artifact-code-block"), { ssr: false });

type TextState = { ok: true; value: string } | { ok: false } | null;

/**
 * Shows the pages of a PDF as images that the backend renders, one page at a
 * time, with page navigation and zoom. The Text view shows the extracted
 * text. It is also the fallback: when the backend cannot show the pages of a
 * file, the viewer changes to it and says why.
 *
 * Mount it with `key={source.key}`, so each document starts on page 1.
 */
export function PdfPageViewer(props: {
  source: PdfPageSource;
  /** The file name, for the text alternative of a page image. */
  name: string;
  onDownload?: () => void;
}) {
  const { source, name, onDownload } = props;
  const [view, setView] = useState<"pages" | "text">("pages");
  const [info, setInfo] = useState<PdfPreviewInfo | null>(null);
  const [page, setPage] = useState(1);
  const [pageText, setPageText] = useState("1");
  const [zoom, setZoom] = useState<number>(PDF_DEFAULT_ZOOM);
  const [images, setImages] = useState<ReadonlyMap<number, string>>(() => new Map());
  // A failure that can pass. The page view shows it with a retry.
  const [problem, setProblem] = useState<string | null>(null);
  // Why the viewer changed to the text by itself.
  const [textNotice, setTextNotice] = useState<string | null>(null);
  const [text, setText] = useState<TextState>(null);
  const cacheRef = useRef<PdfPageImageCache | null>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  const textButtonRef = useRef<HTMLButtonElement>(null);
  const pageFieldId = useId();
  const pageCountId = useId();

  const fail = useCallback((error: unknown) => {
    if (isAbortError(error)) return;
    const described = describePdfPreviewError(error);
    if (described.kind === "unavailable") {
      // The page controls go away with the pages. When the focus is on one of
      // them, it moves to the Text button, so the keyboard does not lose its place.
      if (viewerRef.current?.contains(document.activeElement)) textButtonRef.current?.focus();
      setTextNotice(`${described.message} The extracted text is shown.`);
      setView("text");
    } else {
      setProblem(described.message);
    }
  }, []);

  // The object URLs hold the page images in memory until they are released.
  useEffect(() => () => {
    cacheRef.current?.clear();
    cacheRef.current = null;
  }, []);

  useEffect(() => {
    if (view !== "pages" || info || problem) return;
    const controller = new AbortController();
    source.loadInfo(controller.signal).then(
      (loaded) => {
        if (!controller.signal.aborted) setInfo(loaded);
      },
      (error: unknown) => {
        if (!controller.signal.aborted) fail(error);
      }
    );
    return () => controller.abort();
  }, [source, view, info, problem, fail]);

  useEffect(() => {
    if (view !== "pages" || !info || problem) return;
    const cache = (cacheRef.current ??= new PdfPageImageCache());
    if (cache.has(page)) {
      cache.touch(page);
      return;
    }
    const controller = new AbortController();
    source.loadPage(page, controller.signal).then(
      (image) => {
        if (controller.signal.aborted) return;
        if (image.type !== "image/png") {
          fail(new Error("The page is not an image."));
          return;
        }
        cache.add(page, image);
        setImages(cache.snapshot());
      },
      (error: unknown) => {
        if (!controller.signal.aborted) fail(error);
      }
    );
    return () => controller.abort();
  }, [source, view, info, page, problem, fail]);

  useEffect(() => {
    if (view !== "text" || text) return;
    const controller = new AbortController();
    source.loadText(controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setText({ ok: true, value });
      },
      (error: unknown) => {
        if (!controller.signal.aborted && !isAbortError(error)) setText({ ok: false });
      }
    );
    return () => controller.abort();
  }, [source, view, text]);

  const pageCount = info?.previewPageCount ?? 0;
  const imageUrl = images.get(page);

  const goToPage = (next: number) => {
    if (next < 1 || next > pageCount) return;
    setPage(next);
    setPageText(String(next));
    setProblem(null);
  };
  const commitPageText = () => {
    const parsed = parsePageNumber(pageText, pageCount);
    if (parsed === null) setPageText(String(page));
    else goToPage(parsed);
  };
  const showPages = () => {
    setTextNotice(null);
    setProblem(null);
    setView("pages");
  };

  const status = view !== "pages" || problem
    ? ""
    : !info
      ? "Loading the pages…"
      : imageUrl
        ? `Page ${page} of ${pageCount}`
        : `Loading page ${page} of ${pageCount}…`;

  return (
    <div ref={viewerRef} className="flex flex-col gap-3">
      <div role="group" aria-label="PDF preview controls" className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div role="group" aria-label="View" className="flex items-center gap-1">
          <Button type="button" size="sm" variant={view === "pages" ? "secondary" : "ghost"}
            aria-pressed={view === "pages"} onClick={showPages}>
            Pages
          </Button>
          <Button ref={textButtonRef} type="button" size="sm" variant={view === "text" ? "secondary" : "ghost"}
            aria-pressed={view === "text"} onClick={() => setView("text")}>
            Text
          </Button>
        </div>

        {view === "pages" && info ? (
          <>
            <div className="flex items-center gap-1">
              <Button type="button" size="icon-sm" variant="outline" aria-label="Previous page"
                disabled={page <= 1} onClick={() => goToPage(page - 1)}>
                <ChevronLeft aria-hidden="true" />
              </Button>
              <label htmlFor={pageFieldId} className="sr-only">Page number</label>
              <Input id={pageFieldId} inputMode="numeric" autoComplete="off" value={pageText}
                aria-describedby={pageCountId}
                onChange={(event) => setPageText(event.target.value)}
                onBlur={commitPageText}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  commitPageText();
                }}
                className="h-8 w-14 px-1 text-center tabular-nums md:text-sm" />
              <span id={pageCountId} className="whitespace-nowrap text-sm text-on-surface-variant">of {pageCount}</span>
              <Button type="button" size="icon-sm" variant="outline" aria-label="Next page"
                disabled={page >= pageCount} onClick={() => goToPage(page + 1)}>
                <ChevronRight aria-hidden="true" />
              </Button>
            </div>

            <div className="flex items-center gap-1">
              <Button type="button" size="icon-sm" variant="outline" aria-label="Zoom out"
                disabled={zoomOut(zoom) === zoom} onClick={() => setZoom(zoomOut(zoom))}>
                <ZoomOut aria-hidden="true" />
              </Button>
              <span aria-live="polite" aria-atomic="true" className="w-12 text-center text-sm tabular-nums">
                <span className="sr-only">Zoom </span>{zoom}%
              </span>
              <Button type="button" size="icon-sm" variant="outline" aria-label="Zoom in"
                disabled={zoomIn(zoom) === zoom} onClick={() => setZoom(zoomIn(zoom))}>
                <ZoomIn aria-hidden="true" />
              </Button>
              <Button type="button" size="sm" variant="ghost" disabled={zoom === PDF_DEFAULT_ZOOM}
                onClick={() => setZoom(PDF_DEFAULT_ZOOM)}>
                Fit width
              </Button>
            </div>
          </>
        ) : null}

        {onDownload ? (
          <Button type="button" size="sm" variant="outline" className="ml-auto" onClick={onDownload}>
            <Download aria-hidden="true" />
            Download
          </Button>
        ) : null}
      </div>

      <p role="status" className="sr-only">{status}</p>

      {view === "pages" ? (
        problem ? (
          <div className="space-y-3">
            <p role="alert" className="text-sm text-danger">{problem}</p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => setProblem(null)}>Try again</Button>
              <Button type="button" size="sm" variant="outline" onClick={() => setView("text")}>Show text</Button>
            </div>
          </div>
        ) : (
          <>
            {info && info.pageCount > info.previewPageCount ? (
              <p className="text-sm text-on-surface-variant">
                This preview shows the first {info.previewPageCount} of {info.pageCount} pages.
                Download the file to see all pages.
              </p>
            ) : null}
            {/* Focusable, so the keyboard can scroll a page that is larger than the viewer. */}
            <div tabIndex={0} role="region" aria-label={info ? `Page ${page} of ${pageCount}` : "PDF pages"}
              aria-busy={!imageUrl}
              className="h-[calc(85dvh-14rem)] min-h-48 overflow-auto rounded-md border border-outline-variant bg-surface-container p-3 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
              {imageUrl ? (
                // An object URL of an image that the backend rendered: next/image cannot load it.
                // eslint-disable-next-line @next/next/no-img-element
                <img src={imageUrl} alt={`Page ${page} of ${pageCount} of ${name}`} draggable={false}
                  className="mx-auto block max-w-none bg-white shadow-sm" style={{ width: `${zoom}%` }} />
              ) : (
                <p className="text-sm text-on-surface-variant">{status}</p>
              )}
            </div>
          </>
        )
      ) : (
        <div className="space-y-3">
          {textNotice ? <p role="status" className="text-sm text-on-surface-variant">{textNotice}</p> : null}
          {text === null ? (
            <p role="status" className="text-sm text-on-surface-variant">Loading the text…</p>
          ) : !text.ok ? (
            <div className="space-y-3">
              <p role="alert" className="text-sm text-danger">
                The text of this PDF could not be loaded. Download the file to see its contents.
              </p>
              <Button type="button" size="sm" variant="outline" onClick={() => setText(null)}>Try again</Button>
            </div>
          ) : text.value.trim() === "" ? (
            <p className="text-sm text-on-surface-variant">This PDF has no text that can be extracted.</p>
          ) : (
            <CodeBlock language="plaintext" code={text.value} />
          )}
        </div>
      )}
    </div>
  );
}
