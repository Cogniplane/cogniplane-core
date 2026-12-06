# Authentication and authorization

Scope: auth modes, tokens and cookies, request authentication, roles and WorkOS
sign-in. Local accounts, second factors, passkeys and operator commands are in
[local accounts](local-accounts.md). Email is in [email](email.md). Operator
setup is in [self-hosting](../self-hosting.md#authentication).

## Modes and sign-in types

| `AUTH_MODE` | Behavior |
|---|---|
| `dev-headers` | Development only; see the notes below. |
| `jwt` | Verifies backend-issued JWTs. On every request, reads role, tenant login type and the user's login path from `tenant_memberships`, `tenants`, `users`. Needs Redis ([startup rules](../configuration.md#startup-rules)). |
| `workos` | Earlier name for `jwt` with `AUTH_LOGIN_TYPES=workos`. |

`dev-headers`:

- It trusts `X-User-Id` and `X-Tenant-Id`. It has no sign-in sessions and no
  step-up.
- `X-Dev-Auth-Key` is checked only with
  `COGNIPLANE_ALLOW_DEV_HEADERS_ON_NON_LOOPBACK=1`.
- Startup rules: [configuration](../configuration.md#startup-rules).

Sign-in types:

- `AUTH_LOGIN_TYPES` enables `workos`, `local`, or both.
- Each tenant has one login type, `tenants.login_type`, set at creation and
  fixed by a trigger. A sign-in session's login path always equals its tenant's
  login type.
- `routes/auth-session.ts` is the shared session layer; WorkOS sign-in is in
  `routes/auth.ts`; local sign-in is in `routes/auth-local.ts`.

## Tokens and cookies

- Access token: HS256 JWT (`ACCESS_TOKEN_TTL` in `lib/jwt.ts`), `Authorization:
  Bearer`. Claims include `sub`, `tid`, `role`, `amr` (sign-in methods),
  `auth_time`, and for local accounts `sv` (security version); the header
  carries `kid`. Refresh copies `amr` and `auth_time`. `lib/jwt.ts`.
- Signing: `JWT_SECRET` under `JWT_KEY_ID`. Verification also accepts the
  secrets in `JWT_VERIFICATION_KEYS` (JSON of key id to secret), which allows
  rotation. See [operations](../operations.md#rotate-secrets).
- Refresh token: HS256 JWT (`REFRESH_TOKEN_TTL`), with `jti` and family id
  `fid`, in the httpOnly cookie `cogniplane_refresh` (`Secure`, `SameSite=None`,
  backend domain). Redis stores `jti` and family state; a Lua script consumes
  `jti` atomically. Reuse of a consumed `jti` after
  `REFRESH_ROTATION_GRACE_SECONDS` (code constant) revokes the family. A family
  also ends after `REFRESH_FAMILY_ABSOLUTE_LIFETIME_SECONDS`, however often it
  rotates. `lib/refresh-token-store.ts`.
- Only explicit sign-out deletes the refresh cookie. If `/auth/logout` cannot
  revoke the family, it returns 503 `logout_unavailable` and keeps the cookie.
- `/auth/refresh` and `/auth/logout` count per refresh family, apart from the
  per-IP sign-in limit ([rate limits](data.md#rate-limits-and-quotas)).
- The frontend keeps the access token in memory only (`lib/api-client.ts`),
  never in `localStorage` or `sessionStorage`. A reload uses the refresh cookie.
  A session-change gate keeps a refresh from sending a cookie that a sign-in or
  sign-out replaces. `lib/session-coordinator.ts` owns the token, the refresh
  and the gate, and documents their order; other code imports them from
  `lib/api-client.ts`.
- `cogniplane_session_hint` (`SameSite=Lax`) is a UI hint for redirects, not a
  credential.

## Request authentication

- `lib/auth-jwt.ts` checks every request except the exact public paths that it
  lists (query string removed before the match; helpers in
  `lib/auth-public-paths.ts`). Public paths depend on the enabled login types,
  passkeys and email. Integration OAuth callbacks come from the integration
  registry. `/auth/me` is not public.
- `GET /downloads/:token` is public: the single-use token is the credential.
- A valid JWT is not enough: the user must be a member of the tenant (403
  `not_a_member`).
- A session (`auth_time`) that started at or before the tenant's latest removal
  of the user gets 403 `session_revoked`, also when the membership exists
  again (`lib/auth-admission.ts`). `/auth/refresh` revokes the family of such
  a token, so each refresh family that existed at the removal ends.
- Request admission and `/auth/refresh` use `PrivilegedAuthStateLookup`
  (`services/tenant-member-store.ts`). Each membership read sends one SELECT
  on the maintenance pool, with tenant and user predicates and no cache. The
  normal app-pool store keeps its `withTenantScope` transaction and RLS scope.
- A database or pool error in the membership lookup gets 503
  `auth_unavailable` with `Retry-After`. It is not a 401, so the client keeps
  the session. `/auth/refresh` answers 503 `refresh_unavailable` in the same
  case.
- WorkOS refresh also checks the user's current active organization membership
  with the WorkOS API, before token rotation or a cached refresh response.
  When that read shows no active membership, a second read that requests the
  active, inactive and pending statuses must confirm it (without `statuses`,
  the WorkOS API returns active memberships only). A confirmed missing, inactive or pending membership
  causes a lasting local member removal, pauses scheduled jobs, stops active
  work, revokes the member's stored integration connections (as a removal in
  People does) and revokes that refresh family. Other families fail their next
  local membership check. This applies to owners too, but not to the last
  owner of the tenant: that refresh is refused with 403 `not_a_member` and its
  family is revoked, the membership, jobs and connections stay, and a
  `tenant.member.removal_refused` audit event records it (reason
  `workos_membership_inactive_last_owner`), so that an operator can act.
  WorkOS failures, and two reads that disagree, return retryable 503
  `refresh_unavailable` without rotating the token or removing the member.
- WorkOS revocation is checked at refresh, not on each access-token request.
  Until refresh detects the change, an access token can act until its
  `ACCESS_TOKEN_TTL` expires, and saved work can continue. Without a later
  refresh, background work does not detect a provider removal. Operators must
  remove the local member to stop it immediately. An IdP disable must reach
  WorkOS through Directory Sync or an organization membership deactivation;
  Cogniplane cannot observe an IdP change that WorkOS does not report. See the
  [WorkOS membership API](https://workos.com/docs/reference/authkit/organization-membership).
- CSRF: state-changing routes take JSON (artifact upload takes multipart); none
  accepts a form body from another site. Auth mutations (`/auth/callback`,
  `/auth/refresh`, `/auth/logout`, local sign-in, link, step-up and password
  routes) require `Origin` equal to `API_ORIGIN` (403 `csrf_origin_mismatch`)
  and refuse form bodies (415). `lib/browser-auth-origin.ts`.

## Roles

| Role | Rights |
|---|---|
| `owner` | All admin rights; owner-only settings ([tenant settings](data.md#tenant-settings)); member management |
| `admin` | Admin configuration, audit log, member management (not of owners) |
| `member` | Use sessions, projects, personal settings |

- Route guards: [development](../development.md#conventions) (`withAdmin` for
  `/admin/*`, `requireRole` elsewhere).
- Role change and removal, for local and WorkOS members (`PUT
  /tenant/members/:userId/role`, `DELETE /tenant/members/:userId`,
  `routes/tenant.ts`):
  - Only an owner assigns `owner` or `admin` or removes an admin. Nobody changes
    or removes their own membership, and an owner cannot be demoted or removed
    here.
  - A local target needs the manager's step-up.
  - Both run in `withSecurityChange`. After the commit, the member's interactive
    and scheduled turns stop, for local and WorkOS members.
  - Removal pauses the member's scheduled jobs; an owner reviews them before
    they run again. Then it deletes the member's explicit project roles and the
    membership, and records the removal in `tenant_member_removals`
    (`services/tenant-member-removal.ts`). The audit event counts the project
    roles that it deleted. A project with no owner left appears in Admin >
    Project owners ([projects](projects-and-files.md)).
  - A removal lasts, for local and WorkOS members. The tenant table decides
    membership after the first sign-in, as it decides roles: WorkOS sign-in
    refuses a removed user ([WorkOS sign-in](#workos-sign-in)), and admission
    refuses every session that started before the removal ([request
    authentication](#request-authentication)). A removal in one tenant does not
    change the user's membership of another tenant. Membership in the WorkOS
    organization does not change.
  - Re-admission of a removed user is not a feature. Nothing deletes a removal
    record. A future re-admission must keep `removed_at`: it is the time before
    which every session of the user stays refused.
  - Removals from before migration `091` get a record from their audit event,
    when the user has no membership now ([upgrade to removal
    records](../operations.md#upgrade-to-removal-records)).
  - The member's tool contexts stop in the commit, on every replica: each
    context lookup requires a current membership of its owner
    ([tools](tools.md#mcp-gateway)).
  - A removed local account ends for good; its identity row stays for audit.
- Owners and admins can read the sessions of every member of the tenant: `GET
  /admin/sessions`, `GET /admin/sessions/:sessionId` and its page routes
  (`/messages`, `/tool-results`, `/tool-events`) return message text,
  reasoning, plan and tool payloads (`routes/admin/admin-session-detail.ts`,
  `routes/admin/admin-session-timeline.ts`;
  [limits](data.md#admin-session-queries)). `GET /admin/artifacts` lists the
  files of members' personal chats, and `POST
  /admin/artifacts/:artifactId/download-token` downloads one (with an audit
  event); project files are in neither ([admin file
  index](projects-and-files.md#admin-file-index)). The session list shows alert badges
  (`services/admin-session-alerts.ts`: PII blocks and findings, rejected or
  pending approvals, errors). `GET /admin/users/:userId/skills-connections`
  shows a member's skills and connections.
  - Each request to the detail route or to one of its page routes writes one
    `admin.session.viewed` audit event in the transaction of the read
    (`routes/admin/admin-session-read-audit.ts`). The payload holds the
    session, the admin, the owner, the project (null for a personal chat),
    the part that the route returns (`detail`, `messages`, `tool_results` or
    `tool_events`), the position that a later page starts after (`after`) and
    the Trash state. When the event cannot be written, the
    request fails and returns no content. The session list writes no event:
    it returns no transcript. The event is in `audit_events`; Admin > History
    does not show it ([audit](data.md#audit-and-observability)).
  - A session in Trash stays readable by its id while it is in Trash: until
    its owner restores it or the retention job deletes it
    ([retention](data.md#retention-and-deletion); with retention off, it
    stays). So the Admin pages that link to a session (privacy activity,
    budget recovery, files) still open it. The detail response says that it is in Trash
    (`overview.trashed`, `overview.trashedAt`), the session page shows "In
    Trash" in place of "active", and the event has `trashed: true`. The
    session list does not show sessions in Trash.
  - No separate rule exists yet for the sessions of a project: an owner or
    admin reads them as other sessions, also in a project that they are not a
    member of, and the event names the project. Project files stay out of the
    admin file index (see above).
- WorkOS role at first sign-in: [WorkOS sign-in](#workos-sign-in).

## WorkOS sign-in

`POST /auth/callback` (`routes/auth.ts`) with provisioning in
`services/auth/workos-tenant-provisioning.ts`. Setup:
[self-hosting](../self-hosting.md#authentication).

- Input: `code` and `state` must be strings, and `code` can have at most
  `OAUTH_CODE_MAX_LENGTH` characters. Other bodies return 400
  `invalid_request`. A missing code returns 400 `missing_code`. A state that
  does not match the state cookie returns 400 `invalid_state`. A missing PKCE
  verifier cookie returns 400 `invalid_pkce_verifier`. The route sends the
  code to WorkOS only after these checks.
- The state and PKCE cookies are single use. Every answer after the rate limit
  deletes them.
- Refused code: if the WorkOS code exchange answers 400 with the OAuth error
  `invalid_grant`, the route returns 401 `invalid_code`. The user must start
  a new sign-in. The log line names no code, state, verifier or WorkOS answer.
- Other WorkOS failures of the code exchange return 500: network errors,
  WorkOS 5xx and 429 answers, and a refused client or API key.
- Organization: a hint counts only when it matches a membership. One membership
  selects that organization. Several return 409
  `organization_selection_required`, and the user signs in again with one. None
  returns 403 `no_organization`.
- One transaction writes the tenant, the user and the membership. The tenant
  name is set once; a rename in WorkOS does not sync.
- A tenant whose login type is not `workos` returns 403 `wrong_login_type`, and
  nothing is written.
- An email that belongs to another identity (another WorkOS user, or a local
  account) returns 409 `email_in_use`. Sign-in never binds an existing user row
  by email alone.
- Bootstrap: the first member must have the WorkOS role slug `admin` and
  becomes `owner`. An ordinary member, a missing role or an unknown role gets
  403 `owner_bootstrap_required`; the transaction writes nothing. Configure an
  authorized administrator's WorkOS role before their first sign-in. The
  membership lock serializes concurrent sign-ins, so an ordinary member cannot
  win ownership by signing in first. Later new memberships get `admin` for the
  WorkOS `admin` role, otherwise `member`. Existing memberships keep their
  stored role ([roles](#roles)). This does not repair owners created before
  this guard; operators must review them.
- A user that the tenant removed gets 403 `membership_removed` with fixed text,
  and nothing is written. The check runs under the tenant's membership lock
  (`services/member-authority.ts`), which the removal route also takes first.
  So a sign-in that overlaps a removal either commits first, and the removal
  then deletes its membership, or waits and is refused. The sign-in takes no
  row lock on an existing tenant before that lock.
