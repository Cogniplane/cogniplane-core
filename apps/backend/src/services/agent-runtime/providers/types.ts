import type { ModelProvider } from "@cogniplane/shared-types";

import type { RuntimeReasoningEffort } from "../../../runtime-contracts.js";
import type {
  AgentMessage,
  AssistantContentBlock,
  ImageContentBlock,
  TextContentBlock,
  ThinkingBlock,
  ToolCallBlock,
  UserContentBlock
} from "../thread-types.js";

export type {
  AgentMessage,
  AssistantContentBlock,
  ImageContentBlock,
  TextContentBlock,
  ThinkingBlock,
  ToolCallBlock,
  UserContentBlock
};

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

export type ProviderStopReason = "end_turn" | "tool_use" | "max_tokens" | "refusal" | "stop_sequence" | "unknown";

export type ProviderStreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  | { type: "tool_call_delta"; index: number; id?: string; name?: string; argsDelta: string }
  | {
      type: "message_complete";
      content: AssistantContentBlock[];
      providerState?: { provider: ModelProvider; model: string; items: unknown[] };
      stopReason: ProviderStopReason;
      usage: NormalizedUsage | null;
    };

export type ProviderCallRequest = {
  provider: ModelProvider;
  modelId: string;
  vendorModel: string;
  apiKey: string;
  baseUrl: string | null;
  systemPrompt: string | null;
  messages: readonly AgentMessage[];
  tools: readonly ToolDefinition[];
  effort: RuntimeReasoningEffort | null;
  maxTokens?: number;
  signal: AbortSignal;
  /** Zero retries when a spending reservation meters the turn. */
  maxRetries: number;
  /** Runs before each retry attempt to abort if execution/tool context died. */
  beforeRetry?: () => Promise<void>;
  /** Optional fetch implementation override (for tests). */
  fetchFn?: typeof fetch;
};

export type ModelTransport = (request: ProviderCallRequest) => AsyncIterable<ProviderStreamEvent>;

export function isValidTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Raised when a model refuses the request (Anthropic stop_reason="refusal",
 * OpenAI refusal output, Gemini safety block, Z.AI sensitive).
 * Named `ModelRefusalError` so `clientSafeTurnFailureMessage` classifies it
 * cleanly with fixed client text (never exposing raw provider text).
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
 * 5xx collapse to generic text. Never embeds request payloads or API keys.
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
