import type { ModelProvider } from "@cogniplane/shared-types";

import type { CheckpointWriteFence } from "../session-execution-store.js";

export type ImageContentBlock = {
  type: "image";
  mimeType: string;
  /** Base64-encoded bytes. Transient per-turn only; never persisted. */
  data: string;
};

export type TextContentBlock = {
  type: "text";
  text: string;
};

export type UserContentBlock = TextContentBlock | ImageContentBlock;

export type ToolCallBlock = {
  type: "tool_use";
  /** Provider-issued tool call ID (preserved for replay). */
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** Opaque provider-specific metadata (e.g. Gemini thoughtSignature). */
  providerMeta?: { provider: ModelProvider; model: string; data: unknown };
};

export type ThinkingBlock = {
  type: "thinking";
  text: string;
  /** Anthropic signature / Gemini thoughtSignature for same-provider replay. */
  signature?: string;
  /** Redacted thinking data (Anthropic redacted_thinking). */
  redactedData?: string;
  providerMeta?: { provider: ModelProvider; model: string; data: unknown };
};

export type AssistantContentBlock = TextContentBlock | ThinkingBlock | ToolCallBlock;

export type AgentMessage =
  | {
      role: "user";
      content: string | UserContentBlock[];
      /** Transient injected context (images, project instructions, memory, UI guide). Never saved. */
      transient?: boolean;
    }
  | {
      role: "assistant";
      content: AssistantContentBlock[];
      /** Opaque provider continuation payload (e.g. OpenAI Responses output items). */
      providerState?: { provider: ModelProvider; model: string; items: unknown[] };
    }
  | {
      role: "tool";
      toolCallId: string;
      toolName: string;
      content: string | UserContentBlock[];
      isError?: boolean;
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

export type LoadedThread = {
  messages: AgentMessage[];
  /** Sequence numbers parallel to `messages` (synthetic repaired tail entries share `lastSeq`). */
  messageSeqs: number[];
  /** Highest persisted message sequence number at load time (0 if empty). */
  lastSeq: number;
  todos: TodoItem[];
  summary: string | null;
  summaryThroughSeq: number;
  files: Map<string, StoredVirtualFile>;
  /** Latest root legacy checkpoint ID imported into this thread, if any. */
  legacyCheckpointId: string | null;
  /** True once the native runtime has committed at least one write to this thread. */
  nativeOwned: boolean;
};

export type AppendStepInput = {
  messages?: readonly AgentMessage[];
  todos?: readonly TodoItem[];
  fileMutations?: readonly VirtualFileMutation[];
};

export type CompactSummaryInput = {
  expectedSummaryThroughSeq: number;
  newSummaryThroughSeq: number;
  summary: string;
};

export interface ThreadStore {
  loadThread(tenantId: string, sessionId: string, options?: { includeFiles?: boolean }): Promise<LoadedThread>;
  appendStep(fence: CheckpointWriteFence, sessionId: string, input: AppendStepInput): Promise<{ lastSeq: number }>;
  compactSummary(fence: CheckpointWriteFence, sessionId: string, input: CompactSummaryInput): Promise<boolean>;
  deleteThread(tenantId: string, sessionId: string): Promise<void>;
}
