import { describe, it, expect } from "vitest";
import {
  canPreviewArtifact,
  exceedsTextPreviewLimit,
  ArtifactPreviewTooLargeError,
  getPreviewLanguage,
  isCsvArtifact,
  isImageArtifact,
  isOfficeArtifact,
  isPdfArtifact,
  readTextWithinLimit,
  TEXT_PREVIEW_MAX_BYTES
} from "./artifact-preview";
import { csvOfBytes, countedStream } from "../test-helpers/preview-streams";

const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const xlsx = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const pptx = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

describe("artifact preview", () => {
  it.each([
    ["text/plain", "text"], ["application/json", "text"], ["text/csv", "csv"],
    ["image/png", "image"], ["image/jpeg", "image"], ["image/gif", "image"], ["image/webp", "image"],
    ["application/pdf", "pdf"], [docx, "office"], [xlsx, "office"]
  ])("selects the right viewer and size limit for %s", (mimeType, kind) => {
    expect(canPreviewArtifact({ mimeType, status: "ready" })).toBe(true);
    expect(isImageArtifact(mimeType)).toBe(kind === "image");
    expect(isOfficeArtifact(mimeType)).toBe(kind === "office");
    expect(isPdfArtifact(mimeType)).toBe(kind === "pdf");
    expect(isCsvArtifact(mimeType)).toBe(kind === "csv");
    expect(exceedsTextPreviewLimit({ mimeType, fileSizeBytes: TEXT_PREVIEW_MAX_BYTES * 20 }))
      .toBe(kind === "text" || kind === "csv");
  });

  it.each(["deleted", "failed"] as const)("refuses a %s artifact even with a supported type", (status) => {
    expect(canPreviewArtifact({ mimeType: "text/plain", status })).toBe(false);
  });

  it.each(["application/octet-stream", pptx])("refuses the unsupported type %s", (mimeType) => {
    expect(canPreviewArtifact({ mimeType, status: "ready" })).toBe(false);
  });

  it("allows text at the exact limit and refuses one byte more", () => {
    expect(exceedsTextPreviewLimit({ mimeType: "text/csv", fileSizeBytes: TEXT_PREVIEW_MAX_BYTES })).toBe(false);
    expect(exceedsTextPreviewLimit({ mimeType: "text/html", fileSizeBytes: TEXT_PREVIEW_MAX_BYTES + 1 })).toBe(true);
  });

  it.each([
    ["text/x-python", "python"], ["application/json", "json"], ["text/markdown", "markdown"],
    ["application/octet-stream", "plaintext"]
  ])("maps %s to %s", (mimeType, language) => {
    expect(getPreviewLanguage(mimeType)).toBe(language);
  });
});

describe("readTextWithinLimit at the text preview limit", () => {
  it("reads a CSV body of exactly the limit", async () => {
    const csv = csvOfBytes(TEXT_PREVIEW_MAX_BYTES);
    const body = countedStream(csv, 64 * 1024);

    const text = await readTextWithinLimit(new Response(body.stream), TEXT_PREVIEW_MAX_BYTES);

    expect(text).toBe(csv);
    expect(body.cancelled()).toBe(false);
  });

  it("stops a CSV stream that is one byte over the limit, with no Content-Length", async () => {
    const body = countedStream(csvOfBytes(TEXT_PREVIEW_MAX_BYTES + 1), 64 * 1024);

    await expect(readTextWithinLimit(new Response(body.stream), TEXT_PREVIEW_MAX_BYTES)).rejects.toBeInstanceOf(
      ArtifactPreviewTooLargeError
    );
    expect(body.cancelled()).toBe(true);
  });

  it("stops a long stream before it reads all of it", async () => {
    const body = countedStream(csvOfBytes(TEXT_PREVIEW_MAX_BYTES * 4), 64 * 1024);

    await expect(readTextWithinLimit(new Response(body.stream), TEXT_PREVIEW_MAX_BYTES)).rejects.toBeInstanceOf(
      ArtifactPreviewTooLargeError
    );
    expect(body.cancelled()).toBe(true);
    // The read stops at the first chunk that passes the limit. The stream
    // can hold one more chunk in its queue.
    expect(body.bytesPulled()).toBeLessThanOrEqual(TEXT_PREVIEW_MAX_BYTES + 2 * 64 * 1024);
  });

  it("refuses a Content-Length over the limit and reads nothing", async () => {
    const body = countedStream(csvOfBytes(TEXT_PREVIEW_MAX_BYTES + 1), 64 * 1024);
    const response = new Response(body.stream, { headers: { "content-length": String(TEXT_PREVIEW_MAX_BYTES + 1) } });

    await expect(readTextWithinLimit(response, TEXT_PREVIEW_MAX_BYTES)).rejects.toBeInstanceOf(
      ArtifactPreviewTooLargeError
    );
    expect(body.cancelled()).toBe(true);
    expect(body.bytesPulled()).toBeLessThanOrEqual(64 * 1024);
  });

  it("returns an empty text for a response with no body", async () => {
    await expect(readTextWithinLimit(new Response(null), TEXT_PREVIEW_MAX_BYTES)).resolves.toBe("");
  });
});
