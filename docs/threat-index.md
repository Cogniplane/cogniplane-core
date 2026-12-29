# Threat index

Scope: for security reviewers, each threat with its primary and second control.
The rules are in the [security model](security.md).

| Threat | Primary control | Second control |
|---|---|---|
| Cross-tenant data access | RLS with `withTenantScope` ([data](architecture/data.md#tenant-isolation)) | Explicit `tenant_id` predicates; restricted maintenance grants |
| Tenant data and audit trail erased through the application | No DELETE or TRUNCATE on `tenants` for `app_user` ([database roles](database-roles.md#tenant-deletion-boundary)) | Restrictive policy `tenants_no_delete` |
| Credential leak through the model | Model-blind tool context; gateway injects credentials ([tools](architecture/tools.md#mcp-gateway)) | `redactSecrets` on saved data; upstream secret scrubbing |
| Stolen access token | Short TTL; memory-only storage ([auth](architecture/auth.md#tokens-and-cookies)) | Step-up and owner notices for sensitive changes |
| Refresh token replay | Atomic `jti` rotation ([auth](architecture/auth.md#tokens-and-cookies)) | Family revocation on reuse |
| Account takeover after password change | Security version on tokens and tool contexts ([local accounts](architecture/local-accounts.md#security-version-and-revocation)) | Suspended connections and paused jobs; sandboxes of the account's chats killed |
| Forged MCP calls | Runtime token; trusted `_meta` context ([tools](architecture/tools.md#mcp-gateway)) | Proxy HMAC signature with nonce and body hash |
| Unapproved tool action | Interrupt before execution; single-use bound proof ([approvals](architecture/approvals.md)) | Policy Center enforce mode; approval TTL |
| Sandbox escape or exfiltration | E2B VM per session; default-deny network ([sandbox](architecture/sandbox.md)) | Workspace path guard; timeouts; no secrets in sandbox |
| Malicious upload or archive | Upload checks ([artifacts](architecture/projects-and-files.md#artifacts)) and archive checks ([skills](architecture/skills.md#import-and-lifecycle)) | Size limits; the backend runs `pdftotext` on PDFs with fixed arguments, a timeout and an output cap (`artifact-processor.ts`); PDF page previews run `pdfinfo` and `pdftoppm` with fixed arguments, a minimal environment, and size, page, raster, time and concurrency limits and an address space limit on Linux, and send the browser PNG images only ([PDF page preview](architecture/projects-and-files.md#pdf-page-preview)); image input reads only the image header in the backend and decodes no pixel data (`lib/image-info.ts`) |
| Server-side request forgery | Public-host URL validation; DNS-pinned `ssrfSafeAgent` ([outbound requests](security.md#outbound-requests)) | Proxy MCP URLs limited to admin input |
| Forged, repeated or flooding webhook | HMAC signature over the exact body, 5-minute tolerance, one answer for an unknown webhook and a bad signature ([signed webhooks](architecture/applications.md#signed-webhooks)) | Unique event key; IP limit before the signature check, webhook and tenant limits after it; step-up and owner notice to create a webhook |
| Application sends an email that nobody approved | Two-person release approval; deadline, mandate, release and policy checked in the transaction that queues the emails ([approval](architecture/applications.md#approval)) | Unique key for each action and recipient; recipients are members only; no report rows in the email |
| A team change exposes report history to an unapproved reader | Bind affected seats and account epochs to the preview and recheck [continuing audience approval](architecture/applications.md#team-report-audiences) at commit | Check live membership and [withdrawal](architecture/applications.md#result-delivery-and-withdrawal) on every read |
| A new or returning member reads editions from a closed audience | Bind the [closure](architecture/applications.md#close-a-continuing-audience) to current assignments and account epochs. End pending reviews. | Recheck the remaining assignments on delivery and intersect signed revisions on every read. |
| A paused calculation delivers after resume or an old link reveals a replacement | [Hold queued and in-flight runs](architecture/applications.md#report-lifecycle) under the application lock and require a fresh successor approval check | Check access to the successor separately and keep the original report link |
| Malicious widget | Opaque-origin iframe, CSP, origin-checked messaging ([MCP Apps](architecture/mcp-apps.md#isolation)) | Admin-approved domains only |
| Project member uses another member's turn to read that member's private data | Project turns get no memories, own chats or personal connections; the gateway checks the session at dispatch ([project chats](architecture/projects-and-files.md#project-chats-and-personal-data)) | Server-written author labels on rebuilt project history |
| Admin access to member data | Owner and admin roles only, in the caller's tenant only, read-only and on the Admin routes only; transcript reads and file downloads audited with the project, personal and project sessions ([auth](architecture/auth.md#admin-access-to-session-content)) | Membership checks on every request; a download token stops when its issuer loses the role |
| Event loop blocked by text scans | Linear-time `redactSecrets()` rules ([secrets](security.md#secrets-and-encryption)) | Size limits on chat text and MCP responses |
| Runaway model cost | Monthly limit and per-turn reservation ([model spending](architecture/model-spending.md)) | Unknown usage blocks new turns |
