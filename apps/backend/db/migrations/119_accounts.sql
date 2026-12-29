-- Keep the row, locks, RLS policies, membership and all method foreign keys.
-- Changing the table name preserves the referenced relation on PostgreSQL.
ALTER TABLE local_identities RENAME TO accounts;
ALTER TABLE accounts RENAME CONSTRAINT local_identities_pkey TO accounts_pkey;
ALTER TABLE accounts RENAME CONSTRAINT local_identities_user_id_key TO accounts_user_id_key;
ALTER TABLE accounts RENAME CONSTRAINT local_identities_status_check TO accounts_status_check;
ALTER TABLE accounts RENAME CONSTRAINT local_identities_user_fkey TO accounts_user_fkey;
ALTER TABLE accounts RENAME CONSTRAINT local_identities_tenant_id_fkey TO accounts_tenant_id_fkey;

-- users.email_key also reserves addresses of profiles without accounts.
-- The two foreign keys bind a proof to this user's exact current address
-- and home tenant. Changing or releasing the address must retire its proof.
ALTER TABLE users ADD CONSTRAINT users_claim_key UNIQUE (user_id, email_key);
CREATE TABLE account_email_claims (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  user_id text NOT NULL,
  email_key text NOT NULL UNIQUE,
  proof text NOT NULL DEFAULT 'unverified'
    CHECK (proof IN ('unverified', 'operator_attested', 'mailbox_verified')),
  proved_at timestamptz,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES accounts (tenant_id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, email_key) REFERENCES users (user_id, email_key) ON DELETE CASCADE,
  CHECK ((proof = 'unverified') = (proved_at IS NULL))
);
INSERT INTO account_email_claims (tenant_id, user_id, email_key, claimed_at)
SELECT a.tenant_id, a.user_id, u.email_key, a.created_at
FROM accounts a JOIN users u USING (user_id) WHERE u.email_key IS NOT NULL;

ALTER TABLE account_email_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_email_claims FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON account_email_claims
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

-- Only a link delivered directly to this address can establish mailbox proof.
-- Older setup links remain usable without upgrading the proof. Invalidate
-- pre-upgrade email reset links, which had no verified recipient requirement.
ALTER TABLE auth_action_tokens ADD COLUMN delivered_email_key text;
UPDATE auth_action_tokens t SET used_at = now()
WHERE t.purpose = 'password_reset' AND t.used_at IS NULL
  AND EXISTS (SELECT 1 FROM email_outbox o WHERE o.token_hash = t.token_hash
    AND o.tenant_id = t.tenant_id AND o.user_id = t.user_id);

-- Installation authority is provisioned separately by an operator. No
-- implicit grant to existing owners and no access for either runtime role.
CREATE TABLE installation_assignments (
  account_id text NOT NULL REFERENCES accounts (user_id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role = 'platform_admin'),
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, role)
);

ALTER TABLE installation_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE installation_assignments FORCE ROW LEVEL SECURITY;

ALTER TABLE email_outbox DROP CONSTRAINT email_outbox_kind_check;
ALTER TABLE email_outbox ADD CONSTRAINT email_outbox_kind_check CHECK (kind IN (
  'password_changed', 'factor_added', 'factor_removed', 'email_changed', 'owner_recovered',
  'admin_password_reset', 'admin_factors_reset', 'tenant_setting_changed',
  'password_reset_link', 'account_setup_link',
  'application_action', 'application_approval_requested'
));
