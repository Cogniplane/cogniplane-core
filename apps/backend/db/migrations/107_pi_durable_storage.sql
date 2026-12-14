-- Multi-tenant, RLS-enforced PostgreSQL persistence for @earendil-works/pi-durable.
--
-- Scoped per (tenant_id, session_id) so each active Cogniplane session maps to
-- one single-writer Pi Durable Harness, fenced on every commit by
-- `lockExecutionForCheckpointWrite` on the shared `app_user` pool.
--
-- `record` and `content` columns store raw JSON text (not `jsonb`) so arbitrary
-- UTF-8 payloads round-trip identically under Pi Durable's storage conformance
-- contract (including NUL escapes and Chord delta replay). Every queryable
-- attribute is extracted into typed, indexed columns.

CREATE TABLE public.pi_durable_sessions (
  tenant_id text NOT NULL,
  session_id text NOT NULL,
  next_id bigint NOT NULL DEFAULT 2 CHECK (next_id >= 2),
  next_seq bigint NOT NULL DEFAULT 1 CHECK (next_seq >= 1),
  wake_active boolean NOT NULL DEFAULT false,
  wake_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id),
  FOREIGN KEY (tenant_id) REFERENCES public.tenants (tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id) REFERENCES public.sessions (tenant_id, session_id) ON DELETE CASCADE
);

CREATE INDEX pi_durable_sessions_due_wake_idx
  ON public.pi_durable_sessions (wake_at, tenant_id, session_id)
  WHERE wake_active = true OR wake_at IS NOT NULL;

CREATE TABLE public.pi_durable_record_ids (
  tenant_id text NOT NULL,
  session_id text NOT NULL,
  id bigint NOT NULL,
  record_type text NOT NULL CHECK (record_type IN ('conversation', 'entry', 'task', 'submission', 'document')),
  PRIMARY KEY (tenant_id, session_id, id),
  FOREIGN KEY (tenant_id) REFERENCES public.tenants (tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id) REFERENCES public.pi_durable_sessions (tenant_id, session_id) ON DELETE CASCADE
);

CREATE TABLE public.pi_durable_conversations (
  tenant_id text NOT NULL,
  session_id text NOT NULL,
  id bigint NOT NULL,
  owner_conversation_id bigint,
  owner_task_id bigint,
  record text NOT NULL,
  PRIMARY KEY (tenant_id, session_id, id),
  FOREIGN KEY (tenant_id) REFERENCES public.tenants (tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id) REFERENCES public.pi_durable_sessions (tenant_id, session_id) ON DELETE CASCADE
);

CREATE INDEX pi_durable_conversations_owner_conv_idx
  ON public.pi_durable_conversations (tenant_id, session_id, owner_conversation_id, id);
CREATE INDEX pi_durable_conversations_owner_task_idx
  ON public.pi_durable_conversations (tenant_id, session_id, owner_task_id, id);

CREATE TABLE public.pi_durable_entries (
  tenant_id text NOT NULL,
  session_id text NOT NULL,
  id bigint NOT NULL,
  conversation_id bigint NOT NULL,
  head bigint,
  commit_seq bigint NOT NULL,
  record text NOT NULL,
  PRIMARY KEY (tenant_id, session_id, id),
  FOREIGN KEY (tenant_id) REFERENCES public.tenants (tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id) REFERENCES public.pi_durable_sessions (tenant_id, session_id) ON DELETE CASCADE
);

CREATE INDEX pi_durable_entries_conv_idx
  ON public.pi_durable_entries (tenant_id, session_id, conversation_id, id DESC);
CREATE INDEX pi_durable_entries_heads_idx
  ON public.pi_durable_entries (tenant_id, session_id, conversation_id, id DESC)
  WHERE head IS NOT NULL;

CREATE TABLE public.pi_durable_tasks (
  tenant_id text NOT NULL,
  session_id text NOT NULL,
  id bigint NOT NULL,
  conversation_id bigint NOT NULL,
  kind text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'running', 'waiting', 'sleeping', 'completing', 'terminal')),
  abort_requested boolean NOT NULL DEFAULT false,
  background boolean NOT NULL DEFAULT false,
  record text NOT NULL,
  PRIMARY KEY (tenant_id, session_id, id),
  FOREIGN KEY (tenant_id) REFERENCES public.tenants (tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id) REFERENCES public.pi_durable_sessions (tenant_id, session_id) ON DELETE CASCADE
);

CREATE INDEX pi_durable_tasks_status_idx
  ON public.pi_durable_tasks (tenant_id, session_id, status, id);
