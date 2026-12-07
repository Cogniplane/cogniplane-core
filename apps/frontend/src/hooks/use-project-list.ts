"use client";

import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import type { Project } from "@cogniplane/shared-types";
import { listProjects } from "../lib/project-api";
import { queryKeys } from "../lib/query-keys";
import { toErrorMessage } from "../lib/error-utils";

/**
 * The projects that the member can read, one page at a time (the backend
 * sends 100 for each page). Every caller with the same filters shares the
 * cache, so a page that one view loads shows in the others too.
 */
export function useProjectList(options: {
  archived?: boolean; q?: string; enabled?: boolean; keepPrevious?: boolean;
  /** Only the projects where the member is an editor or owner. */
  editable?: boolean;
} = {}) {
  // `editable` is in the key only when it is set, so the lists without it keep their cache key.
  const filters = {
    archived: options.archived ?? false, q: options.q?.trim() ?? "", ...(options.editable ? { editable: true } : {})
  };
  const query = useInfiniteQuery({
    queryKey: queryKeys.projects.list(filters),
    queryFn: ({ pageParam }) => listProjects({ ...filters, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    placeholderData: options.keepPrevious ? keepPreviousData : undefined,
    enabled: options.enabled ?? true
  });
  const projects = useMemo(() => {
    // A project that gets activity while the member reads later pages moves
    // to an earlier page. A refetch reads it there again: keep one copy.
    const seen = new Set<string>();
    const rows: Project[] = [];
    for (const page of query.data?.pages ?? []) {
      for (const project of page.projects) {
        if (seen.has(project.projectId)) continue;
        seen.add(project.projectId);
        rows.push(project);
      }
    }
    return rows;
  }, [query.data]);
  return {
    query,
    projects,
    hasMore: query.hasNextPage,
    isLoadingMore: query.isFetchingNextPage,
    loadMoreError: query.isFetchNextPageError ? toErrorMessage(query.error, "Could not load more projects.") : null,
    loadMore: () => {
      if (query.hasNextPage && !query.isFetchingNextPage) void query.fetchNextPage();
    }
  };
}

export type ProjectListControl = Pick<ReturnType<typeof useProjectList>, "hasMore" | "isLoadingMore" | "loadMore" | "loadMoreError">;
