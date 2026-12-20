"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import type { AuthorApplicationPreview } from "@cogniplane/shared-types";

import { authorApplicationFromSession } from "../../lib/applications-api";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";

export function TurnIntoApplicationModal({
  open,
  onOpenChange,
  sessionId,
  sessionName,
  onCreated
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionId: string | null;
  sessionName?: string;
  onCreated?: (applicationId: string) => void;
}) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<AuthorApplicationPreview | null>(null);

  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [scheduleCron, setScheduleCron] = useState("0 8 * * *");
  const [sqlQuery, setSqlQuery] = useState("");
  const [metricDefinition, setMetricDefinition] = useState("");
  const [submitForApproval, setSubmitForApproval] = useState(true);

  useEffect(() => {
    if (!open || !sessionId) return;
    let active = true;
    void (async () => {
      await Promise.resolve();
      if (!active) return;
      setLoading(true);
      setError(null);
      setPreview(null);
      try {
        const res = await authorApplicationFromSession({
          sessionId,
          scheduleTimezone: "UTC",
          submitForApproval: false,
          previewOnly: true
        });
        if (!active) return;
        setPreview(res);
        setName(res.name);
        setSlug(res.slug);
        setScheduleCron(res.scheduleCron ?? "0 8 * * *");
        setSqlQuery(res.sqlQuery);
        setMetricDefinition(res.metricDefinition);
      } catch (err) {
        if (!active) return;
        setError(err instanceof Error ? err.message : "Could not synthesize application from session.");
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [open, sessionId]);

  async function handleCreate(event: React.FormEvent) {
    event.preventDefault();
    if (!sessionId || !preview) return;
    setSubmitting(true);
    setError(null);
    try {
      const created = await authorApplicationFromSession({
        sessionId,
        datasetId: preview.datasetId ?? undefined,
        datasetName: preview.datasetName,
        slug: slug.trim(),
        name: name.trim(),
        description: preview.description,
        scheduleCron: scheduleCron.trim() || null,
        scheduleTimezone: preview.scheduleTimezone,
        sqlQuery,
        manifest: preview.manifest,
        metricDefinition,
        testCases: preview.testCases,
        submitForApproval,
        previewOnly: false
      });
      onOpenChange(false);
      if (onCreated) {
        onCreated(created.application.applicationId);
      } else {
        router.push(`/applications/${encodeURIComponent(created.application.applicationId)}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create governed application.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[88vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Turn this chat into a governed application</DialogTitle>
          <DialogDescription>
            Extract deterministic DuckDB SQL, a typed enterprise manifest, and reproducible test cases from{" "}
            {sessionName ? `"${sessionName}"` : "this session"}. Nothing runs autonomously until approved under D-3.
          </DialogDescription>
        </DialogHeader>

        {loading ? (
          <p role="status" className="py-6 text-sm text-on-surface-variant">
            Analyzing session transcript and artifacts…
          </p>
        ) : null}

        {error ? (
          <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
            {error}
          </p>
        ) : null}

        {preview ? (
          <form onSubmit={handleCreate} className="space-y-4 text-sm">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1">
                <span className="text-xs font-medium text-on-surface-variant">Application name</span>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full rounded-md border border-input bg-surface-container-lowest px-3 py-1.5 text-sm text-on-surface"
                />
              </label>
              <label className="space-y-1">
                <span className="text-xs font-medium text-on-surface-variant">Slug</span>
                <input
                  type="text"
                  required
                  value={slug}
                  onChange={(e) => setSlug(e.target.value)}
                  className="w-full rounded-md border border-input bg-surface-container-lowest px-3 py-1.5 font-mono text-xs text-on-surface"
                />
              </label>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1">
                <span className="text-xs font-medium text-on-surface-variant">Schedule (UTC cron)</span>
                <input
                  type="text"
                  value={scheduleCron}
                  onChange={(e) => setScheduleCron(e.target.value)}
                  className="w-full rounded-md border border-input bg-surface-container-lowest px-3 py-1.5 font-mono text-xs text-on-surface"
                />
              </label>
              <div className="space-y-1">
                <span className="text-xs font-medium text-on-surface-variant">Synthesis &amp; dataset</span>
                <div className="rounded-md border border-outline-variant bg-surface-container px-3 py-1.5 text-xs text-on-surface">
                  {preview.synthesisSource} · {preview.datasetName}
                </div>
              </div>
            </div>

            <div className="space-y-1 rounded-lg border border-outline-variant bg-surface-container p-3 text-xs">
              <div className="font-medium text-on-surface">
                AST verification ({preview.astAnalysis.readOnly ? "read-only" : "invalid"} ·{" "}
                {preview.astAnalysis.deterministic ? "deterministic" : "non-deterministic"} ·{" "}
                {preview.astAnalysis.ordered ? "top-level ORDER BY" : "unordered"})
              </div>
              <div className="text-on-surface-variant">
                Inputs: {preview.astAnalysis.inputsUsed.join(", ")} · Columns:{" "}
                {Object.entries(preview.astAnalysis.columnsByInput)
                  .map(([alias, cols]) => `${alias}[${cols.join(", ")}]`)
                  .join("; ")}
              </div>
              <div className="text-on-surface-variant">
                Limits: max {preview.manifest.maxOutputRows} rows · {preview.manifest.limits.timeoutMs} ms ·{" "}
                {preview.manifest.limits.memoryMb} MB · {preview.manifest.limits.threads} threads ·{" "}
                {preview.testCases.length} proposed test case(s)
              </div>
            </div>

            <label className="block space-y-1">
              <span className="text-xs font-medium text-on-surface-variant">Metric definition</span>
              <textarea
                rows={2}
                value={metricDefinition}
                onChange={(e) => setMetricDefinition(e.target.value)}
                className="w-full rounded-md border border-input bg-surface-container-lowest px-3 py-2 text-xs text-on-surface"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-xs font-medium text-on-surface-variant">Deterministic DuckDB SQL</span>
              <textarea
                rows={6}
                required
                value={sqlQuery}
                onChange={(e) => setSqlQuery(e.target.value)}
                className="w-full rounded-md border border-input bg-surface-container-lowest px-3 py-2 font-mono text-xs text-on-surface"
              />
            </label>

            <label className="flex items-center gap-2 text-xs text-on-surface">
              <input
                type="checkbox"
                checked={submitForApproval}
                onChange={(e) => setSubmitForApproval(e.target.checked)}
              />
              Submit draft release immediately for D-3 two-person review
            </label>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
                Cancel
              </Button>
              <Button type="submit" disabled={submitting || !name.trim() || !slug.trim() || !sqlQuery.trim()}>
                {submitting ? "Creating…" : "Create draft & open D-3 review"}
              </Button>
            </DialogFooter>
          </form>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
