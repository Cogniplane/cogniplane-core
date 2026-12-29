import type { PoolClient } from "pg";

import { escapeAppUserPassword } from "./migrate-lib.js";

export const DEFAULT_MAINTENANCE_ROLE = "maintenance_user";

// Only queries executed through the cross-tenant pool belong here. Tenant
// workers use app_user again after claiming a tenant's work.
export const MAINTENANCE_GRANTS = {
  // accounts, auth_action_tokens, user_passkeys: sign-in looks an
  // account up by email, by link, or by passkey credential id before the
  // tenant is known. Read only; every write goes through app_user in the
  // tenant's scope.
  // admin_skill_revisions: the storage cleanup checks that no revision of
  // any tenant names a bundle before it deletes it (storage/storage-gc.ts).
  // pi_durable_sessions: the Pi Durable wake worker discovers due wake rows
  // across tenants before acquiring a fenced app_user execution lease.
  "SELECT": [
    "tenants", "users", "tenant_memberships", "tenant_org_settings", "artifacts", "projects", "project_memberships",
    "accounts", "auth_action_tokens", "user_passkeys",
    "admin_skill_revisions", "pi_durable_sessions",
    "datasets", "dataset_snapshots", "dataset_sync_runs", "application_run_outputs", "applications", "application_runs", "application_run_attempts",
    "application_run_actions"
  ],
  // application_test_executions: the application worker closes the test
  // executions that a crashed runner left open. application_events: it finds
  // due events and deletes payloads past their retention time.
  "SELECT, UPDATE": [
    "scheduled_jobs", "scheduled_job_runs", "approvals",
    "artifact_download_tokens", "message_tool_results", "application_test_executions", "application_events"
  ],
  // email_outbox: the mail worker claims, finishes, and purges messages of
  // every tenant. Messages are written by app_user in the tenant's scope.
  // runtime_sessions: the runtime owner sweep (RuntimeSessionStore.sweepOrphaned).
  "SELECT, UPDATE, DELETE": [
    "sessions", "session_executions", "messages", "project_files", "email_outbox", "runtime_sessions"
  ],
  "SELECT, DELETE": ["project_file_versions"],
  // The storage cleanup queues (storage/storage-gc.ts): the worker claims,
  // retries and removes rows of every tenant.
  "SELECT, INSERT, UPDATE, DELETE": [
    "application_sandbox_cleanup", "application_storage_gc", "project_file_storage_gc", "session_storage_gc", "session_runtime_gc", "skill_bundle_storage_gc"
  ],
  "INSERT": ["audit_events"]
} as const;

// Snapshot retention (applications/dataset-snapshot-retention.ts) marks the row
// whose file it deletes. No other column of a snapshot can change.
export const MAINTENANCE_COLUMN_GRANTS = [
  "GRANT UPDATE (storage_released_at) ON public.dataset_snapshots",
  // Download handles recheck only the live scope, never a purpose or a request message.
  "GRANT SELECT (tenant_id,user_id,session_id,state,expires_at,security_version) ON public.session_reviews",
  "GRANT SELECT (tenant_id,user_id,team_id,project_id,state,expires_at,role,include_children) ON public.project_shares",
  "GRANT SELECT (tenant_id,user_id,team_id,duty,pending) ON public.team_assignments",
  "GRANT SELECT (tenant_id,team_id,parent_id) ON public.teams",
  // Locate the tenant by digest and validate queued invitation deliveries.
  "GRANT SELECT (tenant_id, token_hash, email_id, email_key, return_user_id, return_version, issuer_id, issuer_version, role, expires_at, project_id) ON public.invitations",
  // Read proof only after the lookup, under the account's tenant scope.
  "GRANT SELECT (tenant_id, user_id, email_key) ON public.account_email_claims",
  // Cross-tenant discovery needs only the release key and its pinned runtime.
  "GRANT SELECT (tenant_id, release_id, executor_kind, engine_version, template_version) ON public.application_releases"
] as const;

export async function ensureMaintenanceRole(
  client: PoolClient,
  password: string,
  role = DEFAULT_MAINTENANCE_ROLE
): Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error("Invalid maintenance role name.");
  const escaped = escapeAppUserPassword(password);
  // Refuse to repurpose an existing owner or group member. Changing such a
  // role could affect other databases on the same server.
  const existing = await client.query<{ unsafe: boolean }>(`
    SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication
      OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member = r.oid)
      OR EXISTS (SELECT 1 FROM pg_shdepend WHERE refclassid = 'pg_authid'::regclass
        AND refobjid = r.oid AND deptype = 'o') AS unsafe
    FROM pg_roles r WHERE rolname = $1
  `, [role]);
  if (existing.rows[0]?.unsafe) throw new Error("Refusing to repurpose an unsafe maintenance role.");

  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL standard_conforming_strings = on");
    await client.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
        CREATE ROLE ${role} LOGIN;
      END IF;
      ALTER ROLE ${role} LOGIN PASSWORD '${escaped}' BYPASSRLS
        NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;
    END $$`);
    // Reapply the explicit list on each migration run. No default grants to
    // future tables, and no access to migration metadata.
    await client.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${role}`);
    await client.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${role}`);
    await client.query(`REVOKE ALL ON SCHEMA public FROM ${role}`);
    await client.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
    for (const [privileges, tables] of Object.entries(MAINTENANCE_GRANTS)) {
      await client.query(`GRANT ${privileges} ON ${tables.map(table => `public.${table}`).join(", ")} TO ${role}`);
    }
    for (const grant of MAINTENANCE_COLUMN_GRANTS) await client.query(`${grant} TO ${role}`);
    await client.query(`GRANT USAGE ON SEQUENCE public.audit_events_id_seq TO ${role}`);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
