import { beforeEach, expect, it, vi } from "vitest";
import { wireRequest as request } from "../test-helpers/api-client-mock";
import { fetchWithAuthRetry, buildErrorMessage } from "./api-client";
import { ArtifactPreviewTooLargeError, TEXT_PREVIEW_MAX_BYTES } from "./artifact-preview";
import { countedStream, csvOfBytes } from "../test-helpers/preview-streams";
import {
  getProjectFileHistory,
  getProjectFilePickerSelection,
  getProjectFolder,
  getProjectVersionText,
  listProjectFilePicker,
  listProjectFolders,
  listProjectLibraryFiles,
  permanentlyDeleteProjectFile,
} from "./project-file-api";
vi.mock("./api-client", async () => (await import("../test-helpers/api-client-mock")).apiClientMock({
  fetchWithAuthRetry: vi.fn(),
  buildErrorMessage: vi.fn(),
}));
beforeEach(() => vi.resetAllMocks());

it("deletes the selected Trash entry", async () => {
  await permanentlyDeleteProjectFile("p/1", "f/2");
  expect(request).toHaveBeenCalledWith("/projects/p%2F1/library/trash/f%2F2", { method: "DELETE" });
});

it("encodes page filters and omits empty ones", async () => {
  vi.mocked(request).mockResolvedValue({ items: [], nextCursor: null });
  await listProjectLibraryFiles("p/1", { section: "published", folderId: null, q: "", sort: "name" });
  expect(request).toHaveBeenLastCalledWith(
    "/projects/p%2F1/library/files?section=published&sort=name",
    { signal: undefined },
  );
  await listProjectLibraryFiles("p", { section: "trash", q: "a&b", sort: "updated", cursor: "c+/=" });
  expect(request).toHaveBeenLastCalledWith(
    "/projects/p/library/files?section=trash&q=a%26b&sort=updated&cursor=c%2B%2F%3D",
    { signal: undefined },
  );
  await listProjectFolders("p", { parentId: "f1" });
  expect(request).toHaveBeenLastCalledWith("/projects/p/library/folders?parentId=f1", { signal: undefined });
  await listProjectFilePicker("p", { kind: "published" });
  expect(request).toHaveBeenLastCalledWith("/projects/p/library/picker?kind=published", { signal: undefined });
});

it("repeats selection IDs and parses folder detail", async () => {
  vi.mocked(request).mockResolvedValueOnce({ items: [] });
  await getProjectFilePickerSelection("p", ["a", "b"]);
  expect(request).toHaveBeenLastCalledWith("/projects/p/library/picker/selection?ids=a&ids=b", { signal: undefined });
  vi.mocked(request).mockResolvedValueOnce({
    folder: { folderId: "f", parentId: null, name: "Research", deletedAt: null },
    ancestors: [],
    ancestorsTruncated: false,
    nearestLiveFolderId: "f",
  });
  await expect(getProjectFolder("p", "f")).resolves.toMatchObject({ folder: { name: "Research" } });
});

it("rejects a page without a cursor field", async () => {
  vi.mocked(request).mockResolvedValue({ items: [] });
  await expect(listProjectFolders("p", {})).rejects.toThrow();
});

const version = {
  versionId: "v2", fileId: "f1", versionNumber: 2, mimeType: "text/plain", fileSizeBytes: 1,
  checksumSha256: "a".repeat(64), createdBy: "u1", createdAt: "2026-09-13T00:00:00.000Z", restoredFromVersionId: null,
};

it("reads file history one page at a time", async () => {
  vi.mocked(request).mockResolvedValue({ versions: [version], nextCursor: "2" });
  expect(await getProjectFileHistory("p/1", "f/2")).toEqual({ versions: [version], nextCursor: "2" });
  expect(request).toHaveBeenLastCalledWith("/projects/p%2F1/library/files/f%2F2/versions?limit=50");
  await getProjectFileHistory("p/1", "f/2", "2");
  expect(request).toHaveBeenLastCalledWith("/projects/p%2F1/library/files/f%2F2/versions?limit=50&cursor=2");
});

it("reads the array of a backend older than paging as one last page", async () => {
  vi.mocked(request).mockResolvedValue([version]);
  expect(await getProjectFileHistory("p", "f")).toEqual({ versions: [version], nextCursor: null });
});

it("reads the text of a version of exactly the byte limit", async () => {
  const csv = csvOfBytes(TEXT_PREVIEW_MAX_BYTES);
  const body = countedStream(csv, 64 * 1024);
  vi.mocked(fetchWithAuthRetry).mockResolvedValue(new Response(body.stream));
  const { signal } = new AbortController();

  await expect(getProjectVersionText("p/1", "f/2", "v/3", TEXT_PREVIEW_MAX_BYTES, signal)).resolves.toBe(csv);
  expect(fetchWithAuthRetry).toHaveBeenCalledExactlyOnceWith(
    "/projects/p%2F1/library/files/f%2F2/versions/v%2F3/content",
    { signal },
  );
  expect(body.cancelled()).toBe(false);
});

it("stops the download of a version that exceeds the byte limit", async () => {
  // The content route sends no Content-Length, so only the count can stop it.
  const body = countedStream(csvOfBytes(TEXT_PREVIEW_MAX_BYTES * 3), 64 * 1024);
  vi.mocked(fetchWithAuthRetry).mockResolvedValue(new Response(body.stream));

  await expect(getProjectVersionText("p", "f", "v", TEXT_PREVIEW_MAX_BYTES)).rejects.toBeInstanceOf(
    ArtifactPreviewTooLargeError,
  );
  expect(body.cancelled()).toBe(true);
  expect(body.bytesPulled()).toBeLessThan(TEXT_PREVIEW_MAX_BYTES * 2);
});

it("gives the server message when the version content is refused", async () => {
  vi.mocked(fetchWithAuthRetry).mockResolvedValue(new Response("{}", { status: 404 }));
  vi.mocked(buildErrorMessage).mockResolvedValue("File not found.");

  await expect(getProjectVersionText("p", "f", "v", TEXT_PREVIEW_MAX_BYTES)).rejects.toThrow("File not found.");
});
