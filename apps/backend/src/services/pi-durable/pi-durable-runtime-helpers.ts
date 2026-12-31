import type { BaseEvent } from "@ag-ui/core";
import type { TurnStopReason } from "@cogniplane/shared-types";
import type { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
  MemoryStorage,
  SessionFailed,
  type EntryId,
  type Extension,
  type Harness,
  type TaskId,
  type Wake
} from "@earendil-works/pi-durable";
import type { Pool } from "pg";

import type { RuntimeManifest } from "../../domain/runtime-manifest.js";
import type { RuntimeUserInput } from "../../runtime-contracts.js";
import type { ActivationTracker } from "../activation-tracker.js";
import type { ActiveTurnsRegistry } from "../active-turns-registry.js";
import type { AuditEventStore } from "../audit-event-store.js";
import type { ApprovalStore } from "../auth/approval-store.js";
import type { ToolContextLiveness, ToolExecutionContextStore } from "../auth/tool-execution-context-store.js";
import type { DynamicConfigService } from "../dynamic-config-service.js";
import type { MemoryStore } from "../memory-store.js";
import type { MessageStore } from "../message-store.js";
import type { ModelSpendingStore } from "../model-spending-store.js";
import type { PolicyService } from "../policy/policy-service.js";
import type { E2bSandboxDisposal } from "../runtime/e2b-sandbox-disposal.js";
import type { RuntimeSessionStore } from "../runtime/runtime-session-store.js";
import { resolveSandboxNetworkPolicy } from "../runtime/sandbox-network-policy.js";
import type { SessionExecution, SessionExecutionStore } from "../session-execution-store.js";
import type { SessionStore } from "../session-store.js";
import type { SkillBundleStorage } from "../skills/skill-bundle-storage.js";
import type { TenantMemberStore } from "../tenant-member-store.js";
import type {
  ApprovalSettings,
  McpToolFacts,
  PolicyApprovalProof,
  TurnPolicyContext
} from "./approval-gate.js";
import type {
  GatewayMcpClient,
  GatewayMcpServer,
  GatewayMcpToolDescriptor
} from "./gateway-mcp-client.js";
import type { ActiveTurnModelContext } from "./metered-models.js";
import type { ActiveTurnExtensionContext, StepApprovalRegistration } from "./pi-extensions.js";
import type { PostgresDurableStorage } from "./postgres-durable-storage.js";
import type { PublicationState, StoredPublication, UsageCounters } from "./publication.js";
import { ProviderHttpError, type TurnImage } from "./runtime-types.js";
import type { CompositeWorkspace } from "./workspace/composite-workspace.js";
import type { E2bWorkspace } from "./workspace/e2b-workspace.js";
import type { SkillsLibraryFiles } from "./workspace/skills-library.js";
import type { StateWorkspace } from "./workspace/state-workspace.js";

export const PROVIDER_ID = "pi-durable";
export const LIVENESS_READ_RETRY_DELAYS_MS = [100, 250];
export const MODEL_REFUSAL_MESSAGE = "The model refused this request. Change the request, or select another model.";
export const WORKSPACE_WRITE_TOOLS = new Set(["write_file", "edit_file", "execute"]);
export const ROOT_MAX_TURNS = 100;
export const MAX_CUTOVER_SEED_MESSAGES = 200;
export const APPROVAL_SIBLING_DECLINED_MESSAGE =
  "This action did not run: another action in the same step was not approved.";

export const USAGE_FLUSH_DEADLINE_MS = 5_000;
export const WORKSPACE_RESET_NOTICE_TTL_MS = 24 * 60 * 60 * 1_000;

/** Durable model retry for wakes: transient provider errors sleep and retry; others fail the run. */
export const WAKE_MODEL_RETRY = { enabled: true, maxRetries: 3, baseDelayMs: 5_000, maxAgentDelayMs: 60_000 } as const;
/** Fixed text for a wake whose run failed. Provider error text stays out of messages. */
export const WAKE_RUN_FAILED_NOTICE = "Background work stopped before it finished. Send a new message to continue.";
/** Root entries that one publication transaction reads (`reconcilePublication`). */
export const PUBLICATION_SCAN_ENTRIES = 2_000;
/** Publication transactions before `reconcilePublication` gives up: 100,000 entries by default. */
export const MAX_PUBLICATION_ROUNDS = 50;
/** Fixed text for a session whose wake failed `MAX_WAKE_FAILURES` times. */
export const WAKE_EXHAUSTED_NOTICE = "Background work stopped after repeated failures. Send a new message to continue.";

export type SavedTurnMessage = Awaited<ReturnType<MessageStore["listBySession"]>>["messages"][number];
export type CompiledConfigBundle = Awaited<ReturnType<DynamicConfigService["compileRuntimeConfig"]>>;

export type WarmHarnessEntry = {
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

export type PiSessionState = {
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

export type StepApprovalState = {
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
    Partial<Pick<TenantMemberStore, "getActiveRole" | "getRuntimeSessionAccess">>;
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

/** The root conversation's entry reader. */
export type RootEntryReader = Pick<Awaited<ReturnType<Harness["root"]>>, "entries">;

/** What Pi holds now, read before a publication (`readPiPublicationSnapshot`). */
export type PiPublicationSnapshot = {
  latestEntryId: number;
  failure: { taskId: string; reason: string } | undefined;
  usage: Record<string, UsageCounters>;
};

/**
 * Subclass of MemoryStorage used only in non-Postgres unit tests so per-turn
 * `Harness.close()` leaves the in-memory store open for subsequent turns.
 */
export class ReusableMemoryStorage extends MemoryStorage {
  override async close(): Promise<void> {}
}

export class ToolContextUnverifiedError extends Error {
  readonly statusCode = 503;
  constructor() {
    super("This turn stopped because its tool access could not be checked. Send the message again.");
    this.name = "ToolContextUnverifiedError";
  }
}

export function sessionOwnershipMismatch(): Error & { statusCode: number } {
  return Object.assign(new Error("Session is owned by another user or tenant"), { statusCode: 403 });
}

export function withUsageFlushDeadline(work: Promise<void>, deadlineMs = USAGE_FLUSH_DEADLINE_MS): Promise<void> {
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

export function previousTurnWithWorkspaceWrites(messages: readonly SavedTurnMessage[]): string | null {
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

export function splitUserInputs(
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

export function unwrapError(err: unknown): Error {
  if (err instanceof SessionFailed && err.cause instanceof Error) {
    return err.cause;
  }
  return err instanceof Error ? err : new Error(String(err));
}

export function toolAccessEndedError(): Error {
  return Object.assign(new Error("This turn stopped because its tool access ended."), { statusCode: 403 });
}

export function turnStopReasonForEndedContext(liveness: ToolContextLiveness): TurnStopReason {
  return liveness === "security_change" ? "security_change" : "tool_context_ended";
}

/**
 * The state that a publication starts from:
 * - a stored state;
 * - "none" (a new session): `seeded`, after the seeded history;
 * - "reset" (a session from before migration 110, or a state that is not
 *   valid): everything Pi holds now (`snap`) counts as shown and recorded.
 */
export function publicationStartState(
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

export async function latestRootEntryId(root: RootEntryReader, ctx: typeof BACKGROUND_CONTEXT): Promise<number> {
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

export function buildRuntimeManifest(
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
