# Security model

Scope: invariants that every change must keep, and cross-cutting controls
(secrets, HTTP headers, CORS, frontend). Reviewers: [threat
index](threat-index.md). Each subsystem document owns the details of its
controls. To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## Invariants

Each invariant has its own heading; link to it by name, not by number.

### Tenant data

Use `withTenantScope` and `app_user` for every tenant query. Use `privilegedDb`
only with a reason in a comment at the call site, and keep tenant predicates in
the query. Validate session access before any access to durable runtime state.
[data](architecture/data.md#tenant-isolation)

Runtime roles have explicit table and sequence grants. `app_user` can read
applied migration filenames through a view. The migration table and operator
deletion records are restricted to the migration role. New database
objects receive no runtime grant by default. Run the release's migration job
on every upgrade to remove obsolete grants. [database roles](database-roles.md#application-grants)

### Credentials

Never give user tokens, provider keys or upstream secrets to the model, the
sandbox, logs or tool events. The agent gets only a `toolContextId`; the gateway
injects credentials. [tools](architecture/tools.md#mcp-gateway)

### Identity

Take tenant and user only from authentication, the runtime token or the trusted
`_meta` entry, never from tool arguments or request bodies. A session or other
resource id from a request is a selection: load it with the authenticated tenant
and user and return 404 when they cannot read it (example: `POST /messages`,
`getReadable` in `services/session-store.ts`; the SQL access rules are in
`services/session-access.ts`).

### Approvals

Key resume values by interrupt id. Keep the Policy Center proof bound to
session, user, tool, server, tool context and argument hash, and single use.
[approvals](architecture/approvals.md)

The external action of a governed application takes its text and recipients only
from the approved release. The transaction that queues it checks the deadline,
the mandate, the active release and Policy Center again.
[applications](architecture/applications.md#approval)

### Sensitive changes

Data routes, weaker controls and skill releases need step-up (`requireStepUp`,
`DataRouteControl.writeWithStepUpIfWeaker`, or `requireStepUpForOverlay` in an
overlay) and queue an owner notice. [sensitive
changes](architecture/sensitive-changes.md)

### Revocation

A security change of a local account must stop its tokens, running turns, tool
contexts, scheduled jobs and personal connections. Its transaction takes the
sandboxes that the account's chats saved, and the server kills them after the
commit (limits: [sandbox](architecture/sandbox.md#e2b-sandbox)). [local
accounts](architecture/local-accounts.md#security-version-and-revocation)

### Sandbox

No command runs in a sandbox whose network the current turn did not confirm.
File tools check paths against the session workspace (lexically); shell commands
can read the whole sandbox, so the E2B VM is the boundary.
[sandbox](architecture/sandbox.md#e2b-sandbox)

### Public errors

Send the client only an error you classified as public, with an error code and
fixed text (`apiError`, `lib/http-errors.ts`). Neither `apiError` nor
`getErrorMessage` cleans text; never pass them the message of an unexpected SDK
or database error. Turn errors:
[runtime](architecture/runtime.md#sessions-and-turns)
(`clientSafeTurnFailureMessage`).

### Persistence

Pass tool events, audit payloads, saved widget data and Redis turn-replay events
through `redactSecrets()` (replay: `services/turn-event-log.ts`).

### Frontend boundary

The frontend is not a security boundary. `middleware.ts` and `AuthGuard` only
redirect and hide. Every rule is enforced in the backend.

## Secrets and encryption

- `lib/crypto-utils.ts`: AES-256-GCM with a scrypt-derived key; format
  base64(iv, ciphertext, tag).
- `DATA_ENCRYPTION_SECRET`:
  - Encrypts: tenant provider keys, connection tokens, MCP and member
    credentials, integration secret fields, TOTP secrets, webhook signing
    secrets, the email outbox.
  - Derives: the runtime token, recovery-code, login-throttle and default
    proxy-signing keys.
  - The full list is the users of the variable (`git grep DATA_ENCRYPTION_SECRET
    apps private`). Changing it makes all of them unreadable; there is no
    rotation tool.
- `PII_RETENTION_KEK`, not `DATA_ENCRYPTION_SECRET`, encrypts kept PII findings
  (reversible retention).
- `JWT_SECRET` signs tokens: [tokens](architecture/auth.md#tokens-and-cookies),
  [rotation](operations.md#rotate-secrets).
- Startup rules for secrets: [configuration](configuration.md#startup-rules).
- `redactSecrets()` (`lib/redact-secrets.ts`) removes Bearer and Basic
  authorization headers, URL user information, secret-like environment
  assignments (uppercase names) at line starts, and known
  token formats (the patterns in that file, for example JWTs, and the
  `keyPattern` of each model provider in `MODEL_PROVIDER_META`, for example
  `sk-ant-` keys) and credential query parameters in any string. It blanks string and array
  values of fields whose name matches its `SECRET_KEY_PATTERN`. Exceptions:
  numbers and booleans under those names stay; a nested object is walked, not
  blanked; paging fields (`pageToken`, `nextPageToken`, ...) stay.
  `lib/sanitize-url.ts` uses the same parameter list for logged URLs.
  A user name alone (no `:`) stays in a URL with an SSH scheme (`ssh`,
  `git+ssh`, `ssh+git`, `svn+ssh`), so git URLs such as `ssh://git@host/repo`
  stay correct.
  Environment rules accept optional `export`, quoted multiline values and
  escaped line breaks. An unmatched quote hides the rest of the value.
  A value that is one variable reference and nothing else (`$NAME`, `${NAME}`,
  with or without double quotes) stays. A default, a command substitution or
  text next to the reference is redacted, because it can hold a literal secret.
  Ordinary settings such as port, environment name and public keys stay.
  Lowercase and mixed-case names are source-code variables and stay, so tool
  results that the model reads and edits keep code such as `password = getpass()`.
  This is pattern-based protection, not a guarantee that every opaque secret
  can be recognized. The gateway also removes its configured upstream secret.
  New rules do not rewrite old database rows or durable runtime state. Remove any
  credentials already stored there and rotate credentials that were exposed.
- Each `redactSecrets()` rule must take linear time. It runs on the event
  loop, so a regex that reads a long run again from each start position lets
  one tenant's text stop the backend for all tenants. A new rule needs a
  large-input case in the child-process test of `redact-secrets.test.ts`.

## HTTP controls

- `POST /webhooks/:tenantId/:triggerId` is public. Its signature is the only
  proof of the sender, and the tenant in the path only selects the row to check
  ([signed webhooks](architecture/applications.md#signed-webhooks)).
- Every response, SSE included, gets `STATIC_SECURITY_HEADERS` (the list is in
  `lib/security-headers.ts`) and `X-Request-Id`.
- CORS (`lib/cors.ts`, `app.ts`): one exact origin, `API_ORIGIN` (the frontend
  origin), with credentials. Methods are the `CORS_ALLOWED_METHODS` constant in
  `lib/cors.ts`.
- CSRF: see [auth](architecture/auth.md#request-authentication).
- Input: route bodies are parsed with Zod (`lib/route-validation.ts`,
  `parseRequestInput`); invalid input returns a structured 400. Non-multipart
  bodies are capped at `MAX_REQUEST_BODY_BYTES`; uploads at
  `ARTIFACT_MAX_UPLOAD_BYTES`.

## Outbound requests

- URLs that must reach only public hosts (GitHub skill imports, marketplace
  manifests) use `lib/url-validation.ts`. Use the same for any new server-side
  fetch of a user-supplied URL:
  - At input: `httpsUrlSchema` and `isPrivateOrReservedHost`.
  - At fetch: `fetch` from `undici` with `dispatcher: ssrfSafeAgent`. The agent
    refuses a DNS answer with a private or reserved address and pins the
    connection.
  - `ssrfSafeAgent` is an `Agent` of the `undici` package. Node's global `fetch`
    bundles another undici version and may reject the agent or not apply it.
    Call `assertDispatcherAwareFetch` on an injected fetch, so the global one
    throws.
- Proxy MCP upstreams reject private and reserved hosts at admission and use
  `ssrfSafeAgent` at connect time by default. This applies to saved servers too.
  One update can keep a saved address that admission now refuses: it does not
  change the address and it leaves the server off
  ([tools](architecture/tools.md)).
  Self-hosted operators can set `MCP_UPSTREAM_ALLOW_PRIVATE_ADDRESSES=true` to
  connect servers on their own network. This disables the address restriction
  for every tenant, including connection tests. Enable it only when all tenant
  admins can be trusted with the backend's network access. Keep it off on
  hosted deployments and enforce outbound network limits as a second control.

## Frontend

- Token storage: [auth](architecture/auth.md#tokens-and-cookies).
- Markdown from the model renders through a sanitizing renderer. Do not add
  `dangerouslySetInnerHTML`; `components/ui/chart.tsx` uses it to write a
  `<style>` element from chart configuration.
- `app/auth/callback/page.tsx` is `force-dynamic`, so no host serves a static
  render that skips the token exchange.
- Generated UI and MCP App widgets are isolated: see [chat
  UI](architecture/chat-ui.md) and [MCP
  Apps](architecture/mcp-apps.md#isolation).

## Supply chain

- `pnpm-lock.yaml` locks all dependencies; the agent runtime packages
  (`@earendil-works/pi-durable`, `@earendil-works/pi-ai`,
  `@earendil-works/chord`) have exact versions.
- License gate: [contributing](../CONTRIBUTING.md#dependency-licenses).
  Dependency audit and secret scan: the `dependency-audit` and `gitleaks` CI
  jobs ([development](development.md#ci-gates)).
- Sandbox template packages: [sandbox](architecture/sandbox.md#e2b-sandbox).

## Known limits

- WorkOS protected data/control writes are blocked until fresh provider proof
  is supported. Provider membership revocation is detected at refresh, subject
  to IdP synchronization; background work alone does not poll WorkOS. WorkOS
  accounts have no local security version. See [sensitive
  changes](architecture/sensitive-changes.md#step-up) and
  [request authentication](architecture/auth.md#request-authentication).
- Sandbox network limits are listed in
  [sandbox](architecture/sandbox.md#sandbox-network).
- A manager who holds a reset link can set a member's password without the
  member's second factor. Send links only to the person they are for
  ([email](architecture/email.md)).
- Mail already handed to the SMTP server cannot be recalled.
- The MCP gateway does not stop a tool action whose last context check came
  before the commit of a security change. A proxy upstream can complete such a
  call after the change. See [tools](architecture/tools.md#mcp-gateway).
- A turn error with a 4xx status passes its message to the client, also from a
  provider SDK; see `clientSafeTurnFailureMessage` in
  [runtime](architecture/runtime.md#sessions-and-turns). It is an exception to
  [public errors invariant](#public-errors).
