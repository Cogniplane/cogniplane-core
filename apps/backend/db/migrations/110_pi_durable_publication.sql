-- What the backend has already shown in `messages` for each Pi Durable session:
-- the newest root entry, the newest failed run the user saw, the model usage
-- already recorded, and the interactive reply that is still open
-- (`apps/backend/src/services/pi-durable/publication.ts`). It changes in the
-- transaction that writes those message rows, so a crash cannot show output
-- twice or lose it. NULL means nothing is recorded yet.
--
-- Sessions that exist before this migration showed their Pi output and
-- recorded their usage without this column. The UPDATE marks them, so their
-- first publication starts at what Pi holds then and does not show their
-- history again or count their usage twice (`EXISTING_SESSION_BASELINE`).

ALTER TABLE public.pi_durable_sessions ADD COLUMN publication jsonb;

UPDATE public.pi_durable_sessions SET publication = '{"baseline": "existing"}'::jsonb;
