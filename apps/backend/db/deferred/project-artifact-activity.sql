-- Run once, after every backend runs the release with migrations 104 and 105
-- (projects.artifact_activity_at). Run it with psql and the migration
-- credential. See docs/operations.md#upgrade. It is safe to run again.
--
-- Migration 105 copies the time of the newest file of each project into
-- projects.artifact_activity_at. During a rolling upgrade, a backend of the
-- earlier release adds files and does not set the value, so the project list
-- can show those projects lower than their activity. This file repeats the
-- copy. It only moves a value forward.
--
-- It reads all files of project sessions once, and locks the project rows
-- that it changes until it commits. A file upload in such a project waits for
-- the commit. A lock wait of more than 5 seconds rolls the file back with no
-- change; run it again. Run it when traffic is low.
BEGIN;
SET LOCAL lock_timeout = '5s';
UPDATE projects p SET artifact_activity_at = latest.created_at
FROM (
  SELECT s.tenant_id, s.project_id, MAX(a.created_at) AS created_at
  FROM artifacts a
  JOIN sessions s ON s.tenant_id = a.tenant_id AND s.session_id = a.session_id
  WHERE s.project_id IS NOT NULL
  GROUP BY s.tenant_id, s.project_id
) latest
WHERE p.tenant_id = latest.tenant_id AND p.project_id = latest.project_id
  AND (p.artifact_activity_at IS NULL OR p.artifact_activity_at < latest.created_at);
COMMIT;
