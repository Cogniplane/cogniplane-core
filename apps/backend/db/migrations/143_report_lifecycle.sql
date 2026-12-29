-- Delivery belongs to the application and survives publication and release changes.
ALTER TABLE applications
  ADD COLUMN report_state text NOT NULL DEFAULT 'active' CHECK (report_state IN ('active','paused','retired')),
  ADD COLUMN report_version integer NOT NULL DEFAULT 0,
  ADD COLUMN report_resumed_at timestamptz,
  ADD COLUMN successor_id text,
  ADD CHECK (successor_id IS NULL OR (report_state='retired' AND successor_id<>application_id)),
  ADD FOREIGN KEY (tenant_id,successor_id) REFERENCES applications(tenant_id,application_id);

-- A validation run stays internal across a pause/resume cycle, even on retry.
ALTER TABLE application_runs ADD COLUMN report_held boolean NOT NULL DEFAULT false;

CREATE TABLE application_report_events (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  application_id text NOT NULL,
  version integer NOT NULL CHECK (version>0),
  action text NOT NULL CHECK (action IN ('pause','resume','retire','replace')),
  contract_id text NOT NULL,
  successor_id text,
  actor_user_id text NOT NULL REFERENCES users(user_id),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 1000),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,application_id,version),
  FOREIGN KEY (tenant_id,application_id) REFERENCES applications(tenant_id,application_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,contract_id) REFERENCES application_publication_contracts(tenant_id,contract_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,successor_id) REFERENCES applications(tenant_id,application_id),
  CHECK ((action='replace')=(successor_id IS NOT NULL))
);
ALTER TABLE application_report_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE application_report_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON application_report_events
  USING (tenant_id=current_setting('app.current_tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.current_tenant_id',true));
