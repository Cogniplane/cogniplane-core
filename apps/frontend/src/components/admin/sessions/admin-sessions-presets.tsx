"use client";

import {
  EMPTY_FILTER_STATE,
  dateRangeLabel,
  presetRange,
  type SessionsFilterState
} from "./admin-sessions-filters.logic";
import type { AdminSessionAlertKind } from "@cogniplane/shared-types";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

type PresetId = "approvals-pending" | "errored";

type Preset = {
  id: PresetId;
  label: string;
  build: () => SessionsFilterState;
  matches: (state: SessionsFilterState) => boolean;
};

function alertSetEqual(actual: AdminSessionAlertKind[], expected: AdminSessionAlertKind[]): boolean {
  if (actual.length !== expected.length) return false;
  const expectedSet = new Set(expected);
  return actual.every((k) => expectedSet.has(k));
}

const PRESETS: Preset[] = [
  {
    id: "approvals-pending",
    label: "Approvals pending",
    build: () => ({
      ...EMPTY_FILTER_STATE,
      ...presetRange(7),
      alert: ["approval-pending"],
      status: "active"
    }),
    matches: (state) =>
      alertSetEqual(state.alert, ["approval-pending"]) && state.status === "active"
  },
  {
    id: "errored",
    label: "Errored sessions",
    build: () => ({
      ...EMPTY_FILTER_STATE,
      ...presetRange(7),
      alert: ["errored"]
    }),
    matches: (state) => alertSetEqual(state.alert, ["errored"]) && state.status === ""
  }
];

export function AdminSessionsPresets(props: {
  state: SessionsFilterState;
  onApply: (next: SessionsFilterState) => void;
}) {
  const activeId = PRESETS.find((p) => p.matches(props.state) && !props.state.userId.trim() &&
    dateRangeLabel(props.state.from, props.state.to) === "Last 7d")?.id ?? null;

  return (
    <Card>
      <CardContent className="pt-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-on-surface">Quick filters</h2>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {PRESETS.map((preset) => (
              <Button
                key={preset.id}
                type="button"
                variant={activeId === preset.id ? "default" : "outline"}
                size="sm"
                aria-pressed={activeId === preset.id}
                onClick={() => props.onApply(preset.build())}
              >
                {preset.label}
              </Button>
            ))}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
