-- Keep the start of each uninterrupted reviewer grant. An upload change
-- must not reset a calculation review or the data owner's cooling period.
ALTER TABLE dataset_access_grants
  ADD COLUMN reviewer_since timestamptz,
  ADD COLUMN owner_since timestamptz;

CREATE FUNCTION public.track_review_authority() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  NEW.reviewer_since := CASE
    WHEN NOT NEW.can_review THEN NULL
    WHEN TG_OP='UPDATE' AND OLD.can_review THEN COALESCE(OLD.reviewer_since, OLD.updated_at)
    ELSE clock_timestamp() END;
  NEW.owner_since := CASE
    WHEN NEW.role<>'data_owner' THEN NULL
    WHEN TG_OP='UPDATE' AND OLD.role='data_owner' THEN COALESCE(OLD.owner_since, OLD.updated_at)
    ELSE clock_timestamp() END;
  RETURN NEW;
END
$$;
CREATE TRIGGER track_review_authority BEFORE INSERT OR UPDATE ON dataset_access_grants
  FOR EACH ROW EXECUTE FUNCTION public.track_review_authority();

-- A failure or different result ends the prior evidence, even if a later
-- rerun produces the original value again.
ALTER TABLE application_test_results ADD COLUMN evidence_epoch integer NOT NULL DEFAULT 0;
ALTER TABLE application_runs ADD COLUMN refresh_retry boolean NOT NULL DEFAULT false;
