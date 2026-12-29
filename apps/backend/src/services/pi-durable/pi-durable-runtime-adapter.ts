// Pi Durable RuntimeAdapter implementing Cogniplane's full RuntimeAdapter
// contract over @earendil-works/pi-durable + @earendil-works/pi-ai.
//
// Preserves all Cogniplane security, tenant-isolation, RLS, WriteFence,
// step-atomic approval, Policy Center single-use proof, SpendingMeter, usage
// flush, sandbox disposal, and AG-UI streaming contracts with zero LangChain,
// LangGraph, or deepagents dependencies.

import path from "node:path";

import { EventType, type BaseEvent } from "@ag-ui/core";
import {
  type ModelProvider,
  type PolicyTurnContext,
  type ProjectApprovalMode,
  type ProjectInstructionsSnapshot,
  type TurnStopReason
} from "@cogniplane/shared-types";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { AssistantMessage, Models, UserMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  createRegistry,
  Harness,
  LiveDoc,
  MemoryStorage,
  ProviderDoc,
  ROOT_CONVERSATION_ID,
  SessionFailed,
  UserEntry,
  type ConversationView,
  type EntryId,
  type Extension,
  type Observation,
  type Storage,
  type TaskId,
  type Wake
} from "@earendil-works/pi-durable";
import type { FastifyBaseLogger } from "fastify";
import type { Pool } from "pg";

import type { AppConfig } from "../../config.js";
import type { RuntimeManifest } from "../../domain/runtime-manifest.js";
import { withTenantScope } from "../../lib/db.js";
import { AsyncQueue } from "../../lib/async-queue.js";
import { runtimeTokenSecret } from "../../lib/derived-secrets.js";
import { generateRuntimeToken, runtimeTokenExpiry } from "../../lib/runtime-token.js";
import { uuidv7 } from "../../lib/uuid.js";
import {
  resolveTurnApprovalSettings,
  SessionBusyError,
  type RuntimeAdapter,
  type RuntimeApprovalDecision,
  type RuntimeApprovalKind,
  type RuntimeReasoningEffort,
  type RuntimeSessionRef,
  type RuntimeUserInput
} from "../../runtime-contracts.js";
import type { ActivationTracker } from "../activation-tracker.js";
import type { ActiveTurnsRegistry } from "../active-turns-registry.js";
import type { AuditEventStore } from "../audit-event-store.js";
import type { ApprovalStore } from "../auth/approval-store.js";
import type { ToolContextLiveness, ToolExecutionContextStore } from "../auth/tool-execution-context-store.js";
import type { DynamicConfigService } from "../dynamic-config-service.js";
import type { ManagedToolCatalog } from "../managed-tools/catalog.js";
import { MEMORY_SAVE_TOOL, prepareMemorySaveApproval, type DurableWriteApproval } from "../memory-consent.js";
import type { MemoryStore } from "../memory-store.js";
import { buildMemoryDataContext, buildMemorySectionLines, loadWorkspaceMemories } from "../memory-workspace-section.js";
import { MessageStore, type TokenUsageRecord } from "../message-store.js";
import type { ModelSpendingStore } from "../model-spending-store.js";
import type { PolicyService } from "../policy/policy-service.js";
import {
  ApprovalCoordinator,
  type ApprovalPublish,
  type ApprovalRequest,
  type ApprovalTurn
} from "../runtime/approval-coordinator.js";
import { E2B_WORKSPACE_BASE } from "../runtime/e2b-sandbox.js";
import {
  E2bSandboxDisposal,
  type ReleasedSandbox,
  type SandboxDisposalOutcome
} from "../runtime/e2b-sandbox-disposal.js";
import { clearIdleTimer, scheduleIdleTeardown } from "../runtime/idle-teardown.js";
import type { ProviderCredentials } from "../runtime/provider-credentials.js";
import type { RuntimeSessionStore } from "../runtime/runtime-session-store.js";
import { resolveSandboxNetworkPolicy } from "../runtime/sandbox-network-policy.js";
import { createStageTimer } from "../runtime/startup-timing.js";
import {
  SessionExecutionError,
  type SandboxNetworkFailures,
  type SessionExecution,
  type SessionExecutionStore
} from "../session-execution-store.js";
import type { SessionStore } from "../session-store.js";
import type { SkillBundleStorage } from "../skills/skill-bundle-storage.js";
import type { TenantMemberStore } from "../tenant-member-store.js";
import { calculateCostUsd } from "../token-cost-calculator.js";
import { bindTurnToolContext } from "../turn-execution.js";
import { AguiTurnEmitter } from "./agui-emitter.js";
import { approvalRequiredEvent, interruptedResult, runtimeNoticeEvent, turnStopReasonOf } from "./agui-events.js";
import type {
  ApprovalDecision,
  ApprovalSettings,
  McpToolFacts,
  PendingApprovalAction,
  PolicyApprovalProof,
  TurnPolicyContext
} from "./approval-gate.js";
import {
  GatewayMcpClient,
  type GatewayMcpServer,
  type GatewayMcpToolDescriptor
} from "./gateway-mcp-client.js";
import {
  createMeteredModels,
  mapEffortToThinkingLevel,
  type ActiveTurnModelContext
} from "./metered-models.js";
import {
  defaultEffortForModel,
  defaultModelId,
  resolveModelConstruction
} from "./model-registry.js";
import {
  CogniplaneSeedDoc,
  CogniplaneVirtualFilesDoc,
  createApprovalsExtension,
  createMcpExtension,
  createPromptExtension,
  createRenderUiExtension,
  createSubagentExtension,
  createTodosExtension,
  createWorkspaceExtension,
  deserializeVirtualFilesDoc,
  StepApprovalSignal,
  type ActiveTurnExtensionContext,
  type StepApprovalRegistration,
  type StepApprovalSignalValue
} from "./pi-extensions.js";
import { PiLiveToAguiBridge } from "./pi-live-agui-bridge.js";
import {
  maxUsage,
  turnEndPublication,
  usageCountersOf,
  usageDelta,
  type PublicationState,
  type StoredPublication,
  type UsageCounters
} from "./publication.js";
import {
  PostgresDurableStorage,
  type CheckpointWriteFence
} from "./postgres-durable-storage.js";
import { labelProjectHistory } from "./project-history.js";
import {
  GraphRecursionError,
  ProviderHttpError,
  type NormalizedUsage,
  type TurnImage
} from "./runtime-types.js";
import { SpendingMeter } from "./spending-meter.js";
import { buildBuiltinToolDefinitions, RESERVED_BUILTIN_TOOL_NAMES } from "./tools.js";
import { CompositeWorkspace } from "./workspace/composite-workspace.js";
import { E2bWorkspace, type E2bWorkspaceOptions } from "./workspace/e2b-workspace.js";
import {
  buildSkillsLibraryFiles,
  buildSkillsPromptSection,
  createSkillsWorkspace,
  type SkillsLibraryFiles
} from "./workspace/skills-library.js";
import { StateWorkspace } from "./workspace/state-workspace.js";
import type { Workspace } from "./workspace/types.js";

const PROVIDER_ID = "pi-durable";
const LIVENESS_READ_RETRY_DELAYS_MS = [100, 250];
const MODEL_REFUSAL_MESSAGE = "The model refused this request. Change the request, or select another model.";
const WORKSPACE_WRITE_TOOLS = new Set(["write_file", "edit_file", "execute"]);
const ROOT_MAX_TURNS = 100;
const MAX_CUTOVER_SEED_MESSAGES = 200;
const APPROVAL_SIBLING_DECLINED_MESSAGE =
  "This action did not run: another action in the same step was not approved.";

export const USAGE_FLUSH_DEADLINE_MS = 5_000;
export const WORKSPACE_RESET_NOTICE_TTL_MS = 24 * 60 * 60 * 1_000;

type SavedTurnMessage = Awaited<ReturnType<MessageStore["listBySession"]>>["messages"][number];
type CompiledConfigBundle = Awaited<ReturnType<DynamicConfigService["compileRuntimeConfig"]>>;

type WarmHarnessEntry = {
  harness: Harness;
  storage: PostgresDurableStorage;
  configKey: string;
  modelCtxRef: { current: ActiveTurnModelContext | null };
  extCtxRef: { current: ActiveTurnExtensionContext | null };
  wakeEnqueueRef: { current: ((wake: Wake) => void) | null };
  extensions: Extension[];
  mcpSignature: string;
  renderUiEnabled: boolean;
  allowCommandExecution: boolean;
};

type PiSessionState = {
  execution?: SessionExecution;
  sessionId: string;
  tenantId: string;
  userId: string;
  runtimeId: string;
  lastActiveAt: string;
  configBundle: CompiledConfigBundle;
  abortController: AbortController;
  threadId: string;
  idleTimer: NodeJS.Timeout | null;
  activeTurnInterrupt: { current: ((reason?: TurnStopReason) => Promise<void>) | null };
  activeTurnPush: { current: ((event: BaseEvent) => void) | null };
  activeTurnResponseId: { current: string | null };
  pendingTurnEvents: BaseEvent[];
  turnStarted: boolean;
  toolContextRef: { current: string | null };
  policyContextRef: { current: TurnPolicyContext | null };
  // Session-scoped workspace and MCP resources (kept warm across personal turns).
  allowCommandExecution: boolean;
  workspacePath: string;
  e2bWorkspace: E2bWorkspace | null;
  stateWorkspace: StateWorkspace | null;
  stateWorkspaceHydrated: boolean;
  skillsLibraryFiles: SkillsLibraryFiles;
  skillsPromptSection: string | null;
  workspace: CompositeWorkspace;
  mcpServerConfigs: Array<GatewayMcpServer & { mode: "managed" | "proxy" }>;
  runtimeAuthorization: string;
  runtimeTokenExpiresAtMs: number;
  mcpLoaded: boolean;
  mcpClient: GatewayMcpClient | null;
  mcpTools: GatewayMcpToolDescriptor[];
  mcpToolNames: Set<string>;
  mcpToolServers: Map<string, string>;
  mcpToolFacts: Map<string, McpToolFacts>;
  systemPrompt: string | null;
  approvals: ApprovalSettings;
  /** Used for personal sessions only when no Postgres Pool is provided (unit tests). */
  fallbackMemoryStorage: MemoryStorage | null;
  /**
   * Warm per-session Postgres Harness reused across consecutive personal turns
   * on the same replica whenever `pi_durable_sessions.next_seq` still matches
   * `storage.getLastCommittedSeq()`.
   */
  warmHarness: WarmHarnessEntry | null;
};

type StepApprovalState = {
  stepKey: string;
  conversationId: StepApprovalRegistration["conversationId"];
  assistantEntryId: EntryId;
  isRoot: boolean;
  tasks: Map<TaskId, { callId: string; argsHash: string }>;
  signaledTasks: Set<TaskId>;
  resolved: boolean;
  approved: boolean;
  unclaimedProofs: Array<{ modelCallId: string; argsHash: string; proof: PolicyApprovalProof }>;
  unclaimedRejections: Array<{ modelCallId: string; argsHash: string; reason: string }>;
  defaultRejectionReason: string;
  expiresAtMs: number;
};

function sessionOwnershipMismatch(): Error & { statusCode: number } {
  return Object.assign(new Error("Session is owned by another user or tenant"), { statusCode: 403 });
}

function withUsageFlushDeadline(work: Promise<void>, deadlineMs = USAGE_FLUSH_DEADLINE_MS): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve();
    }, deadlineMs);
    timer.unref?.();
    work.finally(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    });
  });
}

function previousTurnWithWorkspaceWrites(messages: readonly SavedTurnMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role !== "assistant") continue;
    const items = msg.toolResults ?? [];
    if (items.some((item) => item.status === "completed" && item.toolName !== null && WORKSPACE_WRITE_TOOLS.has(item.toolName))) {
      return msg.messageId;
    }
    return null;
  }
  return null;
}

function splitUserInputs(
  prompt: string,
  userInputs?: RuntimeUserInput[]
): { promptText: string; turnImages: TurnImage[] } {
  if (!userInputs || userInputs.length === 0) {
    return { promptText: prompt, turnImages: [] };
  }
  const texts: string[] = [];
  const turnImages: TurnImage[] = [];
  for (const item of userInputs) {
    if (item.type === "text") {
      texts.push(item.text);
    } else if (item.type === "image") {
      turnImages.push({ name: item.name, mimeType: item.mimeType, data: item.data });
    }
  }
  return {
    promptText: texts.length > 0 ? texts.join("\n") : prompt,
    turnImages
  };
}

