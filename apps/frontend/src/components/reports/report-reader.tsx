"use client";

import { reportClassLabels } from "@cogniplane/shared-types";
import type { PublishedResult, ReaderReport, ReportTiming } from "@cogniplane/shared-types";
import {
  ArrowLeft,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  History,
  LockKeyhole,
  Mail
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ApiError } from "../../lib/api-client";
import { getReaderReport, reportPath } from "../../lib/reports-api";
import { Button } from "../ui/button";
import { useCallback, useState } from "react";
import { useAuth } from "../../lib/auth-context";
import { ReportActions, type QuestionDraft } from "./report-actions";
import { CopyReportLink } from "./copy-report-link";
import { periodLabels, reportTime, series, summary } from "./report.logic";
import { emptyResultMessage, ReportStatus, ResultValues } from "./report-summary";
import { useReportQuery } from "./use-report-query";

type Available = Extract<ReaderReport, { status: "available" }>;
type Contact = Available["contact"];

function Maintainer({ contact }: { contact: Contact }) {
  const email = contact?.email;
  return (
    <section className="space-y-2 border-t border-outline-variant pt-5">
      <h2 className="font-heading font-semibold">Maintainer</h2>
      {contact ? <p className="text-sm [overflow-wrap:anywhere]">{contact.name || email}</p> : null}
      {email && /^[^@\s?&#]+@[^@\s?&#]+$/.test(email) ? (
        <Button asChild variant="outline">
          <a href={"mailto:" + encodeURIComponent(email).replace("%40", "@")}>
            <Mail aria-hidden />
            Contact maintainer
          </a>
        </Button>
      ) : (
        <p className="text-sm text-on-surface-variant">
          {contact ? "No email address is available." : "No active maintainer."} Contact your organization owner.
        </p>
      )}
    </section>
  );
}

function TimingNotice({ timing, empty = false }: { timing: ReportTiming; empty?: boolean }) {
  const missed = timing.missedAt ? reportTime(timing.missedAt, timing.timezone) : null;
  const messages: Partial<Record<ReportTiming["state"], string>> = {
    skipped: `The update expected on ${missed} was skipped when delivery resumed.`,
    late: `The update expected on ${missed} is late.`,
    failed: `The refresh for ${missed} failed.`,
    latest_withdrawn: "The latest result was withdrawn.",
    retired: "This report has retired. No more updates are scheduled.",
    paused: "Updates are paused."
  };
  const message = messages[timing.state];
  return message ? (
    <p role="status" className="flex items-start gap-2 rounded-lg bg-warning-surface p-3 text-sm text-warning">
      <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span>
        {timing.latestWithdrawn && "The latest result was withdrawn. "}
        {message}
        {!empty && " The dates apply to the saved result."}
      </span>
    </p>
  ) : null;
}

function Details({ timing, result, contact }: { timing: ReportTiming; result?: PublishedResult; contact: Contact }) {
  const dates = result
    ? ([
        ["Source verified", result.sourceVerifiedAt],
        ["Reference time", result.referenceTime],
        ["Executed", result.executedAt],
        ["Published", result.publishedAt]
      ] as const)
    : [];
  return (
    <aside className="min-w-0 space-y-5 text-sm md:border-l md:border-outline-variant md:pl-7">
      <h2 className="font-heading text-base font-semibold">Report details</h2>
      <dl className="space-y-4">
        {dates.map(([label, date]) => (
          <div key={label}>
            <dt className="text-on-surface-variant">{label}</dt>
            <dd className="mt-0.5 font-medium tabular-nums">
              <time dateTime={date}>{reportTime(date, timing.timezone)}</time>
            </dd>
          </div>
        ))}
        <div>
          <dt className="flex items-center gap-1.5 text-on-surface-variant">
            <CalendarDays className="size-4" aria-hidden />
            Next scheduled update
          </dt>
          <dd className="mt-0.5 font-medium tabular-nums">
            {timing.nextUpdateAt ? (
              <time dateTime={timing.nextUpdateAt}>{reportTime(timing.nextUpdateAt, timing.timezone)}</time>
            ) : (
              "None scheduled"
            )}
          </dd>
        </div>
      </dl>
      <Maintainer contact={contact} />
    </aside>
  );
}

