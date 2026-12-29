# Frontend

Scope: structure of the Next.js app (`apps/frontend`) outside the chat: routes,
providers, API clients, data fetching, render errors, overlays and builds. The chat is in [chat
UI](chat-ui.md). Before you use a Next.js API, read `apps/frontend/AGENTS.md`:
this Next.js version differs from older ones.

## Routes (`src/app/`)

| Route | Purpose |
|---|---|
| `/` | Home with shared reports, outstanding publication reviews and service status |
| `/reports/[applicationId]` | Latest authorized result, history and maintainer contact |
| `/reports/[applicationId]/periods/[publicationId]` | One exact publication, including after sign-in |
| `/applications/[applicationId]`, `/applications/[applicationId]/publication` | Application work and publication review |
| `/?chat=1`, `/?session=…`, `/?newSession=1` | Chat, a linked session or a new session |
| `/sessions/archived`, `/artifacts`, `/projects` | Archived sessions, files, projects |
| `/settings/*` | Personal settings: overview, chat defaults (`capabilities`), connections, memories, scheduled jobs, security, skill updates, token usage, integration pages |
| `/admin/*` | Owners and admins; the navigation is `app/admin/admin-sections.ts` |
| `/login`, `/auth/*` | Sign-in, setup, forgot and reset password |
| `/mcp-app-sandbox.html` | MCP App sandbox page ([MCP Apps](mcp-apps.md)) |

## State and data

- `app/providers.tsx` mounts `AuthProvider` (`lib/auth-context.tsx`, which
  mounts the TanStack Query provider from `lib/query-provider.tsx`) and, inside
  it, `StepUpHost` (the shared step-up dialog) and the toast surface.
- Query keys are in `lib/query-keys.ts`. Invalidate by key prefix so that one
  change refreshes every related query.
