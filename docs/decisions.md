# Architecture decisions

Scope: why the system has its current shape. Each record states the decision,
the reason, and the rules that follow. Superseded records keep one line so the
history stays clear. Numbers are stable ids; a missing number was removed.
Current behavior is in the [architecture](architecture/overview.md) documents.

## Active

### D1. Backend owns policy; the runtime is a library

The backend owns auth, persistence, tool routing, policy and audit. The agent
loop (planning, subagents, interrupts, checkpoints) comes from an agent runtime
library instead of app code. Since D9 that runtime is Pi Durable in-process.

### D2. MCP gateway inside the backend

Tools run as HTTP MCP endpoints in the Fastify backend (`/mcp/:serverId`), not
as stdio child processes. One process enforces auth, redaction and audit, and
tools share connection pools.

### D3. PostgreSQL is the source of truth

History (`messages`) and agent state (the `pi_durable_*` tables) both live in PostgreSQL, so a
lost workspace or process cannot lose a conversation. Sandboxes and caches are
disposable: a file that exists only in a sandbox workspace, and was not saved as
an artifact, is lost when the sandbox expires.

### D4. Approval policy is a tenant choice with fixed exceptions

Tenants differ in how much review they want, so the native approval policy is a
tenant setting. Controls that protect other people or the user's own data
(Policy Center enforcement, D8, and memory consent) do not depend on it. Current
rules: [approvals](architecture/approvals.md).

### D6. Immutable skill revisions; activation is release and rollback

Immutable revisions keep exact review history, make release an explicit state
change, give runtimes and audit stable ids, and make rollback a normal
activation. The cost is a two-table model.

### D7. Skills are a read-only file library, not prompt text

Serving skills as files that the model reads on demand keeps the prompt small
and stable as tenants add skills, and keeps skill files out of the sandbox.

### D8. Policy Center: small rule model, tenant-level enforcement

Operators must reason about rules under incident pressure. Connector, role, PII
and per-rule enforcement concepts added state faster than control, so they were
removed. One tenant switch (monitor or enforce) lets admins test a whole rule
set on real traffic, then enforce it at once. Policy Center approvals use the
runtime's native approval wait, not a held HTTP response.

### D9. Pi Durable is the only runtime

The Codex, Claude Code, and LangChain/Deep Agents runtimes were retired in favor
of a single in-process `@earendil-works/pi-durable` + `@earendil-works/pi-ai`
runtime (`PiDurableRuntimeAdapter`). One runtime keeps event mapping, approvals,
durable storage under RLS, and the E2B sandbox contract in one place, with model
choice handled by `createMeteredModels`. Rules: `RuntimeAdapter` stays the
contract; the E2B template holds no agent code.

### D10. AG-UI from the in-process harness