function unwrapError(err: unknown): Error {
  if (err instanceof SessionFailed && err.cause instanceof Error) {
    return err.cause;
  }
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * Subclass of MemoryStorage used only in non-Postgres unit tests so per-turn
 * `Harness.close()` leaves the in-memory store open for subsequent turns.
 */
class ReusableMemoryStorage extends MemoryStorage {
  override async close(): Promise<void> {}
}

export type PiDurableRuntimeStores = {
  /** Shared `app_user` Postgres pool used by PostgresDurableStorage (optional in unit tests). */
  pool?: Pool;
  approvals: ApprovalStore;
  executions?: Pick<SessionExecutionStore, "isCurrent" | "bindRuntime"> &
    Partial<Pick<SessionExecutionStore, "sandboxBinding" | "bindSandboxId" | "releaseSandboxId" | "stoppedBySecurityChange">>;
  conversationMessages?: Pick<MessageStore, "listBySession">;
  sessions: Pick<SessionStore, "getReadable">;
  auditEvents: AuditEventStore;
  activationTracker?: Pick<ActivationTracker, "recordMaterialization">;
  runtimeSessions?: RuntimeSessionStore;
  memories?: MemoryStore;
  policyService: Pick<PolicyService, "evaluate">;
  messages?: Pick<MessageStore, "addTokenUsage"> & Partial<Pick<MessageStore, "create" | "listBySession">>;
  modelSpending: Pick<ModelSpendingStore, "reserve" | "startCall" | "completeCall" | "failCall" | "finish">;
  skillBundles?: Pick<SkillBundleStorage, "materializeBundle">;
  tenantMembers: Pick<TenantMemberStore, "isUserBetaTester"> &
    Partial<Pick<TenantMemberStore, "getActiveRole">>;
  toolContexts: Pick<ToolExecutionContextStore, "extend" | "liveness"> &
    Partial<Pick<ToolExecutionContextStore, "create">>;
  activeTurns: Pick<ActiveTurnsRegistry, "keepAlive" | "snapshot">;
  sandboxDisposal?: Pick<E2bSandboxDisposal, "destroy">;
  /** Optional tenant-policy model resolver for background durable wake turns. */
  resolveWakeModel?: (
    tenantId: string,
    requestedModel: string | undefined
  ) => Promise<{ ok: true; modelId: string; contextWindow?: number } | { ok: false; message: string }>;
};

export type PiDurableRuntimeOptions = {
  /** Injectable pi-ai Models instance (e.g. fauxProvider) for deterministic tests. */
  models?: Models;
  /** Injectable fetch implementation for GatewayMcpClient tests. */
  fetchFn?: typeof fetch;
  /** Optional custom clock for Pi Durable Harness (defaults to Date.now). */
  now?: () => number;
  /** Root entries that one publication transaction reads (default 2000). For tests. */
  publicationScanEntries?: number;
};

export class PiDurableRuntimeAdapter implements RuntimeAdapter {
  readonly id: string = PROVIDER_ID;
  private readonly sessions = new Map<string, PiSessionState>();
  private readonly pendingSessionCreations = new Map<
    string,
    { tenantId: string; userId: string; executionId?: string; promise: Promise<RuntimeSessionRef> }
  >();
  private readonly activeTurns = new Set<string>();
  private readonly pendingIntegrationInvalidations = new Set<string>();
  private readonly pendingWorkspaceResetNotices = new Map<
    string,
    { noticeId: string; message: string; expiryTimer: NodeJS.Timeout }
  >();
  private readonly approvalCoordinator: ApprovalCoordinator;
  private readonly sandboxDisposal: Pick<E2bSandboxDisposal, "destroy"> | null;

  constructor(
    private readonly config: AppConfig,
    private readonly dynamicConfig: DynamicConfigService,
    private readonly log: FastifyBaseLogger,
    private readonly stores: PiDurableRuntimeStores,
    private readonly providerCredentials?: ProviderCredentials,
    private readonly managedToolCatalog?: Pick<ManagedToolCatalog, "listIds" | "listReadOnlyIds" | "get">,
    private readonly options: PiDurableRuntimeOptions = {}
  ) {
    for (const name of ["policyService", "modelSpending", "toolContexts", "activeTurns"] as const) {
      if (!stores[name]) throw new Error(`PiDurableRuntimeAdapter requires ${name}.`);
    }
    this.approvalCoordinator = new ApprovalCoordinator({
      approvals: stores.approvals,
      auditEvents: stores.auditEvents,
      logger: log,
      ttlMs: config.APPROVAL_REQUEST_TTL_MS
    });
    this.sandboxDisposal =
      stores.sandboxDisposal ??
      (config.E2B_API_KEY
        ? new E2bSandboxDisposal({
            apiKey: config.E2B_API_KEY,
            requestTimeoutMs: config.E2B_NETWORK_REQUEST_TIMEOUT_MS,
            deadlineMs: config.E2B_NETWORK_CONFIRM_TIMEOUT_MS,
            logger: log
          })
        : null);
  }

  hasActiveTurn(sessionId: string): boolean {
    return this.activeTurns.has(sessionId);
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  hasRuntime(sessionId: string, runtimeId: string): boolean {
    const state = this.sessions.get(sessionId);
    return Boolean(state && state.runtimeId === runtimeId && !state.abortController.signal.aborted);
  }

  async createSession(input: {
    tenantId: string;
    sessionId: string;
    userId: string;
    execution?: SessionExecution;
  }): Promise<RuntimeSessionRef> {
    const inFlight = this.pendingSessionCreations.get(input.sessionId);
    if (inFlight) {
      if (
        inFlight.tenantId !== input.tenantId ||
        inFlight.userId !== input.userId ||
        inFlight.executionId !== input.execution?.executionId
      ) {
        throw sessionOwnershipMismatch();
      }
      return inFlight.promise;
    }
    const creation = this.createOrRefreshSession(input).finally(() => {
      this.pendingSessionCreations.delete(input.sessionId);
    });
    this.pendingSessionCreations.set(input.sessionId, {
      tenantId: input.tenantId,
      userId: input.userId,
      executionId: input.execution?.executionId,
      promise: creation
    });
    return creation;
  }

  private async createOrRefreshSession(
    input: {
      tenantId: string;
      sessionId: string;
      userId: string;
      execution?: SessionExecution;
    },
    options?: { allowScheduledSandboxBinding?: boolean; callerHoldsActiveTurn?: boolean }
  ): Promise<RuntimeSessionRef> {
    const { sessionId } = input;
    await this.requireRuntimeSessionAccess(input);
    if (input.execution) {
      if (
        input.execution.tenantId !== input.tenantId ||
        input.execution.userId !== input.userId ||
        input.execution.sessionId !== sessionId ||
        !this.stores.executions ||
        !(await this.stores.executions.isCurrent(input.execution))
      ) {
        throw new SessionExecutionError("execution_stopped", 403);
      }
      if (!options?.callerHoldsActiveTurn && this.activeTurns.has(sessionId)) throw new SessionBusyError(sessionId);
      const previous = this.sessions.get(sessionId);
      if (previous && previous.tenantId !== input.tenantId) throw sessionOwnershipMismatch();
      if (previous?.execution?.executionId === input.execution.executionId && !previous.abortController.signal.aborted) {
        return {
          sessionId,
          runtimeId: previous.runtimeId,
          runtimePolicy: previous.configBundle.runtimePolicy,
          mcpServerSources: previous.configBundle.sources.mcpServers,
          integrationAccounts: previous.configBundle.sources.integrationAccounts ?? {}
        };
      }
      if (input.execution.projectId) {
        if (previous) await this.abortSession({ tenantId: previous.tenantId, sessionId, userId: previous.userId });
        return this.buildSession(input);
      }
      if (
        previous &&
        (!previous.execution ||
          previous.execution.projectId ||
          (previous.execution.turnContext ?? "interactive") !== (input.execution.turnContext ?? "interactive"))
      ) {
        await this.abortSession({ tenantId: previous.tenantId, sessionId, userId: previous.userId });
        return this.buildSession(input, options);
      }
      if (previous && !previous.abortController.signal.aborted) {
        if (previous.userId !== input.userId) throw sessionOwnershipMismatch();
      }
    }

    const existing = this.sessions.get(sessionId);
    if (existing && !existing.abortController.signal.aborted) {
      if (existing.tenantId !== input.tenantId || existing.userId !== input.userId) {
        throw sessionOwnershipMismatch();
      }
      if (!options?.callerHoldsActiveTurn && this.activeTurns.has(sessionId)) throw new SessionBusyError(sessionId);
      const beta = await this.stores.tenantMembers.isUserBetaTester(input.tenantId, input.userId);
      const bundle = await this.dynamicConfig.compileRuntimeConfig(input.tenantId, beta, {
        sessionId,
        userId: input.userId
      });
      // Rotate the MCP runtime token whenever its remaining lifetime cannot
      // cover a full turn plus the configured approval window (capped to 75%
      // of TTL). In-flight requests also rotate dynamically via getAuthorization.
      const turnCoverageMs = Math.max(
        5 * 60_000,
        this.config.RUNTIME_TURN_TIMEOUT_MS + this.config.APPROVAL_REQUEST_TTL_MS
      );
      const tokenRefreshSkewMs = Math.min(turnCoverageMs, Math.floor(this.config.RUNTIME_TOKEN_TTL_MS * 0.75));
      if (bundle.hash !== existing.configBundle.hash) {
        await this.refreshSessionCapabilities(existing, bundle);
        existing.configBundle = bundle;
      } else {
        this.ensureFreshRuntimeToken(existing, tokenRefreshSkewMs);
      }
      if (input.execution && this.stores.executions) {
        await this.stores.executions.bindRuntime(input.execution, existing.runtimeId);
        existing.execution = input.execution;
        // A failed tool commit can leave pending writes. Never give those
        // writes a new lease. Uploads for this execution arrive after binding.
        if (existing.stateWorkspace?.peekMutations().length) {
          existing.stateWorkspace = new StateWorkspace();
          existing.workspace = new CompositeWorkspace(
            existing.stateWorkspace,
            createSkillsWorkspace(existing.skillsLibraryFiles)
          );
          existing.stateWorkspaceHydrated = false;
        } else if (!existing.warmHarness) {
          existing.stateWorkspaceHydrated = false;
        }
      }
      return {
        sessionId,
        runtimeId: existing.runtimeId,
        runtimePolicy: existing.configBundle.runtimePolicy,
        mcpServerSources: existing.configBundle.sources.mcpServers,
        integrationAccounts: existing.configBundle.sources.integrationAccounts ?? {}
      };
    }

    return this.buildSession(input, options);
  }

  private async resolveSandboxPolicy(tenantId: string, sessionId: string) {
    const policy = await this.dynamicConfig.getRuntimePolicy(tenantId);
    return resolveSandboxNetworkPolicy(policy.sandboxEgressDomains, (rejected) =>
      this.log.warn({ sessionId, rejected }, "Dropped approved sandbox hosts that fail the host check")
    );
  }

  private buildE2bOptions(
    tenantId: string,
    sessionId: string,
    runtimeId: string,
    execution?: SessionExecution,
    options?: { allowScheduledSandboxBinding?: boolean }
  ): E2bWorkspaceOptions | null {
    if (!this.config.E2B_API_KEY) return null;
    const sandboxBinding =
      execution &&
      !execution.projectId &&
      (execution.turnContext !== "scheduled" || options?.allowScheduledSandboxBinding) &&
      this.stores.executions?.sandboxBinding &&
      this.stores.executions?.bindSandboxId &&
      this.stores.executions?.releaseSandboxId
        ? {
            load: async () => {
              const current = this.sessions.get(sessionId)?.execution;
              if (!current) throw new SessionExecutionError("execution_stopped", 403);
              return this.stores.executions!.sandboxBinding!(current);
            },
            save: async (
              previousId: string | null,
              sandboxId: string,
              networkPolicyHash: string,
              failures?: SandboxNetworkFailures
            ) => {
              const current = this.sessions.get(sessionId)?.execution;
              if (!current) throw new SessionExecutionError("execution_stopped", 403);
              await this.stores.executions!.bindSandboxId!(current, previousId, sandboxId, networkPolicyHash, failures);
            },
            release: async (sandboxId: string | null, failures?: SandboxNetworkFailures) => {
              const current = this.sessions.get(sessionId)?.execution;
              if (!current) throw new SessionExecutionError("execution_stopped", 403);
              await this.stores.executions!.releaseSandboxId!(current, sandboxId, failures);
            }
          }
        : undefined;

    const requireOwnership =
      execution && this.stores.executions
        ? async () => {
            const current = this.sessions.get(sessionId)?.execution;
            if (!current || !(await this.stores.executions!.isCurrent(current))) {
              throw new SessionExecutionError("execution_stopped", 403);
            }
          }
        : undefined;

    return {
      sessionId,
      runtimeId,
      workspacePath: path.posix.join(E2B_WORKSPACE_BASE, sessionId),
      apiKey: this.config.E2B_API_KEY,
      templateId: this.config.E2B_TEMPLATE_ID,
      sandboxTimeoutMs: this.config.E2B_SANDBOX_TIMEOUT_MS,
      executeTimeoutMs: this.config.DEEP_AGENTS_EXECUTE_TIMEOUT_MS,
      resolveNetworkPolicy: () => this.resolveSandboxPolicy(tenantId, sessionId),
      networkConfirmTimeoutMs: this.config.E2B_NETWORK_CONFIRM_TIMEOUT_MS,
      networkRequestTimeoutMs: this.config.E2B_NETWORK_REQUEST_TIMEOUT_MS,
      maxFileReadBytes: this.config.ARTIFACT_MAX_UPLOAD_BYTES,
      sandboxBinding,
      requireOwnership,
      onSandboxRecreated: ({ previousSandboxId, reason }) => {
        const sessionState = this.sessions.get(sessionId);
        if (!sessionState) return;
        const responseId = sessionState.activeTurnResponseId.current;
        if (!responseId) return;
        const push =
          sessionState.activeTurnPush.current ??
          ((event: BaseEvent) => sessionState.pendingTurnEvents.push(event));
        push(
          runtimeNoticeEvent({
            noticeId: `sandbox-recreated:${previousSandboxId ?? responseId}`,
            level: "warning",
            title: "Workspace reset",
            message:
              (reason === "network_policy"
                ? "The execution sandbox did not match the current network policy and was replaced. "
                : "The execution sandbox expired and was replaced. ") +
              "Files written earlier in this session, and artifacts synced into the workspace, are no longer on disk and need to be recreated.",
            createdAt: new Date().toISOString()
          })
        );
      },
      logger: this.log
    };
  }

  private buildManagedToolFacts(): Map<string, McpToolFacts> {
    const facts = new Map<string, McpToolFacts>();
    if (!this.managedToolCatalog) return facts;
    for (const toolId of this.managedToolCatalog.listIds()) {
      const tool = this.managedToolCatalog.get(toolId);
      if (!tool) continue;
      facts.set(toolId, {
        readOnly: Boolean(tool.readOnly),
        category: tool.category,
        fromManagedServer: true,
        requiresUserApproval: Boolean(tool.requiresUserApproval)
      });
    }
    return facts;
  }

  private async loadMcpCatalog(input: {
    sessionId: string;
    servers: Array<GatewayMcpServer & { mode: "managed" | "proxy" }>;
    managedToolFacts: ReadonlyMap<string, McpToolFacts>;
  }): Promise<{
    client: GatewayMcpClient | null;
    tools: GatewayMcpToolDescriptor[];
    toolNames: Set<string>;
    toolServers: Map<string, string>;
    toolFacts: Map<string, McpToolFacts>;
  }> {
    const tools: GatewayMcpToolDescriptor[] = [];
    const toolNames = new Set<string>();
    const toolServers = new Map<string, string>();
    const toolFacts = new Map<string, McpToolFacts>();

    if (input.servers.length === 0) {
      return { client: null, tools, toolNames, toolServers, toolFacts };
    }

    const serverModes = new Map(input.servers.map((s) => [s.id, s.mode]));
    const client = new GatewayMcpClient({
      servers: input.servers,
      logger: this.log,
      sessionId: input.sessionId,
      fetchFn: this.options.fetchFn
    });

    const loaded = await client.loadTools();
    for (const serverEntry of loaded) {
      const mode = serverModes.get(serverEntry.serverId) ?? "proxy";
      for (const descriptor of serverEntry.tools) {
        if (RESERVED_BUILTIN_TOOL_NAMES.has(descriptor.name)) {
          this.log.warn(
            { sessionId: input.sessionId, serverId: serverEntry.serverId, toolName: descriptor.name },
            "Dropped MCP tool whose name collides with a reserved built-in tool"
          );
          continue;
        }
        if (toolNames.has(descriptor.name)) {
          this.log.warn(
            { sessionId: input.sessionId, serverId: serverEntry.serverId, toolName: descriptor.name },
            "Dropped duplicate MCP tool name from later server"
          );
          continue;
        }
        toolNames.add(descriptor.name);
        toolServers.set(descriptor.name, serverEntry.serverId);
        tools.push(descriptor);

        if (mode === "managed") {
          const catalogFact = input.managedToolFacts.get(descriptor.name);
          toolFacts.set(
            descriptor.name,
            catalogFact ?? {
              readOnly: descriptor.readOnlyHint,
              category: "managed",
              fromManagedServer: true,
              requiresUserApproval: false
            }
          );
        } else {
          // Proxy tools NEVER inherit managed read-only auto-approve exemptions.
          toolFacts.set(descriptor.name, {
            readOnly: false,
            category: "mcp_proxy",
            fromManagedServer: false,
            requiresUserApproval: false
          });
        }
      }
    }

    return { client, tools, toolNames, toolServers, toolFacts };
  }

  private async ensureMcpCatalogLoaded(state: PiSessionState): Promise<void> {
    if (state.mcpLoaded) return;
    if (state.mcpServerConfigs.length === 0) {
      state.mcpLoaded = true;
      return;
    }
    const managedToolFacts = this.buildManagedToolFacts();
    const mcp = await this.loadMcpCatalog({
      sessionId: state.sessionId,
      servers: state.mcpServerConfigs,
      managedToolFacts
    });
    if (state.abortController.signal.aborted) {
      await mcp.client?.close();
      return;
    }
    state.mcpClient = mcp.client;
    state.mcpTools = mcp.tools;
    state.mcpToolNames = mcp.toolNames;
    state.mcpToolServers = mcp.toolServers;
    state.mcpToolFacts = mcp.toolFacts;
    state.mcpLoaded = true;
  }

  private ensureFreshRuntimeToken(state: PiSessionState, minRemainingMs?: number): string {
    const now = this.options.now ? this.options.now() : Date.now();
    const defaultSkewMs = Math.min(5 * 60_000, Math.floor(this.config.RUNTIME_TOKEN_TTL_MS * 0.5));
    const skewMs =
      minRemainingMs !== undefined
        ? Math.min(minRemainingMs, Math.floor(this.config.RUNTIME_TOKEN_TTL_MS * 0.75))
        : defaultSkewMs;
    if (now < state.runtimeTokenExpiresAtMs - skewMs) {
      return state.runtimeAuthorization;
    }
    const tokenExp = runtimeTokenExpiry(this.config.RUNTIME_TOKEN_TTL_MS);
    const token = generateRuntimeToken(
      {
        sid: state.sessionId,
        tid: state.tenantId,
        uid: state.userId,
        rid: state.runtimeId,
        exp: tokenExp
      },
      runtimeTokenSecret(this.config.DATA_ENCRYPTION_SECRET)
    );
    const authorization = `Bearer ${token}`;
    state.runtimeAuthorization = authorization;
    state.runtimeTokenExpiresAtMs = Date.parse(tokenExp);
    for (const server of state.mcpServerConfigs) {
      server.authorization = authorization;
    }
    return authorization;
  }

  private async deliverStepApprovalSignal(
    activeHarness: Harness,
    sessionId: string,
    taskId: TaskId,
    stepKey: string,
    value: StepApprovalSignalValue,
    abortSignal?: AbortSignal
  ): Promise<boolean> {
    const retryDelaysMs = [100, 300];
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
      try {
        const result = await activeHarness.signal(taskId, StepApprovalSignal, stepKey, value, BACKGROUND_CONTEXT);
        if (result === "delivered" || result === "duplicate") {
          return true;
        }
        if (result === "closed" || result === "not_found") {
          this.log.debug(
            { sessionId, taskId, stepKey, result },
            "Skipped step approval signal for exited task"
          );
          return true;
        }
        // `invalid` means the payload failed signal schema validation; retrying will not help.
        this.log.error(
          { sessionId, taskId, stepKey, result },
          "Step approval signal payload was rejected as invalid"
        );
        return false;
      } catch (err) {
        const delayMs = retryDelaysMs[attempt];
        if (delayMs !== undefined && !abortSignal?.aborted) {
          this.log.warn(
            { err, sessionId, taskId, stepKey, attempt: attempt + 1, retryDelayMs: delayMs },
            "Transient failure signaling parked approval task; retrying"
          );
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, delayMs);
            timer.unref?.();
          });
          continue;
        }
        this.log.error(
          { err, sessionId, taskId, stepKey, attempts: attempt + 1 },
          "Failed to signal parked approval task"
        );
        return false;
      }
    }
    return false;
  }

  private async refreshSessionCapabilities(
    state: PiSessionState,
    bundle: CompiledConfigBundle
  ): Promise<void> {
    const skillsLibraryFiles = await buildSkillsLibraryFiles({
      skills: bundle.skills,
      bundles: this.stores.skillBundles ?? null,
      logger: this.log
    });
    const allowCommandExecution = bundle.runtimePolicy.allowCommandExecution && Boolean(this.config.E2B_API_KEY);
    const tokenExp = runtimeTokenExpiry(this.config.RUNTIME_TOKEN_TTL_MS);
    const token = generateRuntimeToken(
      {
        sid: state.sessionId,
        tid: state.tenantId,
        uid: state.userId,
        rid: state.runtimeId,
        exp: tokenExp
      },
      runtimeTokenSecret(this.config.DATA_ENCRYPTION_SECRET)
    );
    const authorization = `Bearer ${token}`;
    const gatewayBase = this.config.RUNTIME_GATEWAY_BASE_URL.replace(/\/$/, "");
    const mcpServers: Array<GatewayMcpServer & { mode: "managed" | "proxy" }> = bundle.mcpServers.map((server) => ({
      id: server.id,
      mode: server.mode,
      url: new URL(server.routePath, `${gatewayBase}/`).toString(),
      authorization,
      getAuthorization: () => this.ensureFreshRuntimeToken(state)
    }));

    await this.closeWarmHarness(state);
    state.stateWorkspaceHydrated = false;
    await state.mcpClient?.close();
    state.mcpClient = null;
    state.mcpTools = [];
    state.mcpToolNames = new Set();
    state.mcpToolServers = new Map();
    state.mcpToolFacts = new Map();
    state.mcpServerConfigs = mcpServers;
    state.runtimeAuthorization = authorization;
    state.runtimeTokenExpiresAtMs = Date.parse(tokenExp);
    state.mcpLoaded = false;

    if (allowCommandExecution !== state.allowCommandExecution) {
      if (allowCommandExecution) {
        const e2bOptions = this.buildE2bOptions(state.tenantId, state.sessionId, state.runtimeId, state.execution);
        if (e2bOptions) {
          state.e2bWorkspace = new E2bWorkspace(e2bOptions);
          state.stateWorkspace = null;
          state.stateWorkspaceHydrated = false;
        }
      } else {
        await state.e2bWorkspace?.kill().catch(() => {});
        state.e2bWorkspace = null;
        state.stateWorkspace = new StateWorkspace();
        state.stateWorkspaceHydrated = false;
      }
      state.allowCommandExecution = allowCommandExecution;
    }

    state.skillsLibraryFiles = skillsLibraryFiles;
    state.skillsPromptSection = buildSkillsPromptSection(skillsLibraryFiles);
    const primary: Workspace = state.e2bWorkspace ?? state.stateWorkspace ?? new StateWorkspace();
    state.workspace = new CompositeWorkspace(primary, createSkillsWorkspace(skillsLibraryFiles));

    const memoryLines = buildMemorySectionLines(bundle.runtimePolicy.enabledToolIds);
    state.systemPrompt =
      [bundle.runtimePolicy.developerInstructions?.trim(), memoryLines.join("\n")].filter(Boolean).join("\n\n") || null;
    state.approvals = {
      ...resolveTurnApprovalSettings(bundle.runtimePolicy),
      readOnlyToolNames: this.managedToolCatalog?.listReadOnlyIds() ?? []
    };
  }

  private async buildSession(
    input: {
      tenantId: string;
      sessionId: string;
      userId: string;
      execution?: SessionExecution;
    },
    options?: { allowScheduledSandboxBinding?: boolean }
  ): Promise<RuntimeSessionRef> {
    const startupTimer = createStageTimer();
    const { tenantId, sessionId, userId } = input;
    const runtimeId = uuidv7();
    const isBeta = await this.stores.tenantMembers.isUserBetaTester(tenantId, userId);
    const configBundle = await startupTimer.time("compile_config_ms", () =>
      this.dynamicConfig.compileRuntimeConfig(tenantId, isBeta, { sessionId, userId })
    );

    const { runtimePolicy } = configBundle;
    const workspacePath = path.posix.join(E2B_WORKSPACE_BASE, sessionId);
    const allowCommandExecution = runtimePolicy.allowCommandExecution && Boolean(this.config.E2B_API_KEY);

    const skillsLibraryFiles = await startupTimer.time("materialize_skills_ms", () =>
      buildSkillsLibraryFiles({
        skills: configBundle.skills,
        bundles: this.stores.skillBundles ?? null,
        logger: this.log
      })
    );

    const tokenExp = runtimeTokenExpiry(this.config.RUNTIME_TOKEN_TTL_MS);
    const token = generateRuntimeToken(
      {
        sid: sessionId,
        tid: tenantId,
        uid: userId,
        rid: runtimeId,
        exp: tokenExp
      },
      runtimeTokenSecret(this.config.DATA_ENCRYPTION_SECRET)
    );
    const authorization = `Bearer ${token}`;
    const gatewayBase = this.config.RUNTIME_GATEWAY_BASE_URL.replace(/\/$/, "");
    const mcpServers: Array<GatewayMcpServer & { mode: "managed" | "proxy" }> = configBundle.mcpServers.map((server) => ({
      id: server.id,
      mode: server.mode,
      url: new URL(server.routePath, `${gatewayBase}/`).toString(),
      authorization
    }));

    const e2bOptions = allowCommandExecution
      ? this.buildE2bOptions(tenantId, sessionId, runtimeId, input.execution, options)
      : null;
    const e2bWorkspace = e2bOptions ? new E2bWorkspace(e2bOptions) : null;
    const stateWorkspace = e2bWorkspace ? null : new StateWorkspace();
    const skillsPromptSection = buildSkillsPromptSection(skillsLibraryFiles);
    const workspace = new CompositeWorkspace(e2bWorkspace ?? stateWorkspace!, createSkillsWorkspace(skillsLibraryFiles));

    const memoryLines = buildMemorySectionLines(runtimePolicy.enabledToolIds);
    const systemPrompt =
      [runtimePolicy.developerInstructions?.trim(), memoryLines.join("\n")].filter(Boolean).join("\n\n") || null;

    const state: PiSessionState = {
      execution: input.execution,
      sessionId,
      tenantId,
      userId,
      runtimeId,
      lastActiveAt: new Date().toISOString(),
      configBundle,
      abortController: new AbortController(),
      threadId: sessionId,
      idleTimer: null,
      activeTurnInterrupt: { current: null },
      activeTurnPush: { current: null },
      activeTurnResponseId: { current: null },
      pendingTurnEvents: [],
      turnStarted: false,
      toolContextRef: { current: null },
      policyContextRef: { current: null },
      allowCommandExecution,
      workspacePath,
      e2bWorkspace,
      stateWorkspace,
      stateWorkspaceHydrated: false,
      skillsLibraryFiles,
      skillsPromptSection,
      workspace,
      mcpServerConfigs: mcpServers,
      runtimeAuthorization: authorization,
      runtimeTokenExpiresAtMs: Date.parse(tokenExp),
      mcpLoaded: false,
      mcpClient: null,
      mcpTools: [],
      mcpToolNames: new Set(),
      mcpToolServers: new Map(),
      mcpToolFacts: new Map(),
      systemPrompt,
      approvals: {
        ...resolveTurnApprovalSettings(runtimePolicy),
        readOnlyToolNames: this.managedToolCatalog?.listReadOnlyIds() ?? []
      },
      fallbackMemoryStorage: !this.stores.pool && !input.execution?.projectId ? new ReusableMemoryStorage() : null,
      warmHarness: null
    };
    for (const server of state.mcpServerConfigs) {
      server.getAuthorization = () => this.ensureFreshRuntimeToken(state);
    }
    this.sessions.set(sessionId, state);

    if (this.stores.runtimeSessions) {
      const now = new Date().toISOString();
      try {
        await this.stores.runtimeSessions.upsert({
          tenantId,
          sessionId,
          userId,
          runtimeId,
          runtimeProvider: PROVIDER_ID,
          workspacePath,
          runtimeVersion: "pi-durable-1",
          runtimeSchemaVersion: "1",
          manifestPath: "",
          manifestMetadata: buildRuntimeManifest(configBundle, sessionId, userId),
          healthStatus: "healthy",
          lastActiveAt: now,
          startedAt: now,
          terminatedAt: null,
          lifecycleMetadata: { provider: PROVIDER_ID, mode: "in-process" },
          status: "active"
        });
      } catch (err) {
        this.log.warn({ err, sessionId }, "Failed to persist runtime session");
      }
    }

    this.log.info(
      { sessionId, runtimeId, provider: PROVIDER_ID, ...startupTimer.timings, totalMs: startupTimer.totalMs() },
      "session_startup_timing"
    );

    if (input.execution) {
      try {
        await this.stores.executions!.bindRuntime(input.execution, runtimeId);
      } catch (error) {
        await this.abortSession(input);
        throw error;
      }
    }
    this.scheduleIdleTeardown(state);

    return {
      sessionId,
      runtimeId,
      runtimePolicy: configBundle.runtimePolicy,
      mcpServerSources: configBundle.sources.mcpServers,
      integrationAccounts: configBundle.sources.integrationAccounts ?? {}
    };
  }

  async *runMessageAGUI(
    session: RuntimeSessionRef,
    input: {
      prompt: string;
      projectInstructions?: ProjectInstructionsSnapshot | null;
      generativeUiContext?: string | null;
      generativeUiTransport?: "tool";
      userInputs?: RuntimeUserInput[];
      toolContextId: string | null;
      projectApprovalMode?: ProjectApprovalMode;
      turnContext?: PolicyTurnContext;
      assistantMessageId?: string | null;
      model?: string;
      modelContextWindow?: number;
      effort?: RuntimeReasoningEffort;
      cancelSignal?: AbortSignal;
      onBeforeTurn?: (signal: AbortSignal) => Promise<void>;
    }
  ): AsyncIterable<BaseEvent> {
    const state = this.sessions.get(session.sessionId);
    if (!state) {
      throw new Error(`No session found for ${session.sessionId}`);
    }
    if (state.runtimeId !== session.runtimeId || state.abortController.signal.aborted) {
      throw Object.assign(new Error("Runtime session is no longer current. Start a new turn."), { statusCode: 409 });
    }
    const projectId = await this.requireRuntimeSessionAccess(state);
    if (state.execution && !(await this.stores.executions!.isCurrent(state.execution, state.runtimeId))) {
      throw new SessionExecutionError("execution_stopped", 403);
    }
    if (this.sessions.get(session.sessionId) !== state || state.abortController.signal.aborted) {
      throw new SessionExecutionError("execution_stopped", 403);
    }

    const checkpointFence: CheckpointWriteFence | undefined = state.execution
      ? {
          tenantId: state.execution.tenantId,
          sessionId: state.execution.sessionId,
          userId: state.execution.userId,
          executionId: state.execution.executionId,
          ownerId: state.execution.ownerId,
          runtimeId: state.runtimeId
        }
      : undefined;

    if (input.cancelSignal?.aborted) throw new Error("Turn stopped during setup");
    if (this.pendingSessionCreations.has(session.sessionId) || this.activeTurns.has(session.sessionId)) {
      throw new SessionBusyError(session.sessionId);
    }

    const turnAbort = new AbortController();
    const onSessionAbort = () => turnAbort.abort(state.abortController.signal.reason);
    const onAdmissionAbort = () => turnAbort.abort();
    const watchdog = this.createTurnWatchdog(turnAbort);
    const responseId = input.assistantMessageId ?? uuidv7();
    const modelId = input.model ?? defaultModelId();
    const modelSpec = resolveModelConstruction(modelId);
    const vendorModel = modelSpec.vendorModel;

    let spendingMeter: SpendingMeter | undefined;
    const finishSpending = async () => {
      try {
        await spendingMeter?.finish();
      } catch (err) {
        this.log.error({ err, responseId }, "Failed to settle model spending; reservation retained");
      }
    };

    let endSandboxTurn: () => void = () => {};
    let approvalTurn: ApprovalTurn | undefined;
    let producerPromise: Promise<void> | null = null;
    const usageTotals: TokenUsageRecord = {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0
    };
    const usageCost: { usd: number | null } = { usd: 0 };
    // True when the turn records its usage from Pi's ledger through the
    // publication state (`finishInteractivePublication`), not from `onUsage`.
    const ledgerUsage = { active: false };
    let usageFlush: Promise<void> | null = null;
    const flushUsage = (): Promise<void> => {
      usageFlush ??= withUsageFlushDeadline(
        Promise.all([
          finishSpending(),
          ledgerUsage.active
            ? Promise.resolve()
            : this.persistTurnUsage(state, responseId, usageTotals, vendorModel, usageCost.usd)
        ]).then(() => undefined)
      );
      return usageFlush;
    };

    const requireExecutionGuard = async (): Promise<void> => {
      if (!state.execution) return;
      const current = this.sessions.get(state.sessionId);
      if (!current || current.runtimeId !== state.runtimeId || !current.execution) {
        throw new SessionExecutionError("execution_stopped", 403);
      }
      await this.requireRuntimeSessionAccess(current);
      if (!(await this.stores.executions!.isCurrent(current.execution, state.runtimeId))) {
        if (await this.stoppedBySecurityChange(current)) {
          this.log.warn({ sessionId: state.sessionId, runtimeId: state.runtimeId }, "A security change stopped the execution lease; the turn stops");
          await current.activeTurnInterrupt.current?.("security_change");
          throw toolAccessEndedError();
        }
        throw new SessionExecutionError("execution_stopped", 403);
      }
    };

    const requireLiveToolContextGuard = async (): Promise<void> => {
      await this.requireLiveToolContext(state.sessionId, state.runtimeId);
    };

    const checkModelStart = async () => {
      if (state.execution) {
        await requireExecutionGuard();
      }
      if (input.toolContextId) {
        await requireLiveToolContextGuard();
      }
    };

    this.activeTurns.add(session.sessionId);
    const firstTurnOfRuntime = !state.turnStarted;
    state.turnStarted = true;
    try {
      state.lastActiveAt = new Date().toISOString();
      this.clearIdleTimer(state);

      if (state.abortController.signal.aborted) turnAbort.abort(state.abortController.signal.reason);
      else state.abortController.signal.addEventListener("abort", onSessionAbort, { once: true });
      if (input.cancelSignal?.aborted) turnAbort.abort();
      else input.cancelSignal?.addEventListener("abort", onAdmissionAbort, { once: true });

      let abortActiveHarness: (() => Promise<void>) | null = null;
      let onTurnAbort: (() => void) | null = null;
      state.activeTurnInterrupt.current = async (reason) => {
        turnAbort.abort(reason);
        await abortActiveHarness?.().catch(() => {});
      };
      watchdog.arm();

      const reservation = await this.stores.modelSpending.reserve({
        tenantId: state.tenantId,
        userId: state.userId,
        sessionId: state.sessionId,
        reservationId: responseId,
        turnContext: input.turnContext ?? "interactive",
        modelName: vendorModel
      });
      if (reservation) {
        spendingMeter = new SpendingMeter(
          this.stores.modelSpending,
          reservation,
          vendorModel,
          turnAbort.signal,
          state.execution || input.toolContextId ? checkModelStart : undefined
        );
      }

      // A turn-start check can report a workspace reset before the event stream opens.
      state.activeTurnResponseId.current = responseId;
      state.pendingTurnEvents = [];
      let sandboxReady: Promise<void> | undefined;
      if (state.e2bWorkspace) {
        endSandboxTurn = state.e2bWorkspace.beginTurn(turnAbort.signal);
        sandboxReady = this.waitForTurnSetup(state.e2bWorkspace.extendTimeout(), turnAbort.signal).catch((err: unknown) => {
          this.log.warn({ err, sessionId: session.sessionId }, "Failed to extend sandbox lifetime at turn start; continuing");
        });
      }

      state.approvals = {
        ...resolveTurnApprovalSettings(state.configBundle.runtimePolicy, input.projectApprovalMode),
        readOnlyToolNames: this.managedToolCatalog?.listReadOnlyIds() ?? []
      };

      if (input.onBeforeTurn) {
        // Artifact sync can write files. Other setup can proceed while E2B responds.
        await sandboxReady;
        if (!turnAbort.signal.aborted) {
          await this.waitForTurnSetup(input.onBeforeTurn(turnAbort.signal), turnAbort.signal);
        }
      }

      let conversationMessages: Array<{ role: "user" | "assistant"; content: string }> = [];
      let lostWorkspaceTurnId: string | null = null;
      if (!turnAbort.signal.aborted && state.execution?.projectId && this.stores.conversationMessages) {
        const history = await this.stores.conversationMessages.listBySession(
          state.tenantId,
          state.sessionId,
          state.userId,
          { limit: null }
        );
        const preceding = history.messages.filter((m) => m.messageId !== input.assistantMessageId);
        let lastUser = preceding.length - 1;
        while (lastUser >= 0 && preceding[lastUser]!.role !== "user") lastUser--;
        const earlier = preceding.slice(0, lastUser < 0 ? preceding.length : lastUser);
        conversationMessages = labelProjectHistory(
          earlier
            .filter(
              (m): m is typeof m & { role: "user" | "assistant" } =>
                (m.role === "user" || m.role === "assistant") && Boolean(m.content)
            )
            .map(({ role, content, userId }) => ({ role, content, userId })),
          state.userId
        );
        lostWorkspaceTurnId = previousTurnWithWorkspaceWrites(earlier);
      }

      const memoryContext = turnAbort.signal.aborted
        ? null
        : await this.loadMemoryContext(state, session.runtimePolicy);
      const { promptText, turnImages } = splitUserInputs(input.prompt, input.userInputs);

      const queue = new AsyncQueue<BaseEvent>();
      const preRunEvents: BaseEvent[] = [];

      const pendingWorkspaceReset = firstTurnOfRuntime
        ? this.pendingWorkspaceResetNotices.get(session.sessionId)
        : undefined;
      if (pendingWorkspaceReset) {
        preRunEvents.push(
          runtimeNoticeEvent({
            noticeId: pendingWorkspaceReset.noticeId,
            level: "warning",
            title: "Workspace reset",
            message: pendingWorkspaceReset.message,
            createdAt: new Date().toISOString()
          })
        );
      }
      if (lostWorkspaceTurnId) {
        preRunEvents.push(
          runtimeNoticeEvent({
            noticeId: `project-workspace-reset:${lostWorkspaceTurnId}`,
            level: "warning",
            title: "Workspace reset",
            message:
              "Each turn of a project chat starts with a new workspace. Files that the previous " +
              "turn wrote there are gone. Artifacts and files in the project library are kept.",
            createdAt: new Date().toISOString()
          })
        );
      }

      let runStarted = false;
      let replyText = "";
      const emitEvent = (ev: BaseEvent) => {
        if (ledgerUsage.active && input.assistantMessageId && ev.type === EventType.TEXT_MESSAGE_CONTENT) {
          replyText += (ev as { delta?: string }).delta ?? "";
        }
        if (runStarted) {
          queue.push(ev);
          return;
        }
        if (ev.type === EventType.RUN_STARTED || ev.type === EventType.RUN_ERROR) {
          queue.push(ev);
          runStarted = true;
          for (const pending of preRunEvents.splice(0)) queue.push(pending);
          if (
            pendingWorkspaceReset &&
            this.pendingWorkspaceResetNotices.get(session.sessionId)?.noticeId === pendingWorkspaceReset.noticeId
          ) {
            this.clearPendingWorkspaceResetNotice(session.sessionId, pendingWorkspaceReset.noticeId);
          }
        } else {
          preRunEvents.push(ev);
        }
      };

      state.activeTurnPush.current = emitEvent;
      for (const buffered of state.pendingTurnEvents.splice(0)) emitEvent(buffered);

      state.toolContextRef.current = input.toolContextId ?? null;
      state.policyContextRef.current = input.toolContextId
        ? {
            toolContextId: input.toolContextId,
            turnContext: input.turnContext ?? "interactive",
            enforcementMode: session.runtimePolicy.policyEnforcementMode
          }
        : null;

      const openedApprovalTurn = this.approvalCoordinator.openTurn({
        identity: {
          tenantId: state.tenantId,
          userId: state.userId,
          sessionId: state.sessionId,
          runtimeId: state.runtimeId,
          turnId: responseId
        },
        projectId,
        durableNative: Boolean(state.execution),
        signal: turnAbort.signal,
        hasLocalActor: (actor) => {
          const current = this.sessions.get(state.sessionId);
          return current?.tenantId === actor.tenantId && current.userId === actor.userId;
        },
        validateLocalDecision: async (actor) => {
          const current = this.sessions.get(state.sessionId);
          if (!current || current.tenantId !== actor.tenantId || current.userId !== actor.userId) {
            throw sessionOwnershipMismatch();
          }
          await this.requireCurrentExecution(current);
        }
      });
      approvalTurn = openedApprovalTurn;

      const effort = input.effort ?? defaultEffortForModel(modelId);
      const onUsage = (callUsage: NormalizedUsage | null) => {
        if (!callUsage) return;
        usageTotals.inputTokens += callUsage.inputTokens;
        usageTotals.cachedInputTokens += callUsage.cachedInputTokens;
        usageTotals.outputTokens += callUsage.outputTokens;
        usageTotals.reasoningOutputTokens += callUsage.reasoningOutputTokens;
        usageTotals.totalTokens += callUsage.totalTokens;
        const callCost = calculateCostUsd(vendorModel, callUsage);
        usageCost.usd = usageCost.usd === null || callCost === null ? null : usageCost.usd + callCost;
      };

      if (!turnAbort.signal.aborted) {
        await this.waitForTurnSetup(this.ensureMcpCatalogLoaded(state), turnAbort.signal);
      }

      const renderUiEnabled = input.generativeUiTransport === "tool";
      const emitter = new AguiTurnEmitter(emitEvent, {
        assistantMessageId: responseId,
        renderUiEnabled,
        mcpToolNames: state.mcpToolNames,
        mcpToolServers: state.mcpToolServers
      });

      const [ownerIdentity, apiKey] = await Promise.all([
        this.stores.pool && !state.execution?.projectId
          ? this.readOwnerIdentityState(state.tenantId, state.userId)
          : Promise.resolve(null),
        this.resolveProviderApiKey(state.tenantId, modelSpec.provider)
      ]);
      const toolSchemas = this.buildToolSchemas(state, renderUiEnabled);
      const mcpSignature = `${state.configBundle.hash}:${state.mcpTools.map((t) => t.name).join(",")}`;
      const configKey = `${modelSpec.provider}:${vendorModel}:${effort}:${renderUiEnabled}:${state.allowCommandExecution}:${mcpSignature}`;

      producerPromise = (async () => {
        let harness: Harness | null = null;
        let pgStorage: PostgresDurableStorage | null = null;
        let observation: Observation<ConversationView> | null = null;
        let bridge: PiLiveToAguiBridge | null = null;
        let wakeChain: Promise<void> = Promise.resolve();
        let resolveTurnWakeIdle: (() => void) | null = null;
        const enqueueWake = (wake: Wake) => {
          if (!wake.active) resolveTurnWakeIdle?.();
          // Leave recovery due until the final reply and cursor commit.
          if (!pgStorage || (!wake.active && wake.at === undefined)) return;
          const storage = pgStorage;
          wakeChain = wakeChain.then(() => storage.setWake(wake)).catch((err: unknown) => {
            this.log.warn({ err, sessionId: state.sessionId }, "Failed to persist Pi Durable wake state");
          });
        };
        let activeWarmEntry: WarmHarnessEntry | null = null;
        let turnFailed = false;
        let publicationPending = false;
        try {
          emitEvent({ type: EventType.RUN_STARTED, threadId: state.threadId, runId: responseId } as BaseEvent);
          if (turnAbort.signal.aborted) {
            throw turnAbort.signal.reason ?? new Error("Turn aborted");
          }

          await this.recordTurnMaterialization(state, responseId);

          const isProjectSession = Boolean(state.execution?.projectId);
          const cardIds = new Map<string, string>();
          const declinedServerCallIds = new Set<string>();
          const stepCallIdsByStepKey = new Map<string, string[]>();
          const stepApprovalStates = new Map<string, StepApprovalState>();

          const activeTurnModelCtx: ActiveTurnModelContext = {
            cogniplaneModelId: modelId,
            provider: modelSpec.provider,
            vendorModel,
            apiKey: apiKey ?? "",
            baseUrl: modelSpec.baseUrl,
            contextWindow: input.modelContextWindow ?? modelSpec.contextWindow,
            supportsImageInput: true,
            spendingMeter,
            onUsage,
            requireExecution: state.execution ? requireExecutionGuard : undefined,
            requireLiveToolContext: input.toolContextId ? requireLiveToolContextGuard : undefined,
            rootProviderSessionId: undefined,
            onRootToolCallDelta: (modelRunId, chunk) => {
              emitter.emitToolCallDelta(modelRunId, chunk);
            }
          };

          const signalTask = async (
            activeHarness: Harness,
            taskId: TaskId,
            stepKey: string,
            value: StepApprovalSignalValue
          ): Promise<boolean> =>
            this.deliverStepApprovalSignal(
              activeHarness,
              state.sessionId,
              taskId,
              stepKey,
              value,
              turnAbort.signal
            );

          const claimProofForTask = (
            step: StepApprovalState,
            taskId: TaskId,
            callId: string,
            argsHash: string
          ): void => {
            const matchIdx = step.unclaimedProofs.findIndex(
              (p) => p.modelCallId === callId && p.argsHash === argsHash
            );
            if (matchIdx !== -1) {
              const [matched] = step.unclaimedProofs.splice(matchIdx, 1);
              if (matched) {
                activeTurnExtCtx.policyProofs.set(taskId, matched.proof);
              }
            }
          };

          const claimRejectionReason = (
            step: StepApprovalState,
            callId: string,
            argsHash: string
          ): string => {
            const matchIdx = step.unclaimedRejections.findIndex(
              (r) => r.modelCallId === callId && r.argsHash === argsHash
            );
            if (matchIdx !== -1) {
              const [matched] = step.unclaimedRejections.splice(matchIdx, 1);
              if (matched) return matched.reason;
            }
            return step.defaultRejectionReason;
          };

          const activeTurnExtCtx: ActiveTurnExtensionContext = {
            tenantId: state.tenantId,
            sessionId: state.sessionId,
            allowCommandExecution: state.allowCommandExecution,
            workspace: state.workspace,
            stateWorkspace: state.stateWorkspace,
            mcpClient: state.mcpClient,
            mcpToolNames: state.mcpToolNames,
            mcpToolServers: state.mcpToolServers,
            mcpToolFacts: state.mcpToolFacts,
            toolSchemas,
            approvals: state.approvals,
            policyService: this.stores.policyService,
            policyContext: state.policyContextRef.current,
            toolContextId: input.toolContextId ?? null,
            projectInstructions: input.projectInstructions,
            memoryContext,
            generativeUiContext: input.generativeUiContext,
            turnImages,
            imagesConsumed: false,
            renderUiEnabled,
            renderUiReplyId: responseId,
            renderUiCalls: [],
            policyProofs: new Map(),
            cardIds,
            getSystemPrompt: () => state.systemPrompt,
            getWorkspaceNote: () =>
              state.allowCommandExecution
                ? "Command execution and a sandboxed workspace are available for this session."
                : "A virtual in-session workspace is available for reading and writing text files.",
            getSkillsPromptSection: () => state.skillsPromptSection,
            requireExecution: state.execution ? requireExecutionGuard : undefined,
            requireLiveToolContext: input.toolContextId ? requireLiveToolContextGuard : undefined,
            requireSpendingAllowance: spendingMeter
              ? async () => {
                  spendingMeter!.assertAllowance();
                }
              : undefined,
            onFatalGuardError: (err) => {
              if (!activeTurnModelCtx.fatalError) {
                activeTurnModelCtx.fatalError = err;
              }
              void abortActiveHarness?.();
            },
            onTodosUpdated: (todos) => {
              if (!turnAbort.signal.aborted) {
                emitter.emitPlanDelta(todos);
              }
            },
            onStepToolCallsObserved: (assistantEntryId, calls) => {
              const stepKey = `step:${assistantEntryId}`;
              stepCallIdsByStepKey.set(
                stepKey,
                calls.map((c) => c.id)
              );
            },
            registerStepApprovalTask: async (reg) => {
              const compositeKey = `${reg.conversationId}:${reg.stepKey}`;
              let stepState = stepApprovalStates.get(compositeKey);
              if (!stepState) {
                const nowMs = this.options.now ? this.options.now() : Date.now();
                stepState = {
                  stepKey: reg.stepKey,
                  conversationId: reg.conversationId,
                  assistantEntryId: reg.assistantEntryId,
                  isRoot: reg.isRoot,
                  tasks: new Map(),
                  signaledTasks: new Set(),
                  resolved: false,
                  approved: false,
                  unclaimedProofs: [],
                  unclaimedRejections: [],
                  defaultRejectionReason: APPROVAL_SIBLING_DECLINED_MESSAGE,
                  expiresAtMs: nowMs + this.config.APPROVAL_REQUEST_TTL_MS + 60_000
                };
                stepApprovalStates.set(compositeKey, stepState);

                // Open root tool cards immediately when prompting so approval UI links to the card.
                if (reg.isRoot && !turnAbort.signal.aborted) {
                  for (const entry of reg.pendingEntries) {
                    if (entry.action.toolCallId) {
                      emitter.openToolCard({
                        serverCallId: entry.action.toolCallId,
                        toolName: entry.action.name,
                        args: entry.action.args,
                        modelCallId: entry.action.modelCallId
                      });
                    }
                  }
                }

                // Start the single step-atomic approval round asynchronously so this hook can return `{ sleep }`.
                const capturedStep = stepState;
                void (async () => {
                  try {
                    let decisions: ApprovalDecision[];
                    if (turnAbort.signal.aborted) {
                      decisions = reg.pendingEntries.map(() => ({
                        type: "reject" as const,
                        message: "Turn aborted."
                      }));
                    } else if (input.turnContext === "scheduled") {
                      this.log.info(
                        { sessionId: state.sessionId, toolNames: reg.pendingEntries.map((e) => e.action.name) },
                        "Rejected approval-gated tool calls in a scheduled turn"
                      );
                      decisions = reg.pendingEntries.map(() => ({
                        type: "reject" as const,
                        message:
                          "This action needs approval. A scheduled job cannot ask for approval, so the action was not run."
                      }));
                    } else {
                      watchdog.pause();
                      try {
                        decisions = await this.collectApprovalDecisions({
                          state,
                          approvalTurn: openedApprovalTurn,
                          actions: reg.pendingEntries.map((e) => e.action),
                          emit: emitEvent
                        });
                      } finally {
                        watchdog.resume();
                      }
                    }

                    if (!turnAbort.signal.aborted && state.execution) {
                      try {
                        await requireExecutionGuard();
                      } catch {
                        decisions = reg.pendingEntries.map(() => ({
                          type: "reject" as const,
                          message: "Turn stopped."
                        }));
                      }
                    }

                    const allApproved =
                      !turnAbort.signal.aborted &&
                      decisions.length === reg.pendingEntries.length &&
                      decisions.every((d) => d.type === "approve");

                    if (allApproved) {
                      // Store single-use Policy Center proofs strictly in memory, matched per TaskId.
                      for (const entry of reg.pendingEntries) {
                        if (entry.action.policyApproval) {
                          capturedStep.unclaimedProofs.push({
                            modelCallId: entry.modelCallId,
                            argsHash: entry.argsHash,
                            proof: entry.action.policyApproval
                          });
                        }
                      }

                      // Extend active turn and tool context leases across approval rounds.
                      await this.extendAcrossApprovalRound(state, input.toolContextId, turnAbort);

                      capturedStep.resolved = true;
                      capturedStep.approved = !turnAbort.signal.aborted;
                      if (!capturedStep.approved) {
                        capturedStep.defaultRejectionReason = "Turn aborted.";
                      }
                    } else {
                      capturedStep.resolved = true;
                      capturedStep.approved = false;

                      // Record specific rejection reasons per call and mark EVERY root call in this step as declined.
                      let firstReason: string | undefined;
                      reg.pendingEntries.forEach((entry, idx) => {
                        const decision = decisions[idx];
                        if (decision?.type === "reject") {
                          const msg = decision.message ?? "User denied permission.";
                          capturedStep.unclaimedRejections.push({
                            modelCallId: entry.modelCallId,
                            argsHash: entry.argsHash,
                            reason: msg
                          });
                          firstReason ??= msg;
                        }
                      });
                      if (reg.isRoot) {
                        const allStepCallIds =
                          stepCallIdsByStepKey.get(reg.stepKey) ??
                          reg.pendingEntries.map((e) => e.modelCallId);
                        allStepCallIds.forEach((callId, idx) => {
                          const direct = cardIds.get(`${reg.assistantEntryId}:${callId}`);
                          if (direct) declinedServerCallIds.add(direct);
                          const positional = cardIds.get(`${reg.assistantEntryId}:${idx}:${callId}`);
                          if (positional) declinedServerCallIds.add(positional);
                        });
                        for (const entry of reg.pendingEntries) {
                          declinedServerCallIds.add(entry.serverCallId);
                        }
                      }
                      capturedStep.defaultRejectionReason =
                        firstReason && reg.pendingEntries.length === 1
                          ? firstReason
                          : APPROVAL_SIBLING_DECLINED_MESSAGE;
                    }
                  } catch (err) {
                    this.log.error(
                      { err, sessionId: state.sessionId, stepKey: capturedStep.stepKey },
                      "Step approval round failed unexpectedly; rejecting step"
                    );
                    capturedStep.resolved = true;
                    capturedStep.approved = false;
                    capturedStep.defaultRejectionReason = "Approval request could not be completed.";
                  }

                  if (!harness) return;
                  for (const [taskId, taskMeta] of capturedStep.tasks) {
                    if (capturedStep.signaledTasks.has(taskId)) continue;
                    if (capturedStep.approved) {
                      claimProofForTask(capturedStep, taskId, taskMeta.callId, taskMeta.argsHash);
                    }
                    const value: StepApprovalSignalValue = capturedStep.approved
                      ? { outcome: "approved" }
                      : {
                          outcome: "rejected",
                          reason: claimRejectionReason(capturedStep, taskMeta.callId, taskMeta.argsHash)
                        };
                    if (await signalTask(harness, taskId, capturedStep.stepKey, value)) {
                      capturedStep.signaledTasks.add(taskId);
                    }
                  }
                })();
              }

              stepState.tasks.set(reg.taskId, { callId: reg.callId, argsHash: reg.argsHash });

              // If the approval round already resolved before this sibling parked, signal it right away.
              if (stepState.resolved && harness && !stepState.signaledTasks.has(reg.taskId)) {
                if (stepState.approved) {
                  claimProofForTask(stepState, reg.taskId, reg.callId, reg.argsHash);
                }
                const value: StepApprovalSignalValue = stepState.approved
                  ? { outcome: "approved" }
                  : {
                      outcome: "rejected",
                      reason: claimRejectionReason(stepState, reg.callId, reg.argsHash)
                    };
                void signalTask(harness, reg.taskId, stepState.stepKey, value).then((delivered) => {
                  if (delivered) stepState.signaledTasks.add(reg.taskId);
                });
              }

              return { expiresAtMs: stepState.expiresAtMs };
            }
          };

          let reusedWarm = false;
          let extensions: Extension[] = [];

          // Reuse warm per-session Postgres Harness when structural config matches and
          // Postgres `next_seq` proves no other replica/worker modified this session.
          if (!isProjectSession && this.stores.pool && checkpointFence && state.warmHarness) {
            const candidate = state.warmHarness;
            const compatible =
              candidate.allowCommandExecution === state.allowCommandExecution &&
              candidate.renderUiEnabled === renderUiEnabled &&
              candidate.mcpSignature === mcpSignature;
            if (compatible) {
              const currentSeq = await candidate.storage.readCurrentNextSeq();
              if (currentSeq === candidate.storage.getLastCommittedSeq()) {
                pgStorage = candidate.storage;
                pgStorage.updateFence(checkpointFence);
                pgStorage.setWakeMeta({
                  ownerSecurityVersion: ownerIdentity?.securityVersion ?? null,
                  modelId
                });
                candidate.modelCtxRef.current = activeTurnModelCtx;
                candidate.extCtxRef.current = activeTurnExtCtx;
                candidate.wakeEnqueueRef.current = enqueueWake;
                harness = candidate.harness;
                extensions = candidate.extensions;
                activeWarmEntry = candidate;
                reusedWarm = true;
              } else {
                await this.closeWarmHarness(state);
                state.stateWorkspaceHydrated = false;
              }
            } else {
              await this.closeWarmHarness(state);
            }
          } else if (state.warmHarness) {
            await this.closeWarmHarness(state);
          }

          if (!reusedWarm) {
            let storage: Storage;
            if (!isProjectSession && this.stores.pool && checkpointFence) {
              pgStorage = await PostgresDurableStorage.open({
                pool: this.stores.pool,
                tenantId: state.tenantId,
                sessionId: state.sessionId,
                fence: checkpointFence,
                wakeMeta: {
                  ownerSecurityVersion: ownerIdentity?.securityVersion ?? null,
                  modelId
                }
              });
              storage = pgStorage;
            } else if (!isProjectSession && state.fallbackMemoryStorage) {
              storage = state.fallbackMemoryStorage;
            } else {
              storage = new MemoryStorage();
            }

            // Keep turn contexts unbound until any abandoned/cancelled prior run on
            // `root` has been cleanly settled via `root.abort()`, guaranteeing zero
            // model or tool execution from an earlier stopped/crashed turn.
            const modelCtxRef: { current: ActiveTurnModelContext | null } = { current: null };
            const extCtxRef: { current: ActiveTurnExtensionContext | null } = { current: null };
            const wakeEnqueueRef: { current: ((wake: Wake) => void) | null } = { current: null };

            wakeEnqueueRef.current = pgStorage ? enqueueWake : null;

            const registry = createRegistry();
            extensions = [
              createPromptExtension(() => extCtxRef.current),
              createApprovalsExtension(() => extCtxRef.current),
              createWorkspaceExtension(() => extCtxRef.current, {
                allowCommandExecution: state.allowCommandExecution
              }),
              createTodosExtension(() => extCtxRef.current),
              createMcpExtension(() => extCtxRef.current, state.mcpTools),
              createSubagentExtension()
            ];
            if (renderUiEnabled) {
              extensions.push(createRenderUiExtension(() => extCtxRef.current));
            }
            for (const ext of extensions) {
              registry.install(ext);
            }

            const models = createMeteredModels({
              getTurnContext: () => modelCtxRef.current,
              baseModels: this.options.models
            });

            const onWake = pgStorage ? (wake: Wake) => wakeEnqueueRef.current?.(wake) : undefined;

            harness = await Harness.open(
              storage,
              {
                models,
                registry,
                identity: { attribution: null },
                settings: {
                  toolExecution: "parallel",
                  retry: { enabled: false },
                  progress: { partialIntervalMs: 40, persistWithinMs: 1000 },
                  afterFailedRun: "withdraw"
                },
                ...(this.options.now ? { now: this.options.now } : {}),
                ...(onWake ? { onWake } : {}),
                onReport: (err) => {
                  this.log.warn({ err, sessionId: state.sessionId }, "Pi Durable harness background report");
                }
              },
              BACKGROUND_CONTEXT
            );

            // If a prior turn ended via fenced Stop, security change, crash, or lease
            // expiry before Pi Durable could commit its abort, settle that unfinished
            // run cleanly under this turn's active fence BEFORE binding the new turn
            // contexts or submitting new user input (prevents `ConversationBusy` and
            // prevents cancelled work from resuming).
            const initialRoot = await harness.root(BACKGROUND_CONTEXT);
            const liveDoc = await harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
            const openWake = harness.wake();
            if (liveDoc?.run !== undefined || openWake.active || openWake.at !== undefined) {
              this.log.info(
                { sessionId: state.sessionId, hasLiveRun: liveDoc?.run !== undefined },
                "Settling abandoned prior Pi Durable run before starting new interactive turn"
              );
              const settleSignal = AbortSignal.any([turnAbort.signal, AbortSignal.timeout(5_000)]);
              await initialRoot.abort(withAbortSignal(settleSignal, BACKGROUND_CONTEXT), { background: true });
            }

            modelCtxRef.current = activeTurnModelCtx;
            extCtxRef.current = activeTurnExtCtx;

            if (!isProjectSession && pgStorage) {
              activeWarmEntry = {
                harness,
                storage: pgStorage,
                configKey: "",
                modelCtxRef,
                extCtxRef,
                wakeEnqueueRef,
                extensions,
                mcpSignature,
                renderUiEnabled,
                allowCommandExecution: state.allowCommandExecution
              };
            }
          }

          const activeHarness = harness!;
          const root = await activeHarness.root(BACKGROUND_CONTEXT);

          abortActiveHarness = async () => {
            await root.abort(BACKGROUND_CONTEXT).catch(() => {});
          };

          // Hydrate StateWorkspace from durable CogniplaneVirtualFilesDoc on personal sessions,
          // and flush any pre-turn files written via writeRuntimeFile before tools run.
          if (state.stateWorkspace && !isProjectSession) {
            if (!state.stateWorkspaceHydrated) {
              const virtualDoc = await activeHarness.snapshot(
                CogniplaneVirtualFilesDoc,
                ROOT_CONVERSATION_ID,
                BACKGROUND_CONTEXT
              );
              const restored = deserializeVirtualFilesDoc(virtualDoc);
              state.stateWorkspace.hydrate(restored);
              state.stateWorkspaceHydrated = true;
            }
            const preTurnMutations = state.stateWorkspace.peekMutations();
            if (preTurnMutations.length > 0) {
              await activeHarness.commit(async (tx) => {
                const doc = await tx.doc(CogniplaneVirtualFilesDoc, ROOT_CONVERSATION_ID);
                for (const m of preTurnMutations) {
                  if (m.op === "delete") {
                    delete doc.files[m.path];
                  } else {
                    doc.files[m.path] = {
                      contentBase64: Buffer.from(m.content).toString("base64"),
                      mimeType: m.mimeType,
                      updatedAt: new Date().toISOString()
                    };
                  }
                }
              }, BACKGROUND_CONTEXT);
              state.stateWorkspace.acknowledgeMutations(preTurnMutations);
            }
          }

          // Seed ephemeral MemoryStorage with author-labeled project history, OR seed a
          // pre-cutover personal session atomically from Postgres `messages` when Pi Durable
          // has no prior entries yet (clean-cutover continuity after dropping `deep_agents`).
          if (isProjectSession && conversationMessages.length > 0) {
            await this.seedConversationEntries(activeHarness, conversationMessages, modelSpec.provider, vendorModel);
          } else if (!isProjectSession && !reusedWarm && this.stores.conversationMessages) {
            const existingEntries = await root.entries({}, 1, undefined, BACKGROUND_CONTEXT);
            if (existingEntries.items.length === 0) {
              const history = await this.stores.conversationMessages.listBySession(
                state.tenantId,
                state.sessionId,
                state.userId,
                { limit: MAX_CUTOVER_SEED_MESSAGES + 10 }
              );
              const preceding = history.messages.filter((m) => m.messageId !== input.assistantMessageId);
              let lastUser = preceding.length - 1;
              while (lastUser >= 0 && preceding[lastUser]!.role !== "user") lastUser--;
              const earlier = preceding.slice(0, lastUser < 0 ? preceding.length : lastUser);
              const priorPersonalMessages = earlier
                .filter(
                  (m): m is typeof m & { role: "user" | "assistant" } =>
                    (m.role === "user" || m.role === "assistant") && Boolean(m.content)
                )
                .map(({ role, content }) => ({ role, content }));
              if (priorPersonalMessages.length > 0) {
                await this.seedConversationEntries(
                  activeHarness,
                  priorPersonalMessages,
                  modelSpec.provider,
                  vendorModel,
                  MAX_CUTOVER_SEED_MESSAGES
                );
              }
            }
          }

          // Configure root conversation model, effort, extensions, and turn limit (skip when
          // reusing a warm Harness whose configuration key is unchanged).
          if (!reusedWarm || activeWarmEntry?.configKey !== configKey) {
            await root.configure(
              {
                model: { provider: modelSpec.provider, modelId: vendorModel },
                thinkingLevel: mapEffortToThinkingLevel(effort),
                extensions,
                maxTurns: ROOT_MAX_TURNS
              },
              BACKGROUND_CONTEXT
            );
            if (activeWarmEntry) {
              activeWarmEntry.configKey = configKey;
            }
          }

          // Capture root provider sessionId so MeteredModels only taps render_ui chunks from root.
          const providerDoc = await activeHarness.snapshot(
            ProviderDoc,
            ROOT_CONVERSATION_ID,
            BACKGROUND_CONTEXT
          );
          activeTurnModelCtx.rootProviderSessionId = providerDoc?.sessionId;

          // Attach synchronous live AG-UI observer BEFORE submitting the user input.
          bridge = new PiLiveToAguiBridge({
            emitter,
            cardIds,
            declinedServerCallIds,
            isAborted: () => turnAbort.signal.aborted || Boolean(activeTurnModelCtx.fatalError)
          });
          const obs = await activeHarness.observeConversation(
            ROOT_CONVERSATION_ID,
            bridge,
            BACKGROUND_CONTEXT,
            { min: 50, max: 100 }
          );
          observation = obs;
          bridge.seedInitialView(obs.value);

          // Listen for turn aborts to actively abort the Pi Durable root conversation.
          let rootAbortPromise: Promise<void> | null = null;
          const triggerRootAbort = (): Promise<void> => {
            rootAbortPromise ??= root.abort(BACKGROUND_CONTEXT).catch(() => {});
            return rootAbortPromise;
          };
          abortActiveHarness = triggerRootAbort;
          if (turnAbort.signal.aborted) {
            void triggerRootAbort();
          } else {
            onTurnAbort = () => {
              void triggerRootAbort();
            };
            turnAbort.signal.addEventListener("abort", onTurnAbort, { once: true });
          }

          // Personal sessions record usage and shown output in the publication
          // state (`publication.ts`): background output that no one published yet
          // is shown first, and this turn's row becomes the open row. The turn
          // does not run when this fails: without the open row, its end cannot
          // tell its own output from output that no one published.
          const publicationStorage = !isProjectSession ? pgStorage : null;
          const turnExecutionId = checkpointFence?.executionId;
          let answered = false;
          try {
            if (publicationStorage) {
              ledgerUsage.active = true;
              publicationPending = true;
              try {
                await this.reconcilePublication({
                  harness: activeHarness,
                  root,
                  storage: publicationStorage,
                  state,
                  openMessageId: responseId,
                  ctx: BACKGROUND_CONTEXT
                });
                publicationPending = false;
              } catch (err) {
                this.log.warn({ err, sessionId: state.sessionId }, "Failed to publish Pi Durable output at turn start");
                throw err;
              }
            }
            if (sandboxReady) await sandboxReady;
            turnAbort.signal.throwIfAborted();
            const submission = await root.submit(
              {
                type: "input",
                content: promptText,
                requestId: `turn:${responseId}`,
                whenBusy: "reject"
              },
              BACKGROUND_CONTEXT
            );
            const settled = await submission.wait(withAbortSignal(turnAbort.signal, BACKGROUND_CONTEXT));

            if (activeTurnModelCtx.fatalError) {
              throw activeTurnModelCtx.fatalError;
            }

            if (settled.status === "unanswered") {
              if (settled.reason === "turn_limit") {
                throw new GraphRecursionError(ROOT_MAX_TURNS);
              }
              if (settled.reason === "aborted" && turnAbort.signal.aborted) {
                throw turnAbort.signal.reason ?? new Error("Turn aborted");
              }
              const detailText =
                typeof settled.detail === "string"
                  ? settled.detail
                  : settled.detail !== undefined
                    ? JSON.stringify(settled.detail)
                    : `Turn ended without an answer (${settled.reason}).`;
              throw new Error(detailText);
            }
            // Wait for the root conversation and harness scheduler to settle to idle
            // so `harness.wake().active` reflects the completed turn before teardown.
            if (!turnAbort.signal.aborted) {
              const idleCtx = withAbortSignal(turnAbort.signal, BACKGROUND_CONTEXT);
              await root.waitForIdle(idleCtx);
              await activeHarness.waitForIdle(idleCtx);
              answered = true;
            }
          } finally {
            if (turnAbort.signal.aborted) {
              await withUsageFlushDeadline(triggerRootAbort(), 2_000);
            }
            // The writer can still be draining checkpoints. Save a successful
            // reply before acknowledging its Pi entries.
            if (publicationStorage && turnExecutionId && !publicationPending) {
              const finished = this.finishInteractivePublication({
                harness: activeHarness,
                root,
                storage: publicationStorage,
                state,
                responseId,
                reply: answered && input.assistantMessageId && !turnAbort.signal.aborted ? replyText : undefined,
                executionId: turnExecutionId
              }).then((published) => {
                publicationPending = !published && answered && !turnAbort.signal.aborted;
              });
              await (turnAbort.signal.aborted ? withUsageFlushDeadline(finished, 2_000) : finished);
            }
          }

          if (activeTurnModelCtx.fatalError) {
            throw activeTurnModelCtx.fatalError;
          }

          bridge.finish({ finishUi: true, settleUnsettledCards: true });
          queue.push({ type: EventType.RUN_FINISHED, threadId: state.threadId, runId: responseId } as BaseEvent);
          queue.end();
        } catch (rawErr: unknown) {
          turnFailed = true;
          const err = unwrapError(rawErr);
          if (preRunEvents.length > 0 && !runStarted) {
            this.log.warn(
              { sessionId: state.sessionId, dropped: preRunEvents.length },
              "AG-UI turn ended before run started; pre-run notices not delivered"
            );
            preRunEvents.length = 0;
          }
          bridge?.finish({ finishUi: false, settleUnsettledCards: false });
          if (watchdog.timedOut()) {
            this.log.error(
              { err, sessionId: state.sessionId, timeoutMs: this.config.RUNTIME_TURN_TIMEOUT_MS },
              "AG-UI turn exceeded RUNTIME_TURN_TIMEOUT_MS and was aborted"
            );
            queue.push({
              type: EventType.RUN_ERROR,
              message: "The turn exceeded the platform time limit and was stopped."
            } as BaseEvent);
            queue.end();
            return;
          }
          if (!turnAbort.signal.aborted && state.execution && (await this.stoppedBySecurityChange(state))) {
            turnAbort.abort("security_change");
          }
          if (turnAbort.signal.aborted) {
            queue.push({
              type: EventType.RUN_FINISHED,
              threadId: state.threadId,
              runId: responseId,
              result: interruptedResult(turnStopReasonOf(turnAbort.signal.reason))
            } as BaseEvent);
            queue.end();
            return;
          }
          this.log.error({ err, sessionId: state.sessionId }, "AG-UI turn failed");
          queue.push({
            type: EventType.RUN_ERROR,
            message: clientSafeTurnFailureMessage(err)
          } as BaseEvent);
          queue.end();
        } finally {
          if (onTurnAbort) {
            turnAbort.signal.removeEventListener("abort", onTurnAbort);
            onTurnAbort = null;
          }
          abortActiveHarness = null;
          observation?.detach();
          // Allow Pi Durable's post-run reconcile pass to finish decrementing
          // `#reconcilingWork` and emit `{ active: false }` before detaching
          // `wakeEnqueueRef` and persisting the final wake state.
          if (harness && pgStorage && !turnFailed && !turnAbort.signal.aborted && harness.wake().active) {
            await new Promise<void>((resolve) => {
              let settled = false;
              const finish = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolveTurnWakeIdle = null;
                resolve();
              };
              const timer = setTimeout(finish, 2_000);
              timer.unref?.();
              resolveTurnWakeIdle = finish;
              if (!harness!.wake().active) finish();
            });
            if (harness.wake().active) {
              this.log.warn(
                { sessionId: state.sessionId },
                "Pi Durable harness still reported wake.active after teardown wait"
              );
            }
          }
          if (activeWarmEntry) {
            activeWarmEntry.wakeEnqueueRef.current = null;
          }
          // A failed publication leaves the committed wake for the next worker.
          // Otherwise clear idle work before the caller releases the lease.
          await wakeChain;
          if (harness && pgStorage && !publicationPending) {
            try {
              const finalWake = harness.wake();
              await pgStorage.setWake(finalWake, {
                resetFailures: !turnFailed && !turnAbort.signal.aborted
              });
            } catch (wakeErr) {
              this.log.warn({ err: wakeErr, sessionId: state.sessionId }, "Failed to persist final Pi Durable wake state");
            }
          }
          if (activeWarmEntry) {
            activeWarmEntry.modelCtxRef.current = null;
            activeWarmEntry.extCtxRef.current = null;
          }
          const keepWarm =
            Boolean(activeWarmEntry) &&
            !turnFailed &&
            !turnAbort.signal.aborted &&
            this.sessions.get(state.sessionId) === state &&
            !state.abortController.signal.aborted;
          if (keepWarm && activeWarmEntry) {
            state.warmHarness = activeWarmEntry;
          } else {
            if (state.warmHarness?.harness === harness) {
              state.warmHarness = null;
            }
            if (harness) {
              await harness.close(BACKGROUND_CONTEXT).catch((closeErr: unknown) => {
                this.log.warn({ err: closeErr, sessionId: state.sessionId }, "Failed to close Pi Durable harness");
              });
            }
          }
        }
      })();

      for await (const event of queue) {
        if (event.type === EventType.RUN_FINISHED || event.type === EventType.RUN_ERROR) {
          await flushUsage();
        }
        yield event;
      }
      // Wait for producer teardown (`wakeChain`, final `setWake`, warm-harness caching)
      // BEFORE entering `finally`, which aborts `turnAbort` for early-exit consumers.
      if (producerPromise) {
        const pendingProducer = producerPromise;
        producerPromise = null;
        await pendingProducer.catch(() => undefined);
      }
    } finally {
      endSandboxTurn();
      watchdog.disarm();
      const wasAborted = turnAbort.signal.aborted;
      turnAbort.abort();
      if (wasAborted) approvalTurn?.cancelAndExpire("turn_interrupted");
      else approvalTurn?.cancelLocal();
      // Always await producer teardown (final `setWake`, `wakeChain`, and any `harness.close()`)
      // before returning control so the caller never releases the execution lease early.
      if (producerPromise) {
        await producerPromise.catch(() => undefined);
      }
      state.abortController.signal.removeEventListener("abort", onSessionAbort);
      input.cancelSignal?.removeEventListener("abort", onAdmissionAbort);
      state.activeTurnInterrupt.current = null;
      state.activeTurnPush.current = null;
      state.activeTurnResponseId.current = null;
      state.pendingTurnEvents = [];
      state.toolContextRef.current = null;
      state.policyContextRef.current = null;
      await flushUsage();
      this.activeTurns.delete(session.sessionId);
      if (this.sessions.get(session.sessionId) === state && !state.abortController.signal.aborted) {
        if (state.execution?.projectId) {
          await this.abortSession({ tenantId: state.tenantId, sessionId: state.sessionId, userId: state.userId });
        } else {
          await this.finishIntegrationInvalidation(state);
        }
      }
    }
  }

  private async resolveProviderApiKey(tenantId: string, provider: ModelProvider): Promise<string | undefined> {
    if (this.providerCredentials) {
      // Fail closed on tenant credential store errors so we never silently bill the platform key.
      const fromStore = await this.providerCredentials.resolveKey(tenantId, provider);
      if (fromStore) return fromStore;
    }
    const envKeys: Record<ModelProvider, string | undefined> = {
      anthropic: this.config.ANTHROPIC_API_KEY,
      openai: this.config.OPENAI_API_KEY,
      google: this.config.GOOGLE_API_KEY,
      openrouter: this.config.OPENROUTER_API_KEY,
      zai: this.config.ZAI_API_KEY
    };
    return envKeys[provider] || undefined;
  }

  private buildToolSchemas(state: PiSessionState, renderUiEnabled: boolean): Map<string, Record<string, unknown>> {
    const schemas = new Map<string, Record<string, unknown>>();
    for (const def of buildBuiltinToolDefinitions({
      allowExecute: state.allowCommandExecution,
      allowTask: true,
      allowRenderUi: renderUiEnabled
    })) {
      schemas.set(def.name, def.inputSchema);
    }
    for (const tool of state.mcpTools) {
      schemas.set(tool.name, tool.inputSchema ?? { type: "object", properties: {} });
    }
    return schemas;
  }

  private async closeWarmHarness(state: PiSessionState): Promise<void> {
    const warm = state.warmHarness;
    if (!warm) return;
    state.warmHarness = null;
    state.stateWorkspaceHydrated = false;
    warm.modelCtxRef.current = null;
    warm.extCtxRef.current = null;
    warm.wakeEnqueueRef.current = null;
    await warm.harness.close(BACKGROUND_CONTEXT).catch((closeErr: unknown) => {
      this.log.warn({ err: closeErr, sessionId: state.sessionId }, "Failed to close warm Pi Durable harness");
    });
  }

  private async readOwnerIdentityState(
    tenantId: string,
    userId: string
  ): Promise<{ status: string; securityVersion: number } | null> {
    if (!this.stores.pool) return null;
    return withTenantScope(this.stores.pool, tenantId, async (client) => {
      const result = await client.query<{ status: string; security_version: number }>(
        `SELECT status, security_version
         FROM accounts
         WHERE tenant_id = $1 AND user_id = $2`,
        [tenantId, userId]
      );
      const row = result.rows[0];
      if (!row) return null;
      return { status: row.status, securityVersion: row.security_version };
    });
  }

  private async seedConversationEntries(
    activeHarness: Harness,
    messages: ReadonlyArray<{ role: "user" | "assistant"; content: string }>,
    provider: ModelProvider,
    vendorModel: string,
    maxMessages?: number
  ): Promise<void> {
    if (messages.length === 0) return;
    const bounded =
      maxMessages !== undefined && messages.length > maxMessages
        ? messages.slice(messages.length - maxMessages)
        : messages;
    const nowTs = this.options.now ? this.options.now() : Date.now();
    // Persist all seeded history entries in ONE atomic commit so a partial failure
    // never truncates pre-cutover history permanently. The same commit records
    // the last seeded entry, so the first publication starts after it and never
    // publishes old replies (`seededPublicationState`).
    await activeHarness.commit(async (tx) => {
      let lastSeededEntryId = 0;
      for (const msg of bounded) {
        if (msg.role === "user") {
          const userMsg: UserMessage = {
            role: "user",
            content: msg.content,
            timestamp: nowTs
          };
          const seeded = await tx.appendEntry(ROOT_CONVERSATION_ID, {
            kind: UserEntry.kind,
            model: [userMsg]
          });
          lastSeededEntryId = seeded.id;
        } else {
          const assistantMsg: AssistantMessage = {
            role: "assistant",
            content: [{ type: "text", text: msg.content }],
            api: "openai-responses",
            provider,
            model: vendorModel,
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
            },
            stopReason: "stop",
            timestamp: nowTs
          };
          const seeded = await tx.appendEntry(ROOT_CONVERSATION_ID, {
            kind: AssistantEntry.kind,
            model: [assistantMsg]
          });
          lastSeededEntryId = seeded.id;
        }
      }
      const seedDoc = await tx.doc(CogniplaneSeedDoc, ROOT_CONVERSATION_ID);
      if (lastSeededEntryId > seedDoc.lastSeededEntryId) seedDoc.lastSeededEntryId = lastSeededEntryId;
    }, BACKGROUND_CONTEXT);
  }

  private async recordTurnMaterialization(state: PiSessionState, responseId: string): Promise<void> {
    if (!this.stores.activationTracker) return;
    const resources = [
      ...state.configBundle.skills
        .filter((s) => s.instructions.trim())
        .map((s) => ({
          resourceType: "skill" as const,
          resourceId: s.id,
          metadata: { associatedToolIds: s.associatedToolIds ?? [] }
        })),
      ...[...new Set(state.mcpToolServers.values())].map((serverId) => ({
        resourceType: "mcp_server" as const,
        resourceId: serverId
      }))
    ];
    await this.stores.activationTracker.recordMaterialization(
      { tenantId: state.tenantId, sessionId: state.sessionId, messageId: responseId },
      resources
    );
  }

  private async extendAcrossApprovalRound(
    state: PiSessionState,
    toolContextId: string | null,
    turnAbort: AbortController
  ): Promise<void> {
    if (turnAbort.signal.aborted) return;
    this.stores.activeTurns.keepAlive(state.sessionId);
    this.ensureFreshRuntimeToken(
      state,
      Math.max(5 * 60_000, this.config.APPROVAL_REQUEST_TTL_MS)
    );
    if (!toolContextId || turnAbort.signal.aborted) return;
    try {
      const extended = await this.stores.toolContexts.extend(
        state.tenantId,
        toolContextId,
        this.config.TOOL_CONTEXT_TTL_MS
      );
      if (!extended) {
        this.log.warn(
          { sessionId: state.sessionId, toolContextId },
          "Tool context ended at approval round; stopping turn"
        );
        const failsAtResume =
          Boolean(state.execution) &&
          !(await this.requireCurrentExecution(state).then(
            () => true,
            () => false
          ));
        if (!failsAtResume) {
          turnAbort.abort(await this.endedToolContextReason(state.tenantId, toolContextId));
        }
      }
    } catch (err) {
      this.log.error(
        { err, sessionId: state.sessionId, toolContextId },
        "Failed to extend tool context across approval round"
      );
    }
  }

  /** The start state of a new session: after the seeded history (`CogniplaneSeedDoc`), with no usage. */
  private async seededPublicationState(harness: Harness, ctx: typeof BACKGROUND_CONTEXT): Promise<PublicationState> {
    const seed = await harness.snapshot(CogniplaneSeedDoc, ROOT_CONVERSATION_ID, ctx);
    return { lastEntryId: seed?.lastSeededEntryId ?? 0, usage: {} };
  }

  /** What Pi holds now: the newest root entry, the newest failed run, and the usage ledger. */
  private async readPiPublicationSnapshot(
    harness: Harness,
    root: RootEntryReader,
    ctx: typeof BACKGROUND_CONTEXT
  ): Promise<PiPublicationSnapshot> {
    const latestEntryId = await latestRootEntryId(root, ctx);
    const live = await harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, ctx);
    const failure = live?.runFailure
      ? { taskId: String(live.runFailure.taskId), reason: String(live.runFailure.reason) }
      : undefined;
    const usage = usageCountersOf(await harness.usage(ctx));
    return { latestEntryId, failure, usage };
  }

  /**
   * The text of completed root answers after `afterEntryId`, read up to
   * `maxEntries` entries. `complete` is false when more entries follow.
   */
  private async scanRootAnswers(
    root: RootEntryReader,
    afterEntryId: number,
    maxEntries: number,
    ctx: typeof BACKGROUND_CONTEXT
  ): Promise<{ texts: Array<{ entryId: number; text: string }>; maxEntryId: number; complete: boolean }> {
    const texts: Array<{ entryId: number; text: string }> = [];
    let maxEntryId = afterEntryId;
    let cursor: Parameters<RootEntryReader["entries"]>[2] = undefined;
    let read = 0;
    while (read < maxEntries) {
      const page = await root.entries(
        { order: "ascending", minEntryId: (afterEntryId + 1) as EntryId },
        Math.min(100, maxEntries - read),
        cursor,
        ctx
      );
      read += page.items.length;
      for (const entry of page.items) {
        if (entry.id > maxEntryId) maxEntryId = entry.id;
        if (!AssistantEntry.is(entry)) continue;
        const msg = entry.model?.[0];
        if (msg?.role !== "assistant" || msg.stopReason === "aborted" || msg.stopReason === "error") continue;
        const text = msg.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
          .map((b) => b.text)
          .join("");
        if (text.trim()) texts.push({ entryId: entry.id, text });
      }
      if (!page.next) return { texts, maxEntryId, complete: true };
      cursor = page.next;
    }
    return { texts, maxEntryId, complete: false };
  }

  /**
   * Shows in `messages` what Pi did since the publication state: the text of
   * completed root answers, the usage of every model call that Pi recorded
   * (subagents and failed calls included), and a fixed notice when a run
   * failed. Rows and the new state commit in one fenced transaction
   * (`PostgresDurableStorage.publish`), so a worker that lost its lease cannot
   * write, and a retry or a crash cannot show the same output twice.
   *
   * One transaction reads at most `publicationScanEntries` root entries. More
   * output goes out in more transactions, each with its own row, before this
   * returns. Only the last one reports a failure and, at turn start
   * (`openMessageId`), makes the new turn's row the open row.
   */
  private async reconcilePublication(input: {
    harness: Harness;
    root: RootEntryReader;
    storage: PostgresDurableStorage;
    state: PiSessionState;
    openMessageId?: string;
    ctx: typeof BACKGROUND_CONTEXT;
  }): Promise<void> {
    for (let round = 0; round < MAX_PUBLICATION_ROUNDS; round++) {
      if (await this.reconcilePublicationOnce(input)) return;
    }
    throw new Error("Pi Durable publication did not reach the newest entry");
  }

  /**
   * One publication transaction (`reconcilePublication`). Returns true when it
   * read up to Pi's newest entry.
   *
   * The output goes into the open interactive row when a turn stopped before it
   * recorded its end, else into a new recovered row. Usage with no row to carry
   * it stays unrecorded until the next row: at turn start, the new turn's row.
   */
  private async reconcilePublicationOnce(input: {
    harness: Harness;
    root: RootEntryReader;
    storage: PostgresDurableStorage;
    state: PiSessionState;
    openMessageId?: string;
    ctx: typeof BACKGROUND_CONTEXT;
  }): Promise<boolean> {
    const { state } = input;
    const turnStart = input.openMessageId !== undefined;
    const seeded = await this.seededPublicationState(input.harness, input.ctx);
    const stored = await input.storage.readPublication();
    const hint =
      stored.kind === "state"
        ? stored.state
        : stored.kind === "none"
          ? seeded
          : { lastEntryId: await latestRootEntryId(input.root, input.ctx), usage: {} };
    const scan = await this.scanRootAnswers(
      input.root,
      hint.lastEntryId,
      Math.max(1, this.options.publicationScanEntries ?? PUBLICATION_SCAN_ENTRIES),
      input.ctx
    );
    const snap = await this.readPiPublicationSnapshot(input.harness, input.root, input.ctx);
    const final = scan.complete;
    await input.storage.publish({ fenced: true }, async (client, locked) => {
      // The state only moves forward, so it is at or past the hint here.
      const current = publicationStartState(locked, seeded, snap);
      const texts = scan.texts.filter((t) => t.entryId > current.lastEntryId).map((t) => t.text);
      const lastEntryId = Math.max(current.lastEntryId, scan.maxEntryId);
      // Only the last round reports a failure: earlier rounds stop before Pi's newest entry.
      const failure = final ? snap.failure : undefined;
      const unreported = failure !== undefined && failure.taskId !== current.lastFailureTaskId;
      // An aborted or reset run ended on purpose; it gets no failure notice.
      const notice = unreported && failure.reason !== "aborted" && failure.reason !== "reset";
      const content = [...texts, ...(notice ? [WAKE_RUN_FAILED_NOTICE] : [])].join("\n\n");
      const delta = usageDelta(snap.usage, current.usage);
      const hasUsage = delta.usage.totalTokens > 0;
      const status = notice ? "error" : "completed";
      let usageRecorded = false;
      let target = current.openMessageId;
      if (target && content && !current.suppressReply) {
        const result = await MessageStore.completeAssistantInTransaction(client, {
          tenantId: state.tenantId,
          sessionId: state.sessionId,
          messageId: target,
          userId: state.userId,
          status,
          content,
          detail: { recoveredByWakeWorker: true, ...(notice ? { wakeRunFailure: failure.reason } : {}) }
        });
        if (result === "missing") target = undefined;
      }
      if (target) {
        if (hasUsage) {
          usageRecorded =
            (await MessageStore.addTokenUsageInTransaction(
              client,
              state.tenantId,
              target,
              state.userId,
              delta.usage,
              delta.modelName,
              delta.costUsd
            )) !== null;
        }
      } else if (content) {
        await MessageStore.insertRecoveredAssistantInTransaction(client, {
          tenantId: state.tenantId,
          sessionId: state.sessionId,
          userId: state.userId,
          status,
          content,
          detail: {
            recoveredByWakeWorker: true,
            wakeLastEntryId: lastEntryId,
            ...(notice ? { wakeRunFailure: failure.reason } : {})
          },
          usage: hasUsage ? delta.usage : null,
          modelName: delta.modelName,
          costUsd: delta.costUsd
        });
        usageRecorded = hasUsage;
      } else if (hasUsage && !turnStart) {
        usageRecorded = await MessageStore.addTokenUsageToLatestAssistantInTransaction(
          client,
          state.tenantId,
          state.sessionId,
          delta.usage,
          delta.modelName,
          delta.costUsd
        );
      }

      // A page may contain only tool calls. Keep the reply open until the
      // answer arrives, and keep a cancellation across every page.
      const keepOpen = !final && current.openMessageId && (!content || current.suppressReply);
      const next: PublicationState = {
        lastEntryId,
        ...((failure?.taskId ?? current.lastFailureTaskId) !== undefined
          ? { lastFailureTaskId: failure?.taskId ?? current.lastFailureTaskId }
          : {}),
        usage: usageRecorded ? maxUsage(current.usage, snap.usage) : current.usage,
        ...(keepOpen
          ? { openMessageId: current.openMessageId, suppressReply: current.suppressReply }
          : {}),
        ...(turnStart && final ? { openMessageId: input.openMessageId } : {})
      };
      return { next, result: undefined };
    });
    return final;
  }

  /**
   * A successful reply needs a live lease. Commit its text, usage and
   * cursor together. The writer still owns duration and rich transcript
   * details. A stopped or failed turn can settle usage after losing its lease.
   */
  private async finishInteractivePublication(input: {
    harness: Harness;
    root: RootEntryReader;
    storage: PostgresDurableStorage;
    state: PiSessionState;
    responseId: string;
    reply?: string;
    executionId: string;
  }): Promise<boolean> {
    const { state } = input;
    try {
      // Read before the lock. When the lease is still this turn's lease in the
      // transaction, no other execution wrote to Pi before this read.
      const snap = await this.readPiPublicationSnapshot(input.harness, input.root, BACKGROUND_CONTEXT);
      const ownBound = input.storage.committedIdBound(input.executionId);
      const lock = input.reply === undefined
        ? { fenced: false as const, executionId: input.executionId }
        : { fenced: true as const };
      const published = await input.storage.publish(lock, async (client, stored, lease) => {
        const plan = turnEndPublication({
          stored: stored.kind === "state" ? stored.state : null,
          responseId: input.responseId,
          superseded: lease.superseded,
          ownBound,
          snapshot: { latestEntryId: snap.latestEntryId, failureTaskId: snap.failure?.taskId, usage: snap.usage }
        });
        if (plan.kind === "skip") {
          this.log.info(
            { sessionId: state.sessionId, superseded: lease.superseded },
            "Pi Durable turn end leaves the publication state to the next publication"
          );
          return { next: null, result: false };
        }
        if (input.reply !== undefined) {
          const result = await MessageStore.completeAssistantInTransaction(client, {
            tenantId: state.tenantId,
            sessionId: state.sessionId,
            userId: state.userId,
            messageId: input.responseId,
            status: "completed",
            content: input.reply,
            detail: {}
          });
          if (result === "missing") throw new Error("Missing assistant reply at publication");
        }
        const usage = plan.usage;
        const usageRecorded =
          usage !== null &&
          usage.delta.usage.totalTokens > 0 &&
          (await MessageStore.addTokenUsageInTransaction(
            client,
            state.tenantId,
            input.responseId,
            state.userId,
            usage.delta.usage,
            usage.delta.modelName,
            usage.delta.costUsd
          )) !== null;
        return { next: usageRecorded ? { ...plan.next, usage: usage.after } : plan.next, result: true };
      });
      return published === true;
    } catch (err) {
      this.log.warn({ err, sessionId: state.sessionId }, "Failed to record the end of a Pi Durable turn");
      return false;
    }
  }

  private async persistTurnUsage(
    state: PiSessionState,
    responseId: string,
    usage: TokenUsageRecord,
    modelName: string | null,
    costUsd: number | null,
    options?: { throwOnError?: boolean }
  ): Promise<void> {
    if (!this.stores.messages || usage.totalTokens === 0) return;
    try {
      await this.stores.messages.addTokenUsage(state.tenantId, responseId, state.userId, usage, modelName, costUsd);
    } catch (err) {
      this.log.warn({ err, sessionId: state.sessionId, responseId }, "Failed to persist token usage");
      if (options?.throwOnError) throw err;
    }
  }

  async readRuntimeFile(sessionId: string, filePath: string): Promise<Uint8Array> {
    const state = this.requireSessionState(sessionId);
    await this.requireCurrentExecution(state);
    await this.ensureStateWorkspaceHydrated(state);
    return state.workspace.readFileBytes(filePath);
  }

  async statRuntimeFile(sessionId: string, filePath: string): Promise<{ sizeBytes: number }> {
    const state = this.requireSessionState(sessionId);
    await this.requireCurrentExecution(state);
    await this.ensureStateWorkspaceHydrated(state);
    return state.workspace.statFile(filePath);
  }

  async writeRuntimeFile(sessionId: string, filePath: string, data: Uint8Array | ArrayBuffer | string): Promise<string> {
    const state = this.requireSessionState(sessionId);
    await this.requireCurrentExecution(state);
    await this.ensureStateWorkspaceHydrated(state);
    return state.workspace.writeFileBytes(filePath, data);
  }

  private async ensureStateWorkspaceHydrated(state: PiSessionState): Promise<void> {
    if (!state.stateWorkspace || state.execution?.projectId) return;
    // Never probe/close the warm Harness or overwrite StateWorkspace while a turn
    // is actively running on this session (the turn owns hydration & commits).
    if (this.activeTurns.has(state.sessionId)) {
      return;
    }
    if (state.warmHarness) {
      const warm = state.warmHarness;
      const currentSeq = await warm.storage.readCurrentNextSeq();
      // Re-check after async I/O in case a turn started while we read `next_seq`.
      if (this.activeTurns.has(state.sessionId) || state.warmHarness !== warm) {
        return;
      }
      if (currentSeq === warm.storage.getLastCommittedSeq()) {
        if (state.stateWorkspaceHydrated) return;
      } else {
        await this.closeWarmHarness(state);
        state.stateWorkspaceHydrated = false;
      }
    }
    if (state.stateWorkspaceHydrated || this.activeTurns.has(state.sessionId)) return;
    const fence: CheckpointWriteFence | undefined = state.execution
      ? {
          tenantId: state.execution.tenantId,
          sessionId: state.execution.sessionId,
          userId: state.execution.userId,
          executionId: state.execution.executionId,
          ownerId: state.execution.ownerId,
          runtimeId: state.runtimeId
        }
      : undefined;
    if ((!this.stores.pool || !fence) && !state.fallbackMemoryStorage) {
      state.stateWorkspaceHydrated = true;
      return;
    }
    try {
      const storage: Storage =
        this.stores.pool && fence
          ? await PostgresDurableStorage.open({
              pool: this.stores.pool,
              tenantId: state.tenantId,
              sessionId: state.sessionId,
              fence
            })
          : state.fallbackMemoryStorage!;
      const tempRegistry = createRegistry();
      // Open read-only so hydration never triggers Pi Durable recovery or consumes `restartLimit`.
      const tempHarness = await Harness.open(
        storage,
        {
          models: createMeteredModels({ getTurnContext: () => null, baseModels: this.options.models }),
          registry: tempRegistry,
          identity: { attribution: null },
          readOnly: true
        },
        BACKGROUND_CONTEXT
      );
      try {
        const doc = await tempHarness.snapshot(
          CogniplaneVirtualFilesDoc,
          ROOT_CONVERSATION_ID,
          BACKGROUND_CONTEXT
        );
        const restored = deserializeVirtualFilesDoc(doc);
        state.stateWorkspace.hydrate(restored);
        state.stateWorkspaceHydrated = true;
      } finally {
        await tempHarness.close(BACKGROUND_CONTEXT).catch(() => {});
      }
    } catch (err) {
      this.log.warn({ err, sessionId: state.sessionId }, "Failed to hydrate virtual workspace from Pi Durable");
    }
  }

  async interruptTurn(input: {
    tenantId: string;
    sessionId: string;
    userId: string;
    executionId?: string;
  }): Promise<"interrupted" | "no_active_turn"> {
    const state = this.sessions.get(input.sessionId);
    if (!state || !this.activeTurns.has(input.sessionId)) return "no_active_turn";
    if (input.executionId && state.execution?.executionId !== input.executionId) return "no_active_turn";
    const interrupt = state.activeTurnInterrupt.current;
    if (!interrupt) return "no_active_turn";
    await interrupt();
    return "interrupted";
  }

  async abortSession(input: {
    tenantId: string;
    sessionId: string;
    userId: string;
    executionId?: string;
    reason?: TurnStopReason;
  }): Promise<void> {
    const state = this.sessions.get(input.sessionId);
    if (!state) return;
    if (input.executionId && state.execution?.executionId !== input.executionId) return;
    if (state.tenantId !== input.tenantId) throw sessionOwnershipMismatch();
    this.pendingIntegrationInvalidations.delete(input.sessionId);

    this.clearIdleTimer(state);
    state.abortController.abort(input.reason);

    void this.approvalCoordinator.cancelPending(
      { tenantId: state.tenantId, sessionId: state.sessionId, userId: state.userId, runtimeId: state.runtimeId },
      "runtime_terminated"
    );

    await this.closeWarmHarness(state);
    state.mcpClient?.close();
    await state.e2bWorkspace?.kill().catch((err: unknown) => {
      this.log.warn({ err, sessionId: input.sessionId }, "Failed to dispose E2B workspace");
    });

    if (this.stores.runtimeSessions) {
      try {
        await this.stores.runtimeSessions.setStatus(
          input.tenantId,
          input.sessionId,
          input.userId,
          "terminated",
          state.runtimeId
        );
      } catch (err) {
        this.log.warn({ err, sessionId: input.sessionId }, "Failed to update runtime session status");
      }
    }

    if (this.sessions.get(input.sessionId) === state) {
      this.sessions.delete(input.sessionId);
    }
  }

  async purgeSessionData(input: { tenantId: string; sessionId: string; userId: string }): Promise<void> {
    try {
      if (this.stores.pool) {
        await PostgresDurableStorage.purgeSession(this.stores.pool, input.tenantId, input.sessionId);
      }
    } finally {
      this.clearPendingWorkspaceResetNotice(input.sessionId);
    }
  }

  /**
   * Wakes a parked personal Pi Durable session (e.g. a sleeping timer task or
   * crash-recovered run) under a fenced execution lease, advances ready work
   * until idle or cancelled, and persists the updated `wake_active` / `wake_at`
   * schedule back to `pi_durable_sessions`.
   */
  async wakeDurableSession(input: {
    tenantId: string;
    sessionId: string;
    userId: string;
    execution: SessionExecution;
    signal?: AbortSignal;
    model?: string;
    timeoutMs?: number;
  }): Promise<{ wake: Wake }> {
    if (!this.stores.pool) {
      return { wake: { active: false } };
    }
    // Discovery skips project chats. A chat that moved into a project after
    // discovery keeps its personal durable state untouched.
    if (input.execution.projectId) {
      return { wake: { active: false } };
    }
    if (this.activeTurns.has(input.sessionId)) {
      throw new SessionBusyError(input.sessionId);
    }

    const wakeRunId = uuidv7();
    const wakeAbort = new AbortController();
    const onExternalAbort = () => wakeAbort.abort(input.signal?.reason);
    if (input.signal?.aborted) wakeAbort.abort(input.signal.reason);
    else input.signal?.addEventListener("abort", onExternalAbort, { once: true });

    let timedOut = false;
    const timeoutMs = input.timeoutMs ?? this.config.RUNTIME_TURN_TIMEOUT_MS;
    let timeoutTimer: NodeJS.Timeout | null = null;
    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        wakeAbort.abort(new Error("Durable wake timed out"));
      }, timeoutMs);
      timeoutTimer.unref?.();
    }

    let state: PiSessionState | null = null;
    let onSessionAbort: (() => void) | null = null;
    let fence: CheckpointWriteFence | null = null;
    let spendingMeter: SpendingMeter | undefined;
    const finishSpending = async () => {
      try {
        await spendingMeter?.finish();
      } catch (err) {
        this.log.error({ err, wakeRunId, sessionId: input.sessionId }, "Failed to settle model spending after durable wake");
      }
    };

    let endSandboxTurn: () => void = () => {};
    let harness: Harness | null = null;
    let activeStorage: PostgresDurableStorage | null = null;
    let wakeChain: Promise<void> = Promise.resolve();
    let wakeRecordingFailure = false;
    this.activeTurns.add(input.sessionId);
    try {
      const ref = await this.createOrRefreshSession(
        {
          tenantId: input.tenantId,
          sessionId: input.sessionId,
          userId: input.userId,
          execution: input.execution
        },
        { allowScheduledSandboxBinding: true, callerHoldsActiveTurn: true }
      );
      state = this.requireSessionState(ref.sessionId);
      if (state.runtimeId !== ref.runtimeId || state.abortController.signal.aborted) {
        throw new SessionExecutionError("execution_stopped", 403);
      }
      const sessionState = state;
      onSessionAbort = () => wakeAbort.abort(sessionState.abortController.signal.reason);
      if (sessionState.abortController.signal.aborted) {
        wakeAbort.abort(sessionState.abortController.signal.reason);
      } else {
        sessionState.abortController.signal.addEventListener("abort", onSessionAbort, { once: true });
      }

      fence = {
        tenantId: input.execution.tenantId,
        sessionId: input.execution.sessionId,
        userId: input.execution.userId,
        executionId: input.execution.executionId,
        ownerId: input.execution.ownerId,
        runtimeId: sessionState.runtimeId
      };

      const wakeMeta = await PostgresDurableStorage.readWakeMetadata(
        this.stores.pool,
        sessionState.tenantId,
        sessionState.sessionId
      );
      const nowMs = this.options.now ? this.options.now() : Date.now();
      const wakeIsDue =
        wakeMeta !== null &&
        (wakeMeta.wakeActive || (wakeMeta.wakeAt !== null && wakeMeta.wakeAt.getTime() <= nowMs));
      if (!wakeIsDue) {
        // Cancellation, security change, or another replica cleared this wake between
        // discovery and lease acquisition. Do not resume anything.
        return { wake: { active: false } };
      }
      if (wakeMeta.wakeRetryAfter !== null && wakeMeta.wakeRetryAfter.getTime() > nowMs) {
        return {
          wake: {
            active: false,
            ...(wakeMeta.wakeAt ? { at: wakeMeta.wakeAt.getTime() } : {})
          }
        };
      }

      const ownerIdentity = await this.readOwnerIdentityState(sessionState.tenantId, sessionState.userId);
      const identityRevoked =
        (ownerIdentity !== null && ownerIdentity.status !== "active") ||
        (wakeMeta.wakeOwnerSecurityVersion != null &&
          (!ownerIdentity || ownerIdentity.securityVersion !== wakeMeta.wakeOwnerSecurityVersion));
      if (identityRevoked) {
        this.log.warn(
          { tenantId: sessionState.tenantId, sessionId: sessionState.sessionId, userId: sessionState.userId },
          "Discarding pending Pi Durable wake because owner identity was disabled or rotated"
        );
        const clearStorage = await PostgresDurableStorage.open({
          pool: this.stores.pool,
          tenantId: sessionState.tenantId,
          sessionId: sessionState.sessionId,
          fence
        });
        try {
          await clearStorage.setWake({ active: false }, { force: true, clearExecution: true });
        } finally {
          await clearStorage.close(BACKGROUND_CONTEXT).catch(() => {});
        }
        return { wake: { active: false } };
      }

      const requestedModel = input.model ?? wakeMeta.wakeModelId ?? undefined;
      let modelId: string;
      let resolvedContextWindow: number | undefined;
      if (this.stores.resolveWakeModel) {
        const resolved = await this.stores.resolveWakeModel(sessionState.tenantId, requestedModel);
        if (!resolved.ok) {
          throw Object.assign(new Error(resolved.message), { statusCode: 403 });
        }
        modelId = resolved.modelId;
        resolvedContextWindow = resolved.contextWindow;
      } else {
        modelId = requestedModel ?? defaultModelId();
      }

      const modelSpec = resolveModelConstruction(modelId);
      const apiKey = await this.resolveProviderApiKey(sessionState.tenantId, modelSpec.provider);
      const requireExecutionGuard = async (): Promise<void> => {
        await this.requireCurrentExecution(sessionState);
      };
      const requireLiveToolContextGuard = async (): Promise<void> => {
        await this.requireLiveToolContext(sessionState.sessionId, sessionState.runtimeId);
      };

      await this.closeWarmHarness(sessionState);
      sessionState.stateWorkspaceHydrated = false;

      const reservation = await this.stores.modelSpending.reserve({
        tenantId: sessionState.tenantId,
        userId: sessionState.userId,
        sessionId: sessionState.sessionId,
        reservationId: wakeRunId,
        turnContext: "scheduled",
        modelName: modelSpec.vendorModel
      });
      if (reservation) {
        spendingMeter = new SpendingMeter(
          this.stores.modelSpending,
          reservation,
          modelSpec.vendorModel,
          wakeAbort.signal,
          requireExecutionGuard
        );
      }

      if (sessionState.e2bWorkspace) {
        endSandboxTurn = sessionState.e2bWorkspace.beginTurn(wakeAbort.signal);
        try {
          await this.waitForTurnSetup(sessionState.e2bWorkspace.extendTimeout(), wakeAbort.signal);
        } catch (err) {
          this.log.warn({ err, sessionId: sessionState.sessionId }, "Failed to extend sandbox lifetime at durable wake; continuing");
        }
      }

      // Create the bound ToolExecutionContext (with executionId, mcpServerSources,
      // and integrationAccounts via `bindTurnToolContext`) BEFORE calling
      // `ensureMcpCatalogLoaded` so gateway MCP discovery sees the live context.
      // `messageId` MUST be `null` because `tool_execution_contexts.message_id`
      // has a foreign key to `messages(message_id)` and no recovered assistant
      // message row exists yet.
      let wakeToolContextId: string | null = null;
      if (typeof this.stores.toolContexts.create === "function") {
        const createdCtx = await bindTurnToolContext(
          { create: this.stores.toolContexts.create.bind(this.stores.toolContexts) },
          {
            tenantId: sessionState.tenantId,
            sessionId: sessionState.sessionId,
            userId: sessionState.userId,
            runtimeSession: ref,
            messageId: null,
            execution: input.execution,
            turnContext: "scheduled",
            ownerSecurityVersion: ownerIdentity?.securityVersion ?? wakeMeta.wakeOwnerSecurityVersion ?? null,
            ttlMs: this.config.TOOL_CONTEXT_TTL_MS
          }
        );
        wakeToolContextId = createdCtx.toolContextId;
      }
      sessionState.toolContextRef.current = wakeToolContextId;
      const wakePolicyContext: TurnPolicyContext | null = wakeToolContextId
        ? {
            toolContextId: wakeToolContextId,
            turnContext: "scheduled",
            enforcementMode: sessionState.configBundle.runtimePolicy.policyEnforcementMode
          }
        : null;
      sessionState.policyContextRef.current = wakePolicyContext;

      // If MCP servers are configured and no tools were loaded yet, reload now that
      // the live ToolExecutionContext exists in Postgres.
      if (sessionState.mcpServerConfigs.length > 0 && sessionState.mcpTools.length === 0) {
        sessionState.mcpLoaded = false;
      }
      if (!wakeAbort.signal.aborted) {
        await this.waitForTurnSetup(this.ensureMcpCatalogLoaded(sessionState), wakeAbort.signal);
      }

      activeStorage = await PostgresDurableStorage.open({
        pool: this.stores.pool,
        tenantId: sessionState.tenantId,
        sessionId: sessionState.sessionId,
        fence,
        wakeMeta: {
          ownerSecurityVersion: ownerIdentity?.securityVersion ?? wakeMeta.wakeOwnerSecurityVersion ?? null,
          modelId
        }
      });

      const activeTurnModelCtx: ActiveTurnModelContext = {
        cogniplaneModelId: modelId,
        provider: modelSpec.provider,
        vendorModel: modelSpec.vendorModel,
        apiKey: apiKey ?? "",
        baseUrl: modelSpec.baseUrl,
        contextWindow: resolvedContextWindow ?? modelSpec.contextWindow,
        supportsImageInput: true,
        spendingMeter,
        requireExecution: requireExecutionGuard,
        requireLiveToolContext: wakeToolContextId ? requireLiveToolContextGuard : undefined
      };

      const toolSchemas = this.buildToolSchemas(sessionState, false);
      const activeTurnExtCtx: ActiveTurnExtensionContext = {
        tenantId: sessionState.tenantId,
        sessionId: sessionState.sessionId,
        allowCommandExecution: sessionState.allowCommandExecution,
        workspace: sessionState.workspace,
        stateWorkspace: sessionState.stateWorkspace,
        mcpClient: sessionState.mcpClient,
        mcpToolNames: sessionState.mcpToolNames,
        mcpToolServers: sessionState.mcpToolServers,
        mcpToolFacts: sessionState.mcpToolFacts,
        toolSchemas,
        approvals: sessionState.approvals,
        policyService: this.stores.policyService,
        policyContext: wakePolicyContext,
        toolContextId: wakeToolContextId,
        renderUiEnabled: false,
        renderUiReplyId: wakeRunId,
        renderUiCalls: [],
        policyProofs: new Map(),
        cardIds: new Map(),
        getSystemPrompt: () => sessionState.systemPrompt,
        getWorkspaceNote: () =>
          sessionState.allowCommandExecution
            ? "Command execution and a sandboxed workspace are available for this session."
            : "A virtual in-session workspace is available for reading and writing text files.",
        getSkillsPromptSection: () => sessionState.skillsPromptSection,
        requireExecution: requireExecutionGuard,
        requireLiveToolContext: wakeToolContextId ? requireLiveToolContextGuard : undefined,
        requireSpendingAllowance: spendingMeter
          ? async () => {
              spendingMeter!.assertAllowance();
            }
          : undefined,
        onFatalGuardError: (err) => {
          if (!activeTurnModelCtx.fatalError) {
            activeTurnModelCtx.fatalError = err;
          }
          wakeAbort.abort(err);
        },
        registerStepApprovalTask: async (reg) => {
          if (harness) {
            void this.deliverStepApprovalSignal(
              harness,
              sessionState.sessionId,
              reg.taskId,
              reg.stepKey,
              {
                outcome: "rejected",
                reason:
                  "This action needs approval. A background recovery run cannot ask for approval, so the action was not run."
              },
              wakeAbort.signal
            );
          }
          return {
            expiresAtMs: (this.options.now ? this.options.now() : Date.now()) + this.config.APPROVAL_REQUEST_TTL_MS
          };
        }
      };

      const registry = createRegistry();
      const extensions: Extension[] = [
        createPromptExtension(() => activeTurnExtCtx),
        createApprovalsExtension(() => activeTurnExtCtx),
        createWorkspaceExtension(() => activeTurnExtCtx, {
          allowCommandExecution: sessionState.allowCommandExecution
        }),
        createTodosExtension(() => activeTurnExtCtx),
        createMcpExtension(() => activeTurnExtCtx, sessionState.mcpTools),
        createSubagentExtension()
      ];
      for (const ext of extensions) registry.install(ext);

      const models = createMeteredModels({
        getTurnContext: () => activeTurnModelCtx,
        baseModels: this.options.models
      });

      const storageRef = activeStorage;
      let resolveWakeIdle: (() => void) | null = null;
      let resolveNothingRunnable: (() => void) | null = null;
      const enqueueWake = (wake: Wake) => {
        if (!wake.active && resolveWakeIdle) {
          const resolve = resolveWakeIdle;
          resolveWakeIdle = null;
          resolve();
        }
        if (!wake.active && resolveNothingRunnable) {
          const resolve = resolveNothingRunnable;
          resolveNothingRunnable = null;
          resolve();
        }
        // Defer clearing wake_active=false / wake_at=NULL until AFTER the
        // publication (`reconcilePublication`) commits, so a publication failure
        // or crash never drops recovered output.
        // Also ignore trailing onWake events once failure recording has begun.
        if (wakeRecordingFailure || (!wake.active && wake.at === undefined)) {
          return;
        }
        wakeChain = wakeChain
          .then(() => storageRef.setWake(wake))
          .catch((err: unknown) => {
            this.log.warn({ err, sessionId: sessionState.sessionId }, "Failed to persist wake state during durable wake");
          });
      };

      harness = await Harness.open(
        storageRef,
        {
          models,
          registry,
          identity: { attribution: null },
          settings: {
            toolExecution: "parallel",
            // No user waits on a wake, so a transient provider error sleeps durably
            // (`wake.at`) and retries instead of ending the run.
            retry: WAKE_MODEL_RETRY,
            progress: { partialIntervalMs: 100, persistWithinMs: 1000 },
            afterFailedRun: "withdraw"
          },
          ...(this.options.now ? { now: this.options.now } : {}),
          onWake: enqueueWake,
          onReport: (err) => {
            this.log.warn({ err, sessionId: sessionState.sessionId }, "Pi Durable wake harness report");
          }
        },
        BACKGROUND_CONTEXT
      );

      if (sessionState.stateWorkspace) {
        const virtualDoc = await harness.snapshot(
          CogniplaneVirtualFilesDoc,
          ROOT_CONVERSATION_ID,
          BACKGROUND_CONTEXT
        );
        const restored = deserializeVirtualFilesDoc(virtualDoc);
        sessionState.stateWorkspace.hydrate(restored);
        sessionState.stateWorkspaceHydrated = true;
      }

      const root = await harness.root(BACKGROUND_CONTEXT);
      const latestEntryIdBefore = await latestRootEntryId(root, BACKGROUND_CONTEXT);

      // A slice that hit the turn timeout continues on the next tick only when it
      // added a root entry (a model answer or a tool result). A commit alone, such
      // as a task reservation by a model call that hangs, is not progress.
      const continueAfterTimeout = async (): Promise<{ wake: Wake }> => {
        const madeProgress = (await latestRootEntryId(root, BACKGROUND_CONTEXT)) > latestEntryIdBefore;
        if (!madeProgress) throw new Error("Durable wake timed out");
        this.log.info(
          { tenantId: sessionState.tenantId, sessionId: sessionState.sessionId },
          "Pi Durable wake paused at turn timeout after making durable progress; will continue on next tick"
        );
        const progressWake = harness!.wake();
        const continueWake: Wake =
          progressWake.active || progressWake.at !== undefined ? progressWake : { active: true };
        await wakeChain;
        await storageRef.setWake(continueWake, { resetFailures: true });
        return { wake: continueWake };
      };

      // `waitForIdle` counts a task that sleeps (a model retry, a timer) as live, so
      // also stop when Pi reports that no task can run now (`wake.active` false).
      // The stored `wake.at` brings a later wake back for the sleeping task.
      const nothingRunnable = new Promise<void>((resolve) => {
        resolveNothingRunnable = resolve;
      });
      const idleWaitAbort = new AbortController();
      harness.resume();
      // Nothing can run now (for example only a sleeping task that is not due):
      // do not wait. `onWake` fires only on a change, so check the current value.
      if (!harness.wake().active) {
        resolveNothingRunnable = null;
        idleWaitAbort.abort();
      }
      const idleWait = harness
        .waitForIdle(
          withAbortSignal(AbortSignal.any([wakeAbort.signal, idleWaitAbort.signal]), BACKGROUND_CONTEXT)
        )
        .catch((err: unknown) => {
          if (!wakeAbort.signal.aborted && !idleWaitAbort.signal.aborted) throw err;
        });
      try {
        await Promise.race([idleWait, nothingRunnable]);
      } finally {
        resolveNothingRunnable = null;
        idleWaitAbort.abort();
        await idleWait.catch(() => {});
      }

      // A provider error that Pi retries durably (for example a 429) is not a wake
      // failure: the run sleeps and a later wake continues it. Pi keeps the retry
      // in the conversation that made the call. For a subagent, that is not the
      // root, so a sleeping task with a later wake time shows the retry instead.
      const throwFatalUnlessRetrying = async () => {
        const fatal = activeTurnModelCtx.fatalError;
        if (!fatal) return;
        if (!wakeAbort.signal.aborted) {
          const live = await harness!.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
          const wakeAt = harness!.wake().at;
          const subagentRetrying =
            fatal instanceof ProviderHttpError &&
            fatal.status === 429 &&
            wakeAt !== undefined &&
            wakeAt > Date.now();
          if (live?.generation?.retry || subagentRetrying) {
            activeTurnModelCtx.fatalError = undefined;
            return;
          }
        }
        throw fatal;
      };

      await throwFatalUnlessRetrying();
      if (timedOut) {
        return await continueAfterTimeout();
      }

      // Wait for any trailing open/reconcile pass or background task so `harness.wake().active`
      // settles to `false` (unless aborted or timed out).
      if (harness.wake().active && !wakeAbort.signal.aborted) {
        await new Promise<void>((resolve) => {
          const done = () => {
            wakeAbort.signal.removeEventListener("abort", done);
            resolveWakeIdle = null;
            resolve();
          };
          resolveWakeIdle = done;
          wakeAbort.signal.addEventListener("abort", done, { once: true });
          if (!harness!.wake().active) done();
        });
      }

      await throwFatalUnlessRetrying();
      if (timedOut) {
        return await continueAfterTimeout();
      }
      if (wakeAbort.signal.aborted) {
        // Worker shutdown, the lease deadline, Stop or a security change. Do not
        // publish and do not write the final wake: the stored wake stays due, so a
        // later wake publishes this output. Stop and security changes clear the
        // wake in their own transaction. Queued wake writes finish first, so a
        // sleeping task's `wake_at` is stored before the harness closes.
        await wakeChain;
        return { wake: harness.wake() };
      }

      // A run that is still live, for example a model retry that sleeps until
      // `wake.at`, publishes when it ends.
      const liveAfter = await harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
      if (!liveAfter?.run) {
        await this.reconcilePublication({
          harness,
          root,
          storage: storageRef,
          state: sessionState,
          ctx: BACKGROUND_CONTEXT
        });
      }

      const finalWake = harness.wake();
      await wakeChain;
      await storageRef.setWake(finalWake, { resetFailures: true });
      return { wake: finalWake };
    } catch (err) {
      // Stop any trailing `onWake` callbacks and drain queued wake writes BEFORE
      // recording backoff so a late write cannot race with failure/exhaustion state.
      wakeRecordingFailure = true;
      await wakeChain;
      const stoppedExternally =
        Boolean(input.signal?.aborted) || Boolean(state?.abortController.signal.aborted);
      if (!stoppedExternally || timedOut) {
        let recorded: { failureCount: number; retryAfter: Date | null; exhausted: boolean } | undefined;
        // The notice commits with the exhaustion that clears the wake.
        const failureOptions = {
          exhaustionNotice: { userId: input.userId, content: WAKE_EXHAUSTED_NOTICE }
        };
        if (activeStorage) {
          recorded = await activeStorage.recordWakeFailure(failureOptions).catch((recordErr: unknown) => {
            this.log.warn({ err: recordErr, sessionId: input.sessionId }, "Failed to record Pi Durable wake failure backoff");
            return undefined;
          });
        } else if (fence) {
          recorded = await PostgresDurableStorage.recordWakeFailureFenced(this.stores.pool, fence, failureOptions).catch(
            (recordErr: unknown) => {
              this.log.warn(
                { err: recordErr, sessionId: input.sessionId },
                "Failed to record Pi Durable wake setup failure backoff"
              );
              return undefined;
            }
          );
        } else {
          // If session refresh bound the existing runtimeId before throwing, reuse
          // that already-bound runtimeId instead of conflicting on `bindRuntime`.
          const existingSession = this.sessions.get(input.sessionId);
          const alreadyBoundRuntimeId =
            existingSession?.execution?.executionId === input.execution.executionId
              ? existingSession.runtimeId
              : null;
          if (alreadyBoundRuntimeId) {
            recorded = await PostgresDurableStorage.recordWakeFailureFenced(this.stores.pool, {
              tenantId: input.execution.tenantId,
              sessionId: input.execution.sessionId,
              userId: input.execution.userId,
              executionId: input.execution.executionId,
              ownerId: input.execution.ownerId,
              runtimeId: alreadyBoundRuntimeId
            }, failureOptions).catch((recordErr: unknown) => {
              this.log.warn(
                { err: recordErr, sessionId: input.sessionId },
                "Failed to record Pi Durable wake refresh failure backoff"
              );
              return undefined;
            });
          } else if (this.stores.executions?.bindRuntime) {
            const tempRuntimeId = `wake-backoff-${wakeRunId}`;
            recorded = await this.stores.executions
              .bindRuntime(input.execution, tempRuntimeId)
              .then(() =>
                PostgresDurableStorage.recordWakeFailureFenced(this.stores.pool!, {
                  tenantId: input.execution.tenantId,
                  sessionId: input.execution.sessionId,
                  userId: input.execution.userId,
                  executionId: input.execution.executionId,
                  ownerId: input.execution.ownerId,
                  runtimeId: tempRuntimeId
                }, failureOptions)
              )
              .catch((recordErr: unknown) => {
                this.log.warn(
                  { err: recordErr, sessionId: input.sessionId },
                  "Failed to record Pi Durable wake pre-session failure backoff"
                );
                return undefined;
              });
          }
        }
        if (recorded?.exhausted) {
          this.log.error(
            {
              err,
              tenantId: input.tenantId,
              sessionId: input.sessionId,
              userId: input.userId,
              failureCount: recorded.failureCount
            },
            "Pi Durable wake permanently exhausted after repeated failures; wake cleared"
          );
        }
      }
      throw err;
    } finally {
      endSandboxTurn();
      if (timeoutTimer) clearTimeout(timeoutTimer);
      input.signal?.removeEventListener("abort", onExternalAbort);
      if (state && onSessionAbort) {
        state.abortController.signal.removeEventListener("abort", onSessionAbort);
      }
      if (state) {
        state.toolContextRef.current = null;
        state.policyContextRef.current = null;
      }
      if (harness) {
        await harness.close(BACKGROUND_CONTEXT).catch((closeErr: unknown) => {
          this.log.warn({ err: closeErr, sessionId: input.sessionId }, "Failed to close Pi Durable wake harness");
        });
      } else if (activeStorage) {
        await activeStorage.close(BACKGROUND_CONTEXT).catch(() => {});
      }
      await withUsageFlushDeadline(finishSpending());
      this.activeTurns.delete(input.sessionId);
      if (state && this.sessions.get(state.sessionId) === state && !state.abortController.signal.aborted) {
        this.scheduleIdleTeardown(state);
      }
    }
  }

  async destroySandbox(input: ReleasedSandbox): Promise<SandboxDisposalOutcome> {
    if (!this.sandboxDisposal) {
      this.log.warn(
        { sessionId: input.sessionId, sandboxId: input.sandboxId },
        "Released sandbox not killed: E2B is not configured"
      );
      return "skipped";
    }
    return this.sandboxDisposal.destroy(input);
  }

  async close(): Promise<void> {
    await Promise.all(
      [...this.sessions.values()].map((state) =>
        this.abortSession({ tenantId: state.tenantId, sessionId: state.sessionId, userId: state.userId })
      )
    );
    this.approvalCoordinator.close();
    for (const sessionId of this.pendingWorkspaceResetNotices.keys()) {
      this.clearPendingWorkspaceResetNotice(sessionId);
    }
  }

  getHealthSnapshot(): { activeRuntimeCount: number; activeTurnCount: number } {
    return { activeRuntimeCount: this.sessions.size, activeTurnCount: this.activeTurns.size };
  }

  getRuntimeHealthDetail(tenantId: string): Array<{
    sessionId: string;
    runtimeId: string;
    healthStatus: "healthy";
    lastActiveAt: string;
    hasActiveTurn: boolean;
  }> {
    return [...this.sessions.values()]
      .filter((state) => state.tenantId === tenantId)
      .map((state) => ({
        sessionId: state.sessionId,
        runtimeId: state.runtimeId,
        healthStatus: "healthy" as const,
        lastActiveAt: state.lastActiveAt,
        hasActiveTurn: this.activeTurns.has(state.sessionId)
      }));
  }

  async invalidateTenantRuntimes(
    tenantId: string,
    opts?: { idleOnly?: boolean; workspaceResetReason?: string }
  ): Promise<string[]> {
    const targets = [...this.sessions.values()].filter(
      (state) => state.tenantId === tenantId && (!opts?.idleOnly || !this.activeTurns.has(state.sessionId))
    );
    await Promise.all(
      targets.map(async (state) => {
        await this.abortSession({ tenantId: state.tenantId, sessionId: state.sessionId, userId: state.userId });
        if (opts?.workspaceResetReason) {
          this.queuePendingWorkspaceResetNotice(state.sessionId, opts.workspaceResetReason);
        }
      })
    );
    return targets.map((state) => state.sessionId);
  }

  async invalidateRuntimesForUser(
    tenantId: string,
    userId: string,
    options?: { reason?: TurnStopReason }
  ): Promise<string[]> {
    const targets = [...this.sessions.values()].filter((s) => s.tenantId === tenantId && s.userId === userId);
    await Promise.all(
      targets.map(async (state) => {
        await this.abortSession({
          tenantId: state.tenantId,
          sessionId: state.sessionId,
          userId: state.userId,
          reason: options?.reason
        });
        this.clearPendingWorkspaceResetNotice(state.sessionId);
      })
    );
    return targets.map((state) => state.sessionId);
  }

  private queuePendingWorkspaceResetNotice(sessionId: string, message: string): void {
    this.clearPendingWorkspaceResetNotice(sessionId);
    const noticeId = `workspace-reset:config:${uuidv7()}`;
    const expiryTimer = setTimeout(() => {
      this.clearPendingWorkspaceResetNotice(sessionId, noticeId);
    }, WORKSPACE_RESET_NOTICE_TTL_MS);
    expiryTimer.unref?.();
    this.pendingWorkspaceResetNotices.set(sessionId, { noticeId, message, expiryTimer });
  }

  private clearPendingWorkspaceResetNotice(sessionId: string, noticeId?: string): void {
    const pending = this.pendingWorkspaceResetNotices.get(sessionId);
    if (!pending || (noticeId !== undefined && pending.noticeId !== noticeId)) return;
    clearTimeout(pending.expiryTimer);
    this.pendingWorkspaceResetNotices.delete(sessionId);
  }

  async invalidateRuntimesForIntegration(
    tenantId: string,
    userId: string,
    _integrationId: string
  ): Promise<string[]> {
    const owned = [...this.sessions.values()].filter((s) => s.tenantId === tenantId && s.userId === userId);
    const admittedTurns = this.stores.activeTurns.snapshot();
    for (const state of owned) {
      if (this.activeTurns.has(state.sessionId) || admittedTurns.has(state.sessionId)) {
        this.pendingIntegrationInvalidations.add(state.sessionId);
      }
    }
    const targets = owned.filter((s) => !this.pendingIntegrationInvalidations.has(s.sessionId));
    await Promise.all(
      targets.map((state) =>
        this.abortSession({ tenantId: state.tenantId, sessionId: state.sessionId, userId: state.userId })
      )
    );
    return targets.map((state) => state.sessionId);
  }

  async finishTurnAdmission(input: { tenantId: string; sessionId: string; userId: string }): Promise<void> {
    const state = this.sessions.get(input.sessionId);
    if (!state) {
      this.pendingIntegrationInvalidations.delete(input.sessionId);
      return;
    }
    if (state.tenantId !== input.tenantId || state.userId !== input.userId) throw sessionOwnershipMismatch();
    if (!this.activeTurns.has(input.sessionId) && this.pendingIntegrationInvalidations.has(input.sessionId)) {
      await this.finishIntegrationInvalidation(state);
    }
  }

  private async finishIntegrationInvalidation(state: PiSessionState): Promise<void> {
    if (this.pendingIntegrationInvalidations.delete(state.sessionId)) {
      await this.abortSession({ tenantId: state.tenantId, sessionId: state.sessionId, userId: state.userId });
    } else {
      this.scheduleIdleTeardown(state);
    }
  }

  async resolveApproval(input: {
    tenantId: string;
    approvalId: string;
    userId: string;
    decision: RuntimeApprovalDecision;
    rememberForTurn?: boolean;
  }): Promise<"resolved" | "missing" | "conflict"> {
    return this.approvalCoordinator.decide(input);
  }

  private createTurnWatchdog(turnAbort: AbortController) {
    let timedOut = false;
    let watchdogTimer: NodeJS.Timeout | null = null;
    let remainingMs = this.config.RUNTIME_TURN_TIMEOUT_MS;
    let armedAt: number | null = null;
    let pauseDepth = 0;

    const disarm = () => {
      if (watchdogTimer) {
        clearTimeout(watchdogTimer);
        if (armedAt !== null) remainingMs -= Date.now() - armedAt;
      }
      watchdogTimer = null;
      armedAt = null;
    };

    const arm = () => {
      disarm();
      if (this.config.RUNTIME_TURN_TIMEOUT_MS <= 0 || pauseDepth > 0) return;
      const fire = () => {
        timedOut = true;
        turnAbort.abort();
      };
      if (remainingMs <= 0) {
        fire();
        return;
      }
      armedAt = Date.now();
      watchdogTimer = setTimeout(fire, remainingMs);
      watchdogTimer.unref?.();
    };

    const pause = () => {
      pauseDepth++;
      if (pauseDepth === 1) disarm();
    };

    const resume = () => {
      if (pauseDepth > 0) pauseDepth--;
      if (pauseDepth === 0 && !turnAbort.signal.aborted) arm();
    };

    return { arm, disarm, pause, resume, timedOut: () => timedOut };
  }

  private waitForTurnSetup(setup: Promise<void>, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      void setup.catch(() => undefined);
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      setup.then(
        () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          reject(error);
        }
      );
    });
  }

  private async collectApprovalDecisions(input: {
    state: PiSessionState;
    approvalTurn: ApprovalTurn;
    actions: PendingApprovalAction[];
    emit: (event: BaseEvent) => void;
  }): Promise<ApprovalDecision[]> {
    const { state, approvalTurn, actions, emit } = input;
    const publish: ApprovalPublish = (notice) =>
      emit(notice.name === "approval_required" ? approvalRequiredEvent(notice.value) : runtimeNoticeEvent(notice.value));
    const refusals = new Map<number, string>();

    const decisions = await Promise.all(
      actions.map(async (action, index) => {
        const serverId = state.mcpToolServers.get(action.name);
        const server = state.configBundle.mcpServers.find((c) => c.id === serverId);
        const request: ApprovalRequest = {
          ...action,
          kind: this.classifyApprovalKind(state, action.name),
          server: server ? { id: server.id, mode: server.mode } : undefined
        };
        const durable = await this.prepareDurableWrite(state, request);
        if (durable.refusal !== undefined) {
          refusals.set(index, durable.refusal);
          return "reject" as const;
        }
        return approvalTurn.request(
          durable.durableWrite ? { ...request, durableWrite: durable.durableWrite } : request,
          publish
        );
      })
    );

    return decisions.map((decision, index) => {
      const refusal = refusals.get(index);
      if (refusal !== undefined) return { type: "reject" as const, message: refusal };
      if (decision === "approve") return { type: "approve" as const };
      return {
        type: "reject" as const,
        message:
          decision === "unavailable"
            ? "This action was blocked: its approval request could not be recorded."
            : decision === "expired"
              ? "This action was blocked because the approval request expired without an answer."
              : "User denied permission."
      };
    });
  }

  private async loadMemoryContext(
    state: PiSessionState,
    runtimePolicy: RuntimeSessionRef["runtimePolicy"]
  ): Promise<string | null> {
    const memories = await loadWorkspaceMemories(
      this.stores.memories,
      {
        tenantId: state.tenantId,
        userId: state.userId,
        enabledToolIds: runtimePolicy.enabledToolIds,
        readPolicy: { policy: this.stores.policyService, enforcementMode: runtimePolicy.policyEnforcementMode }
      },
      this.log
    );
    return buildMemoryDataContext(memories, runtimePolicy.enabledToolIds);
  }

  private async prepareDurableWrite(
    state: PiSessionState,
    request: ApprovalRequest
  ): Promise<{ durableWrite?: DurableWriteApproval; refusal?: string }> {
    if (request.server?.mode !== "managed" || !this.managedToolCatalog?.get(request.name)?.requiresUserApproval) {
      return {};
    }
    if (state.execution?.projectId) {
      return { refusal: "Nothing was saved: personal memory cannot be saved from a project chat." };
    }
    if (request.name !== MEMORY_SAVE_TOOL) {
      return { refusal: "Nothing was saved: this action does not have a durable write approval handler." };
    }
    if (!this.stores.memories) {
      return { refusal: "Nothing was saved: memory storage is not available." };
    }
    try {
      const prepared = await prepareMemorySaveApproval({
        memories: this.stores.memories,
        tenantId: state.tenantId,
        userId: state.userId,
        args: request.args
      });
      return prepared.ok ? { durableWrite: prepared.approval } : { refusal: `Nothing was saved: ${prepared.reason}` };
    } catch (err) {
      this.log.warn(
        { err, sessionId: state.sessionId, toolName: request.name },
        "Could not prepare approval for durable write; refusing"
      );
      return { refusal: "Nothing was saved: the approval request could not be prepared." };
    }
  }

  private classifyApprovalKind(state: PiSessionState, toolName: string): RuntimeApprovalKind {
    if (state.mcpToolNames.has(toolName)) return "mcp_tool";
    if (toolName === "execute") return "command_execution";
    if (toolName === "write_file" || toolName === "edit_file" || toolName === "delete") return "file_change";
    return "permissions";
  }

  private async requireRuntimeSessionAccess(input: {
    tenantId: string;
    sessionId: string;
    userId: string;
    execution?: SessionExecution;
  }): Promise<string | null> {
    const [session, membershipRole] = await Promise.all([
      this.stores.sessions.getReadable(input.tenantId, input.sessionId, input.userId),
      this.stores.tenantMembers.getActiveRole?.(input.tenantId, input.userId) ?? Promise.resolve("member")
    ]);
    if (
      !membershipRole ||
      !session ||
      session.status !== "active" ||
      session.purpose === "project_reference" ||
      (session.projectId ? input.execution?.projectId !== session.projectId : Boolean(input.execution?.projectId))
    ) {
      throw new SessionExecutionError("session_unavailable", 403);
    }
    return session.projectId;
  }

  private async requireLiveToolContext(sessionId: string, runtimeId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    const toolContextId = state?.runtimeId === runtimeId ? state.toolContextRef.current : null;
    if (!state || !toolContextId) return;
    const liveness = await this.readLiveness(state.tenantId, sessionId, toolContextId);
    if (liveness === "live") return;
    if (state.execution && !(await this.stoppedBySecurityChange(state))) {
      await this.requireCurrentExecution(state);
    }
    const reason = turnStopReasonForEndedContext(liveness);
    this.log.warn({ sessionId, toolContextId, reason }, "Tool context is no longer live; stopping turn");
    await state.activeTurnInterrupt.current?.(reason);
    throw toolAccessEndedError();
  }

  private async stoppedBySecurityChange(state: PiSessionState): Promise<boolean> {
    if (!state.execution || !this.stores.executions?.stoppedBySecurityChange) return false;
    return this.stores.executions.stoppedBySecurityChange(state.execution).catch((err: unknown) => {
      this.log.warn({ err, sessionId: state.sessionId }, "Failed to read why the execution lease stopped");
      return false;
    });
  }

  private async readLiveness(tenantId: string, sessionId: string, toolContextId: string): Promise<ToolContextLiveness> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= LIVENESS_READ_RETRY_DELAYS_MS.length; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, LIVENESS_READ_RETRY_DELAYS_MS[attempt - 1]));
      }
      try {
        return await this.stores.toolContexts.liveness(tenantId, toolContextId);
      } catch (err) {
        lastError = err;
        this.log.warn({ err, sessionId, toolContextId, attempt: attempt + 1 }, "Failed to read tool context");
      }
    }
    this.log.error({ err: lastError, sessionId, toolContextId }, "Could not check tool context; stopping turn");
    throw new ToolContextUnverifiedError();
  }

  private async endedToolContextReason(tenantId: string, toolContextId: string): Promise<TurnStopReason> {
    try {
      const liveness = await this.stores.toolContexts.liveness(tenantId, toolContextId);
      return turnStopReasonForEndedContext(liveness);
    } catch (err) {
      this.log.error({ err, toolContextId }, "Failed to read why tool context ended");
      return "tool_context_ended";
    }
  }

  private async requireCurrentExecution(state: PiSessionState): Promise<void> {
    await this.requireRuntimeSessionAccess(state);
    if (!state.execution) return;
    if (
      !(await this.stores.executions!.isCurrent(state.execution, state.runtimeId)) ||
      this.sessions.get(state.sessionId) !== state ||
      state.abortController.signal.aborted
    ) {
      throw new SessionExecutionError("execution_stopped", 403);
    }
  }

  private requireSessionState(sessionId: string): PiSessionState {
    const state = this.sessions.get(sessionId);
    if (!state) throw new Error(`No session found for ${sessionId}`);
    return state;
  }

  private clearIdleTimer(state: PiSessionState): void {
    clearIdleTimer(state);
  }

  private scheduleIdleTeardown(state: PiSessionState): void {
    scheduleIdleTeardown(state, {
      timeoutMs: this.config.RUNTIME_IDLE_TIMEOUT_MS,
      isBusy: () => state.abortController.signal.aborted || this.activeTurns.has(state.sessionId),
      deferWhile: () =>
        this.pendingSessionCreations.has(state.sessionId) || this.stores.activeTurns.snapshot().has(state.sessionId),
      onIdle: () => {
        this.log.info({ sessionId: state.sessionId, runtimeId: state.runtimeId }, "Session idle timeout; tearing down");
        return this.abortSession({ tenantId: state.tenantId, sessionId: state.sessionId, userId: state.userId });
      },
      logger: this.log,
      logContext: { sessionId: state.sessionId }
    });
  }
}