- `lib/api-client.ts` holds the access token
  ([auth](auth.md#tokens-and-cookies)), refreshes it, orders session changes,
  and resends a request once after step-up. A 401 can trigger one retry
  after refresh. Writes retry only in the original session. Reads can use
  the new session after factor enrollment. Its token, refresh and session
  changes run in the session coordinator (`lib/session-coordinator.ts`); import
  them from `lib/api-client.ts`. Per-domain clients are `lib/*-api.ts`.
- `lib/api-client.ts` has one function for each kind of answer. A JSON answer
  goes through `requestJson`, which needs the shared schema of the answer and
  refuses a body that is not JSON or that the schema does not accept
  (`parseResponse`, `lib/validate-response.ts`). An answer whose body the
  caller does not use goes through `requestEmpty`. A stream or a download uses
  `fetchWithAuthRetry` and reads the `Response`. Do not cast JSON to a type.
- `AuthGuard` (`lib/auth-guard.tsx`) and `middleware.ts` only control rendering
  and redirects ([security](../security.md#frontend)).

## Shared reports

Home and the [reader](../../apps/frontend/src/components/reports/report-reader.tsx)
request [authorized results](applications.md#reading-a-shared-report) independently
of chat and worker availability. Both use a query scoped to the organization,
user, path and page visit. The browser requests fresh data on entry, focus,
page restoration and reconnection. Visible pages check again every 30 seconds.
A hidden or offline page clears its display. A failed check, including a
15-second request timeout, hides the old values until a check succeeds.

Only approved Week start and Week end or Period start and Period end date
pairs form a period heading. Other fields keep their labels. The trend
compares up to eight distinct periods with the same classification, title, definition and
single numeric measure. The selector remains available without a chart.

[Report actions](../../apps/frontend/src/components/reports/report-actions.tsx)
use the selected edition and its [reviewed permissions](applications.md#reviewed-uses).
A different edition or a failed access check clears the private question
and answer. The project picker shows the audience rule before publishing a
reference. The project overview checks access again when listing links.

Application and dataset lists, application details, publication reviews,
withdrawal previews and Home tasks use the same
access checks when the tab returns or stays open. A denied decision
clears the review. A draft can return after a focus check only for the
same account, application, evidence, decision and roster. Going offline
discards the review draft. Leaving the page closes the withdrawal preview.
A change to the withdrawal scope or impact requires a new reason.

[Report tasks](../../apps/frontend/src/components/applications/report-tasks.tsx)
appear on Home for the responsible person. A failed run links to
`/applications/[applicationId]?run=…`. The application highlights the linked
run in recent history. Only a current problem returned by the API can start
a retry. The [recovery form](../../apps/frontend/src/components/applications/refresh-recovery.tsx)
keeps CSV replacement and execution separate.

## Returning to a link

Middleware and the client guard pass one `returnTo` value to sign-in.
`lib/auth-destination.ts` allows workspace routes and the selection fields
each page uses. It drops unrelated query fields. An external address, an
auth page, a fragment or multiple targets resolve to Home. Update this
list and its tests when a new page needs to survive sign-in.

A reload keeps the destination in the URL. Sign-in, first setup, account
activation and second-factor enrollment continue only after the session
loads. Each page checks current access through its API. A missing chat link
never selects another chat. The password reset page can return to sign-in
with a destination supplied in its URL. Reset emails contain only the
standard reset link and start a separate visit.

## UI code

- Primitives (shadcn style) are in `components/ui/`; shared class tokens are in
  `lib/ui-tokens.ts`. Visual rules: `apps/frontend/DESIGN.md`; product intent:
  `apps/frontend/PRODUCT.md`.
- Logic that a component needs is in a sibling `*.logic.ts` file with its own
  tests.
- Overlays register frontend parts from `apps/frontend/src/overlays.ts`. See
  [overlays](../overlays.md).

## Render errors

An error that a component throws while it renders or in an effect goes to
the nearest error boundary. Boundaries do not catch errors in event handlers
or in async code; that code handles its own errors. A fallback never shows the
error text or stack, because they can hold message, tool or server details.

| Scope | Boundary | Recovery |
|---|---|---|
| Root layout | `app/global-error.tsx`: its own document, no providers, the saved theme | Try again, New session link |
| Route page | `app/error.tsx` | Try again, New session link |
| Chat of one session | `ChatRenderBoundary` (`components/workspace-main-state.tsx`), keyed by session id | Try again, New session in the same project; the sidebar and header keep working |
| Tool view, side panel view, file preview | `RenderBoundary` (`components/render-boundary.tsx`), keyed by the content | Try again; Close and the header keep working |

- Try again renders the same content once. Saved content that failed can
  fail again; nothing retries by itself.
- The New session link (`NEW_SESSION_HREF` in `lib/new-session-link.ts`)
  loads `/?newSession=1`. `useSessionList` removes the parameter, selects no
  session (not the linked, saved or first one), and clears the saved
  selection. The workspace then opens New session.
- Boundaries use `catchError` from `next/error`. The local ones call `reset`,
  not `retry`: their content renders in the browser and needs no server
  refresh.
- When the chat fails, the shell drops the running turn and live approvals
  that the chat reported. The session list still shows a turn that continues
  on the server.

## Add a page

- Core route: a folder under `src/app/` with `page.tsx`. A client page fetches
  with TanStack Query (a key from `lib/query-keys.ts`) through a `lib/*-api.ts`
  client that calls `requestJson` with the shared schema.
- Admin section: add it to `ADMIN_LIVE_SECTIONS` (`app/admin/admin-sections.ts`)
  and create `app/admin/<id>/page.tsx`. A moved page keeps its old URL in
  `ADMIN_SECTION_ALIASES`.
- Settings section: add it to `settings-sections.ts`; core components go in
  `settings-section-components.ts`. An integration section renders at
  `/settings/<id>` through the `[integrationId]` route.
- Overlay pages: [overlays](../overlays.md).

## Builds and variables

- `next dev` for development (`make dev`).
- `pnpm --filter @cogniplane/frontend cf:build`: Cloudflare Workers build
  (OpenNext). `docker/frontend.Dockerfile`: Node image.
- `NEXT_PUBLIC_*` values are built into the bundle and are public. Set them at
  build time; changing them needs a rebuild.

| Variable | Use |
|---|---|
| `NEXT_PUBLIC_API_URL` | Backend URL |
| `NEXT_PUBLIC_LOGIN_NAME`, `NEXT_PUBLIC_LOGIN_LOGO` | Optional public name and logo for all sign-in and setup pages. Use an installation name safe for every visitor. Place the logo in `public/brand` and set its path to `/brand/example.svg`. PNG and WebP also work. Use letters, digits, underscores or hyphens in the file name. Defaults to Cogniplane. |
| `NEXT_PUBLIC_MCP_APP_SANDBOX_ORIGIN`, `MCP_APP_PARENT_ORIGIN` | MCP App sandbox ([MCP Apps](mcp-apps.md#enable-render_interactive_ui)) |
| `NEXT_PUBLIC_DEV_USER_ID`, `NEXT_PUBLIC_DEV_TENANT_ID`, `NEXT_PUBLIC_DEV_AUTH_KEY` | `dev-headers` identity; development only |
| `COGNIPLANE_ALLOW_DEV_AUTH_IN_PRODUCTION_BUILD` | `1` lets a production build keep the dev identity (`next.config.ts` refuses it otherwise); only for the loopback Compose stack |
| `NEXT_PUBLIC_COPILOTKIT_INSPECTOR` | `1` shows the CopilotKit Inspector in local development |
| `NEXT_PUBLIC_BUILD_SHA`, `NEXT_PUBLIC_BUILD_DATE` | Build details shown in the UI (optional) |

The sandbox Worker setup is in [MCP
Apps](mcp-apps.md#enable-render_interactive_ui).
