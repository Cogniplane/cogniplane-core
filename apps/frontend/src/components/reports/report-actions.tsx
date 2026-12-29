"use client";
import { useEffect, useRef, useState } from "react";
import type { PublishedResult } from "@cogniplane/shared-types";
import Link from "next/link";
import {
  ReportAnswerSchema,
  ReportTargetsSchema,
  LinkReportSchema,
  ProjectReportsSchema,
  reportClassLabels
} from "@cogniplane/shared-types";
import { displayField, reportTime, summary } from "./report.logic";
import { reportPath } from "../../lib/reports-api";
import { useReportQuery } from "./use-report-query";
import { Input } from "../ui/input";
import { ApiError, fetchWithAuthRetry, requestEmpty, requestJson } from "../../lib/api-client";
import { Button } from "../ui/button";

function denied(error: unknown) {
  return error instanceof ApiError && [401, 403, 404].includes(error.status);
}
type ActionProps = { path: string; onDenied: () => void };
export type QuestionDraft = { question: string; setQuestion: (text: string) => void };
function Download({ path, onDenied }: ActionProps) {
  const [status, setStatus] = useState<"ready" | "busy" | "failed">("ready");
  const download = useRef<AbortController | null>(null);
  useEffect(() => () => download.current?.abort(), []);
  async function save() {
    const controller = (download.current = new AbortController());
    setStatus("busy");
    try {
      const response = await fetchWithAuthRetry(path + "/export", { cache: "no-store", signal: controller.signal });
      if ([401, 403, 404].includes(response.status)) {
        onDenied();
        return;
      }
      if (!response.ok || !response.headers.get("content-type")?.startsWith("text/csv")) throw new Error();
      const blob = await response.blob();
      controller.signal.throwIfAborted();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "report.csv";
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      setStatus("ready");
    } catch {
      if (!controller.signal.aborted) setStatus("failed");
    }
  }
  return (
    <div className="space-y-2">
      <Button variant="outline" disabled={status === "busy"} onClick={save}>
        Download CSV
      </Button>
      <p className="text-sm text-on-surface-variant">You cannot recall a downloaded copy.</p>
      {status === "failed" && <p role="alert">Download unavailable. Check your access and try again.</p>}
    </div>
  );
}
function Ask({
  path,
  result,
  onDenied,
  question,
  setQuestion
}: ActionProps & QuestionDraft & { result: PublishedResult }) {
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  async function ask() {
    const controller = (request.current = new AbortController());
    setBusy(true);
    setAnswer("");
    try {
      const selection = await requestJson(path + "/questions", ReportAnswerSchema, {
        method: "POST",
        signal: controller.signal,
        body: JSON.stringify({ question })
      });
      if (controller.signal.aborted) return;
      const field = selection.kind === "field" && result.fields[selection.index];
      setAnswer(
        field
          ? field.label + " · " + displayField(field)
          : selection.kind === "definition"
            ? result.definition
            : selection.kind === "offline"
              ? "The installation model is unavailable. You can still read the report."
              : "This result does not answer that question. Source transactions are outside this report."
      );
    } catch (error) {
      if (controller.signal.aborted) return;
      if (denied(error)) return onDenied();
      setAnswer("Could not check this result. Refresh the report and try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="space-y-2 text-sm">
      <h2 className="font-heading text-base font-semibold">Ask privately</h2>
      <p className="text-on-surface-variant">
        Only you see the answer. The installation model receives your question, the title and field labels. Core does
        not save this exchange.
      </p>
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void ask();
        }}
      >
        <Input
          aria-label="Private report question"
          placeholder="Ask about a value or the definition"
          value={question}
          disabled={busy}
          maxLength={500}
          required
          onChange={(e) => {
            setQuestion(e.target.value);
            setAnswer("");
          }}
        />
        <Button disabled={busy || !question.trim()}>{busy ? "Checking…" : "Ask"}</Button>
      </form>
      <div role="status">{answer && <p className="rounded-lg bg-surface-container p-3">{answer}</p>}</div>
      <details>
        <summary className="cursor-pointer text-brand-strong">Source for answers</summary>
        <p>
          {result.title} · {summary(result).period} · Published {reportTime(result.publishedAt, "UTC")}
        </p>
        <p>
          Approved fields · {result.fields.map((f) => f.label).join(", ")} and the definition. Source rows and other
          periods are excluded.
        </p>
      </details>
    </section>
  );
}

