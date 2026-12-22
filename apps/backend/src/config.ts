import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod";
import { SESSION_TRASH_RETENTION_DAYS } from "@cogniplane/shared-types";

import { parseMailFrom, parseSmtpUrl } from "./lib/smtp-settings.js";

const envFilePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.env");
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const defaultArtifactStorageRoot = path.join(os.tmpdir(), "cogniplane-core-artifacts");
const defaultSkillBundleStorageRoot = path.join(os.tmpdir(), "cogniplane-core-skills");
const defaultSkillBundleCacheRoot = path.join(os.tmpdir(), "cogniplane-skill-cache");
const DEFAULT_DATA_ENCRYPTION_SECRET = "local-dev-data-encryption-secret-change-in-production!!";
const DEFAULT_JWT_SECRET = "local-dev-jwt-secret-change-in-production!!";
const jwtKeyIdSchema = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9._-]+$/);
const jwtVerificationKeysSchema = z.preprocess((value) => {
  if (value === undefined || value === "") return {};
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return value;
    }
  }
  return value;
}, z.record(jwtKeyIdSchema, z.string().min(32)).default({}));
const booleanFromEnvSchema = z.preprocess((value) => {
  if (typeof value === "string") {
    return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
  }

  return value;
}, z.boolean());

export const envSchema = z.object({
  // No flat default: the effective default depends on AUTH_MODE and is resolved
  // in loadConfig (dev-headers → IPv4 loopback; workos → dual-stack all-interfaces).
  // A flat loopback default would silently break networked deployments — an ALB
  // health check can't reach 127.0.0.1 inside an awsvpc task → rollback.
  API_HOST: z.string().optional(),
  API_PORT: z.coerce.number().int().positive().default(3001),
  API_ORIGIN: z.string().url().default("http://localhost:3000"),
  // Defaults to the restricted runtime role, so RLS applies by default.
  // Do not default to a superuser. A superuser bypasses RLS, and tenant
  // isolation depends on RLS.
  // Migrations need a superuser. Set MIGRATION_DATABASE_URL to one.
  // scripts/migrate.ts reads that variable.
  DATABASE_URL: z
    .string()
    .min(1)
    .default("postgres://app_user:app_user_password@localhost:5432/cogniplane"),
  // Unset leaves new tenants unlimited until an admin configures a policy.
  MODEL_SPENDING_MONTHLY_LIMIT_USD: z.coerce.number().min(0).max(1_000_000).optional(),
  MODEL_SPENDING_TURN_RESERVATION_USD: z.coerce.number().min(0.000001).max(1_000_000).default(1),
  LOCAL_DEV_USER_ID: z.string().min(1).default("local-dev-user"),
  ADMIN_USER_IDS: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().trim().min(1).optional(),
  // Platform-level fallback keys for the non-Anthropic model providers. A set
  // value satisfies the provider-presence check for ALL tenants (same
  // semantics as ANTHROPIC_API_KEY); otherwise the tenant's own stored key
  // decides. See MODEL_PROVIDER_META.envKey in @cogniplane/shared-types.
  OPENAI_API_KEY: z.string().trim().min(1).optional(),
  GOOGLE_API_KEY: z.string().trim().min(1).optional(),
  OPENROUTER_API_KEY: z.string().trim().min(1).optional(),
  // Z.AI (Zhipu / GLM) platform key. Reaches Z.AI's international
  // OpenAI-compatible API (base URL in MODEL_PROVIDER_META — the GLM Coding
  // Plan endpoint https://api.z.ai/api/coding/paas/v4 by default).
  ZAI_API_KEY: z.string().trim().min(1).optional(),
  // Fastify `trustProxy` value. Controls how `request.ip` is resolved from
  // `X-Forwarded-For`.
  //   - "false" (default): trust nothing — `request.ip` is the socket peer.
  //     Correct for direct exposure.
  //   - a comma-separated IP/CIDR list: trust those proxy addresses. This is
  //     the right setting behind a proxy — e.g. an ALB's subnets.
  //   - "true": trust every hop. Only when every network path to this server
  //     is already trusted.
  //
  // Numeric hop counts ("1", "2") are REJECTED at boot. Fastify removed them
  // as spoofable (GHSA-3m5p-2c4r-xxw2) and fails closed on them at runtime.
  TRUST_PROXY: z.string().trim().default("false"),
  // The titler turns thinking off, so this must be a model that accepts
  // `thinking: {type: "disabled"}` (Haiku 5.5 and 4.5 do; Opus 5.5 and
  // Sonnet 5.5 do not).
  SESSION_TITLER_CLAUDE_MODEL: z.string().trim().min(1).default("claude-haiku-5-5"),
  SESSION_TITLER_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
  // Optional operator-run endpoint for small background LLM jobs (for example,
  // session titling). When enabled, these jobs try the local endpoint first, then
  // fall back to the provider APIs. Raw user prompts stay in-perimeter, and titles
  // still work for tenants without provider keys. Wire-format semantics
  // match PII_LLM_WIRE_FORMAT: "ollama" hits <base>/api/chat (host root, no
  // /v1) and honors UTILITY_LLM_DISABLE_THINKING; "openai" hits
  // <base>/chat/completions (base ends in /v1).
  UTILITY_LLM_ENABLED: booleanFromEnvSchema.default(false),
  UTILITY_LLM_BASE_URL: z.string().url().optional(),
  UTILITY_LLM_API_KEY: z.string().trim().min(1).optional(),
  UTILITY_LLM_MODEL: z.string().trim().min(1).optional(),
  UTILITY_LLM_WIRE_FORMAT: z.enum(["openai", "ollama"]).default("ollama"),
  UTILITY_LLM_DISABLE_THINKING: booleanFromEnvSchema.default(false),
  UTILITY_LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  RUNTIME_GATEWAY_BASE_URL: z.string().url().default("http://localhost:3001"),
  // Background worker that polls `pi_durable_sessions` for sleeping or
  // crash-recovered Pi Durable sessions whose `wake_at <= now()` and advances
  // them under a fenced execution lease.
  PI_DURABLE_WAKE_WORKER_ENABLED: booleanFromEnvSchema.default(false),
  PI_DURABLE_WAKE_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(10_000),
  RUNTIME_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(5 * 60 * 1000),
  // Watchdog on a single turn's wall-clock duration. A
  // wedged turn (hung model call) otherwise pins the
  // session busy — 429 on every new message — until the sandbox dies at
  // E2B_SANDBOX_TIMEOUT_MS. On expiry the turn is failed with a terminal frame
  // and the sandbox is recycled (the next message bootstraps a fresh one).
  // Must comfortably exceed APPROVAL_REQUEST_TTL_MS (a pending approval can
  // legitimately stall a turn for that long) and stay under
  // E2B_SANDBOX_TIMEOUT_MS to be useful. 0 disables the watchdog.
  RUNTIME_TURN_TIMEOUT_MS: z.coerce.number().int().nonnegative().default(20 * 60 * 1000),
  // Lifetime of the HMAC-signed runtime token the runtime's MCP client
  // presents when calling back to /mcp/:serverId.
  // The token is the only link between a runtime and its tenant, user, and
  // session. If it leaks (workspace tarball, log line, snapshot), an attacker
  // can call MCP tools for the bound session until it expires.
  //
  // The TTL must outlive the longest realistic session because the token is
  // minted once at session bootstrap and not refreshed for the lifetime of
  // the runtime — the MCP client pins its Authorization header at session
  // start, so an in-place refresh would require tearing down and rebuilding
  // the runtime mid-session.
  // The idle timeout (RUNTIME_IDLE_TIMEOUT_MS) tears the runtime down when it
  // is inactive. A session with a turn every few minutes can still stay alive
  // indefinitely.
  // E2B_SANDBOX_TIMEOUT_MS limits the sandbox lifetime.
  //
  // 24 hours is the floor that comfortably exceeds long debugging sessions.
  // Reduce this value to 1 hour (3600000) only if you accept this limit. A
  // session that runs continuously for longer fails with `runtime_token_expired`
  // until it restarts.
  RUNTIME_TOKEN_TTL_MS: z.coerce.number().int().positive().default(24 * 60 * 60 * 1000),
  // Lifetime of the per-turn tool-execution context that the MCP gateway
  // resolves on every managed/proxy tool call. The gateway filters out expired
  // contexts, so this MUST outlive the longest turn — otherwise a turn running
  // past the TTL loses all managed MCP tool access mid-flight (every call fails
  // with -32000).
  //
  // "Longest turn" is NOT RUNTIME_TURN_TIMEOUT_MS. This TTL is wall-clock, but
  // the turn watchdog is not: it is paused for the whole time a human spends on
  // an approval (the checkpointed HITL loop disarms it around awaitDecisions). So a turn
  // that consumes its entire watchdog budget AND stalls on one approval lasts
  // RUNTIME_TURN_TIMEOUT_MS + APPROVAL_REQUEST_TTL_MS in wall-clock, which is
  // what the validation below requires this to exceed. Default: 35 min, one
  // margin above the 20-min watchdog plus a 10-min approval.
  TOOL_CONTEXT_TTL_MS: z.coerce.number().int().positive().default(35 * 60 * 1000),
  SESSION_EXECUTION_LEASE_MS: z.coerce.number().int().min(10_000).default(30_000),
  SESSION_EXECUTION_HEARTBEAT_MS: z.coerce.number().int().positive().default(5_000),
  APPROVAL_REQUEST_TTL_MS: z.coerce.number().int().positive().default(10 * 60 * 1000),
  ARTIFACT_STORAGE_BACKEND: z.enum(["local", "bucket"]).default("local"),
  ARTIFACT_STORAGE_ROOT: z.string().min(1).default(defaultArtifactStorageRoot),
  SKILL_BUNDLE_STORAGE_ROOT: z.string().min(1).default(defaultSkillBundleStorageRoot),
  SKILL_BUNDLE_STORAGE_BACKEND: z.enum(["local", "bucket"]).default("local"),
  SKILL_BUNDLE_BUCKET_NAME: z.string().trim().min(1).optional(),
  SKILL_BUNDLE_BUCKET_PREFIX: z.string().trim().default(""),
  SKILL_BUNDLE_CACHE_ROOT: z.string().min(1).default(defaultSkillBundleCacheRoot),
  ARTIFACT_BUCKET_NAME: z.string().trim().min(1).optional(),
  ARTIFACT_BUCKET_REGION: z.string().trim().min(1).default("us-east-1"),
  ARTIFACT_BUCKET_ENDPOINT: z.string().url().optional(),
  ARTIFACT_BUCKET_PREFIX: z.string().trim().default(""),
  ARTIFACT_BUCKET_FORCE_PATH_STYLE: booleanFromEnvSchema.default(false),
  ARTIFACT_BUCKET_ACCESS_KEY_ID: z.string().trim().min(1).optional(),
  ARTIFACT_BUCKET_SECRET_ACCESS_KEY: z.string().trim().min(1).optional(),
  ARTIFACT_BUCKET_SESSION_TOKEN: z.string().trim().min(1).optional(),
  ARTIFACT_MAX_UPLOAD_BYTES: z.coerce.number().int().positive().default(25 * 1024 * 1024),
  // HTTP-layer cap on non-multipart request bodies (JSON/raw). This is the
  // outer guard that bounds memory for an oversized POST before any field-level
  // schema runs. Generous enough for the largest legitimate JSON turn while
  // still rejecting body-bomb DoS. File uploads bypass this via the multipart
  // plugin's own `fileSize` limit (ARTIFACT_MAX_UPLOAD_BYTES).
  MAX_REQUEST_BODY_BYTES: z.coerce.number().int().positive().default(2 * 1024 * 1024),
  // Pino log level. Lets operators raise verbosity (debug/trace) for an
  // incident or lower it to cut log volume without a redeploy.
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  ARTIFACT_DOWNLOAD_TTL_MS: z.coerce.number().int().positive().default(15 * 60 * 1000),
  SKILL_BUNDLE_RETENTION_DAYS: z.coerce.number().int().min(0).default(30),
  SESSION_TRASH_RETENTION_ENABLED: booleanFromEnvSchema.default(true),
  SESSION_TRASH_RETENTION_DAYS: z.coerce.number().int().min(0).default(SESSION_TRASH_RETENTION_DAYS),
  SKILL_MARKETPLACE_MANIFEST_URL: z.string().url().optional(),
  SKILL_MARKETPLACE_CACHE_TTL_MS: z.coerce.number().int().positive().default(5 * 60 * 1000),
  // Exec'd (via execFile, fixed argv) against attacker-influenced PDFs. Pin the
  // basename so a typo or a stale env cannot point the PDF path at an arbitrary
  // script; the directory stays free for a non-standard install location.
  PDFTOTEXT_BINARY_PATH: z
    .string()
    .min(1)
    .default("pdftotext")
    .refine((value) => /^pdftotext([.-]|$)/.test(path.basename(value)), {
      message:
        "PDFTOTEXT_BINARY_PATH must point at a pdftotext binary (e.g. pdftotext, pdftotext.exe, pdftotext-24.02)"
    }),
  // PDF OCR for the PII scan runs these tools (execFile, fixed argv) against
  // uploaded PDFs, so their basenames are pinned the same way.
  PDFINFO_BINARY_PATH: z
    .string()
    .min(1)
    .default("pdfinfo")
    .refine((value) => /^pdfinfo([.-]|$)/.test(path.basename(value)), {
      message: "PDFINFO_BINARY_PATH must point at a pdfinfo binary (e.g. pdfinfo, pdfinfo.exe)"
    }),
  PDFTOPPM_BINARY_PATH: z
    .string()
    .min(1)
    .default("pdftoppm")
    .refine((value) => /^pdftoppm([.-]|$)/.test(path.basename(value)), {
      message: "PDFTOPPM_BINARY_PATH must point at a pdftoppm binary (e.g. pdftoppm, pdftoppm.exe)"
    }),
  // PDF page previews run pdftoppm under prlimit (util-linux) on Linux, so
  // the address space of one render has a limit. Same basename rule.
  PRLIMIT_BINARY_PATH: z
    .string()
    .min(1)
    .default("prlimit")
    .refine((value) => /^prlimit([.-]|$)/.test(path.basename(value)), {
      message: "PRLIMIT_BINARY_PATH must point at a prlimit binary (e.g. prlimit, /usr/bin/prlimit)"
    }),
  // PDF page previews: pdfinfo and pdftoppm runs at the same time in one
  // backend process, for all tenants.
  PDF_PREVIEW_MAX_CONCURRENT: z.coerce.number().int().positive().max(64).default(2),
  // Address space limit of one pdfinfo or pdftoppm run of a page preview, in
  // MiB. Applies on Linux only (prlimit). 0 turns the limit off.
  PDF_PREVIEW_MEMORY_LIMIT_MB: z.coerce.number().int().min(0).max(1024 * 1024).default(1024),
  TESSERACT_BINARY_PATH: z
    .string()
    .min(1)
    .default("tesseract")
    .refine((value) => /^tesseract([.-]|$)/.test(path.basename(value)), {
      message: "TESSERACT_BINARY_PATH must point at a tesseract binary (e.g. tesseract, tesseract.exe)"
    }),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  SESSION_CREATE_LIMIT_PER_USER_PER_WINDOW: z.coerce.number().int().min(0).default(10),
  SESSION_CREATE_LIMIT_PER_TENANT_PER_WINDOW: z.coerce.number().int().min(0).default(50),
  MESSAGE_LIMIT_PER_USER_PER_WINDOW: z.coerce.number().int().min(0).default(20),
  MESSAGE_LIMIT_PER_TENANT_PER_WINDOW: z.coerce.number().int().min(0).default(100),
  MAX_RUNNING_TURNS_PER_USER: z.coerce.number().int().positive().default(5),
  MAX_RUNNING_TURNS_PER_TENANT: z.coerce.number().int().positive().default(50),
  // Artifact upload (multipart POST /artifacts) — real storage + scan cost.
  ARTIFACT_UPLOAD_LIMIT_PER_USER_PER_WINDOW: z.coerce.number().int().min(0).default(20),
  ARTIFACT_UPLOAD_LIMIT_PER_TENANT_PER_WINDOW: z.coerce.number().int().min(0).default(100),
  // Agent project-draft creation (project_write_file and conflict drafts).
  PROJECT_FILE_WRITE_LIMIT_PER_USER_PER_WINDOW: z.coerce.number().int().min(0).default(20),
  PROJECT_FILE_WRITE_LIMIT_PER_TENANT_PER_WINDOW: z.coerce.number().int().min(0).default(100),
  // Scheduled-job creation (POST /me/scheduled-jobs) — each job later runs as a
  // synthetic turn that does NOT draw down the interactive turn quota, so it is
  // throttled at creation time here.
  SCHEDULED_JOB_CREATE_LIMIT_PER_USER_PER_WINDOW: z.coerce.number().int().min(0).default(10),
  SCHEDULED_JOB_CREATE_LIMIT_PER_TENANT_PER_WINDOW: z.coerce.number().int().min(0).default(50),
  // Hard cap on the number of scheduled jobs a single user may have at once
  // (each one fires recurring synthetic turns), independent of the per-window
  // creation rate limit. 0 disables the cap.
  SCHEDULED_JOB_MAX_ACTIVE_PER_USER: z.coerce.number().int().min(0).default(50),
  // Personal settings saves (PUT /me/settings/:section). Each save writes the
  // section row and an audit event.
  SETTINGS_WRITE_LIMIT_PER_USER_PER_WINDOW: z.coerce.number().int().min(0).default(20),
  SETTINGS_WRITE_LIMIT_PER_TENANT_PER_WINDOW: z.coerce.number().int().min(0).default(100),
  // Integration OAuth callbacks (GitHub, Notion, Microsoft). The callbacks are
  // unauthenticated, so the limit is keyed per source IP (used as both the user
  // and tenant subject) to throttle probing of forged state values.
  OAUTH_CALLBACK_LIMIT_PER_USER_PER_WINDOW: z.coerce.number().int().min(0).default(20),
  OAUTH_CALLBACK_LIMIT_PER_TENANT_PER_WINDOW: z.coerce.number().int().min(0).default(100),
  // Sign-in steps per client IP: WorkOS login and callback, local password,
  // link, second-factor, enrolment and passkey steps, and the local step-up
  // and password change. The per-email throttle of local accounts is separate.
  AUTH_SIGN_IN_LIMIT_PER_IP_PER_WINDOW: z.coerce.number().int().min(0).default(20),
  // POST /auth/refresh and /auth/logout per refresh family (one sign-in, shared
  // by the tabs of a browser). A request without a valid refresh token counts
  // per client IP. The default allows a browser that opens many tabs at once.
  AUTH_REFRESH_LIMIT_PER_FAMILY_PER_WINDOW: z.coerce.number().int().min(0).default(60),
  // Admin routes run the heaviest aggregate queries in the app. A compromised
  // admin account could hammer them without this limit. The limit is generous
  // enough for normal dashboard use (many panels load in parallel).
  ADMIN_QUERY_LIMIT_PER_USER_PER_WINDOW: z.coerce.number().int().min(0).default(300),
  ADMIN_QUERY_LIMIT_PER_TENANT_PER_WINDOW: z.coerce.number().int().min(0).default(1000),
  // GET /auth/organizations makes one WorkOS API call per membership. Left
  // unlimited, an authenticated user can amplify backend→WorkOS traffic until
  // WorkOS throttles the whole deployment.
  AUTH_ORGANIZATIONS_LIMIT_PER_USER_PER_WINDOW: z.coerce.number().int().min(0).default(20),
  AUTH_ORGANIZATIONS_LIMIT_PER_TENANT_PER_WINDOW: z.coerce.number().int().min(0).default(100),
  // One budget for the member reads that do heavy work on each call: the two
  // PDF text previews run pdftotext, and the MCP App resource route compiles
  // the runtime config, checks policy and can call the upstream server. The
  // three routes share these counters, so a client gets no more calls by
  // alternating routes.
  RESOURCE_READ_LIMIT_PER_USER_PER_WINDOW: z.coerce.number().int().min(0).default(20),
  RESOURCE_READ_LIMIT_PER_TENANT_PER_WINDOW: z.coerce.number().int().min(0).default(100),
  // The PDF page preview routes: one page count (pdfinfo) or one rendered
  // page (pdftoppm) per call. A person who reads a document asks for many
  // pages, so these routes have their own, higher budget.
  PDF_PAGE_PREVIEW_LIMIT_PER_USER_PER_WINDOW: z.coerce.number().int().min(0).default(120),
  PDF_PAGE_PREVIEW_LIMIT_PER_TENANT_PER_WINDOW: z.coerce.number().int().min(0).default(600),
  // Inbound application webhooks (POST /webhooks/:tenantId/:triggerId). The IP
  // limit counts every request before its signature is checked. The other two
  // count only requests with a valid signature.
  APPLICATION_WEBHOOK_LIMIT_PER_IP_PER_WINDOW: z.coerce.number().int().min(0).default(600),
  APPLICATION_WEBHOOK_LIMIT_PER_ENDPOINT_PER_WINDOW: z.coerce.number().int().min(0).default(120),
  APPLICATION_WEBHOOK_LIMIT_PER_TENANT_PER_WINDOW: z.coerce.number().int().min(0).default(600),
  TURN_QUOTA_PER_USER_PER_DAY: z.coerce.number().int().min(0).default(200),
  TURN_QUOTA_PER_TENANT_PER_DAY: z.coerce.number().int().min(0).default(1000),
  PROJECT_FILE_RETENTION_ENABLED: booleanFromEnvSchema.default(true),
  // Each scheduled run creates a session with its messages. The scheduler
  // worker deletes such a session this many days after its last activity, and
  // keeps the run's row and summary. At least 1 day: a shorter window could
  // delete a new session before its run writes the run row.
  SCHEDULED_SESSION_RETENTION_ENABLED: booleanFromEnvSchema.default(true),
  SCHEDULED_SESSION_RETENTION_DAYS: z.coerce.number().int().min(1).default(30),
  // Deletes the stored file of a dataset snapshot this many days after a newer
  // snapshot replaced it, unless a current or recent report uses it.
  DATASET_SNAPSHOT_RETENTION_ENABLED: booleanFromEnvSchema.default(true),
  DATASET_SNAPSHOT_RETENTION_DAYS: z.coerce.number().int().min(1).default(30),
  SCHEDULER_ENABLED: booleanFromEnvSchema.default(true),
  SCHEDULER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(30_000),
  SCHEDULER_MAX_CONCURRENT_JOBS: z.coerce.number().int().positive().default(2),
  SCHEDULER_JOB_TIMEOUT_MS: z.coerce.number().int().positive().default(300_000),
  // Poison-job guard: a job is auto-disabled once this many consecutive runs
  // fail (reset to 0 on any success), so a perpetually-failing cron can't
  // re-fire every tick forever. This is part of the scheduler's own resource
  // budget — scheduled turns deliberately do NOT draw down a user's interactive
  // rate-limit/turn-quota; the scheduler is governed by its concurrency cap and
  // this poison guard instead.
  SCHEDULER_MAX_CONSECUTIVE_FAILURES: z.coerce.number().int().positive().default(5),
  APPLICATION_WORKER_ENABLED: booleanFromEnvSchema.default(false),
  APPLICATION_WORKER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(5_000),
  APPLICATION_APPROVER_COOLING_OFF_MS: z.coerce.number().int().min(0).default(24 * 60 * 60 * 1000),
  APPLICATION_LOCAL_EXECUTOR_ENABLED: booleanFromEnvSchema.default(false),
  APPLICATION_LOCAL_EXECUTOR_PYTHON: z.string().trim().min(1).default("python3"),
  // Max queued `pii_scan_jobs` that one worker runs at the same time. Independent
  // of SCHEDULER_MAX_CONCURRENT_JOBS so PII async scans and cron jobs don't
  // share a single budget. The worker's PII drain runs whenever the async PII
  // path is wired, even when SCHEDULER_ENABLED=false.
  PII_SCAN_MAX_CONCURRENT_JOBS: z.coerce.number().int().positive().default(2),
  // `jwt` authenticates every request with a backend-issued token; the login
  // types it offers are in AUTH_LOGIN_TYPES. `workos` is an alias and
  // means `jwt` with AUTH_LOGIN_TYPES=workos. loadConfig resolves it, so the
  // rest of the backend sees only `jwt` or `dev-headers`.
  AUTH_MODE: z.enum(["jwt", "workos", "dev-headers"]).default("dev-headers"),
  // Comma-separated login types that AUTH_MODE=jwt enables: `workos`, `local`.
  // Each tenant has one login type, fixed at creation (tenants.login_type).
  AUTH_LOGIN_TYPES: z.string().trim().optional(),
  // Password hashes that one backend process computes at the same time. Each
  // Argon2id hash holds 19 MiB for about 30 ms on a libuv thread; a request
  // past the limit gets a retryable 503 instead of a queue that grows. The
  // default leaves 2 of the 4 default libuv threads for fs, dns.lookup and
  // zlib. See docs/architecture/local-accounts.md to tune it.
  LOCAL_AUTH_HASH_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(2),
  // Passkeys (WebAuthn) for local accounts are on only when this is set. The
  // relying-party id: the frontend's hostname (API_ORIGIN), or a parent
  // domain of it. Credentials are bound to it: changing it later makes every
  // registered passkey stop working.
  WEBAUTHN_RP_ID: z.string().trim().min(1).optional(),
  // The name that the browser and the authenticator show for this site.
  WEBAUTHN_RP_NAME: z.string().trim().min(1).max(64).default("Cogniplane"),
  // Email: security notices and links for local accounts (password changed,
  // second factor added or removed, manager reset), and the notice to every
  // owner of a data setting change (any login type). Set both or neither;
  // without them no email is sent. Needs AUTH_MODE=jwt. smtps://user:password@host:465 (TLS from the
  // start) or smtp://user:password@host:587 (STARTTLS is required).
  SMTP_URL: z.string().trim().min(1).optional(),
  // The sender: `no-reply@example.com` or `Cogniplane <no-reply@example.com>`.
  MAIL_FROM: z.string().trim().min(1).max(320).optional(),
  // Development only: lets smtp:// send without TLS, for a local test mail
  // server such as Mailpit. Refused when NODE_ENV is a production value.
  SMTP_ALLOW_PLAINTEXT: booleanFromEnvSchema.default(false),
  // Docker port publishing needs 0.0.0.0 *inside* the container, which the
  // dev-headers loopback guard below rejects; this is the operator opt-in.
  COGNIPLANE_ALLOW_DEV_HEADERS_ON_NON_LOOPBACK: booleanFromEnvSchema.default(false),
  // Shared secret required on every dev-headers request once the non-loopback
  // opt-in is set. Without it the only thing standing between a reachable port
  // and full cross-tenant impersonation is the assumed network boundary.
  DEV_HEADERS_AUTH_KEY: z.string().trim().min(16).optional(),
  DATA_ENCRYPTION_SECRET: z.string().min(32).default(DEFAULT_DATA_ENCRYPTION_SECRET),
  // Overrides the HKDF-derived root of the per-server keys that sign the
  // `X-Framework-Signature` header sent to proxy MCP upstreams
  // (lib/derived-secrets.ts). Each upstream gets only a per-server key derived
  // from this value (lib/mcp-proxy-signature.ts `proxyServerSigningKey`), never
  // this value. Setting it lets an operator rotate every per-server key without
  // touching the root secret that protects stored credentials. Unset falls back
  // to the derived value. It must be a value no upstream ever held.
  MCP_UPSTREAM_SIGNING_ROOT_SECRET: z.string().trim().min(32).optional(),
  // Boot refuses this variable. Upstreams once held this value and could
  // derive every per-server key from it. Use MCP_UPSTREAM_SIGNING_ROOT_SECRET.
  MCP_UPSTREAM_SIGNING_SECRET: z.string().optional(),
  // Self-hosted operators can permit LAN and loopback MCP servers. This grants
  // every tenant admin access to destinations reachable from the backend.
  MCP_UPSTREAM_ALLOW_PRIVATE_ADDRESSES: booleanFromEnvSchema.default(false),
  // Per-hop wall-clock budget for a proxy MCP upstream call. An upstream with
  // no timeout can hold a turn open until the turn watchdog fires; 30s is well
  // inside a tool call's useful latency and well under RUNTIME_TURN_TIMEOUT_MS.
  MCP_UPSTREAM_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  // Cap on a proxy MCP upstream response body. Read incrementally and aborted
  // past the cap, so a hostile or broken upstream cannot OOM the shared
  // backend with a multi-GB body. JSON-RPC tool results are kilobytes.
  MCP_UPSTREAM_MAX_RESPONSE_BYTES: z.coerce.number().int().positive().default(4 * 1024 * 1024),
  // One budget for every page and redirect in an admin connection check.
  MCP_CONNECTION_TEST_TIMEOUT_MS: z.coerce.number().int().positive().max(30_000).default(8_000),
  WORKOS_API_KEY: z.string().trim().min(1).optional(),
  WORKOS_CLIENT_ID: z.string().trim().min(1).optional(),
  WORKOS_REDIRECT_URI: z.string().url().optional(),
  GITHUB_OAUTH_CLIENT_ID: z.string().trim().min(1).optional(),
  GITHUB_OAUTH_CLIENT_SECRET: z.string().trim().min(1).optional(),
  GITHUB_OAUTH_REDIRECT_URI: z.string().url().optional(),
  NOTION_OAUTH_CLIENT_ID: z.string().trim().min(1).optional(),
  NOTION_OAUTH_CLIENT_SECRET: z.string().trim().min(1).optional(),
  NOTION_OAUTH_REDIRECT_URI: z.string().url().optional(),
  // Pipedream Connect project for vendor-managed personal connections (Jira).
  // The free plan supports the development environment only; production
  // needs a paid Pipedream plan.
  PIPEDREAM_CLIENT_ID: z.string().trim().min(1).optional(),
  PIPEDREAM_CLIENT_SECRET: z.string().trim().min(1).optional(),
  PIPEDREAM_PROJECT_ID: z.string().trim().regex(/^proj_[A-Za-z0-9]+$/).optional(),
  PIPEDREAM_PROJECT_ENVIRONMENT: z.enum(["development", "production"]).default("development"),
  // Migration credentials belong to the one-shot migration process.
  MIGRATION_DATABASE_URL: z.string().url().optional(),
  // Dedicated BYPASSRLS role with explicit DML grants and no schema ownership.
  MAINTENANCE_DATABASE_URL: z.string().url().optional(),
  JWT_SECRET: z.string().min(32).default(DEFAULT_JWT_SECRET),
  // Active signing key id plus additional verification-only keys retained
  // during zero-downtime rotation. JWT_VERIFICATION_KEYS is a JSON object.
  JWT_KEY_ID: jwtKeyIdSchema.default("default"),
  JWT_VERIFICATION_KEYS: jwtVerificationKeysSchema,
  REDIS_URL: z.string().url().optional(),
  E2B_API_KEY: z.string().trim().min(1).optional(),
  // Agent code-execution template (docker/template.ts), built by
  // `make e2b-build`. The default is a placeholder so boot can produce a
  // clear error instead of an opaque Sandbox.create() failure.
  E2B_TEMPLATE_ID: z.string().trim().min(1).default("replace-with-your-template-id"),
  E2B_SANDBOX_TIMEOUT_MS: z.coerce.number().int().positive().default(30 * 60 * 1000),
  // Per-command wall-clock budget for sandbox commands (the E2B workspace of the
  // Pi Durable runtime). The name keeps its legacy prefix so that existing
  // deployments keep their value. The agent loop runs in the backend, so the backend must stop a runaway command (for
  // example, an infinite loop or a fork bomb). E2B_SANDBOX_TIMEOUT_MS is a
  // lifetime cap, not a per-command cap.
  DEEP_AGENTS_EXECUTE_TIMEOUT_MS: z.coerce.number().int().positive().default(2 * 60 * 1000),
  // Network policy of a sandbox. The network of a sandbox is fixed when it
  // is created. A new sandbox is read back from E2B before any command runs in it,
  // and at the first use of each turn the backend reads the live network of a sandbox
  // that it did not create in that turn and compares it with the policy as it is then.
  // This is the ONE deadline for the reads of that check, with their retries, and for
  // the read of the policy. When the deadline passes, the call fails and the sandbox is kept.
  // No command or file operation then runs on an unchecked network. Calls that arrive
  // meanwhile share the same check, so the wait does not multiply with the number of calls.
  // The kill of a sandbox that does not match has a deadline of the same length: its tries
  // (the lease is checked before each) stop there, a kill that still fails is logged as an
  // error, and the sandbox is replaced all the same. The kill of the sandbox of an archived,
  // deleted or purged session has the same deadline, and each of its requests has the
  // request timeout below.
  E2B_NETWORK_CONFIRM_TIMEOUT_MS: z.coerce.number().int().positive().default(20 * 1000),
  // Timeout of one E2B API request inside that check. The E2B SDK default is 60 s,
  // which four reads in a row would multiply to minutes. A request never gets more
  // time than the check has left.
  E2B_NETWORK_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(5 * 1000),
  PII_PROVIDER_ENABLED: booleanFromEnvSchema.default(false),
  // OpenAI-compatible /chat/completions endpoint for the PII detection model.
  // Two intended deployments share this one contract:
  //   - Cogniplane Cloud: a Cogniplane-operated, in-VPC Gemma 4 E2B (QAT 4-bit)
  //     served by vLLM on a g6.xlarge (no third-party inference API, no external
  //     query logs). This is what backs the "private PII detection (no
  //     third-party, no logs)" claim. Point this at the in-VPC vLLM service on
  //     its fixed ENI address, e.g. http://10.x.x.x:8000/v1. The infrastructure
  //     and its runbook are maintained outside this repository.
  //   - OSS / dev convenience: any OpenAI-compatible provider (OpenRouter,
  //     a local Ollama/vLLM, etc.). The operator accepts that provider's
  //     logging posture.
  PII_LLM_BASE_URL: z.string().url().default("https://openrouter.ai/api/v1"),
  PII_LLM_API_KEY: z.string().trim().min(1).optional(),
  // Default model id. For the in-VPC vLLM deployment this is the served model
  // name ("google/gemma-4-E2B-it-qat-w4a16-ct"). For OpenRouter dev use, the default below
  // routes to Google's Vertex AI under ZDR. Operators who want stronger
  // guarantees should set PII_LLM_MODEL explicitly and verify the provider's
  // posture (for OpenRouter, https://openrouter.ai/docs/features/privacy-and-logging).
  PII_LLM_MODEL: z.string().trim().min(1).default("google/gemini-3.5-flash-lite"),
  // Wire dialect the PII endpoint speaks.
  //   - "openai" (default): POST <base>/chat/completions. Base URL ends in /v1.
  //     Works for OpenRouter, vLLM, and Ollama's OpenAI-compat layer.
  //   - "ollama": POST <base>/api/chat (base URL is the host root, NO /v1).
  //     The only dialect that honors PII_LLM_DISABLE_THINKING — Ollama's /v1
  //     layer silently ignores `think:false`. Use this to run a reasoning-tuned
  //     local Gemma without paying the thought-channel latency.
  PII_LLM_WIRE_FORMAT: z.enum(["openai", "ollama"]).default("openai"),
  // Ollama-only: send `think:false` so reasoning-tuned models (e.g. the unsloth
  // Gemma-4 GGUFs) skip the thought channel. Measured ~40% faster on the
  // local GPU with no loss of detection recall. Ignored for wire
  // format "openai".
  PII_LLM_DISABLE_THINKING: booleanFromEnvSchema.default(false),
  PII_PROVIDER_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
  // Local OCR of the pages of an uploaded PDF for the PII scan (pdfinfo,
  // pdftoppm and tesseract on the backend host; no external service). Off:
  // the scan reads only the PDF text. On: a PDF evaluation can take
  // PII_PROVIDER_TIMEOUT_MS + PII_PDF_OCR_TIMEOUT_MS, and block mode rejects
  // a PDF whose pages OCR did not all read.
  PII_PDF_OCR_ENABLED: booleanFromEnvSchema.default(false),
  PII_PDF_OCR_MAX_PAGES: z.coerce.number().int().positive().max(1000).default(20),
  // Wall-clock budget of the OCR pass of one PDF, with the wait for a slot.
  PII_PDF_OCR_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  // OCR passes that run at the same time in one backend process.
  PII_PDF_OCR_MAX_CONCURRENT: z.coerce.number().int().positive().max(64).default(2),
  // Tesseract languages, joined with "+". Each one needs its traineddata.
  PII_PDF_OCR_LANGUAGES: z.string().regex(/^[a-z][a-z0-9_]*(\+[a-z][a-z0-9_]*)*$/, {
    message: "PII_PDF_OCR_LANGUAGES must be tesseract language codes joined with + (e.g. eng or eng+fra)"
  }).default("eng"),
  // Hard cap on artifact bytes the PII service will read into memory before
  // a scan. Anything larger throws file_too_large (a permanent failure) and
  // the artifact is marked failed without burning retries.
  PII_ARTIFACT_MAX_BYTES: z.coerce.number().int().positive().default(5 * 1024 * 1024),
  // CSVs are scanned in two passes: deterministic rules over the full file,
  // and an LLM scan of the header + first N rows for PII the rules can't
  // catch (person names, addresses in cells). The preview is byte-capped to
  // keep token costs predictable on wide tables.
  PII_CSV_PREVIEW_ROWS: z.coerce.number().int().positive().default(10),
  PII_CSV_PREVIEW_MAX_BYTES: z.coerce.number().int().positive().default(4096),
  // Global circuit breaker around the PII provider. Trips after THRESHOLD
  // failures within WINDOW_MS, stays open for COOLDOWN_MS, then permits a
  // single half-open probe before closing or re-opening. State is shared
  // across backend processes via Redis when REDIS_URL is set; otherwise it
  // falls back to per-process in-memory state.
  PII_BREAKER_ENABLED: booleanFromEnvSchema.default(true),
  PII_BREAKER_FAILURE_THRESHOLD: z.coerce.number().int().positive().default(5),
  PII_BREAKER_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  PII_BREAKER_COOLDOWN_MS: z.coerce.number().int().positive().default(30_000),
  // Master key-encryption key (KEK) for the `reversible_encrypted` retention
  // mode. 32 bytes encoded as 64 hex characters (`openssl rand -hex 32`).
  // Each tenant gets its own data-encryption key (DEK) derived via
  // HKDF-SHA256(KEK, salt=tenantId). Required when any tenant has
  // `rawRetention='reversible_encrypted'` configured; otherwise that mode
  // throws `pii_kek_missing` instead of silently downgrading.
  PII_RETENTION_KEK: z.string().regex(/^[0-9a-fA-F]{64}$/).optional()
});

