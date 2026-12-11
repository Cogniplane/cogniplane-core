import { MODEL_PROVIDERS, MODEL_PROVIDER_META, type ModelProvider } from "@cogniplane/shared-types";

import { AVAILABLE_MODELS } from "../../../domain/models.js";
import type { RuntimeReasoningEffort } from "../../../runtime-contracts.js";

export type ResolvedModelInfo = {
  provider: ModelProvider;
  /** Bare vendor model id (namespace stripped; inner slashes preserved). */
  vendorModel: string;
  /** Legacy initModelId format ("<initPrefix>:<vendorModel>") kept for contract tests. */
  initModelId: string;
  baseUrl: string | null;
  contextWindow: number;
};

/**
 * Resolves construction facts for a catalog or custom model id.
 * Splits on the FIRST slash only so OpenRouter slugs (`vendor/model`) stay intact.
 */
export function resolveModelConstruction(modelId: string, customContextWindow?: number): ResolvedModelInfo {
  const entry = AVAILABLE_MODELS.find((m) => m.id === modelId);
  const slash = modelId.indexOf("/");
  const namespace = slash === -1 ? null : modelId.slice(0, slash);
  const provider: ModelProvider =
    entry?.provider ??
    (namespace && (MODEL_PROVIDERS as readonly string[]).includes(namespace)
      ? (namespace as ModelProvider)
      : "anthropic");
  const meta = MODEL_PROVIDER_META[provider];
  const vendorModel = slash === -1 ? modelId : modelId.slice(slash + 1);
  const resolvedWindow =
    entry?.contextWindow ??
    (typeof customContextWindow === "number" && Number.isFinite(customContextWindow) && customContextWindow > 0
      ? customContextWindow
      : 200_000);
  return {
    provider,
    vendorModel,
    initModelId: `${meta.initPrefix}:${vendorModel}`,
    baseUrl: meta.baseUrl,
    contextWindow: resolvedWindow
  };
}

export class ProviderKeyMissingError extends Error {
  readonly statusCode = 400;
  constructor(public readonly provider: ModelProvider) {
    super(
      `No API key is configured for the "${provider}" model provider. ` +
        `Add a ${provider} API key in organization settings or choose a different model.`
    );
    this.name = "ProviderKeyMissingError";
  }
}

export type AnthropicEffortConfig = {
  thinking: { type: "adaptive" };
  output_config: { effort: Exclude<RuntimeReasoningEffort, "none" | "minimal"> };
};

export type OpenAiEffortConfig = {
  reasoning: { effort: RuntimeReasoningEffort };
};

export type GoogleEffortConfig = {
  thinkingConfig: { thinkingBudget: 0 } | { thinkingLevel: "LOW" | "MEDIUM" | "HIGH" };
};

export type ProviderEffortConfig =
  | Record<string, never>
  | AnthropicEffortConfig
  | OpenAiEffortConfig
  | GoogleEffortConfig;

function unreachableMapping(value: never): never {
  throw new Error(`No mapping for provider option ${String(value)}.`);
}

/**
 * Maps Cogniplane's canonical effort levels to each provider's native API payload.
 * Uses `MODEL_PROVIDER_META[provider].reasoningEffort` with an exhaustive `never` check.
 */
export function applyReasoningEffort(
  provider: ModelProvider,
  effort: RuntimeReasoningEffort | null | undefined
): ProviderEffortConfig {
  if (!effort) return {};
  const mapping = MODEL_PROVIDER_META[provider].reasoningEffort;
  switch (mapping) {
    case "anthropic": {
      if (effort === "none") return {};
      const anthropicEffort = effort === "minimal" ? "low" : effort;
      return {
        thinking: { type: "adaptive" },
        output_config: { effort: anthropicEffort }
      };
    }
    case "openai":
      return { reasoning: { effort } };
    case "google": {
      if (effort === "none") return { thinkingConfig: { thinkingBudget: 0 } };
      const level =
        effort === "minimal" || effort === "low"
          ? "LOW"
          : effort === "medium"
            ? "MEDIUM"
            : "HIGH";
      return { thinkingConfig: { thinkingLevel: level } };
    }
    case "unsupported":
      return {};
    default:
      return unreachableMapping(mapping);
  }
}

export function defaultModelId(): string {
  const model = AVAILABLE_MODELS.find((m) => m.isDefault) ?? AVAILABLE_MODELS[0];
  if (!model) {
    throw new Error("No model is registered in AVAILABLE_MODELS.");
  }
  return model.id;
}

export function defaultEffortForModel(modelId: string): RuntimeReasoningEffort | null {
  return AVAILABLE_MODELS.find((m) => m.id === modelId)?.defaultEffort ?? null;
}
