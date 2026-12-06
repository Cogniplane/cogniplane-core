import { beforeEach, expect, it, vi } from "vitest";
import { wireRequest as request } from "../test-helpers/api-client-mock";
import {
  getProjectFileHistory,
  getProjectFilePickerSelection,
  getProjectFolder,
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