export class ToolContextUnverifiedError extends Error {
  readonly statusCode = 503;
  constructor() {
    super("This turn stopped because its tool access could not be checked. Send the message again.");
    this.name = "ToolContextUnverifiedError";
  }
}

function toolAccessEndedError(): Error {
  return Object.assign(new Error("This turn stopped because its tool access ended."), { statusCode: 403 });
}

function turnStopReasonForEndedContext(liveness: ToolContextLiveness): TurnStopReason {
  return liveness === "security_change" ? "security_change" : "tool_context_ended";
}

/** The root conversation's entry reader. */
type RootEntryReader = Pick<Awaited<ReturnType<Harness["root"]>>, "entries">;

/** Durable model retry for wakes: transient provider errors sleep and retry; others fail the run. */
const WAKE_MODEL_RETRY = { enabled: true, maxRetries: 3, baseDelayMs: 5_000, maxAgentDelayMs: 60_000 } as const;

/** Fixed text for a wake whose run failed. Provider error text stays out of messages. */
const WAKE_RUN_FAILED_NOTICE = "Background work stopped before it finished. Send a new message to continue.";

/**
 * The state that a publication starts from:
 * - a stored state;
 * - "none" (a new session): `seeded`, after the seeded history;
 * - "reset" (a session from before migration 110, or a state that is not
 *   valid): everything Pi holds now (`snap`) counts as shown and recorded.
 */
