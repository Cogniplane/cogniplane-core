import type { OfficeDocumentBlock, OfficePreview } from "@cogniplane/shared-types";

import { ApiError } from "./api-client";

/**
 * Where the Office preview viewer gets its data. The artifact preview and the
 * project file version preview each supply one. Each load goes to the
 * backend, which checks access each time.
 */
export type OfficePreviewSource = {
  /** Identifies the file. A viewer is mounted for one key. */
  key: string;
  load(signal: AbortSignal): Promise<OfficePreview>;
};

/** What the preview leaves out. The viewer shows it above the content. */
export const OFFICE_PREVIEW_FIDELITY_NOTE =
  "This preview shows text and tables only. It does not show formatting, images, charts, comments or formulas. Download the file to see all of it.";

/**
 * What the viewer does about a failed load.
 * - `final`: the backend cannot preview this file. A retry gives the same answer.
 * - `retry`: the failure can pass. The viewer offers a retry.
 */
export type OfficePreviewProblem = { kind: "final" | "retry"; message: string };

const FINAL_MESSAGES: Record<string, string> = {
  office_preview_too_large: "This file is too large to preview. Download it to open it.",
  office_preview_failed: "This file could not be previewed. It can be damaged, protected with a password, or in a form that the preview cannot read. Download it to open it.",
  office_preview_unsupported: "This type of file has no preview. Download it to open it.",
  artifact_not_ready: "This file is not available for preview. Its privacy check is not complete, or the check blocked it."
};

/** Fixed text for each failure; the text of the error is not shown. */
export function describeOfficePreviewError(error: unknown): OfficePreviewProblem {
  if (error instanceof ApiError) {
    const final = error.code ? FINAL_MESSAGES[error.code] : undefined;
    if (final) return { kind: "final", message: final };
    if (error.status === 429) {
      return { kind: "retry", message: "Too many preview requests. Wait a moment, then try again." };
    }
    if (error.code === "office_preview_busy") {
      return { kind: "retry", message: "The preview is busy. Try again in a moment." };
    }
    if (error.status === 404) {
      return { kind: "retry", message: "This file is not available. It was removed, or your access changed." };
    }
    if (error.code === "project_file_changed") {
      return { kind: "retry", message: "The file changed. Try again." };
    }
  }
  return { kind: "retry", message: "The preview could not be loaded. Try again, or download the file." };
}

/** The spreadsheet name of a column: 0 is A, 26 is AA. */
export function columnName(index: number): string {
  let name = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  }
  return name;
}

export type DocumentSection =
  | { type: "block"; block: Exclude<OfficeDocumentBlock, { type: "listItem" }> }
  | { type: "list"; items: Array<{ level: number; text: string }> };

/** Groups the list items that follow each other, so the viewer shows each group as one list. */
export function groupDocumentBlocks(blocks: OfficeDocumentBlock[]): DocumentSection[] {
  const sections: DocumentSection[] = [];
  for (const block of blocks) {
    if (block.type === "listItem") {
      const last = sections.at(-1);
      if (last?.type === "list") last.items.push({ level: block.level, text: block.text });
      else sections.push({ type: "list", items: [{ level: block.level, text: block.text }] });
    } else {
      sections.push({ type: "block", block });
    }
  }
  return sections;
}
