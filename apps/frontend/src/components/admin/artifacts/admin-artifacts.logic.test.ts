import { expect, it } from "vitest";

import {
  EMPTY_ADMIN_ARTIFACTS_FILTER_STATE,
  adminArtifactAvailability,
  adminArtifactsFilterStateToParams,
  adminArtifactsFilterStateToSearchString,
  hasAdminArtifactsFilter,
  parseAdminArtifactsFilterState
} from "./admin-artifacts.logic";

it("reads the member and the shared filters from a URL and drops values that the backend refuses", () => {
  const state = parseAdminArtifactsFilterState(new URLSearchParams(
    "userId=%20member-1%20&q=forecast&tag=Finance&type=upload&type=derived&status=failed&status=deleted&mimeClass=pdf&sort=size_desc"
  ));

  expect(state).toEqual({
    userId: "member-1", q: "forecast", tag: "finance", type: ["upload"], status: ["failed"], mimeClass: ["pdf"], sort: "size_desc"
  });
  expect(parseAdminArtifactsFilterState(new URLSearchParams(`userId=${"u".repeat(121)}&sort=newest`)))
    .toEqual(EMPTY_ADMIN_ARTIFACTS_FILTER_STATE);
});

it("writes the filters to a URL that it reads back to the same state", () => {
  const state = {
    userId: "member 1", q: "a&b", tag: "finance", type: ["generated"], status: ["ready", "failed"], mimeClass: ["text"],
    sort: "name_asc" as const
  };

  const search = adminArtifactsFilterStateToSearchString(state);

  expect(search).toBe("q=a%26b&tag=finance&type=generated&status=ready&status=failed&mimeClass=text&sort=name_asc&userId=member+1");
  expect(parseAdminArtifactsFilterState(new URLSearchParams(search))).toEqual(state);
  expect(adminArtifactsFilterStateToSearchString(EMPTY_ADMIN_ARTIFACTS_FILTER_STATE)).toBe("");
});

it("sends only the filters that are set", () => {
  expect(adminArtifactsFilterStateToParams(EMPTY_ADMIN_ARTIFACTS_FILTER_STATE)).toEqual({ sort: "created_desc" });
  expect(adminArtifactsFilterStateToParams({
    ...EMPTY_ADMIN_ARTIFACTS_FILTER_STATE, userId: " member-1 ", q: " forecast ", status: ["failed"]
  })).toEqual({ sort: "created_desc", userId: "member-1", q: "forecast", status: ["failed"] });
});

it("does not count the sort order or blank text as a filter", () => {
  expect(hasAdminArtifactsFilter({ ...EMPTY_ADMIN_ARTIFACTS_FILTER_STATE, sort: "name_asc", q: "  " })).toBe(false);
  expect(hasAdminArtifactsFilter({ ...EMPTY_ADMIN_ARTIFACTS_FILTER_STATE, userId: "member-1" })).toBe(true);
  expect(hasAdminArtifactsFilter({ ...EMPTY_ADMIN_ARTIFACTS_FILTER_STATE, mimeClass: ["pdf"] })).toBe(true);
});

it.each([
  [{ status: "ready", pii: null, canDownload: true }, null],
  [{ status: "ready", pii: { status: "scanned", findingsCount: 2 }, canDownload: true }, null],
  [{ status: "pending", pii: { status: "pending" }, canDownload: false }, "Download will be available when the file is ready."],
  [{ status: "processing", pii: null, canDownload: false }, "Download will be available when the file is ready."],
  [{ status: "failed", pii: null, canDownload: false }, "Download is unavailable for this failed file."],
  // A block or a failed scan sets a pending upload to failed. The verdict is the reason.
  [{ status: "failed", pii: { status: "blocked" }, canDownload: false }, "Download is unavailable because the PII policy blocked this file."],
  [{ status: "failed", pii: { status: "failed" }, canDownload: false }, "Download is unavailable because the PII scan did not complete."],
  [{ status: "ready", pii: { status: "blocked" }, canDownload: false }, "Download is unavailable because the PII policy blocked this file."],
  [{ status: "ready", pii: { status: "scanning" }, canDownload: false }, "Download will be available after the PII scan."],
  [{ status: "ready", pii: { status: "failed" }, canDownload: false }, "Download is unavailable because the PII scan did not complete."],
  // The backend refused for a reason that this client does not know.
  [{ status: "ready", pii: null, canDownload: false }, "Download is unavailable for this file."]
] as const)("explains the download state of %j", (row, expected) => {
  expect(adminArtifactAvailability(row)).toBe(expected);
});
