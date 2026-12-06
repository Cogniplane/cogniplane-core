"use client";

import { Button } from "@/components/ui/button";
import { HINT } from "../lib/ui-tokens";

/**
 * Says that a paged list is not complete, and loads its next page. It renders
 * nothing when all rows are loaded.
 */
export function LoadMore(props: {
  hasMore: boolean;
  isLoading: boolean;
  onLoadMore: () => void;
  /** What is loaded, for example "Showing the first 100 projects." */
  summary: string;
  /** Button text, for example "Load more projects". */
  label: string;
  error?: string | null;
  className?: string;
}) {
  if (!props.hasMore) return null;
  return (
    <div className={props.className ?? "flex flex-col items-start gap-2"}>
      <p role="status" className={HINT}>{props.summary}</p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        aria-disabled={props.isLoading}
        aria-busy={props.isLoading}
        onClick={() => {
          if (!props.isLoading) props.onLoadMore();
        }}
      >
        {props.isLoading ? "Loading…" : props.label}
      </Button>
      {props.error ? <p role="alert" className="text-sm text-danger">{props.error}</p> : null}
    </div>
  );
}
