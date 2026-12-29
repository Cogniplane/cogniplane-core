"use client";

import type { ApplicationReleaseRecord } from "@cogniplane/shared-types";
import { createApplicationTestCase } from "../../lib/applications-api";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

export function SyntheticCase({
  release,
  busy,
  save
}: {
  release: ApplicationReleaseRecord;
  busy: boolean;
  save: (action: () => Promise<unknown>) => void;
}) {
  const source = release.manifest.inputs[0];
  if (!source) return null;
  return (
    <details className="text-sm">
      <summary className="cursor-pointer font-medium text-brand-strong">
        Add a synthetic test for release {release.version}
      </summary>
      <p className="mt-2">
        This adds a test to the whole application. It pauses publication until the active release passes every test and
        reviewers approve the new evidence.
      </p>
      <form
        className="mt-4 grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          const row = Object.fromEntries(
            release.manifest.outputColumns.map((col, i) => {
              const value = String(data.get("result" + i));
              return [
                col.name,
                col.type === "integer" || col.type === "number"
                  ? Number(value)
                  : col.type === "boolean"
                    ? value === "true"
                    : value
              ];
            })
          );
          save(() =>
            createApplicationTestCase(release.applicationId, {
              name: String(data.get("name")),
              referenceTime: new Date(String(data.get("reference")) + "Z").toISOString(),
              timezone: "UTC",
              fixtureInputs: [{ alias: source.alias, format: "csv", csvText: String(data.get("csv")) }],
              expectedColumns: release.manifest.outputColumns,
              expectedRows: [row]
            })
          );
        }}
      >
        <p>Use invented values only. All active tests must pass against the exact release before publication review.</p>
        <label>
          Test name
          <Input required name="name" maxLength={160} />
        </label>
        <label>
          Reference time in UTC
          <Input type="datetime-local" required name="reference" />
        </label>
        <label>
          Synthetic CSV for {source.alias}
          <Textarea required name="csv" maxLength={200000} placeholder={source.requiredColumns.join(",")} />
        </label>
        <fieldset className="grid gap-2 sm:grid-cols-2">
          <legend className="mb-2 font-semibold">Expected result · one row</legend>
          {release.manifest.outputColumns.map((col, i) => (
            <label key={col.name}>
              {col.name} ({col.type})
              {col.type === "boolean" ? (
                <select name={"result" + i} className="block rounded border p-2">
                  <option>true</option>
                  <option>false</option>
                </select>
              ) : (
                <Input
                  required
                  name={"result" + i}
                  type={col.type === "integer" || col.type === "number" ? "number" : "text"}
                  step={col.type === "integer" ? 1 : "any"}
                />
              )}
            </label>
          ))}
        </fieldset>
        <Button className="justify-self-start" disabled={busy}>
          Add test case
        </Button>
      </form>
    </details>
  );
}
