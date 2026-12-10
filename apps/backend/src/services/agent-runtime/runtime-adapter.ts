// Native zero-framework RuntimeAdapter coexisting alongside DeepAgentsRuntimeAdapter.
// Preserves all session lifecycle, execution lease, sandbox disposal, approval
// coordination, spending metering, usage flush, and AG-UI streaming contracts
// with zero LangChain, LangGraph, deepagents, or RxJS dependencies.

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
import type { FastifyBaseLogger } from "fastify";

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
import { SessionExecutionError, type SessionExecution, type SessionExecutionStore } from "../session-execution-store.js";
import type { SessionStore } from "../session-store.js";
import type { SkillBundleStorage } from "../skills/skill-bundle-storage.js";
import type { TenantMemberStore } from "../tenant-member-store.js";
import { calculateCostUsd } from "../token-cost-calculator.js";
import { approvalRequiredEvent, interruptedResult, runtimeNoticeEvent, turnStopReasonOf } from "./agui-events.js";
import type { ApprovalDecision, PendingApprovalAction } from "./approval-gate.js";
import { labelProjectHistory } from "./project-history.js";
import {
  defaultEffortForModel,
  defaultModelId,
  resolveModelConstruction
} from "./providers/model-registry.js";
import { ProviderHttpError, type NormalizedUsage } from "./providers/types.js";
import { createNativeSessionRuntime } from "./session-runtime.js";
import { SpendingMeter } from "./spending-meter.js";
import type { ThreadStore } from "./thread-types.js";
import type { NativeRuntimeFactory, NativeSessionState } from "./types.js";
import { buildSkillsLibraryFiles } from "./workspace/skills-library.js";

const PROVIDER_ID = "deep-agents";
const LIVENESS_READ_RETRY_DELAYS_MS = [100, 250];
const MODEL_REFUSAL_MESSAGE = "The model refused this request. Change the request, or select another model.";
const WORKSPACE_WRITE_TOOLS = new Set(["write_file", "edit_file", "execute"]);

export const USAGE_FLUSH_DEADLINE_MS = 5_000;
export const WORKSPACE_RESET_NOTICE_TTL_MS = 24 * 60 * 60 * 1_000;

type SavedTurnMessage = Awaited<ReturnType<MessageStore["listBySession"]>>["messages"][number];

function sessionOwnershipMismatch(): Error & { statusCode: number } {
  return Object.assign(new Error("Session ownership mismatch"), { statusCode: 403 });
}

function previousTurnWithWorkspaceWrites(earlier: readonly SavedTurnMessage[]): string | null {
  for (let i = earlier.length - 1; i >= 0; i--) {
    const message = earlier[i]!;
    if (message.role !== "assistant") continue;
    const wrote = message.toolResults.some(
      (tool) => tool.kind !== "mcp" && tool.status !== "declined" && WORKSPACE_WRITE_TOOLS.has(tool.toolName ?? "")
    );
    return wrote ? message.messageId : null;
  }
  return null;
}

