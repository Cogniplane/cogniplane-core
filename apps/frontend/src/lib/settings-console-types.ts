import type { UserSettingsSection } from "@cogniplane/shared-types";
import type { ScheduleMode } from "./scheduled-job-schedule";

export type JobDraft = {
  jobName: string;
  description: string;
  cronExpression: string;
  scheduleMode: ScheduleMode;
  timeZone: string;
  prompt: string;
  enabled: boolean;
  /** The project that the job runs in. Null: a personal job. Set at creation only. */
  projectId: string | null;
};

export type ScheduledJobDefaults = {
  defaultTimeZone: string;
  enableOnCreate: boolean;
};

export function defaultJobDraft(defaults?: ScheduledJobDefaults): JobDraft {
  return {
    jobName: "",
    description: "",
    cronExpression: "0 9 * * *",
    scheduleMode: "daily",
    timeZone: defaults?.defaultTimeZone || "UTC",
    prompt: "Summarize new artifacts, approvals, and next actions.",
    enabled: false,
    projectId: null
  };
}

export function readScheduledJobDefaults(
  section: UserSettingsSection | undefined
): ScheduledJobDefaults {
  return {
    defaultTimeZone:
      typeof section?.config.defaultTimeZone === "string" && section.config.defaultTimeZone.trim()
        ? section.config.defaultTimeZone
        : "UTC",
    enableOnCreate:
      typeof section?.config.enableOnCreate === "boolean" ? section.config.enableOnCreate : false
  };
}
