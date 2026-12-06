import { describe, expect, it } from "vitest";
import { ProjectFileHistoryResponseSchema } from "./project-file.js";

const version = {
  versionId: "version-2",
  fileId: "file-1",
  versionNumber: 2,
  mimeType: "text/markdown",
  fileSizeBytes: 12,
  checksumSha256: "a".repeat(64),
  createdBy: "user-1",
  createdAt: "2026-12-01T10:00:00.000Z",
  restoredFromVersionId: null
};

describe("ProjectFileHistoryResponseSchema", () => {
  it("keeps the cursor of a page", () => {
    expect(ProjectFileHistoryResponseSchema.parse({ versions: [version], nextCursor: "1" }))
      .toEqual({ versions: [version], nextCursor: "1" });
  });

  it("reads a page with no cursor as the last page", () => {
    expect(ProjectFileHistoryResponseSchema.parse({ versions: [version] }))
      .toEqual({ versions: [version], nextCursor: null });
  });

  it("reads the array of a backend with no paging as one last page", () => {
    expect(ProjectFileHistoryResponseSchema.parse([version, { ...version, versionId: "version-1", versionNumber: 1 }]))
      .toEqual({ versions: [version, { ...version, versionId: "version-1", versionNumber: 1 }], nextCursor: null });
  });

  it("rejects a response that is not a page and not an array of versions", () => {
    expect(ProjectFileHistoryResponseSchema.safeParse({ nextCursor: "1" }).success).toBe(false);
    expect(ProjectFileHistoryResponseSchema.safeParse([{ ...version, versionNumber: 0 }]).success).toBe(false);
  });
});
