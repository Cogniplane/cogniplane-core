"use client";

import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";

import {
  createScheduledJob,
  deleteScheduledJob,
  listScheduledJobRuns,
  listScheduledJobs,
  listUserSettingsSections,
  updateScheduledJob,
  updateUserSettingsSection
} from "../lib/settings-api";
import { toErrorMessage } from "../lib/error-utils";
import { queryKeys } from "../lib/query-keys";
import type { ScheduledJob, ScheduledJobsListResponse } from "@cogniplane/shared-types";
import { inferScheduleMode } from "../lib/scheduled-job-schedule";
import { useProjectList } from "./use-project-list";
import {
  defaultJobDraft,
  readScheduledJobDefaults,
  type JobDraft,
  type ScheduledJobDefaults
} from "../lib/settings-console-types";

type JobPages = InfiniteData<ScheduledJobsListResponse, string | undefined>;

/**
 * The user's jobs, one page at a time (the backend sends 100 for each page).
 * The settings navigation and the jobs page share this cache entry.
 */
export function useScheduledJobPages() {
  const query = useInfiniteQuery({
    queryKey: queryKeys.settings.scheduledJobs(),
    queryFn: ({ pageParam }) => listScheduledJobs(pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined
  });
  const scheduledJobs = useMemo(() => {
    const seen = new Set<string>();
    return (query.data?.pages ?? []).flatMap((page) => page.scheduledJobs)
      .filter((job) => !seen.has(job.jobId) && Boolean(seen.add(job.jobId)));
  }, [query.data]);
  return { query, scheduledJobs };
}

/** Applies a change to every loaded page. A new job goes on the first page: the list is newest first. */
function updateJobPages(current: JobPages | undefined, change: (jobs: ScheduledJob[], first: boolean) => ScheduledJob[]) {
  if (!current) return current;
  return { ...current, pages: current.pages.map((page, index) => ({ ...page, scheduledJobs: change(page.scheduledJobs, index === 0) })) };
}

export function useScheduledJobsData() {
  const queryClient = useQueryClient();

  const { query: jobsQuery, scheduledJobs } = useScheduledJobPages();
  const sectionsQuery = useQuery({
    queryKey: queryKeys.settings.sections(),
    queryFn: listUserSettingsSections
  });
  // The projects that a new job can run in: the active projects where the
  // member is an editor or owner. The save checks the access again.
  const projectList = useProjectList({ editable: true });
  const projectOptions = useMemo(
    () => projectList.projects.map(({ projectId, name }) => ({ projectId, name })),
    [projectList.projects]
  );

  const invalidateJobs = () =>
    queryClient.invalidateQueries({ queryKey: queryKeys.settings.scheduledJobs() });
  const invalidateSections = () =>
    queryClient.invalidateQueries({ queryKey: queryKeys.settings.sections() });


  const defaultsFromSections = useMemo<ScheduledJobDefaults>(
    () =>
      sectionsQuery.data
        ? readScheduledJobDefaults(
            sectionsQuery.data.find((section) => section.sectionKey === "scheduled_jobs")
          )
        : { defaultTimeZone: "UTC", enableOnCreate: false },
    [sectionsQuery.data]
  );

  const [defaultsDraft, setDefaultsDraft] = useState<ScheduledJobDefaults>(defaultsFromSections);
  const [jobDraft, setJobDraft] = useState<JobDraft>(defaultJobDraft(defaultsFromSections));
  const [originalJobDraft, setOriginalJobDraft] = useState<JobDraft | null>(null);
  const mutationLock = useRef(false);
  const [editingJobId, setEditingJobId] = useState<string | null>(null);
  const editingJobIdRef = useRef<string | null>(null);
  const [expandedRunsJobId, setExpandedRunsJobId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{ scope: "defaults" | "job" | "list"; message: string; jobId?: string } | null>(null);

  useEffect(() => {
    editingJobIdRef.current = editingJobId;
  }, [editingJobId]);

  // Apply loaded defaults only to drafts that the user has not changed.
  const defaultsSignature = JSON.stringify(defaultsFromSections);
  const [appliedDefaultsSignature, setAppliedDefaultsSignature] = useState<string | null>(null);
  const defaultsLoaded = sectionsQuery.data !== undefined && appliedDefaultsSignature === defaultsSignature;
  const previousDefaultsRef = useRef<ScheduledJobDefaults>({ defaultTimeZone: "UTC", enableOnCreate: false });
  useEffect(() => {
    if (!sectionsQuery.data) return;
    if (defaultsSignature === appliedDefaultsSignature) return;
    const previous = previousDefaultsRef.current;
    previousDefaultsRef.current = defaultsFromSections;
    setDefaultsDraft(current => JSON.stringify(current) === JSON.stringify(previous) ? defaultsFromSections : current);
    if (!editingJobIdRef.current && originalJobDraft === null) {
      setJobDraft(current => JSON.stringify(current) === JSON.stringify(defaultJobDraft(previous))
        ? defaultJobDraft(defaultsFromSections) : current);
    }
    setAppliedDefaultsSignature(defaultsSignature);
  }, [sectionsQuery.data, defaultsFromSections, defaultsSignature, appliedDefaultsSignature, originalJobDraft]);

  const runsQuery = useQuery({
    queryKey: expandedRunsJobId
      ? queryKeys.settings.scheduledJobRuns(expandedRunsJobId)
      : ["settings", "scheduled-jobs", "__no-expanded__"],
    queryFn: async () =>
      expandedRunsJobId ? listScheduledJobRuns(expandedRunsJobId) : [],
    enabled: expandedRunsJobId !== null
  });

  const saveDefaultsMutation = useMutation({
    mutationFn: (draft: ScheduledJobDefaults) =>
      updateUserSettingsSection("scheduled_jobs", {
        defaultTimeZone: draft.defaultTimeZone,
        enableOnCreate: draft.enableOnCreate
      }),
    onSuccess: () => invalidateSections()
  });

  const submitJobMutation = useMutation({
    mutationFn: async (input: { editingId: string | null; draft: JobDraft }) => {
      const payload = {
        jobName: input.draft.jobName,
        description: input.draft.description || null,
        cronExpression: input.draft.cronExpression,
        timeZone: input.draft.timeZone,
        targetType: "prompt" as const,
        input: { prompt: input.draft.prompt },
        enabled: input.draft.enabled
      };
      if (input.editingId) {
        // A job keeps its project, so an edit sends none.
        return updateScheduledJob(input.editingId, payload);
      } else {
        return createScheduledJob(input.draft.projectId ? { ...payload, projectId: input.draft.projectId } : payload);
      }
    },
    onSuccess: (saved) => {
      queryClient.setQueryData<JobPages>(queryKeys.settings.scheduledJobs(), current => {
        const known = current?.pages.some(page => page.scheduledJobs.some(job => job.jobId === saved.jobId));
        return updateJobPages(current, (jobs, first) => known
          ? jobs.map(job => job.jobId === saved.jobId ? saved : job)
          : first ? [saved, ...jobs] : jobs);
      });
      return invalidateJobs();
    }
  });

  const deleteJobMutation = useMutation({
    mutationFn: deleteScheduledJob,
    onSuccess: (_result, jobId) => {
      queryClient.setQueryData<JobPages>(queryKeys.settings.scheduledJobs(), current =>
        updateJobPages(current, jobs => jobs.filter(job => job.jobId !== jobId)));
      return invalidateJobs();
    }
  });

  const toggleJobMutation = useMutation({
    mutationFn: (job: ScheduledJob) =>
      updateScheduledJob(job.jobId, {
        jobName: job.jobName,
        description: job.description,
        cronExpression: job.cronExpression,
        timeZone: job.timeZone,
        targetType: job.targetType,
        targetRef: job.targetRef,
        input: { prompt: job.input.prompt },
        enabled: !job.enabled
      }),
    onSuccess: () => invalidateJobs()
  });

  const handleDefaultsSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (mutationLock.current || !defaultsLoaded) return;
      mutationLock.current = true;
      setActionError(null);
      try {
        await saveDefaultsMutation.mutateAsync(defaultsDraft);
      } catch (error) {
        setActionError({ scope: "defaults", message: toErrorMessage(error, "Failed to save defaults.") });
      } finally { mutationLock.current = false; }
    },
    [defaultsDraft, saveDefaultsMutation, defaultsLoaded]
  );

  const handleJobSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>, enabled?: boolean) => {
      event.preventDefault();
      if (mutationLock.current) return false;
      mutationLock.current = true;
      setActionError(null);
      try {
        await submitJobMutation.mutateAsync({
          editingId: editingJobId,
          draft: { ...jobDraft, enabled: enabled ?? (editingJobId ? jobDraft.enabled : false) }
        });
        setEditingJobId(null);
        setOriginalJobDraft(null);
        setJobDraft(defaultJobDraft(defaultsDraft));
        return true;
      } catch (error) {
        setActionError({ scope: "job", message: toErrorMessage(error, "Failed to save scheduled job.") });
        return false;
      } finally { mutationLock.current = false; }
    },
    [defaultsDraft, editingJobId, jobDraft, submitJobMutation]
  );

  const handleCancelEdit = useCallback(() => {
    setActionError(null);
    setEditingJobId(null);
    setOriginalJobDraft(null);
    setJobDraft(defaultJobDraft(defaultsDraft));
  }, [defaultsDraft]);

  const handleNewJob = useCallback(() => {
    if (!defaultsLoaded || mutationLock.current) return;
    const draft = defaultJobDraft(defaultsDraft);
    setActionError(null);
    setEditingJobId(null);
    setJobDraft(draft);
    setOriginalJobDraft(draft);
  }, [defaultsDraft, defaultsLoaded]);

  // Only an explicit save can resume a job paused after a security change.
  const handleEditJob = useCallback((job: ScheduledJob, options?: { enable?: boolean }) => {
    if (mutationLock.current) return;
    setActionError(null);
    setEditingJobId(job.jobId);
    const draft: JobDraft = {
      jobName: job.jobName,
      description: job.description ?? "",
      cronExpression: job.cronExpression,
      scheduleMode: inferScheduleMode(job.cronExpression),
      timeZone: job.timeZone,
      prompt: job.input.prompt,
      enabled: options?.enable ?? job.enabled,
      projectId: job.projectId ?? null
    };
    setJobDraft(draft);
    setOriginalJobDraft(draft);
  }, []);

  const handleDeleteJob = useCallback(
    async (jobId: string) => {
      if (mutationLock.current) return false;
      mutationLock.current = true;
      setActionError(null);
      try {
        await deleteJobMutation.mutateAsync(jobId);
        if (editingJobId === jobId) handleCancelEdit();
        if (expandedRunsJobId === jobId) setExpandedRunsJobId(null);
        return true;
      } catch (error) {
        setActionError({ scope: "list", jobId, message: toErrorMessage(error, "Failed to delete scheduled job.") });
        return false;
      } finally { mutationLock.current = false; }
    },
    [deleteJobMutation, editingJobId, expandedRunsJobId, handleCancelEdit]
  );

  const handleToggleJob = useCallback(
    (job: ScheduledJob) => {
      if (mutationLock.current || job.pausedReason === "security_change") return;
      mutationLock.current = true;
      setActionError(null);
      toggleJobMutation.mutate(job, {
        onSettled: () => { mutationLock.current = false; },
        onError: (error) =>
          setActionError({ scope: "list", jobId: job.jobId, message: toErrorMessage(error, "Failed to update scheduled job.") })
      });
    },
    [toggleJobMutation]
  );

  const handleToggleRuns = useCallback(
    (jobId: string) => {
      setActionError(null);
      setExpandedRunsJobId((current) => (current === jobId ? null : jobId));
    },
    []
  );

  let busyKey: string | null = null;
  if (saveDefaultsMutation.isPending) busyKey = "scheduled-job-defaults";
  else if (submitJobMutation.isPending) busyKey = "scheduled-job";
  else if (deleteJobMutation.isPending && deleteJobMutation.variables)
    busyKey = `delete-${deleteJobMutation.variables}`;
  else if (toggleJobMutation.isPending && toggleJobMutation.variables)
    busyKey = `toggle-${toggleJobMutation.variables.jobId}`;
  else if (runsQuery.isFetching && expandedRunsJobId) busyKey = `runs-${expandedRunsJobId}`;

  const runsError = runsQuery.error
    ? toErrorMessage(runsQuery.error, "Failed to load job runs.")
    : null;

  return {
    scheduledJobs,
    projectOptions,
    projectsLoading: projectList.query.isPending,
    projectsLoadFailed: projectList.query.isError && !projectList.query.isFetchNextPageError,
    projectsHasMore: projectList.hasMore,
    projectsLoadingMore: projectList.isLoadingMore,
    projectsLoadMoreError: projectList.loadMoreError,
    loadMoreProjects: projectList.loadMore,
    jobsHasMore: jobsQuery.hasNextPage,
    jobsLoadingMore: jobsQuery.isFetchingNextPage,
    loadMoreJobs: () => {
      if (jobsQuery.hasNextPage && !jobsQuery.isFetchingNextPage) void jobsQuery.fetchNextPage();
    },
    jobsLoadMoreError: jobsQuery.isFetchNextPageError ? toErrorMessage(jobsQuery.error, "Failed to load more jobs.") : null,
    jobDirty: originalJobDraft !== null && JSON.stringify(jobDraft) !== JSON.stringify(originalJobDraft),
    defaultsLoaded,
    defaultsLoading: sectionsQuery.isFetching,
    jobsLoaded: jobsQuery.data !== undefined,
    runsLoaded: runsQuery.data !== undefined,
    jobsRefreshing: jobsQuery.isFetching && !jobsQuery.isFetchingNextPage && jobsQuery.data !== undefined,
    runsRefreshing: runsQuery.isFetching && runsQuery.data !== undefined,
    jobsLoading: jobsQuery.isPending,
    jobsLoadFailed: jobsQuery.isError && !jobsQuery.isFetchNextPageError,
    retryJobs: () => jobsQuery.refetch(),
    defaultsDirty: JSON.stringify(defaultsDraft) !== JSON.stringify(defaultsFromSections),
    resetDefaults: () => { setDefaultsDraft(defaultsFromSections); setActionError(null); },
    defaultsError: actionError?.scope === "defaults" ? actionError.message : sectionsQuery.error
      ? toErrorMessage(sectionsQuery.error, "Failed to load job defaults.") : null,
    defaultsLoadFailed: sectionsQuery.isError,
    retryDefaults: () => sectionsQuery.refetch(),
    jobError: actionError?.scope === "job" ? actionError.message : null,
    listActionError: actionError?.scope === "list" ? actionError : null,
    defaultsDraft,
    setDefaultsDraft,
    jobDraft,
    setJobDraft,
    editingJobId,
    expandedRunsJobId,
    jobRuns: runsQuery.data ?? [],
    runsLoading: runsQuery.isPending && expandedRunsJobId !== null,
    runsError,
    retryRuns: () => runsQuery.refetch(),
    busyKey,
    handleDefaultsSubmit,
    handleNewJob,
    handleJobSubmit,
    handleEditJob,
    handleCancelEdit,
    handleDeleteJob,
    handleToggleJob,
    handleToggleRuns
  };
}
