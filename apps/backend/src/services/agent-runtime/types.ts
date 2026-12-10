import type { BaseEvent } from "@ag-ui/client";
import type { FastifyBaseLogger } from "fastify";
import type { ModelProvider, ProjectInstructionsSnapshot, TurnStopReason } from "@cogniplane/shared-types";

import type { RuntimeReasoningEffort } from "../../runtime-contracts.js";
import type { RuntimeConfigBundle } from "../dynamic-config-service.js";
import type { PolicyService } from "../policy/policy-service.js";
import type { SandboxNetworkPolicy } from "../runtime/sandbox-network-policy.js";
import type { CheckpointWriteFence, SessionExecution } from "../session-execution-store.js";
import type { TurnImage } from "./agent-loop.js";
import type { ApprovalDecision, ApprovalSettings, PendingApprovalAction, TurnPolicyContext } from "./approval-gate.js";
import type { ModelTransport, NormalizedUsage } from "./providers/types.js";
import type { SpendingMeter } from "./spending-meter.js";
import type { ThreadStore } from "./thread-types.js";
import type { E2bSandboxBinding, SandboxReplacementReason } from "./workspace/e2b-workspace.js";
import type { SkillsLibraryFiles } from "./workspace/skills-library.js";

export type ManagedToolFactInput = {
  readOnly: boolean;
  category: string | null;
  requiresUserApproval?: boolean;
};

export type E2bConfigOptions = {
  apiKey: string;
  templateId: string;
  sandboxTimeoutMs: number;
  executeTimeoutMs: number;
  resolveNetworkPolicy: () => Promise<SandboxNetworkPolicy>;
  networkConfirmTimeoutMs: number;
  networkRequestTimeoutMs: number;
  maxFileReadBytes?: number;
};

export type SessionMcpServerConfig = {
  id: string;
  mode: "managed" | "proxy";
  url: string;
  authorization: string;
};

export type SessionRuntimeInit = {
  tenantId: string;
  sessionId: string;
  userId: string;
  runtimeId: string;
  resolveProviderKey: (provider: ModelProvider) => Promise<string | null>;
  providerBaseUrls?: Partial<Record<ModelProvider, string>> | null;
  transport?: ModelTransport;
  fetchFn?: typeof fetch;
  systemPrompt: string | null;
  skillsLibraryFiles?: SkillsLibraryFiles;
  workspacePath: string;
  workspaceLifetime?: "session" | "turn";
  mcpServers?: SessionMcpServerConfig[];
  managedToolFacts?: Record<string, ManagedToolFactInput>;
  approvals?: ApprovalSettings;
  policyService?: Pick<PolicyService, "evaluate">;
  e2b: E2bConfigOptions | null;
  sandboxBinding?: E2bSandboxBinding;
  onSandboxRecreated?: (info: { previousSandboxId: string | null; reason?: SandboxReplacementReason }) => void;
  threadStore?: ThreadStore;
  requireExecution?: () => Promise<void>;
  requireLiveToolContext?: () => Promise<void>;
  logger: FastifyBaseLogger;
};

export type SessionTurnParams = {
  assistantMessageId: string;
  modelId: string;
  contextWindow?: number;
  effort: RuntimeReasoningEffort | null;
  promptText: string;
  conversationMessages?: Array<{ role: "user" | "assistant"; content: string }>;
  projectInstructions?: ProjectInstructionsSnapshot | null;
  memoryContext?: string | null;
  generativeUiContext?: string | null;
  generativeUiTransport?: "tool";
  turnImages?: TurnImage[];
  toolContextId: string | null;
  policyContext: TurnPolicyContext | null;
  checkpointFence?: CheckpointWriteFence;
  signal: AbortSignal;
  spendingMeter?: SpendingMeter;
  onUsage: (usage: NormalizedUsage | null) => void;
  onReady?: () => Promise<void>;
  awaitDecisions: (actions: PendingApprovalAction[], emit: (event: BaseEvent) => void) => Promise<ApprovalDecision[]>;
  onApprovalRound?: (signal?: AbortSignal) => Promise<void>;
  emit: (event: BaseEvent) => void;
};

export type SessionCapabilityRefresh = {
  skillsLibraryFiles: SkillsLibraryFiles;
  allowCommandExecution?: boolean;
  e2b?: E2bConfigOptions | null;
  approvals?: ApprovalSettings;
  systemPrompt?: string | null;
  mcpServers: SessionMcpServerConfig[];
};

export interface NativeSessionRuntime {
  setApprovalSettings(next: ApprovalSettings): void;
  refreshCapabilities(next: SessionCapabilityRefresh): Promise<void>;
  runTurn(params: SessionTurnParams): Promise<void>;
  getMcpToolNames(): ReadonlySet<string>;
  getMcpToolServers(): ReadonlyMap<string, string>;
  readFileBytes?: (filePath: string) => Promise<Uint8Array>;
  statFile?: (filePath: string) => Promise<{ sizeBytes: number }>;
  writeFileBytes?: (filePath: string, data: Uint8Array | ArrayBuffer | string) => Promise<string>;
  extendSandboxTimeout?: () => Promise<void>;
  beginSandboxTurn?: (signal?: AbortSignal) => () => void;
  dispose(): Promise<void>;
}

export type NativeRuntimeFactory = (init: SessionRuntimeInit) => NativeSessionRuntime;

export type NativeSessionState = {
  execution?: SessionExecution;
  sessionId: string;
  tenantId: string;
  userId: string;
  runtimeId: string;
  lastActiveAt: string;
  configBundle: RuntimeConfigBundle;
  abortController: AbortController;
  threadId: string;
  runtime: NativeSessionRuntime;
  idleTimer: NodeJS.Timeout | null;
  activeTurnInterrupt: { current: ((reason?: TurnStopReason) => Promise<void>) | null };
  activeTurnPush: { current: ((event: BaseEvent) => void) | null };
  activeTurnResponseId: { current: string | null };
  pendingTurnEvents: BaseEvent[];
  turnStarted: boolean;
  toolContextRef: { current: string | null };
  policyContextRef: {
    current: {
      toolContextId: string;
      turnContext: TurnPolicyContext["turnContext"];
      enforcementMode: RuntimeConfigBundle["runtimePolicy"]["policyEnforcementMode"];
    } | null;
  };
};
