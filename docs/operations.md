# Operations

Scope: upgrades, scaling, secret rotation, backups, audit retention, tenant
deletion and monitoring of a production install. Deployment is in
[self-hosting](self-hosting.md).

## Upgrade

1. Back up ([Backups and restore](#backups-and-restore)).
2. Run the migration job of the new release.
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

### Upgrade to removal records

Migration `091` adds `tenant_member_removals` ([roles](architecture/auth.md#roles)).
It also records the removals from before the upgrade. Each user with a
`tenant.member.removed` audit event and no membership in that tenant gets a
record, at the time of the latest event. WorkOS sign-in then refuses the user.
A user with a membership gets no record: the data does not show whether the
tenant wanted the user back. Limits:

- A removal with no audit event gets no record, so the next WorkOS sign-in adds
  the user again. Older builds wrote no event, and
  [audit retention](#audit-retention) can have deleted it. Remove such a user
  again after the upgrade.
- During the rollout, a backend of the earlier release removes a member
  without a record, and its WorkOS sign-in adds a removed user back.

After every backend runs the new release, run
`apps/backend/db/deferred/record-member-removals.sql` once with `psql` and the
migration credential. It records the removals again, and lists each member
whose membership started after their latest removal. For each listed member, an
owner or admin of that tenant decides; when the return was not wanted, they
remove the member again in Admin > People.

The file takes the membership lock of every tenant before it reads, in
`tenant_id` order, and keeps the locks until it commits. A WorkOS sign-in that
holds a lock when the file starts finishes first: its membership stays, and the
file lists it. A sign-in or member change that starts later waits for the
commit, so the sign-in of a removed user is then refused. While the file runs,
sign-ins and member changes of every tenant wait; a wait longer than the
30-second statement timeout of the backends fails that request. Run the file
when traffic is low. A lock wait of more than 5 seconds (`lock_timeout`), or a
deadlock with a tenant deletion that runs at the same time, rolls the file back
with no change; run it again. Do not run it while a backend of the earlier
release still runs: those backends take no lock and do not check the records.

### Upgrade to PII storage retries and the probe breaker

- Migration `096` adds `pii_scan_jobs.transient_retries`. It is additive.
  During a rolling upgrade, an older backend counts a storage retry of a new
  backend as a used attempt, so it can fail such a job early.
- The Redis PII breaker uses new keys (`pii:breaker:{<name>}:state` and
  `:failures`). Older and newer backends keep separate breaker state during the
  rollout. The old keys (`pii:breaker:<name>:state`, `:openedAt`, `:failures`)
  are not read after it; you can delete them.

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

### Upgrade to `deepagents` 1.17

This release has no migration. It changes how checkpoints store messages and
what runs after a declined approval.

- Checkpoints store the `messages` of a personal session as deltas
  ([checkpointer](architecture/runtime.md#checkpointer)). Existing threads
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

### Upgrade to native agent threads (staged transition)

Migration `107` adds three RLS-enforced tables in `public` (`agent_threads`,
`agent_thread_messages`, `agent_thread_files`) to hold personal-session state
under `app_user` (`services/agent-runtime/thread-store.ts`). It is strictly
additive: `deep_agents.*` and its `app_user` checkpoint grants stay unchanged,
and the existing Deep Agents runtime continues to serve all turns while the
native store and backfill are verified.

#### Write ownership during backfill

- **Sole writer before cutover (`AGENT_RUNTIME=deep-agents`, default)**: the
  legacy Deep Agents runtime owns all live personal-session writes
  (`deep_agents.*`). Keep all replicas on `AGENT_RUNTIME=deep-agents` during
  backfill; never mix `deep-agents` and `native` replicas against the same
  database, and never dual-write between `deep_agents.*` and `agent_threads*`.
- **Single-writer cutover (`AGENT_RUNTIME=native`)**: after draining legacy
  replicas and completing a final `--fail-on-busy` backfill pass, start all
  backend replicas with `AGENT_RUNTIME=native`. On each session's first native
  write, `PostgresAgentThreadStore.appendStep` and `compactSummary` set
  `agent_threads.native_owned = true`. Once `native_owned = true`, the native
  runtime owns that session's thread writes and backfill will never overwrite
  it. Permanent session deletion under `AGENT_RUNTIME=native` removes both
  `agent_threads*` and any residual pre-cutover `deep_agents.*` rows.

#### Running and retrying backfill

Run the backfill command with the migration credential after migration `107` has
been applied:

```bash
MIGRATION_DATABASE_URL=... pnpm --filter @cogniplane/backend db:backfill-agent-threads
```

In the backend image, run
`node apps/backend/dist/scripts/backfill-agent-threads.js`. Flags:
`--tenant-id <id>`, `--batch-size <n>` (default `100`), `--lock-timeout-ms <ms>`
(default `5000`), `--dry-run`, and `--fail-on-busy`.

How retries avoid duplicate or missing state:

- **Scope**: only personal sessions (`sessions.project_id IS NULL`) that have a
  root checkpoint (`checkpoint_ns = ''`) in `deep_agents.checkpoints`. Project
  sessions rebuild history from `public.messages` and are skipped.
- **Per-session atomic transactions**: each session converts inside one
  transaction (`services/agent-runtime/legacy-thread-backfill.ts`). An
  interrupted process, lock timeout, or mid-session error rolls back that
  session completely, leaving no partial messages, todos, or files. Earlier
  committed sessions stay intact.
- **Lock order and quiescence**: each transaction locks `tenants`
  (`FOR KEY SHARE`), `sessions` (`FOR SHARE`), and any `session_executions` row
  (`FOR UPDATE`), then checks for an active or stopping unexpired lease or a
  pending unexpired approval. Busy sessions are skipped (`skipped_busy`) rather
  than reading an in-flight turn.
- **Idempotency and catch-up**: `agent_threads.legacy_checkpoint_id` records the
  root `deep_agents.checkpoints.checkpoint_id` last imported.
  - Re-running when the legacy checkpoint has not moved skips the session
    (`skipped_up_to_date`) with no writes and no duplicate rows.
  - Re-running after additional legacy turns on a session whose
    `native_owned = false` atomically replaces `agent_thread_messages`,
    `agent_thread_files`, and the `agent_threads` head row in one transaction
    (`updated`), capturing the newer turns without duplicates or missing rows.
  - Re-running after a session has `native_owned = true` skips it
    (`skipped_native_owned`), preserving native turns.
- **Pre-cutover final pass**: before switching replicas to
  `AGENT_RUNTIME=native`, drain legacy replicas so no legacy turns are active
  and re-run with `--fail-on-busy` until `skippedBusy = 0` and `failed = 0`.

#### When rollback is safe

- **Before enabling `AGENT_RUNTIME=native` (during or after backfill)**:
  rollback to the legacy Deep Agents runtime is lossless and safe at any time.
  Backfill never mutates or deletes `deep_agents.*`, and migration `107` keeps
  all `deep_agents.*` tables and `app_user` grants intact. Returning to the old
  runtime preserves all legacy messages, tool exchanges, todos, summaries, and
  virtual files.
- **After switching dispatch to `AGENT_RUNTIME=native`**:
  `deep_agents.*` remains intact until a separate retirement release, so
  switching all replicas back to `AGENT_RUNTIME=deep-agents` immediately
  restores every session to its last **pre-cutover** legacy checkpoint without
  schema changes.
  Turns executed *after* cutover by the native runtime are written to
  `agent_threads*` (and the visible chat transcript in `public.messages`), not
  back to `deep_agents.*`: rolling back after native turns ran therefore drops
  post-cutover native-only context (internal tool exchanges, updated todos, and
  virtual files written after cutover) for those sessions until moving forward
  again, while keeping all pre-cutover checkpoint state and the saved
  `public.messages` transcript intact.
- **Legacy schema retirement**: do not drop `deep_agents.*` or remove
  `APP_USER_CHECKPOINT_GRANTS` until a later release after native cutover is
  verified, the rollback window has closed, and every legacy replica has
  drained.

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
it ends. The Deep Agents checkpoint setup (`setupDeepAgentsCheckpointer`) uses
a second, short-lived connection with the server's default limits.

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
- Database connections: each replica opens up to four pools (`db` and
  `privilegedDb`: `POOL_MAX` each in `lib/db.ts`; the turn control pool:
  `TURN_CONTROL_POOL_MAX` in `lib/db.ts`; checkpointer:
  `CHECKPOINTER_POOL_MAX` in
  `services/deep-agents/deep-agents-checkpointer.ts`). Size PostgreSQL
  `max_connections` for their sum per replica plus the migration job (two
  connections) and operator tools.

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
- `WORKOS_API_KEY`, provider keys, SMTP credentials: replace and redeploy.

## Backups and restore

Back up together, at the same point in time. A simple method: stop the backends
(or run during a maintenance window), take `pg_dump` of the whole database and a
copy or snapshot of the bucket, check that both completed, then start the
backends. With continuous PostgreSQL backups, take the bucket copy at the same
recovery point and keep bucket versioning on. A versioned bucket keeps the old
versions of deleted objects: add a lifecycle rule that expires noncurrent
versions, or they stay.

What to back up:

- PostgreSQL, all schemas (`public` and `deep_agents`).
- The artifact and skill bundle bucket, or the local storage roots.
- The environment, at least `DATA_ENCRYPTION_SECRET`, `JWT_SECRET`, and
  `PII_RETENTION_KEK` when a tenant keeps encrypted PII findings. Without the
  same keys, encrypted values cannot be read.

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
2. Set the same `DATA_ENCRYPTION_SECRET` and `PII_RETENTION_KEK`, and the same
   image version that took the backup. With local storage, restore files to the
   same `ARTIFACT_STORAGE_ROOT` and `SKILL_BUNDLE_STORAGE_ROOT`: skill revisions
   store absolute `file://` paths.
3. Run the migration job, then start the backends; `GET /ready` must return 200.
4. Check: sign in; open an old normal chat and send a turn (checkpoint); open a
   project file and download an artifact (storage); open a skill revision's
   files in Admin > Skills (bundles); run a turn with a tenant provider key
   (encrypted columns). No route decrypts retained PII findings, so this check
   cannot prove `PII_RETENTION_KEK`.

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
transaction, then removes storage objects and checkpoint threads, which are
queued in `tenant_deletion_cleanup`. It does not change Redis unless you add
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
queue is empty: the tenant's rows, storage objects and checkpoint threads are
deleted. Older versions in a versioned bucket stay until its lifecycle rule
removes them. Any other status exits 1 and means some objects or threads are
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
