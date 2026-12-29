-- The grant is scoped to one CSV. Replacing it invalidates earlier reviews.
ALTER TABLE dataset_access_grants ADD COLUMN can_review boolean NOT NULL DEFAULT false;

-- Even if a rollback returns to the same release, the previous approval
-- must not authorize a new distribution period.
ALTER TABLE applications ADD COLUMN publication_epoch integer NOT NULL DEFAULT 0;
CREATE FUNCTION public.advance_publication_epoch() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  NEW.publication_epoch := OLD.publication_epoch + 1;
  RETURN NEW;
END
$$;
CREATE TRIGGER advance_publication_epoch BEFORE UPDATE OF active_release_id,mandate_version,status,schedule_cron,schedule_timezone
  ON applications FOR EACH ROW WHEN (
    (OLD.active_release_id,OLD.mandate_version,OLD.status,OLD.schedule_cron,OLD.schedule_timezone)
    IS DISTINCT FROM
    (NEW.active_release_id,NEW.mandate_version,NEW.status,NEW.schedule_cron,NEW.schedule_timezone)
  ) EXECUTE FUNCTION public.advance_publication_epoch();

CREATE TABLE application_publication_contracts (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  application_id text NOT NULL,
  release_id text NOT NULL,
  contract_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  submitted_by_user_id text NOT NULL REFERENCES users(user_id),
  terms jsonb NOT NULL,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,contract_id),
  UNIQUE (tenant_id,application_id,revision),
  FOREIGN KEY (tenant_id,application_id,release_id)
    REFERENCES application_releases(tenant_id,application_id,release_id) ON DELETE CASCADE
);

CREATE TABLE application_publication_decisions (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  contract_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('calculation','audience','solo')),
  outcome text NOT NULL CHECK (outcome IN ('approve','request_changes')),
  actor_user_id text NOT NULL REFERENCES users(user_id),
  actor_name text NOT NULL,
  authority_version text NOT NULL,
  proof text NOT NULL CHECK (proof IN ('step_up','strong','development')),
  reason text NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,contract_id,kind),
  UNIQUE (tenant_id,contract_id,actor_user_id),
  FOREIGN KEY (tenant_id,contract_id)
    REFERENCES application_publication_contracts(tenant_id,contract_id) ON DELETE CASCADE
);

ALTER TABLE application_publication_contracts ENABLE ROW LEVEL SECURITY;
ALTER TABLE application_publication_contracts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON application_publication_contracts
  USING (tenant_id=current_setting('app.current_tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.current_tenant_id',true));
ALTER TABLE application_publication_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE application_publication_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON application_publication_decisions
  USING (tenant_id=current_setting('app.current_tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.current_tenant_id',true));
