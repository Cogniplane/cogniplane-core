// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The real block loads a syntax highlighter in a lazy chunk. The viewer only
// passes the text to it.
vi.mock("./artifact-code-block", () => ({
  default: (props: { code: string }) => <pre data-testid="pdf-text">{props.code}</pre>
}));

import { ArtifactPreviewModal } from "./artifact-preview-modal";
import { PdfPageViewer } from "./pdf-page-viewer";
import { ApiError } from "../lib/api-client";
import type { PdfPageSource } from "../lib/pdf-page-preview";

const liveUrls = new Set<string>();
let urlCount = 0;

beforeEach(() => {
  liveUrls.clear();
  urlCount = 0;
  // jsdom has no object URLs.
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
    const url = `blob:page-image-${urlCount += 1}`;
    liveUrls.add(url);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
    liveUrls.delete(url);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const apiError = (status: number, code: string) =>
  new ApiError({ status, code, method: "GET", path: "/artifacts/a/preview-pages", message: "server text" });

function makeSource(overrides: Partial<PdfPageSource> & { pageCount?: number; previewPageCount?: number } = {}) {
  const pageCount = overrides.pageCount ?? 3;
  const source = {
    key: "artifact:a1",
    loadInfo: vi.fn(overrides.loadInfo ?? (async () => ({
      pageCount,
      previewPageCount: overrides.previewPageCount ?? pageCount
    }))),
    loadPage: vi.fn(overrides.loadPage ?? (async () => new Blob(["png"], { type: "image/png" }))),
    loadText: vi.fn(overrides.loadText ?? (async () => "Extracted text of the report"))
  };
  return source;
}

const shownPage = (page: number, count: number) =>
  screen.findByRole("img", { name: `Page ${page} of ${count} of Report.pdf` });

it("shows the first page and moves through the pages with the buttons and the page field", async () => {
  const source = makeSource();
  render(<PdfPageViewer source={source} name="Report.pdf" />);

  expect(screen.getByRole("status").textContent).toBe("Loading the pages…");
  await shownPage(1, 3);
  expect(source.loadPage).toHaveBeenCalledExactlyOnceWith(1, expect.any(AbortSignal));
  expect(screen.getByRole("status").textContent).toBe("Page 1 of 3");
  const previous = screen.getByRole("button", { name: "Previous page" }) as HTMLButtonElement;
  const next = screen.getByRole("button", { name: "Next page" }) as HTMLButtonElement;
  expect(previous.disabled).toBe(true);

  fireEvent.click(next);
  await shownPage(2, 3);
  expect(source.loadPage).toHaveBeenLastCalledWith(2, expect.any(AbortSignal));
  expect(previous.disabled).toBe(false);

  const field = screen.getByRole("textbox", { name: "Page number" }) as HTMLInputElement;
  expect(field.value).toBe("2");
  expect(field.getAttribute("aria-describedby")).toBe(screen.getByText("of 3").id);
  fireEvent.change(field, { target: { value: "3" } });
  fireEvent.keyDown(field, { key: "Enter" });
  await shownPage(3, 3);
  expect(next.disabled).toBe(true);

  // A number outside the document changes nothing.
  fireEvent.change(field, { target: { value: "9" } });
  fireEvent.blur(field);
  expect(field.value).toBe("3");
  expect(source.loadPage).toHaveBeenCalledTimes(3);

  // A page that the viewer still holds is not requested again.
  fireEvent.click(previous);
  await shownPage(2, 3);
  expect(source.loadPage).toHaveBeenCalledTimes(3);
  expect(source.loadInfo).toHaveBeenCalledTimes(1);
});

it("changes the zoom in steps with labelled controls and stops at the limits", async () => {
  render(<PdfPageViewer source={makeSource()} name="Report.pdf" />);
  const image = await shownPage(1, 3);
  const zoomInButton = screen.getByRole("button", { name: "Zoom in" }) as HTMLButtonElement;
  const zoomOutButton = screen.getByRole("button", { name: "Zoom out" }) as HTMLButtonElement;
  const fit = screen.getByRole("button", { name: "Fit width" }) as HTMLButtonElement;
  expect(image.style.width).toBe("100%");
  expect(fit.disabled).toBe(true);

  fireEvent.click(zoomInButton);
  expect(image.style.width).toBe("125%");
  expect(screen.getByText("125%").textContent).toBe("Zoom 125%");
  for (let step = 0; step < 10; step += 1) fireEvent.click(zoomInButton);
  expect(image.style.width).toBe("300%");
  expect(zoomInButton.disabled).toBe(true);

  fireEvent.click(fit);
  expect(image.style.width).toBe("100%");
  for (let step = 0; step < 10; step += 1) fireEvent.click(zoomOutButton);
  expect(image.style.width).toBe("50%");
  expect(zoomOutButton.disabled).toBe(true);

  // The page region takes focus, so the keyboard can scroll a large page.
  expect(screen.getByRole("region", { name: "Page 1 of 3" }).tabIndex).toBe(0);
});

it("says how many pages the preview shows when the document is longer", async () => {
  render(<PdfPageViewer source={makeSource({ pageCount: 350, previewPageCount: 200 })} name="Report.pdf" />);

  await shownPage(1, 200);
  expect(screen.getByText(/This preview shows the first 200 of 350 pages\./)).toBeTruthy();
  expect(screen.getByText("of 200")).toBeTruthy();
});

it.each([
  ["pdf_preview_failed", "The pages of this PDF cannot be shown. The extracted text is shown."],
  ["pdf_preview_too_large", "This PDF is too large to show as pages. The extracted text is shown."]
])("shows the extracted text and the reason when the backend answers %s", async (code, notice) => {
  const source = makeSource({ loadInfo: async () => { throw apiError(422, code); } });
  render(<PdfPageViewer source={source} name="Report.pdf" />);

  expect((await screen.findByTestId("pdf-text")).textContent).toBe("Extracted text of the report");
  expect(screen.getByText(notice)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Text" }).getAttribute("aria-pressed")).toBe("true");
  expect(source.loadPage).not.toHaveBeenCalled();
  expect(screen.queryByText("server text")).toBeNull();
});

it("moves the focus to the Text button when the control in use goes away with the pages", async () => {
  const source = makeSource({
    loadPage: async (page) => {
      if (page === 2) throw apiError(422, "pdf_preview_failed");
      return new Blob(["png"], { type: "image/png" });
    }
  });
  render(<><button type="button">Outside</button><PdfPageViewer source={source} name="Report.pdf" /></>);
  await shownPage(1, 3);

  const next = screen.getByRole("button", { name: "Next page" });
  next.focus();
  fireEvent.click(next);

  await screen.findByTestId("pdf-text");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Text" }));
});

it("leaves the focus alone when it is outside the viewer", async () => {
  const source = makeSource({ loadInfo: async () => { throw apiError(422, "pdf_preview_failed"); } });
  render(<><button type="button">Outside</button><PdfPageViewer source={source} name="Report.pdf" /></>);
  const outside = screen.getByRole("button", { name: "Outside" });
  outside.focus();

  await screen.findByTestId("pdf-text");
  expect(document.activeElement).toBe(outside);
});

it("changes to the text when one page cannot be rendered", async () => {
  const source = makeSource({
    loadPage: async (page) => {
      if (page === 2) throw apiError(422, "pdf_preview_failed");
      return new Blob(["png"], { type: "image/png" });
    }
  });
  render(<PdfPageViewer source={source} name="Report.pdf" />);
  await shownPage(1, 3);

  fireEvent.click(screen.getByRole("button", { name: "Next page" }));

  expect((await screen.findByTestId("pdf-text")).textContent).toBe("Extracted text of the report");
});

it("offers a retry, the text and the download for a failure that can pass", async () => {
  let busy = true;
  const onDownload = vi.fn();
  const source = makeSource({
    loadPage: async () => {
      if (busy) throw apiError(503, "pdf_preview_busy");
      return new Blob(["png"], { type: "image/png" });
    }
  });
  render(<PdfPageViewer source={source} name="Report.pdf" onDownload={onDownload} />);

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe("The page preview is busy. Try again in a moment.");
  expect(screen.getByRole("button", { name: "Show text" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Download" }));
  expect(onDownload).toHaveBeenCalledTimes(1);
  // A failed load is not repeated without the reader.
  expect(source.loadPage).toHaveBeenCalledTimes(1);

  busy = false;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await shownPage(1, 3);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("refuses a page answer that is not a PNG image", async () => {
  const source = makeSource({ loadPage: async () => new Blob(["<html>"], { type: "text/html" }) });
  render(<PdfPageViewer source={source} name="Report.pdf" />);

  expect((await screen.findByRole("alert")).textContent).toContain("The page could not be loaded.");
  expect(screen.queryByRole("img")).toBeNull();
  expect(liveUrls.size).toBe(0);
});

it("lets the reader change between the pages and the text", async () => {
  const source = makeSource();
  render(<PdfPageViewer source={source} name="Report.pdf" />);
  await shownPage(1, 3);
  expect(source.loadText).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Text" }));
  expect((await screen.findByTestId("pdf-text")).textContent).toBe("Extracted text of the report");
  expect(screen.queryByRole("button", { name: "Next page" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Pages" }));
  await shownPage(1, 3);
  fireEvent.click(screen.getByRole("button", { name: "Text" }));
  await screen.findByTestId("pdf-text");
  expect(source.loadText).toHaveBeenCalledTimes(1);
  expect(source.loadPage).toHaveBeenCalledTimes(1);
});

it("keeps the download when neither the pages nor the text can be shown", async () => {
  const onDownload = vi.fn();
  let textFails = true;
  const source = makeSource({
    loadInfo: async () => { throw apiError(422, "pdf_preview_failed"); },
    loadText: async () => {
      if (textFails) throw apiError(422, "pdf_extraction_failed");
      return "";
    }
  });
  render(<PdfPageViewer source={source} name="Scan.pdf" onDownload={onDownload} />);

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe("The text of this PDF could not be loaded. Download the file to see its contents.");
  fireEvent.click(screen.getByRole("button", { name: "Download" }));
  expect(onDownload).toHaveBeenCalledTimes(1);

  textFails = false;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("This PDF has no text that can be extracted.")).toBeTruthy();
});

it("holds a few page images and releases all of them when it closes", async () => {
  const source = makeSource({ pageCount: 12 });
  const view = render(<PdfPageViewer source={source} name="Report.pdf" />);
  await shownPage(1, 12);

  for (let page = 2; page <= 9; page += 1) {
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await shownPage(page, 12);
  }
  expect(source.loadPage).toHaveBeenCalledTimes(9);
  expect(liveUrls.size).toBe(6);
  expect(liveUrls.has((screen.getByRole("img") as HTMLImageElement).getAttribute("src")!)).toBe(true);

  view.unmount();
  expect(liveUrls.size).toBe(0);
});

it("cancels the request of a page that the reader leaves before it arrives", async () => {
  const signals: AbortSignal[] = [];
  const source = makeSource({
    loadPage: (page, signal) => {
      signals[page] = signal;
      // Page 2 never arrives.
      return page === 2 ? new Promise<Blob>(() => {}) : Promise.resolve(new Blob(["png"], { type: "image/png" }));
    }
  });
  render(<PdfPageViewer source={source} name="Report.pdf" />);
  await shownPage(1, 3);

  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  await waitFor(() => expect(signals[2]).toBeDefined());
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));

  await shownPage(3, 3);
  expect(signals[2]!.aborted).toBe(true);
});

it("the preview modal shows the page viewer for a PDF with a source, with its download", async () => {
  const onDownload = vi.fn();
  const onClose = vi.fn();
  render(<ArtifactPreviewModal artifactName="Report.pdf" mimeType="application/pdf" content={null} imageUrl={null}
    error={null} pdf={makeSource()} office={null} onDownload={onDownload} onClose={onClose} />);

  const dialog = screen.getByRole("dialog", { name: "Report.pdf" });
  expect(await within(dialog).findByRole("img", { name: "Page 1 of 3 of Report.pdf" })).toBeTruthy();
  expect(within(dialog).getByRole("group", { name: "PDF preview controls" })).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Download" }));
  expect(onDownload).toHaveBeenCalledTimes(1);
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("the preview modal keeps the text view for a caller that supplies PDF text and no source", async () => {
  render(<ArtifactPreviewModal artifactName="Report.pdf" mimeType="application/pdf" content="Only text"
    imageUrl={null} error={null} pdf={null} office={null} onClose={vi.fn()} />);

  expect((await screen.findByTestId("pdf-text")).textContent).toBe("Only text");
  expect(screen.queryByRole("group", { name: "PDF preview controls" })).toBeNull();
});
