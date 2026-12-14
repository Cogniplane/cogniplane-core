-- One recovered reply per Pi Durable wake publication. A wake that lost its
-- lease, or a retry after a crash, cannot insert the same reply twice
-- (MessageStore.insertRecoveredWakeReplyInTransaction).
--
-- CREATE INDEX lets reads continue, but INSERT, UPDATE and DELETE on the table
-- wait until this transaction commits. On a large install, build the index
-- first with CREATE UNIQUE INDEX CONCURRENTLY and the same name; IF NOT EXISTS
-- then keeps it. A failed concurrent build leaves an invalid index; this file
-- then stops with an error, because ON CONFLICT cannot use an invalid index.
SET LOCAL statement_timeout = '15min';

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema()
      AND c.relname = 'idx_messages_wake_publish_key'
      AND NOT i.indisvalid
  ) THEN
    RAISE EXCEPTION 'idx_messages_wake_publish_key is invalid. Drop it, then build it again or run this migration.';
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_wake_publish_key
  ON messages (tenant_id, session_id, (detail_json->>'wakePublishKey'))
  WHERE detail_json ? 'wakePublishKey';
