"use client";

import { useEffect, useState } from "react";
import type { ApplicationManifest, ApplicationReleaseRecord, DatasetColumn, DatasetRecord } from "@cogniplane/shared-types";
import { listDatasets } from "../../lib/applications-api";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

type Draft = { sqlQuery: string; metricDefinition: string; manifest: ApplicationManifest };

export function CsvDraft({
  id,
  base,
  busy,
  onSave
}: {
  id: string;
  base?: ApplicationReleaseRecord | null;
  busy: boolean;
  onSave: (draft: Draft) => void;
}) {
  const [source, setSource] = useState<DatasetRecord | null>();
  const [columns, setColumns] = useState<DatasetColumn[]>(base?.manifest.outputColumns ?? [{ name: "", type: "number" }]);
  const prior = base?.manifest.inputs[0];
  const alias = prior?.alias ?? "source_data";
  const [missingInputs, setMissingInputs] = useState(false);
  useEffect(() => {
    let active = true;
    void listDatasets().then(
      (items) => {
        if (active) setSource(items.find((d) => d.datasetId === id) ?? null);
      },
      () => {
        if (active) setSource(null);
      }
    );
    return () => {
      active = false;
    };
  }, [id]);
  if (source === undefined) return <p role="status">Loading the CSV schema…</p>;
  if (!source) return <p role="alert">Could not load the source. Check access and reopen this draft.</p>;
  if (!source.latestSnapshot)
    return <p role="status">Upload a CSV snapshot for {source.name} before drafting the calculation.</p>;
  const inputs = source.latestSnapshot.schema;
  return (
    <form
      className="space-y-4 rounded-lg bg-surface-container-low p-4 text-sm"
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const selected = inputs.flatMap(({ name }, index) => {
          const type = data.get("input-" + index);
          return type ? [[name, type as DatasetColumn["type"]] as const] : [];
        });
        const names = selected.map(([name]) => name);
        const requiredValues = prior?.requiredNonNullColumns?.filter((name) => names.includes(name));
        setMissingInputs(!selected.length);
        if (!selected.length) return;
        onSave({
          metricDefinition: String(data.get("metric")).trim(),
          sqlQuery: String(data.get("sql")).trim(),
          manifest: {
            inputs: [
              {
                datasetId: id,
                alias,
                requiredColumns: names,
                ...(requiredValues?.length ? { requiredNonNullColumns: requiredValues } : {}),
                columnTypes: Object.fromEntries(selected),
                maxAgeSeconds: prior ? prior.maxAgeSeconds : source.maxFreshnessSeconds
              }
            ],
            outputColumns: columns,
            maxOutputRows: base?.manifest.maxOutputRows ?? 1000,
            executor: "e2b_duckdb",
            declaredActions: [],
            limits: base?.manifest.limits ?? { timeoutMs: 60000, memoryMb: 512, threads: 2 }
          }
        });
      }}
    >
      <div className="space-y-1">
        <p>
          {source.name} · Use <code>{alias}</code> as the table name.
        </p>
      </div>
      <fieldset className="space-y-2">
        <legend>CSV input columns</legend>
        <p>
          Ignore unused columns. Use number for amounts with cents and text for identifiers. Each refresh checks these types.
        </p>
        {inputs.map(({ name, type }, index) => (
          <label key={name} className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono [overflow-wrap:anywhere]">{name}</span>
            <select
              name={"input-" + index}
              aria-label={"Input type for " + name}
              className="h-9 rounded-md border border-input bg-surface-container-lowest"
              defaultValue={
                prior && !prior.requiredColumns.includes(name)
                  ? ""
                  : (prior?.columnTypes?.[name] ?? (type === "integer" ? "number" : type))
              }
            >
              <option value="">Ignore</option>
              {["number", "integer", "text", "timestamp", "boolean"].map((kind) => (
                <option key={kind}>{kind}</option>
              ))}
            </select>
          </label>
        ))}
        {missingInputs && <p role="alert">Choose at least one input column.</p>}
      </fieldset>
      <label className="block">
        Metric definition
        <Textarea
          required
          name="metric"
          maxLength={2000}
          defaultValue={base?.metricDefinition}
          placeholder="Describe the total, time period, units and exclusions."
        />
      </label>
      <label className="block">
        Report SQL
        <Textarea
          required
          name="sql"
          rows={5}
          className="font-mono text-xs"
          maxLength={20000}
          defaultValue={base?.sqlQuery}
          placeholder={`SELECT ROUND(SUM(amount), 2) AS revenue FROM ${alias} ORDER BY revenue`}
        />
        <span className="text-xs text-on-surface-variant">Name each result column and include ORDER BY.</span>
      </label>
      <fieldset className="space-y-2">
        <legend>Result columns in query order</legend>
        {columns.map((col, index) => (
          <div className="flex flex-wrap items-center gap-2" key={index}>
            <Input
              required
              aria-label={`Column ${index + 1} name`}
              className="min-w-24 flex-1"
              placeholder="revenue"
              value={col.name}
              onChange={(e) => setColumns(columns.map((v, i) => (i === index ? { ...v, name: e.target.value } : v)))}
            />
            <select
              aria-label={`Column ${index + 1} type`}
              className="h-9 rounded-md border border-input bg-surface-container-lowest"
              value={col.type}
              onChange={(e) =>
                setColumns(
                  columns.map((v, i) => (i === index ? { ...v, type: e.target.value as DatasetColumn["type"] } : v))
                )
              }
            >
              {["number", "integer", "text", "timestamp", "boolean"].map((type) => (
                <option key={type}>{type}</option>
              ))}
            </select>
            {columns.length > 1 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setColumns(columns.filter((_, i) => i !== index))}
              >
                Remove
              </Button>
            )}
          </div>
        ))}
        <Button
          variant="outline"
          type="button"
          size="sm"
          onClick={() => setColumns([...columns, { name: "", type: "text" }])}
        >
          Add column
        </Button>
      </fieldset>
      <Button type="submit" disabled={busy}>
        Check and save draft
      </Button>
    </form>
  );
}
