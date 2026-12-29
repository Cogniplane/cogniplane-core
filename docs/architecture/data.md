# Data and tenancy

Scope: tenant isolation, database pools, tenant settings, user settings,
retention and deletion, stored objects and their cleanup queues, foreign-key
indexes, persistence, audit, usage, rate limits. Projects and artifacts are in
[projects and files](projects-and-files.md). The SQL in
`apps/backend/db/migrations/` is authoritative for the schema.

## Tenant isolation

- One database and schema for all tenants. Tenant-owned tables have `tenant_id`
  ([Persistence](#persistence) names the exceptions). Every tenant store method
  takes `tenantId` first.
- Wrap every tenant query in `withTenantScope(db, tenantId, fn)` (`lib/db.ts`).
  It sets `app.current_tenant_id` with `set_config(..., true)` in a transaction.
- RLS policies compare `tenant_id` with that setting, so a query without the
  setting sees no tenant rows. Exception: SELECT on `admin_skills`,
  `admin_skill_revisions` and `admin_mcp_servers` also returns `system` rows,
  which every tenant shares. RLS is the second layer, not a replacement for the
  explicit `tenant_id` predicate.
- Use parameterized SQL only (`$1`, `$2`, ...).
- Durable Pi Durable tables (`pi_durable_*`): see [runtime](runtime.md#durable-storage-and-wake-worker). RLS tests are in
  `apps/backend/src/integration/`.

## Add a tenant table

1. Add a numbered migration with `tenant_id`, a foreign key to `tenants` with
   `ON DELETE CASCADE` (tenant deletion deletes the `tenants` row), and:
   ```sql
   ALTER TABLE <t> ENABLE ROW LEVEL SECURITY;
   ALTER TABLE <t> FORCE ROW LEVEL SECURITY;
   CREATE POLICY tenant_isolation ON <t>
     USING (tenant_id = current_setting('app.current_tenant_id', true))
     WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
   ```
   Add no SQL grant. List the runtime operations in `APP_USER_GRANTS`, and any
   generated-id sequence in `APP_USER_SEQUENCES`. The migration runner applies
   these lists; a new table has no runtime access by default. See [database
   roles](../database-roles.md#application-grants).
2. Write a store whose methods take `tenantId` first and use `withTenantScope`.
3. If a cross-tenant worker needs the table, add grants to `MAINTENANCE_GRANTS`
   ([database roles](../database-roles.md#maintenance-grants)).
4. Add the table and its production writer to `WRITE_PATHS` in
   `apps/backend/src/integration/rls-write-paths.integration.test.ts`.
   `rls-catalog.integration.test.ts` and that test fail for a tenant table that
   lacks either.
5. If the table holds an artifact storage key or a skill bundle URI, add the
   column to `STORAGE_LOCATOR_COLUMNS` (`services/storage/storage-references.ts`)
   as `live`, `derived` or `queue` ([stored objects](#stored-objects)). A
   `live` column also goes into the reference check of its storage class in
   that file, and a `live` or `queue` column into `enqueueCleanup` in
   `services/tenant-deletion-service.ts`. `integration/storage-references.integration.test.ts`
   fails for a column that the list does not classify, and for a tenant
   column that it has no seeder for.
6. If a column stores a user id without a foreign key to `users`, add it to
   `USER_ID_COLUMNS_WITHOUT_FOREIGN_KEY` in the same file. Tenant deletion
   reads foreign keys to `users` from the catalog. A `user_id`, `*_user_id` or
   `*_by` column that is in neither fails
   `tenant-deletion.integration.test.ts`.

## Database pools

- `db` (`app_user`, under RLS) serves all normal requests.
- The turn control pool (`app_user`, under RLS, `createTurnControlDatabase`)
  serves the checks of a running turn: lease renewal, dispatch checks, the
  sandbox record and release in `SessionExecutionStore`, and the tool contexts
  (`ToolExecutionContextStore`). Slow tenant queries that hold all connections
  of `db` then do not stop the turns of other tenants. It has four connections;
  a check waits at most 3 seconds for one and runs at most 5 seconds, so a
  failed renewal leaves time for the next one before the lease ends. Turn
  admission (`acquire`) and the stop route use `db`.
- `privilegedDb` (`maintenance_user`, BYPASSRLS) is for work that RLS cannot
  authorize: sign-in lookups before the tenant is known, worker claims,
  recovery, download tokens, retention. Rules: [tenant data
  invariant](../security.md#tenant-data).
- The migration command has its own pool (`createMigrationDatabase` in
  `lib/db.ts`): one connection, no 30-second statement timeout ([migration
  limits](../operations.md#migration-limits)).
- Roles, grants and startup checks: [database roles](../database-roles.md).

## Tenant settings

- `tenant_settings` has one row per tenant and is the source of runtime policy.
  A missing value takes the code default (`buildDefaultTenantSettingsInput` in
  `services/tenant-settings-store.ts`), not the `system` row. A tenant without a
  row gets one on first read. `DynamicConfigService`
  (`services/dynamic-config-service.ts`) compiles it into the per-turn runtime
  policy snapshot.

Fields that agents change most often (the full list is `TenantSettingsSchema` in
`packages/shared-types`):

| Field | Purpose |
|---|---|
| `enabled_tool_ids`, `enabled_mcp_server_ids` | Managed tools and MCP servers available to the agent |
| `approval_policy`, `auto_approve_read_only_tools` | Native approvals |
| `policy_enforcement_mode` | [Policy Center](policy-center.md) `monitor` or `enforce` |
| `allow_command_execution` | Sandbox and `execute` tool |
| `approved_sandbox_egress_domains` | Sandbox network allowlist; empty means no network |
| `developer_instructions` | Extra system prompt text |
| `show_effort_selector` | Effort selector in the chat |

- Stored closed-set values (`web_search_mode`, `approval_policy`,
  `approval_reviewer`, `policy_enforcement_mode`) are read with the shared
  schemas. A value outside the set throws `UnreadableControlValueError`
  (`services/admin-config-store-mappers.ts`): no fallback picks a mode, and the
  tenant's turns and settings saves fail until an operator fixes the row. A
  stored granular approval policy with a key that this version does not know
  is also refused (`StoredApprovalPolicySchema`); the request schema removes
  unknown keys, and the response schema keeps them. The same rule applies to `enabled_providers` and `enabled_model_ids` when they are
  not lists. The runtime policy snapshot that the MCP gateway reads follows it
  too (`parseRuntimePolicySnapshot`); the gateway then refuses the tool call.
- Each setting is a key of `TenantSettingsUpdateRequestSchema`
  (`@cogniplane/shared-types/tenant-settings-request`). The step-up
  classification (`TENANT_SETTINGS_FIELDS`), the audit payload
  (`tenantSettingsAuditValues`) and the Admin History comparison
  (`services/admin-settings-comparison.ts`) use that key set, so a new setting
  fails the build until each one has it. Admin History shows "Not recorded" for
  a setting that an older audit event does not have.
- Inert fields: `approval_reviewer` (shown in admin views; no runtime effect)
  and `web_search_mode` (recorded in the runtime manifest; no tool uses it). Do
  not build on them.
- Only owners change `allow_command_execution`. Admin writes drop unchanged
  copies of owner-only fields (`routes/admin/admin-tenant-settings-routes.ts`),
  so a stale form cannot overwrite an owner decision.
- A save that changes a protected field is a [data
  route](sensitive-changes.md#data-routes).
- After a settings save, cached session runtimes compare the config hash and
  refresh their capabilities in place before the next turn (`runtimeRefresh:
  "next_turn_in_place"`). The sandbox stays, except when its network no longer
  matches the approved hosts.
- Provider keys and model enablement fields:
  [models](models.md#model-providers).

## User settings

- `user_settings_sections` keeps one JSON config per user and section key
  (`scheduled_jobs`, `github`, `skills`, `mcp`, `model`). `PUT
  /me/settings/:section` (`routes/settings.ts`) replaces a config, adds 1 to
  its version and writes the audit event `user.settings.updated`.
- Only the scheduled jobs page reads a config: `defaultTimeZone` and
  `enableOnCreate` of `scheduled_jobs`, through `GET /me/settings`. The
  backend only stores and returns the sections; it does not check what a
  config contains. The GitHub page uses the GitHub connection routes, not the
  `github` section.
- Size limit: 65,536 bytes (`SETTINGS_SECTION_MAX_BYTES`). Fastify refuses a
  larger request body before it parses it. The route then refuses a config
  whose stored text, `JSON.stringify(config)` in UTF-8, is larger. Both
  answer 413 `settings_section_too_large` with fixed text. Rows that an
  earlier version saved can be larger; they stay as they are.
- Each save uses the `settings_write` rate limit
  (`SETTINGS_WRITE_LIMIT_PER_USER_PER_WINDOW`,
  `SETTINGS_WRITE_LIMIT_PER_TENANT_PER_WINDOW`) before any database write.
  Each request that gets to the route handler counts, also a request that
  fails validation. A body over the size limit does not count: Fastify refuses
  it first.
- A scheduled job does not copy the sections:
  [scheduler](runtime.md#scheduler).

## Retention and deletion

- Retention of `audit_events` and `tool_events`: [audit
  retention](../operations.md#audit-retention).
- Session trash, scheduled session, project file and dataset snapshot retention run in the
  scheduler worker ([background workers](runtime.md#background-workers)).
- Deleted sessions go to trash for `SESSION_TRASH_RETENTION_DAYS`
  (`SESSION_TRASH_RETENTION_ENABLED`). The delete kills the session sandbox
  ([sandbox](sandbox.md#e2b-sandbox)). Purge removes messages, storage objects
  and the durable runtime state (`pi_durable_*` rows), and kills a sandbox that the row still names (a row
  that an earlier version moved to trash).
- Each scheduled run creates a session with `purpose = 'scheduled'`. When
  `SCHEDULED_SESSION_RETENTION_ENABLED` is on, the worker deletes such a
  session `SCHEDULED_SESSION_RETENTION_DAYS` after its last activity. The purge
  is the same as for trash (`SessionStore.cleanupExpiredScheduled`).
  - This applies to the chats of personal jobs. The chat of a
    [project schedule](runtime.md#project-schedules) run is project content:
    retention keeps it (`scheduledSessionExpiredSql` requires no project),
    and an editor of the project moves it to Trash.
  - The run does not delete its durable runtime state
    ([scheduler](runtime.md#scheduler)), so each run keeps its `pi_durable_*`
    rows until this purge. With `SCHEDULED_SESSION_RETENTION_ENABLED` off, the
    rows stay until the session is deleted.
  - Last activity is the latest of: the creation or rename of the session, a
    write to one of its messages, and the end of one of its runs. A follow-up
    turn of the owner starts the window again. A session without a run row
    (its job was deleted, or the row was never written) has no run term.
  - Retention keeps, at any age, a session with a run that did not end, an
    execution lease that is not stopped, or a pending approval. It does not
    touch a scheduled session in trash (trash retention applies) or in the
    archive.
  - The run rows stay with their status, token counts and summary. Their
    `session_id` becomes NULL, and so does the `session_id` of the session's
    audit events. The session's tool events are deleted.
  - `GET /admin/token-usage` reads `messages`, so a deleted session's turns
    leave that report. To read usage further back, set a longer
    `SCHEDULED_SESSION_RETENTION_DAYS`. The spending ledger keeps its records.
  - A pass deletes at most 100 sessions, oldest first. A large backlog, for
    example at the first start after an upgrade, takes many passes.
- `PROJECT_FILE_RETENTION_ENABLED` (scheduler,
  `ProjectFileStore.cleanupExpired`) deletes promoted files and files in the
  trash for more than 30 days, with their versions. It does not prune the
  versions of a live file.
- When the job deletes the target of an update draft, it deletes the draft
  only if the draft is promoted or was in the trash for more than 30 days. It
  keeps every other draft, also a draft in the trash for less than 30 days,
  with its versions and objects. The kept draft loses its target and base
  version and becomes a new-file draft. A draft in the trash keeps its trash
  date, so its own 30 days do not restart. The `project_file_retention_deleted`
  audit event lists these drafts in `detachedFileIds`.
- `DATASET_SNAPSHOT_RETENTION_ENABLED` (scheduler, hourly,
  `DatasetSnapshotRetention`) deletes the stored file of a dataset snapshot
  that a newer one replaced more than `DATASET_SNAPSHOT_RETENTION_DAYS` ago.
  - The row stays with its version, checksum, row count and dates, and gets
    `storage_released_at`. An old report still names its input, but nobody can
    open that data again.
  - Retention keeps, at any age, the latest snapshot of a dataset by version
    and by source time, a snapshot that a queued or running run pinned, and a
    snapshot of a current report or of a report published in the retention
    period. So a row deleted at the source stays in such a snapshot.
  - A run for a past reference time whose snapshot has no file fails with
    `expired_dataset_snapshot`.
  - Each pass writes one `application.dataset_snapshots_expired` audit event
    for each dataset. It does not delete report outputs.
- The application worker deletes the payload of a webhook event after 30 days
  (`EVENT_PAYLOAD_RETENTION_DAYS`, code constant). The event row stays until
  tenant deletion, so a late duplicate starts no run.
- Skill revision cleanup runs only when an admin calls it
  ([skills](skills.md#import-and-lifecycle)). Its bundle deletes go through
  the storage queues ([stored objects](#stored-objects)).
- Spending records stay when sessions or messages are deleted.
- Tenant deletion is an operator command. See
  [operations](../operations.md#delete-a-tenant). `app_user` cannot delete a
  `tenants` row ([tenant deletion
  boundary](../database-roles.md#tenant-deletion-boundary)).
- Session purge and tenant deletion need the [foreign-key
  indexes](#foreign-key-indexes).

## Stored objects

Artifact storage keys and skill bundle URIs live in two backends.
`STORAGE_LOCATOR_COLUMNS` (`services/storage/storage-references.ts`) lists
every column that holds one, with its role:

- `live`: the row keeps its object. Artifacts count unless their status is
  `deleted`; a dataset snapshot counts until retention releases it
  (`storage_released_at`); every project file version counts; every skill
  revision counts, also of the `system` tenant.
- `derived`: `artifact_download_tokens.storage_key` copies an artifact key and
  cascades with the artifact.
- `queue`: `session_storage_gc`, `project_file_storage_gc`,
  `skill_bundle_storage_gc` and `tenant_deletion_cleanup` hold locators until
  the object is gone. A queue row never keeps an object, so two queues that
  hold the same locator do not keep each other.

Rules:

- A change that drops the last pointer to an object writes the queue row in the
  same transaction. This applies to session purge, artifact deletion, project
  file deletion or retention, dataset snapshot retention and skill revision
  cleanup (`SkillRevisionStore.deleteSkillRevision`). The object delete runs
  after the commit. A storage error or a process stop keeps the row, with
  backoff up to one hour.
- Session uploads (`UploadAdmission`), agent project drafts and project-file
  copies (`ProjectFileStore`) enqueue a one-hour leased `pending_upload = true`
  row before writing bytes to object storage, then atomically consume that claim
  inside the commit transaction via `consumePendingSessionStorageGc` or
  `consumePendingProjectFileStorageGc` (`SECURITY DEFINER` functions restricted
  to `pending_upload = true` and `next_attempt_at > NOW()`). If a process stops
  before commit, the collector clears `pending_upload` when the lease expires
  and deletes the unreferenced object; a slow writer whose claim expired cannot
  publish a reference to an object under collection.
- Before a delete, the collector (`services/storage/storage-gc.ts`) checks the
  live columns of every tenant on the maintenance pool: one object can have
  references in more than one tenant. A referenced object stays and its queue
  row goes. Session purge, project file retention and tenant deletion use the
  same checks.
- The scheduler worker drains the session, project-file and skill-bundle
  storage queues on each tick (`StorageGc.drain`),
  also when the scheduler, Trash retention and scheduled session retention are
  off ([background workers](runtime.md#background-workers)).
- Tenant deletion copies the tenant's live and queued locators into
  `tenant_deletion_cleanup` before the tenant cascade removes them. The
  operator command drains that queue ([operations](../operations.md#delete-a-tenant)).

## Foreign-key indexes

PostgreSQL runs one action query for each parent row that a DELETE removes. The
query deletes (CASCADE) or sets to NULL (SET NULL) the child rows whose
foreign-key column equals the parent key. Without an index that starts with
that column, each query reads the whole child table. An index that starts with
`tenant_id` does not prevent this: PostgreSQL 17 reads the full index or the
table, and PostgreSQL 18 reads the index once for each tenant (skip scan).

- `apps/backend/db/migrations/089_foreign_key_action_indexes.sql` adds these
  indexes. Session purge (`SessionStore.cleanupExpired`) and tenant deletion
  fire their actions.

  | Parent row deleted | Action | Indexed child columns |
  |---|---|---|
  | `messages` | SET NULL | `message_id` of `tool_events`, `tool_execution_contexts`, `resource_activations` |
  | `runtime_sessions` | CASCADE | `runtime_id` of `approvals`, `tool_events`, `tool_execution_contexts` |
  | `approvals` | SET NULL | `approval_id` of `tool_events`, `audit_events` |
  | `artifacts` | CASCADE | `artifact_id` of `artifact_download_tokens` |

- A nullable column has a partial index (`WHERE <column> IS NOT NULL`). The
  action query compares with a strict operator, so the planner can use it.
  `integration/foreign-key-indexes.integration.test.ts` checks the actions and
  indexes.
- A new foreign key with ON DELETE CASCADE or SET NULL needs an index that
  starts with its columns, unless no code deletes the parent rows.

Deployment of 089:

- CREATE INDEX blocks INSERT, UPDATE and DELETE on its table until the migration
  commits; reads continue. The migration is one transaction, so a table stays
  blocked while the later indexes build. Turns, approvals and local sign-ins
  write these tables, so they wait. The duration grows with `tool_events` and
  `audit_events`, which have no size limit.
- The file raises the statement timeout to 15 minutes for its own transaction.
  The runner's 10-second lock timeout still applies: under write load the
  migration can stop on a lock. It then changes nothing; run it again.
- On a large database, build the indexes before the migration job, without the
  write block. Run each CREATE INDEX statement of the file alone (not in a
  transaction), as the migration role, with `CONCURRENTLY` after `INDEX`. The
  migration keeps a valid index of the same name and definition. A failed
  concurrent build leaves an invalid index: drop it with `DROP INDEX
  CONCURRENTLY` and build it again. The migration stops on an invalid index or
  one with another definition.

## Admin session queries

The admin session list and detail (`routes/admin/admin-session-routes.ts`,
`routes/admin/admin-session-detail.ts`,
`routes/admin/admin-session-timeline.ts`) read `messages`, the largest table. Their queries and responses have these limits:

- List (`GET /admin/sessions`). The query selects the page first. For each
  session that passes the filters, it reads one index entry: the time of the
  newest message (`messages_session_timeline_idx`). It then counts and
  aggregates the messages of the page rows only. The `status` and
  `alert=errored` filters read `messages_session_error_idx`, which holds only
  failed messages. The cost follows the number of sessions of the tenant, not
  the number of messages. The sort key (last activity) is not stored on the
  session row, so each page still reads one index entry for each session.
- Detail (`GET /admin/sessions/:sessionId`). The header aggregate names the
  session. The response holds the first page of three lists: messages, message
  tool results and tool events. `nextCursors` gives a cursor for each list
  that has more rows. `GET /admin/sessions/:sessionId/messages`,
  `/tool-results` and `/tool-events` return the next pages.
- A page ends at `limit` rows (default 100, at most 200) or at
  `ADMIN_SESSION_TIMELINE_PAGE_MAX_BYTES` of text and JSON (2 MB), whichever
  comes first. The byte budget is necessary because one tool result can hold
  1,000,000 characters of input and as many of output
  (`MAX_TOOL_RESULT_TEXT_LENGTH`). The budget counts the stored bytes; the
  JSON response adds escapes and field names. A page stops before the first
  row that starts at or after the budget, and always returns one row or more.
  So a page holds at most the budget plus one row, and each row is complete.
- Cursors are keyset positions `(created_at, id)` with microseconds, so rows
  with the same timestamp are neither skipped nor repeated. A row that commits
  with a `created_at` before the cursor is not in the later pages: reload the
  session to read it.
- Not paged: approvals, audit events and artifacts of the session. The detail
  returns all of them.
- A page of tool results or tool events sorts the rows of the session
  (measured: 4 to 5 ms for a session with 6,000 tool results or 4,000 tool
  events). The cost follows the number of rows of one session, not of the
  tenant. The query computes the row sizes after the row limit, so it reads
  the JSON payloads of the page rows only. No index was added for these two
  lists.
- The admin session page shows the tool events and tool results as one
  timeline, up to the end of the list that stops first. A frontend older than
  this paging ignores `nextCursors` and shows the first page of each list
  with no notice: deploy the frontend with the backend or before it.

Measured on PostgreSQL 18 with `EXPLAIN (ANALYZE, BUFFERS)` as `app_user`, on
a tenant with 20,000 sessions and 403,000 messages (a second tenant held
100,000 messages), warm cache, 50 rows for each page. The list and message
page times are from the plans and from the routes; the sizes are response
bodies:

| Request | Before | After |
|---|---|---|
| List, no filter | 1.4 to 3.2 s. Reads all messages of the tenant (59,000 buffers) and sorts them on disk (16 MB) | 140 to 170 ms. One index entry for each session (57,000 buffer hits, no table rows, no disk sort) |
| List, one member (134 sessions) | 1.7 s (same tenant-wide read) | 12 ms |
| List, `status=errored` | 1.4 s | 19 to 27 ms |
| Detail header | 3 to 5 ms. PostgreSQL 18 already moved the session id into the aggregate | 3 ms. The same index read of one session; the query no longer depends on that planner step |
| Detail, session with 3,000 messages and 6,000 tool results (most of 8 kB) | All rows in one response. Not measured; the stored text of these rows is 66 MB | 3.2 MB: 100 messages and the 38 tool results that fit in the byte budget |
| Message page after a cursor | Not available | 0.3 ms, 23 buffers (`messages_session_timeline_idx`) |

Migration 102 creates both indexes. Deployment is the same as for [migration
089](#foreign-key-indexes): `CREATE INDEX` blocks writes to `messages` until
the migration commits, so turns cannot save messages during the build. The
file limits its own transaction to 15 minutes: a longer build fails and
changes nothing. On a large database, build the two indexes first with
`CREATE INDEX CONCURRENTLY` and the same names. The migration stops on an
index that is not valid or has another definition (columns or predicate).

## Project list

`GET /projects` (`ProjectStore.list`, `services/project-store.ts`) returns
one page of the projects that the member can read, newest activity first.
`limit` is 100 by default and at most 200; `nextCursor` reads the next page.

- Activity is the latest of: the project row (`updated_at`), the newest
  session change of the project, and the newest file in a project session
  (`projects.artifact_activity_at`). `ArtifactStore.insert`
  (`services/artifacts/artifact-store.ts`) sets `artifact_activity_at` in
  the transaction that adds the file. The upload and generated-file paths
  already lock the project row (`FOR UPDATE`), so the write waits for no new
  lock. The newest session change is the last entry of
  `sessions_project_updated_idx`.
- The query computes the activity and the role of each project of the
  tenant, sorts, and returns `limit` rows. So each page costs about two index
  reads for each project of the tenant, not a read of all sessions and files.
- The cursor is the keyset position (activity, project id) with
  microseconds, and a fingerprint of the filters (`archived`, `q`). A cursor
  of other filters returns 400 `invalid_cursor`. A project that gets activity
  while the member reads later pages moves to the first page: the later pages
  do not show it, and the frontend shows it again after its next refetch.
- Not changed: the `q` search still reads the file names of the sessions of
  each project that the name does not match.
- The frontend keeps every page that it loaded. A refetch (after a project
  change, or when the window gets focus) reads each loaded page again, one
  after the other.
- A frontend older than this paging shows the first 100 projects and the
  first 100 jobs with no notice, until the new frontend runs (the
  [upgrade](../operations.md#upgrade) rolls out the frontend after the
  backends). A frontend that is newer than the backend reads all rows in one
  response, as before.

Version history (`GET /projects/:projectId/library/files/:fileId/versions`,
`ProjectFileStore.history`): a request with `limit` (at most 100) or
`cursor` gets `{ versions, nextCursor }`, newest first. The cursor is the
last version number; numbers are unique in a file and never change. The
unique key of `project_file_versions` gives the order, so a page reads
`limit + 1` index entries. A request with neither parameter gets the array of
the 100 newest versions, for a frontend older than this paging. The frontend
reads an array from an older backend as one last page.

### Scheduled job list

`GET /me/scheduled-jobs` (`UserSettingsStore.listScheduledJobs`) returns one
page of the user's jobs: `limit` 100 by default, at most 200, and
`nextCursor`. `SCHEDULED_JOB_MAX_ACTIVE_PER_USER` counts enabled jobs only
(only they start turns), so a user can keep any number of paused jobs. The
order is `created_at DESC, job_id DESC`. It was `updated_at DESC`, but each
run writes `updated_at`, so a job could move between pages. The query sorts
the jobs of one user (`idx_scheduled_jobs_tenant`): the cost follows the
number of jobs of that user. While more pages exist, the settings navigation
shows no job count. For a project job, each row also reads the project name
with the creator's role in that project (one primary key read for each job
of the page).

Measured on PostgreSQL 18 with `EXPLAIN (ANALYZE, BUFFERS)` as `app_user`,
warm cache. Seed: one tenant with 600 projects (500 shared with the
organization), 30,000 project sessions and 120,000 files; the member reads
476 projects. One file with 5,000 versions. One user with 2,000 jobs. A
second tenant held other rows.

| Request | Before | After |
|---|---|---|
| Project list | 246 ms, 220,000 buffers; all 476 projects. Reads all sessions and files of each project | 10 to 14 ms, 2,700 buffers; 100 projects. Later page: 8 to 16 ms |
| File history | 2 ms; all 5,000 versions in one response | 0.1 to 0.2 ms, 4 to 6 buffers; 50 versions |
| Job list | 2.8 ms; all 2,000 jobs (1 MB of rows) | 3.2 to 3.5 ms; 100 jobs |

Migration 104 adds `projects.artifact_activity_at`. It is a separate file,
so its exclusive lock on `projects` ends when the column exists. Migration
105 builds `sessions_project_updated_idx`, then copies the newest file time of
each project into the column. Until 105 commits, writes to `sessions` wait,
and so do uploads and changes in the projects that the copy updates; reads
continue. The file limits its own transaction to 15 minutes. On a large
database, build the index first with `CREATE INDEX CONCURRENTLY` and the same
name. A backend of the earlier release does not set `artifact_activity_at`:
after the rollout, run `apps/backend/db/deferred/project-artifact-activity.sql`
([upgrade](../operations.md#upgrade)).

## Persistence

- The migrations are the schema. To find the store that owns a table, run `git
  grep -lE "(FROM|INTO|UPDATE) <table>\b" apps/backend/src/services`.
- Tables without `tenant_id` are listed in `GLOBAL_TABLES` in
  `apps/backend/src/integration/rls-catalog.integration.test.ts`; every other
  table is tenant-owned and must have RLS.
- `pi_durable_*` tables in `public` hold per-session durable runtime state under RLS ([runtime](runtime.md#durable-storage-and-wake-worker)).
- `installation_setup` and `installation_assignments` are global with forced
  RLS and no direct runtime grants. [First setup](local-accounts.md#first-setup)
  uses [restricted functions](../database-roles.md#account-grants). [Accounts and email claims](local-accounts.md#accounts-and-methods)
  use the home tenant's scope.
- `platform_events` is global, without RLS (`services/platform-event-store.ts`).
  It holds tenant-agnostic events; write no tenant data to it.
- `001_init.sql` is the consolidated baseline; `002_seed_system_data.sql` seeds
  the `system` tenant. Migration rules:
  [development](../development.md#conventions).

## Audit and observability

- `audit_events` (`services/audit-event-store.ts`, event names in
  `services/audit-event-types.ts`) records auth, admin, approval, tool, skill
  and integration actions with `ip_address` and `user_agent`. Payloads pass
  through `redactSecrets()` before insert.
- `tool_events` is the redacted tool-call log. `resource_activations` records
  skill, MCP and integration use per turn (`services/activation-tracker.ts`).
- Admin > History (`GET /admin/history`, `routes/admin/admin-history-routes.ts`)
  shows only the audit event types and fields that `HISTORY_EVENTS`
  (`services/admin-history-projection.ts`) allows, never raw payloads.
- Write the audit event of a governed change in the change's transaction:
  `AuditEventStore.createInTransaction(client, ...)`, or an audit builder that
  the store method takes and runs on its client after the change (for example
  `ArtifactStore.createGenerated`, `SkillConfigStore.setSkillPublished`). When
  the event cannot be written, the change rolls back; a committed change always
  has its event. Put an owner notice in the event's `alsoInTransaction`.
- A read of member content by an owner or admin also has its event, so that no
  content is returned without it. A session transcript: `admin.session.viewed`,
  written in the transaction of the read
  ([auth](auth.md#admin-access-to-session-content)). A file:
  `admin.artifact.download_token_minted`, written in the transaction that
  creates the download token. These events have no `session_id` value; the
  session or file id is in the payload, which stays after the session is
  deleted. Each payload names the project of the session (null for a personal
  chat). The `artifact_downloaded` event of an admin download names the
  owner, the session and the project in its payload.
- `auditEvents.create` writes in a transaction of its own. Use it only for an
  event that records no database change (telemetry, a refusal), or an action
  outside PostgreSQL (Redis, the runtime). `services/audit-event-sites.test.ts`
  lists each such call by file and function, with its reason and the number of
  calls in that function, and allows SQL that inserts into `audit_events` only
  in `audit-event-store.ts`. A session archive, restore or delete changes
  `sessions.status`, so `SessionStore` writes its event in the change's
  transaction; the route kills the released sandbox only after the commit.
- Add an audit event: add its name to `AUDIT_EVENT_TYPES`
  (`services/audit-event-types.ts`; an overlay augments `OverlayAuditEventTypes`
  of `overlay-contracts.ts` instead) and write it as above. To show it in Admin > History, add an entry
  with its displayable fields to `HISTORY_EVENTS`; put no secret or free text
  there.
- Per-turn token usage and `cost_usd` are on `messages`.
- Usage: `GET /admin/token-usage` (`routes/admin/admin-token-usage-routes.ts`)
  groups by day, user or model over a rolling window of 1 to 365 days, or the
  current UTC month (`period=current_month`), optionally for one `userId`.
- Feedback: `PATCH /messages/:messageId/feedback` (`thumbs_up` or `thumbs_down`,
  optional notes) works only on an assistant message of the caller's own turn
  (`MessageStore.updateFeedback`). `GET /admin/message-feedback` returns totals,
  daily counts and counts per model (`routes/message-feedback-routes.ts`).
- Logs and monitoring: [operations](../operations.md#monitor).

## Redis

With `REDIS_URL`, replicas share this short-lived state; without it, each
process keeps it in memory. Redis holds no durable business data: losing or
flushing it costs only the effects below, for all tenants. Give each
environment its own Redis database: `tenant:delete --flush-redis` flushes it
([tenant deletion](../operations.md#redis-and-tenant-deletion)).

| State | Code | Loss or flush |
|---|---|---|
| Refresh token families and rotation | `lib/refresh-token-store.ts` | Every user signs in again |
| Sign-in flows, step-up tokens, passkey challenges, login throttle | `services/auth/` (`login-flow-store.ts`, `step-up-store.ts`, `passkey-challenge-store.ts`, `login-throttle.ts`) | Started flows and step-ups must restart; throttle counts reset |
| Integration OAuth states | `services/integrations/integration-oauth-state-store.ts` | A connect in progress fails; the member retries |
| Standalone worker availability | `services/applications/execution-capacity.ts` | Manual runs wait for the next worker heartbeat |
| Rate limit and quota counters | `services/redis-request-limits.ts` | Counters reset |
| Turn event streams and stop signals | `services/turn-coordination-bus.ts` | Another replica cannot replay a running turn. A stop still takes effect: the database fences the turn at once, and the owner replica aborts it at its next heartbeat ([reconnect and stop](runtime.md#reconnect-and-stop)) |
| Policy rule cache invalidation (pub/sub) | `services/policy/policy-cache-invalidation.ts` | Other replicas keep cached rules until `ruleCacheTtlMs` |

The two pub/sub channels, turn stop and policy cache invalidation, follow one
rule (`lib/redis-subscription.ts`). Each has the fallback in the table above,
so a missed message only makes a change arrive later:

- Startup waits for the first subscribe attempt up to
  `SUBSCRIBE_ATTEMPT_TIMEOUT_MS`, then continues also when it failed.
- A failed attempt logs one warning and closes its connection. The next attempt
  starts after a delay that doubles from `SUBSCRIBE_RETRY_MIN_MS` up to
  `SUBSCRIBE_RETRY_MAX_MS`. One attempt runs at a time.
- After a successful subscribe, ioredis reconnects and subscribes again by
  itself.
- The shutdown closes the subscription, also during an attempt, and no attempt
  starts after it.

A command of the shared client (`lib/redis.ts`) waits at most
`REDIS_COMMAND_TIMEOUT_MS` (2 seconds), also while it waits for a reconnect.
Without this limit, a half-open connection after a failover kept each command
waiting until the kernel closed the socket. A rate limit or quota whose command
fails answers 503 (`request_limits_unavailable`). The turn event reader
(`TurnCoordinationBus.reader`) blocks on `XREAD` for 10 seconds, so its own
client waits up to 12 seconds. Subscriber clients keep the 2 seconds: the limit
applies to `SUBSCRIBE`, not to the wait for messages.

Running-turn caps ([sessions and turns](runtime.md#sessions-and-turns)) do not
use Redis: they count in process and through the `session_executions` lease.
Scheduled turns count only through the lease.

## Rate limits and quotas

- `services/request-limits.ts` (in-memory) and `redis-request-limits.ts`
  (shared, when `REDIS_URL` is set) apply per-user and per-tenant windows
  (`RATE_LIMIT_WINDOW_MS`, `*_LIMIT_PER_USER_PER_WINDOW`,
  `*_LIMIT_PER_TENANT_PER_WINDOW`) and daily turn quotas
  (`TURN_QUOTA_PER_*_PER_DAY`, UTC days). Meaning of `0`: [startup
  rules](../configuration.md#startup-rules).
- The daily turn quota counts interactive and scheduled turns
  ([scheduler](runtime.md#scheduler)). The `message_turn` rate limit counts
  `POST /messages` requests only. It runs after the session and model checks
  and before the turn slot and the lease, so a slow limit store holds no slot.
  A request that then gets `session_busy`, `running_turn_limit` or an artifact
  error also counts.
- Admin requests (`/admin/*` from admin actors, the `onRequest` hooks in
  `app.ts`; non-admins are rejected by `requireAdmin` / `withAdmin` without
  consuming tenant-wide admin capacity): the `admin_query` rate limit, then an
  in-memory cap on the requests of each tenant that run at the same time in each
  process (`ADMIN_IN_FLIGHT_LIMITS`:
  three; up to 32 more wait for at most 15 seconds, in arrival order). A
  request over it gets 429 `admin_queries_busy`. The cap works without Redis,
  and each tenant has its own count. A request gives back its slot when its
  route has a reply, also an error; a client that disconnects keeps the slot
  until its route ends (`lib/tenant-in-flight-limiter.ts`).
- Heavy admin reports run with a 10-second statement limit for their own
  transaction (`withAdminAggregateScope`, `lib/db.ts`): the session list and
  detail, the file index, token usage, message feedback and history.
- A refusal returns `LimitExceededErrorPayload` with `retryAfterMs` and
  `resetAt`. Auth routes also send `Retry-After` in seconds
  (`services/rate-limit-reply.ts`).
- Auth limits. The sign-in and refresh limits count one subject per request
  and have no tenant scope: sign-in has no verified tenant, and a tenant-wide
  refresh count would let one tenant's traffic refuse all of its members.
  - Sign-in, per client IP (`AUTH_SIGN_IN_LIMIT_PER_IP_PER_WINDOW`): the public
    sign-in steps, step-up and password change. These routes answer 503 when the
    limiter fails. The per-email throttle is separate ([local
    accounts](local-accounts.md)).
  - Refresh and sign-out (`AUTH_REFRESH_LIMIT_PER_FAMILY_PER_WINDOW`): per
    refresh family, read from the token after its signature check. A request
    without a valid refresh token counts per client IP. Thus sign-in traffic,
    other people behind the same IP, and a revoked family cannot refuse a valid
    session. A limiter failure lets the request through.
  - Integration OAuth callbacks, per client IP (`OAUTH_CALLBACK_LIMIT_*`).
- Application webhooks ([signed webhooks](applications.md#signed-webhooks)):
  `APPLICATION_WEBHOOK_LIMIT_PER_IP_PER_WINDOW` counts each request before its
  signature check. Only a request with a valid signature uses the budget of the
  webhook (`APPLICATION_WEBHOOK_LIMIT_PER_ENDPOINT_PER_WINDOW`) and of the
  tenant (`APPLICATION_WEBHOOK_LIMIT_PER_TENANT_PER_WINDOW`).
  A limiter failure answers 503.
- Upgrade: `OAUTH_CALLBACK_LIMIT_*` no longer controls sign-in, refresh or
  sign-out. If you changed those settings for authentication traffic, set
  `AUTH_SIGN_IN_LIMIT_PER_IP_PER_WINDOW` and
  `AUTH_REFRESH_LIMIT_PER_FAMILY_PER_WINDOW` too. Otherwise their defaults
  apply, including when you previously disabled the shared limit with `0`.
- The client IP is `request.ip`, which follows `TRUST_PROXY`. Behind a proxy
  with `TRUST_PROXY=false`, all clients have the proxy address and share one
  sign-in limit. In jwt mode, each start logs a warning while `TRUST_PROXY` is
  `false` or `true` (`registerTrustProxyWarnings` in `app.ts`).
- `resource_read` is one budget for member reads that do heavy work on each
  call. The artifact and project file version PDF previews
  (`GET .../preview-text`) run `pdftotext`. The artifact and project file
  version Office previews (`GET .../preview-office`) extract a DOCX or XLSX
  file ([Office preview](projects-and-files.md#office-preview)). The MCP App
  resource route (`GET /sessions/:sessionId/mcp-apps/:toolCallId`) compiles
  the runtime config, checks policy and can send a signed `resources/read`
  upstream. These routes share one counter per user and one per tenant
  (`RESOURCE_READ_LIMIT_PER_*_PER_WINDOW`), so a client gets no more calls by
  alternating routes. The check (`lib/resource-read-limit.ts`) runs after
  input validation and before any lookup, so a 404 or 422 also counts.
- `pdf_page_preview` is the budget of the PDF page preview routes
  (`GET .../preview-pages` and `GET .../preview-pages/:pageNumber`,
  `PDF_PAGE_PREVIEW_LIMIT_PER_*_PER_WINDOW`). A person who reads a document
  asks for many pages, so it is separate from `resource_read` and higher. The
  artifact and project file version routes share it. Other limits of a
  render: [PDF page preview](projects-and-files.md#pdf-page-preview).
- Each saved widget in a chat loads its resource when it renders. In a chat
  with more widgets than the user limit, each widget after the limit shows an
  error and a reload button; a reload works when the next window starts. For
  chats like this, increase `RESOURCE_READ_LIMIT_PER_USER_PER_WINDOW`.
