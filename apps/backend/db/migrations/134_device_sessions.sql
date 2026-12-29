CREATE TABLE device_sessions (
  tenant_id text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  user_id text NOT NULL,
  device_id text NOT NULL,
  family_id text NOT NULL,
  security_version integer NOT NULL,
  browser text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,device_id),
  UNIQUE (tenant_id,family_id),
  FOREIGN KEY (tenant_id,user_id) REFERENCES tenant_memberships ON DELETE CASCADE
);
CREATE INDEX device_history ON device_sessions(tenant_id,user_id,started_at DESC);
ALTER TABLE device_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON device_sessions
  USING (tenant_id=current_setting('app.current_tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.current_tenant_id',true));

ALTER TABLE accounts ADD COLUMN email_login_code boolean NOT NULL DEFAULT false;
ALTER TABLE email_outbox DROP CONSTRAINT email_outbox_kind_check;
ALTER TABLE email_outbox ADD CONSTRAINT email_outbox_kind_check CHECK (kind IN (
  'password_changed', 'factor_added', 'factor_removed', 'email_changed', 'owner_recovered',
  'admin_password_reset', 'admin_factors_reset', 'tenant_setting_changed',
  'password_reset_link', 'account_setup_link', 'invitation', 'test_email','login_code',
  'application_action', 'application_approval_requested'
));
