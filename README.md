# Cogniplane Core

[![CI](https://github.com/Cogniplane/cogniplane-core/actions/workflows/ci.yml/badge.svg)](https://github.com/Cogniplane/cogniplane-core/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Commercial license](https://img.shields.io/badge/commercial%20license-available-green.svg)](COMMERCIAL.md)

Cogniplane Core is a browser workspace for AI agents. Teams use it to work
with files, run scheduled jobs and share project chats. Administrators control
which models and tools members can use and which actions need approval.

## How Core 0.15 runs an agent

[Pi Durable](docs/architecture/runtime.md) runs in the Fastify backend and
saves standalone chat state in PostgreSQL. [Row-level security](docs/architecture/data.md#tenant-isolation)
isolates each organization's data, including chat state.
Each project turn starts with a fresh workspace and rebuilds the conversation
from saved messages, using the sender's project permissions.

- The backend calls the selected [model provider](docs/architecture/models.md#model-providers)
  with a tenant or platform key. The MCP gateway applies the organization's
  tool policies and adds credentials without exposing them to the model.
- Administrators can set [model spending limits](docs/architecture/model-spending.md)
  and scan prompts and supported files for [personal data](docs/architecture/pii.md).
  The audit log records tool calls and approval decisions. Core records
  [admin access to transcripts](docs/architecture/auth.md#admin-access-to-session-content)
  in `audit_events` only. These reads do not appear in Admin > History or
  project activity.
- Members can [preview files](docs/architecture/projects-and-files.md) in
  the browser, including PDF pages, CSV tables, DOCX text and XLSX worksheets.
  Supported models can also receive selected images.
- [Built-in integrations](docs/connectors.md) include GitHub, Notion and
  Microsoft 365. For GitHub, each member must select repositories in
  Settings > GitHub before the agent can use them. Existing Jira connections
  support reads. New Jira connections and site selection are disabled in 0.15.
- When command execution is enabled, shell and workspace file tools run in
  an isolated [E2B sandbox](docs/architecture/sandbox.md). The sandbox blocks
  outbound network access by default. When command execution is off, file
  tools use a virtual workspace and shell commands are unavailable.
- [Scheduled jobs](docs/architecture/runtime.md#scheduler) run in a personal
  chat or a project. Project jobs use the creator's current project access.
  Core denies actions that need human approval and lets the scheduled run continue.
- Each organization uses WorkOS or local accounts. Local accounts support
  TOTP and passkeys. Choose the sign-in method before creating the organization.
  WorkOS cannot confirm [protected changes](docs/architecture/sensitive-changes.md)
  in 0.15. These include changing enabled models, provider keys, MCP servers,
  agent instructions or approval settings, enabling integration access and
  releasing organization or project skills.

## Upgrading to 0.15

Follow the [upgrade instructions](https://github.com/Cogniplane/cogniplane-core/blob/0.15/docs/operations.md#upgrade)
for each release since your installed version. If you run a version before
0.14, finish replacing those backends before anyone creates a project job.
They can run it with the creator's personal tools and connections.

1. Back up PostgreSQL and verify the backup. Drain and stop all older backend
   replicas before running migrations. Migration 108 drops the old checkpoint
   schema. Saved messages remain. In-flight checkpoints and internal tool
   history do not transfer.
2. Run the migration job, then deploy the new backends and frontend. The
   optional Pi Durable wake worker is off by default. Enable it only after
   migrations 107–110 finish and all replicas run 0.15.

To roll back after migration 108, stop the backends, restore the pre-upgrade
backup and redeploy the previous images. Restoring the backup discards all
database changes made after that backup.

**[Approvals changed in 0.15](docs/architecture/approvals.md).** If you
decline a request, Core refuses it or the request expires, none of the tool
calls in that step run. This includes calls you already approved.

## Quickstart

Install Node.js 26, Corepack, Docker with Compose, `lsof` and Poppler.
Follow [getting started](docs/getting-started.md) to build your E2B template
and configure a model provider key. Run `make dev` and open
`http://localhost:3000`.

## Documentation

Start with [getting started](docs/getting-started.md) or the [architecture
overview](docs/architecture/overview.md). The map of all documents by task is in
[CLAUDE.md](CLAUDE.md#documentation-map).

## License

Dual license:

- [AGPL-3.0](LICENSE): use, modify and self-host. If you offer it as a network
  service, you must publish your changes under the AGPL.
- [Commercial license](COMMERCIAL.md) for other terms: `licensing@cogniplane.ai`.

Dependency licenses: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
[Cogniplane Cloud](https://cogniplane.ai/oss) is a hosted version of this code.

This repository holds the complete product, including the SharePoint overlay
under `private/` (AGPL; the `private` and `@cogniplane-private/*` names are
historical). Deployment credentials, infrastructure operations, the website
and business documents are elsewhere.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md); a signed CLA is required. Report
vulnerabilities as described in [SECURITY.md](SECURITY.md).
