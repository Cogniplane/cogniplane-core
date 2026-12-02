-- Validate after migration 099 releases its exclusive lock.
ALTER TABLE artifacts VALIDATE CONSTRAINT artifacts_tag_count_check;