type ParsedAppConfig = z.infer<typeof envSchema>;


export const LOGIN_TYPES = ["workos", "local"] as const;
export type LoginType = (typeof LOGIN_TYPES)[number];
export type AuthMode = "jwt" | "dev-headers";

export type AppConfig = Omit<ParsedAppConfig, "ADMIN_USER_IDS" | "AUTH_MODE" | "AUTH_LOGIN_TYPES"> & {
  ADMIN_USER_IDS: string[];
  AUTH_MODE: AuthMode;
  /** Login types enabled in `jwt` mode. Empty in `dev-headers` mode. */
  AUTH_LOGIN_TYPES: readonly LoginType[];
};

export function isLoginTypeEnabled(config: Pick<AppConfig, "AUTH_LOGIN_TYPES">, type: LoginType): boolean {
  return config.AUTH_LOGIN_TYPES.includes(type);
}

/** Passkeys need local login and a relying-party id. */
export function arePasskeysEnabled(config: Pick<AppConfig, "AUTH_LOGIN_TYPES" | "WEBAUTHN_RP_ID">): boolean {
  return isLoginTypeEnabled(config, "local") && Boolean(config.WEBAUTHN_RP_ID);
}

/**
 * Email needs AUTH_MODE=jwt and both SMTP settings (loadConfig checks them).
 * Any login type: local accounts get security notices and links, and every
 * owner gets the notice of a data setting change.
 */
