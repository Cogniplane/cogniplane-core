-- One recovered reply per Pi Durable wake publication. A wake that lost its
-- lease, or a retry after a crash, cannot insert the same reply twice
-- (MessageStore.insertRecoveredWakeReplyInTransaction).
--
-- CREATE INDEX lets reads continue, but INSERT, UPDATE and DELETE on the table
-- wait until this transaction commits. On a large install, build the index
-- first with CREATE UNIQUE INDEX CONCURRENTLY and the same name; IF NOT EXISTS
-- then keeps it.
SET LOCAL statement_timeout = '15min';

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_wake_publish_key
  ON messages (tenant_id, session_id, (detail_json->>'wakePublishKey'))
  WHERE detail_json ? 'wakePublishKey';
