"use client";

import { useInfiniteQuery, type InfiniteData } from "@tanstack/react-query";
import type { MemoriesResponse, Memory, MemoryScope } from "@cogniplane/shared-types";

import { listMemories } from "@/lib/memories-api";
import { uniquePageItems } from "@/lib/unique-page-items";

export const memoriesKey = (scope: MemoryScope) =>
  ["settings", "memories", scope.tenantId, scope.userId] as const;

/** The loaded pages, as the query cache holds them. */
export type MemoriesData = InfiniteData<MemoriesResponse, string | undefined>;

/** A response came back for another account or organization. */
export class MemoriesScopeError extends Error {
  constructor() { super("Your account or organization changed. Reload this page."); }
}

/** Puts the saved memory in place of the loaded copy, on the page that holds it. */
export function replaceLoadedMemory(data: MemoriesData | undefined, memory: Memory): MemoriesData | undefined {
  return data && {
    ...data,
    pages: data.pages.map((page) => ({
      ...page, memories: page.memories.map((item) => item.id === memory.id ? memory : item)
    }))
  };
}

/** Removes a deleted memory from the loaded pages and from the count. */
export function removeLoadedMemory(data: MemoriesData | undefined, memoryId: string): MemoriesData | undefined {
  return data && {
    ...data,
    pages: data.pages.map((page) => ({
      ...page,
      total: Math.max(0, page.total - 1),
      memories: page.memories.filter((item) => item.id !== memoryId)
    }))
  };
}

/**
 * The signed-in user's memories, one page at a time, most recently updated
 * first. The cache key holds the tenant and the user, and a response for any
 * other account is an error, so one account never shows another's memories.
 *
 * A refetch reads the same number of pages again, in order, from the first
 * page. So a memory that the user opened on a later page usually stays in the
 * list. When memories were added or moved to the top meanwhile, the last rows
 * move to the next page, which "Load more" reads again. `data.memories` joins
 * the pages and drops a row that a later page repeats. `data.total` is the
 * count of the last page read.
 */
export function useMemories(scope: MemoryScope | null) {
  return useInfiniteQuery({
    queryKey: scope ? memoriesKey(scope) : ["settings", "memories", "signed-out"],
    enabled: Boolean(scope),
    // The agent saves memories in the chat, so the page reads the list again each time it opens.
    refetchOnMount: "always",
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page: MemoriesResponse) => page.nextCursor ?? undefined,
    queryFn: async ({ pageParam }) => {
      if (!scope) throw new Error("Sign in to view your memories.");
      const result = await listMemories(pageParam);
      if (result.scope.tenantId !== scope.tenantId || result.scope.userId !== scope.userId) {
        throw new MemoriesScopeError();
      }
      return result;
    },
    select: (data) => ({
      memories: uniquePageItems(data.pages.map((page) => ({ items: page.memories })), (memory) => memory.id),
      total: data.pages[data.pages.length - 1]?.total ?? 0
    })
  });
}
