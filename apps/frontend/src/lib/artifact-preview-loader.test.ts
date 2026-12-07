import { afterEach, describe, it, test, expect, vi } from "vitest";

import { fetchArtifactContent } from "./artifact-api";
import { ArtifactPreviewTooLargeError, TEXT_PREVIEW_MAX_BYTES } from "./artifact-preview";
import { countedStream, csvOfBytes } from "../test-helpers/preview-streams";
import { loadArtifactPreview, type ArtifactPreviewLoaderDeps } from "./artifact-preview-loader";

function makeDeps(overrides: Partial<ArtifactPreviewLoaderDeps> = {}): ArtifactPreviewLoaderDeps {
  return {
    createDownload: vi.fn(async () => ({
      token: "tok",
      url: "/downloads/tok",
      expiresAt: "2026-05-31T00:00:00.000Z"
    })),
    fetchPreviewText: vi.fn(async () => "PDF TEXT"),
    fetchPdfInfo: vi.fn(async () => ({ pageCount: 3, previewPageCount: 3 })),
    fetchPdfPage: vi.fn(async () => new Blob(["PAGE"], { type: "image/png" })),
    fetchOffice: vi.fn(async () => ({ kind: "document" as const, blocks: [], truncated: false })),
    fetchContent: vi.fn(async () => "RAW TEXT"),
    apiBase: () => "https://api.test",
    ...overrides
  };
}

test("image artifact → signed download URL, no text fetch", async () => {
  const deps = makeDeps();
  const result = await loadArtifactPreview(
    { artifactId: "a1", mimeType: "image/png", fileSizeBytes: 2048 },
    deps
  );

  expect(result).toEqual({ kind: "image", imageUrl: "https://api.test/downloads/tok" });
  expect(deps.createDownload).toHaveBeenCalledWith("a1");
  expect(deps.fetchPreviewText).not.toHaveBeenCalled();
  expect(deps.fetchContent).not.toHaveBeenCalled();
});

