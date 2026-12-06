import { describe, it, expect } from "vitest";
import {
  canPreviewArtifact,
  exceedsTextPreviewLimit,
  ArtifactPreviewTooLargeError,
  getPreviewLanguage,
  isCsvArtifact,
  isImageArtifact,
  isPdfArtifact,
  readTextWithinLimit,
  TEXT_PREVIEW_MAX_BYTES
} from "./artifact-preview";
import { csvOfBytes, countedStream } from "../test-helpers/preview-streams";

describe("canPreviewArtifact", () => {
  it("returns true for text/plain", () =>
    expect(canPreviewArtifact({ mimeType: "text/plain", status: "ready" })).toBe(true));

  it("returns true for application/json", () =>
    expect(canPreviewArtifact({ mimeType: "application/json", status: "ready" })).toBe(true));

  it("returns false for deleted artifacts", () =>
    expect(canPreviewArtifact({ mimeType: "text/plain", status: "deleted" })).toBe(false));

  it("returns false for pending artifacts", () =>
    expect(canPreviewArtifact({ mimeType: "text/plain", status: "pending" })).toBe(false));

  it("returns false for processing artifacts", () =>
    expect(canPreviewArtifact({ mimeType: "text/plain", status: "processing" })).toBe(false));

  it("returns false for failed artifacts", () =>
    expect(canPreviewArtifact({ mimeType: "text/plain", status: "failed" })).toBe(false));

  it("returns false for unsupported MIME type", () =>
    expect(canPreviewArtifact({ mimeType: "application/octet-stream", status: "ready" })).toBe(false));

  it("returns true for image/png", () =>
    expect(canPreviewArtifact({ mimeType: "image/png", status: "ready" })).toBe(true));
  it("returns true for image/jpeg", () =>
    expect(canPreviewArtifact({ mimeType: "image/jpeg", status: "ready" })).toBe(true));
  it("returns true for application/pdf", () =>
    expect(canPreviewArtifact({ mimeType: "application/pdf", status: "ready" })).toBe(true));
  it("returns true for DOCX and XLSX, and false for PPTX", () => {
    expect(canPreviewArtifact({ mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", status: "ready" })).toBe(true);
    expect(canPreviewArtifact({ mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", status: "ready" })).toBe(true);
    expect(canPreviewArtifact({ mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", status: "ready" })).toBe(false);
  });
});

describe("exceedsTextPreviewLimit", () => {
  it("returns false for a text file at the limit", () =>
    expect(exceedsTextPreviewLimit({ mimeType: "text/csv", fileSizeBytes: TEXT_PREVIEW_MAX_BYTES })).toBe(false));
  it("returns true for a text file over the limit", () =>
    expect(exceedsTextPreviewLimit({ mimeType: "text/html", fileSizeBytes: TEXT_PREVIEW_MAX_BYTES + 1 })).toBe(true));
  it("returns false for a large image", () =>
    expect(exceedsTextPreviewLimit({ mimeType: "image/png", fileSizeBytes: TEXT_PREVIEW_MAX_BYTES * 20 })).toBe(false));
  it("returns false for a large PDF", () =>
    expect(exceedsTextPreviewLimit({ mimeType: "application/pdf", fileSizeBytes: TEXT_PREVIEW_MAX_BYTES * 20 })).toBe(false));
  it("returns false for a large Office file: the backend has its own limit", () =>
    expect(exceedsTextPreviewLimit({ mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", fileSizeBytes: TEXT_PREVIEW_MAX_BYTES * 5 })).toBe(false));
});

describe("isImageArtifact", () => {
  it("returns true for image/png", () =>
    expect(isImageArtifact("image/png")).toBe(true));
  it("returns true for image/jpeg", () =>
    expect(isImageArtifact("image/jpeg")).toBe(true));
  it("returns true for image/gif", () =>
    expect(isImageArtifact("image/gif")).toBe(true));
  it("returns true for image/webp", () =>
    expect(isImageArtifact("image/webp")).toBe(true));
  it("returns false for text/plain", () =>
    expect(isImageArtifact("text/plain")).toBe(false));
  it("returns false for application/pdf", () =>
    expect(isImageArtifact("application/pdf")).toBe(false));
});

describe("isPdfArtifact", () => {
  it("returns true for application/pdf", () =>
    expect(isPdfArtifact("application/pdf")).toBe(true));
  it("returns false for image/png", () =>
    expect(isPdfArtifact("image/png")).toBe(false));
  it("returns false for text/plain", () =>
    expect(isPdfArtifact("text/plain")).toBe(false));
});

describe("getPreviewLanguage", () => {
  it("maps text/x-python to python", () =>
    expect(getPreviewLanguage("text/x-python")).toBe("python"));

  it("maps application/json to json", () =>
    expect(getPreviewLanguage("application/json")).toBe("json"));

  it("maps text/markdown to markdown", () =>
    expect(getPreviewLanguage("text/markdown")).toBe("markdown"));

  it("maps unknown to plaintext", () =>
    expect(getPreviewLanguage("application/octet-stream")).toBe("plaintext"));
});

describe("isCsvArtifact", () => {
  it("returns true for text/csv", () =>
    expect(isCsvArtifact("text/csv")).toBe(true));
  it("returns false for text/plain", () =>
    expect(isCsvArtifact("text/plain")).toBe(false));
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