function publicationStartState(
  stored: StoredPublication,
  seeded: PublicationState,
  snap: PiPublicationSnapshot
): PublicationState {
  if (stored.kind === "state") return stored.state;
  if (stored.kind === "none") return seeded;
  return {
    lastEntryId: snap.latestEntryId,
    ...(snap.failure ? { lastFailureTaskId: snap.failure.taskId } : {}),
    usage: snap.usage
  };
}

/** Root entries that one publication transaction reads (`reconcilePublication`). */
const PUBLICATION_SCAN_ENTRIES = 2_000;
/** Publication transactions before `reconcilePublication` gives up: 100,000 entries by default. */
const MAX_PUBLICATION_ROUNDS = 50;

/** Fixed text for a session whose wake failed `MAX_WAKE_FAILURES` times. */
const WAKE_EXHAUSTED_NOTICE = "Background work stopped after repeated failures. Send a new message to continue.";

/** What Pi holds now, read before a publication (`readPiPublicationSnapshot`). */
type PiPublicationSnapshot = {
  latestEntryId: number;
  failure: { taskId: string; reason: string } | undefined;
  usage: Record<string, UsageCounters>;
};

async function latestRootEntryId(root: RootEntryReader, ctx: typeof BACKGROUND_CONTEXT): Promise<number> {
  const page = await root.entries({ order: "descending" }, 1, undefined, ctx);
  return page.items[0]?.id ?? 0;
}

