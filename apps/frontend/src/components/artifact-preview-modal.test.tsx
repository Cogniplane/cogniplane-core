// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";

// Markdown that contains this marker makes the renderer throw, as a broken
// third-party renderer would.
vi.mock("./safe-markdown", async (importOriginal) => {
  const original = await importOriginal<typeof import("./safe-markdown")>();
  return {
    ...original,
    SafeMarkdown: (props: Parameters<typeof original.SafeMarkdown>[0]) => {
      if (typeof props.children === "string" && props.children.includes("BROKEN-RENDER")) {
        throw new Error("BROKEN-RENDER secret file text");
      }
      return <original.SafeMarkdown {...props} />;
    }
  };
});

import { ArtifactPreviewModal } from "./artifact-preview-modal";
import { TEXT_PREVIEW_TOO_LARGE_MESSAGE } from "../lib/artifact-preview";
import { CSV_PREVIEW_MAX_ROWS } from "../lib/csv-preview";
import { SHORTCUTS, useShortcut } from "../lib/keyboard-shortcuts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Preview({ onStop }: { onStop: () => void }) {
  const [open, setOpen] = useState(false);
  useShortcut(SHORTCUTS.stop, onStop);
  return <>
    <button type="button" onClick={() => setOpen(true)}>Preview report</button>
    {open ? <ArtifactPreviewModal artifactName="Report.html" mimeType="text/html"
      content="<h1>Report</h1><a href='#notes'>Notes</a>" imageUrl={null} error={null} pdf={null} office={null}
      onClose={() => setOpen(false)} /> : null}
  </>;
}

it("starts HTML preview on Close so Escape dismisses the preview and restores its opener", async () => {
  const onStop = vi.fn();
  render(<Preview onStop={onStop} />);
  const opener = screen.getByRole("button", { name: "Preview report" });
  opener.focus();
  fireEvent.click(opener);
  const close = await screen.findByRole("button", { name: "Close" });
  await waitFor(() => expect(document.activeElement).toBe(close));
  const frame = screen.getByTitle("Report.html");
  expect(frame.getAttribute("sandbox")).toBe("");
  expect(frame.getAttribute("srcdoc")).toContain("default-src 'none'");

  expect(fireEvent.keyDown(close, { key: "Escape" })).toBe(false);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(onStop).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(opener);
});


it("announces async failure and offers an optional local retry", () => {
  const onRetry = vi.fn();
  render(<ArtifactPreviewModal artifactName="Report.md" mimeType="text/markdown" content={null} imageUrl={null} pdf={null} office={null}
    error="The preview could not load." onClose={vi.fn()} onRetry={onRetry} />);
  expect(screen.getByRole("alert").textContent).toBe("The preview could not load.");
  fireEvent.click(screen.getByRole("button", { name: "Retry preview" }));
  expect(onRetry).toHaveBeenCalledTimes(1);
});

it("keeps existing callers compatible when no local retry is supplied", () => {
  render(<ArtifactPreviewModal artifactName="Report.md" mimeType="text/markdown" content={null} imageUrl={null} pdf={null} office={null}
    error="The preview could not load." onClose={vi.fn()} />);
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Retry preview" })).toBeNull();
});