export function isMailEnabled(config: Pick<AppConfig, "AUTH_MODE" | "SMTP_URL" | "MAIL_FROM">): boolean {
  return config.AUTH_MODE === "jwt" && Boolean(config.SMTP_URL && config.MAIL_FROM);
}

/** "Forgot password" by email: local login and email. */
export function isPasswordRecoveryEnabled(
  config: Pick<AppConfig, "AUTH_MODE" | "AUTH_LOGIN_TYPES" | "SMTP_URL" | "MAIL_FROM">
): boolean {
  return isLoginTypeEnabled(config, "local") && isMailEnabled(config);
}

/** WebAuthn accepts an RP id that equals the page's host or is a parent domain of it. */
export function isValidRpIdFor(rpId: string, origin: string): boolean {
  const host = new URL(origin).hostname.toLowerCase();
  return host === rpId || host.endsWith(`.${rpId}`);
}

// Resolves the AUTH_MODE alias and parses AUTH_LOGIN_TYPES. Fails closed: an
// unknown or empty list, a list in dev-headers mode, or a list that contradicts
// the `workos` alias stops boot instead of guessing.
function resolveAuthMode(rawMode: ParsedAppConfig["AUTH_MODE"], rawTypes: string | undefined): {
  mode: AuthMode;
  loginTypes: LoginType[];
} {
  const listed = rawTypes === undefined || rawTypes === ""
    ? undefined
    : [...new Set(rawTypes.split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean))];

  if (rawMode === "dev-headers") {
    if (listed) throw new Error("AUTH_LOGIN_TYPES is only valid with AUTH_MODE=jwt.");
    return { mode: "dev-headers", loginTypes: [] };
  }
  if (rawMode === "workos") {
    if (listed && (listed.length !== 1 || listed[0] !== "workos")) {
      throw new Error(
        "AUTH_MODE=workos means AUTH_LOGIN_TYPES=workos. To enable other login types, set AUTH_MODE=jwt and list them in AUTH_LOGIN_TYPES."
      );
    }
    return { mode: "jwt", loginTypes: ["workos"] };
  }

  const loginTypes = listed ?? ["workos"];
  if (loginTypes.length === 0) throw new Error("AUTH_LOGIN_TYPES must list at least one login type.");
  for (const type of loginTypes) {
    if (!(LOGIN_TYPES as readonly string[]).includes(type)) {
      throw new Error(`AUTH_LOGIN_TYPES contains an unknown login type ${JSON.stringify(type)}. Allowed: ${LOGIN_TYPES.join(", ")}.`);
    }
  }
  // Local passwords use Node's built-in Argon2id, added in Node 24.7. The
  // pinned runtime has it; an older self-hosted Node must not start with a
  // login type it cannot serve.
  if (loginTypes.includes("local") && typeof (crypto as { argon2?: unknown }).argon2 !== "function") {
    throw new Error("AUTH_LOGIN_TYPES=local needs Node 24.7 or later (crypto.argon2).");
  }
  return { mode: "jwt", loginTypes: loginTypes as LoginType[] };
}

