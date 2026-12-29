import { expect, test } from "vitest";
import { reportTiming } from "./report-reader.js";

const weekly = {
  timezone: "UTC",
  schedule: "0 9 * * 1",
  active: true,
  reference_time: new Date("2026-12-07T09:00:00Z"),
  failed_at: null,
  latest_withdrawn: false
};
const due = new Date("2026-12-14T09:00:00Z");

test("freshness follows the reviewed weekly schedule, independent of the input age limit", () => {
  expect(reportTiming(weekly, new Date(due.getTime() - 1))).toEqual({
    state: "current",
    timezone: "UTC",
    nextUpdateAt: due.toISOString(),
    missedAt: null
  });
  expect(reportTiming(weekly, due)).toEqual({
    state: "late",
    timezone: "UTC",
    nextUpdateAt: "2026-12-21T09:00:00.000Z",
    missedAt: due.toISOString()
  });
});

test("an explicit hold suppresses failures and resumption skips missed slots", () => {
  for (const report_state of ["paused", "retired"] as const)
    expect(reportTiming({ ...weekly, report_state, failed_at: due }, due)).toMatchObject({
      state: report_state,
      nextUpdateAt: null,
      missedAt: null
    });
  expect(reportTiming({ ...weekly, report_resumed_at: due, failed_at: due }, due).state).toBe("failed");
  expect(reportTiming({ ...weekly, report_resumed_at: due }, new Date("2026-12-21T09:00:00Z")).state).toBe("late");
  expect(reportTiming({ ...weekly, report_resumed_at: due }, new Date(due.getTime() - 1000))).toMatchObject({
    state: "skipped",
    nextUpdateAt: "2026-12-21T09:00:00.000Z"
  });
  expect(reportTiming({ ...weekly, report_resumed_at: due }, due)).toMatchObject({
    state: "skipped",
    missedAt: due.toISOString(),
    nextUpdateAt: "2026-12-21T09:00:00.000Z"
  });
});

test("an overdue first slot is late even before a worker claims it", () => {
  expect(reportTiming({ ...weekly, reference_time: null, next_run_at: due }, due)).toMatchObject({
    state: "late",
    missedAt: due.toISOString()
  });
});

test("a failed first refresh, a paused schedule and on-demand delivery are distinct", () => {
  expect(reportTiming({ ...weekly, reference_time: null, failed_at: due }, due)).toMatchObject({
    state: "failed",
    missedAt: due.toISOString()
  });
  expect(reportTiming({ ...weekly, active: false }, due)).toMatchObject({ state: "paused", nextUpdateAt: null });
  expect(reportTiming({ ...weekly, schedule: null }, due)).toMatchObject({ state: "unscheduled", nextUpdateAt: null });
});
