-- Hardens Pi Durable wake scheduling against security revocation / cancellation
-- recovery, non-atomic wake metadata, missing model identity, and retry starvation.

ALTER TABLE public.pi_durable_sessions
  ADD COLUMN wake_execution_id text,
  ADD COLUMN wake_owner_security_version integer,
  ADD COLUMN wake_model_id text,
  ADD COLUMN wake_failure_count integer NOT NULL DEFAULT 0 CHECK (wake_failure_count >= 0),
  ADD COLUMN wake_retry_after timestamptz;

DROP INDEX IF EXISTS public.pi_durable_sessions_due_wake_idx;
CREATE INDEX pi_durable_sessions_due_wake_idx
  ON public.pi_durable_sessions (wake_retry_after NULLS FIRST, wake_at NULLS FIRST, tenant_id, session_id)
  WHERE wake_active = true OR wake_at IS NOT NULL;
