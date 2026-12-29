-- A pending submission survives session and unrelated grant changes.
-- Managers need uninterrupted access to restricted inputs. Builders
-- also need continuous build and submit rights.
ALTER TABLE dataset_access_grants
  ADD COLUMN access_since timestamptz,
  ADD COLUMN submitter_since timestamptz;

CREATE FUNCTION public.track_submission_authority() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  NEW.access_since := CASE
    WHEN TG_OP='UPDATE' THEN COALESCE(OLD.access_since, OLD.updated_at)
    ELSE clock_timestamp() END;
  NEW.submitter_since := CASE
    WHEN NOT (NEW.can_build AND NEW.can_submit) THEN NULL
    WHEN TG_OP='UPDATE' AND OLD.can_build AND OLD.can_submit THEN COALESCE(OLD.submitter_since, OLD.updated_at)
    ELSE clock_timestamp() END;
  RETURN NEW;
END
$$;
CREATE TRIGGER track_submission_authority BEFORE INSERT OR UPDATE ON dataset_access_grants
  FOR EACH ROW EXECUTE FUNCTION public.track_submission_authority();
