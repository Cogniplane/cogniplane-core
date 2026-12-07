"use client";

import { useCallback, useEffect, useId, useMemo, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

import { ARTIFACT_MAX_TAG_LENGTH, type AdminArtifactRow } from "@cogniplane/shared-types";

import {
  ADMIN_ARTIFACT_USER_ID_MAX_LENGTH,
  EMPTY_ADMIN_ARTIFACTS_FILTER_STATE,
  adminArtifactAvailability,
  adminArtifactsFilterStateToParams,
  adminArtifactsFilterStateToSearchString,
  hasAdminArtifactsFilter,
  parseAdminArtifactsFilterState,
  type AdminArtifactsFilterState
} from "./admin-artifacts.logic";
import {
  ARTIFACT_MIME_CLASS_LABELS,
  ARTIFACT_MIME_CLASS_OPTIONS,
  ARTIFACT_SORT_LABELS,
  ARTIFACT_SORT_OPTIONS,
  ARTIFACT_STATUS_LABELS,
  ARTIFACT_STATUS_OPTIONS,
  ARTIFACT_TYPE_LABELS,
  ARTIFACT_TYPE_OPTIONS,
  toggleInArray
} from "../../artifact-browser.logic";
import { formatArtifactStatus, formatFileSize } from "../../artifact-panel.logic";
import { PiiChip } from "../../artifact-pii-chip";
import { ArtifactTextMetadata } from "../../artifact-text-metadata";
import { MultiSelectFilter } from "../../multi-select-filter";
import { useAdminArtifactDownload } from "../../../hooks/use-admin-artifact-download";
import { useAdminArtifactsData } from "../../../hooks/use-admin-artifacts-data";
import { formatTimestamp } from "../../../lib/time-format";
import { HINT, PILL_GRAY } from "../../../lib/ui-tokens";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";

const SECTION_DESCRIPTION =
  "Find files that members uploaded or generated in their personal chats and in project chats. Files of every project are listed, also when you have no role in the project. Deleted files are not listed. Each download writes an audit event.";

function AdminArtifactRowView(props: {
  artifact: AdminArtifactRow;
  isDownloading: boolean;
  downloadError: string | undefined;
  /** Absent when the list already shows this member only. */
  onShowMember?: (userId: string) => void;
  onDownload: (artifactId: string) => void;
}) {
  const { artifact } = props;
  const availabilityId = useId();
  const errorId = useId();
  const availability = adminArtifactAvailability(artifact);
  const member = artifact.userEmail ?? artifact.userId;
  // A project chat names its project. A project with no name in the response still shows as a project.
  const project = artifact.projectId ? (artifact.projectName?.trim() || artifact.projectId) : null;
  const describedBy = [availability ? availabilityId : null, props.downloadError ? errorId : null]
    .filter(Boolean).join(" ") || undefined;

  return (
    <div role="listitem" className="flex flex-col gap-3 border-b border-outline-variant p-4 text-sm last:border-b-0 hover:bg-surface-container-low sm:flex-row sm:items-start sm:gap-4">
      <div className="min-w-0 flex-1">
        <p className="break-words font-medium text-on-surface [overflow-wrap:anywhere]">{artifact.artifactName}</p>
        <p className="mt-1 break-words text-xs text-on-surface-variant [overflow-wrap:anywhere]">
          {member}
          {" · "}
          {project ? <>Project: {project}{" · "}</> : null}
          <Link className="underline underline-offset-2 hover:text-on-surface" href={`/admin/sessions/${encodeURIComponent(artifact.sessionId)}`}>
            {artifact.sessionName.trim() || "Open session"}
          </Link>
        </p>
        <ArtifactTextMetadata description={artifact.description} tags={artifact.tags} />
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <span className={PILL_GRAY}>{ARTIFACT_TYPE_LABELS[artifact.artifactType]}</span>
          <span className={PILL_GRAY}>{artifact.mimeType}</span>
          <span className="text-xs text-on-surface-faint">{formatFileSize(artifact.fileSizeBytes)}</span>
          {artifact.status !== "ready" ? <span className={PILL_GRAY}>{formatArtifactStatus(artifact.status)}</span> : null}
          {artifact.pii ? <PiiChip pii={artifact.pii} /> : null}
          <time className="text-xs text-on-surface-faint" dateTime={artifact.createdAt}>{formatTimestamp(artifact.createdAt)}</time>
        </div>
        {availability ? <p id={availabilityId} className="mt-2 max-w-prose text-xs leading-5 text-on-surface-variant">{availability}</p> : null}
        {props.downloadError ? <p id={errorId} role="alert" className="mt-2 text-sm text-danger">{props.downloadError}</p> : null}
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-2 sm:pt-0.5">
        {props.onShowMember ? (
          <Button type="button" variant="ghost" size="sm" className="h-10 sm:h-8"
            aria-label={`Member's files: ${member}`}
            title="Show only the files of this member"
            onClick={() => props.onShowMember?.(artifact.userId)}>
            Member&apos;s files
          </Button>
        ) : null}
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-10 sm:h-8"
          aria-label={`${props.isDownloading ? "Preparing download of" : "Download"} ${artifact.artifactName}`}
          aria-describedby={describedBy}
          aria-busy={props.isDownloading}
          disabled={!artifact.canDownload || props.isDownloading}
          onClick={() => props.onDownload(artifact.artifactId)}
        >
          {props.isDownloading ? "Preparing…" : "Download"}
        </Button>
      </div>
    </div>
  );
}

export function AdminArtifactsSection() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const [state, setState] = useState<AdminArtifactsFilterState>(() =>
    parseAdminArtifactsFilterState(new URLSearchParams(searchParams.toString()))
  );

  // The text fields change on each key. The request and the URL follow after a pause.
  const [textFilters, setTextFilters] = useState({ q: state.q, tag: state.tag, userId: state.userId });
  useEffect(() => {
    const timer = setTimeout(() => setTextFilters({ q: state.q, tag: state.tag, userId: state.userId }), 300);
    return () => clearTimeout(timer);
  }, [state.q, state.tag, state.userId]);

  const settledState = useMemo<AdminArtifactsFilterState>(
    () => ({ ...state, ...textFilters }),
    [state, textFilters]
  );

  // The settled filters go to the URL, so an admin can bookmark or share the view.
  useEffect(() => {
    const qs = adminArtifactsFilterStateToSearchString(settledState);
    router.replace(qs ? `${pathname}?${qs}` : pathname);
  }, [settledState, pathname, router]);

  const filters = useMemo(() => adminArtifactsFilterStateToParams(settledState), [settledState]);
  const { artifacts, error, available, isLoading, hasMore, isLoadingMore, loadMore, isRetrying, retry } =
    useAdminArtifactsData(filters);
  const downloads = useAdminArtifactDownload();

  const hasFilters = hasAdminArtifactsFilter(state) || state.sort !== EMPTY_ADMIN_ARTIFACTS_FILTER_STATE.sort;
  const hasSettledFilters = hasAdminArtifactsFilter(settledState);

  // A selected member applies at once: it is a choice, not typed text.
  const applyNow = useCallback((next: AdminArtifactsFilterState) => {
    setState(next);
    setTextFilters({ q: next.q, tag: next.tag, userId: next.userId });
  }, []);
  const clearFilters = useCallback(() => applyNow(EMPTY_ADMIN_ARTIFACTS_FILTER_STATE), [applyNow]);
  const showMember = useCallback((userId: string) => applyNow({ ...state, userId }), [applyNow, state]);

  const showRows = available && (!error || artifacts.length > 0);

  return (
    <section id="artifacts" aria-label="Files" className="flex flex-col gap-5 pt-5">
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-on-surface">Files</h2>
              <p className="mt-1 max-w-prose text-sm text-on-surface-variant">{SECTION_DESCRIPTION}</p>
            </div>
            {showRows && !isLoading ? (
              <span className={PILL_GRAY}>
                Showing {artifacts.length} file{artifacts.length === 1 ? "" : "s"}{hasMore ? "+" : ""}
              </span>
            ) : null}
          </div>
        </CardHeader>
        <CardContent className="flex min-w-0 flex-col gap-4">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              type="search"
              aria-label="Search files by name or description"
              placeholder="Search by name or description"
              maxLength={255}
              value={state.q}
              onChange={(event) => setState((s) => ({ ...s, q: event.target.value }))}
              className="w-full sm:w-64"
            />
            <Input
              aria-label="Filter by member user ID"
              placeholder="Member user ID"
              maxLength={ADMIN_ARTIFACT_USER_ID_MAX_LENGTH}
              value={state.userId}
              onChange={(event) => setState((s) => ({ ...s, userId: event.target.value }))}
              className="w-full sm:w-56"
            />
            <Input
              aria-label="Filter by exact tag"
              placeholder="Filter by exact tag"
              maxLength={ARTIFACT_MAX_TAG_LENGTH}
              value={state.tag}
              onChange={(event) => setState((s) => ({ ...s, tag: event.target.value }))}
              className="w-full sm:w-40"
            />
            <MultiSelectFilter
              label="Source"
              options={ARTIFACT_TYPE_OPTIONS}
              optionLabel={(value) => ARTIFACT_TYPE_LABELS[value as keyof typeof ARTIFACT_TYPE_LABELS]}
              selected={state.type}
              onToggle={(value) => setState((s) => ({ ...s, type: toggleInArray(s.type, value) }))}
            />
            <MultiSelectFilter
              label="File status"
              options={ARTIFACT_STATUS_OPTIONS}
              optionLabel={(value) => ARTIFACT_STATUS_LABELS[value as keyof typeof ARTIFACT_STATUS_LABELS]}
              selected={state.status}
              onToggle={(value) => setState((s) => ({ ...s, status: toggleInArray(s.status, value) }))}
            />
            <MultiSelectFilter
              label="File format"
              options={ARTIFACT_MIME_CLASS_OPTIONS}
              optionLabel={(value) => ARTIFACT_MIME_CLASS_LABELS[value as keyof typeof ARTIFACT_MIME_CLASS_LABELS]}
              selected={state.mimeClass}
              onToggle={(value) => setState((s) => ({ ...s, mimeClass: toggleInArray(s.mimeClass, value) }))}
            />
            <Select
              value={state.sort}
              onValueChange={(value) => setState((s) => ({ ...s, sort: value as AdminArtifactsFilterState["sort"] }))}
            >
              <SelectTrigger aria-label="Sort files" size="sm" className="h-10 w-44 sm:h-8">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ARTIFACT_SORT_OPTIONS.map((option) => (
                  <SelectItem key={option} value={option}>{ARTIFACT_SORT_LABELS[option]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            {hasFilters ? (
              <Button type="button" variant="ghost" size="sm" onClick={clearFilters}>Clear</Button>
            ) : null}
          </div>

          {error ? (
            <div role="alert" className="space-y-2 text-sm text-danger">
              <p>{error}</p>
              {artifacts.length > 0 ? <p className="text-on-surface-variant">The loaded files are still shown.</p> : null}
              {available && (artifacts.length === 0 || !hasMore) ? (
                <Button type="button" variant="outline" size="sm" disabled={isRetrying} onClick={retry}>
                  Try again
                </Button>
              ) : null}
            </div>
          ) : null}

          {showRows ? (
            <div role={artifacts.length ? "list" : undefined} aria-label={artifacts.length ? "Files" : undefined} className="rounded-lg border border-outline-variant bg-surface">
              {isLoading ? (
                <p role="status" className="px-4 py-8 text-center text-sm text-on-surface-variant">Loading files…</p>
              ) : artifacts.length === 0 ? (
                <div className="space-y-3 px-4 py-8 text-center text-sm">
                  <h3 className="font-medium text-on-surface">{hasSettledFilters ? "No files match these filters." : "No files yet."}</h3>
                  {hasSettledFilters ? (
                    <Button type="button" variant="outline" size="sm" onClick={clearFilters}>Clear filters</Button>
                  ) : (
                    <p className={`mx-auto max-w-prose ${HINT}`}>Files appear here when a member uploads a file or the assistant creates one in a chat.</p>
                  )}
                </div>
              ) : (
                artifacts.map((artifact) => (
                  <AdminArtifactRowView
                    key={artifact.artifactId}
                    artifact={artifact}
                    isDownloading={downloads.busyIds.has(artifact.artifactId)}
                    downloadError={downloads.errors[artifact.artifactId] || undefined}
                    onShowMember={settledState.userId === artifact.userId ? undefined : showMember}
                    onDownload={(artifactId) => void downloads.download(artifactId)}
                  />
                ))
              )}
            </div>
          ) : null}

          {hasMore ? (
            <div className="flex justify-center">
              <Button type="button" variant="outline" size="sm" disabled={isLoadingMore} onClick={loadMore}>
                {isLoadingMore ? "Loading more…" : error ? "Retry loading more" : "Load more"}
              </Button>
            </div>
          ) : null}
        </CardContent>
      </Card>
    </section>
  );
}
