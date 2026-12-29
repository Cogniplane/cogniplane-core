# Operations

Scope: upgrades, scaling, secret rotation, backups, audit retention, tenant
deletion and monitoring of a production install. Deployment is in
[self-hosting](self-hosting.md).

## Upgrade

1. Back up ([Backups and restore](#backups-and-restore)).
2. Check the [account](#upgrade-v2-accounts-from-migration-118) and
   [report](#upgrade-to-report-audience-closure) upgrade steps. Stop older
   processes before migrations that require it. Run the migration job of the new release.
3. Roll out the new backends, then the new frontend.
4. Run a new file in `apps/backend/db/deferred/` only when its own header
   condition holds, usually after every backend runs the new release
   ([development](development.md#conventions)).

The backend checks each SQL migration in its image before it serves requests.
A missing migration stops startup. Additional applied migrations are allowed
during a rolling upgrade.

Shutdown (`server.ts`, `app-bootstrap.ts`): on `SIGTERM` the backend refuses new
turns (503 `server_draining`), stops the scheduler and mail workers, lets
running turns finish for a few seconds, then interrupts the rest (saved as
`interrupted`). During this drain the server still answers other requests: the
MCP gateway calls of the draining turns, approvals and Stop work, and `/ready`
returns 503 so that the load balancer sends no new requests. After the turn
drain, the backend ends every open SSE stream; the browser connects again,
usually to another backend. A viewer of a turn that another backend runs loses
only its stream, and that turn continues. Scheduled jobs get their own wait,
then their runtimes close and a second, longer wait lets them write their
outcome. A scheduled run that fails because of the shutdown does not count
toward the auto-disable of a failing job
([scheduler](architecture/runtime.md#scheduler)). Forgot-password requests
that got their answer, but whose work did not finish, get a wait to put their
email in the outbox. Then HTTP requests in progress get a short wait, and Redis
and the database pools close.

Each stage has a limit (`SHUTDOWN_STAGE_MS` in `lib/shutdown-budget.ts`). All
drain waits run in one `preClose` hook of `registerAppLifecycle`, so the drain
starts before any wait. After `SHUTDOWN_DEADLINE_MS` (57 seconds), the sum of
the limits and a margin, the process exits with code 1. Give each backend a
termination grace of at least 60 seconds; Docker's default is 10 seconds, and the Compose stack sets
`stop_grace_period: 60s`. Check a rolling restart: start a long chat turn,
restart its backend, and see the turn end as interrupted, not stuck.

Migrations are forward-only; there are no down migrations, and older backends
are not tested against a newer schema. If the new backends fail `/ready`, fix
forward, or stop the backends, restore the backup from step 1 and redeploy the
previous images.

### Upgrade to report audience closure

Before serving requests with [migration 142](../apps/backend/db/migrations/142_publication_audience_closures.sql),
[migration 143](../apps/backend/db/migrations/143_report_lifecycle.sql) or
[migration 144](../apps/backend/db/migrations/144_project_execution_access.sql),
drain all older API and worker processes. Run the migration and update the
application role grants. Start the new backends and workers, then the
frontend. Older processes ignore closed audiences, delivery settings or changes to team access during a turn. After the first change,
keep those processes offline even during recovery.

### Upgrade v2 accounts from migration 118

If your database is at migration 117, the same upgrade applies.
Migration 118 adds the executor type to existing releases.
Drain and stop all old API and worker processes before applying migration
`119`. It renames a table that older processes query. Run the migration
job with the new grants, then start the new processes. This step preserves
v2 account IDs, credentials, membership and versions. The separate
[pre-v2 restriction](#start-v2-with-an-empty-database) still applies.

Migrated addresses are reserved and unverified. Outstanding password reset
links sent through the outbox expire. Existing setup links can still set a
password but cannot establish mailbox ownership. Use the [operator
command](architecture/local-accounts.md#verify-change-or-release-an-address)
to verify an address before enabling recovery by email. With SMTP on,
a manager reset for an unverified address also fails. It leaves sessions
active. Suspend the account if you need to end access immediately.

[Migration 124](../apps/backend/db/migrations/124_privileged_enrollment_and_test_mail.sql)
ends password-only sessions for active owners and admins who previously
had no enrollment requirement. Those people must enroll on their next
sign-in. Review paused jobs and personal connections after the upgrade.

### Publish a report from an existing application

[Migration 125](../apps/backend/db/migrations/125_scoped_builders.sql)
leaves existing applications without a linked CSV dataset. Applications
created from chat also lack this link. A new release cannot add it.

For a report based on one CSV, follow these steps.

1. Open **Applications** and select **Manage access** on the dataset.
   Check that a data owner is assigned. For independent review, choose
   a data owner to review the audience and grant **Review calculations
   for publication** to a different member. Neither reviewer can create
   the application, author the release or submit either proposal.
   Check the [reviewer waiting period and sole-owner policy](architecture/applications.md#publication-review).
2. Select **Create application** on the dataset. Recreate the calculation
   and its tests. Obtain release and publication approval.
3. Verify a new edition with an approved reader. Check the old application's
   external actions separately. CSV reports cannot run those actions.
4. Check who can still read the old application's saved results. The new
   audience only controls the new report. Organization members who meet
   the old application's dataset access requirements keep access to its
   results even after revocation.
5. If the old application can stop permanently, an organization owner or
   admin can select **Revoke mandate** on its page. You cannot restart
   the suspended application. Revocation cancels queued and running work,
   pending events and actions, and withdraws unsent action emails. It cannot
   recall messages already sent.

### Upgrade to required runtime-token claims

The MCP gateway now refuses a runtime token without an ISO 8601 UTC expiry or
with a missing, empty or non-string identity claim. There is no compatibility
window for older tokens without an expiry. Both current runtime mint paths
already include these claims, so their unexpired tokens remain valid without a
secret change.

Restart runtimes that still hold older tokens without an expiry. Finish the
backend rollout before you rely on this restriction, because an older backend
still accepts those tokens. Drain and replace each backend as described above;
do not keep an older replica as a compatibility path. Browser access and
refresh tokens are not runtime tokens and do not change in this upgrade.

### Start v2 with an empty database

An upgrade of an existing database to v2 is not supported. Migration `117`
removes the schema of WorkOS sign-in and of PII detection and converts no data.
On a database with data, the migration stops if a member has no local account or
if a file waits for a scan. If it runs, a file that a PII scan blocked can
become readable.

Reset the database, the file storage and Redis. Then run the migration job and
complete [first setup](architecture/local-accounts.md#first-setup).
Use `auth:create-organization` for each additional tenant.
Use the CLI from the same release as the migrated database.

### Upgrade to execution stopping and the checkpoint fence

Migration `093` adds the lease state `stopping`, the owner columns of
`runtime_sessions`, and their indexes. The new release also fences checkpoint
writes ([runtime](architecture/runtime.md#write-fence)). While backends of the
earlier release still run:

- Their admission treats a `stopping` lease as free and replaces it, and their
  release does not end a `stopping` lease. A turn that a new backend stops on an
  old backend keeps the session busy until the lease expires
  (`SESSION_EXECUTION_LEASE_MS`).
- They write checkpoints with no fence, so their late writes are not refused.
- Their runtime rows have no owner. The new sweep ends such a row only after
  24 hours without an update.

A turn of a new backend is fenced also when an old backend replaces its lease.
After every backend runs the new release, every checkpoint write is fenced.

### Upgrade to project schedules

Migration `106` adds `scheduled_jobs.project_id` and two pause reasons
([project schedules](architecture/runtime.md#project-schedules)). While
backends of the earlier release still run:

- Their job routes ignore `projectId`, so a job that they save is a personal
  job.
- Their scheduler does not read `project_id`. It runs a project job as a
  personal job of its creator: in a personal chat, with the creator's personal
  tools and connections, and with no project input.
- Their gateway offers no project tool to a scheduled turn.

The scheduler of any replica can claim a due job, and no server setting turns
project jobs off. So finish the backend rollout before members create project
jobs. The job form of the new frontend reads its project list with
`GET /projects?editable=true`, which an earlier backend refuses (400), so the
selector shows no project while a request reaches such a backend. A save that
reaches an earlier backend makes a personal job.

### Upgrade to Pi Durable storage (migrations 107–110)

This release replaces LangChain/LangGraph/Deep Agents with Pi Durable storage
in `public.pi_durable_*` (migrations `107`, `109` and `110`) and drops the legacy
`deep_agents` schema (migration `108`).

- Backup first: take a verified PostgreSQL backup (`pg_dump` or snapshot)
  before running the migration job; migration `108` runs
  `DROP SCHEMA IF EXISTS deep_agents CASCADE` and cannot be reversed in place.
- Clean cutover: drain and stop all older Deep Agents backend replicas before
  running the migration job. Migration `108` drops the `deep_agents` schema and
  its tables; older replicas cannot serve turns once `108` commits.
- Existing personal chats: when a pre-cutover personal session receives its
  first turn after the upgrade and has no `pi_durable_entries` yet, the adapter
  seeds the Pi Durable conversation once from the saved user/assistant
  transcript in `public.messages`. Prior LangGraph internal tool-call history
  and in-flight `deep_agents` checkpoints are not migrated.
- Rollback: rolling back to a Deep Agents release after migration `108`
  requires restoring PostgreSQL from a backup taken before `108` ran.
- Migration `110` adds the nullable `pi_durable_sessions.publication` column,
  which records what `messages` already shows for each Pi Durable session. It
  marks the Pi Durable sessions that exist when it runs (only a pre-release
  build makes them), so their history is not shown again.
- Durable wakeups: set `PI_DURABLE_WAKE_WORKER_ENABLED=true` only after all
  replicas run this release (including migrations `109` and `110`).

### Upgrade to application events and actions (migration 116)

1. Run the migration job.
2. Replace every backend, every application worker (`application-worker.ts`),
   then the frontend.
3. Only then approve a release that has an email action or an event condition.

An older worker ignores both: it publishes the report, sends no email and does
not check the condition. An older backend or frontend cannot read a run with the
status `awaiting_approval`, so its application page fails until you replace it.

A sender of webhooks must reach `POST /webhooks/*` on the backend. The IP limit
uses the client IP, so set `TRUST_PROXY` for your proxy
([rate limits](architecture/data.md#rate-limits-and-quotas)).

### Upgrade to `deepagents` 1.17

This release has no migration. It changes how checkpoints store messages and
what runs after a declined approval.

- Checkpoints store the `messages` of a personal session as deltas
  (superseded by [Pi Durable storage](architecture/runtime.md#durable-storage-and-wake-worker)). Existing threads
  continue. Their next turn on a new backend starts to write deltas.
- A backend of an earlier release reads a thread with deltas only if that
  release has `@langchain/langgraph` 1.5.1 or later (`deepagents` 1.17.0 release
  notes). This applies during a rolling upgrade and after a rollback. An older
  LangGraph reads such a thread as a thread with no messages. The release
  before this one has `@langchain/langgraph` 1.7.6. This repository has no test
  for a mix of releases.
- Approvals: when the user declines one call of a step, the approved calls and
  the calls that need no approval of that step now run
  ([approvals](architecture/approvals.md)). In earlier releases they did not
  run.

### Migration limits

The migration job runs the migrations, the role setup and the grants on one
connection, with `application_name` `cogniplane-migrate`. `applyMigrations`
(`apps/backend/src/scripts/migrate-lib.ts`) sets two limits on that connection:

- No statement timeout. A constraint validation or a backfill on a large table
  can run for many minutes. The 30-second statement timeout of the backend
  pools (`lib/db.ts`) does not apply. The runner also clears a
  `statement_timeout` that the server, the database or the role sets. A
  migration file can set its own limit with `SET LOCAL statement_timeout`.
- A lock wait stops after 10 seconds (`lock_timeout`). This applies to the
  migration lock (another migration job) and to each table lock that a
  migration waits for. The migration then rolls back and the job fails.
  Migrations that committed before it stay applied, and the next run starts
  at the failed file. Run the job again when the sessions that held the lock
  have ended.

A long migration keeps its table locks until it commits. Backend queries that
conflict with those locks wait, and fail after their 30-second statement
timeout. Run a long migration when traffic is low.

Migration 098 replaces the foreign key from project file versions to files
and checks all existing versions. It holds locks on both tables until commit.
On a large installation, schedule it during a quiet period because project
file reads and writes can wait for validation to finish.

Migration 102 builds two indexes on `messages`. Turns cannot save messages
until it commits. On a large installation, build the indexes first
([admin session queries](architecture/data.md#admin-session-queries)).

Migration 103 builds one index on `artifacts`. Uploads and other file writes
wait until it commits, for 15 minutes at most: a longer build fails and
changes nothing. On a large installation, build the index first with `CREATE
INDEX CONCURRENTLY` and the same name (the definition is in the migration
file).

Migration 105 builds an index on `sessions` and reads all files of project
sessions once. Users cannot start or rename sessions until it commits, and
uploads to projects that have files wait for its last step. On a large
installation, build the index first ([project
list](architecture/data.md#project-list)). After every backend runs the
release, run `apps/backend/db/deferred/project-artifact-activity.sql` once
with `psql` and the migration credential.

To stop a running migration, cancel it on the server. The migration rolls back:

```sql
SELECT pg_cancel_backend(pid) FROM pg_stat_activity
WHERE application_name = 'cogniplane-migrate';
```

If you stop only the job process, PostgreSQL can continue the statement until
it ends.

## Scale out

Run several backends behind a load balancer, with Redis and shared file storage
(a bucket; local storage roots are per replica). Then any replica can serve any
request:

- The session execution lease in PostgreSQL allows one running turn per session
  across replicas.
- A reconnecting browser replays a running turn from Redis
  ([runtime](architecture/runtime.md#reconnect-and-stop)).
- The replica that runs the next turn rebuilds the agent and reconnects to the
  sandbox as described in [session
  types](architecture/runtime.md#session-types). Files that existed only in an
  expired or replaced sandbox are lost.
- Sticky sessions are not required.
- Database connections: each replica opens up to three pools (`db` and
  `privilegedDb`: `POOL_MAX` each in `lib/db.ts`; the turn control pool:
  `TURN_CONTROL_POOL_MAX` in `lib/db.ts`). Pi Durable storage shares `db` under
  `app_user` + RLS. Size PostgreSQL `max_connections` for their sum per replica
  plus the migration job (one connection) and operator tools.
- Durable wakeups: set `PI_DURABLE_WAKE_WORKER_ENABLED=true` (polled every
  `PI_DURABLE_WAKE_POLL_INTERVAL_MS`) to resume sleeping or crash-recovered
  personal Pi Durable sessions across replicas via fenced execution leases.

## Rotate secrets

- `MCP_UPSTREAM_SIGNING_ROOT_SECRET` (or `DATA_ENCRYPTION_SECRET` when it is
  unset): a change gives every proxy MCP server a new key ([get a
  key](mcp-proxy-signature.md#get-an-upstream-key)). Compute the new key of each
  upstream, give it to the upstream, then deploy; requests fail verification
  until both sides use the new key.
- `JWT_SECRET`, in three deployments, each finished on every replica before the
  next (`lib/jwt.ts` refuses an unknown `kid`):
  1. Add the new key for verification only: `JWT_VERIFICATION_KEYS={"<new
     kid>":"<new secret>"}`. Signing is unchanged.
  2. Sign with it: `JWT_SECRET=<new secret>`, `JWT_KEY_ID=<new kid>`,
     `JWT_VERIFICATION_KEYS={"<old kid>":"<old secret>"}`.
  3. After `REFRESH_TOKEN_TTL` (`apps/backend/src/lib/jwt.ts`), remove the old
     key from `JWT_VERIFICATION_KEYS`.

  Skipping step 1 rejects tokens that new replicas sign on old replicas;
  skipping the old key in step 2 signs every user out.
- `DATA_ENCRYPTION_SECRET`: cannot be rotated
  ([security](security.md#secrets-and-encryption)).
- Provider keys, SMTP credentials: replace and redeploy.

## Backups and restore

Back up together, at the same point in time. A simple method: stop the backends
(or run during a maintenance window), take `pg_dump` of the whole database and a
copy or snapshot of the bucket, check that both completed, then start the
backends. With continuous PostgreSQL backups, take the bucket copy at the same
recovery point and keep bucket versioning on. A versioned bucket keeps the old
versions of deleted objects: add a lifecycle rule that expires noncurrent
versions, or they stay.

What to back up:

- PostgreSQL, all schemas (`public`).
- The artifact and skill bundle bucket, or the local storage roots.
- The environment, at least `DATA_ENCRYPTION_SECRET` and `JWT_SECRET`. Without
  the same keys, encrypted values cannot be read.

Redis is not a backup target ([what it holds](architecture/data.md#redis)).

Example with the PostgreSQL client tools of the server's major version. The dump
has no owners or grants; the migration job recreates the runtime roles, their
passwords and grants:

```bash
pg_dump --format=custom --no-owner --no-acl "$MIGRATION_DATABASE_URL" > cogniplane.dump
# Restore into an empty database, then run the migration job (step 3 below).
pg_restore --no-owner --no-acl --dbname "$MIGRATION_DATABASE_URL" cogniplane.dump
```

Restore into a stopped environment:

1. Restore PostgreSQL and storage from the same point in time.
2. Set the same `DATA_ENCRYPTION_SECRET` and the same image version that took
   the backup. With local storage, restore files to the same
   `ARTIFACT_STORAGE_ROOT` and `SKILL_BUNDLE_STORAGE_ROOT`: skill revisions
   store absolute `file://` paths.
3. Run the migration job, then start the backends; `GET /ready` must return 200.
4. Check: sign in; open an old normal chat and send a turn (checkpoint); open a
   project file and download an artifact (storage); open a skill revision's
   files in Admin > Skills (bundles); run a turn with a tenant provider key
   (encrypted columns).

## Audit retention

No worker deletes `audit_events`. `tool_events` rows go only when trash or
scheduled session retention deletes their session (foreign-key cascade, [data
retention](architecture/data.md#retention-and-deletion)), or when the tenant is
deleted. A
restrictive RLS policy forbids deletes of `audit_events` for `app_user`, and
`maintenance_user` has only INSERT on it (`MAINTENANCE_GRANTS`). `app_user`
also cannot delete the tenant row, whose cascade would delete them ([tenant
deletion boundary](database-roles.md#tenant-deletion-boundary)). Run retention
as the migration role, in batches, on a schedule:

```sql
DELETE FROM audit_events WHERE id IN (
  SELECT id FROM audit_events WHERE created_at < now() - interval '365 days' LIMIT 10000);
DELETE FROM tool_events WHERE id IN (
  SELECT id FROM tool_events WHERE created_at < now() - interval '365 days' LIMIT 10000);
```

Repeat each statement until it deletes no row. Choose the interval from your
retention policy.

## Delete a tenant

`tenant:delete` (`services/tenant-deletion-service.ts`) first deletes the
tenant's rows and writes a receipt (`tenant_deletion_receipts`) in one
transaction, then removes storage objects and the durable runtime state of
each session (`pi_durable_*` rows, kind `runtime_thread`), which are queued in
`tenant_deletion_cleanup`. It does not change Redis unless you add
`--flush-redis` ([Redis](#redis-and-tenant-deletion)). It kills no E2B
sandbox: a sandbox of the tenant runs until E2B expires it
(`E2B_SANDBOX_TIMEOUT_MS` after its last turn start). It calls no other
provider either; the receipt only counts what stays there
([resources outside the database](#resources-outside-the-database)).

Objects: the queue gets the tenant's live storage locators and its storage
cleanup queues ([stored objects](architecture/data.md#stored-objects)). An
object that a live row of another tenant names stays
(`retainedSharedObjectCount`); a cleanup queue row of another tenant does not
keep it.

User rows: the transaction finds each user that a row of the tenant names,
also a former member with no membership left, and locks these `users` rows.
After the tenant's rows are deleted, it deletes each of these users that no
other row names (`row_counts.orphaned_users`). A user that a row of another
tenant still names keeps the `users` row, for example a member removed from
that tenant whose sessions or audit events stay there. User ids in JSON
payloads (for example `audit_events.payload`) are not checked.

```bash
MIGRATION_DATABASE_URL=... pnpm --filter @cogniplane/backend tenant:delete \
  --tenant-id <id> --confirm <same id> --request-id <ticket> \
  --third-party-disposition "<text>" --backup-disposition "<text>" \
  --maintenance-confirmed
```

In the backend image, run `node apps/backend/dist/scripts/delete-tenant.js` with
the same flags. Stop the backends first; `--maintenance-confirmed` states that
writes stopped.

The command prints the receipt. Status `completed` means the command's cleanup
queue is empty: the tenant's rows, storage objects and durable runtime state
are deleted. Older versions in a versioned bucket stay until its lifecycle rule
removes them. Any other status exits 1 and means some objects or runtime states are
still queued: run the command again with the same `--request-id`. A new request
id fails after the rows are gone, because the tenant no longer exists. A run
for a completed request does nothing and prints the same receipt.

`completed` says nothing about other providers. Sandboxes, Pipedream accounts,
OAuth grants and member credentials at other services are not revoked or
deleted.

### Resources outside the database

The transaction counts the tenant's resources at other providers before the
cascade deletes their rows, and stores the counts in the receipt's
`externalResources`. The value holds numbers only: no id, account label, token
or secret. A replay prints the stored counts. A receipt from a version before
the counts has `externalResources: null`: nothing was recorded, and a replay
cannot count, because the rows are gone. When a count is not zero, or the value
is null, the command writes a note to stderr.

| Field | What it counts | What stays at the provider |
|---|---|---|
| `e2bSandboxes` | Distinct `sessions.sandbox_id` values. | Each sandbox runs until E2B expires it. Some can be gone already. Project chats save no sandbox id ([sandbox](architecture/sandbox.md#e2b-sandbox)), so a project chat sandbox that a replica left running is not counted. |
| `jira.externalUserIds` | Distinct Pipedream Connect external user ids over the two groups below. | Jira accounts in Pipedream under each id, with the Atlassian tokens that Pipedream holds. |
| `jira.activeExternalUserIds` | Current ids (`user_jira_identities`, `user_jira_connections`). | As above. |
| `jira.activeExternalUserIdsWithoutSelectedAccount` | Current ids that no connection row names: an authorization started, and accounts can exist that no row lists. | As above. |
| `jira.selectedAccounts` | Distinct selected Pipedream account ids. Part of the current ids, not more resources. | As above. |
| `jira.retiredExternalUserIdsPendingCleanup` | Distinct retired ids whose remote delete did not finish (`user_jira_cleanups`). | No worker retries them: the cleanup rows are gone. |
| `jira.pendingCleanups` | `user_jira_cleanups` rows. One id can have more than one row. | As above. |
| `oauthConnections.github`, `.notion`, `.microsoft` | Connection rows. Each held an encrypted OAuth token. | The grant at the provider, until a member or a provider admin revokes it or the token expires. |
| `personalMcpCredentials` | `member_mcp_credentials` rows with a secret. | The member's credential at the upstream MCP server. Only its owner can revoke it. |

Organization credentials are not counted: model provider keys
(`tenant_org_settings`) and organization MCP server secrets
(`admin_mcp_servers`).

The receipt does not hold the Pipedream external user ids, and you cannot
compute them after the deletion. Each one is an HMAC of the tenant id, a user
id and a generation, and the user ids and generations were in the deleted
rows. To delete Pipedream accounts, read the ids before the run.

Order for `--third-party-disposition`:

1. Before the run, read the tables in the table above for the tenant as the
   migration role. Deal with what you can at each provider (for example,
   delete Pipedream accounts by external user id, or ask members to revoke
   the OAuth grant at GitHub, Notion or Microsoft).
2. Write what you did and what you leave in place in
   `--third-party-disposition`. The text is your statement; the command does
   not check it.
3. After the run, compare `externalResources` with that text. The receipt
   keeps the text of the first run, so record a difference and its follow-up in
   the deletion ticket.

### Redis and tenant deletion

Without `--flush-redis`, the command does not connect to Redis. The command
cannot remove only the deleted tenant's Redis keys: most keys do not name a
tenant (for example `refresh_family:<id>`). The tenant's keys (refresh-token
families, sign-in flows, rate-limit and quota counters) stay until they
expire. They give no access: token refresh and each request check the
membership in PostgreSQL (`checkAuthAdmission`, `lib/auth-admission.ts`), and
the membership is deleted. The receipt's `redisDisposition` starts with
`Redis not flushed`.

`--flush-redis` adds `FLUSHDB` on the database number that `REDIS_URL` selects
(`/2` in `redis://host:6379/2`; no number means `0`). It removes every key in
that database, for all tenants:

- Every user of every tenant is signed out.
- All rate-limit and daily turn quota counters start again from zero.
- Sign-in flows, step-up tokens and token-reuse detections that are not yet in
  the audit log are lost ([what Redis holds](architecture/data.md#redis)).
- Another service that uses the same database number loses its data.

Other database numbers on the same server do not change. Use the flag only
when the environment has its own Redis database and you accept these effects.
Without `REDIS_URL`, the command refuses `--flush-redis` before it deletes
anything.

Only the run that deletes the rows can request a flush. The receipt tells what
happened:

| `redisDisposition` starts with | Meaning |
|---|---|
| `REDIS_URL was not configured` | No Redis; nothing to flush. |
| `Redis not flushed: --flush-redis was not given` | Redis did not change. |
| `Redis flush requested` | The flush is queued and did not run yet. |
| `Redis database flushed` | The flush ran. |
| `Redis flush failed` | The flush is still queued. |
| `Redis not flushed: a flush is queued` | A run without `--flush-redis` found a queued flush and did not run it. |

To finish a queued flush, run the command again with the same `--request-id`
and `--flush-redis`. A run without the flag never flushes: it keeps the flush
queued and exits 1. This is also true for a request from a version before
`--flush-redis`. Such a version queued a flush whenever `REDIS_URL` was set,
and wrote `Dedicated environment Redis database flushed` before the flush ran.
A replay with `--flush-redis` for a request that has no queued flush does not
flush; it prints a note to stderr.

## Monitor

- `GET /health`: liveness; does not check dependencies.
- `GET /ready`: readiness; 503 when PostgreSQL does not answer in time, and
  during the shutdown (`routes/health.ts`). It does not check Redis: check it
  on its own (for
  example `redis-cli -u "$REDIS_URL" ping` answers `PONG`).
- `GET /admin/diagnostics` (admins; Admin > Runtime diagnostics): build
  metadata, uptime and runtime activity.
- Logs are structured (pino, level `LOG_LEVEL`) and drop credential URL
  parameters (`lib/sanitize-url.ts`); there is no metrics endpoint. The backend
  listens on `API_HOST`:`API_PORT`.

Alert on:

- Backend 5xx rate and startup failures.
- Redis unavailable: with `jwt`, sign-in and token refresh fail.
- Log lines `idle database connection failed`: PostgreSQL or the network
  closed an idle connection of the pool in field `pool`. The pool opens a new
  connection on the next query. Many lines in a short time mean a database
  restart, a failover or a network fault.
- `audit_events` auth failures (`event_type LIKE 'auth.%'`).
- `approvals` still `pending` after their TTL.
- `scheduled_job_runs` failures.
- Model cost: `messages.cost_usd` and the [spending
  ledger](architecture/model-spending.md).

Read-only checks (run as the migration role):

```sql
SELECT count(*) FROM approvals WHERE status = 'pending' AND expires_at < now();
SELECT count(*) FROM scheduled_job_runs WHERE status = 'failed' AND started_at > now() - interval '1 day';
SELECT status, count(*) FROM email_outbox WHERE status IN ('queued', 'failed') GROUP BY status;
SELECT count(*) FROM email_outbox WHERE status = 'queued' AND next_attempt_at < now() - interval '15 minutes';
SELECT count(*) FROM tenant_deletion_receipts WHERE status <> 'completed';
SELECT tenant_id, count(*) FROM model_spending_reservations WHERE status = 'unknown' GROUP BY tenant_id;
```
