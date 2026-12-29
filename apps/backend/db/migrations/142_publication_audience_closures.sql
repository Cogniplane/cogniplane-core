-- Closing a rule must survive the loss of its last reader. Keep the
-- decision separate from the remaining seats, which can only shrink.
CREATE TABLE application_audience_closures (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  contract_id text NOT NULL,
  through_revision integer NOT NULL CHECK (through_revision > 0),
  closed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_user_id text NOT NULL REFERENCES users(user_id),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 1000),
  PRIMARY KEY (tenant_id, contract_id),
  FOREIGN KEY (tenant_id, contract_id)
    REFERENCES application_publication_contracts(tenant_id, contract_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX team_assignment_identity ON team_assignments (tenant_id, assignment_id);
CREATE TABLE application_closed_audience_seats (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  contract_id text NOT NULL,
  assignment_id uuid NOT NULL,
  report_epoch integer NOT NULL,
  PRIMARY KEY (tenant_id, contract_id, assignment_id),
  FOREIGN KEY (tenant_id, contract_id)
    REFERENCES application_audience_closures(tenant_id, contract_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, assignment_id)
    REFERENCES team_assignments(tenant_id, assignment_id) ON DELETE CASCADE
);
CREATE INDEX closed_audience_assignment ON application_closed_audience_seats(tenant_id, assignment_id);

ALTER TABLE application_audience_closures ENABLE ROW LEVEL SECURITY;
ALTER TABLE application_audience_closures FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON application_audience_closures
  USING (tenant_id=current_setting('app.current_tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.current_tenant_id',true));
ALTER TABLE application_closed_audience_seats ENABLE ROW LEVEL SECURITY;
ALTER TABLE application_closed_audience_seats FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON application_closed_audience_seats
  USING (tenant_id=current_setting('app.current_tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.current_tenant_id',true));