it("keeps the title and Close usable when the preview content fails to render", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const onClose = vi.fn();
  const view = render(<ArtifactPreviewModal artifactName="Notes.md" mimeType="text/markdown"
    content={"# Notes\n\nBROKEN-RENDER"} imageUrl={null} error={null} pdf={null} office={null} onClose={onClose} />);

  const dialog = screen.getByRole("dialog", { name: "Notes.md" });
  const failure = within(dialog).getByRole("alert");
  expect(failure.textContent).toContain("This preview could not be shown");
  expect(dialog.textContent).not.toContain("secret file text");

  // The saved content still fails, so Try again shows the same notice.
  fireEvent.click(within(failure).getByRole("button", { name: "Try again" }));
  expect(within(dialog).getByRole("alert")).toBeTruthy();

  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  expect(onClose).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(2);

  // Another file in the same dialog renders: the failure belongs to the file.
  view.rerender(<ArtifactPreviewModal artifactName="Plan.md" mimeType="text/markdown"
    content="Plan text" imageUrl={null} error={null} pdf={null} office={null} onClose={onClose} />);
  expect(await screen.findByText("Plan text")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("shows a CSV file as a table and offers the download beside it", () => {
  const onDownload = vi.fn();
  render(<ArtifactPreviewModal artifactName="people.csv" mimeType="text/csv"
    content={'name,note\n"Smith, John","two\nlines"\n'} imageUrl={null} error={null} pdf={null} office={null}
    onDownload={onDownload} onClose={vi.fn()} />);

  const dialog = screen.getByRole("dialog", { name: "people.csv" });
  const table = within(dialog).getByRole("table", { name: "people.csv" });
  expect(within(table).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["name", "note"]);
  expect(within(table).getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["Smith, John", "two\nlines"]);
  expect(within(dialog).getByRole("region", { name: "Table of people.csv" }).tabIndex).toBe(0);

  fireEvent.click(within(dialog).getByRole("button", { name: "Download" }));
  expect(onDownload).toHaveBeenCalledTimes(1);
});

it("tells the user when the table of an admitted CSV file is cut at the row limit", () => {
  const lines = ["id,value", ...Array.from({ length: CSV_PREVIEW_MAX_ROWS + 1 }, (_, i) => `${i},x`)];
  render(<ArtifactPreviewModal artifactName="big.csv" mimeType="text/csv" content={lines.join("\n")}
    imageUrl={null} error={null} pdf={null} office={null} onDownload={vi.fn()} onClose={vi.fn()} />);

  expect(screen.getByRole("status").textContent).toBe(
    `This preview shows only a part of the table: the first ${CSV_PREVIEW_MAX_ROWS} of ${CSV_PREVIEW_MAX_ROWS + 1} rows. Download the file to see all of it.`
  );
  expect(screen.getAllByRole("row").length).toBe(CSV_PREVIEW_MAX_ROWS + 1);
});

it("shows the loading state, not an empty table, while a CSV file loads", () => {
  render(<ArtifactPreviewModal artifactName="people.csv" mimeType="text/csv" content={null}
    imageUrl={null} error={null} pdf={null} office={null} onClose={vi.fn()} />);

  expect(screen.getByRole("status").textContent).toBe("Loading preview…");
  expect(screen.queryByRole("table")).toBeNull();
});

it("explains the limit of a file that is too large and offers the download", () => {
  const onDownload = vi.fn();
  render(<ArtifactPreviewModal artifactName="huge.csv" mimeType="text/csv" content={null} imageUrl={null} pdf={null} office={null}
    error={TEXT_PREVIEW_TOO_LARGE_MESSAGE} onDownload={onDownload} onClose={vi.fn()} />);

  expect(screen.getByRole("alert").textContent).toBe(
    "This file is too large to preview. The preview limit is 1 MB. Download the file to see all of it."
  );
  expect(screen.queryByRole("table")).toBeNull();
  // The size does not change, so there is no retry.
  expect(screen.queryByRole("button", { name: "Retry preview" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Download file" }));
  expect(onDownload).toHaveBeenCalledTimes(1);
});

it("shows a download failure in the dialog, with the preview still in place", () => {
  const props = { artifactName: "people.csv", mimeType: "text/csv", content: "name\nana\n", imageUrl: null,
    error: null, pdf: null, office: null, onDownload: vi.fn(), onClose: vi.fn() };
  const view = render(<ArtifactPreviewModal {...props} />);
  expect(screen.queryByRole("alert")).toBeNull();

  view.rerender(<ArtifactPreviewModal {...props} downloadError="Failed to download artifact." />);
  const dialog = screen.getByRole("dialog", { name: "people.csv" });
  expect(within(dialog).getByRole("alert").textContent).toBe("Failed to download artifact.");
  expect(within(dialog).getByRole("table")).toBeTruthy();
});

it("shows a download failure beside the error of a file that it does not preview", () => {
  render(<ArtifactPreviewModal artifactName="huge.csv" mimeType="text/csv" content={null} imageUrl={null} pdf={null} office={null}
    error={TEXT_PREVIEW_TOO_LARGE_MESSAGE} onDownload={vi.fn()} downloadError="The file is not available."
    onClose={vi.fn()} />);

  expect(screen.getAllByRole("alert").map((alert) => alert.textContent)).toEqual([
    "The file is not available.",
    TEXT_PREVIEW_TOO_LARGE_MESSAGE
  ]);
});
