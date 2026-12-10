-- Additive native RLS-enforced thread persistence for personal sessions.
--
-- Keeps the legacy `deep_agents` checkpointer schema and its grants intact so
-- existing Deep Agents replicas continue operating normally while personal
-- session state is backfilled and verified. Retirement of `deep_agents.*`
-- belongs in a later release after native cutover, verification, and replica
-- drain.

CREATE TABLE public.agent_threads (
  tenant_id text NOT NULL,
  session_id text NOT NULL,
  todos jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(todos) = 'array'),
  summary text,
  summary_through_seq bigint NOT NULL DEFAULT 0 CHECK (summary_through_seq >= 0),
  next_seq bigint NOT NULL DEFAULT 1 CHECK (next_seq >= 1),
  legacy_checkpoint_id text,
  native_owned boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id),
  CHECK (summary_through_seq < next_seq),
  FOREIGN KEY (tenant_id) REFERENCES public.tenants (tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id) REFERENCES public.sessions (tenant_id, session_id) ON DELETE CASCADE
);

CREATE TABLE public.agent_thread_messages (
  tenant_id text NOT NULL,
  session_id text NOT NULL,
  seq bigint NOT NULL CHECK (seq > 0),
  role text NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
  content jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id, seq),
  FOREIGN KEY (tenant_id) REFERENCES public.tenants (tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id) REFERENCES public.sessions (tenant_id, session_id) ON DELETE CASCADE
);

CREATE TABLE public.agent_thread_files (
  tenant_id text NOT NULL,
  session_id text NOT NULL,
  path text NOT NULL CHECK (octet_length(path) BETWEEN 1 AND 1024),
  content bytea NOT NULL,
  mime_type text NOT NULL DEFAULT 'text/plain',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id, path),
  FOREIGN KEY (tenant_id) REFERENCES public.tenants (tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id) REFERENCES public.sessions (tenant_id, session_id) ON DELETE CASCADE
);

ALTER TABLE public.agent_threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_threads FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.agent_threads
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

ALTER TABLE public.agent_thread_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_thread_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.agent_thread_messages
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

ALTER TABLE public.agent_thread_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_thread_files FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.agent_thread_files
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
