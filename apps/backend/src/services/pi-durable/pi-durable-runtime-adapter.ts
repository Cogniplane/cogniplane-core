// Pi Durable RuntimeAdapter implementing Cogniplane's full RuntimeAdapter
// contract over @earendil-works/pi-durable + @earendil-works/pi-ai.
//
// Preserves all Cogniplane security, tenant-isolation, RLS, WriteFence,
// step-atomic approval, Policy Center single-use proof, SpendingMeter, usage
// flush, sandbox disposal, and AG-UI streaming contracts with zero LangChain,
// LangGraph, or deepagents dependencies.

import path from "node:path";

import { EventType, type BaseEvent } from "@ag-ui/client";
import {
  MODEL_PROVIDERS,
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
import type { MessageStore, TokenUsageRecord } from "../message-store.js";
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
import { AguiTurnEmitter } from "./agui-emitter.js";
import { approvalRequiredEvent, interruptedResult, runtimeNoticeEvent, turnStopReasonOf } from "./agui-events.js";
import type {
  ApprovalDecision,
  ApprovalSettings,
  McpToolFacts,
  PendingApprovalAction,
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
import { RESERVED_BUILTIN_TOOL_NAMES } from "./tools.js";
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
const APPROVAL_SIBLING_DECLINED_MESSAGE =
  "This action did not run: another action in the same step was not approved.";

export const USAGE_FLUSH_DEADLINE_MS = 5_000;
export const WORKSPACE_RESET_NOTICE_TTL_MS = 24 * 60 * 60 * 1_000;

type SavedTurnMessage = Awaited<ReturnType<MessageStore["listBySession"]>>["messages"][number];
type CompiledConfigBundle = Awaited<ReturnType<DynamicConfigService["compileRuntimeConfig"]>>;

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
  workspaceLifetime: "session" | "turn";
  e2bWorkspace: E2bWorkspace | null;
  stateWorkspace: StateWorkspace | null;
  stateWorkspaceHydrated: boolean;
  skillsLibraryFiles: SkillsLibraryFiles;
  skillsPromptSection: string | null;
  workspace: CompositeWorkspace;
  mcpServerConfigs: Array<GatewayMcpServer & { mode: "managed" | "proxy" }>;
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
};

type StepApprovalState = {
  stepKey: string;
  conversationId: StepApprovalRegistration["conversationId"];
  assistantEntryId: EntryId;
  isRoot: boolean;
  tasks: Map<TaskId, string>;
  signaledTasks: Set<TaskId>;
  resolved: boolean;
  approved: boolean;
  rejectionReasonByCallId: Map<string, string>;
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
  messages?: Pick<MessageStore, "addTokenUsage">;
  modelSpending: Pick<ModelSpendingStore, "reserve" | "startCall" | "completeCall" | "failCall" | "finish">;
  skillBundles?: Pick<SkillBundleStorage, "materializeBundle">;
  tenantMembers: Pick<TenantMemberStore, "isUserBetaTester"> &
    Partial<Pick<TenantMemberStore, "getActiveRole">>;
  toolContexts: Pick<ToolExecutionContextStore, "extend" | "liveness">;
  activeTurns: Pick<ActiveTurnsRegistry, "keepAlive" | "snapshot">;
  sandboxDisposal?: Pick<E2bSandboxDisposal, "destroy">;
  /** Optional legacy checkpointer cleanup hook during transition. */
  purgeLegacyThread?: (tenantId: string, sessionId: string) => Promise<void>;
};

export type PiDurableRuntimeOptions = {
  /** Injectable pi-ai Models instance (e.g. fauxProvider) for deterministic tests. */
  models?: Models;
  /** Injectable fetch implementation for GatewayMcpClient tests. */
  fetchFn?: typeof fetch;
  /** Optional custom clock for Pi Durable Harness (defaults to Date.now). */
  now?: () => number;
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
  private readonly spending = new Map<string, SpendingMeter>();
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

  private async createOrRefreshSession(input: {
    tenantId: string;
    sessionId: string;
    userId: string;
    execution?: SessionExecution;
  }): Promise<RuntimeSessionRef> {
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
      if (this.activeTurns.has(sessionId)) throw new SessionBusyError(sessionId);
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
        return this.buildSession(input);
      }
      if (previous && !previous.abortController.signal.aborted) {
        if (previous.userId !== input.userId) throw sessionOwnershipMismatch();
        await this.stores.executions.bindRuntime(input.execution, previous.runtimeId);
        previous.execution = input.execution;
      }
    }

    const existing = this.sessions.get(sessionId);
    if (existing && !existing.abortController.signal.aborted) {
      if (existing.tenantId !== input.tenantId || existing.userId !== input.userId) {
        throw sessionOwnershipMismatch();
      }
      if (this.activeTurns.has(sessionId)) throw new SessionBusyError(sessionId);
      const beta = await this.stores.tenantMembers.isUserBetaTester(input.tenantId, input.userId);
      const bundle = await this.dynamicConfig.compileRuntimeConfig(input.tenantId, beta, {
        sessionId,
        userId: input.userId
      });
      if (bundle.hash !== existing.configBundle.hash) {
        await this.refreshSessionCapabilities(existing, bundle);
        existing.configBundle = bundle;
      }
      return {
        sessionId,
        runtimeId: existing.runtimeId,
        runtimePolicy: existing.configBundle.runtimePolicy,
        mcpServerSources: existing.configBundle.sources.mcpServers,
        integrationAccounts: existing.configBundle.sources.integrationAccounts ?? {}
      };
    }

    return this.buildSession(input);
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
    execution?: SessionExecution
  ): E2bWorkspaceOptions | null {
    if (!this.config.E2B_API_KEY) return null;
    const sandboxBinding =
      execution &&
      !execution.projectId &&
      execution.turnContext !== "scheduled" &&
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
    const token = generateRuntimeToken(
      {
        sid: state.sessionId,
        tid: state.tenantId,
        uid: state.userId,
        rid: state.runtimeId,
        exp: runtimeTokenExpiry(this.config.RUNTIME_TOKEN_TTL_MS)
      },
      runtimeTokenSecret(this.config.DATA_ENCRYPTION_SECRET)
    );
    const gatewayBase = this.config.RUNTIME_GATEWAY_BASE_URL.replace(/\/$/, "");
    const mcpServers = bundle.mcpServers.map((server) => ({
      id: server.id,
      mode: server.mode,
      url: new URL(server.routePath, `${gatewayBase}/`).toString(),
      authorization: `Bearer ${token}`
    }));

    await state.mcpClient?.close();
    state.mcpClient = null;
    state.mcpTools = [];
    state.mcpToolNames = new Set();
    state.mcpToolServers = new Map();
    state.mcpToolFacts = new Map();
    state.mcpServerConfigs = mcpServers;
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

  private async buildSession(input: {
    tenantId: string;
    sessionId: string;
    userId: string;
    execution?: SessionExecution;
  }): Promise<RuntimeSessionRef> {
    const startupTimer = createStageTimer();
    const { tenantId, sessionId, userId } = input;
    const runtimeId = uuidv7();
    const isBeta = await this.stores.tenantMembers.isUserBetaTester(tenantId, userId);
    const configBundle = await startupTimer.time("compile_config_ms", () =>
      this.dynamicConfig.compileRuntimeConfig(tenantId, isBeta, { sessionId, userId })
    );

    const { runtimePolicy } = configBundle;
    const workspacePath = path.posix.join(E2B_WORKSPACE_BASE, sessionId);
    const workspaceLifetime: "session" | "turn" = input.execution?.projectId ? "turn" : "session";
    const allowCommandExecution = runtimePolicy.allowCommandExecution && Boolean(this.config.E2B_API_KEY);

    const skillsLibraryFiles = await startupTimer.time("materialize_skills_ms", () =>
      buildSkillsLibraryFiles({
        skills: configBundle.skills,
        bundles: this.stores.skillBundles ?? null,
        logger: this.log
      })
    );

    const token = generateRuntimeToken(
      {
        sid: sessionId,
        tid: tenantId,
        uid: userId,
        rid: runtimeId,
        exp: runtimeTokenExpiry(this.config.RUNTIME_TOKEN_TTL_MS)
      },
      runtimeTokenSecret(this.config.DATA_ENCRYPTION_SECRET)
    );
    const gatewayBase = this.config.RUNTIME_GATEWAY_BASE_URL.replace(/\/$/, "");
    const mcpServers = configBundle.mcpServers.map((server) => ({
      id: server.id,
      mode: server.mode,
      url: new URL(server.routePath, `${gatewayBase}/`).toString(),
      authorization: `Bearer ${token}`
    }));

    const e2bOptions = allowCommandExecution
      ? this.buildE2bOptions(tenantId, sessionId, runtimeId, input.execution)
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
      workspaceLifetime,
      e2bWorkspace,
      stateWorkspace,
      stateWorkspaceHydrated: false,
      skillsLibraryFiles,
      skillsPromptSection,
      workspace,
      mcpServerConfigs: mcpServers,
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
      fallbackMemoryStorage: !this.stores.pool && !input.execution?.projectId ? new ReusableMemoryStorage() : null
    };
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
    const usageTotals: TokenUsageRecord = {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0
    };
    const usageCost: { usd: number | null } = { usd: 0 };
    let usageFlush: Promise<void> | null = null;
    const flushUsage = (): Promise<void> => {
      usageFlush ??= withUsageFlushDeadline(
        Promise.all([
          finishSpending(),
          this.persistTurnUsage(state, responseId, usageTotals, vendorModel, usageCost.usd)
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
      this.spending.delete(state.runtimeId);
      if (reservation) {
        spendingMeter = new SpendingMeter(
          this.stores.modelSpending,
          reservation,
          vendorModel,
          turnAbort.signal,
          state.execution || input.toolContextId ? checkModelStart : undefined
        );
        this.spending.set(state.runtimeId, spendingMeter);
      }

      if (state.e2bWorkspace) {
        endSandboxTurn = state.e2bWorkspace.beginTurn(turnAbort.signal);
        try {
          await this.waitForTurnSetup(state.e2bWorkspace.extendTimeout(), turnAbort.signal);
        } catch (err) {
          this.log.warn({ err, sessionId: session.sessionId }, "Failed to extend sandbox lifetime at turn start; continuing");
        }
      }
      state.activeTurnResponseId.current = responseId;
      state.pendingTurnEvents = [];

      state.approvals = {
        ...resolveTurnApprovalSettings(state.configBundle.runtimePolicy, input.projectApprovalMode),
        readOnlyToolNames: this.managedToolCatalog?.listReadOnlyIds() ?? []
      };

      if (input.onBeforeTurn) {
        await this.waitForTurnSetup(input.onBeforeTurn(turnAbort.signal), turnAbort.signal);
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
      const emitEvent = (ev: BaseEvent) => {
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

      const apiKey = await this.resolveProviderApiKey(state.tenantId, modelSpec.provider);

      void (async () => {
        let harness: Harness | null = null;
        let observation: Observation<ConversationView> | null = null;
        let bridge: PiLiveToAguiBridge | null = null;
        let wakeChain: Promise<void> = Promise.resolve();
        let enqueueWake: ((wake: Wake) => void) | undefined;
        try {
          emitEvent({ type: EventType.RUN_STARTED, threadId: state.threadId, runId: responseId } as BaseEvent);
          if (turnAbort.signal.aborted) {
            throw turnAbort.signal.reason ?? new Error("Turn aborted");
          }

          await this.recordTurnMaterialization(state, responseId);

          const isProjectSession = Boolean(state.execution?.projectId);
          let storage: Storage;
          let pgStorage: PostgresDurableStorage | null = null;
          if (!isProjectSession && this.stores.pool && checkpointFence) {
            pgStorage = await PostgresDurableStorage.open({
              pool: this.stores.pool,
              tenantId: state.tenantId,
              sessionId: state.sessionId,
              fence: checkpointFence
            });
            storage = pgStorage;
          } else if (!isProjectSession && state.fallbackMemoryStorage) {
            storage = state.fallbackMemoryStorage;
          } else {
            storage = new MemoryStorage();
          }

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
          ): Promise<void> => {
            try {
              await activeHarness.signal(taskId, StepApprovalSignal, stepKey, value, BACKGROUND_CONTEXT);
            } catch (err) {
              this.log.debug({ err, sessionId: state.sessionId, taskId, stepKey }, "Skipped step approval signal");
            }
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
                  rejectionReasonByCallId: new Map(),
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
                    // Store single-use Policy Center proofs strictly in memory for the approved calls.
                    for (const entry of reg.pendingEntries) {
                      if (entry.action.policyApproval) {
                        activeTurnExtCtx.policyProofs.set(
                          `${reg.conversationId}:${entry.modelCallId}`,
                          entry.action.policyApproval
                        );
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
                        capturedStep.rejectionReasonByCallId.set(entry.modelCallId, msg);
                        firstReason ??= msg;
                      }
                    });
                    if (reg.isRoot) {
                      const allStepCallIds =
                        stepCallIdsByStepKey.get(reg.stepKey) ??
                        reg.pendingEntries.map((e) => e.modelCallId);
                      for (const callId of allStepCallIds) {
                        const sid = cardIds.get(`${reg.assistantEntryId}:${callId}`);
                        if (sid) declinedServerCallIds.add(sid);
                      }
                      for (const entry of reg.pendingEntries) {
                        declinedServerCallIds.add(entry.serverCallId);
                      }
                    }
                    capturedStep.defaultRejectionReason =
                      firstReason && reg.pendingEntries.length === 1
                        ? firstReason
                        : APPROVAL_SIBLING_DECLINED_MESSAGE;
                  }

                  if (!harness) return;
                  for (const [taskId, callId] of capturedStep.tasks) {
                    if (capturedStep.signaledTasks.has(taskId)) continue;
                    capturedStep.signaledTasks.add(taskId);
                    const value: StepApprovalSignalValue = capturedStep.approved
                      ? { outcome: "approved" }
                      : {
                          outcome: "rejected",
                          reason:
                            capturedStep.rejectionReasonByCallId.get(callId) ??
                            capturedStep.defaultRejectionReason
                        };
                    await signalTask(harness, taskId, capturedStep.stepKey, value);
                  }
                })();
              }

              stepState.tasks.set(reg.taskId, reg.callId);

              // If the approval round already resolved before this sibling parked, signal it right away.
              if (stepState.resolved && harness && !stepState.signaledTasks.has(reg.taskId)) {
                stepState.signaledTasks.add(reg.taskId);
                const value: StepApprovalSignalValue = stepState.approved
                  ? { outcome: "approved" }
                  : {
                      outcome: "rejected",
                      reason:
                        stepState.rejectionReasonByCallId.get(reg.callId) ??
                        stepState.defaultRejectionReason
                    };
                void signalTask(harness, reg.taskId, stepState.stepKey, value);
              }

              return { expiresAtMs: stepState.expiresAtMs };
            }
          };

          const registry = createRegistry();
          const extensions: Extension[] = [
            createPromptExtension(() => activeTurnExtCtx),
            createApprovalsExtension(() => activeTurnExtCtx),
            createWorkspaceExtension(() => activeTurnExtCtx, {
              allowCommandExecution: state.allowCommandExecution
            }),
            createTodosExtension(() => activeTurnExtCtx),
            createMcpExtension(() => activeTurnExtCtx, state.mcpTools),
            createSubagentExtension()
          ];
          if (renderUiEnabled) {
            extensions.push(createRenderUiExtension(() => activeTurnExtCtx));
          }
          for (const ext of extensions) {
            registry.install(ext);
          }

          const models = createMeteredModels({
            getTurnContext: () => activeTurnModelCtx,
            baseModels: this.options.models
          });

          enqueueWake = pgStorage
            ? (wake: Wake) => {
                const targetStorage = pgStorage!;
                wakeChain = wakeChain
                  .then(() => targetStorage.setWake(wake))
                  .catch((err: unknown) => {
                    this.log.warn({ err, sessionId: state.sessionId }, "Failed to persist Pi Durable wake state");
                  });
              }
            : undefined;
          const onWake = enqueueWake;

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

          const activeHarness = harness;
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
              if (restored.size > 0) {
                state.stateWorkspace.hydrate(restored);
              }
              state.stateWorkspaceHydrated = true;
            }
            const preTurnMutations = state.stateWorkspace.drainMutations();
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
            }
          }

          // Seed ephemeral MemoryStorage with author-labeled project history.
          if (isProjectSession && conversationMessages.length > 0) {
            const nowTs = this.options.now ? this.options.now() : Date.now();
            for (const msg of conversationMessages) {
              if (msg.role === "user") {
                const userMsg: UserMessage = {
                  role: "user",
                  content: msg.content,
                  timestamp: nowTs
                };
                const sub = await root.submit(
                  {
                    type: "write",
                    entry: { kind: UserEntry.kind, model: [userMsg] }
                  },
                  BACKGROUND_CONTEXT
                );
                await sub.wait(BACKGROUND_CONTEXT);
              } else {
                const assistantMsg: AssistantMessage = {
                  role: "assistant",
                  content: [{ type: "text", text: msg.content }],
                  api: "openai-responses",
                  provider: modelSpec.provider,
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
                const sub = await root.submit(
                  {
                    type: "write",
                    entry: { kind: AssistantEntry.kind, model: [assistantMsg] }
                  },
                  BACKGROUND_CONTEXT
                );
                await sub.wait(BACKGROUND_CONTEXT);
              }
            }
          }

          // Configure root conversation model, effort, extensions, and turn limit.
          await root.configure(
            {
              model: { provider: modelSpec.provider, modelId: vendorModel },
              thinkingLevel: mapEffortToThinkingLevel(effort),
              extensions,
              maxTurns: ROOT_MAX_TURNS
            },
            BACKGROUND_CONTEXT
          );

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
            turnAbort.signal.addEventListener("abort", () => void triggerRootAbort(), { once: true });
          }

          try {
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
          } finally {
            if (turnAbort.signal.aborted) {
              await withUsageFlushDeadline(triggerRootAbort(), 2_000);
            }
          }

          if (activeTurnModelCtx.fatalError) {
            throw activeTurnModelCtx.fatalError;
          }

          bridge.finish({ finishUi: true, settleUnsettledCards: true });
          queue.push({ type: EventType.RUN_FINISHED, threadId: state.threadId, runId: responseId } as BaseEvent);
          queue.end();
        } catch (rawErr: unknown) {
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
          abortActiveHarness = null;
          observation?.detach();
          if (harness && enqueueWake) {
            try {
              enqueueWake(harness.wake());
            } catch {
              // Harness may already be unusable on fatal storage error.
            }
          }
          await wakeChain;
          if (harness) {
            await harness.close(BACKGROUND_CONTEXT).catch((closeErr: unknown) => {
              this.log.warn({ err: closeErr, sessionId: state.sessionId }, "Failed to close Pi Durable harness");
            });
          }
        }
      })();

      for await (const event of queue) {
        if (event.type === EventType.RUN_FINISHED || event.type === EventType.RUN_ERROR) {
          await flushUsage();
        }
        yield event;
      }
    } finally {
      endSandboxTurn();
      watchdog.disarm();
      const wasAborted = turnAbort.signal.aborted;
      turnAbort.abort();
      if (wasAborted) approvalTurn?.cancelAndExpire("turn_interrupted");
      else approvalTurn?.cancelLocal();
      state.abortController.signal.removeEventListener("abort", onSessionAbort);
      input.cancelSignal?.removeEventListener("abort", onAdmissionAbort);
      state.activeTurnInterrupt.current = null;
      state.activeTurnPush.current = null;
      state.activeTurnResponseId.current = null;
      state.pendingTurnEvents = [];
      state.toolContextRef.current = null;
      state.policyContextRef.current = null;
      await flushUsage();
      if (this.spending.get(state.runtimeId) === spendingMeter) {
        this.spending.delete(state.runtimeId);
      }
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
      const fromStore = await this.providerCredentials.resolveKey(tenantId, provider).catch(() => null);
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

  private async persistTurnUsage(
    state: PiSessionState,
    responseId: string,
    usage: TokenUsageRecord,
    modelName: string | null,
    costUsd: number | null
  ): Promise<void> {
    if (!this.stores.messages || usage.totalTokens === 0) return;
    try {
      await this.stores.messages.addTokenUsage(state.tenantId, responseId, state.userId, usage, modelName, costUsd);
    } catch (err) {
      this.log.warn({ err, sessionId: state.sessionId, responseId }, "Failed to persist token usage");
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
    if (!state.stateWorkspace || state.stateWorkspaceHydrated || state.execution?.projectId) return;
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
      const tempHarness = await Harness.open(
        storage,
        {
          models: createMeteredModels({ getTurnContext: () => null, baseModels: this.options.models }),
          registry: tempRegistry,
          identity: { attribution: null }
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
        if (restored.size > 0) {
          state.stateWorkspace.hydrate(restored);
        }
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
      this.spending.delete(state.runtimeId);
    }
  }

  async purgeSessionData(input: { tenantId: string; sessionId: string; userId: string }): Promise<void> {
    try {
      if (this.stores.pool) {
        await PostgresDurableStorage.purgeSession(this.stores.pool, input.tenantId, input.sessionId);
      }
      await this.stores.purgeLegacyThread?.(input.tenantId, input.sessionId);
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
    if (this.activeTurns.has(input.sessionId)) {
      throw new SessionBusyError(input.sessionId);
    }

    const ref = await this.createSession({
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      userId: input.userId,
      execution: input.execution
    });
    const state = this.requireSessionState(ref.sessionId);
    if (state.runtimeId !== ref.runtimeId || state.abortController.signal.aborted) {
      throw new SessionExecutionError("execution_stopped", 403);
    }

    const fence: CheckpointWriteFence = {
      tenantId: input.execution.tenantId,
      sessionId: input.execution.sessionId,
      userId: input.execution.userId,
      executionId: input.execution.executionId,
      ownerId: input.execution.ownerId,
      runtimeId: state.runtimeId
    };

    const wakeAbort = new AbortController();
    const onExternalAbort = () => wakeAbort.abort(input.signal?.reason);
    const onSessionAbort = () => wakeAbort.abort(state.abortController.signal.reason);
    if (input.signal?.aborted) wakeAbort.abort(input.signal.reason);
    else input.signal?.addEventListener("abort", onExternalAbort, { once: true });
    if (state.abortController.signal.aborted) wakeAbort.abort(state.abortController.signal.reason);
    else state.abortController.signal.addEventListener("abort", onSessionAbort, { once: true });

    const timeoutMs = input.timeoutMs ?? this.config.RUNTIME_TURN_TIMEOUT_MS;
    let timeoutTimer: NodeJS.Timeout | null = null;
    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => wakeAbort.abort(new Error("Durable wake timed out")), timeoutMs);
      timeoutTimer.unref?.();
    }

    const modelId = input.model ?? defaultModelId();
    const modelSpec = resolveModelConstruction(modelId);
    const apiKey = await this.resolveProviderApiKey(state.tenantId, modelSpec.provider);
    const requireExecutionGuard = async (): Promise<void> => {
      await this.requireCurrentExecution(state);
    };

    this.activeTurns.add(state.sessionId);
    let harness: Harness | null = null;
    try {
      const pgStorage = await PostgresDurableStorage.open({
        pool: this.stores.pool,
        tenantId: state.tenantId,
        sessionId: state.sessionId,
        fence
      });

      const activeTurnModelCtx: ActiveTurnModelContext = {
        cogniplaneModelId: modelId,
        provider: modelSpec.provider,
        vendorModel: modelSpec.vendorModel,
        apiKey: apiKey ?? "",
        baseUrl: modelSpec.baseUrl,
        contextWindow: modelSpec.contextWindow,
        supportsImageInput: true,
        requireExecution: requireExecutionGuard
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
        approvals: state.approvals,
        policyService: this.stores.policyService,
        policyContext: null,
        toolContextId: null,
        renderUiEnabled: false,
        renderUiReplyId: uuidv7(),
        renderUiCalls: [],
        policyProofs: new Map(),
        cardIds: new Map(),
        getSystemPrompt: () => state.systemPrompt,
        getWorkspaceNote: () =>
          state.allowCommandExecution
            ? "Command execution and a sandboxed workspace are available for this session."
            : "A virtual in-session workspace is available for reading and writing text files.",
        getSkillsPromptSection: () => state.skillsPromptSection,
        requireExecution: requireExecutionGuard,
        registerStepApprovalTask: async () => ({
          expiresAtMs: (this.options.now ? this.options.now() : Date.now()) + this.config.APPROVAL_REQUEST_TTL_MS
        })
      };

      const registry = createRegistry();
      const extensions: Extension[] = [
        createPromptExtension(() => activeTurnExtCtx),
        createApprovalsExtension(() => activeTurnExtCtx),
        createWorkspaceExtension(() => activeTurnExtCtx, {
          allowCommandExecution: state.allowCommandExecution
        }),
        createTodosExtension(() => activeTurnExtCtx),
        createMcpExtension(() => activeTurnExtCtx, state.mcpTools),
        createSubagentExtension()
      ];
      for (const ext of extensions) registry.install(ext);

      const models = createMeteredModels({
        getTurnContext: () => activeTurnModelCtx,
        baseModels: this.options.models
      });

      const activeStorage = pgStorage;
      let wakeChain: Promise<void> = Promise.resolve();
      let resolveWakeIdle: (() => void) | null = null;
      const enqueueWake = (wake: Wake) => {
        if (!wake.active && resolveWakeIdle) {
          const resolve = resolveWakeIdle;
          resolveWakeIdle = null;
          resolve();
        }
        wakeChain = wakeChain
          .then(() => activeStorage.setWake(wake))
          .catch((err: unknown) => {
            this.log.warn({ err, sessionId: state.sessionId }, "Failed to persist wake state during durable wake");
          });
      };

      harness = await Harness.open(
        activeStorage,
        {
          models,
          registry,
          identity: { attribution: null },
          settings: {
            toolExecution: "parallel",
            retry: { enabled: false },
            progress: { partialIntervalMs: 100, persistWithinMs: 1000 },
            afterFailedRun: "withdraw"
          },
          ...(this.options.now ? { now: this.options.now } : {}),
          onWake: enqueueWake,
          onReport: (err) => {
            this.log.warn({ err, sessionId: state.sessionId }, "Pi Durable wake harness report");
          }
        },
        BACKGROUND_CONTEXT
      );

      if (state.stateWorkspace && !state.stateWorkspaceHydrated) {
        const virtualDoc = await harness.snapshot(
          CogniplaneVirtualFilesDoc,
          ROOT_CONVERSATION_ID,
          BACKGROUND_CONTEXT
        );
        const restored = deserializeVirtualFilesDoc(virtualDoc);
        if (restored.size > 0) state.stateWorkspace.hydrate(restored);
        state.stateWorkspaceHydrated = true;
      }

      harness.resume();
      await harness.waitForIdle(withAbortSignal(wakeAbort.signal, BACKGROUND_CONTEXT)).catch((err: unknown) => {
        if (!wakeAbort.signal.aborted) throw err;
      });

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

      const finalWake = harness.wake();
      enqueueWake(finalWake);
      await wakeChain;
      return { wake: finalWake };
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      input.signal?.removeEventListener("abort", onExternalAbort);
      state.abortController.signal.removeEventListener("abort", onSessionAbort);
      if (harness) {
        await harness.close(BACKGROUND_CONTEXT).catch((err: unknown) => {
          this.log.warn({ err, sessionId: state.sessionId }, "Failed to close Pi Durable wake harness");
        });
      }
      this.activeTurns.delete(state.sessionId);
      if (this.sessions.get(state.sessionId) === state && !state.abortController.signal.aborted) {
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

// Keep unused MODEL_PROVIDERS reference clean if needed by callers.
export const PI_DURABLE_SUPPORTED_PROVIDERS = MODEL_PROVIDERS;
