-- Project schedules (docs/architecture/runtime.md#project-schedules).
--
-- project_id binds a scheduled job to a project. NULL is a personal job, as
-- before. Each run of a project job creates a chat in the project, under the
-- identity and the current project access of the member who created the job
-- (scheduled_jobs.user_id). The job keeps its project: no code changes
-- project_id after the insert (UserSettingsStore.createScheduledJob).
--
-- The foreign key has the tenant in it, so a job cannot name a project of
-- another tenant. No route deletes a project. Tenant deletion removes the
-- jobs and the projects with the tenant row (TenantDeletionService; the test
-- is in project-scheduled-jobs.integration.test.ts).
--
-- paused_reason gets two values. The scheduler pauses a project job when a
-- run finds that its creator has no editor access to the project
-- ('project_access') or that the project is archived ('project_archived').
-- The creator turns the job on again with a save, which checks the access
-- again (UserSettingsStore.pauseJobForProject, updateScheduledJob).
--
-- Locks. ADD COLUMN with no default and the constraint changes take a short
-- ACCESS EXCLUSIVE lock on scheduled_jobs. ADD FOREIGN KEY also takes SHARE
-- ROW EXCLUSIVE on projects: project writes wait until this transaction
-- commits. Every row has a NULL project_id, so the foreign key check reads
-- scheduled_jobs once and finds nothing to compare. The new CHECK reads the
-- table once. scheduled_jobs is small.
--
-- Older backends. A backend of an earlier release does not read project_id.
-- Its scheduler would run a project job as a personal job of its creator. So
-- create project jobs only after every backend runs this release
-- (docs/operations.md#upgrade-to-project-schedules).
ALTER TABLE scheduled_jobs
  ADD COLUMN IF NOT EXISTS project_id text;

ALTER TABLE scheduled_jobs
  DROP CONSTRAINT IF EXISTS scheduled_jobs_project_fk;
ALTER TABLE scheduled_jobs
  ADD CONSTRAINT scheduled_jobs_project_fk
    FOREIGN KEY (tenant_id, project_id) REFERENCES projects (tenant_id, project_id);

-- The list of a project's jobs and the foreign key check of a project delete.
CREATE INDEX IF NOT EXISTS scheduled_jobs_project_idx
  ON scheduled_jobs (tenant_id, project_id) WHERE project_id IS NOT NULL;

ALTER TABLE scheduled_jobs
  DROP CONSTRAINT IF EXISTS scheduled_jobs_paused_reason_check;
ALTER TABLE scheduled_jobs
  ADD CONSTRAINT scheduled_jobs_paused_reason_check
    CHECK (paused_reason IN ('security_change', 'project_access', 'project_archived'));
