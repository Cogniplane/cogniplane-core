-- A suspension ends named grants even when the same membership survives.
ALTER TABLE accounts ADD COLUMN audience_epoch integer NOT NULL DEFAULT 0;
CREATE FUNCTION public.advance_audience_epoch() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  NEW.audience_epoch := OLD.audience_epoch + 1;
  RETURN NEW;
END
$$;
CREATE TRIGGER advance_audience_epoch BEFORE UPDATE OF status ON accounts
  FOR EACH ROW WHEN (OLD.status='active' AND NEW.status<>'active')
  EXECUTE FUNCTION public.advance_audience_epoch();

ALTER TABLE application_runs ADD COLUMN publication_contract_id text,
  ADD FOREIGN KEY (tenant_id,publication_contract_id)
    REFERENCES application_publication_contracts(tenant_id,contract_id);

-- The output and contract retain the run, release, decisions and audience.
-- A snapshot file may expire independently of this one-row projection.
CREATE TABLE application_publications (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  publication_id text NOT NULL,
  application_id text NOT NULL,
  contract_id text NOT NULL,
  run_id text NOT NULL,
  output_id text NOT NULL,
  dataset_id text NOT NULL,
  snapshot_id text NOT NULL,
  snapshot_version integer NOT NULL,
  source_verified_at timestamptz NOT NULL,
  reference_time timestamptz NOT NULL,
  executed_at timestamptz NOT NULL,
  published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  fields jsonb NOT NULL CHECK (jsonb_typeof(fields)='array'),
  PRIMARY KEY (tenant_id,publication_id),
  UNIQUE (tenant_id,run_id),
  UNIQUE (tenant_id,output_id),
  FOREIGN KEY (tenant_id,contract_id) REFERENCES application_publication_contracts(tenant_id,contract_id),
  FOREIGN KEY (tenant_id,output_id) REFERENCES application_run_outputs(tenant_id,output_id)
);
CREATE INDEX publication_history ON application_publications(tenant_id,application_id,reference_time DESC,published_at DESC);
CREATE INDEX publication_lineage ON application_publications(tenant_id,dataset_id,snapshot_version);

CREATE TABLE application_publication_withdrawals (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  withdrawal_id text NOT NULL,
  dataset_id text NOT NULL,
  publication_id text,
  through_version integer,
  actor_user_id text NOT NULL REFERENCES users(user_id),
  reason text NOT NULL,
  impact jsonb NOT NULL,
  withdrawn_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,withdrawal_id),
  CHECK ((publication_id IS NULL) <> (through_version IS NULL)),
  FOREIGN KEY (tenant_id,publication_id) REFERENCES application_publications(tenant_id,publication_id)
);
CREATE INDEX withdrawal_scope ON application_publication_withdrawals(tenant_id,dataset_id,through_version);
CREATE UNIQUE INDEX withdrawn_publication ON application_publication_withdrawals(tenant_id,publication_id);

ALTER TABLE application_publications ENABLE ROW LEVEL SECURITY;
ALTER TABLE application_publications FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON application_publications
  USING (tenant_id=current_setting('app.current_tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.current_tenant_id',true));
ALTER TABLE application_publication_withdrawals ENABLE ROW LEVEL SECURITY;
ALTER TABLE application_publication_withdrawals FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON application_publication_withdrawals
  USING (tenant_id=current_setting('app.current_tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.current_tenant_id',true));
