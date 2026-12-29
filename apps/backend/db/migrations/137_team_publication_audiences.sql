-- A new assignment for the same person must never restore an old report grant.
ALTER TABLE team_assignments ADD COLUMN assignment_id uuid NOT NULL DEFAULT gen_random_uuid();