/**
 * Minimal logger shape accepted by `loadConfig`. Compatible with Fastify's
 * `FastifyBaseLogger` (pino) so callers can pass `app.log` directly. A console
 * adapter is used when no logger is provided — which is the common case here,
 * because `loadConfig()` runs before the Fastify app is constructed.
 */
export type ConfigLogger = {
  warn(meta: object, msg: string): void;
};

export type LoadConfigOptions = {
  /**
   * Skip validations that only matter when the backend actually serves
   * runtime traffic (E2B sandbox creation, the MCP gateway URL, PII
   * detection). The DB migration runner sets this: it needs a valid
   * DATABASE_URL and nothing else, and must not fail because an E2B key
   * or template id isn't present in the CI/deploy step that runs migrations.
   */
  skipRuntimeChecks?: boolean;
};

const defaultConfigLogger: ConfigLogger = {
  warn(meta, msg) {
    console.warn(JSON.stringify({ level: "warn", msg, ...meta }));
  }
};

function resolveStoragePath(
  rawValue: string,
  envKey: string,
  defaultPath: string,
  warnSuffix: string,
  nodeEnv: string | undefined,
  logger: ConfigLogger
): string {
  const resolved = path.isAbsolute(rawValue)
    ? rawValue
    : path.resolve(projectRoot, rawValue);
  const insideProject =
    resolved === projectRoot || resolved.startsWith(`${projectRoot}${path.sep}`);

  if (nodeEnv !== "production" && insideProject && resolved !== defaultPath) {
    logger.warn(
      { envKey, resolvedPath: resolved, defaultPath, reason: warnSuffix },
      `${envKey} is inside the repo; overriding to ${defaultPath}.`
    );
  }

  return nodeEnv !== "production" && insideProject ? defaultPath : resolved;
}

