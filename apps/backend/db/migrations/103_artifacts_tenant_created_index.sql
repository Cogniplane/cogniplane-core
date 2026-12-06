-- Index for the admin file index (ArtifactStore.listForAdmin): the files of a
-- tenant, newest first, in keyset pages. idx_artifacts_user_created serves the
-- member browser only, because user_id comes before created_at there. The
-- index is partial like that one: the lists show no deleted file.
--
-- CREATE INDEX lets reads continue, but INSERT, UPDATE and DELETE on the table
-- wait until this transaction commits. On a large install, build the index
-- first with CREATE INDEX CONCURRENTLY and the same name; IF NOT EXISTS then
-- keeps it.
SET LOCAL statement_timeout = '15min';

CREATE INDEX IF NOT EXISTS idx_artifacts_tenant_created
  ON artifacts (tenant_id, created_at DESC, id DESC) WHERE status <> 'deleted';
