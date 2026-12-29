-- Keep the original audience for missed refreshes. A run that lost
-- publication eligibility at claim stays internal on every lease retry.
ALTER TABLE application_runs ADD COLUMN publication_blocked boolean NOT NULL DEFAULT false;
