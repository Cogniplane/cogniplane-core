// Runtime SQL only. Operator deletion and migration metadata use the migration
// role; cross-tenant retention uses maintenance_user.
// New tables receive no grant until their runtime operations are listed here.
export const APP_USER_GRANTS = {
  "SELECT": ["applied_migration_versions"],
  "SELECT, UPDATE": ["tenants"],
  "SELECT, INSERT": [
    "application_report_events", "application_audience_closures",
    "application_publication_contracts", "application_publication_decisions",
    "application_publications", "application_publication_withdrawals",
    "device_sessions", "users", "platform_events", "audit_events", "resource_activations", "tool_events",
    "policy_decision", "project_file_versions", "dataset_snapshots", "application_run_events",
    "pi_durable_record_ids", "pi_durable_conversations", "pi_durable_entries"
  ],
  "SELECT, INSERT, UPDATE": [
    "admin_mcp_servers", "admin_mcp_connection_tests", "admin_mcp_app_csp_requests", "admin_skills",
    "application_error_reports", "application_events", "application_releases", "application_run_actions", "application_run_attempts", "application_run_outputs",
    "application_runs", "application_test_cases", "application_test_executions", "application_test_fixtures", "application_test_results", "application_triggers",
    "applications", "datasets", "dataset_sync_runs",
    "approvals", "artifact_download_tokens", "artifacts", "user_jira_identities",
    "email_outbox", "invitations", "accounts", "account_email_claims", "member_mcp_credentials", "messages", "message_tool_results",
    "model_spending_calls", "model_spending_reservations", "organization_skill_author_updates",
    "organization_skill_submission_attempts", "organization_skill_submissions",
    "personal_capability_defaults", "pi_durable_documents", "pi_durable_submissions", "pi_durable_tasks",
    "session_reviews", "project_shares", "project_folders", "projects", "runtime_sessions", "scheduled_job_runs",
    "session_executions", "sessions", "tenant_integrations",
    "tenant_model_spending_policy", "tenant_org_settings", "tenant_settings",
    "tool_execution_contexts", "user_settings_sections"
  ],
  "SELECT, INSERT, DELETE": [
    "application_closed_audience_seats", "project_report_links",
    "personal_skill_revisions", "pi_durable_document_revisions", "project_skill_revisions", "tenant_custom_models"
  ],
  "SELECT, INSERT, UPDATE, DELETE": [
    "admin_mcp_app_csp_approvals", "admin_skill_revisions", "agent_memories", "auth_action_tokens",
    "dataset_access_grants", "teams", "team_assignments",
    "local_passwords", "personal_skills", "pi_durable_sessions", "policy_rule", "project_files",
    "project_memberships", "project_skills", "scheduled_jobs",
    "tenant_memberships", "user_github_connections", "user_jira_cleanups", "user_jira_connections", "user_microsoft_connections",
    "user_notion_connections", "user_passkeys", "user_recovery_codes", "user_totp_factors"
  ],
  // Tenant workflows enqueue work. Only maintenance_user drains these queues.
  "INSERT": ["application_sandbox_cleanup", "application_storage_gc", "project_file_storage_gc", "session_storage_gc", "skill_bundle_storage_gc"]
} as const;

// SELECT ... FOR SHARE needs UPDATE on at least one column. Grant it on the
// tenant key only; RLS refuses a change to another tenant. No content UPDATE.
export const APP_USER_LOCK_GRANTS = ["GRANT UPDATE (tenant_id) ON public.personal_skill_revisions"] as const;

// USAGE permits nextval/currval, but not setval.
export const APP_USER_SEQUENCES = [
  "admin_skill_revisions_skill_revision_id_seq", "application_run_events_id_seq", "approvals_id_seq", "artifact_download_tokens_id_seq",
  "artifacts_id_seq", "audit_events_id_seq", "message_tool_results_id_seq", "messages_id_seq",
  "platform_events_id_seq", "resource_activations_id_seq", "runtime_sessions_id_seq",
  "tool_events_id_seq", "tool_execution_contexts_id_seq"
] as const;
