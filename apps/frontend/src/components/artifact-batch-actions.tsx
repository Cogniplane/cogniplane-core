import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Artifact } from "@cogniplane/shared-types";

import { Button } from "@/components/ui/button";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger
} from "@/components/ui/alert-dialog";
import { MAX_BATCH_FILES, deleteArtifacts, exportArtifacts, type FileResult } from "../lib/artifact-batch";
import { queryKeys } from "../lib/query-keys";

export function useArtifactBatch() {
  const [selected, setSelected] = useState<Artifact[]>([]);
  const [operation, setOperation] = useState<"delete" | "export" | null>(null);
  const [results, setResults] = useState<FileResult[]>([]);
  const [download, setDownload] = useState<string | null>(null);
  const active = useRef<AbortController | null>(null);
  const cache = useQueryClient();

  useEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, []);
  useEffect(() => () => { if (download) URL.revokeObjectURL(download); }, [download]);

  function toggle(file: Artifact) {
    if (active.current) return;
    setSelected(current => {
      if (current.some(item => item.artifactId === file.artifactId)) {
        return current.filter(item => item.artifactId !== file.artifactId);
      }
      return current.length < MAX_BATCH_FILES ? [...current, file] : current;
    });
  }

  async function run(kind: "delete" | "export") {
    if (active.current || !selected.length) return;
    const controller = new AbortController();
    active.current = controller;
    setOperation(kind);
    setResults([]);
    if (kind === "export") setDownload(null);
    const outcomes = new Map<string, FileResult>();
    function report(result: FileResult) {
      outcomes.set(result.file.artifactId, result);
      if (active.current === controller) setResults([...outcomes.values()]);
    }
    try {
      if (kind === "delete") {
        await deleteArtifacts(selected, controller.signal, report);
      } else {
        const blob = await exportArtifacts(selected, controller.signal, report);
        if (blob && active.current === controller) setDownload(URL.createObjectURL(blob));
      }
    } catch {
      for (const file of selected) {
        if (!outcomes.has(file.artifactId) || outcomes.get(file.artifactId)?.success) {
          report({ file, success: false, message: controller.signal.aborted ? "Cancelled." : "Could not prepare the ZIP." });
        }
      }
    } finally {
      if (kind === "delete") {
        // A lost response can follow a committed delete. Refresh those lists too.
        void cache.invalidateQueries({ queryKey: queryKeys.artifacts.all });
        for (const id of new Set(selected.map(file => file.sessionId))) {
          void cache.invalidateQueries({ queryKey: queryKeys.sessions.artifacts(id) });
        }
        void cache.invalidateQueries({ queryKey: queryKeys.projects.all });
      }
      if (active.current === controller) {
        const retry = selected.filter(file => !outcomes.get(file.artifactId)?.success);
        setSelected(kind === "export" && retry.length === 0 ? selected : retry);
        active.current = null;
        setOperation(null);
      }
    }
  }

  return {
    selected, operation, results, download, toggle, run,
    clear: () => setSelected([]),
    stop: () => active.current?.abort()
  };
}

export function ArtifactBatchActions({ batch, visible }: {
  batch: ReturnType<typeof useArtifactBatch>;
  visible: Artifact[];
}) {
  const { selected, results, operation } = batch;
  const hidden = selected.filter(file => !visible.some(item => item.artifactId === file.artifactId)).length;
  return (
    <div className="space-y-2 text-sm">
      {selected.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span role="status">{selected.length} of {MAX_BATCH_FILES} selected{hidden ? ` (${hidden} outside this view)` : ""}.</span>
          {operation ? (
            <Button type="button" size="sm" variant="outline" onClick={batch.stop}>
              {operation === "export" ? "Cancel export" : "Stop after current file"}
            </Button>
          ) : (
            <>
              <Button type="button" size="sm" variant="outline" onClick={() => void batch.run("export")}>Export selected</Button>
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button type="button" size="sm" variant="outline">Delete selected</Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Delete {selected.length} selected {selected.length === 1 ? "file" : "files"}?</AlertDialogTitle>
                    <AlertDialogDescription>This removes each file from the artifact library and its chat. You cannot undo this action.</AlertDialogDescription>
                  </AlertDialogHeader>
                  <ul className="list-disc space-y-1 pl-5 text-sm">
                    {selected.map(file => <li key={file.artifactId} className="[overflow-wrap:anywhere]">{file.artifactName}</li>)}
                  </ul>
                  <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction variant="destructive" onClick={() => void batch.run("delete")}>Confirm delete</AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
              <Button type="button" size="sm" variant="ghost" onClick={batch.clear}>Clear selection</Button>
            </>
          )}
        </div>
      )}
      {selected.length > 0 && !operation && <p className="text-on-surface-variant">Selection stays when you filter or load more. Each ZIP holds up to 32 MiB.</p>}
      {selected.length === MAX_BATCH_FILES && <p>Selection limit reached. Clear a checkbox to select another file.</p>}
      <div aria-live="polite" aria-relevant="additions text">
        {operation && <p>{operation === "export" ? "Preparing ZIP…" : "Deleting files…"}</p>}
        {results.length > 0 && (
          <div>
            <ul aria-label="File results">
              {results.map(({ file, message }) => <li key={file.artifactId} className="[overflow-wrap:anywhere]">{file.artifactName} — {message}</li>)}
            </ul>
            {!operation && results.some(item => !item.success) && selected.length > 0 &&
              <p>Failed or skipped files stay selected for another attempt.</p>}
          </div>
        )}
      </div>
      {batch.download && (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" asChild><a href={batch.download} download="artifacts.zip">Download prepared ZIP</a></Button>
          <span className="text-on-surface-variant">Save this ZIP before preparing another.</span>
        </div>
      )}
    </div>
  );
}
