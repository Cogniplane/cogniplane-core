"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  MEMORY_CONTENT_MAX_LENGTH,
  showNonPrintingCharacters,
  type Memory,
  type MemoryProvenance,
  type MemoryScope
} from "@cogniplane/shared-types";

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useConfirmLeave } from "@/hooks/use-confirm-leave";
import {
  memoriesKey,
  MemoriesScopeError,
  removeLoadedMemory,
  replaceLoadedMemory,
  useMemories,
  type MemoriesData
} from "@/hooks/use-memories";
import { ApiError } from "@/lib/api-client";
import { deleteMemory, updateMemory } from "@/lib/memories-api";
import { formatMediumDateTime } from "@/lib/time-format";
import { uniquePageItems } from "@/lib/unique-page-items";
import { HINT, PILL_AMBER, PILL_BASE, PILL_GRAY } from "@/lib/ui-tokens";

const PROVENANCE: Record<MemoryProvenance, { label: string; pill: string; detail: (memory: Memory) => string }> = {
  agent_approved: {
    label: "Approved by you",
    pill: `${PILL_BASE} bg-success-surface text-on-surface`,
    detail: (memory) => `The agent proposed this text and you approved it on ${formatMediumDateTime(memory.approvedAt, "an earlier date")}.`
  },
  user_authored: {
    label: "Written by you",
    pill: PILL_GRAY,
    detail: (memory) => `You wrote or edited this text on ${formatMediumDateTime(memory.approvedAt, "an earlier date")}.`
  },
  unverified: {
    label: "Not verified",
    pill: PILL_AMBER,
    detail: () => "Saved before approvals were recorded, so nothing shows that you saw this text. Check it, then edit or delete it."
  }
};

const isScopeProblem = (error: unknown) =>
  error instanceof MemoriesScopeError ||
  (error instanceof ApiError && (error.status === 401 || error.code === "memory_scope_changed"));

const messageOf = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

/**
 * What the editor holds. `baseVersion` and `baseContent` are the memory as it was
 * when the user started to edit it. A save sends that version, not whatever the
 * list holds by then, so a refresh of the list cannot make a save overwrite text
 * that the user never saw. `conflict` is set when the server refused the save
 * because the memory changed after that version.
 */
type EditState = { id: string; draft: string; baseVersion: number; baseContent: string; conflict: boolean };

/**
 * The signed-in user's saved memories. The agent only proposes a memory, and
 * the user approves its exact text in the chat. Here they read, edit and delete
 * what is saved. Every write sends the account and the version that the editor
 * started from, so a stale tab cannot change another account's memory or newer
 * text. When a save is refused because the text changed, the editor stays open
 * with what the user typed, beside the latest saved text.
 */
