CREATE TABLE invitations (
  tenant_id text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  invitation_id text NOT NULL,
  issuer_id text NOT NULL REFERENCES users,
  issuer_version integer NOT NULL,
  email text NOT NULL,
  email_key text GENERATED ALWAYS AS (lower(btrim(email))) STORED,
  display_name text,
  role text NOT NULL CHECK (role IN ('member','admin')),
  destination text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  token_hash text UNIQUE,
  email_id text,
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  accepted_at timestamptz,
  accepted_by text REFERENCES users,
  PRIMARY KEY (tenant_id, invitation_id),
  CHECK ((accepted_by IS NULL) = (accepted_at IS NULL)),
  CHECK (num_nonnulls(token_hash, revoked_at, accepted_at) = 1)
);
CREATE UNIQUE INDEX invitations_open ON invitations (tenant_id, email_key) WHERE token_hash IS NOT NULL;
ALTER TABLE invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON invitations
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

ALTER TABLE email_outbox DROP CONSTRAINT email_outbox_kind_check;
ALTER TABLE email_outbox ADD CONSTRAINT email_outbox_kind_check CHECK (kind IN (
  'password_changed', 'factor_added', 'factor_removed', 'email_changed', 'owner_recovered',
  'admin_password_reset', 'admin_factors_reset', 'tenant_setting_changed',
  'password_reset_link', 'account_setup_link', 'invitation',
  'application_action', 'application_approval_requested'
));
