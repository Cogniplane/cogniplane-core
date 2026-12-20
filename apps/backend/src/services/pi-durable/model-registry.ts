import { MODEL_PROVIDERS, MODEL_PROVIDER_META, type ModelProvider } from "@cogniplane/shared-types";

import { AVAILABLE_MODELS } from "../../domain/models.js";
import type { RuntimeReasoningEffort } from "../../runtime-contracts.js";

export type ResolvedModelInfo = {
  provider: ModelProvider;
  /** Bare vendor model id (namespace stripped; inner slashes preserved). */
  vendorModel: string;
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
    baseUrl: meta.baseUrl,
    contextWindow: resolvedWindow
  };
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