export function MemoriesSection({ scope }: { scope: MemoryScope }) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<EditState | null>(null);
  const [deleting, setDeleting] = useState<Memory | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A failed delete is shown inside the dialog, because the dialog covers the page.
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // A failed "Load more" is shown at the control. The loaded list stays correct.
  // `at` is the query's error time, so a later failed refresh is not taken for it.
  const [loadMoreFailure, setLoadMoreFailure] = useState<{ at: number; message: string } | null>(null);
  const [locked, setLocked] = useState(false);
  const list = useMemories(locked ? null : scope);
  const [discard, setDiscard] = useState<{ from: Memory; next: Memory | null } | null>(null);
  const section = useRef<HTMLElement>(null);
  const deleteDialog = useRef<HTMLDivElement>(null);
  const deleteConfirm = useRef<HTMLButtonElement>(null);
  const writePending = useRef(false);
  const dialogReturn = useRef<() => void>(() => {});
  const focusRequest = useRef<{ id: string | null; control: "edit" | "delete" | "editor" } | null>(null);
  const key = memoriesKey(scope);

  const applyFocus = () => {
    if (!focusRequest.current) return;
    const { id, control } = focusRequest.current;
    const row = Array.from(section.current?.querySelectorAll<HTMLElement>("[data-memory-id]") ?? [])
      .find((item) => item.dataset.memoryId === id);
    const target = control === "editor" ? row?.querySelector<HTMLTextAreaElement>("textarea")
      : row?.querySelector<HTMLButtonElement>(`[data-memory-action="${control}"]`);
    // A completed read or save can precede the render of its enabled control.
    if (id !== null && (!target || target.disabled)) return;
    const destination = target ?? section.current?.querySelector<HTMLElement>("#memories-title");
    destination?.focus();
    destination?.scrollIntoView?.({ block: "nearest" });
    focusRequest.current = null;
  };
  const focusMemory = (id: string | null, control: "edit" | "delete" | "editor" = "edit") => {
    focusRequest.current = { id, control };
    requestAnimationFrame(applyFocus);
  };
  useEffect(() => { applyFocus(); });

  const beginEdit = (memory: Memory) => {
    setError(null);
    setEditing({ id: memory.id, draft: memory.content, baseVersion: memory.version, baseContent: memory.content, conflict: false });
  };

  const leaveEdit = (next: Memory | null, deliberateDiscard = false) => {
    if (writing || mustLock) return;
    const from = memories.find((memory) => memory.id === editing?.id);
    if (editing && from && editing.draft !== editing.baseContent && !deliberateDiscard) {
      dialogReturn.current = () => focusMemory(editing.id, "editor");
      setDiscard({ from, next });
      return;
    }
    setError(null);
    if (next) beginEdit(next);
    else { setEditing(null); focusMemory(editing?.id ?? null); }
  };

  const lock = () => {
    queryClient.removeQueries({ queryKey: key, exact: true });
    setEditing(null);
    setDeleting(null);
    setDiscard(null);
    setError(null);
    setDeleteError(null);
    setLoadMoreFailure(null);
    setLocked(true);
    focusMemory(null);
  };

  const update = useMutation({
    mutationFn: ({ memory, content, version }: { memory: Memory; content: string; version: number }) =>
      updateMemory(memory.id, { scope, content, version }),
    onSuccess: (result) => {
      if (result.scope.tenantId !== scope.tenantId || result.scope.userId !== scope.userId) { lock(); return; }
      // The edited memory stays at its place in the loaded list. The server now
      // sorts it first, so a later page does not show it again.
      queryClient.setQueryData<MemoriesData>(key, (current) => replaceLoadedMemory(current, result.memory));
      setEditing(null);
      setError(null);
      focusMemory(result.memory.id);
      toast.success(`Memory "${result.memory.name}" was updated.`);
    },
    onError: (cause, variables) => {
      if (isScopeProblem(cause)) { lock(); return; }
      if (cause instanceof ApiError && cause.code === "memory_conflict") {
        // Someone, usually the agent in another chat, changed it after the editor opened.
        // The editor stays open with the text that the user typed. The list is read again,
        // so the card can show the latest saved text beside it.
        setEditing((current) => current?.id === variables.memory.id ? { ...current, conflict: true } : current);
        setError(null);
        focusMemory(variables.memory.id, "editor");
        void queryClient.invalidateQueries({ queryKey: key });
        return;
      }
      if (cause instanceof ApiError && cause.status === 404) {
        setEditing(null);
        focusMemory(null);
        setError("This memory no longer exists.");
        void queryClient.invalidateQueries({ queryKey: key });
        return;
      }
      setError(messageOf(cause, "The memory could not be saved. Try again."));
      focusMemory(variables.memory.id, "editor");
    },
    onSettled: () => { writePending.current = false; }
  });

  const remove = useMutation({
    mutationFn: (memory: Memory) => deleteMemory(memory.id, scope),
    onSuccess: (_void, memory) => {
      const pages = queryClient.getQueryData<MemoriesData>(key)?.pages ?? [];
      const current = uniquePageItems(pages.map((page) => ({ items: page.memories })), (item) => item.id);
      const index = current.findIndex((item) => item.id === memory.id);
      const next = current[index + 1] ?? current[index - 1];
      dialogReturn.current = () => focusMemory(next?.id ?? null, "delete");
      queryClient.setQueryData<MemoriesData>(key, (data) => removeLoadedMemory(data, memory.id));
      setDeleting(null);
      setDeleteError(null);
      setError(null);
      toast.success(`Memory "${memory.name}" was deleted.`);
    },
    onError: (cause) => {
      if (isScopeProblem(cause)) { lock(); return; }
      if (cause instanceof ApiError && cause.status === 404) {
        setDeleting(null);
        dialogReturn.current = () => focusMemory(null);
        void queryClient.invalidateQueries({ queryKey: key });
        return;
      }
      setDeleteError(messageOf(cause, "The memory could not be deleted. Try again."));
    },
    onSettled: () => { writePending.current = false; }
  });

  const writing = update.isPending || remove.isPending;
  // A next page is built on a copy of the pages that were loaded when it started,
  // so a save or a delete during "Load more" would come back when the page arrives.
  // Save, Edit and Delete wait for the page, and "Load more" waits for the write.
  const busy = writing || list.isFetchingNextPage;
  useEffect(() => {
    if (remove.isPending) deleteDialog.current?.focus();
    else if (deleteError) deleteConfirm.current?.focus();
  }, [remove.isPending, deleteError]);
  const loadFailure = list.isError ? list.error : null;
  const mustLock = locked || isScopeProblem(loadFailure);
  const memories = list.data?.memories ?? [];
  // A failed or running "Load more" is not a failed or running read of the loaded
  // list. The query keeps one error state, which stays after a failed "Load more"
  // until a read succeeds, so the error time tells which read failed.
  const loadMoreFailed = list.isError && loadMoreFailure !== null && list.errorUpdatedAt === loadMoreFailure.at;
  const refreshFailed = list.isError && !loadMoreFailed;
  const refreshing = list.isFetching && !list.isFetchingNextPage;
  const hasMore = list.hasNextPage;
  const loadMore = async () => {
    if (!hasMore || list.isFetching || writing || mustLock) return;
    setLoadMoreFailure(null);
    const loaded = memories.length;
    const result = await list.fetchNextPage();
    if (result.isFetchNextPageError) {
      // A scope problem locks the page through `loadFailure`.
      if (!isScopeProblem(result.error)) {
        setLoadMoreFailure({ at: result.errorUpdatedAt, message: messageOf(result.error, "Could not load more memories. Try again.") });
      }
      return;
    }
    // Move focus to the first new memory, because the control can disappear.
    // With no new memory, focus goes to the heading.
    focusMemory(result.data?.memories[loaded]?.id ?? null);
  };
  useConfirmLeave(!mustLock && editing !== null && editing.draft !== editing.baseContent);
  const retryList = () => {
    void list.refetch().then((result) => {
      if (isScopeProblem(result.error)) return;
      focusMemory(editing?.id ?? result.data?.memories[0]?.id ?? null, editing ? "editor" : "edit");
    });
  };

  useEffect(() => {
    if (!isScopeProblem(loadFailure) || locked) return;
    let cancelled = false;
    // The render hides the data immediately. Then unsubscribe and clear the account's cache.
    queueMicrotask(() => { if (!cancelled) lock(); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadFailure, locked]);

  return (
    <section ref={section} className="min-w-0 space-y-4 pt-5" aria-labelledby="memories-title">
      <div>
        <h2 id="memories-title" tabIndex={-1} className="text-lg font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring">What the agent remembers about you</h2>
        <p className="mt-1 text-sm text-on-surface-variant">
          The agent reads your most recent memories at the start of every turn. It can only propose a new one:
          nothing is saved until you approve the exact text in the chat. Edit or delete anything here.
        </p>
      </div>

      {error ? <p role="alert" className="rounded-md bg-danger-surface p-3 text-sm text-danger">{error}</p> : null}
      {!mustLock && refreshFailed && list.data ? (
        <div role="alert" className="rounded-md bg-warning-surface p-3 text-sm text-on-surface">
          <p>Could not refresh your memories. Showing the last loaded list. Your draft is kept.</p>
          <Button className="mt-2" size="sm" variant="outline" disabled={list.isFetching} onClick={retryList}>{list.isFetching ? "Retrying…" : "Retry"}</Button>
        </div>
      ) : null}

      {mustLock ? (
        <p role="alert" className="rounded-lg border border-outline-variant p-5 text-sm">
          Your account or organization changed. Reload this page before you view or change memories.
        </p>
      ) : list.isError && !list.data ? (
        <div role="alert" className="rounded-lg border border-outline-variant p-5 text-sm">
          <p>Could not load your memories.</p>
          <Button className="mt-3" size="sm" variant="outline" onClick={retryList}>Retry</Button>
        </div>
      ) : list.isPending ? (
        <div aria-label="Loading memories" className="space-y-2"><Skeleton className="h-20" /><Skeleton className="h-20" /></div>
      ) : memories.length === 0 && !hasMore && (list.data?.total ?? 0) === 0 ? (
        <p className="rounded-lg border border-dashed border-outline-variant p-6 text-sm text-on-surface-variant">
          {refreshFailed ? "The last loaded list had no saved memories. Retry to check for changes." : "No saved memories yet. When the agent proposes one, you approve its exact text in the chat, and it appears here."}
        </p>
      ) : (
        <>
          <ul className="space-y-3">
            {memories.map((memory) => (
              <MemoryCard
                key={memory.id}
                memory={memory}
                edit={editing?.id === memory.id ? editing : null}
                busy={busy}
                saving={update.isPending && editing?.id === memory.id}
                loadingLatest={refreshing}
                latestReadFailed={refreshFailed}
                onEdit={() => leaveEdit(memory)}
                onDraft={(draft) => setEditing((current) => current?.id === memory.id ? { ...current, draft } : current)}
                onCancel={() => leaveEdit(null, editing?.conflict)}
                onSave={() => {
                  if (!writePending.current && !list.isFetchingNextPage && !mustLock && editing?.id === memory.id && !editing.conflict && editing.draft.trim() && editing.draft !== editing.baseContent) {
                    writePending.current = true;
                    update.mutate({ memory, content: editing.draft, version: editing.baseVersion });
                  }
                }}
                // The user has read the latest text in the conflict panel. Their text now builds on that version.
                onReapply={() => {
                  if (refreshFailed || refreshing || mustLock) return;
                  setEditing((current) => current?.id === memory.id && memory.version !== current.baseVersion
                    ? { ...current, baseVersion: memory.version, baseContent: memory.content, conflict: false } : current);
                  focusMemory(memory.id, "editor");
                }}
                onReload={retryList}
                onDelete={() => {
                  setError(null); setDeleteError(null);
                  dialogReturn.current = () => focusMemory(memory.id, "delete");
                  setDeleting(memory);
                }}
              />
            ))}
          </ul>
          <MemoriesLoadMore
            loaded={memories.length}
            total={list.data?.total ?? memories.length}
            hasMore={hasMore}
            loading={list.isFetchingNextPage}
            disabled={refreshing || writing}
            error={loadMoreFailed ? loadMoreFailure?.message ?? null : null}
            onLoadMore={() => { void loadMore(); }}
            onReload={retryList}
          />
        </>
      )}

      <AlertDialog open={discard !== null && !mustLock} onOpenChange={(next) => { if (!next) setDiscard(null); }}>
        <AlertDialogContent onCloseAutoFocus={(event) => { event.preventDefault(); dialogReturn.current(); }}>
          <AlertDialogHeader>
            <AlertDialogTitle className="wrap-anywhere">Discard your edit to &ldquo;{discard?.from.name}&rdquo;?</AlertDialogTitle>
            <AlertDialogDescription className="wrap-anywhere">
              Your unsaved text will be lost. The saved memory will stay unchanged.
              {discard?.next ? ` Then the editor will open "${discard.next.name}".` : " The editor will close."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep editing</AlertDialogCancel>
            <Button type="button" variant="destructive" onClick={() => {
              if (!discard || mustLock) return;
              const { from, next } = discard;
              dialogReturn.current = () => focusMemory(next?.id ?? from.id, next ? "editor" : "edit");
              setDiscard(null);
              setError(null);
              if (next) beginEdit(next); else setEditing(null);
            }}>Discard edit</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={deleting !== null && !mustLock} onOpenChange={(next) => { if (!next && !remove.isPending) setDeleting(null); }}>
        <AlertDialogContent ref={deleteDialog} onCloseAutoFocus={(event) => { event.preventDefault(); dialogReturn.current(); }}>
          <AlertDialogHeader>
            <AlertDialogTitle className="wrap-anywhere">Delete memory &ldquo;{deleting?.name}&rdquo;?</AlertDialogTitle>
            <AlertDialogDescription>
              The agent will no longer see it in your chats. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteError ? <p role="alert" className="text-sm text-danger">{deleteError}</p> : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={remove.isPending}>Cancel</AlertDialogCancel>
            <Button
              ref={deleteConfirm}
              type="button"
              variant="destructive"
              disabled={remove.isPending}
              aria-busy={remove.isPending}
              onClick={() => { if (deleting && !writePending.current && !mustLock) { writePending.current = true; remove.mutate(deleting); } }}
            >
              {remove.isPending ? "Deleting…" : "Delete memory"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

/**
 * Says how much of the list is loaded, and loads the next page. A memory that
 * changes while the user loads pages moves to the top of the server's order,
 * so the later pages do not show it. Then the count is larger than the loaded
 * list after the last page, and the text tells the user to read the list again.
 */
function MemoriesLoadMore({ loaded, total, hasMore, loading, disabled, error, onLoadMore, onReload }: {
  loaded: number;
  total: number;
  hasMore: boolean;
  loading: boolean;
  /** The loaded pages are being read again, or a save or a delete runs. */
  disabled: boolean;
  error: string | null;
  onLoadMore: () => void;
  onReload: () => void;
}) {
  const partial = hasMore || total > loaded;
  const summary = !partial ? ""
    : hasMore
      ? total > loaded
        ? `Showing ${loaded} of your ${total} memories, most recently updated first.`
        : `Showing ${loaded} memories, most recently updated first. More memories are not loaded.`
      : `Showing ${loaded} of your ${total} memories. Reload the list to show memories that changed while it loaded.`;
  const busy = loading || disabled;
  // The status region stays in the page, so a screen reader announces each new summary.
  return (
    <div className="flex flex-col items-start gap-2">
      <p role="status" className={partial ? HINT : "sr-only"}>{summary}</p>
      {hasMore ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-disabled={busy}
          aria-busy={loading}
          onClick={() => { if (!busy) onLoadMore(); }}
        >
          {loading ? "Loading…" : "Load more memories"}
        </Button>
      ) : partial ? (
        <Button type="button" size="sm" variant="outline" aria-disabled={disabled} onClick={() => { if (!disabled) onReload(); }}>
          Reload the list
        </Button>
      ) : null}
      {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}
    </div>
  );
}

function MemoryCard({ memory, edit, busy, saving, loadingLatest, latestReadFailed, onEdit, onDraft, onCancel, onSave, onReapply, onReload, onDelete }: {
  /** The memory as the list holds it now, which is the latest saved text. */
  memory: Memory;
  /** The editor, or null when the memory is not being edited. */
  edit: EditState | null;
  busy: boolean;
  saving: boolean;
  /** The list is being read again. */
  loadingLatest: boolean;
  latestReadFailed: boolean;
  onEdit: () => void;
  onDraft: (draft: string) => void;
  onCancel: () => void;
  onSave: () => void;
  onReapply: () => void;
  onReload: () => void;
  onDelete: () => void;
}) {
  const provenance = PROVENANCE[memory.provenance];
  const shown = showNonPrintingCharacters(memory.content);
  const hasHidden = shown !== memory.content;
  const extra = Object.keys(memory.metadata).length > 0 ? JSON.stringify(memory.metadata) : null;
  // Judged against the text that the editor started from, not against a later refresh of the list.
  const unchanged = edit !== null && edit.draft === edit.baseContent;
  const empty = edit !== null && edit.draft.trim().length === 0;
  const conflict = edit?.conflict === true;
  // The list holds a newer version than the one that the editor started from.
  const latestLoaded = !latestReadFailed && edit !== null && memory.version !== edit.baseVersion;

  const textarea = useRef<HTMLTextAreaElement>(null);
  const editing = edit !== null;
  useEffect(() => { if (editing && !saving) textarea.current?.focus(); }, [editing, saving]);
  useLayoutEffect(() => {
    const field = textarea.current;
    if (editing && field === document.activeElement) field?.scrollIntoView?.({ block: "nearest" });
  }, [editing, shown, latestLoaded, loadingLatest]);

  return (
    <li data-memory-id={memory.id} className="min-w-0 rounded-lg border border-outline-variant bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <code className="text-sm font-medium text-on-surface [overflow-wrap:anywhere]">{memory.name}</code>
          <span className={provenance.pill}>{provenance.label}</span>
        </span>
        <span className="text-xs text-on-surface-variant">Updated {formatMediumDateTime(memory.updatedAt, "recently")}</span>
      </div>
      <p className="mt-1 text-xs text-on-surface-variant">{provenance.detail(memory)}</p>

      {edit !== null ? (
        <div className="mt-3 space-y-2">
          {conflict ? (
            <div className="space-y-2 rounded-md border border-warning/40 bg-warning-surface p-3 text-sm">
              <p role="alert" className="font-medium text-on-surface">
                This memory changed after you opened it, so your edit was not saved. Your text is still in the editor.
              </p>
              {latestLoaded ? (
                <div>
                  <p className="text-xs text-on-surface-variant">
                    Latest saved text, {provenance.label.toLowerCase()}, updated {formatMediumDateTime(memory.updatedAt, "recently")}:
                  </p>
                  <p aria-label="Latest saved text" className="mt-1 whitespace-pre-wrap text-on-surface [overflow-wrap:anywhere]">{shown}</p>
                </div>
              ) : loadingLatest ? (
                <p className="text-xs text-on-surface-variant">Loading the latest saved text…</p>
              ) : (
                <p className="text-xs text-on-surface-variant">
                  The latest saved text could not be loaded.{" "}
                  <Button type="button" size="xs" variant="outline" onClick={onReload}>Reload it</Button>
                </p>
              )}
            </div>
          ) : null}
          <Textarea
            ref={textarea}
            aria-label={`Text of memory ${memory.name}`}
            value={edit.draft}
            maxLength={MEMORY_CONTENT_MAX_LENGTH}
            disabled={saving}
            onChange={(event) => onDraft(event.target.value)}
            className="min-h-28 text-base sm:text-sm"
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-on-surface-variant">{edit.draft.length} / {MEMORY_CONTENT_MAX_LENGTH}</span>
            {conflict ? (
              <span className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:flex-wrap">
                <Button type="button" size="sm" className="h-auto min-h-10 whitespace-normal py-2" variant="outline" onClick={onCancel}>Discard my edit</Button>
                <Button type="button" size="sm" className="h-auto min-h-10 whitespace-normal py-2" disabled={!latestLoaded || loadingLatest} onClick={onReapply}>
                  Reapply my text to the latest version
                </Button>
              </span>
            ) : (
              <span className="flex gap-2">
                <Button type="button" size="sm" variant="outline" disabled={saving} onClick={onCancel}>Cancel</Button>
                <Button type="button" size="sm" disabled={saving || busy || unchanged || empty} aria-busy={saving} onClick={onSave}>
                  {saving ? "Saving…" : "Save"}
                </Button>
              </span>
            )}
          </div>
        </div>
      ) : (
        <>
          <p className="mt-3 whitespace-pre-wrap text-sm text-on-surface [overflow-wrap:anywhere]">{shown}</p>
          {hasHidden ? (
            <p className="mt-1 text-xs text-warning">
              This text contains characters that do not display. They are shown as ⟦U+XXXX⟧. Edit the text to replace them.
            </p>
          ) : null}
          {extra ? (
            <p className="mt-2 text-xs text-on-surface-variant [overflow-wrap:anywhere]">
              Extra data from the agent: <code>{extra}</code>
            </p>
          ) : null}
          <div className="mt-3 flex gap-2">
            <Button data-memory-action="edit" type="button" size="sm" variant="outline" disabled={busy} aria-label={`Edit memory ${memory.name}`} onClick={onEdit}>
              Edit
            </Button>
            <Button data-memory-action="delete" type="button" size="sm" variant="outline" disabled={busy} aria-label={`Delete memory ${memory.name}`} onClick={onDelete}>
              Delete
            </Button>
          </div>
        </>
      )}
    </li>
  );
}
