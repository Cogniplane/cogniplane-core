-- End existing password-only sessions when upgrading a legacy optional tenant.
-- Accounts already in mandatory enrollment have no such session.
UPDATE accounts a SET security_version=security_version+1, updated_at=now()
 FROM tenant_memberships m JOIN tenants t USING (tenant_id)
 WHERE m.tenant_id=a.tenant_id AND m.user_id=a.user_id AND m.role IN ('owner','admin')
   AND t.mfa_policy='optional' AND a.status='active' AND NOT a.mfa_enrollment_required
   AND NOT EXISTS (SELECT FROM user_totp_factors f WHERE f.tenant_id=a.tenant_id AND f.user_id=a.user_id AND f.confirmed_at IS NOT NULL)
   AND NOT EXISTS (SELECT FROM user_passkeys p WHERE p.tenant_id=a.tenant_id AND p.user_id=a.user_id);

ALTER TABLE email_outbox DROP CONSTRAINT email_outbox_kind_check;
ALTER TABLE email_outbox ADD CONSTRAINT email_outbox_kind_check CHECK (kind IN (
  'password_changed', 'factor_added', 'factor_removed', 'email_changed', 'owner_recovered',
  'admin_password_reset', 'admin_factors_reset', 'tenant_setting_changed',
  'password_reset_link', 'account_setup_link', 'invitation', 'test_email',
  'application_action', 'application_approval_requested'
));
