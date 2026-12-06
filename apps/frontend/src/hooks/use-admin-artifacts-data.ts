"use client";

import { useInfiniteQuery } from "@tanstack/react-query";

import { listAdminArtifacts, type AdminArtifactListParams } from "../lib/admin-api";
import { isRouteNotFoundError, toRouteUnavailableMessage } from "../lib/error-utils";
import { queryKeys } from "../lib/query-keys";
import type { AdminArtifactRow, AdminArtifactsListResponse } from "@cogniplane/shared-types";

// Pagination owns the cursor. It is not in the cache key, so a new page does
// not start a new query.
type AdminArtifactFilters = Omit<AdminArtifactListParams, "cursor">;

export function useAdminArtifactsData(filters: AdminArtifactFilters = {}) {
  const query = useInfiniteQuery<AdminArtifactsListResponse>({
    queryKey: queryKeys.admin.artifacts(filters),
    queryFn: ({ pageParam }) =>
      listAdminArtifacts({
        ...filters,
        cursor: typeof pageParam === "string" ? pageParam : undefined
      }),
    initialPageParam: undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined
  });

  const loadError = query.error;
  const available = loadError ? !isRouteNotFoundError(loadError, "GET", "/admin/artifacts") : true;
  const artifacts: AdminArtifactRow[] = available
    ? query.data?.pages.flatMap((page) => page.items) ?? []
    : [];
  const errorMessage = loadError
    ? toRouteUnavailableMessage(loadError, {
        method: "GET",
        pathPrefix: "/admin/artifacts",
        featureName: "The admin file index",
        fallback: "Failed to load files."
      })
    : null;

  return {
    artifacts,
    error: errorMessage,
    available,
    isLoading: query.isLoading,
    hasMore: available && query.hasNextPage,
    isLoadingMore: query.isFetchingNextPage,
    isRetrying: query.isFetching,
    retry: () => { void query.refetch(); },
    loadMore: () => {
      if (query.hasNextPage && !query.isFetchingNextPage) {
        void query.fetchNextPage();
      }
    }
  };
}