function Trend({
  periods,
  selected,
  reportId
}: {
  periods: PublishedResult[];
  selected: PublishedResult;
  reportId: string;
}) {
  const points = series(periods, selected);
  if (points.length < 2) return null;
  const values = points.map((p) => p.value);
  const min = Math.min(...values),
    max = Math.max(...values);
  const coords = points.map((p, i) => ({
    x: 16 + (488 * i) / (points.length - 1),
    y: max === min ? 70 : 120 - (100 * (p.value - min)) / (max - min)
  }));
  return (
    <figure className="space-y-2">
      <figcaption className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
        <span className="font-medium [overflow-wrap:anywhere]">{points[0]!.label} by period</span>
        <span className="text-xs text-on-surface-variant">
          Range: {points.find((point) => point.value === min)?.formatted} –{" "}
          {points.find((point) => point.value === max)?.formatted}
        </span>
      </figcaption>
      <svg
        viewBox="0 0 520 140"
        className="w-full overflow-visible text-chart-1"
        role="group"
        aria-label="Published values"
      >
        {[20, 70, 120].map((y) => (
          <path key={y} d={`M16 ${y}H504`} stroke="currentColor" opacity=".25" strokeDasharray="3 4" />
        ))}
        <polyline
          points={coords.map((c) => c.x + "," + c.y).join(" ")}
          stroke="currentColor"
          strokeWidth="2.5"
          fill="none"
          strokeLinejoin="round"
        />
        {points.map((point, i) => {
          const { x, y } = coords[i]!;
          const active = point.id === selected.publicationId;
          const label = `${point.period}, ${point.label} ${point.formatted}`;
          return (
            <a
              key={point.id}
              href={reportPath(reportId, point.id)}
              aria-label={label}
              aria-current={active ? "page" : undefined}
              className="group outline-none"
            >
              <title>{label}</title>
              {active && <path d={`M${x} ${y}V120`} stroke="currentColor" strokeDasharray="4 4" />}
              <circle cx={x} cy={y} r="24" fill="transparent" />
              <circle
                cx={x}
                cy={y}
                r="12"
                fill="currentColor"
                className={`${active ? "opacity-20" : "opacity-0"} group-hover:opacity-30 group-focus-visible:opacity-100 group-focus-visible:fill-none group-focus-visible:stroke-brand group-focus-visible:stroke-[3]`}
              />
              <circle
                cx={x}
                cy={y}
                r={active ? 6 : 4}
                stroke="currentColor"
                strokeWidth="2"
                className={active ? "fill-current" : "fill-surface"}
              />
            </a>
          );
        })}
      </svg>
      <div className="flex justify-between gap-3 text-xs text-on-surface-variant">
        <span>{points[0]!.period}</span>
        <span className="text-right">{points.at(-1)!.period}</span>
      </div>
    </figure>
  );
}

function Periods({
  reportId,
  periods,
  selected
}: {
  reportId: string;
  periods: PublishedResult[];
  selected: PublishedResult;
}) {
  const router = useRouter();
  const index = periods.indexOf(selected);
  const older = periods[index + 1],
    newer = periods[index - 1];
  if (periods.length < 2) return null;
  const labels = periodLabels(periods);
  return (
    <nav
      aria-label="Report periods"
      className="grid grid-cols-2 items-center gap-2 border-t border-outline-variant pt-4 sm:grid-cols-[1fr_auto_1fr] [&>:last-child]:justify-self-end [&>:first-child]:justify-self-start"
    >
      {older ? (
        <Button asChild variant="ghost" size="sm">
          <Link prefetch={false} href={reportPath(reportId, older.publicationId)}>
            <ChevronLeft aria-hidden />
            Earlier
          </Link>
        </Button>
      ) : (
        <span />
      )}
      <select
        aria-label="Choose period"
        className="col-span-2 row-start-1 h-9 w-full min-w-0 max-w-full rounded-md border border-input bg-control px-2 text-sm sm:col-span-1 sm:row-auto sm:w-56"
        value={selected.publicationId}
        onChange={(event) => router.push(reportPath(reportId, event.target.value))}
      >
        {periods.map((result, i) => (
          <option key={result.publicationId} value={result.publicationId}>
            {labels[i]}
          </option>
        ))}
      </select>
      {newer ? (
        <Button asChild variant="ghost" size="sm">
          <Link prefetch={false} href={reportPath(reportId, newer.publicationId)}>
            Later
            <ChevronRight aria-hidden />
          </Link>
        </Button>
      ) : (
        <span />
      )}
    </nav>
  );
}