test("office artifact → a source that makes no request until the viewer asks, and spends no download token", async () => {
  const deps = makeDeps();
  const result = await loadArtifactPreview(
    { artifactId: "a9", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", fileSizeBytes: TEXT_PREVIEW_MAX_BYTES * 4 },
    deps
  );

  if (result.kind !== "office") throw new Error(`expected an office result, got ${result.kind}`);
  expect(result.source.key).toBe("artifact:a9");
  expect(deps.fetchOffice).not.toHaveBeenCalled();
  expect(deps.createDownload).not.toHaveBeenCalled();
  expect(deps.fetchContent).not.toHaveBeenCalled();

  const { signal } = new AbortController();
  expect(await result.source.load(signal)).toEqual({ kind: "document", blocks: [], truncated: false });
  expect(deps.fetchOffice).toHaveBeenCalledExactlyOnceWith("a9", signal);
});

test("pdf artifact → a page source that makes no request until the viewer asks", async () => {
  const deps = makeDeps();
  const result = await loadArtifactPreview(
    { artifactId: "a2", mimeType: "application/pdf", fileSizeBytes: 2048 },
    deps
  );

  if (result.kind !== "pdf") throw new Error(`expected a pdf result, got ${result.kind}`);
  expect(result.source.key).toBe("artifact:a2");
  expect(deps.fetchPdfInfo).not.toHaveBeenCalled();
  expect(deps.fetchPdfPage).not.toHaveBeenCalled();
  expect(deps.fetchPreviewText).not.toHaveBeenCalled();
  // A page preview spends no download token.
  expect(deps.createDownload).not.toHaveBeenCalled();
  expect(deps.fetchContent).not.toHaveBeenCalled();

  const { signal } = new AbortController();
  expect(await result.source.loadInfo(signal)).toEqual({ pageCount: 3, previewPageCount: 3 });
  expect(deps.fetchPdfInfo).toHaveBeenCalledExactlyOnceWith("a2", signal);
  expect(await (await result.source.loadPage(2, signal)).text()).toBe("PAGE");
  expect(deps.fetchPdfPage).toHaveBeenCalledExactlyOnceWith("a2", 2, signal);
  expect(await result.source.loadText(signal)).toBe("PDF TEXT");
  expect(deps.fetchPreviewText).toHaveBeenCalledExactlyOnceWith("a2", signal);
  expect(deps.createDownload).not.toHaveBeenCalled();
});

test("other artifact → signed URL then raw content fetch within the size limit", async () => {
  const deps = makeDeps();
  const result = await loadArtifactPreview(
    { artifactId: "a3", mimeType: "text/markdown", fileSizeBytes: 2048 },
    deps
  );

  expect(result).toEqual({ kind: "text", text: "RAW TEXT" });
  expect(deps.createDownload).toHaveBeenCalledWith("a3");
  expect(deps.fetchContent).toHaveBeenCalledWith(
    "https://api.test/downloads/tok",
    TEXT_PREVIEW_MAX_BYTES
  );
  expect(deps.fetchPreviewText).not.toHaveBeenCalled();
});

test("text artifact at the size limit → still previewed", async () => {
  const deps = makeDeps();
  const result = await loadArtifactPreview(
    { artifactId: "a5", mimeType: "text/csv", fileSizeBytes: TEXT_PREVIEW_MAX_BYTES },
    deps
  );

  expect(result).toEqual({ kind: "text", text: "RAW TEXT" });
});

test("text artifact over the size limit → refused before a download token is minted", async () => {
  const deps = makeDeps();

  await expect(
    loadArtifactPreview(
      { artifactId: "a6", mimeType: "application/json", fileSizeBytes: TEXT_PREVIEW_MAX_BYTES + 1 },
      deps
    )
  ).rejects.toBeInstanceOf(ArtifactPreviewTooLargeError);
  expect(deps.createDownload).not.toHaveBeenCalled();
  expect(deps.fetchContent).not.toHaveBeenCalled();
});

test("image and PDF artifacts over the text size limit keep their preview flow", async () => {
  const deps = makeDeps();
  const size = TEXT_PREVIEW_MAX_BYTES * 20;

  await expect(
    loadArtifactPreview({ artifactId: "a7", mimeType: "image/png", fileSizeBytes: size }, deps)
  ).resolves.toEqual({ kind: "image", imageUrl: "https://api.test/downloads/tok" });
  await expect(
    loadArtifactPreview({ artifactId: "a8", mimeType: "application/pdf", fileSizeBytes: size }, deps)
  ).resolves.toMatchObject({ kind: "pdf", source: { key: "artifact:a8" } });
  expect(deps.fetchContent).not.toHaveBeenCalled();
});

test("propagates loader errors so the hook can surface a preview error", async () => {
  const deps = makeDeps({
    createDownload: vi.fn(async () => {
      throw new Error("token refused");
    })
  });

  await expect(
    loadArtifactPreview({ artifactId: "a4", mimeType: "text/plain", fileSizeBytes: 2048 }, deps)
  ).rejects.toThrow("token refused");
});

test("a PDF text failure reaches the viewer through the source, not the loader", async () => {
  const deps = makeDeps({
    fetchPreviewText: vi.fn(async () => {
      throw new Error("extraction failed");
    })
  });

  const result = await loadArtifactPreview({ artifactId: "a4", mimeType: "application/pdf", fileSizeBytes: 2048 }, deps);

  if (result.kind !== "pdf") throw new Error(`expected a pdf result, got ${result.kind}`);
  await expect(result.source.loadText(new AbortController().signal)).rejects.toThrow("extraction failed");
});

// The chat path with the real download read: loader -> fetchArtifactContent ->
// readTextWithinLimit. Only the network is a stub.
describe("CSV artifact through the real download read", () => {
  afterEach(() => vi.unstubAllGlobals());

  function serve(text: string) {
    const body = countedStream(text, 64 * 1024);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body.stream)));
    return body;
  }

  it("previews a CSV file of exactly the byte limit", async () => {
    const csv = csvOfBytes(TEXT_PREVIEW_MAX_BYTES);
    const body = serve(csv);
    const deps = makeDeps({ fetchContent: fetchArtifactContent });

    const result = await loadArtifactPreview(
      { artifactId: "c1", mimeType: "text/csv", fileSizeBytes: TEXT_PREVIEW_MAX_BYTES },
      deps
    );

    expect(result).toEqual({ kind: "text", text: csv });
    expect(fetch).toHaveBeenCalledWith("https://api.test/downloads/tok", expect.anything());
    expect(body.cancelled()).toBe(false);
  });

  it("stops a CSV stream that exceeds the limit when the recorded size is wrong", async () => {
    const body = serve(csvOfBytes(TEXT_PREVIEW_MAX_BYTES * 3));
    const deps = makeDeps({ fetchContent: fetchArtifactContent });

    await expect(
      // The recorded size is under the limit, so the size check passes.
      loadArtifactPreview({ artifactId: "c2", mimeType: "text/csv", fileSizeBytes: 512 }, deps)
    ).rejects.toBeInstanceOf(ArtifactPreviewTooLargeError);
    expect(deps.createDownload).toHaveBeenCalledWith("c2");
    expect(body.cancelled()).toBe(true);
    expect(body.bytesPulled()).toBeLessThan(TEXT_PREVIEW_MAX_BYTES * 2);
  });
});
