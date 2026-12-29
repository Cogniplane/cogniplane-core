-- A team can shrink after approval. Keep the exact recipients for withdrawal
-- and audit. Named editions already have a fixed list in the signed contract.
ALTER TABLE application_publications ADD COLUMN team_reader_ids text[]
  CHECK (team_reader_ids IS NULL OR cardinality(team_reader_ids) BETWEEN 1 AND 100);
