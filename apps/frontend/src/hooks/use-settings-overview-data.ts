"use client";

import { toErrorMessage } from "../lib/error-utils";
import { useScheduledJobPages } from "./use-scheduled-jobs-data";

type SettingsOverviewData = {
  /** Undefined while more pages of jobs exist: the loaded count is not the total. */
  scheduledJobsCount: number | undefined;
  error: string | null;
};

export function useSettingsOverviewData(): SettingsOverviewData {
  const { query, scheduledJobs } = useScheduledJobPages();

  return {
    scheduledJobsCount: query.hasNextPage ? undefined : scheduledJobs.length,
    error: query.error ? toErrorMessage(query.error, "Failed to load settings overview.") : null
  };
}
