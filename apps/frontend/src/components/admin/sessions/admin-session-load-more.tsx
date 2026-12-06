"use client";

import type { AdminSessionTimelineControl } from "../../../hooks/use-admin-session-detail";
import { Button } from "@/components/ui/button";
import { HINT } from "../../../lib/ui-tokens";

/**
 * Says that a list of the session is not complete, and loads its next page.
 * It renders nothing when all rows are loaded.
 */
export function AdminSessionLoadMore(props: {
  timeline: AdminSessionTimelineControl;
  /** What is loaded, for example "Showing the first 100 of 3,000 messages." */
  summary: string;
  /** Button text, for example "Load more messages". */
  label: string;
}) {
  const { timeline } = props;
  if (!timeline.hasMore) return null;
  return (
    <div className="mt-3 flex flex-col items-start gap-2">
      <p role="status" className={HINT}>{props.summary}</p>
      <Button
        type="button"
        variant="outline"
        aria-disabled={timeline.isLoading}
        aria-busy={timeline.isLoading}
        onClick={() => {
          if (!timeline.isLoading) timeline.loadMore();
        }}
      >
        {timeline.isLoading ? "Loading…" : props.label}
      </Button>
      {timeline.error ? <p role="alert" className="text-sm text-danger">{timeline.error}</p> : null}
    </div>
  );
}
