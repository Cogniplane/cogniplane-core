import type { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import type { ProjectInstructionsSnapshot, ModelProvider, PolicyEnforcementMode, PolicyTurnContext, TurnStopReason } from "@cogniplane/shared-types";
import type { BaseEvent } from "@ag-ui/client";

import type { RuntimeConfigBundle } from "../admin-config-records.js";
import type { RuntimeReasoningEffort } from "../../runtime-contracts.js";
import type { SkillsLibraryFiles } from "./deep-agents-skills-library.js";
import type { PolicyService } from "../policy/policy-service.js";
import type { PolicyApprovalProof } from "../policy/policy-approval-proof.js";
import type { CheckpointWriteFence, SandboxNetworkFailures, SessionExecution, SessionSandboxRecord } from "../session-execution-store.js";
import type { SandboxNetworkPolicy } from "../runtime/sandbox-network-policy.js";

/**
 * One pending HITL action extracted from a LangGraph interrupt: the tool the
 * agent wants to run, awaiting a human decision.
 */
export type DeepAgentsPendingAction = {
  /**
   * Id of the LangGraph interrupt this action belongs to. Distinct concurrent
   * interrupts (parallel subagents each hitting a gated tool) must have their
   * decisions routed per interrupt on resume. Null only for sources that
   * don't surface an id (legacy fakes) — resume then falls back to the
   * un-keyed single-interrupt shape.
   */
  interruptId: string | null;
  name: string;
  args: Record<string, unknown>;
  description?: string;
  /**
   * The model's ID of the call, for a call of the main agent's latest model
   * message. Models repeat these IDs, so it is never identity: the AG-UI driver
   * uses it only to find the server ID that it gave this call in that message.
   * Absent for delegated work.
   */
  modelCallId?: string;
  /**
   * The server ID of the proposed call: its tool card and its saved tool
   * result use it. The AG-UI driver sets it when the link is proven.
   */
  toolCallId?: string;
  /** Present when this HITL action also satisfies a Policy Center rule. */
  policyApproval?: PolicyApprovalProof;
};

/**
 * Minimal streaming surface the adapter needs from a compiled Deep Agents
 * graph. Matches the LangGraph `streamEvents` contract (v2 event envelopes)
 * without importing LangChain types, so unit tests can drive the adapter with
 * hand-built async iterables. `input` is either the user-message payload or a
 * resume Command (opaque to the adapter — built by the graph module).
 */
export type DeepAgentsGraph = {
  streamEvents(
    input: unknown,
    config: {
      version: "v2";
      callbacks?: BaseCallbackHandler[];
      /** `cogniplane_checkpoint_fence`: the execution of this run (CHECKPOINT_FENCE_KEY). */
      configurable: { thread_id: string; cogniplane_checkpoint_fence?: CheckpointWriteFence };
      context?: {
        projectInstructions: ProjectInstructionsSnapshot | null;
        /** Labelled data message of recalled memories. Model input only, never the system prompt. */
        memoryContext?: string | null;
        generativeUiContext?: string | null;
        generativeUiTransport?: "tool";
        /** Images for this turn's prompt (turn-images-middleware.ts). Model input only. */
        turnImages?: Array<{ name: string; mimeType: string; data: string }> | null;
      };
      signal?: AbortSignal;
    }
  ): AsyncIterable<Record<string, unknown>>;
};

/**
 * Session-scoped handle over the deepagentsjs graph. Owns the checkpointer for
 * the session's thread and rebuilds the compiled agent when the model changes
 * (per-turn model switching keeps the same checkpointer/thread_id, so the
 * conversation survives the rebuild).
 */
export type DeepAgentsSessionRuntime = {
  /** Changes only the native approval gate for the next active turn. */
  setApprovalSettings(approvals: NonNullable<Parameters<DeepAgentsRuntimeFactory>[0]["approvals"]>): void | Promise<void>;
  refreshCapabilities(input: {
    skillsLibraryFiles: SkillsLibraryFiles;
    mcpServers: NonNullable<Parameters<DeepAgentsRuntimeFactory>[0]["mcpServers"]>;
    approvals?: Parameters<DeepAgentsRuntimeFactory>[0]["approvals"];
    allowCommandExecution?: boolean;
    e2b?: DeepAgentsE2bOptions | null;
    systemPrompt?: string | null;
  }): Promise<void>;
  /**
   * Returns the compiled agent for `modelId` (an AVAILABLE_MODELS id, e.g.
   * "deepagents/claude-sonnet-5") at reasoning `effort`, building or rebuilding
   * as needed. Reasoning effort is baked into the chat model at construction
   * (Anthropic thinking / OpenAI reasoning.effort / Gemini thinking budget), so
   * a change to EITHER the model or the effort rebuilds the compiled agent.
   */
  getAgentForModel(modelId: string, effort?: RuntimeReasoningEffort | null): Promise<DeepAgentsGraph>;
  /**
   * Pending HITL interrupts on the thread after a stream ended (empty when
   * the turn ran to completion). Order matters: resume decisions must be
   * returned in the same order via {@link buildResumeInput}.
   */
  getPendingActions(threadId: string): Promise<DeepAgentsPendingAction[]>;
  /**
   * Builds the opaque resume payload for `streamEvents` after decisions.
   * `actions` is the same array `getPendingActions` returned (decision at
   * index i answers actions[i]); the implementation groups decisions per
   * interrupt id so concurrent interrupts each receive their own decisions.
   */
  buildResumeInput(
    actions: DeepAgentsPendingAction[],
    decisions: Array<{ type: "approve" } | { type: "reject"; message?: string }>
  ): unknown;
  /**
   * Names of the tools that came from the MCP gateway — used by the event
   * mapper to render MCP cards and by approval-kind classification. Empty
   * until the first agent compile loads them.
   */
  getMcpToolNames(): ReadonlySet<string>;
  /**
   * Tool name → gateway server id for MCP tools, recorded at load time (the
   * adapter library carries no server attribution on the tool or in stream
   * metadata). Used by the event mapper to label MCP cards.
   */
  getMcpToolServers(): ReadonlyMap<string, string>;
  /**
   * Workspace file ops backing the adapter's readRuntimeFile /
   * statRuntimeFile / writeRuntimeFile (write_artifact + per-turn artifact
   * sync). Present when the runtime has a sandbox backend; absent for
   * state-only runtimes (unit-test fakes). First use lazily creates the
   * sandbox — artifact sync therefore only pays the sandbox cost on turns
   * that actually carry artifacts.
   */
  readFileBytes?(filePath: string): Promise<Uint8Array>;
  statFile?(filePath: string): Promise<{ sizeBytes: number }>;
  writeFileBytes?(filePath: string, data: Uint8Array | ArrayBuffer | string): Promise<string>;
  /**
   * Pushes the sandbox lifetime cap back to its full window, turning it from
   * an absolute deadline into an idle timeout. Called at turn start. A no-op
   * when the sandbox has not been created yet, so it does not break laziness.
   */
  extendSandboxTimeout?(): Promise<void>;
  /**
   * Starts a turn or a job in the sandbox. Call it, synchronously, at the start
   * of every one, before anything uses the sandbox. The approved hosts can change
   * between two turns, and another replica may have owned the session, so what
   * was confirmed in an earlier turn does not carry over: the first operation of
   * the new turn reads the live network of the sandbox once, compares it with the
   * policy as it is then, and replaces the sandbox if they differ.
   *
   * It returns the function that ends the turn. Call it when the turn is over,
   * however it ended (it can be called more than once): nothing that the turn asked
   * of the sandbox runs after that. `signal` is the cancellation of the turn, and
   * the turn ends when it aborts.
   */
  beginSandboxTurn?(signal?: AbortSignal): () => void;
  /** Releases any resources held for the session (checkpointer, sandbox, …). */
  dispose(): Promise<void>;
};

/**
 * Structural view of the shared LangGraph checkpointer (PostgresSaver in
 * production, MemorySaver-compatible fakes in tests). Kept structural so this
 * module and the adapter stay import-free of LangChain packages.
 */
export type DeepAgentsCheckpointSaver = {
  deleteThread(threadId: string): Promise<void>;
  end?(): Promise<void>;
};

export type DeepAgentsE2bOptions = {
  apiKey: string;
  /** Slim code-execution template id (from E2B_TEMPLATE_ID). */
  templateId: string;
  sandboxTimeoutMs: number;
  /** Per-execute() wall-clock budget enforced at our layer. */
  executeTimeoutMs: number;
  /**
   * What the sandbox may reach: nothing, or the hosts the tenant
   * approved. The provider enforces it, and it is fixed when the sandbox is
   * created. This reads the policy from the tenant settings as it is now: a new
   * sandbox is created under it, and each turn compares the live network of the
   * sandbox with it. A sandbox that differs is replaced.
   */
  resolveNetworkPolicy: () => Promise<SandboxNetworkPolicy>;
  /** Longest time to confirm the network policy of one sandbox with the provider (E2B_NETWORK_CONFIRM_TIMEOUT_MS). */
  networkConfirmTimeoutMs: number;
  /** Longest time for one provider request in that confirmation (E2B_NETWORK_REQUEST_TIMEOUT_MS). */
  networkRequestTimeoutMs: number;
  /** Largest file that the backend reads from the sandbox (ARTIFACT_MAX_UPLOAD_BYTES). */
  maxFileReadBytes?: number;
};

/**
 * Where the sandbox id of a session is saved, so that another replica can
 * reconnect to it. The hash is that of the network policy that the sandbox was
 * created under. It is null for a sandbox that was saved before the policy
 * existed. It is a record for audits, never proof: every turn reads the live
 * network from the provider and does not use the hash to skip that.
 */
export type DeepAgentsSandboxBinding = {
  load: () => Promise<SessionSandboxRecord | null>;
  /** Written under the session lease. It throws when the lease is lost, and the new sandbox is then killed. */
  save: (previousId: string | null, sandboxId: string, networkPolicyHash: string, failures?: SandboxNetworkFailures) => Promise<void>;
  /**
   * Called before the kill of `sandboxId`, so that no next owner loads and adopts it.
   * Written under the session lease. It throws when the lease is lost or the record
   * names another sandbox, and the sandbox is then not killed. On a network
   * mismatch it saves the failure count even if no sandbox was bound.
   */
  release: (sandboxId: string | null, failures?: SandboxNetworkFailures) => Promise<void>;
};

export type DeepAgentsRuntimeFactory = (init: {
  /** Backend-owned authorization, checked before model and tool dispatch. */
  requireExecution?: () => Promise<void>;
  /**
   * Stops the turn when its tool execution context is no longer live. The
   * runtime calls it before each native tool dispatch (after
   * `requireExecution`) and after each failed provider request that the client
   * would retry. The adapter calls it at each model start through the turn's
   * callbacks (ModelStartCheck), which also covers the summaries.
   */
  requireLiveToolContext?: () => Promise<void>;
  requireSpendingAllowance?: () => void;
  /** True when the current turn holds a spending reservation. */
  hasSpendingReservation?: () => boolean;
  tenantId: string;
  sessionId: string;
  userId: string;
  runtimeId: string;
  /**
   * Resolves the API key for a model provider, DEFERRED to model-selection
   * time. The session's provider is only known once a turn's model is chosen
   * (createSession carries no model), so the graph calls this inside
   * getAgentForModel(modelId) after mapping the model to its provider. Returns
   * null when no tenant/platform key is configured for that provider — the
   * graph then throws a clear, client-safe error for that turn.
   *
   * The in-process loop calls each provider's API DIRECTLY (api.anthropic.com,
   * api.openai.com, generativelanguage.googleapis.com, openrouter.ai).
   * Usage/cost is captured in-process from stream usage_metadata.
   */
  resolveProviderKey: (provider: ModelProvider) => Promise<string | null>;
  /**
   * Optional per-provider base URL override. Keyed by public provider id.
   * Absent → each provider's default endpoint (plus MODEL_PROVIDER_META.baseUrl
   * for OpenRouter).
   */
  providerBaseUrls?: Partial<Record<ModelProvider, string>> | null;
  /** System prompt compiled from developerInstructions + memory section. */
  systemPrompt: string | null;
  /**
   * Enabled skills as a prebuilt read-only file map (path → FileData). A
   * CompositeBackend route serves it to the agent at /skills/. The native
   * deepagents skills middleware surfaces it with progressive disclosure, so the
   * system prompt does NOT inline the skills. buildSkillsLibraryFiles builds it.
   * An empty library exposes no skills and shadows any old /skills/ files.
   */
  skillsLibraryFiles?: SkillsLibraryFiles | null;
  /** Sandbox workspace root (e.g. /home/user/workspace/<sessionId>). */
  workspacePath: string;
  /**
   * How long the workspace files stay. `turn` is for a project chat. Each turn
   * of a project chat builds a new runtime and a new sandbox, so the files of a
   * turn are gone at the next one, and the workspace note in the system prompt
   * tells the model. `session` (the default) keeps the workspace across turns.
   */
  workspaceLifetime?: "session" | "turn";
  /** E2B wiring for the lazy code-execution sandbox; null disables execute. */
  e2b: DeepAgentsE2bOptions | null;
  sandboxBinding?: DeepAgentsSandboxBinding;
  /**
   * Called when a sandbox was transparently replaced — every file the agent
   * wrote and every synced artifact is gone at that point. The adapter turns it
   * into a runtime notice so the loss is visible rather than surfacing to the
   * model as an unexplained file_not_found. `reason` is `network_policy` when
   * the old sandbox did not match the current network policy.
   */
  onSandboxRecreated?: (info: { previousSandboxId: string | null; reason?: "expired" | "network_policy" }) => void;
  /**
   * Shared durable checkpointer (PostgresSaver). When absent, the factory
   * falls back to a per-session in-memory saver — conversation state then
   * dies with the process (unit tests, degraded dev).
   */
  checkpointer?: DeepAgentsCheckpointSaver;
  /**
   * MCP gateway servers for this session (compiled config). The graph module
   * connects a GatewayMcpClient with the Bearer runtime token and exposes
   * the tools to the agent.
   */
  mcpServers?: Array<{
    id: string;
    mode: "managed" | "proxy";
    url: string;
    authorization: string;
  }>;
  /**
   * Per-turn tool-context id, read at tool-call time and sent in the MCP
   * request's `_meta`, never in the tool arguments (the gateway resolves it
   * against ToolExecutionContextStore). The adapter updates `current` at turn start.
   */
  toolContextRef?: { current: string | null };
  /** Per-turn Policy Center facts used by the dynamic MCP approval predicate. */
  policyContextRef?: {
    current: {
      toolContextId: string;
      turnContext: PolicyTurnContext;
      enforcementMode: PolicyEnforcementMode;
    } | null;
  };
  policyService?: Pick<PolicyService, "evaluate">;
  /**
   * Managed-tool facts needed before the gateway call is made.
   * `requiresUserApproval` marks a tool that saves durable data: the user must
   * approve its exact arguments in every turn, whatever the tenant approval policy says.
   */
  managedToolFacts?: Record<
    string,
    { readOnly: boolean; category: string | null; requiresUserApproval?: boolean }
  >;
  /**
   * Native approval gating derived from tenant settings. `gate` false =
   * approvalPolicy "never" (no interrupts at all). Read-only tool names are
   * exempted when autoApproveReadOnly is set.
   */
  approvals?: {
    gate: boolean;
    autoApproveReadOnly: boolean;
    readOnlyToolNames: string[];
  };
  logger: import("fastify").FastifyBaseLogger;
}) => DeepAgentsSessionRuntime;

export type DeepAgentsSessionState = {
  execution?: SessionExecution;
  sessionId: string;
  tenantId: string;
  userId: string;
  runtimeId: string;
  /** Wall-clock of the last turn start (or session creation) — surfaced by
   *  the admin runtime-health view. */
  lastActiveAt: string;
  configBundle: RuntimeConfigBundle;
  abortController: AbortController;
  /** LangGraph thread id, derived from the session id. Every entry point
   *  resolves the session through tenant-scoped auth before it touches the
   *  checkpointer. */
  threadId: string;
  runtime: DeepAgentsSessionRuntime;
  /** Idle teardown timer — same RUNTIME_IDLE_TIMEOUT_MS semantics as the
   *  other adapters: armed at creation and turn end, cleared at turn start. */
  idleTimer: NodeJS.Timeout | null;
  /**
   * Aborts the in-flight turn only. Set at turn start. The Stop button gives
   * no reason; a backend stop gives one, and the interrupted RUN_FINISHED
   * carries it.
   */
  activeTurnInterrupt: { current: ((reason?: TurnStopReason) => Promise<void>) | null };
  /** Push hook for out-of-band framework events (Policy Center approvals). */
  activeTurnPush: { current: ((event: BaseEvent) => void) | null };
  /**
   * responseId of the turn currently streaming, for out-of-band events raised
   * from below the turn loop (a sandbox replaced mid-turn) that must address
   * the live response. Null when no turn is running.
   */
  activeTurnResponseId: { current: string | null };
  /**
   * Out-of-band framework events raised after a turn was claimed but BEFORE its
   * push hook exists. `onBeforeTurn` (artifact workspace sync) runs in that
   * window and is the likeliest thing to touch an expired sandbox, so notices
   * from there would otherwise be dropped exactly when they matter most.
   * Drained into the stream as soon as the hook is installed.
   */
  pendingTurnEvents: BaseEvent[];
  /**
   * True once a turn started on this runtime. A later turn on the same runtime
   * has the same workspace, so only the first turn can report that the
   * workspace of an earlier project turn is gone.
   */
  turnStarted: boolean;
  /** Per-turn toolContextId, read by MCP tool wrappers at call time. */
  toolContextRef: { current: string | null };
  policyContextRef: {
    current: {
      toolContextId: string;
      turnContext: PolicyTurnContext;
      enforcementMode: PolicyEnforcementMode;
    } | null;
  };

};
