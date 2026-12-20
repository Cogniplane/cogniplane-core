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
[auth](architecture/auth.md#admin-access-to-session-content).

## Superseded

| Record | Replaced by |
|---|---|
| Codex `app-server` as runtime; one runtime process per session | D9 |
| Per-skill capability profiles | `tenant_settings` (2026-04), then D8 |
| Forwarding user tokens to external MCP servers | Removed 2026-09: service credentials, member credentials, signed proxy headers |
| Claude Code as a second runtime | D9 |
| Bundles installed into the runtime workspace; Codex-verified installs | D7 |
