-- Indexes for the admin session list and the admin session message pages
-- (routes/admin/admin-session-routes.ts, admin-session-timeline.ts).
--
-- messages_session_timeline_idx: the list reads the newest message time of
-- each session from the last index entry of the session, without the table
-- rows. The message pages read one session in (created_at, id) order from it.
--
-- messages_session_error_idx: the `status` and `alert=errored` filters of the
-- list ask whether a session has a failed message. The index holds only the
-- failed messages, so it stays small.
--
-- Without them the list read and sorted all messages of the tenant for each
-- page. Measured plans: docs/architecture/data.md#admin-session-queries.
--
-- CREATE INDEX lets reads continue, but INSERT, UPDATE and DELETE on messages
-- wait until this transaction commits: turns cannot write messages during the
-- build. The migration runner sets no statement timeout. This file sets 15
-- minutes for its own transaction on purpose: it is the longest time that the
-- build can block message writes. A build that needs more fails and changes
-- nothing. The runner's 10-second lock_timeout still applies. On a large
-- install, build these indexes first with CREATE INDEX CONCURRENTLY and the
-- same names. IF NOT EXISTS then keeps them, and the check at the end refuses
-- an index that is not valid or has another definition.
SET LOCAL statement_timeout = '15min';

CREATE INDEX IF NOT EXISTS messages_session_timeline_idx
  ON messages (tenant_id, session_id, created_at, id);

CREATE INDEX IF NOT EXISTS messages_session_error_idx
  ON messages (tenant_id, session_id) WHERE status IN ('failed', 'error');

-- IF NOT EXISTS also keeps an index that a failed CREATE INDEX CONCURRENTLY
-- left invalid, and an index of the same name with other columns or another
-- predicate. Stop instead, so that the list does not go back to the
-- tenant-wide read.
DO $$
DECLARE
  wrong text;
BEGIN
  SELECT string_agg(expected.index_name, ', ' ORDER BY expected.index_name) INTO wrong
  FROM (VALUES
    ('messages_session_timeline_idx', ARRAY['tenant_id', 'session_id', 'created_at', 'id'], NULL),
    ('messages_session_error_idx', ARRAY['tenant_id', 'session_id'],
      '(status = ANY (ARRAY[''failed''::text, ''error''::text]))')
  ) AS expected(index_name, column_names, predicate)
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_index ix
    JOIN pg_class i ON i.oid = ix.indexrelid
    JOIN pg_am am ON am.oid = i.relam
    WHERE i.relname = expected.index_name
      AND i.relnamespace = 'public'::regnamespace
      AND ix.indrelid = 'public.messages'::regclass
      AND am.amname = 'btree'
      AND NOT ix.indisunique
      AND ix.indisvalid AND ix.indisready AND ix.indislive
      AND ix.indnatts = ix.indnkeyatts
      AND expected.column_names = ARRAY(
        SELECT a.attname::text
        FROM unnest(ix.indkey::int2[]) WITH ORDINALITY AS key(attnum, position)
        JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = key.attnum
        ORDER BY key.position
      )
      -- An index with another predicate can be unusable for the list filters.
      AND pg_get_expr(ix.indpred, ix.indrelid) IS NOT DISTINCT FROM expected.predicate
  );
  IF wrong IS NOT NULL THEN
    RAISE EXCEPTION 'Index % is not valid or has another definition. Drop it, then run the migration again.', wrong;
  END IF;
END
$$;