CREATE INDEX pi_durable_tasks_conv_idx
  ON public.pi_durable_tasks (tenant_id, session_id, conversation_id, id);
CREATE INDEX pi_durable_tasks_kind_idx
  ON public.pi_durable_tasks (tenant_id, session_id, kind, id);
CREATE INDEX pi_durable_tasks_abort_idx
  ON public.pi_durable_tasks (tenant_id, session_id, abort_requested, id)
  WHERE abort_requested = true;
CREATE INDEX pi_durable_tasks_background_idx
  ON public.pi_durable_tasks (tenant_id, session_id, background, id);

CREATE TABLE public.pi_durable_submissions (
  tenant_id text NOT NULL,
  session_id text NOT NULL,
  id bigint NOT NULL,
  conversation_id bigint NOT NULL,
  request_id text,
  status text NOT NULL CHECK (status IN ('queued', 'placed', 'done', 'unanswered')),
  record text NOT NULL,
  PRIMARY KEY (tenant_id, session_id, id),
  FOREIGN KEY (tenant_id) REFERENCES public.tenants (tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id) REFERENCES public.pi_durable_sessions (tenant_id, session_id) ON DELETE CASCADE
);

CREATE INDEX pi_durable_submissions_request_idx
  ON public.pi_durable_submissions (tenant_id, session_id, conversation_id, request_id)
  WHERE request_id IS NOT NULL;
CREATE INDEX pi_durable_submissions_conv_idx
  ON public.pi_durable_submissions (tenant_id, session_id, conversation_id, id);
CREATE INDEX pi_durable_submissions_status_idx
  ON public.pi_durable_submissions (tenant_id, session_id, status, id);

CREATE TABLE public.pi_durable_documents (
  tenant_id text NOT NULL,
  session_id text NOT NULL,
  id bigint NOT NULL,
  kind text NOT NULL,
  family boolean NOT NULL,
  key_value text NOT NULL,
  scope_kind text NOT NULL CHECK (scope_kind IN ('session', 'conversation', 'task')),
  owner_id bigint NOT NULL,
  created_at bigint NOT NULL,
  retired_at bigint,
  record text NOT NULL,
  PRIMARY KEY (tenant_id, session_id, id),
  FOREIGN KEY (tenant_id) REFERENCES public.tenants (tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id) REFERENCES public.pi_durable_sessions (tenant_id, session_id) ON DELETE CASCADE
);

CREATE INDEX pi_durable_documents_address_idx
  ON public.pi_durable_documents (tenant_id, session_id, kind, scope_kind, owner_id, family, key_value, created_at DESC, retired_at);
CREATE INDEX pi_durable_documents_scope_idx
  ON public.pi_durable_documents (tenant_id, session_id, scope_kind, owner_id, id);
CREATE INDEX pi_durable_documents_scope_kind_idx
  ON public.pi_durable_documents (tenant_id, session_id, scope_kind, owner_id, kind, id);

CREATE TABLE public.pi_durable_document_revisions (
  tenant_id text NOT NULL,
  session_id text NOT NULL,
  document_id bigint NOT NULL,
  seq bigint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('base', 'delta')),
  version integer NOT NULL,
  content text NOT NULL,
  PRIMARY KEY (tenant_id, session_id, document_id, seq),
  FOREIGN KEY (tenant_id) REFERENCES public.tenants (tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id, document_id)
    REFERENCES public.pi_durable_documents (tenant_id, session_id, id) ON DELETE CASCADE
);

CREATE INDEX pi_durable_document_revisions_kind_idx
  ON public.pi_durable_document_revisions (tenant_id, session_id, document_id, kind, seq DESC);

ALTER TABLE public.pi_durable_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pi_durable_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.pi_durable_sessions
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

ALTER TABLE public.pi_durable_record_ids ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pi_durable_record_ids FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.pi_durable_record_ids
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

ALTER TABLE public.pi_durable_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pi_durable_conversations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.pi_durable_conversations
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

ALTER TABLE public.pi_durable_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pi_durable_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.pi_durable_entries
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

ALTER TABLE public.pi_durable_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pi_durable_tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.pi_durable_tasks
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

ALTER TABLE public.pi_durable_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pi_durable_submissions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.pi_durable_submissions
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

ALTER TABLE public.pi_durable_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pi_durable_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.pi_durable_documents
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

ALTER TABLE public.pi_durable_document_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pi_durable_document_revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.pi_durable_document_revisions
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
