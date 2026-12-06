-- Session index and stored file activity for the project list
-- (`ProjectStore.list`, services/project-store.ts).
--
-- The list sorts projects by their last activity: the project row, its newest
-- session change and its newest file. Before migrations 104 and 105, each
-- request read every session and every file of every readable project to
-- find the newest ones. Measured plans: docs/architecture/data.md#project-list.
--
-- sessions_project_updated_idx: the newest session change of a project is
-- the last index entry of the project.
--
-- The UPDATE copies the time of the newest file of each project into
-- projects.artifact_activity_at (migration 104 added the column). An older
-- backend that still runs after this migration does not set it: after the
-- last older backend stops, run
-- apps/backend/db/deferred/project-artifact-activity.sql.
--
-- Locks. CREATE INDEX lets reads continue, but INSERT, UPDATE and DELETE on
-- sessions wait until this transaction commits: users cannot start or rename
-- sessions during the migration. The index comes first, so the UPDATE takes
-- its row locks only at the end. Reads of `projects` continue. The UPDATE
-- locks the project rows that have files in their sessions until the commit:
-- uploads and project changes in those projects wait. The migration runner
-- sets no statement timeout. This file sets 15 minutes for its own
-- transaction on purpose: it is the longest time that it can block these
-- writes. A migration that needs more fails and changes nothing. The
-- runner's 10-second lock_timeout still applies. On a large install, build
-- the index first with CREATE INDEX CONCURRENTLY and the same name. IF NOT
-- EXISTS then keeps it, and the check below refuses an index that is not
-- valid or has another definition.
SET LOCAL statement_timeout = '15min';

CREATE INDEX IF NOT EXISTS sessions_project_updated_idx
  ON sessions (tenant_id, project_id, updated_at) WHERE project_id IS NOT NULL;

-- IF NOT EXISTS also keeps an index that a failed CREATE INDEX CONCURRENTLY
-- left invalid, and an index of the same name with other columns or another
-- predicate. Stop instead, so that the list does not go back to reading all
-- sessions of each project.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_index ix
    JOIN pg_class i ON i.oid = ix.indexrelid
    JOIN pg_am am ON am.oid = i.relam
    WHERE i.relname = 'sessions_project_updated_idx'
      AND i.relnamespace = 'public'::regnamespace
      AND ix.indrelid = 'public.sessions'::regclass
      AND am.amname = 'btree'
      AND NOT ix.indisunique
      AND ix.indisvalid AND ix.indisready AND ix.indislive
      AND ix.indnatts = ix.indnkeyatts
      AND ARRAY['tenant_id', 'project_id', 'updated_at'] = ARRAY(
        SELECT a.attname::text
        FROM unnest(ix.indkey::int2[]) WITH ORDINALITY AS key(attnum, position)
        JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = key.attnum
        ORDER BY key.position
      )
      AND pg_get_expr(ix.indpred, ix.indrelid) IS NOT DISTINCT FROM '(project_id IS NOT NULL)'
  ) THEN
    RAISE EXCEPTION 'Index sessions_project_updated_idx is not valid or has another definition. Drop it, then run the migration again.';
  END IF;
END
$$;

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