// All-or-nothing validation for a built-in OAuth provider: if any of the three
// credentials is set, all three must be. Throws with the per-field env-var name.
function validateOAuthProvider(
  label: string,
  envPrefix: string,
  clientId: string | undefined,
  clientSecret: string | undefined,
  redirectUri: string | undefined
): void {
  const configured = [clientId, clientSecret, redirectUri].some(Boolean);
  if (!configured) {
    return;
  }
  const fields: Array<[string, string | undefined]> = [
    ["CLIENT_ID", clientId],
    ["CLIENT_SECRET", clientSecret],
    ["REDIRECT_URI", redirectUri]
  ];
  for (const [suffix, value] of fields) {
    if (!value) {
      throw new Error(
        `${envPrefix}_OAUTH_${suffix} is required when ${label} OAuth is configured.`
      );
    }
  }
}

export function loadConfig(
  source: NodeJS.ProcessEnv = process.env,
  logger: ConfigLogger = defaultConfigLogger,
  opts: LoadConfigOptions = {}
): AppConfig {
  try {
    process.loadEnvFile(envFilePath);
  } catch {
    // Local dev can rely on schema defaults when no .env file exists yet.
  }
  const parsed = envSchema.parse(source);
  const { mode: authMode, loginTypes } = resolveAuthMode(parsed.AUTH_MODE, parsed.AUTH_LOGIN_TYPES);
  const workosEnabled = loginTypes.includes("workos");
  if (parsed.MCP_UPSTREAM_SIGNING_SECRET?.trim())
    throw new Error(
      "MCP_UPSTREAM_SIGNING_SECRET is the v1 upstream signing key, which upstreams held. " +
        "Remove it. To override the v2 root, set MCP_UPSTREAM_SIGNING_ROOT_SECRET to a new value that no upstream held."
    );
  if (parsed.SESSION_EXECUTION_HEARTBEAT_MS * 2 >= parsed.SESSION_EXECUTION_LEASE_MS)
    throw new Error("SESSION_EXECUTION_LEASE_MS must exceed twice SESSION_EXECUTION_HEARTBEAT_MS.");
  // The worker must not treat a PII job that still reads a PDF as stale.
  if (
    parsed.PII_PDF_OCR_ENABLED &&
    parsed.PII_PROVIDER_TIMEOUT_MS + parsed.PII_PDF_OCR_TIMEOUT_MS >= parsed.SCHEDULER_JOB_TIMEOUT_MS
  ) {
    throw new Error("PII_PROVIDER_TIMEOUT_MS + PII_PDF_OCR_TIMEOUT_MS must be less than SCHEDULER_JOB_TIMEOUT_MS.");
  }

  // Resolve the API_HOST default by auth mode: dev-headers must stay on the IPv4
  // loopback (its trust boundary), while jwt binds dual-stack so a load
  // balancer / ingress can reach it without extra config. An explicit API_HOST
  // always wins (and is still validated by the dev-headers loopback guard below).
  if (parsed.API_HOST === undefined) {
    parsed.API_HOST = authMode === "dev-headers" ? "127.0.0.1" : "::";
  }

  const resolvedArtifactStorageRoot = resolveStoragePath(
    parsed.ARTIFACT_STORAGE_ROOT,
    "ARTIFACT_STORAGE_ROOT",
    defaultArtifactStorageRoot,
    "can pollute the worktree",
    source.NODE_ENV,
    logger
  );
  const resolvedSkillBundleStorageRoot = resolveStoragePath(
    parsed.SKILL_BUNDLE_STORAGE_ROOT,
    "SKILL_BUNDLE_STORAGE_ROOT",
    defaultSkillBundleStorageRoot,
    "can pollute the worktree",
    source.NODE_ENV,
    logger
  );

  if (parsed.ARTIFACT_STORAGE_BACKEND === "bucket" && !parsed.ARTIFACT_BUCKET_NAME) {
    throw new Error("ARTIFACT_BUCKET_NAME is required when ARTIFACT_STORAGE_BACKEND=bucket.");
  }

  if (parsed.SKILL_BUNDLE_STORAGE_BACKEND === "bucket" && !parsed.SKILL_BUNDLE_BUCKET_NAME) {
    throw new Error("SKILL_BUNDLE_BUCKET_NAME is required when SKILL_BUNDLE_STORAGE_BACKEND=bucket.");
  }

  // Enforce the turn-watchdog bounds documented at the schema field: a value
  // at or below the approval TTL would abort legitimate turns that are merely
  // waiting on a human decision, and a value at or above the sandbox lifetime
  // can never fire before E2B kills the sandbox anyway.
  if (parsed.RUNTIME_TURN_TIMEOUT_MS > 0) {
    if (parsed.RUNTIME_TURN_TIMEOUT_MS <= parsed.APPROVAL_REQUEST_TTL_MS) {
      throw new Error(
        "RUNTIME_TURN_TIMEOUT_MS must exceed APPROVAL_REQUEST_TTL_MS (a pending approval can stall a turn that long), or be 0 to disable the watchdog."
      );
    }
    if (parsed.RUNTIME_TURN_TIMEOUT_MS >= parsed.E2B_SANDBOX_TIMEOUT_MS) {
      throw new Error(
        "RUNTIME_TURN_TIMEOUT_MS must be less than E2B_SANDBOX_TIMEOUT_MS — at or above it the sandbox dies before the watchdog can recover the turn."
      );
    }
    // The tool-execution context must outlive the whole turn in wall-clock time.
    // Otherwise, a long turn loses managed MCP tool access mid-flight.
    //
    // The bound is the watchdog budget plus one approval TTL. The watchdog pauses
    // while a person decides an approval (the native HITL loop disarms it around
    // awaitDecisions). A turn can therefore use its full watchdog budget and then
    // wait through one more approval TTL. The context TTL does not pause, so the
    // watchdog alone is not a safe bound.
    //
    // A turn can wait for any number of approval rounds, so no fixed value can
    // cover N approvals. The runtime extends the context on each approval round
    // (extendAcrossApprovalRound in pi-durable-runtime-adapter.ts, which calls
    // ToolExecutionContextStore.extend). The TTL then acts as
    // an idle timeout between rounds. The sum below ensures that each round fits
    // inside the TTL.
    const maxTurnWallClockMs = parsed.RUNTIME_TURN_TIMEOUT_MS + parsed.APPROVAL_REQUEST_TTL_MS;
    if (parsed.TOOL_CONTEXT_TTL_MS <= maxTurnWallClockMs) {
      throw new Error(
        `TOOL_CONTEXT_TTL_MS (${parsed.TOOL_CONTEXT_TTL_MS}) must exceed RUNTIME_TURN_TIMEOUT_MS + APPROVAL_REQUEST_TTL_MS (${maxTurnWallClockMs}) — the turn watchdog is paused while an approval is pending, so a turn's wall-clock ceiling is the sum, and a turn running past the context TTL loses all managed MCP tool access mid-turn.`
      );
    }
  } else {
    // RUNTIME_TURN_TIMEOUT_MS=0 disables the watchdog, so a turn has no ceiling.
    // No finite TOOL_CONTEXT_TTL_MS can outlast such a turn. A turn that
    // outlives the context TTL still loses managed MCP tool access mid-flight.
    // This is the accepted cost of turning the watchdog off. The schema field
    // documents 0 as an escape hatch (wedged-turn recovery is then manual), so
    // warn rather than reject.
    logger.warn(
      { toolContextTtlMs: parsed.TOOL_CONTEXT_TTL_MS },
      "RUNTIME_TURN_TIMEOUT_MS=0 disables the turn watchdog: turns have no ceiling, so a turn " +
        "running past TOOL_CONTEXT_TTL_MS loses managed MCP tool access mid-turn, and a wedged " +
        "turn pins its session busy until the sandbox dies."
    );
  }

  if (workosEnabled) {
    if (!parsed.WORKOS_API_KEY) throw new Error("WORKOS_API_KEY is required when WorkOS login is enabled.");
    if (!parsed.WORKOS_CLIENT_ID) throw new Error("WORKOS_CLIENT_ID is required when WorkOS login is enabled.");
    if (!parsed.WORKOS_REDIRECT_URI) throw new Error("WORKOS_REDIRECT_URI is required when WorkOS login is enabled.");
  }
  if (authMode === "jwt") {
    if (!opts.skipRuntimeChecks && !parsed.MAINTENANCE_DATABASE_URL) {
      throw new Error("MAINTENANCE_DATABASE_URL is required when AUTH_MODE=jwt.");
    }
    if (!opts.skipRuntimeChecks && parsed.MAINTENANCE_DATABASE_URL === parsed.DATABASE_URL) {
      throw new Error("MAINTENANCE_DATABASE_URL must use a separate maintenance role from DATABASE_URL.");
    }
    if (!parsed.REDIS_URL) {
      throw new Error("REDIS_URL is required when AUTH_MODE=jwt.");
    }
    if (parsed.JWT_SECRET === DEFAULT_JWT_SECRET) {
      throw new Error("JWT_SECRET must be changed from the default value when AUTH_MODE=jwt.");
    }
    if (parsed.DATA_ENCRYPTION_SECRET === DEFAULT_DATA_ENCRYPTION_SECRET) {
      throw new Error("DATA_ENCRYPTION_SECRET must be explicitly set to a non-default value when AUTH_MODE=jwt.");
    }
  }
  // Hostnames compare without case; keep one form.
  const webauthnRpId = parsed.WEBAUTHN_RP_ID?.toLowerCase();
  if (webauthnRpId) {
    if (!loginTypes.includes("local")) {
      throw new Error("WEBAUTHN_RP_ID needs local login: add `local` to AUTH_LOGIN_TYPES, or unset it.");
    }
    if (!isValidRpIdFor(webauthnRpId, parsed.API_ORIGIN)) {
      throw new Error("WEBAUTHN_RP_ID must equal the hostname of API_ORIGIN (the frontend) or be a parent domain of it.");
    }
  }

  if (
    Object.hasOwn(parsed.JWT_VERIFICATION_KEYS, parsed.JWT_KEY_ID) &&
    parsed.JWT_VERIFICATION_KEYS[parsed.JWT_KEY_ID] !== parsed.JWT_SECRET
  ) {
    throw new Error(
      "JWT_VERIFICATION_KEYS must not redefine JWT_KEY_ID with a different secret."
    );
  }

  // dev-headers mode trusts X-User-Id / X-Tenant-Id request headers. Any caller
  // can then impersonate any user or tenant. Use it for local development only.
  //
  // Fail closed on unrecognized environments. The guard allows only a fixed list
  // of non-production values, so a typo such as "prod" cannot leave dev-headers
  // on. An unset NODE_ENV counts as development, as `make dev` and the test
  // runner expect. Any other non-empty value counts as production and needs jwt.
  const RECOGNIZED_NON_PROD_ENVS = new Set(["development", "dev", "test", ""]);
  const nodeEnv = typeof source.NODE_ENV === "string" ? source.NODE_ENV.trim().toLowerCase() : "";
  const isRecognizedNonProd = RECOGNIZED_NON_PROD_ENVS.has(nodeEnv);

  if (Boolean(parsed.SMTP_URL) !== Boolean(parsed.MAIL_FROM)) {
    throw new Error("SMTP_URL and MAIL_FROM must be set together, or neither.");
  }
  if (parsed.SMTP_URL && parsed.MAIL_FROM) {
    if (authMode !== "jwt") {
      throw new Error("SMTP_URL needs AUTH_MODE=jwt, or unset SMTP_URL and MAIL_FROM.");
    }
    parseSmtpUrl(parsed.SMTP_URL, parsed.SMTP_ALLOW_PLAINTEXT);
    parseMailFrom(parsed.MAIL_FROM);
  }
  if (parsed.SMTP_ALLOW_PLAINTEXT && !isRecognizedNonProd) {
    throw new Error("SMTP_ALLOW_PLAINTEXT is for development only. Unset it, and use smtps:// or smtp:// with STARTTLS.");
  }
  // Only for the server: a script with skipRuntimeChecks (migration, operator
  // commands) serves no request, so no header can reach it. The backend image sets
  // NODE_ENV=production, and its migration job must run without the auth settings.
  if (!opts.skipRuntimeChecks && !isRecognizedNonProd && authMode !== "jwt") {
    throw new Error(
      `AUTH_MODE=${parsed.AUTH_MODE} is only permitted when NODE_ENV is unset or one of ` +
        `[development, dev, test] (got NODE_ENV=${JSON.stringify(source.NODE_ENV)}). ` +
        "Any other value — including typos like 'prod' or 'Production' — is treated as production " +
        "and requires AUTH_MODE=jwt (or its alias AUTH_MODE=workos)."
    );
  }

  // dev-headers grants identity based entirely on caller-controlled headers.
  // Keep that trust boundary local even when NODE_ENV is unset or explicitly
  // development/test: binding to a wildcard, LAN address, or hostname would
  // let any reachable client impersonate any user or tenant.
  const DEV_HEADERS_LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
  if (
    authMode === "dev-headers" &&
    !DEV_HEADERS_LOOPBACK_HOSTS.has(parsed.API_HOST.trim().toLowerCase()) &&
    !parsed.COGNIPLANE_ALLOW_DEV_HEADERS_ON_NON_LOOPBACK
  ) {
    throw new Error(
      `API_HOST must be a loopback address [127.0.0.1, ::1, localhost] when AUTH_MODE=dev-headers ` +
        `(got API_HOST=${JSON.stringify(parsed.API_HOST)}). Use AUTH_MODE=jwt before exposing the backend on a network interface, ` +
        `or set COGNIPLANE_ALLOW_DEV_HEADERS_ON_NON_LOOPBACK=1 if the backend runs inside a container whose host firewall is the real trust boundary.`
    );
  }
  // The opt-in removes the network guard, so the request-level guard becomes
  // mandatory: without a shared secret, dev-headers on a reachable interface is
  // unauthenticated cross-tenant impersonation.
  if (
    authMode === "dev-headers" &&
    parsed.COGNIPLANE_ALLOW_DEV_HEADERS_ON_NON_LOOPBACK &&
    !parsed.DEV_HEADERS_AUTH_KEY
  ) {
    throw new Error(
      "DEV_HEADERS_AUTH_KEY (>=16 chars) is required when COGNIPLANE_ALLOW_DEV_HEADERS_ON_NON_LOOPBACK=1. " +
        "Clients must then send it as the X-Dev-Auth-Key header on every request."
    );
  }
  // The compose stack ships this default so `docker compose up` works out of
  // the box behind a 127.0.0.1 port bind. It is committed to the (public)
  // repo, so as a secret it is worthless.
  if (parsed.DEV_HEADERS_AUTH_KEY === "local-dev-headers-auth-key") {
    logger.warn(
      { authMode },
      "DEV_HEADERS_AUTH_KEY is the committed compose default. It is public knowledge and provides " +
        "no protection — anyone who can reach the port can impersonate any user. Keep the port bound " +
        "to 127.0.0.1, or set a unique key before exposing it."
    );
  }
  if (authMode === "dev-headers" && parsed.COGNIPLANE_ALLOW_DEV_HEADERS_ON_NON_LOOPBACK) {
    logger.warn(
      { authMode, apiHost: parsed.API_HOST },
      "dev-headers mode is bound to a non-loopback interface by explicit operator opt-in " +
        "(COGNIPLANE_ALLOW_DEV_HEADERS_ON_NON_LOOPBACK=1). This is only safe when the host " +
        "firewall or network isolation prevents untrusted clients from reaching the backend."
    );
  }

  logger.warn(
    { authMode, loginTypes, nodeEnv: source.NODE_ENV ?? "(unset)", devHeadersTrusted: authMode !== "jwt" },
    authMode === "jwt"
      ? `Auth mode: jwt, login types: ${loginTypes.join(", ")}. Request headers are NOT trusted for identity.`
      : "Auth mode: dev-headers. X-User-Id / X-Tenant-Id request headers are TRUSTED for identity — DEV ONLY."
  );

  if (authMode !== "jwt" && parsed.JWT_SECRET === DEFAULT_JWT_SECRET) {
    logger.warn(
      { authMode },
      "JWT_SECRET is using the well-known default value. " +
        "JWTs and runtime tokens (rt_*) are signed with a publicly known key. " +
        "Do not expose this instance outside localhost."
    );
  }

  if (authMode !== "jwt" && parsed.DATA_ENCRYPTION_SECRET === DEFAULT_DATA_ENCRYPTION_SECRET) {
    logger.warn(
      { authMode },
      "DATA_ENCRYPTION_SECRET is using the well-known default value. " +
        "Stored OAuth credentials and runtime tokens (rt_*) use this key. " +
        "Do not expose this instance outside localhost."
    );
  }

  validateOAuthProvider(
    "GitHub",
    "GITHUB",
    parsed.GITHUB_OAUTH_CLIENT_ID,
    parsed.GITHUB_OAUTH_CLIENT_SECRET,
    parsed.GITHUB_OAUTH_REDIRECT_URI
  );
  validateOAuthProvider(
    "Notion",
    "NOTION",
    parsed.NOTION_OAUTH_CLIENT_ID,
    parsed.NOTION_OAUTH_CLIENT_SECRET,
    parsed.NOTION_OAUTH_REDIRECT_URI
  );
  const pipedreamFields = {
    PIPEDREAM_CLIENT_ID: parsed.PIPEDREAM_CLIENT_ID,
    PIPEDREAM_CLIENT_SECRET: parsed.PIPEDREAM_CLIENT_SECRET,
    PIPEDREAM_PROJECT_ID: parsed.PIPEDREAM_PROJECT_ID
  };
  if (Object.values(pipedreamFields).some(Boolean)) {
    for (const [key, value] of Object.entries(pipedreamFields)) {
      if (!value) throw new Error(`${key} is required when Pipedream Connect is configured.`);
    }
  }

  // The placeholder E2B_TEMPLATE_ID would fail opaquely in `Sandbox.create()`, so
  // this check gives a clearer error at boot. The agent runtime runs shell and
  // file tools only inside E2B sandboxes, and it has no local execution mode.
  // E2B is therefore required at boot unless skipRuntimeChecks is set.
  const e2bTemplateIdLooksUnset =
    !parsed.E2B_TEMPLATE_ID || parsed.E2B_TEMPLATE_ID === "replace-with-your-template-id";

  // Runtime-only checks. skipRuntimeChecks turns them off for the migration runner.
  if (!opts.skipRuntimeChecks) {
    if (!parsed.E2B_API_KEY) {
      throw new Error(
        "E2B_API_KEY is required: the agent runtime executes shell/file tools inside E2B sandboxes."
      );
    }
    if (e2bTemplateIdLooksUnset) {
      throw new Error(
        "E2B_TEMPLATE_ID is not configured. " +
          "Run `make e2b-build` to build a template in your own E2B account, " +
          "then set E2B_TEMPLATE_ID to the printed template id."
      );
    }
    if (parsed.PII_PROVIDER_ENABLED && !parsed.PII_LLM_API_KEY) {
      throw new Error(
        "PII_LLM_API_KEY is required when PII_PROVIDER_ENABLED=true."
      );
    }
    const gatewayHostname = new URL(parsed.RUNTIME_GATEWAY_BASE_URL).hostname.toLowerCase();
    const LOOPBACK_GATEWAY_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
    if (!LOOPBACK_GATEWAY_HOSTS.has(gatewayHostname)) {
      throw new Error(
        `RUNTIME_GATEWAY_BASE_URL must resolve to a loopback address [localhost, 127.0.0.1, [::1]] (got ${JSON.stringify(parsed.RUNTIME_GATEWAY_BASE_URL)}). The MCP gateway only accepts local runtime traffic.`
      );
    }
  }

  if (parsed.UTILITY_LLM_ENABLED && (!parsed.UTILITY_LLM_BASE_URL || !parsed.UTILITY_LLM_MODEL)) {
    throw new Error(
      "UTILITY_LLM_BASE_URL and UTILITY_LLM_MODEL are required when UTILITY_LLM_ENABLED=true."
    );
  }

  const hasBucketAccessKey = Boolean(parsed.ARTIFACT_BUCKET_ACCESS_KEY_ID);
  const hasBucketSecretKey = Boolean(parsed.ARTIFACT_BUCKET_SECRET_ACCESS_KEY);
  if (hasBucketAccessKey !== hasBucketSecretKey) {
    throw new Error(
      "ARTIFACT_BUCKET_ACCESS_KEY_ID and ARTIFACT_BUCKET_SECRET_ACCESS_KEY must be provided together."
    );
  }

  return {
    ...parsed,
    AUTH_MODE: authMode,
    AUTH_LOGIN_TYPES: loginTypes,
    WEBAUTHN_RP_ID: webauthnRpId,
    ADMIN_USER_IDS:
      parsed.ADMIN_USER_IDS?.split(",")
        .map((entry) => entry.trim())
        .filter(Boolean) ?? [parsed.LOCAL_DEV_USER_ID],
    ARTIFACT_STORAGE_ROOT: resolvedArtifactStorageRoot,
    SKILL_BUNDLE_STORAGE_ROOT: resolvedSkillBundleStorageRoot
  };
}