function withUsageFlushDeadline(flush: Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, USAGE_FLUSH_DEADLINE_MS);
    timer.unref?.();
  });
  return Promise.race([flush, deadline]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export class NativeRuntimeAdapter implements RuntimeAdapter {
  readonly id = PROVIDER_ID;

  private readonly spending = new Map<string, SpendingMeter>();
  private readonly sessions = new Map<string, NativeSessionState>();
  private readonly activeTurns = new Set<string>();
  private readonly pendingIntegrationInvalidations = new Set<string>();
  private readonly approvalCoordinator: ApprovalCoordinator;
  private readonly sandboxDisposal: Pick<E2bSandboxDisposal, "destroy"> | null;
  private readonly pendingWorkspaceResetNotices = new Map<
    string,
    { noticeId: string; message: string; expiryTimer: NodeJS.Timeout }
  >();
  private readonly pendingSessionCreations = new Map<
    string,
    { tenantId: string; userId: string; executionId?: string; promise: Promise<RuntimeSessionRef> }
  >();

  constructor(
    private readonly config: AppConfig,
    private readonly dynamicConfig: Pick<DynamicConfigService, "compileRuntimeConfig" | "getRuntimePolicy">,
    private readonly log: FastifyBaseLogger,
    private readonly stores: {
      approvals: ApprovalStore;
      executions: Pick<SessionExecutionStore, "isCurrent" | "bindRuntime"> &
        Partial<Pick<SessionExecutionStore, "sandboxBinding" | "bindSandboxId" | "releaseSandboxId" | "stoppedBySecurityChange">>;
      conversationMessages?: Pick<MessageStore, "listBySession">;
      sessions: Pick<SessionStore, "getReadable">;
      auditEvents: AuditEventStore;
      activationTracker?: Pick<ActivationTracker, "recordMaterialization">;
      runtimeSessions?: RuntimeSessionStore;
      memories?: MemoryStore;
      policyService: Pick<PolicyService, "evaluate">;
      /** Native RLS Postgres ThreadStore. */
      threadStore?: ThreadStore;
      /** Cleans residual legacy `deep_agents.*` rows during staged coexistence. */
      purgeLegacyThread?: (tenantId: string, sessionId: string) => Promise<void>;
      messages?: Pick<MessageStore, "addTokenUsage">;
      modelSpending: Pick<ModelSpendingStore, "reserve" | "startCall" | "completeCall" | "failCall" | "finish">;
      skillBundles?: Pick<SkillBundleStorage, "materializeBundle">;
      tenantMembers: Pick<TenantMemberStore, "isUserBetaTester"> &
        Partial<Pick<TenantMemberStore, "getActiveRole">>;
      toolContexts: Pick<ToolExecutionContextStore, "extend" | "liveness">;
      activeTurns: Pick<ActiveTurnsRegistry, "keepAlive" | "snapshot">;
      sandboxDisposal?: Pick<E2bSandboxDisposal, "destroy">;
    },
    private readonly providerCredentials?: ProviderCredentials,
    private readonly runtimeFactory: NativeRuntimeFactory = createNativeSessionRuntime,
    private readonly managedToolCatalog?: Pick<ManagedToolCatalog, "listIds" | "listReadOnlyIds" | "get">
  ) {
    for (const name of ["policyService", "modelSpending", "toolContexts", "activeTurns"] as const) {
      if (!stores[name]) throw new Error(`NativeRuntimeAdapter requires ${name}.`);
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
        const skillsLibraryFiles = await buildSkillsLibraryFiles({
          skills: bundle.skills,
          bundles: this.stores.skillBundles ?? null,
          logger: this.log
        });
        const token = generateRuntimeToken(
          {
            sid: sessionId,
            tid: input.tenantId,
            uid: input.userId,
            rid: existing.runtimeId,
            exp: runtimeTokenExpiry(this.config.RUNTIME_TOKEN_TTL_MS)
          },
          runtimeTokenSecret(this.config.DATA_ENCRYPTION_SECRET)
        );
        const gatewayBase = this.config.RUNTIME_GATEWAY_BASE_URL.replace(/\/$/, "");
        const memoryLines = buildMemorySectionLines(bundle.runtimePolicy.enabledToolIds);
        await existing.runtime.refreshCapabilities({
          skillsLibraryFiles,
          allowCommandExecution: bundle.runtimePolicy.allowCommandExecution && Boolean(this.config.E2B_API_KEY),
          e2b: this.config.E2B_API_KEY
            ? {
                apiKey: this.config.E2B_API_KEY,
                templateId: this.config.E2B_TEMPLATE_ID,
                sandboxTimeoutMs: this.config.E2B_SANDBOX_TIMEOUT_MS,
                executeTimeoutMs: this.config.DEEP_AGENTS_EXECUTE_TIMEOUT_MS,
                resolveNetworkPolicy: () => this.resolveSandboxPolicy(input.tenantId, sessionId),
                networkConfirmTimeoutMs: this.config.E2B_NETWORK_CONFIRM_TIMEOUT_MS,
                networkRequestTimeoutMs: this.config.E2B_NETWORK_REQUEST_TIMEOUT_MS,
                maxFileReadBytes: this.config.ARTIFACT_MAX_UPLOAD_BYTES
              }
            : null,
          approvals: {
            ...resolveTurnApprovalSettings(bundle.runtimePolicy),
            readOnlyToolNames: this.managedToolCatalog?.listReadOnlyIds() ?? []
          },
          systemPrompt:
            [bundle.runtimePolicy.developerInstructions?.trim(), memoryLines.join("\n")].filter(Boolean).join("\n\n") ||
            null,
          mcpServers: bundle.mcpServers.map((server) => ({
            id: server.id,
            mode: server.mode,
            url: new URL(server.routePath, `${gatewayBase}/`).toString(),
            authorization: `Bearer ${token}`
          }))
        });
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

  private async buildSession(input: {
    tenantId: string;
    sessionId: string;
    userId: string;
    execution?: SessionExecution;
  }): Promise<RuntimeSessionRef> {
    const { tenantId, sessionId, userId } = input;
    const runtimeId = `deepagents-${uuidv7()}`;
    const startupTimer = createStageTimer();
    const isBetaTester = await this.stores.tenantMembers.isUserBetaTester(tenantId, userId);

    const configBundle = await startupTimer.time("compileConfigMs", () =>
      this.dynamicConfig.compileRuntimeConfig(tenantId, isBetaTester, { sessionId, userId })
    );
    const { runtimePolicy } = configBundle;

    const credentials = this.providerCredentials;
    const configuredProviders = credentials
      ? await Promise.all(
          MODEL_PROVIDERS.map(async (provider) => ((await credentials.hasKey(tenantId, provider)) ? provider : null))
        ).then((list) => list.filter((p): p is ModelProvider => p !== null))
      : [];
    if (credentials && configuredProviders.length === 0) {
      throw Object.assign(
        new Error(
          "Agent runtime requires at least one model-provider API key " +
            "(configure a provider key in organization settings or set a platform-level key)."
        ),
        { statusCode: 400 }
      );
    }
    const resolveProviderKey = (provider: ModelProvider): Promise<string | null> =>
      credentials ? credentials.resolveKey(tenantId, provider) : Promise.resolve(null);

    const runtimeToken = generateRuntimeToken(
      {
        sid: sessionId,
        tid: tenantId,
        uid: userId,
        rid: runtimeId,
        exp: runtimeTokenExpiry(this.config.RUNTIME_TOKEN_TTL_MS)
      },
      runtimeTokenSecret(this.config.DATA_ENCRYPTION_SECRET)
    );

    const memoryLines = buildMemorySectionLines(runtimePolicy.enabledToolIds);
    const skillsLibraryFiles = await startupTimer.time("skillsBuildMs", () =>
      buildSkillsLibraryFiles({
        skills: configBundle.skills,
        bundles: this.stores.skillBundles ?? null,
        logger: this.log
      })
    );
    const systemPromptParts = [
      runtimePolicy.developerInstructions?.trim() || null,
      memoryLines.length > 0 ? memoryLines.join("\n") : null
    ].filter((part): part is string => Boolean(part));
    const systemPrompt = systemPromptParts.length > 0 ? systemPromptParts.join("\n\n") : null;

    const workspacePath = path.posix.join(E2B_WORKSPACE_BASE, sessionId);
    const gatewayBase = this.config.RUNTIME_GATEWAY_BASE_URL.replace(/\/$/, "");
    const mcpServers = configBundle.mcpServers.map((server) => ({
      id: server.id,
      mode: server.mode,
      url: new URL(server.routePath, `${gatewayBase}/`).toString(),
      authorization: `Bearer ${runtimeToken}`
    }));

    const toolContextRef: { current: string | null } = { current: null };
    const policyContextRef: NativeSessionState["policyContextRef"] = { current: null };
    const managedToolFacts = Object.fromEntries(
      (this.managedToolCatalog?.listIds() ?? []).map((toolName) => {
        const entry = this.managedToolCatalog?.get(toolName);
        return [
          toolName,
          {
            readOnly: entry?.readOnly ?? false,
            category: entry?.category ?? null,
            requiresUserApproval: entry?.requiresUserApproval ?? false
          }
        ];
      })
    );

    await this.requireRuntimeSessionAccess(input);

    const runtime = this.runtimeFactory({
      ...(input.execution
        ? {
            requireExecution: async () => {
              const current = this.sessions.get(sessionId);
              if (!current || current.runtimeId !== runtimeId || !current.execution) {
                throw new SessionExecutionError("execution_stopped", 403);
              }
              await this.requireRuntimeSessionAccess(current);
              if (!(await this.stores.executions!.isCurrent(current.execution, runtimeId))) {
                if (await this.stoppedBySecurityChange(current)) {
                  this.log.warn({ sessionId, runtimeId }, "A security change stopped the execution lease; the turn stops");
                  await current.activeTurnInterrupt.current?.("security_change");
                  throw toolAccessEndedError();
                }
                throw new SessionExecutionError("execution_stopped", 403);
              }
            }
          }
        : {}),
      requireLiveToolContext: () => this.requireLiveToolContext(sessionId, runtimeId),
      tenantId,
      sessionId,
      userId,
      runtimeId,
      resolveProviderKey,
      providerBaseUrls: null,
      systemPrompt,
      skillsLibraryFiles,
      workspacePath,
      workspaceLifetime: input.execution?.projectId ? "turn" : "session",
      mcpServers,
      managedToolFacts,
      approvals: {
        ...resolveTurnApprovalSettings(runtimePolicy),
        readOnlyToolNames: this.managedToolCatalog?.listReadOnlyIds() ?? []
      },
      policyService: this.stores.policyService,
      e2b:
        this.config.E2B_API_KEY && runtimePolicy.allowCommandExecution
          ? {
              apiKey: this.config.E2B_API_KEY,
              templateId: this.config.E2B_TEMPLATE_ID,
              sandboxTimeoutMs: this.config.E2B_SANDBOX_TIMEOUT_MS,
              executeTimeoutMs: this.config.DEEP_AGENTS_EXECUTE_TIMEOUT_MS,
              resolveNetworkPolicy: () => this.resolveSandboxPolicy(tenantId, sessionId),
              networkConfirmTimeoutMs: this.config.E2B_NETWORK_CONFIRM_TIMEOUT_MS,
              networkRequestTimeoutMs: this.config.E2B_NETWORK_REQUEST_TIMEOUT_MS,
              maxFileReadBytes: this.config.ARTIFACT_MAX_UPLOAD_BYTES
            }
          : null,
      ...(input.execution &&
      !input.execution.projectId &&
      input.execution.turnContext !== "scheduled" &&
      this.stores.executions.sandboxBinding &&
      this.stores.executions.bindSandboxId &&
      this.stores.executions.releaseSandboxId
        ? {
            sandboxBinding: {
              load: async () => {
                const current = this.sessions.get(sessionId)?.execution;
                if (!current) throw new SessionExecutionError("execution_stopped", 403);
                return this.stores.executions.sandboxBinding!(current);
              },
              save: async (previousId, sandboxId, networkPolicyHash, failures) => {
                const current = this.sessions.get(sessionId)?.execution;
                if (!current) throw new SessionExecutionError("execution_stopped", 403);
                await this.stores.executions.bindSandboxId!(current, previousId, sandboxId, networkPolicyHash, failures);
              },
              release: async (sandboxId, failures) => {
                const current = this.sessions.get(sessionId)?.execution;
                if (!current) throw new SessionExecutionError("execution_stopped", 403);
                await this.stores.executions.releaseSandboxId!(current, sandboxId, failures);
              }
            }
          }
        : {}),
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
      threadStore: input.execution?.projectId ? undefined : this.stores.threadStore,
      logger: this.log
    });

    const state: NativeSessionState = {
      execution: input.execution,
      sessionId,
      tenantId,
      userId,
      runtimeId,
      lastActiveAt: new Date().toISOString(),
      configBundle,
      abortController: new AbortController(),
      threadId: sessionId,
      runtime,
      idleTimer: null,
      activeTurnInterrupt: { current: null },
      activeTurnPush: { current: null },
      activeTurnResponseId: { current: null },
      pendingTurnEvents: [],
      turnStarted: false,
      toolContextRef,
      policyContextRef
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
          runtimeVersion: "native-1",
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

    const checkpointFence = state.execution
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
    const vendorModel = resolveModelConstruction(modelId).vendorModel;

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

    const checkModelStart = async () => {
      if (state.execution) {
        await this.requireCurrentExecution(state);
      }
      if (input.toolContextId) {
        await this.requireLiveToolContext(state.sessionId, state.runtimeId);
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

      state.activeTurnInterrupt.current = async (reason) => {
        turnAbort.abort(reason);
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

      endSandboxTurn = state.runtime.beginSandboxTurn?.(turnAbort.signal) ?? endSandboxTurn;
      state.activeTurnResponseId.current = responseId;
      state.pendingTurnEvents = [];

      try {
        await this.waitForTurnSetup(Promise.resolve(state.runtime.extendSandboxTimeout?.()), turnAbort.signal);
      } catch (err) {
        this.log.warn({ err, sessionId: session.sessionId }, "Failed to extend sandbox lifetime at turn start; continuing");
      }

      await this.waitForTurnSetup(
        Promise.resolve(
          state.runtime.setApprovalSettings({
            ...resolveTurnApprovalSettings(state.configBundle.runtimePolicy, input.projectApprovalMode),
            readOnlyToolNames: this.managedToolCatalog?.listReadOnlyIds() ?? []
          })
        ),
        turnAbort.signal
      );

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
        if (firstTurnOfRuntime) lostWorkspaceTurnId = previousTurnWithWorkspaceWrites(earlier);
        if (!(await this.stores.executions!.isCurrent(state.execution, state.runtimeId))) {
          throw new SessionExecutionError("execution_stopped", 403);
        }
      }

      let memoryContext: string | null = null;
      if (!projectId && !state.execution?.projectId) {
        await this.waitForTurnSetup(
          this.loadMemoryContext(state, session.runtimePolicy).then((text) => {
            memoryContext = text;
          }),
          turnAbort.signal
        );
      }

      const userInputs = input.userInputs ?? [];
      const textInputs = userInputs.filter((entry) => entry.type === "text");
      const promptText = textInputs.length > 0 ? textInputs.map((e) => e.text).join("\n\n") : input.prompt;
      const turnImages = userInputs
        .filter((entry) => entry.type === "image")
        .map(({ name, mimeType, data }) => ({ name, mimeType, data }));

      const queue = new AsyncQueue<BaseEvent>();
      const preRunEvents: BaseEvent[] = [];
      const pendingWorkspaceReset = this.pendingWorkspaceResetNotices.get(session.sessionId);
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
      } else if (lostWorkspaceTurnId) {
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

      void (async () => {
        try {
          emitEvent({ type: EventType.RUN_STARTED, threadId: state.threadId, runId: responseId } as BaseEvent);
          await state.runtime.runTurn({
            assistantMessageId: responseId,
            modelId,
            contextWindow: input.modelContextWindow,
            effort,
            promptText,
            conversationMessages,
            projectInstructions: input.projectInstructions,
            memoryContext,
            generativeUiContext: input.generativeUiContext,
            generativeUiTransport: input.generativeUiTransport,
            turnImages,
            toolContextId: input.toolContextId ?? null,
            policyContext: state.policyContextRef.current,
            checkpointFence,
            signal: turnAbort.signal,
            spendingMeter,
            onUsage,
            onReady: async () => {
              const resources = [
                ...state.configBundle.skills
                  .filter((s) => s.instructions.trim())
                  .map((s) => ({
                    resourceType: "skill" as const,
                    resourceId: s.id,
                    metadata: { associatedToolIds: s.associatedToolIds ?? [] }
                  })),
                ...[...new Set(state.runtime.getMcpToolServers().values())].map((serverId) => ({
                  resourceType: "mcp_server" as const,
                  resourceId: serverId
                }))
              ];
              await this.stores.activationTracker?.recordMaterialization(
                { tenantId: state.tenantId, sessionId: state.sessionId, messageId: responseId },
                resources
              );
            },
            awaitDecisions: async (actions, emit) => {
              if (turnAbort.signal.aborted) {
                return actions.map(() => ({ type: "reject" as const, message: "Turn aborted." }));
              }
              if (input.turnContext === "scheduled") {
                this.log.info(
                  { sessionId: state.sessionId, toolNames: actions.map((a) => a.name) },
                  "Rejected approval-gated tool calls in a scheduled turn"
                );
                return actions.map(() => ({
                  type: "reject" as const,
                  message: "This action needs approval. A scheduled job cannot ask for approval, so the action was not run."
                }));
              }
              watchdog.pause();
              try {
                return await this.collectApprovalDecisions({
                  state,
                  approvalTurn: openedApprovalTurn,
                  actions,
                  emit
                });
              } finally {
                watchdog.resume();
              }
            },
            onApprovalRound: async (signal) => {
              if (signal?.aborted) return;
              this.stores.activeTurns.keepAlive(state.sessionId);
              if (!input.toolContextId || signal?.aborted) return;
              try {
                const extended = await this.stores.toolContexts.extend(
                  state.tenantId,
                  input.toolContextId,
                  this.config.TOOL_CONTEXT_TTL_MS
                );
                if (!extended) {
                  this.log.warn(
                    { sessionId: state.sessionId, toolContextId: input.toolContextId },
                    "Tool context ended at approval round; stopping turn"
                  );
                  const failsAtResume =
                    Boolean(state.execution) &&
                    !(await this.requireCurrentExecution(state).then(
                      () => true,
                      () => false
                    ));
                  if (!failsAtResume) {
                    turnAbort.abort(await this.endedToolContextReason(state.tenantId, input.toolContextId));
                  }
                }
              } catch (err) {
                this.log.error(
                  { err, sessionId: state.sessionId, toolContextId: input.toolContextId },
                  "Failed to extend tool context across approval round"
                );
              }
            },
            emit: emitEvent
          });
          queue.push({ type: EventType.RUN_FINISHED, threadId: state.threadId, runId: responseId } as BaseEvent);
          queue.end();
        } catch (err: unknown) {
          if (preRunEvents.length > 0 && !runStarted) {
            this.log.warn(
              { sessionId: state.sessionId, dropped: preRunEvents.length },
              "AG-UI turn ended before run started; pre-run notices not delivered"
            );
            preRunEvents.length = 0;
          }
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
      if (spendingMeter && this.spending.get(state.runtimeId) === spendingMeter) {
        this.spending.delete(state.runtimeId);
      }
      this.activeTurns.delete(session.sessionId);
      await this.finishIntegrationInvalidation(state);
    }
  }

  private async persistTurnUsage(
    state: NativeSessionState,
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
    if (!state.runtime.readFileBytes) throw new Error("No sandbox backend for file reads.");
    return state.runtime.readFileBytes(filePath);
  }

  async statRuntimeFile(sessionId: string, filePath: string): Promise<{ sizeBytes: number }> {
    const state = this.requireSessionState(sessionId);
    await this.requireCurrentExecution(state);
    if (!state.runtime.statFile) throw new Error("No sandbox backend for file stats.");
    return state.runtime.statFile(filePath);
  }

  async writeRuntimeFile(sessionId: string, filePath: string, data: Uint8Array | ArrayBuffer | string): Promise<string> {
    const state = this.requireSessionState(sessionId);
    await this.requireCurrentExecution(state);
    if (!state.runtime.writeFileBytes) throw new Error("No sandbox backend for file writes.");
    return state.runtime.writeFileBytes(filePath, data);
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

    await state.runtime.dispose().catch((err: unknown) => {
      this.log.warn({ err, sessionId: input.sessionId }, "Failed to dispose session runtime");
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
      await this.stores.threadStore?.deleteThread(input.tenantId, input.sessionId);
      await this.stores.purgeLegacyThread?.(input.tenantId, input.sessionId);
    } finally {
      this.clearPendingWorkspaceResetNotice(input.sessionId);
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

  private async finishIntegrationInvalidation(state: NativeSessionState): Promise<void> {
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

  /**
   * Ref-counted turn watchdog: tracks remaining working budget and safely pauses
   * across concurrent approval waits (including parallel subagent approvals).
   */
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
    state: NativeSessionState;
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
        const serverId = state.runtime.getMcpToolServers().get(action.name);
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
    state: NativeSessionState,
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
    state: NativeSessionState,
    request: ApprovalRequest
  ): Promise<{ durableWrite?: DurableWriteApproval; refusal?: string }> {
    if (request.server?.mode !== "managed" || !this.managedToolCatalog?.get(request.name)?.requiresUserApproval) {
      return {};
    }
    if (state.execution?.projectId) {
      return { refusal: "Nothing was saved: saved memories are not available in a project chat." };
    }
    if (!request.policyApproval) {
      return { refusal: "Nothing was saved: the approval could not be tied to this exact call. Ask again." };
    }
    if (request.name !== MEMORY_SAVE_TOOL || !this.stores.memories) {
      return { refusal: "Nothing was saved: this tool cannot show its exact value for approval." };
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

  private classifyApprovalKind(state: NativeSessionState, toolName: string): RuntimeApprovalKind {
    if (state.runtime.getMcpToolNames().has(toolName)) return "mcp_tool";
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

  private async stoppedBySecurityChange(state: NativeSessionState): Promise<boolean> {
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

  private async requireCurrentExecution(state: NativeSessionState): Promise<void> {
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

  private requireSessionState(sessionId: string): NativeSessionState {
    const state = this.sessions.get(sessionId);
    if (!state) throw new Error(`No session found for ${sessionId}`);
    return state;
  }

  private clearIdleTimer(state: NativeSessionState): void {
    clearIdleTimer(state);
  }

  private scheduleIdleTeardown(state: NativeSessionState): void {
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
  configBundle: NativeSessionState["configBundle"],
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
