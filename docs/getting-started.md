# Getting started

Scope: run Cogniplane Core on one machine for development. For a container
stack, see [Docker deploy](docker-deploy.md). For production, see
[self-hosting](self-hosting.md).

## Prerequisites

- Node.js 26 (`engines.node`). pnpm through Corepack: Node 25 and later do not
  include Corepack, so run `npm install -g corepack`, then `corepack enable`.
  `package.json` pins the pnpm version.
- Docker with the Compose plugin. `make dev` runs PostgreSQL in a container.
- `lsof` (the port check of `make dev` uses it) and Poppler: `pdftotext` (PDF
  text extraction; `PDFTOTEXT_BINARY_PATH`), and `pdfinfo` and `pdftoppm` ([PDF
  page previews](architecture/projects-and-files.md#pdf-page-preview)). On
  Linux, page previews also use `prlimit` (util-linux).

## Steps

```bash
git clone https://github.com/Cogniplane/cogniplane-core.git
cd cogniplane-core
corepack pnpm install --frozen-lockfile
cp apps/backend/.env.example apps/backend/.env
cp apps/frontend/.env.example apps/frontend/.env.local
```

For chat, set a [provider key](architecture/models.md#model-providers) in
`apps/backend/.env` or add one later in Admin > Models. For shell commands,
run `E2B_API_KEY=e2b_... make e2b-build` and set both `E2B_API_KEY` and
`E2B_TEMPLATE_ID` in the backend environment. Use the template id from the
build. For application runs, also set `APPLICATION_WORKER_ENABLED=true`
or start a [separate worker](architecture/applications.md#execution-availability)
with Redis.

Keep the defaults for the rest: `AUTH_MODE=dev-headers`, local database URLs. Do
not commit `.env` files.

```bash
make dev
```

`make dev` starts PostgreSQL, waits until it is healthy, runs migrations, then
starts the backend (`http://localhost:3001`) and the frontend
(`http://localhost:3000`).

## Check that it works

1. Open `http://localhost:3000`. In `dev-headers` mode there is no sign-in: the
   frontend sends `X-User-Id: local-dev-user` and `X-Tenant-Id:
   local-dev-tenant`. Users in `ADMIN_USER_IDS` (by default the dev user) are
   owners; others are members.
2. Check Home and open Projects. If you configured a model, open Chat,
   select a model and send "What files are in this workspace?". A tool card
   appears and the answer streams.
3. Open `http://localhost:3000/admin` for tenant settings, skills and MCP
   servers.
4. To see an approval: in Admin > Policies, add a rule `require_approval` for
   `write_artifact`, set enforcement to `enforce`, then ask the agent to write a
   file. The turn pauses at an approval card.

## Local accounts and email in development

`dev-headers` skips sign-in. To test local accounts, MFA, passkeys or email:

1. Stop `make dev`. Start Redis: `docker compose up -d redis`. For email, also
   start the mail catcher: `docker compose --profile mail up -d mailpit` (web UI
   on `http://localhost:8025`).
2. In `apps/backend/.env`, set `AUTH_MODE=jwt`,
   `REDIS_URL=redis://localhost:6379`, your own `JWT_SECRET` and
   `DATA_ENCRYPTION_SECRET` (the built-in defaults are refused), and optionally
   `WEBAUTHN_RP_ID=localhost`. For email: `SMTP_URL=smtp://localhost:1025`,
   `MAIL_FROM=...`, `SMTP_ALLOW_PLAINTEXT=true`.
3. In `apps/frontend/.env.local`, remove `NEXT_PUBLIC_DEV_USER_ID` and
   `NEXT_PUBLIC_DEV_TENANT_ID`.
4. Start `make dev` again, so that both servers load the new values.
5. On a fresh installation, get a setup code in a private terminal.

   ```bash
   MIGRATION_DATABASE_URL=postgres://postgres:postgres@localhost:5432/cogniplane \
     pnpm --filter @cogniplane/backend auth:setup-code
   ```

   Open `http://localhost:3000/login` and complete [first setup](architecture/local-accounts.md#first-setup).
   If setup is already closed, sign in with an existing owner or create a
   separate development organization with
   [`auth:create-organization`](architecture/local-accounts.md#operator-commands).

Startup rules for these values: [configuration](configuration.md#startup-rules).

## Troubleshooting

| Symptom | Fix |
|---|---|
| Port 3000 or 3001 in use | `make dev` needs both ports (`scripts/check-dev-ports.mjs`). Stop the other process. |
| `make dev` waits forever for PostgreSQL | Run `docker compose ps` and `docker compose logs postgres`. Port 5432 may be in use. If the log says `Error: in 18+`, the volume has PostgreSQL 17 data: see [upgrade from PostgreSQL 17](docker-deploy.md#upgrade-from-postgresql-17). |
| Migration `permission denied` | `MIGRATION_DATABASE_URL` must be a superuser URL. |
| Empty model list | No provider has a key, or Admin > Models turns the providers or models off. Set a key in `.env` and restart, or save a tenant key in Admin > Models; then check that the provider and models are on there. |
| Shell or file tools fail | `E2B_TEMPLATE_ID` must exist in the E2B account of `E2B_API_KEY`. |

Next: [development](development.md) for tests and checks;
[architecture](architecture/overview.md) for the code.