export function clientSafeTurnFailureMessage(err: unknown): string {
  if (err instanceof Error && err.name === "GraphRecursionError") {
    return "The agent hit its step limit before finishing. Try splitting the request into smaller steps.";
  }
  for (let cause: unknown = err; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof ToolContextUnverifiedError) return cause.message;
    if (cause.name === "ModelRefusalError") return MODEL_REFUSAL_MESSAGE;
    if (cause instanceof ProviderHttpError) {
      if (cause.status === 401 || cause.status === 403) {
        return "The model provider rejected the configured API credentials.";
      }
      if (cause.status === 429) {
        return "The model provider rate-limited this request. Try again shortly.";
      }
      if (cause.status === 504) {
        return "The model provider timed out before responding.";
      }
      return "The model provider rejected or failed this request.";
    }
  }
  const raw = err as { statusCode?: unknown; status?: unknown } | null | undefined;
  const status = typeof raw?.statusCode === "number" ? raw.statusCode : raw?.status;
  if (typeof status === "number" && status >= 400 && status < 500 && err instanceof Error) {
    return err.message;
  }
  return "The assistant run failed.";
}

function buildRuntimeManifest(
  configBundle: CompiledConfigBundle,
  sessionId: string,
  userId: string
): RuntimeManifest {
  const { runtimePolicy, skills, mcpServers, sources } = configBundle;
  const sandboxNetworkPolicy = resolveSandboxNetworkPolicy(runtimePolicy.sandboxEgressDomains);
  return {
    manifestVersion: "1",
    manifestHash: configBundle.hash,
    configBundleHash: configBundle.hash,
    sessionId,
    userId,
    generatedAt: new Date().toISOString(),
    workspacePath: "",
    runtimePolicy: {
      id: runtimePolicy.id,
      version: runtimePolicy.version,
      hash: runtimePolicy.hash,
      approvalPolicy: typeof runtimePolicy.approvalPolicy === "string" ? runtimePolicy.approvalPolicy : "on-request",
      sandboxMode: runtimePolicy.sandboxMode,
      networkMode: sandboxNetworkPolicy.mode,
      networkPolicyHash: sandboxNetworkPolicy.hash,
      allowCommandExecution: runtimePolicy.allowCommandExecution,
      autoApproveReadOnlyTools: runtimePolicy.autoApproveReadOnlyTools,
      webSearchMode: runtimePolicy.webSearchMode,
      enabledToolIds: runtimePolicy.enabledToolIds
    },
    skills: skills.map((s) => ({
      id: s.id,
      name: s.name,
      version: s.version,
      hash: s.hash,
      revisionId: s.revisionId,
      bundleHash: s.bundleHash ?? "",
      path: "",
      sourceType: s.sourceType
    })),
    mcpServers: mcpServers.map((s) => ({
      id: s.id,
      version: s.version,
      hash: s.hash,
      mode: s.mode,
      url: s.routePath
    })),
    configSources: sources,
    config: {
      skillsPath: "n/a",
      customSkillsEnabled: skills.length > 0,
      customMcpServersEnabled: mcpServers.length > 0
    }
  };
}