The browser and scheduler consume AG-UI events mapped synchronously from the
embedded Pi Durable `Harness` (`PiLiveToAguiBridge`). Current contract:
[runtime](architecture/runtime.md#streaming-contract) and [MCP
Apps](architecture/mcp-apps.md#resource-contract).

### D11. E2B runs code only

E2B is the per-session execution environment; the agent loop and model
credentials stay in the backend, so a sandbox holds no secrets. Another sandbox
provider must keep per-session workspace isolation.

### D12. Two tenant isolation layers

Every tenant query has an explicit `tenant_id` predicate and also runs under
RLS, so one missing layer does not expose another tenant's rows. Mechanism:
[data](architecture/data.md#tenant-isolation).

### D13. Local accounts beside WorkOS; Redis with `jwt`

Tenants without an identity provider need sign-in, so local accounts exist next
to WorkOS, with one sign-in type per tenant. Revocable refresh tokens, sign-in
flows and throttles must be shared by all replicas, so `jwt` mode requires
Redis.

### D14. Step-up and owner notices for sensitive changes

A stolen admin token must not make a lasting change unseen. Step-up blocks it
for local sessions: a covered change needs a fresh proof bound to the action.
Cogniplane has no supported way to get a fresh proof from WorkOS, so a
protected data-route change, a weaker control and a skill release from a
WorkOS session are refused (403 `workos_step_up_unavailable`). With email on,
each covered change that commits queues an owner notice; with email off, the
audit event is the only record. A notice does not replace the proof.
Rules and limits: [sensitive changes](architecture/sensitive-changes.md).

### D15. Model spending is reserved before calls

Provider invoices arrive late and failed calls do not always report usage, so
admission reserves an estimate per turn and unknown usage blocks new turns until
an admin reconciles it. Rules: [model spending](architecture/model-spending.md).

### D16. PII checks fail closed on provider errors

When a tenant asks to block or transform personal data, a provider error must
not let that data through, so the check fails in those modes. Behavior per mode:
[PII](architecture/pii.md).

### D17. Admins read project sessions, with an audit record

An owner or admin of a tenant reads the header, the transcript and the files
of each session of the tenant, also in a private project that they have no
role in. Owners and admins already read personal chats. If a private project
were closed to them, a member could move a flagged chat into a private project
and remove it from review, as a member could with Trash. The role is a
governance role for the tenant, so a project does not limit it. The cost is
that a private project is not private from the owners and admins of its tenant.
To keep that cost visible, the access is read-only, it exists on the Admin
routes only, and each read of a transcript and each file download writes an
audit event that names the admin and the project. On every other route the
project role decides. Rules for each action:
[auth](architecture/auth.md#admin-access-to-session-content). By explicit Phase 2
exception for Governed Applications (`datasets.sensitivity = 'restricted'`),
ungranted tenant owners and admins do **not** bypass dataset access grants
(`dataset_access_grants` joined to live `tenant_memberships`); every permitted
restricted read emits `application.restricted_dataset_accessed`.

### D18. Application principal and run context

Every chat security control assumes a member inside a session (`uid`, `sid`,
`owner_security_version`, `session_executions`). A governed application belongs
to the enterprise, not to an individual account, and runs autonomously outside
any chat session. Mixing the two would let a background program inherit a
member's personal connections or stop working when one employee leaves, so
applications introduce a distinct principal and execution context:

- **Principal (`ApplicationPrincipalType`: `"member" | "application"`):** an application is
  `tenant`-scoped with designated maintainers and a revocable organization
  **mandate** (`mandate_version`) approved at publish time. It never borrows a
  member's session or account, and never reads personal chats or personal
  integration connections.
- **Execution (`execution_type: "session" | "run"`):** every trigger (`schedule`,
  `webhook`, `data_event`, `agent_call`, `manual`) creates one logical `run`
  with one or more `attempts` holding a fencing token and execution lease.
  `trigger_kind`, `human_presence` and nullable `initiated_by_user_id` record
  who or what started the run without granting the initiator's personal rights.
- **Release binding:** every run binds to an immutable `release_id`, revision
  hash, engine/template version and `mandate_version`, re-checked at admission
  and at transactional output publication.
- **Tokens and gateway dispatch:** run-scoped tokens carry the principal type,
  `tid`, `application_id`, `release_id`, `run_id`, `attempt_id`, `jti` and `exp`
  instead of `sid`/`uid`, leaving room for declared read requests from a later
  capability broker. HTTP `/mcp/:serverId` admission stays loopback-only;
  backend workers call a shared authorization and dispatch service with a
  verified run context rather than minting loopback HTTP tokens.
- **Subsystems updated for runs:**
  - *Tool execution context:* liveness checks the live application, active
    mandate version, release and attempt lease instead of `tenant_memberships`,
    `owner_security_version` and `session_executions`.
  - *MCP proxy signature:* bump the upstream header protocol before
    applications call proxy MCP servers so headers carry the principal type,
    `application_id` and `run_id` rather than forged `userId`/`sessionId`.
  - *Model spending reservations:* allow a `'application'` principal,
    `application_id`, nullable `session_id`/`user_id` and
    `turn_context = 'application'` for runs that invoke a model; executor and
    storage budgets stay separate.
  - *Audit events:* keep `session_id` and `user_id` nullable at the database
    layer and record the principal type, `application_id`, `release_id`, `run_id`
    and optional `initiated_by_user_id`.
- **RLS (`withTenantScope`) and worker deployment:** `withTenantScope` binds only
  `app.current_tenant_id` (`app_user`) and requires no member id. A worker
  claims a due run in a non-RLS queue step, then runs all tenant queries inside
  `withTenantScope` as `app_user`. The API server defaults
  `APPLICATION_WORKER_ENABLED=false` so runs execute in the standalone
  `apps/backend/src/application-worker.ts` process (with optional opt-in in-process polling for
  single-process deployments).
- **Revocation and departures:** a maintainer leaving the tenant does not
  stop the enterprise application or delete its outputs (the removed member
  immediately loses read access to outputs). Revoking or suspending the
  application's mandate or release invalidates active attempts on commit
  across all replicas, blocks transactional publication, and destroys active run
  sandboxes after commit.

### D19. Application release approval and two-person governance

An enterprise application acts without a user present in a session, so a
single stolen admin or owner token must not be able to publish or broaden an
unattended program unseen. Every active change to an application therefore goes
through an explicit **release** approval:

- **Release contents:** each immutable release holds the revision hash
  (canonical SQL query, typed input/output manifest, limits, engine and E2B
  template version), `mandate_version`, enterprise input contracts, declared
  actions and output destinations.
- **Two-person separation:** the release author/submitter cannot approve it. A
  second `owner` or `admin` approves, and the release stores the approver and
  their role at approval time. A manager without a grant for a restricted input
  still counts as the second person, and cannot approve before a data owner
  gives the grant. If such a manager did not count, a data owner could approve
  alone by not giving access to anyone. The same rule applies to the approval of
  an external action (D21).
- **Cooling-off for new roles:** because a WorkOS role change requires no
  step-up, a member newly promoted to `owner` or `admin` enters a cooling-off
  window (and triggers an owner notice) before they may approve a release.
- **One-admin tenants:** a local tenant with a single eligible owner/admin uses
  action-bound local step-up (`application.release_approve`). A WorkOS tenant
  with a single eligible approver cannot publish until a second eligible
  approver exists or a verified fresh WorkOS reauthentication flow exists
  (follow-up spike; see D14).
- **Admission and rollback:** every run re-checks the active release against
  current mandate and Policy Center restrictions before executing and before
  publishing outputs. Rolling back to an earlier release requires a new
  approval whenever the target release is wider than the current one; no
  automatic promotion is permitted, including for read-only applications.
- **Audit and notice:** every approval, rollback, and mandate revocation writes
  an atomic audit event and queues an owner notice ([sensitive
  changes](architecture/sensitive-changes.md#owner-notices)). Skill releases
  (D6, D14) remain separate from application releases.

### D20. Dataset storage, catalog, and enterprise output access

Customer datasets have arbitrary schemas that do not fit per-table migrations
in the application PostgreSQL database, and running heavy analytical queries on
the operational pool would contend with chat turns:

- **Immutable snapshots in object storage:** raw uploads and curated snapshots
  are stored as immutable objects (Parquet preferred; CSV uploads undergo RFC-4180
  shape, type, and tenant PII upload checks) in `ArtifactStorage` (`artifact_object`),
  with `datasets` and `dataset_snapshots` tables in PostgreSQL tracking version,
  schema, SHA-256 checksum, row count, byte size, `source_snapshot_at` and
  freshness limits.
- **Size-capped Gold outputs:** small tabular Gold results (`application_run_outputs`)
  stay in PostgreSQL for fast report rendering up to `manifest.maxOutputRows`
  (capped at 10,000 rows per release), with the complete JSON result stored in
  `ArtifactStorage` (`output_storage_key`) and checksum-verified.
- **Enterprise-owned single-scope access:** every application has one
  enterprise scope (`tenant`-owned); multi-team per-audience execution slicing
  and declassified cross-audience aggregates are deferred. Active tenant
  members read outputs, and every read, export and download re-checks live
  membership so removed or revoked members lose access immediately.
- **Deletion and retention:** every storage locator column (`storage_key`,
  `output_storage_key`) is registered in `STORAGE_LOCATOR_COLUMNS` and drained
  through `application_storage_gc` and tenant deletion ([data](architecture/data.md#stored-objects)).
  A replaced dataset snapshot keeps its file for 30 days by default, then only
  its row (version, checksum, dates) stays
  ([retention](architecture/data.md#retention-and-deletion)). Archived full run
  outputs stay until tenant deletion; error reports (`application_error_reports`) hold only
  structural descriptions and run/output references without duplicating raw
  dataset rows.
- **Backend abstraction:** the `Dataset` catalog contract now supports Phase 2
  `source_kind = 'proxy_mcp'` incremental ingestion, Bronze -> Silver PII
  tagging (`pii_summary_json` with multi-window CSV sampling), `restricted`
  dataset access grants, an opt-in `local_duckdb` interim executor alongside
  default `e2b_duckdb` (`APPLICATION_LOCAL_EXECUTOR_ENABLED=false`), and the
  extension interface for in-place warehouse reads and Apache Iceberg / DuckLake
  tables ([dataset-warehouse-and-lakehouse.md](architecture/dataset-warehouse-and-lakehouse.md)).

### D21. Autonomous application execution and Policy Center kill-switch

Once a release is approved under D19, the application runs **autonomously**
against its manifest-declared inputs without prompting for per-run approvals.
Reads and reports never wait. One case waits: an external action that the
approved release marks with `requiresApproval`. The report is published first,
and only the action waits, in the run status `awaiting_approval`. An approval
that expires causes no action ([approval](architecture/applications.md#approval)).

- **No inheritance of chat `scheduled` rules:** Policy Center rules scoped to
  `turnContexts: ["scheduled"]` exist for unattended chat prompts and do not
  block approved application runs.
- **Explicit kill-switch semantics:** Policy Center evaluates
  `turnContext: "application"` only as an organization-level override/kill-switch
  (explicit `block` rules matching `application` or a tool/category), alongside
  immediate mandate revocation on the application or release.
- **Per-application permissions stay in the manifest:** per-app and per-release
  bounds live in the approved release manifest, not in Policy Center rules,
  avoiding `MAX_WORK` explosions in policy-weakening checks.
- **Rolling-upgrade safety:** reader support for the `application` turn context
  ships before any writer persists `"application"` conditions in `policy_rule`.

### D22. Durable waits and events stay in PostgreSQL

Governed applications wait for events, retries and approvals. Temporal and DBOS
offer durable workflows for this. We use PostgreSQL rows instead:

- **What waits is small.** An event is a row with a next attempt time. An
  approval is a row with a deadline. Neither holds a process, so a restart loses
  nothing.
- **One transaction.** The snapshot and its event commit together, and so do the
  approval and its emails. A workflow engine with its own store would need an
  outbox between the two to give the same guarantee.
- **No new service.** Self-hosted installs run PostgreSQL already (D3). Temporal
  adds a server to run, back up and isolate for each tenant.
- **When to decide again:** a run needs several external actions with an order or
  a compensation between them, or a wait in the middle of a computation. Today a
  run has at most one action, and it comes last.

## Superseded

| Record | Replaced by |
|---|---|
| Codex `app-server` as runtime; one runtime process per session | D9 |
| Per-skill capability profiles | `tenant_settings` (2026-04), then D8 |
| Forwarding user tokens to external MCP servers | Removed 2026-09: service credentials, member credentials, signed proxy headers |
| Claude Code as a second runtime | D9 |
| Bundles installed into the runtime workspace; Codex-verified installs | D7 |
