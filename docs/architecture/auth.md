# Authentication and authorization

Scope: auth modes, tokens and cookies, request authentication and roles.
Sign-in, second factors, passkeys and operator commands are in [local
accounts](local-accounts.md). Email is in [email](email.md). Operator setup is
in [self-hosting](../self-hosting.md#authentication).

## Modes

| `AUTH_MODE` | Behavior |
|---|---|
| `dev-headers` | Development only; see the notes below. |
| `jwt` | Verifies backend-issued JWTs. On every request, reads the role and the account state from `tenant_memberships` and `local_identities`. Needs Redis ([startup rules](../configuration.md#startup-rules)). |

`dev-headers`:

- It trusts `X-User-Id` and `X-Tenant-Id`. It has no sign-in sessions and no
  step-up, so it refuses a role change and the removal of a member.
- At start, the backend creates the account and the membership of
  `LOCAL_DEV_USER_ID` in `local-dev-tenant`, without a password
  (`services/auth/dev-account.ts`). Another user id has no account, so its
  turns are refused.
- `X-Dev-Auth-Key` is checked only with
  `COGNIPLANE_ALLOW_DEV_HEADERS_ON_NON_LOOPBACK=1`.
- Startup rules: [configuration](../configuration.md#startup-rules).

In `jwt` mode, each person signs in with a [local account](local-accounts.md).
`routes/auth-local.ts` has the sign-in routes, and `routes/auth-session.ts` has
the session routes (`/auth/me`, `/auth/refresh`, `/auth/logout`).

## Tokens and cookies

- Access token: HS256 JWT (`ACCESS_TOKEN_TTL` in `lib/jwt.ts`), `Authorization:
  Bearer`. Claims include `sub`, `tid`, `role`, `amr` (sign-in methods),
  `auth_time` and `sv` (security version); the header carries `kid`. Refresh
  copies `amr` and `auth_time`. `lib/jwt.ts`.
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
  `lib/auth-public-paths.ts`). Public paths depend on passkeys and email.
  Integration OAuth callbacks come from the integration registry. `/auth/me` is
  not public.
- `GET /downloads/:token` is public: the single-use token is the credential.
- A valid JWT is not enough: the user must be a member of the tenant (403
  `not_a_member`).
- A token whose account is not active, or whose `sv` is not the account's
  current security version, gets 403 `session_revoked`
  (`lib/auth-admission.ts`). `/auth/refresh` revokes the family of such a token.
- Request admission and `/auth/refresh` use `PrivilegedAuthStateLookup`
  (`services/tenant-member-store.ts`). Each membership read sends one SELECT
  on the maintenance pool, with tenant and user predicates and no cache. The
  normal app-pool store keeps its `withTenantScope` transaction and RLS scope.
- A database or pool error in the membership lookup gets 503 `auth_unavailable`
  with `Retry-After`. It is not a 401, so the client keeps the session.
  `/auth/refresh` answers 503 `refresh_unavailable` in the same case.
- CSRF: state-changing routes take JSON (artifact upload takes multipart); none
  accepts a form body from another site. Auth mutations (`/auth/refresh`,
  `/auth/logout`, sign-in, link, step-up and password routes) require `Origin`
  equal to `API_ORIGIN` (403 `csrf_origin_mismatch`) and refuse form bodies
  (415). `lib/browser-auth-origin.ts`.

## Roles

| Role | Rights |
|---|---|
| `owner` | All admin rights; owner-only settings ([tenant settings](data.md#tenant-settings)); member management |
| `admin` | Admin configuration, audit log, member management (not of owners) |
| `member` | Use sessions, projects, personal settings |

- Route guards: [development](../development.md#conventions) (`withAdmin` for
  `/admin/*`, `requireRole` elsewhere).
- Role change and removal (`PUT /tenant/members/:userId/role`, `DELETE
  /tenant/members/:userId`, `routes/tenant.ts`):
  - Only an owner assigns `owner` or `admin` or removes an admin. Nobody changes
    or removes their own membership, and an owner cannot be demoted or removed
    here.
  - Both need the manager's step-up.
  - Both run in `withSecurityChange`. After the commit, the member's interactive
    and scheduled turns stop.
  - Removal pauses the member's scheduled jobs; an owner reviews them before
    they run again. Then it ends the account and deletes the member's explicit
    project roles and the membership (`services/tenant-member-removal.ts`). The
    audit event counts the project roles that it deleted. A project with no
    owner left appears in Admin > Project owners
    ([projects](projects-and-files.md)).
  - The member's tool contexts stop in the commit, on every replica: each
    context lookup requires a current membership of its owner
    ([tools](tools.md#mcp-gateway)).
  - A removal lasts. The account ends for good, and its identity row stays for
    audit. The new security version refuses every session that started before
    the removal. The email address stays in use, so a manager cannot add it
    again (409 `email_in_use`).
- Owners and admins read the sessions and the session files of every member of
  the tenant, project sessions included: [admin access to session
  content](#admin-access-to-session-content). `GET
  /admin/users/:userId/skills-connections` shows a member's skills and
  connections.

### Admin access to session content

An owner or admin of a tenant reads the content of each session of that
tenant through the Admin routes. This applies to a personal chat and to a
project chat. For a project chat, the project role of the caller and the
visibility of the project do not change the answer: it is the same for a
private project that the caller has no role in. Each read of content writes
an audit event that names the project. Reason:
[decisions](../decisions.md#d17-admins-read-project-sessions-with-an-audit-record).

The answer for each action, for a caller with `withAdmin` (owner or admin):

| Action | Routes | Private project, no project role | Organization project | Audit event |
|---|---|---|---|---|
| See the session header: owner, times, counts and alerts in the list; also the name and the project in the detail | `GET /admin/sessions`, `overview` of `GET /admin/sessions/:sessionId` | Permitted | Permitted | None for the list; the detail writes `admin.session.viewed` |
| Read the transcript (message text, reasoning, plan, tool payloads, approvals) | `GET /admin/sessions/:sessionId` and its page routes (`/messages`, `/tool-results`, `/tool-events`) | Permitted | Permitted | `admin.session.viewed` for each request |
| List the files of the session | `artifacts` of `GET /admin/sessions/:sessionId`, `GET /admin/artifacts` | Permitted | Permitted | `admin.session.viewed` for the detail; none for the index |
| Download a file | `POST /admin/artifacts/:artifactId/download-token`, then `GET /downloads/:token` | Permitted | Permitted | `admin.artifact.download_token_minted`, then `artifact_downloaded` |

- Code: `routes/admin/admin-session-routes.ts`, `admin-session-detail.ts`,
  `admin-session-timeline.ts`, `admin-artifact-routes.ts`
  ([limits](data.md#admin-session-queries), [admin file
  index](projects-and-files.md#admin-file-index)). The session list shows alert
  badges (`services/admin-session-alerts.ts`: rejected or pending approvals,
  errors).
- The scope is the tenant of the caller. Each query of an `/admin/*` route
  has the tenant predicate and runs under RLS as `app_user`, so an owner or
  admin of another tenant gets 404 for a session or file id of this tenant,
  and the lists return no row of another tenant. A cursor holds no tenant.
- A member gets 403 `admin_required` on each `/admin/*` route of the table,
  also the owner of the project. A refusal writes no event and gives no
  token.
- `GET /downloads/:token` is public: the token is the credential, for one
  download, until `ARTIFACT_DOWNLOAD_TTL_MS` ends
  ([download](projects-and-files.md#artifacts)). It reads the token before
  the tenant is known, so it runs on the privileged pool, not under RLS. Each
  part of its condition has an explicit tenant predicate that ties the token,
  the file, the session and the issuer to one tenant
  (`DOWNLOAD_TOKEN_GATING`).
- The admin role gives access through these routes only, and read access
  only:
  - On every other route the project role decides, for an owner or admin as
    for a member (`requireProjectAccess`, `sessionReadAccessSql`,
    `artifactReadAccessSql`). Without a project role, `GET
    /sessions/:sessionId/messages`, `GET /sessions/:sessionId/artifacts`, the
    artifact previews, `POST /artifacts/:artifactId/download-token` and `GET
    /projects/:projectId` return 404 for a private project.
  - An organization project gives each tenant member `organization_role`
    ([projects](projects-and-files.md#projects)). So an owner or admin reads
    it on the member routes as other members do.
  - The project library, instructions, members and settings have no Admin
    route. An owner or admin needs a project role to read or change them.
    Content of the library that a tool read during a turn is part of the
    transcript.
  - Admin > Project owners is not part of this rule. It shows the names of
    ownerless projects, and the owner or admin makes a current member the
    owner. The owner or admin can choose themselves; they then have a project
    role, with write access on the member routes. `project_owner_recovered`
    records the choice ([projects](projects-and-files.md#projects)).
- `admin.session.viewed`: each request to the detail route or to one of its
  page routes writes one event in the transaction of the read
  (`routes/admin/admin-session-read-audit.ts`). The payload holds the
  session, the admin, the owner, the project (null for a personal chat),
  the part that the route returns (`detail`, `messages`, `tool_results` or
  `tool_events`), the position that a later page starts after (`after`) and
  the Trash state. When the event cannot be written, the
  request fails and returns no content. The session list writes no event:
  it returns no transcript. The event is in `audit_events`; Admin > History
  does not show it ([audit](data.md#audit-and-observability)).
- File download: the token route writes
  `admin.artifact.download_token_minted` in the transaction of the token.
  The payload holds the file, the admin, the owner, the session and the
  project (null for a personal chat). `GET /downloads/:token` writes
  `artifact_downloaded` with the admin as the actor and the owner, the
  session and the project in the payload. The token event names the project
  of the session at the time of the token; the download event names it at
  the time of the download. The token works while its issuer is an owner or
  admin of the tenant and the download rule accepts the file
  (`DOWNLOAD_TOKEN_GATING`, `services/artifacts/artifact-store.ts`). It does
  not need a project role of the issuer or of the file owner.
- The recent activity of a project (`GET /projects/:projectId`,
  `AuditEventStore.listProjectActivity`) does not show the downloads of an
  owner or admin on the admin route, as it does not show
  `admin.session.viewed`. These reads are in `audit_events` only. A download
  by a project member on the member route still shows.
- A session in Trash stays readable by its id while it is in Trash: until its
  owner restores it or the retention job deletes it
  ([retention](data.md#retention-and-deletion); with retention off, it stays).
  So the Admin pages that link to a session (budget recovery, files) still open
  it. The detail response says that it is in Trash (`overview.trashed`,
  `overview.trashedAt`), the session page shows "In Trash" in place of "active",
  and the event has `trashed: true`. The session list does not show sessions in
  Trash. The files of a session in Trash stay in the admin file index and stay
  downloadable, for a personal and for a project chat.
- The detail response names the project (`overview.projectId`,
  `overview.projectName`), and so does each row of the admin file index. The
  session page and Admin > Files show the project and say that the caller
  needs no project role.
- Tests on PostgreSQL:
  `integration/admin-project-content-access.integration.test.ts` (private and
  organization projects, project members and non-members, owner and admin,
  another tenant, the member routes, the token after a role change).
