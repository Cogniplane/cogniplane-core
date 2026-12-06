import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";

import type { ArtifactRelationshipsResponse } from "@cogniplane/shared-types";
import { useArtifactActions } from "../hooks/use-artifact-actions";
import { getArtifactRelationships } from "../lib/artifact-api";
import { ApiError } from "../lib/api-client";
import { isPreviewableMimeType, exceedsTextPreviewLimit } from "../lib/artifact-preview";
import { queryKeys } from "../lib/query-keys";
import { ArtifactPreviewModal } from "./artifact-preview-modal";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";

export function ArtifactRelationshipsDialog(props: { artifactId: string; onClose: () => void }) {
  const [artifactId, setArtifactId] = useState(props.artifactId);
  const [cursor, setCursor] = useState<string | null>(null);
  const [previous, setPrevious] = useState<{ artifactId: string; cursor: string | null } | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const query = useQuery({
    queryKey: queryKeys.artifacts.relationships(artifactId, cursor),
    queryFn: ({ signal }) => getArtifactRelationships(artifactId, cursor, signal),
    staleTime: 0,
    gcTime: 0,
    retry: false
  });
  const actions = useArtifactActions({ onError: toast.error });
  const data = query.isFetching || query.isError ? undefined : query.data;
  const current = data?.artifact;
  const previewable = current?.canReadContent && isPreviewableMimeType(current.mimeType);

  function navigate(id: string, page: string | null = null) {
    title.current?.focus();
    if (id !== artifactId) setPrevious({ artifactId, cursor });
    setArtifactId(id);
    setCursor(page);
  }

  function fileLink(file: ArtifactRelationshipsResponse["derived"][number]) {
    return <Button type="button" variant="link" className="h-auto max-w-full justify-start whitespace-normal px-0 text-left [overflow-wrap:anywhere]"
      onClick={() => navigate(file.artifactId)}>{file.artifactName}</Button>;
  }

  return (
    <Dialog open onOpenChange={open => { if (!open) props.onClose(); }}>
      <DialogContent aria-describedby={undefined}>
        <DialogTitle ref={title} tabIndex={-1}>Related files</DialogTitle>
        {query.isError ? (
          <div className="space-y-2">
            <p role="alert">{query.error instanceof ApiError && query.error.status === 404
              ? "This file is no longer available." : "Could not load related files."}</p>
            {previous && <Button type="button" size="sm" variant="ghost"
              onClick={() => { navigate(previous.artifactId, previous.cursor); setPrevious(null); }}>Back to previous file</Button>}
            <Button type="button" size="sm" variant="outline" onClick={() => void query.refetch()}>Try again</Button>
          </div>
        ) : !data || !current ? <p role="status">Loading related files…</p> : (
          <>
            <div className="space-y-2">
              <h3 aria-live="polite" className="font-medium [overflow-wrap:anywhere]">{current.artifactName}</h3>
              <div className="flex gap-2">
                <Button type="button" variant="outline" size="sm" disabled={!previewable}
                  onClick={() => void actions.openPreview(current)}>Preview</Button>
                <Button type="button" variant="outline" size="sm" disabled={!current.canReadContent || actions.downloadArtifactId === current.artifactId}
                  onClick={() => void actions.handleDownloadArtifact(current.artifactId)}>Download</Button>
              </div>
            </div>
            <section>
              <h3 className="text-sm font-medium">Source file</h3>
              {data.source ? fileLink(data.source) : <p className="text-sm text-on-surface-variant">No source file available.</p>}
            </section>
            <section>
              <h3 className="text-sm font-medium">Derived files</h3>
              {data.derived.length ? (
                <ul>{data.derived.map(file => <li key={file.artifactId}>{fileLink(file)}</li>)}</ul>
              ) : <p className="text-sm text-on-surface-variant">No derived files available.</p>}
              <div className="flex flex-wrap gap-2">
                {cursor && <Button type="button" size="sm" variant="ghost" onClick={() => navigate(artifactId)}>First page</Button>}
                {data.nextCursor && <Button type="button" size="sm" variant="outline" onClick={() => navigate(artifactId, data.nextCursor)}>Next page</Button>}
              </div>
            </section>
          </>
        )}
        {actions.previewArtifactId && (
          <ArtifactPreviewModal
            artifactName={actions.previewName} mimeType={actions.previewMimeType}
            content={actions.previewContent} imageUrl={actions.previewImageUrl} error={actions.previewError}
            pdf={actions.previewPdfSource}
            office={actions.previewOfficeSource}
            onDownload={() => { if (actions.previewArtifactId) void actions.handleDownloadArtifact(actions.previewArtifactId); }}
            downloadError={actions.downloadError}
            onRetry={current && previewable && !exceedsTextPreviewLimit(current) ? () => void actions.openPreview(current) : undefined}
            onClose={actions.closePreview}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
