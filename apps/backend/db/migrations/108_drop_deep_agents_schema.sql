-- Clean cutover off LangGraph PostgresSaver (`deep_agents` schema) to Pi Durable
-- RLS-scoped storage in `public.pi_durable_*` (migration 107).
DROP SCHEMA IF EXISTS deep_agents CASCADE;
