// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { OfficePreview } from "@cogniplane/shared-types";

import { ArtifactPreviewModal } from "./artifact-preview-modal";
import { OfficePreviewViewer } from "./office-preview-viewer";
import { ApiError } from "../lib/api-client";
import { OFFICE_PREVIEW_FIDELITY_NOTE, type OfficePreviewSource } from "../lib/office-preview";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const apiError = (status: number, code: string) =>
  new ApiError({ status, code, method: "GET", path: "/artifacts/a/preview-office", message: "server text" });

function sourceOf(load: (signal: AbortSignal) => Promise<OfficePreview>, key = "artifact:a1"): OfficePreviewSource {
  return { key, load: vi.fn(load) };
}

const documentPreview: OfficePreview = {
  kind: "document",
  truncated: false,
  blocks: [
    { type: "heading", level: 1, text: "Plan" },
    { type: "paragraph", text: "<script>alert(1)</script> stays text" },
    { type: "listItem", level: 0, text: "First" },
    { type: "listItem", level: 1, text: "Nested" },
    { type: "table", rows: [["Name", "Owner"], ["Preview", "Team"]] }
  ]
};

const workbook: OfficePreview = {
  kind: "spreadsheet",
  truncated: false,
  sheets: [
    { name: "Budget", hidden: false, truncated: false, rows: [["Item", "Cost"], ["Laptops", "1200"]] },
    { name: "Notes", hidden: true, truncated: true, rows: [[], ["", "", "late"]] }
  ]
};

it("shows a document as headings, paragraphs, lists and tables, with the fidelity note and the download", async () => {
  const onDownload = vi.fn();
  const { container } = render(<OfficePreviewViewer source={sourceOf(async () => documentPreview)} name="Plan.docx" onDownload={onDownload} />);

  expect(screen.getByRole("status").textContent).toBe("Loading preview…");
  const article = await screen.findByRole("article", { name: "Preview of Plan.docx" });
  expect(within(article).getByRole("heading", { level: 2, name: "Plan" })).toBeTruthy();
  expect(within(article).getByText("<script>alert(1)</script> stays text")).toBeTruthy();
  expect(container.querySelector("script")).toBeNull();
  expect(within(article).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["First", "Nested"]);
  expect(within(article).getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["Name", "Owner", "Preview", "Team"]);
  expect(screen.getByText(OFFICE_PREVIEW_FIDELITY_NOTE)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Download" }));
  expect(onDownload).toHaveBeenCalledTimes(1);
});

it("shows each worksheet with column letters and row numbers, and says when a sheet is cut", async () => {
  render(<OfficePreviewViewer source={sourceOf(async () => workbook)} name="Budget.xlsx" />);

  const budget = await screen.findByRole("region", { name: "Worksheet Budget of Budget.xlsx" });
  expect(within(budget).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["Row", "A", "B"]);
  expect(within(budget).getAllByRole("rowheader").map((cell) => cell.textContent)).toEqual(["1", "2"]);
  expect(within(budget).getByRole("cell", { name: "Laptops" })).toBeTruthy();
  expect(screen.queryByText(/only the first part/)).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Notes (hidden)" }));
  const notes = screen.getByRole("region", { name: "Worksheet Notes of Budget.xlsx" });
  expect(within(notes).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["Row", "A", "B", "C"]);
  expect(within(notes).getByRole("cell", { name: "late" })).toBeTruthy();
  expect(screen.getByText(/only the first part of the worksheet/)).toBeTruthy();
});

it("shows a final failure without a retry, and a passing failure with a retry that loads again", async () => {
  const final = sourceOf(async () => { throw apiError(422, "office_preview_failed"); });
  render(<OfficePreviewViewer source={final} name="Broken.docx" />);
  expect((await screen.findByRole("alert")).textContent).toMatch(/could not be previewed/);
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(document.body.textContent).not.toContain("server text");
  cleanup();

  let calls = 0;
  const busy = sourceOf(async () => {
    calls += 1;
    if (calls === 1) throw apiError(503, "office_preview_busy");
    return documentPreview;
  });
  render(<OfficePreviewViewer source={busy} name="Plan.docx" />);
  expect((await screen.findByRole("alert")).textContent).toMatch(/busy/);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("article", { name: "Preview of Plan.docx" });
  expect(busy.load).toHaveBeenCalledTimes(2);
});

it("cancels the load when it unmounts", async () => {
  let signal: AbortSignal | undefined;
  const source = sourceOf((given) => {
    signal = given;
    return new Promise(() => undefined);
  });
  const { unmount } = render(<OfficePreviewViewer source={source} name="Plan.docx" />);
  await waitFor(() => expect(signal).toBeDefined());
  unmount();
  expect(signal!.aborted).toBe(true);
});

it("the preview modal shows the Office viewer for a DOCX with a source", async () => {
  render(<ArtifactPreviewModal artifactName="Plan.docx" mimeType={DOCX} content={null} imageUrl={null}
    error={null} pdf={null} office={sourceOf(async () => documentPreview)} onClose={vi.fn()} />);

  const dialog = screen.getByRole("dialog", { name: "Plan.docx" });
  expect(await within(dialog).findByRole("article", { name: "Preview of Plan.docx" })).toBeTruthy();
});
