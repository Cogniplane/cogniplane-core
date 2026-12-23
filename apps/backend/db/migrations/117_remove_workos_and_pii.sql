-- Accounts of this application are the only sign-in, and the application
-- detects no PII. This migration removes the columns and tables of WorkOS
-- sign-in and of PII protection.
--
-- It changes the schema only and converts no data: v2 starts with an empty
-- database. See docs/operations.md#start-v2-with-an-empty-database.

-- 1. Sign-in.
ALTER TABLE local_identities
  DROP CONSTRAINT local_identities_user_fkey,
  DROP COLUMN auth_source,
  ADD CONSTRAINT local_identities_user_fkey FOREIGN KEY (user_id)
    REFERENCES users (user_id) ON DELETE CASCADE;

DROP TABLE tenant_member_removals;

ALTER TABLE tenant_memberships
  DROP CONSTRAINT tenant_memberships_user_auth_source_fkey,
  DROP CONSTRAINT tenant_memberships_local_identity_fkey,
  DROP COLUMN local_tenant_id,
  DROP COLUMN user_auth_source,
  DROP COLUMN owner_notice_pending;
-- Every member has an account of the same tenant. An account belongs to one
-- tenant (local_identities_user_id_key), so a person has one membership.
ALTER TABLE tenant_memberships
  ADD CONSTRAINT tenant_memberships_account_fkey FOREIGN KEY (tenant_id, user_id)
    REFERENCES local_identities (tenant_id, user_id);

ALTER TABLE users
  DROP CONSTRAINT users_user_id_auth_source_key,
  DROP COLUMN auth_source,
  DROP COLUMN workos_user_id;

DROP TRIGGER tenant_login_type_immutable ON tenants;
DROP FUNCTION enforce_tenant_login_type_immutable();
ALTER TABLE tenants
  DROP COLUMN login_type,
  DROP COLUMN sso_provider,
  DROP COLUMN workos_org_id;

-- 2. PII scans, settings and results.
DROP TABLE pii_scan_jobs;
DROP TABLE pii_scan_runs;

DROP INDEX IF EXISTS artifacts_pending_updated_at_idx;
-- A file has no state before `ready`: its object is stored before its row.
ALTER TABLE artifacts
  DROP COLUMN storage_released_at,
  ALTER COLUMN status DROP DEFAULT,
  ADD CONSTRAINT artifacts_status_check CHECK (status IN ('ready', 'failed', 'deleted'));
DROP INDEX IF EXISTS idx_messages_pii_status;

ALTER TABLE tenant_org_settings
  DROP COLUMN pii_protection,
  DROP COLUMN pii_protection_revision;

ALTER TABLE dataset_snapshots DROP COLUMN pii_summary_json;
ALTER TABLE dataset_sync_runs DROP COLUMN pii_summary_json;
ALTER TABLE application_events DROP COLUMN pii_action;
