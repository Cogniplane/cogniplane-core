import { describe, expect, it } from "vitest";

import { ApiError } from "./api-client";
import { columnName, describeOfficePreviewError, groupDocumentBlocks } from "./office-preview";

const apiError = (status: number, code: string) =>
  new ApiError({ status, code, method: "GET", path: "/artifacts/a/preview-office", message: "server text" });

describe("describeOfficePreviewError", () => {
  it.each([
    [422, "office_preview_too_large"],
    [422, "office_preview_failed"],
    [422, "office_preview_unsupported"],
    [422, "artifact_not_ready"]
  ])("gives a final answer for %s %s", (status, code) => {
    const problem = describeOfficePreviewError(apiError(status, code));
    expect(problem.kind).toBe("final");
    expect(problem.message).not.toContain("server text");
  });

  it.each([
    [503, "office_preview_busy"],
    [429, "limit_exceeded"],
    [404, "artifact_not_found"],
    [409, "project_file_changed"],
    [500, "internal_error"]
  ])("offers a retry for %s %s", (status, code) => {
    expect(describeOfficePreviewError(apiError(status, code)).kind).toBe("retry");
  });

  it("offers a retry for an error that is not from the API", () => {
    expect(describeOfficePreviewError(new TypeError("Failed to fetch")).kind).toBe("retry");
  });
});

describe("columnName", () => {
  it.each([[0, "A"], [25, "Z"], [26, "AA"], [51, "AZ"], [52, "BA"], [701, "ZZ"], [702, "AAA"]])("%d is %s", (index, name) => {
    expect(columnName(index)).toBe(name);
  });
});

describe("groupDocumentBlocks", () => {
  it("puts list items that follow each other in one list", () => {
    expect(groupDocumentBlocks([
      { type: "heading", level: 1, text: "Title" },
      { type: "listItem", level: 0, text: "One" },
      { type: "listItem", level: 1, text: "Two" },
      { type: "paragraph", text: "Between" },
      { type: "listItem", level: 0, text: "Three" }
    ])).toEqual([
      { type: "block", block: { type: "heading", level: 1, text: "Title" } },
      { type: "list", items: [{ level: 0, text: "One" }, { level: 1, text: "Two" }] },
      { type: "block", block: { type: "paragraph", text: "Between" } },
      { type: "list", items: [{ level: 0, text: "Three" }] }
    ]);
  });
});
