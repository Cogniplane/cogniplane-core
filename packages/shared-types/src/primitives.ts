// Primitive type definitions shared across the API surface. They live outside
// index.ts. Schema modules import them directly, because a re-entry through the
// index barrel causes a circular-init crash when schemas read `EFFORT_LEVELS`.

export type GranularApprovalPolicy = {
  granular: {
    sandbox_approval: boolean;
    mcp_elicitations: boolean;
    rules: boolean;
    request_permissions?: boolean;
    skill_approval?: boolean;
  };
};

export type ApprovalPolicy = "never" | "on-request" | GranularApprovalPolicy;

export type ApprovalReviewer = "user" | "guardian_subagent";

// The runtime provider value stored on each runtime session row. Pi Durable is
// the only active runtime (docs/decisions.md, D9) and writes "pi-durable";
// historical rows and the column default keep the legacy "deep-agents" value.
export const RUNTIME_PROVIDERS = ["pi-durable", "deep-agents"] as const;
export type RuntimeProvider = (typeof RUNTIME_PROVIDERS)[number];

// The LLM provider that a model id resolves through in the runtime. It differs
// from RuntimeProvider: one runtime can use many model providers. This is the
// public provider identity, used for tenant keys and the model catalog.
// See MODEL_PROVIDER_META. Widen this union when a new provider ships.
export const MODEL_PROVIDERS = ["anthropic", "openai", "google", "openrouter", "zai"] as const;
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];

/**
 * Per-provider facts for model construction, keys and redaction.
 *
 * - `baseUrl` — when set, the base URL of the provider API that the runtime
 *   calls (`buildPiModel` in apps/backend/src/services/pi-durable/
 *   metered-models.ts). When null, the runtime uses the provider's default URL.
 * - `envKey` — the platform-level env var that provides a fallback key for all
 *   tenants when no tenant key is stored.
 * - `keyField` — the camelCase field used in the tenant key request/response
 *   contract and the settings store (`<provider>ApiKey`).
 * - `keyPattern` — how `redactSecrets()` finds this provider's API key in any
 *   text. `null` only when another provider's pattern already matches the key
 *   (say which in a comment). The pattern has no flags, and it must take linear
 *   time: add a large-input case to `redact-secrets.test.ts`
 *   (docs/security.md, "Secrets and encryption"). The patterns run in
 *   MODEL_PROVIDERS order, so a pattern whose prefix extends another's (Anthropic
 *   `sk-ant-` over OpenAI `sk-`) must come first.
 */

export type ModelProviderMeta = {
  label: string;
  baseUrl: string | null;
  envKey: "ANTHROPIC_API_KEY" | "OPENAI_API_KEY" | "GOOGLE_API_KEY" | "OPENROUTER_API_KEY" | "ZAI_API_KEY";
  keyField: "anthropicApiKey" | "openaiApiKey" | "googleApiKey" | "openrouterApiKey" | "zaiApiKey";
  keyPattern: RegExp | null;
};

export const MODEL_PROVIDER_META: Record<ModelProvider, ModelProviderMeta> = {
  anthropic: {
    label: "Anthropic",
    baseUrl: null,
    envKey: "ANTHROPIC_API_KEY",
    keyField: "anthropicApiKey",
    keyPattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/
  },
  openai: {
    label: "OpenAI",
    baseUrl: null,
    envKey: "OPENAI_API_KEY",
    keyField: "openaiApiKey",
    keyPattern: /\bsk-[A-Za-z0-9_-]{20,}/
  },
  google: {
    label: "Google",
    baseUrl: null,
    envKey: "GOOGLE_API_KEY",
    keyField: "googleApiKey",
    keyPattern: /\bAIza[0-9A-Za-z_-]{35}\b/
  },
  openrouter: {
    // The runtime calls OpenRouter through its OpenAI-compatible chat
    // completions API (`apiForProvider` in metered-models.ts). One OpenRouter
    // key unlocks many open models.
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    envKey: "OPENROUTER_API_KEY",
    keyField: "openrouterApiKey",
    // OpenRouter keys start with `sk-or-`, which the OpenAI pattern matches.
    keyPattern: null
  },
  zai: {
    // Z.AI (Zhipu, the GLM models). Like OpenRouter, the runtime calls Z.AI
    // through its OpenAI-compatible chat completions API (Bearer auth).
    //
    // Base URL is the GLM CODING PLAN endpoint (/api/coding/paas/v4), which
    // bills against a GLM Coding Plan subscription. This is deliberately NOT the
    // general pay-per-token endpoint (/api/paas/v4): a Coding-Plan key hitting
    // the general endpoint returns "429 Insufficient balance or no resource
    // package" because that endpoint looks for a pay-per-token balance. Both
    // endpoints are OpenAI-compatible and accept the same model ids (glm-5.2,
    // glm-4.7, ...). Switch back to /api/paas/v4 for a pay-per-token key.
    label: "Z.AI",
    baseUrl: "https://api.z.ai/api/coding/paas/v4",
    envKey: "ZAI_API_KEY",
    keyField: "zaiApiKey",
    // A hex key id, a dot, then an alphanumeric secret
    // (`1a2b...def.AbCd1234EfGh5678`). No distinctive prefix, so the pattern
    // needs a long id to stay off ordinary text.
    keyPattern: /\b[0-9a-f]{20,}\.[A-Za-z0-9]{12,}\b/
  }
};

// Web-search posture setting, stored per tenant. "disabled" turns the tool off;
// "cached" lets the model search a cached index; "live" hits the network.
// The Pi Durable runtime has no web search tool: it only copies this value into
// the runtime manifest (buildRuntimeManifest in pi-durable-runtime-adapter.ts).
export const WEB_SEARCH_MODES = ["disabled", "cached", "live"] as const;
export type WebSearchMode = (typeof WEB_SEARCH_MODES)[number];

export const EFFORT_LEVELS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export const DEVELOPER_INSTRUCTIONS_MAX_LENGTH = 4000;