function Report({
  report,
  reportId,
  onDenied,
  draft
}: {
  report: Available;
  reportId: string;
  onDenied: () => void;
  draft: QuestionDraft;
}) {
  const { periods, selectedId, timing, contact } = report;
  const selected = periods.find((p) => p.publicationId === selectedId);
  if (!selected) return <h1>Report unavailable</h1>;
  const earlier = selected !== periods[0];
  return (
    <article className="space-y-5 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-2">
          <h1 className="font-heading text-2xl font-semibold tracking-tight">{selected.title}</h1>
          <p className="flex items-start gap-1.5 text-sm text-on-surface-variant">
            <LockKeyhole className="mt-0.5 size-4 shrink-0" aria-hidden />
            {reportClassLabels[selected.classification]} · Edition {selectedId.slice(-8)} · Approved readers only ·{" "}
            {selected.permissions?.length ? "Reviewed uses" : "View only"}
          </p>
        </div>
        <CopyReportLink key={selectedId} reportId={reportId} publicationId={selectedId} />
      </div>
      {(!earlier || timing.state === "retired" || timing.state === "paused") && <TimingNotice timing={timing} />}
      {report.successor && (
        <Link
          prefetch={false}
          className="block text-brand-strong underline"
          href={reportPath(report.successor.reportId)}
        >
          Open replacement · {report.successor.title}
        </Link>
      )}
      <div className="grid gap-7 md:grid-cols-[minmax(0,1fr)_16rem]">
        <div className="min-w-0 space-y-6">
          <section className="space-y-5 rounded-xl border border-outline-variant bg-surface p-4 sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-semibold">{summary(selected).period}</h2>
              <ReportStatus timing={timing} earlier={earlier} />
            </div>
            <ResultValues result={selected} />
            <Trend periods={periods} selected={selected} reportId={reportId} />
            <Periods periods={periods} selected={selected} reportId={reportId} />
          </section>
          <ReportActions
            draft={draft}
            onDenied={onDenied}
            key={JSON.stringify([selectedId, selected.permissions])}
            result={selected}
          />
          <section className="space-y-2">
            <h2 className="font-heading font-semibold">What this measures</h2>
            <p className="max-w-prose whitespace-pre-wrap text-sm leading-6 text-on-surface-variant">
              {selected.definition}
            </p>
          </section>
        </div>
        <Details result={selected} timing={timing} contact={contact} />
      </div>
    </article>
  );
}

export function ReportReader({ reportId, publicationId }: { reportId: string; publicationId?: string }) {
  const { user } = useAuth();
  const [draft, setDraft] = useState<{ key: string; text: string } | null>(null);
  const { data, error, retry, offline, recheck } = useReportQuery(reportPath(reportId, publicationId), (signal) =>
    getReaderReport(reportId, publicationId, signal)
  );
  const onDenied = useCallback(() => {
    setDraft(null);
    recheck();
  }, [recheck]);
  // Keep the unsent question through a focus check for this reader and edition only.
  const edition =
    data?.status === "available" ? data.periods.find((p) => p.publicationId === data.selectedId) : undefined;
  const key = JSON.stringify([user?.tenantId, user?.userId, reportId, edition?.publicationId]);
  if (draft && (!user || error || (data && (draft.key !== key || !edition?.permissions?.includes("questions")))))
    setDraft(null);
  const denied = error instanceof ApiError && [401, 403, 404].includes(error.status);
  return (
    <>
      <nav className="flex flex-wrap items-center justify-between gap-3 py-6 text-sm font-medium text-brand-strong">
        <Link href="/" className="inline-flex items-center gap-2 hover:underline">
          <ArrowLeft className="size-4" aria-hidden />
          Home
        </Link>
        {publicationId && data?.status === "available" && (
          <Link href={reportPath(reportId)} prefetch={false} className="inline-flex items-center gap-2 hover:underline">
            <History className="size-4" aria-hidden />
            Latest report
          </Link>
        )}
      </nav>
      {offline ? (
        <p role="status">You are offline. Reconnect to check report access.</p>
      ) : error ? (
        <section role="alert" className="space-y-3">
          <h1 className="text-2xl font-semibold">{denied ? "Report unavailable" : "Could not check this report"}</h1>
          <p>
            {denied
              ? "This link is unavailable to your account. Check your organization or ask the person who shared it."
              : "Check your connection and try again."}
          </p>
          <Button onClick={retry} variant="outline">
            Try again
          </Button>
        </section>
      ) : !data ? (
        <p role="status">Checking report access…</p>
      ) : data.status === "replaced" ? (
        <section role="status" className="space-y-3">
          <h1 className="text-2xl font-semibold">{data.withdrawn ? "Report withdrawn" : "Report replaced"}</h1>
          <Link prefetch={false} className="block text-brand-strong underline" href={reportPath(data.successor.reportId)}>
            Open replacement · {data.successor.title}
          </Link>
        </section>
      ) : data.status === "withdrawn" ? (
        <section role="status" className="space-y-3">
          <h1 className="text-2xl font-semibold">Report withdrawn</h1>
          <p>This link no longer shows a result.</p>
          <Button asChild variant="outline">
            <Link href="/">Return to Home</Link>
          </Button>
        </section>
      ) : data.status === "empty" ? (
        <article className="grid gap-7 md:grid-cols-[minmax(0,1fr)_16rem]">
          <div className="space-y-4">
            <h1 className="text-2xl font-semibold">{data.title}</h1>
            <TimingNotice timing={data.timing} empty />
            <p>{emptyResultMessage(data.timing)}</p>
            {data.successor && (
              <Link prefetch={false} className="block text-brand-strong underline" href={reportPath(data.successor.reportId)}>
                Open replacement · {data.successor.title}
              </Link>
            )}
          </div>
          <Details timing={data.timing} contact={data.contact} />
        </article>
      ) : (
        <Report
          report={data}
          reportId={reportId}
          onDenied={onDenied}
          draft={{ question: draft?.key === key ? draft.text : "", setQuestion: (text) => setDraft({ key, text }) }}
        />
      )}
    </>
  );
}
