"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";
import type { AdminSessionDetailOverview, AdminSessionDetailResponse } from "@cogniplane/shared-types";
import { AdminSessionDetailSidebar } from "./admin-session-detail-sidebar";
import type { AdminSessionTimelines } from "../../../hooks/use-admin-session-detail";
import { SessionCopyButton } from "./session-copy-button";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { formatTimestamp } from "../../../lib/time-format";
import { PILL_AMBER, PILL_GRAY, PILL_GREEN, HINT } from "../../../lib/ui-tokens";

function statusBadgeClass(status: AdminSessionDetailOverview["status"]): string {
  switch (status) {
    case "active":
      return PILL_GREEN;
    case "errored":
    default:
      return PILL_GRAY;
  }
}

function HeaderStrip(props: { overview: AdminSessionDetailOverview }) {
  const { overview } = props;
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 w-full sm:flex-1">
            <h3 className="text-lg font-semibold text-on-surface [overflow-wrap:anywhere]">
              {overview.sessionName || "Session"}
            </h3>
            <p className="mt-1 text-sm text-on-surface-variant [overflow-wrap:anywhere]">
              {overview.userEmail ?? overview.userId} · started{" "}
              {formatTimestamp(overview.createdAt)}
            </p>
            {overview.projectId ? (
              <p className="mt-1 text-sm text-on-surface-variant [overflow-wrap:anywhere]">
                Project: {overview.projectName?.trim() || overview.projectId}
              </p>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {/* A session in Trash is not "active": show the Trash state, and keep "errored". */}
            {overview.trashed ? <span className={PILL_AMBER}>In Trash</span> : null}
            {overview.trashed && overview.status === "active"
              ? null
              : <span className={statusBadgeClass(overview.status)}>{overview.status}</span>}
            <SessionCopyButton value={overview.sessionId} label="Copy session ID" size="sm">Copy session ID</SessionCopyButton>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        <p className="break-all text-xs text-on-surface-faint">{overview.sessionId}</p>
        {overview.trashed ? (
          // No promise about deletion: retention can be off, and an old Trash
          // row with no stored time is never deleted by the retention job.
          <p className="mt-2 text-sm text-on-surface-variant">
            {overview.trashedAt
              ? `This session went to Trash on ${formatTimestamp(overview.trashedAt)}.`
              : "This session is in Trash."}{" "}
            You can read it here while it is in Trash.
          </p>
        ) : null}
        {overview.projectId ? (
          <p className="mt-2 text-sm text-on-surface-variant">
            This is a project chat. Your temporary approval covers this session and its files, also when you have no role in the project.
          </p>
        ) : null}
        <p className={`mt-2 ${HINT}`}>
          {overview.projectId
            ? "Each view of this session writes an audit event (admin.session.viewed) that names the project."
            : "Each view of this session writes an audit event (admin.session.viewed)."}{" "}
          The Audit events tab does not list these events.
        </p>
      </CardContent>
    </Card>
  );
}

export function AdminSessionDetailView(props: {
  detail: AdminSessionDetailResponse | null;
  timelines: AdminSessionTimelines;
  error: string | null;
  available: boolean;
  isNotFound: boolean;
  isLoading: boolean;
  isRefreshing: boolean;
  retry: () => void;
  backHref: string;
}) {
  const { detail, timelines, error, available, isNotFound, isLoading, isRefreshing, retry, backHref } = props;
  const heading = useRef<HTMLHeadingElement>(null);
  const retryOwner = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!isRefreshing && !error && detail && retryOwner.current) {
      if (document.activeElement === retryOwner.current) heading.current?.focus();
      retryOwner.current = null;
    }
  }, [isRefreshing, error, detail]);
  return (
    <section id="session-detail" className="flex flex-col gap-5">
      <div>
        <h2 ref={heading} tabIndex={-1} className="scroll-mt-2 rounded-sm text-lg font-semibold text-on-surface outline-none focus:ring-[3px] focus:ring-ring/50">Session detail</h2>
      </div>

      {error ? <p role="alert" className="text-sm text-danger">{detail ? "Session detail could not be updated. The loaded evidence remains below. " : ""}{error}</p> : null}

      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        <Button asChild variant="outline" className="min-h-11 w-full sm:w-auto">
          <Link href={backHref}>
            <span aria-hidden="true">←</span>
            Back to sessions
          </Link>
        </Button>
        {error || detail ? (
          <Button
            variant="outline"
            className="min-h-11 min-w-36 w-full sm:w-auto"
            aria-disabled={isRefreshing}
            aria-busy={isRefreshing}
            onClick={event => {
              if (!isRefreshing) {
                retryOwner.current = event.currentTarget;
                retry();
              }
            }}
          >
            {isRefreshing ? "Reloading…" : "Reload session"}
          </Button>
        ) : null}
      </div>

      {isLoading ? (
        <Card>
          <CardContent className="pt-6">
            <p role="status" className={HINT}>Loading session…</p>
          </CardContent>
        </Card>
      ) : null}

      {!isLoading && isNotFound ? (
        <Card>
          <CardContent className="pt-6">
            <p className="text-sm text-danger">Session unavailable. Check the session ID and your review approval.</p>
          </CardContent>
        </Card>
      ) : null}

      {!isLoading && available && detail ? (
        <>
          {detail.reviewUntil && <p>Review ends at {new Date(detail.reviewUntil).toLocaleTimeString()}.</p>}
          <HeaderStrip overview={detail.overview} />

          <AdminSessionDetailSidebar key={detail.overview.sessionId} detail={detail} timelines={timelines} />
        </>
      ) : null}
    </section>
  );
}