function ChooseProject({ path, result, onDenied }: ActionProps & { result: PublishedResult }) {
  const { data, error, retry } = useReportQuery(path, (signal) => requestJson(path, ReportTargetsSchema, { signal, cache: "no-store" }));
  useEffect(() => {
    if (denied(error)) onDenied();
  }, [error, onDenied]);
  const [selected, setSelected] = useState("");
  const [status, setStatus] = useState<"ready" | "busy" | "failed" | "saved">("ready");
  const target = data?.find((row) => row.version === selected);
  async function publish() {
    if (!target) return;
    setStatus("busy");
    try {
      await requestJson(path, LinkReportSchema, {
        method: "POST",
        body: JSON.stringify({ projectId: target.projectId, version: target.version })
      });
      setStatus("saved");
    } catch (failure) {
      if (denied(failure)) return onDenied();
      setStatus("failed");
      setSelected("");
      retry();
    }
  }
  if (error)
    return (
      <Button onClick={retry} variant="outline">
        Retry loading projects
      </Button>
    );
  if (!data) return <p role="status">Checking projects…</p>;
  if (!data.length) return <p>You need an active project you can edit.</p>;
  return (
    <div className="space-y-3 text-sm">
      <select
        aria-label="Destination project"
        className="h-9 w-full rounded-md border border-input bg-control px-2"
        disabled={status === "busy"}
        value={target?.version ?? ""}
        onChange={(e) => {
          setSelected(e.target.value);
          setStatus("ready");
        }}
      >
        <option value="">Choose a project</option>
        {data.map((t) => (
          <option key={t.projectId} value={t.version}>
            {t.name} · {t.visibility} · {t.projectId.slice(-6)}
          </option>
        ))}
      </select>
      {target && (
        <>
          <p>
            <strong>
              {target.name} · {target.visibility}
            </strong>
          </p>
          <p>
            {result.title} · {summary(result).period} · Edition {result.publicationId.slice(-8)} ·{" "}
            {reportClassLabels[result.classification]}
          </p>
          <p>
            Only current and future project members who can read this edition will see the link. Your question and
            answer stay private.
          </p>
          {status === "saved" ? (
            <Link
              className="text-brand-strong underline"
              href={"/projects?project=" + encodeURIComponent(target.projectId)}
            >
              Open project
            </Link>
          ) : (
            <Button disabled={status === "busy"} onClick={publish}>
              Publish result link
            </Button>
          )}
        </>
      )}
      {status === "failed" && <p role="alert">Could not publish. Review the destination and try again.</p>}
    </div>
  );
}

export function ProjectReports({ projectId, canEdit }: { projectId: string; canEdit: boolean }) {
  const [removing, setRemoving] = useState(false);
  const [failed, setFailed] = useState(false);
  const path = "/projects/" + encodeURIComponent(projectId) + "/reports";
  const { data, error, retry, recheck } = useReportQuery(path, (signal) =>
    requestJson(path, ProjectReportsSchema, { signal, cache: "no-store" })
  );
  async function remove(publicationId: string, title: string) {
    if (
      !window.confirm(
        "Remove " +
          title +
          " · Edition " +
          publicationId.slice(-8) +
          " from the project? Reader access to the report will stay the same."
      )
    )
      return;
    setRemoving(true);
    setFailed(false);
    try {
      await requestEmpty(path + "/" + encodeURIComponent(publicationId), { method: "DELETE" });
    } catch {
      setFailed(true);
    } finally {
      setRemoving(false);
      recheck();
    }
  }
  if (error)
    return (
      <div role="alert">
        Could not load shared report links.{" "}
        <Button onClick={retry} variant="outline">
          Retry loading report links
        </Button>
      </div>
    );
  if (!data?.length) return failed ? <p role="alert">Could not confirm removal. Check the project again.</p> : null;
  return (
    <section className="space-y-2">
      <h3 className="font-semibold">Shared reports</h3>
      {failed && <p role="alert">Could not remove the link. Check project access and try again.</p>}
      {data.map((r) => (
        <div key={r.publicationId} className="flex flex-wrap items-center justify-between gap-2">
          <Link
            prefetch={false}
            className="block text-sm text-brand-strong underline"
            href={reportPath(r.reportId, r.publicationId)}
          >
            {r.title} · Edition {r.publicationId.slice(-8)} · Reference time {reportTime(r.referenceTime, "UTC")} ·{" "}
            {reportClassLabels[r.classification]}
          </Link>
          {canEdit && (
            <Button
              variant="outline"
              size="sm"
              disabled={removing}
              aria-label={"Remove link · " + r.title + " · Edition " + r.publicationId.slice(-8)}
              onClick={() => void remove(r.publicationId, r.title)}
            >
              Remove link
            </Button>
          )}
        </div>
      ))}
    </section>
  );
}

export function ReportActions({
  result,
  onDenied,
  draft
}: {
  result: PublishedResult;
  onDenied: () => void;
  draft: QuestionDraft;
}) {
  const path = "/publications/" + encodeURIComponent(result.publicationId);
  const [sharing, setSharing] = useState(false);
  return (
    <>
      {result.permissions?.includes("questions") && <Ask {...draft} onDenied={onDenied} path={path} result={result} />}
      {result.permissions?.includes("export") && <Download onDenied={onDenied} path={path} />}
      {result.permissions?.includes("project") && (
        <section className="space-y-3">
          <Button variant="outline" aria-expanded={sharing} onClick={() => setSharing(!sharing)}>
            Share in a project
          </Button>
          {sharing && <ChooseProject onDenied={onDenied} path={path + "/projects"} result={result} />}
        </section>
      )}
    </>
  );
}
