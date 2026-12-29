"use client";

import Link from "next/link";
import { useState } from "react";
import type { DatasetRecord } from "@cogniplane/shared-types";
import { Input } from "../ui/input";

const states = { active: "Enabled", paused: "Paused", retired: "Retired" };
const audiences = { fixed: "Fixed readers", open: "Open to new readers", closed: "Closed to new readers" };

export function ReportGovernance({ datasets }: { datasets: DatasetRecord[] }) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const reports = datasets.flatMap((ds) =>
    (ds.governedReports ?? []).map((report) => ({ ...report, source: ds.name }))
  );
  if (!reports.length) return null;
  const visible = reports.filter(
    (r) =>
      (filter === "all" || r.state === filter) &&
      (r.title + " " + r.source).toLowerCase().includes(search.trim().toLowerCase())
  );
  return (
    <section className="space-y-3" aria-labelledby="governed-reports">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="governed-reports" className="text-lg font-semibold">
          Report governance
        </h2>
        <div className="flex max-w-full flex-wrap gap-2">
          <Input
            type="search"
            className="w-full sm:w-60"
            aria-label="Find a report or dataset"
            placeholder="Find a report or dataset"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select
            aria-label="Delivery setting"
            className="rounded-md border border-input bg-control px-2 py-1 text-sm"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          >
            <option value="all">All settings ({reports.length})</option>
            {Object.entries(states).map(([state, name]) => (
              <option key={state} value={state}>
                {name} ({reports.filter((r) => r.state === state).length})
              </option>
            ))}
          </select>
        </div>
      </div>
      <p className="text-sm text-on-surface-variant">
        Select a report to review delivery and change history. Enabled reports still require valid approvals and
        eligible readers.
      </p>
      {visible.length ? (
        <ul className="divide-y divide-outline-variant border-y border-outline-variant text-sm">
          {visible.map((r) => (
            <li
              key={r.applicationId}
              className="grid items-center gap-2 py-3 [overflow-wrap:anywhere] md:grid-cols-[2fr_1fr_1.25fr_1.5fr]"
            >
              <div className="min-w-0">
                <Link
                  prefetch={false}
                  className="font-medium text-brand-strong underline"
                  href={`/applications/${encodeURIComponent(r.applicationId)}/publication`}
                >
                  {r.title}
                </Link>
                <p className="text-on-surface-variant">
                  {r.source} · Revision {r.revision}
                </p>
              </div>
              <div>
                <strong>{states[r.state]}</strong>
                {r.replaced && " · Replaced"}
                {r.applicationStatus === "suspended" && <p>Application suspended</p>}
                {r.applicationStatus === "archived" && <p>Application archived</p>}
                {r.sourceWithdrawn && <p>Source withdrawn</p>}
              </div>
              <span>{r.sourceWithdrawn ? "Admissions ended" : audiences[r.audience]}</span>
              <span className="text-on-surface-variant">
                {r.lastDeliveredAt ? (
                  <>
                    Last delivery{" "}
                    <time dateTime={r.lastDeliveredAt}>{new Date(r.lastDeliveredAt).toLocaleString()}</time>
                  </>
                ) : (
                  "No deliveries yet"
                )}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p role="status">No reports match these filters.</p>
      )}
    </section>
  );
}
