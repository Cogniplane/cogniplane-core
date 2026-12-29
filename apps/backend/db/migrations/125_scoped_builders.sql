-- CSV capabilities depend on the same membership and source as the read grant.
ALTER TABLE dataset_access_grants
  ADD COLUMN can_upload boolean NOT NULL DEFAULT false,
  ADD COLUMN can_build boolean NOT NULL DEFAULT false,
  ADD COLUMN can_submit boolean NOT NULL DEFAULT false,
  ADD CHECK (NOT can_submit OR can_build);

-- Creator is history. Builder and maintainer are separate current assignments.
ALTER TABLE applications
  ADD COLUMN builder_dataset_id text,
  ADD COLUMN builder_user_id text,
  ADD COLUMN responsibility_version integer NOT NULL DEFAULT 1,
  ADD COLUMN offered_to text,
  ADD COLUMN offered_by text,
  ADD COLUMN offered_by_version integer,
  ADD COLUMN offered_to_version integer,
  ADD FOREIGN KEY (tenant_id,builder_dataset_id) REFERENCES datasets(tenant_id,dataset_id),
  ADD FOREIGN KEY (tenant_id,builder_user_id) REFERENCES tenant_memberships(tenant_id,user_id)
    ON DELETE SET NULL (builder_user_id),
  ADD FOREIGN KEY (tenant_id,offered_to) REFERENCES tenant_memberships(tenant_id,user_id)
    ON DELETE SET NULL (offered_to),
  ADD FOREIGN KEY (tenant_id,offered_by) REFERENCES tenant_memberships(tenant_id,user_id)
    ON DELETE SET NULL (offered_by);

CREATE INDEX applications_builder_source ON applications(tenant_id,builder_dataset_id);
CREATE INDEX applications_builder_member ON applications(tenant_id,builder_user_id);
CREATE INDEX applications_offer_target ON applications(tenant_id,offered_to);
CREATE INDEX applications_offer_issuer ON applications(tenant_id,offered_by);

-- A change of responsibility or mandate invalidates an outstanding offer,
-- including a reassignment through the departure workflow. A normal tick
-- advances next_run_at without changing the terms of a handover.
CREATE FUNCTION public.invalidate_maintenance_offer() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF (NEW.maintainer_user_id, NEW.schedule_cron, NEW.schedule_timezone,
      NEW.active_release_id, NEW.mandate_version, NEW.status)
    IS DISTINCT FROM
     (OLD.maintainer_user_id, OLD.schedule_cron, OLD.schedule_timezone,
      OLD.active_release_id, OLD.mandate_version, OLD.status)
    OR NEW.offered_to IS NULL OR NEW.offered_by IS NULL THEN
    NEW.offered_to := NULL;
    NEW.offered_by := NULL;
    NEW.offered_to_version := NULL;
    NEW.offered_by_version := NULL;
  END IF;
  NEW.responsibility_version := OLD.responsibility_version + 1;
  RETURN NEW;
END
$$;
CREATE TRIGGER maintenance_offer_change BEFORE UPDATE OF maintainer_user_id,
  schedule_cron, schedule_timezone, active_release_id, mandate_version, status,
  offered_to, offered_by ON applications
  FOR EACH ROW EXECUTE FUNCTION public.invalidate_maintenance_offer();
