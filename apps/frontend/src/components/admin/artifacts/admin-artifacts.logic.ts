import type { AdminArtifactRow } from "@cogniplane/shared-types";

import type { AdminArtifactListParams } from "../../../lib/admin-api";
import {
  EMPTY_ARTIFACT_FILTER_STATE,
  artifactFilterStateToParams,
  artifactFilterStateToSearchString,
  parseArtifactFilterState,
  type ArtifactBrowserFilterState
} from "../../artifact-browser.logic";

/** The filters of the member browser and the member who owns the files. */
export type AdminArtifactsFilterState = ArtifactBrowserFilterState & { userId: string };

export const EMPTY_ADMIN_ARTIFACTS_FILTER_STATE: AdminArtifactsFilterState = {
  ...EMPTY_ARTIFACT_FILTER_STATE,
  userId: ""
};

/** The backend limit of the `userId` query value. */
export const ADMIN_ARTIFACT_USER_ID_MAX_LENGTH = 120;

export function parseAdminArtifactsFilterState(params: URLSearchParams): AdminArtifactsFilterState {
  const userId = (params.get("userId") ?? "").trim();
  return {
    ...parseArtifactFilterState(params),
    // A longer value gets a 400 from the backend: do not send it.
    userId: userId.length <= ADMIN_ARTIFACT_USER_ID_MAX_LENGTH ? userId : ""
  };
}

export function adminArtifactsFilterStateToSearchString(state: AdminArtifactsFilterState): string {
  const search = new URLSearchParams(artifactFilterStateToSearchString(state));
  if (state.userId.trim()) search.set("userId", state.userId.trim());
  return search.toString();
}

export function adminArtifactsFilterStateToParams(
  state: AdminArtifactsFilterState
): Omit<AdminArtifactListParams, "cursor" | "limit"> {
  const params: Omit<AdminArtifactListParams, "cursor" | "limit"> = artifactFilterStateToParams(state);
  if (state.userId.trim()) params.userId = state.userId.trim();
  return params;
}

/** True when a filter narrows the list. The sort order does not. */
export function hasAdminArtifactsFilter(state: AdminArtifactsFilterState): boolean {
  return Boolean(
    state.q.trim() || state.tag.trim() || state.userId.trim() ||
    state.type.length || state.status.length || state.mimeClass.length
  );
}

/**
 * Why a file cannot be downloaded, or null when it can. The backend decides
 * (`canDownload`); this only tells the admin the reason from the file's state.
 * The PII verdict comes first: a block also sets a pending upload to `failed`.
 */
export function adminArtifactAvailability(row: Pick<AdminArtifactRow, "status" | "pii" | "canDownload">): string | null {
  if (row.canDownload) return null;
  const verdict = row.pii?.status;
  if (verdict === "blocked") return "Download is unavailable because the PII policy blocked this file.";
  if (verdict === "failed") return "Download is unavailable because the PII scan did not complete.";
  if (row.status === "pending" || row.status === "processing") {
    return "Download will be available when the file is ready.";
  }
  if (row.status === "failed") return "Download is unavailable for this failed file.";
  if (verdict === "pending" || verdict === "scanning") return "Download will be available after the PII scan.";
  // The backend refused for a reason that this client does not know.
  return "Download is unavailable for this file.";
}
