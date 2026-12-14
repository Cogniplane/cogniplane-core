-- What the backend has already shown in `messages` for each Pi Durable session:
-- the newest root entry, the newest failed run the user saw, the model usage
-- already recorded, and the interactive reply that is still open
-- (`apps/backend/src/services/pi-durable/publication.ts`). It changes in the
-- transaction that writes those message rows, so a crash cannot show output
-- twice or lose it. NULL means nothing is recorded yet.

ALTER TABLE public.pi_durable_sessions ADD COLUMN publication jsonb;
