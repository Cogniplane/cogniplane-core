// Shared domain types for the Pi Durable runtime adapter and its Cogniplane extensions.

import type { ModelProvider } from "@cogniplane/shared-types";

export type TextContentBlock = {
  type: "text";
  text: string;
};

export type ImageContentBlock = {
  type: "image";
  mimeType: string;
  /** Base64-encoded bytes. Transient per-turn only; never persisted. */
  data: string;
};

export type UserContentBlock = TextContentBlock | ImageContentBlock;

export type ToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export type NormalizedUsage = {
  /** Includes cachedInputTokens and cache creation tokens (matches token-cost-calculator.ts). */
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
};

export type TodoItem = {
  content: string;
  status: "pending" | "in_progress" | "completed";
};

export type StoredVirtualFile = {
  path: string;
  content: Uint8Array;
  mimeType: string;
  updatedAt: string;
};

export type VirtualFileMutation =
  | { op: "write"; path: string; content: Uint8Array; mimeType: string }
  | { op: "delete"; path: string };

export type TurnImage = {
  name: string;
  mimeType: string;
  data: string;
};

export function isValidTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Raised when a model refuses the request. Named `ModelRefusalError` so
 * `clientSafeTurnFailureMessage` classifies it with fixed client text.
 */
export class ModelRefusalError extends Error {
  constructor(
    public readonly category: string,
    public readonly explanation: string
  ) {
    super(`Model refused request (${category}): ${explanation}`);
    this.name = "ModelRefusalError";
  }
}

/**
 * Raised on non-2xx provider HTTP responses or streamed error envelopes.
 * Carries `.status` so 4xx user-actionable errors pass through safely while
 * 5xx collapse to generic text.
 */
export class ProviderHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly provider: ModelProvider,
    public readonly requestId?: string
  ) {
    super(message);
    this.name = "ProviderHttpError";
  }
}

/**
 * Raised when an agent run exceeds its maximum step limit.
 * Named `GraphRecursionError` to preserve the existing clientSafeTurnFailureMessage contract.
 */
export class GraphRecursionError extends Error {
  constructor(maxSteps: number) {
    super(`Agent exceeded maximum step limit (${maxSteps}).`);
    this.name = "GraphRecursionError";
  }
}
