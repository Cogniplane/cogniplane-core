ALTER TABLE artifacts
  ADD COLUMN tags varchar(40)[] NOT NULL DEFAULT '{}',
  ADD COLUMN description varchar(1000) NOT NULL DEFAULT '',
  ADD CONSTRAINT artifacts_tag_count_check CHECK (cardinality(tags) <= 12) NOT VALID;
