// Cogniplane Core extensions for @earendil-works/pi-durable:
// - Prompt & Ephemeral Context (never persists projectInstructions, memoryContext,
//   generativeUiContext, or turn-only TurnImage bytes into pi_durable_entries)
// - Step-Atomic Approvals Barrier (`beforeTool` + `StepApprovalSignal`, keeping
//   Policy Center single-use proofs strictly in memory and preventing sibling
//   tool execution whenever any call in a step is declined or expired)
// - Workspace Built-in Tools (`ls`, `read_file`, `write_file`, `edit_file`,
//   `glob`, `grep`, `execute`) backed by E2B / StateWorkspace + `/skills/`
// - `write_todos` (`CogniplaneTodosDoc`)
// - In-Process MCP Gateway Tools (with Policy Center `_meta` proof injection)
// - Root-only `render_ui` generative UI tool
// - Task-owned `task` Subagent (inherits all Cogniplane guard/approval/metering
//   extensions while excluding `render_ui` and nested `task`)

import type { ProjectInstructionsSnapshot } from "@cogniplane/shared-types";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ImageContent, Message, TextContent, Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import {
  AssistantEntry,
  configure,
  defineDoc,
  defineExtension,
  defineSignal,
  defineTool,
  GenerationTask,
  hook,
  ROOT_CONVERSATION_ID,
  section,
  SubmissionSettled,
  ToolTask,
  UserEntry,
  type ConversationId,
  type Cursor,
  type EntryId,
  type Extension,
  type JsonObject,
  type SignalToken,
  type TaskId,
  type ToolExecutionApi,
  type ToolExecutionResult
} from "@earendil-works/pi-durable";

import { redactSecrets } from "../../lib/redact-secrets.js";
import { uuidv7 } from "../../lib/uuid.js";
import type { PolicyService } from "../policy/policy-service.js";
import {
  policyArgsHash,
  stripPolicyApprovalMetadata,
  withoutPolicyApprovalMetadata
} from "../policy/policy-approval-proof.js";
import {
  SandboxNetworkPolicyError,
  SandboxNetworkPolicyUnconfirmedError
} from "../runtime/sandbox-network-policy.js";
import { formatMcpResultForCardAndModel } from "./agui-emitter.js";
import {
  evaluateToolApprovalGate,
  type ApprovalSettings,
  type McpToolFacts,
  type PendingApprovalAction,
  type PolicyApprovalProof,
  type TurnPolicyContext
} from "./approval-gate.js";
import type { GatewayMcpClient, GatewayMcpToolDescriptor } from "./gateway-mcp-client.js";
import {
  executeRenderUiTool,
  GENERATIVE_UI_RENDER_TOOL,
  RENDER_UI_INPUT_JSON_SCHEMA,
  RENDER_UI_TOOL_DESCRIPTION,
  type RenderUiCall
} from "./render-ui.js";
import type { StoredVirtualFile, TodoItem, TurnImage, UserContentBlock } from "./runtime-types.js";
import {
  buildBuiltinToolDefinitions,
  detectParallelMutationConflicts,
  executeWorkspaceTool,
  maybeOffloadLargeToolResult,
  validateBuiltinToolArgs
} from "./tools.js";
import type { StateWorkspace } from "./workspace/state-workspace.js";
import type { Workspace } from "./workspace/types.js";

const SUBAGENT_MAX_TURNS = 40;
const APPROVAL_DECLINED_SIBLING_REASON =
  "This action did not run: another action in the same step was not approved.";

export const EXTENSION_NAMES = {
  prompt: "cogniplane.prompt",
  approvals: "cogniplane.approvals",
  workspace: "cogniplane.workspace",
  todos: "cogniplane.todos",
  mcp: "cogniplane.mcp",
  renderUi: "cogniplane.render-ui",
  subagent: "cogniplane.subagent"
} as const;

export const CogniplaneTodosDoc = defineDoc<{ items: TodoItem[] }>({
  kind: "cogniplane.todos",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false
});

export type PersistedVirtualFileEntry = {
  contentBase64: string;
  mimeType: string;
  updatedAt: string;
};

export const CogniplaneVirtualFilesDoc = defineDoc<{
  files: Record<string, PersistedVirtualFileEntry>;
}>({
  kind: "cogniplane.virtual-files",
  version: 1,
  scope: "conversation",
  history: "rewindable",
  fork: "asOf",
  initial: () => ({ files: {} }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16
});

/**
 * The newest root entry that `seedConversationEntries` copied from
 * `public.messages`. A session with no publication state starts to publish
 * after it (`publication.ts`), so a wake never publishes old replies again.
 */
export const CogniplaneSeedDoc = defineDoc<{ lastSeededEntryId: number }>({
  kind: "cogniplane.seed",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ lastSeededEntryId: 0 }),
  checkpointWhen: () => true
});

export type StepApprovalSignalValue = {
  outcome: "approved" | "rejected";
  reason?: string;
};

export const StepApprovalSignal: SignalToken<StepApprovalSignalValue> = defineSignal({
  name: "cogniplane.step-approval",
  version: 1,
  schema: {
    type: "object",
    properties: {
      outcome: { type: "string" },
      reason: { type: "string" }
    },
    required: ["outcome"],
    additionalProperties: false
  }
}) as SignalToken<StepApprovalSignalValue>;

export type StepApprovalPendingEntry = {
  action: PendingApprovalAction;
  modelCallId: string;
  serverCallId: string;
  callIndex: number;
  argsHash: string;
};

export type StepApprovalRegistration = {
  conversationId: ConversationId;
  assistantEntryId: EntryId;
  stepKey: string;
  taskId: TaskId;
  callId: string;
  argsHash: string;
  isRoot: boolean;
  pendingEntries: StepApprovalPendingEntry[];
};

export type ActiveTurnExtensionContext = {
  tenantId: string;
  sessionId: string;
  allowCommandExecution: boolean;
  workspace: Workspace;
  stateWorkspace: StateWorkspace | null;
  mcpClient: GatewayMcpClient | null;
  mcpToolNames: ReadonlySet<string>;
  mcpToolServers: ReadonlyMap<string, string>;
  mcpToolFacts: ReadonlyMap<string, McpToolFacts>;
  /** Registered tool JSON schemas keyed by tool name for canonical sibling arg coercion. */
  toolSchemas?: ReadonlyMap<string, Record<string, unknown>>;
  approvals?: ApprovalSettings;
  policyService?: Pick<PolicyService, "evaluate">;
  policyContext: TurnPolicyContext | null;
  toolContextId: string | null;
  /** Ephemeral per-turn context (never persisted). */
  projectInstructions?: ProjectInstructionsSnapshot | null;
  memoryContext?: string | null;
  generativeUiContext?: string | null;
  turnImages?: TurnImage[];
  /** Tracks which root turn already received transient image injection on its first request. */
  imagesConsumed?: boolean;
  /** Generative UI per-turn state (root-only). */
  renderUiEnabled: boolean;
  renderUiReplyId: string;
  renderUiCalls: RenderUiCall[];
  /** Ephemeral in-memory single-use Policy Center proofs keyed by unique Pi Durable TaskId. */
  policyProofs: Map<TaskId, PolicyApprovalProof>;
  /** Server-minted card IDs keyed by `${assistantEntryId}:${callId}` (or `${assistantEntryId}:${idx}:${callId}` on duplicates). */
  cardIds: Map<string, string>;
  /** Per-step memoization for parallel `beforeTool` gate evaluation keyed by `${conversationId}:${assistantEntryId}`. */
  stepGateCache?: Map<string, Promise<StepApprovalPendingEntry[]>>;
  /** Session-scoped prompt builders. */
  getSystemPrompt: () => string | null;
  getWorkspaceNote: () => string | null;
  getSkillsPromptSection: () => string | null;
  /** Security & billing guards. */
  requireExecution?: () => Promise<void>;
  requireLiveToolContext?: () => Promise<void>;
  requireSpendingAllowance?: () => Promise<void>;
  onFatalGuardError?: (err: unknown) => void;
  /** Step-atomic approval coordinator hook implemented by PiDurableRuntimeAdapter. */
  registerStepApprovalTask: (
    registration: StepApprovalRegistration
  ) => Promise<{ expiresAtMs: number }>;
  /** Callbacks for live UI emission. */
  onTodosUpdated?: (todos: TodoItem[]) => void;
  onRenderUiFinished?: (cardId: string, failed: boolean, output?: string) => void;
  onStepToolCallsObserved?: (assistantEntryId: EntryId, calls: readonly ToolCall[]) => void;
};

function toPiToolContent(result: string | UserContentBlock[]): Array<TextContent | ImageContent> {
  if (typeof result === "string") {
    return [{ type: "text", text: result }];
  }
  return result.map((block): TextContent | ImageContent => {
    if (block.type === "text") {
      return { type: "text", text: block.text };
    }
    return { type: "image", mimeType: block.mimeType, data: block.data };
  });
}

function buildTransientContextBlocks(ctx: ActiveTurnExtensionContext): string[] {
  const blocks: string[] = [];
  if (ctx.projectInstructions?.instructions?.trim()) {
    blocks.push(
      `[Project instructions (current turn only — apply to this request)]\n${ctx.projectInstructions.instructions.trim()}`
    );
  }
  if (ctx.memoryContext?.trim()) {
    blocks.push(ctx.memoryContext.trim());
  }
  if (ctx.generativeUiContext?.trim()) {
    blocks.push(ctx.generativeUiContext.trim());
  }
  return blocks;
}

export function serializeVirtualFilesDoc(files: ReadonlyMap<string, StoredVirtualFile>): Record<string, PersistedVirtualFileEntry> {
  const out: Record<string, PersistedVirtualFileEntry> = {};
  for (const [filePath, entry] of files) {
    out[filePath] = {
      contentBase64: Buffer.from(entry.content).toString("base64"),
      mimeType: entry.mimeType,
      updatedAt: entry.updatedAt
    };
  }
  return out;
}

export function deserializeVirtualFilesDoc(
  doc: Readonly<{ files: Record<string, PersistedVirtualFileEntry> }> | undefined
): Map<string, StoredVirtualFile> {
  const out = new Map<string, StoredVirtualFile>();
  if (!doc?.files) return out;
  for (const [filePath, entry] of Object.entries(doc.files)) {
    out.set(filePath, {
      path: filePath,
      content: new Uint8Array(Buffer.from(entry.contentBase64, "base64")),
      mimeType: entry.mimeType,
      updatedAt: entry.updatedAt
    });
  }
  return out;
}

/**
 * Prompt sections + `beforeRequest` ephemeral context/image injector.
 */
export function createPromptExtension(
  getContext: () => ActiveTurnExtensionContext | null
): Extension {
  return defineExtension({
    name: EXTENSION_NAMES.prompt,
    sections: [
      section("instructions_base", () => getContext()?.getSystemPrompt() ?? undefined, { tag: false }),
      section("workspace", () => getContext()?.getWorkspaceNote() ?? undefined, { tag: false }),
      section("skills", () => getContext()?.getSkillsPromptSection() ?? undefined, { tag: false })
    ],
    hooks: [
      hook(GenerationTask, {
        beforeRequest: async ({ messages }, api) => {
          const ctx = getContext();
          if (!ctx) return undefined;
          // `createMeteredModels` enforces `requireExecution` and `requireLiveToolContext`
          // immediately before every model call (root, subagents, and compaction).

          const isRoot = api.conversationId === ROOT_CONVERSATION_ID;
          const ephemeralBlocks = isRoot ? buildTransientContextBlocks(ctx) : [];
          const images = isRoot && ctx.turnImages && ctx.turnImages.length > 0 && !ctx.imagesConsumed
            ? ctx.turnImages
            : [];

          if (ephemeralBlocks.length === 0 && images.length === 0) {
            return undefined;
          }

          const nextMessages: Message[] = [...messages];

          // Inject ephemeral per-turn instructions/memory/generative-UI guidance right
          // before the latest user turn so it never enters durable transcript storage.
          if (ephemeralBlocks.length > 0) {
            const transientMessage: Message = {
              role: "user",
              content: [{ type: "text", text: ephemeralBlocks.join("\n\n") }],
              timestamp: api.now()
            };
            let insertAt = nextMessages.length;
            for (let i = nextMessages.length - 1; i >= 0; i--) {
              if (nextMessages[i]!.role === "user") {
                insertAt = i;
                break;
              }
            }
            nextMessages.splice(insertAt, 0, transientMessage);
          }

          // Attach turn-only images to the newest user message on the first request of the turn.
          if (images.length > 0) {
            ctx.imagesConsumed = true;
            for (let i = nextMessages.length - 1; i >= 0; i--) {
              const msg = nextMessages[i]!;
              if (msg.role === "user") {
                const existing: Array<TextContent | ImageContent> =
                  typeof msg.content === "string"
                    ? [{ type: "text", text: msg.content }]
                    : [...msg.content];
                for (const img of images) {
                  existing.push({
                    type: "image",
                    mimeType: img.mimeType,
                    data: img.data
                  });
                }
                nextMessages[i] = { ...msg, content: existing };
                break;
              }
            }
          }

          return { messages: nextMessages };
        }
      })
    ]
  });
}

/**
 * Step-atomic approvals barrier on `ToolTask.beforeTool`.
 *
 * Evaluates ALL tool calls of the parent `AssistantEntry` together. When one or
 * more calls require approval, EVERY call of that step parks on `StepApprovalSignal`
 * so a rejection or expiry blocks sibling calls cleanly without executing them.
 */
export function createApprovalsExtension(
  getContext: () => ActiveTurnExtensionContext | null
): Extension {
  return defineExtension({
    name: EXTENSION_NAMES.approvals,
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          const ctx = getContext();
          if (!ctx) return { block: "No active turn context." };

          const runGuards = async (): Promise<void> => {
            try {
              await ctx.requireExecution?.();
              await ctx.requireSpendingAllowance?.();
              if (!ctx.mcpToolNames.has(call.name)) {
                await ctx.requireLiveToolContext?.();
              }
            } catch (err) {
              ctx.onFatalGuardError?.(err);
              throw err;
            }
          };

          await runGuards();

          const rawArgs = (call.arguments ?? {}) as Record<string, unknown>;
          stripPolicyApprovalMetadata(rawArgs);
          const cleanArgs = withoutPolicyApprovalMetadata(rawArgs) as JsonObject;
          const currentArgsHash = policyArgsHash(cleanArgs);

          // Paginate backward up to the turn's UserEntry boundary to locate the proposing
          // AssistantEntry (for step-atomic grouping), never silently truncating at 12 entries.
          let assistantEntryId: EntryId | null = null;
          let stepCalls: ToolCall[] = [];
          let cursor: Cursor | undefined;
          let hitTurnBoundary = false;
          for (let pageIndex = 0; pageIndex < 20 && assistantEntryId === null && !hitTurnBoundary; pageIndex++) {
            const page = await api.entries({ order: "descending" }, 24, cursor, context);
            for (const entry of page.items) {
              if (UserEntry.is(entry)) {
                hitTurnBoundary = true;
                break;
              }
              if (!AssistantEntry.is(entry)) continue;
              const msg = entry.model?.[0];
              if (msg?.role !== "assistant") continue;
              const calls = msg.content.filter((block): block is ToolCall => block.type === "toolCall");
              if (calls.some((c) => c.id === call.id)) {
                assistantEntryId = entry.id;
                stepCalls = calls;
                break;
              }
            }
            if (!page.next) break;
            cursor = page.next;
          }

          const isRoot = api.conversationId === ROOT_CONVERSATION_ID;
          if (assistantEntryId !== null && isRoot) {
            ctx.onStepToolCallsObserved?.(assistantEntryId, stepCalls);
          }

          // Canonicalize sibling call arguments with the same Pi AI schema coercion that
          // Pi runs before `beforeTool`, so display, `policyArgsHash`, and dispatch match.
          const canonicalizeStepCallArgs = (stepCall: ToolCall): Record<string, unknown> => {
            if (stepCall.id === call.id && stepCall.name === call.name) {
              const rawCandidate = withoutPolicyApprovalMetadata((stepCall.arguments ?? {}) as Record<string, unknown>);
              if (policyArgsHash(rawCandidate) === currentArgsHash) {
                return cleanArgs;
              }
            }
            const schema = ctx.toolSchemas?.get(stepCall.name);
            let coerced: Record<string, unknown> = (stepCall.arguments ?? {}) as Record<string, unknown>;
            if (schema) {
              try {
                const validated = validateToolArguments(
                  { name: stepCall.name, description: "", parameters: schema } as Tool,
                  stepCall
                );
                if (validated && typeof validated === "object" && !Array.isArray(validated)) {
                  coerced = validated as Record<string, unknown>;
                }
              } catch {
                // Keep raw args if sibling schema validation fails (its own ToolTask will fail validation).
              }
            }
            return withoutPolicyApprovalMetadata(coerced);
          };

          const callsToEvaluate = stepCalls.length > 0 ? stepCalls : [call];
          const canonicalArgsByIndex = callsToEvaluate.map((c) => {
            // If this is the unique call matching `call.id`, prefer the already-validated `cleanArgs`.
            if (
              c.id === call.id &&
              c.name === call.name &&
              callsToEvaluate.filter((other) => other.id === call.id).length === 1
            ) {
              return cleanArgs;
            }
            // Otherwise coerce via the exact tool schema (handles duplicate IDs with distinct args too).
            return canonicalizeStepCallArgs(c);
          });

          // Fail closed if we could not locate the proposing AssistantEntry whenever
          // approval policy or Policy Center gating is active, so no sibling call
          // can bypass a step-atomic approval barrier.
          if (
            assistantEntryId === null &&
            (Boolean(ctx.approvals?.gate) || Boolean(ctx.policyContext))
          ) {
            return { block: "Could not reconstruct the proposing tool step for step-atomic approval." };
          }
          const stepKey = assistantEntryId !== null ? `step:${assistantEntryId}` : `call:${api.taskId}`;

          const conflicts = detectParallelMutationConflicts(
            callsToEvaluate.map((c, idx) => ({
              id: `${idx}:${c.id}`,
              name: c.name,
              args: canonicalArgsByIndex[idx]!
            })),
            ctx.workspace
          );
          const matchingIndices = callsToEvaluate
            .map((c, idx) => ({ c, idx }))
            .filter(({ c, idx }) => c.id === call.id && policyArgsHash(canonicalArgsByIndex[idx]!) === currentArgsHash);
          const selfIndex = matchingIndices[0]?.idx ?? callsToEvaluate.findIndex((c) => c.id === call.id);
          const selfConflictKey = selfIndex >= 0 ? `${selfIndex}:${call.id}` : `0:${call.id}`;
          const conflictReason = conflicts.get(selfConflictKey);
          if (conflictReason) {
            return { block: conflictReason };
          }

          // Check whether this step's approval decision signal has already arrived
          // BEFORE re-evaluating policy/approval gates, so a resolved rejection
          // still governs the step even if policy rules changed mid-approval.
          const existingSignal = await api.readSignal(StepApprovalSignal, stepKey, context);
          if (existingSignal?.kind === "value") {
            if (existingSignal.value.outcome === "approved") {
              await runGuards();
              return { arguments: cleanArgs };
            }
            const reason = existingSignal.value.reason ?? APPROVAL_DECLINED_SIBLING_REASON;
            return { block: reason };
          }
          if (existingSignal?.kind === "expired") {
            return { block: "Approval request expired." };
          }

          const computePendingEntries = async (): Promise<StepApprovalPendingEntry[]> => {
            const idCounts = new Map<string, number>();
            for (const stepCall of callsToEvaluate) {
              idCounts.set(stepCall.id, (idCounts.get(stepCall.id) ?? 0) + 1);
            }

            const entries: StepApprovalPendingEntry[] = [];

            for (let idx = 0; idx < callsToEvaluate.length; idx++) {
              const stepCall = callsToEvaluate[idx]!;
              if (conflicts.has(`${idx}:${stepCall.id}`)) continue;
              const stepCleanArgs = canonicalArgsByIndex[idx]!;
              const isUniqueId = (idCounts.get(stepCall.id) ?? 0) === 1;
              const cardKey = isUniqueId
                ? `${assistantEntryId ?? api.taskId}:${stepCall.id}`
                : `${assistantEntryId ?? api.taskId}:${idx}:${stepCall.id}`;
              let serverCallId = ctx.cardIds.get(cardKey);
              if (!serverCallId) {
                serverCallId = uuidv7();
                ctx.cardIds.set(cardKey, serverCallId);
              }
              const gate = await evaluateToolApprovalGate({
                tenantId: ctx.tenantId,
                toolCallId: serverCallId,
                toolName: stepCall.name,
                args: stepCleanArgs,
                approvals: ctx.approvals,
                mcpToolNames: ctx.mcpToolNames,
                mcpToolServers: ctx.mcpToolServers,
                mcpToolFacts: ctx.mcpToolFacts,
                policyService: ctx.policyService,
                policyContext: ctx.policyContext
              });
              if (gate.needsApproval) {
                if (assistantEntryId === null) {
                  throw new Error("missing_assistant_entry");
                }
                const uniqueRootCall = isRoot && isUniqueId;
                entries.push({
                  modelCallId: stepCall.id,
                  serverCallId,
                  callIndex: idx,
                  argsHash: policyArgsHash(gate.cleanArgs),
                  action: {
                    name: stepCall.name,
                    args: gate.cleanArgs,
                    ...(uniqueRootCall ? { modelCallId: stepCall.id, toolCallId: serverCallId } : {}),
                    ...(gate.policyApproval ? { policyApproval: gate.policyApproval } : {})
                  }
                });
              }
            }
            return entries;
          };

          let pendingEntries: StepApprovalPendingEntry[];
          try {
            if (assistantEntryId !== null) {
              const stepGateCache = (ctx.stepGateCache ??= new Map());
              const gateCacheKey = `${api.conversationId}:${assistantEntryId}`;
              let cached = stepGateCache.get(gateCacheKey);
              if (!cached) {
                cached = computePendingEntries();
                stepGateCache.set(gateCacheKey, cached);
                cached.catch(() => {
                  if (stepGateCache.get(gateCacheKey) === cached) {
                    stepGateCache.delete(gateCacheKey);
                  }
                });
              }
              pendingEntries = await cached;
            } else {
              pendingEntries = await computePendingEntries();
            }
          } catch (err) {
            if (err instanceof Error && err.message === "missing_assistant_entry") {
              return { block: "Could not reconstruct the proposing tool step for approval." };
            }
            throw err;
          }

          if (pendingEntries.length === 0) {
            return { arguments: cleanArgs };
          }

          // Park this ToolTask until the whole step's approvals resolve or expire.
          const { expiresAtMs } = await ctx.registerStepApprovalTask({
            conversationId: api.conversationId,
            assistantEntryId: assistantEntryId ?? (0 as EntryId),
            stepKey,
            taskId: api.taskId,
            callId: call.id,
            argsHash: currentArgsHash,
            isRoot,
            pendingEntries
          });

          const until = await api.memo(`cogniplane.approval.until.${stepKey}`, expiresAtMs, context);
          return {
            sleep: {
              signals: [StepApprovalSignal.key(stepKey)],
              until
            }
          };
        }
      })
    ]
  });
}

async function flushStateWorkspaceMutations(
  ctx: ActiveTurnExtensionContext,
  api: Pick<ToolExecutionApi, "commit">,
  context: Context
): Promise<void> {
  if (!ctx.stateWorkspace) return;
  const mutations = ctx.stateWorkspace.peekMutations();
  if (mutations.length === 0) return;
  await api.commit(async (tx) => {
    const doc = await tx.doc(CogniplaneVirtualFilesDoc, ROOT_CONVERSATION_ID);
    for (const m of mutations) {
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
  }, context);
  ctx.stateWorkspace.acknowledgeMutations(mutations);
}

/**
 * Built-in workspace tools (`ls`, `read_file`, `write_file`, `edit_file`, `glob`,
 * `grep`, and `execute` when command execution is enabled).
 */
export function createWorkspaceExtension(
  getContext: () => ActiveTurnExtensionContext | null,
  options: { allowCommandExecution: boolean }
): Extension {
  const definitions = buildBuiltinToolDefinitions({
    allowExecute: options.allowCommandExecution,
    allowTask: false,
    allowRenderUi: false
  }).filter((def) => def.name !== "write_todos");

  const tools = definitions.map((def) =>
    defineTool({
      name: def.name,
      description: def.description,
      parameters: def.inputSchema,
      replay: def.name === "ls" || def.name === "read_file" || def.name === "glob" || def.name === "grep"
        ? "safe"
        : "unsafe",
      execute: async (rawArgs, api, context): Promise<ToolExecutionResult> => {
        const ctx = getContext();
        if (!ctx) {
          return { output: [{ type: "text", text: "Session runtime is not active." }], isError: true };
        }
        // `beforeTool` already verified execution lease and tool-context liveness.
        // `executeWorkspaceTool` runs `validateBuiltinToolArgs` before executing.
        const args = withoutPolicyApprovalMetadata((rawArgs ?? {}) as Record<string, unknown>);

        try {
          const executed = await executeWorkspaceTool(ctx.workspace, def.name, args);
          const offloaded =
            typeof executed.content === "string"
              ? await maybeOffloadLargeToolResult(ctx.workspace, api.callId, def.name, executed.content)
              : executed.content;

          // Persist StateWorkspace virtual file mutations into the root conversation's
          // durable document so subagent writes survive restart, clearing pending entries
          // only after the commit succeeds.
          await flushStateWorkspaceMutations(ctx, api, context);

          return {
            output: toPiToolContent(offloaded),
            isError: executed.isError,
            details: {
              cogniplaneKind: "command",
              ...(executed.exitCode !== undefined ? { cogniplaneExitCode: executed.exitCode } : {})
            }
          };
        } catch (error) {
          if (
            error instanceof SandboxNetworkPolicyError ||
            error instanceof SandboxNetworkPolicyUnconfirmedError
          ) {
            return {
              output: [{ type: "text", text: error.message }],
              isError: true,
              details: { cogniplaneKind: "command" }
            };
          }
          const msg = redactSecrets(error instanceof Error ? error.message : String(error));
          return {
            output: [{ type: "text", text: `Error executing ${def.name}: ${msg}` }],
            isError: true,
            details: { cogniplaneKind: "command" }
          };
        }
      }
    })
  );

  return defineExtension({
    name: EXTENSION_NAMES.workspace,
    tools
  });
}

/**
 * `write_todos` tool persisting plan items to `CogniplaneTodosDoc` and updating `/plan`.
 */
export function createTodosExtension(
  getContext: () => ActiveTurnExtensionContext | null
): Extension {
  const writeTodosDef = buildBuiltinToolDefinitions({
    allowExecute: false,
    allowTask: false,
    allowRenderUi: false
  }).find((d) => d.name === "write_todos")!;

  const writeTodosTool = defineTool({
    name: writeTodosDef.name,
    description: writeTodosDef.description,
    parameters: writeTodosDef.inputSchema,
    replay: "safe",
    execute: async (rawArgs, api, context): Promise<ToolExecutionResult> => {
      const ctx = getContext();
      if (!ctx) {
        return { output: [{ type: "text", text: "Session runtime is not active." }], isError: true };
      }
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const validationError = validateBuiltinToolArgs("write_todos", args);
      if (validationError) {
        return { output: [{ type: "text", text: validationError }], isError: true };
      }
      const rawTodos = args.todos as Array<{ content: string; status: TodoItem["status"] }>;
      const todos: TodoItem[] = rawTodos.map((item) => ({
        content: item.content,
        status: item.status
      }));

      await api.commit(async (tx) => {
        const doc = await tx.doc(CogniplaneTodosDoc, api.conversationId);
        doc.items = todos;
      }, context);

      if (api.conversationId === ROOT_CONVERSATION_ID) {
        ctx.onTodosUpdated?.(todos);
      }

      return {
        output: [{ type: "text", text: `Updated todo list (${todos.length} items).` }],
        details: { cogniplaneTodos: todos }
      };
    }
  });

  return defineExtension({
    name: EXTENSION_NAMES.todos,
    tools: [writeTodosTool]
  });
}

/**
 * Dynamic MCP gateway extension exposing all loaded gateway tools.
 */
export function createMcpExtension(
  getContext: () => ActiveTurnExtensionContext | null,
  mcpTools: readonly GatewayMcpToolDescriptor[]
): Extension {
  const tools = mcpTools.map((descriptor) =>
    defineTool({
      name: descriptor.name,
      description: descriptor.description,
      parameters: descriptor.inputSchema,
      replay: "unsafe",
      execute: async (rawArgs, api, context): Promise<ToolExecutionResult> => {
        const ctx = getContext();
        if (!ctx || !ctx.mcpClient) {
          return {
            output: [{ type: "text", text: "MCP gateway is not available." }],
            isError: true,
            details: { cogniplaneKind: "mcp", cogniplaneServer: descriptor.serverId }
          };
        }
        // `beforeTool` already verified execution lease; the MCP gateway validates `toolContextId`.

        const cleanArgs = withoutPolicyApprovalMetadata((rawArgs ?? {}) as Record<string, unknown>);
        const proof = ctx.policyProofs.get(api.taskId);
        if (proof) ctx.policyProofs.delete(api.taskId);

        try {
          const effectiveToolContextId = proof?.toolContextId ?? ctx.toolContextId;
          const result = await ctx.mcpClient.callTool({
            serverId: descriptor.serverId,
            name: descriptor.name,
            args: cleanArgs,
            signal: context.abortSignal,
            ...(effectiveToolContextId || proof
              ? {
                  invocation: {
                    ...(effectiveToolContextId ? { toolContextId: effectiveToolContextId } : {}),
                    ...(proof ? { policyApprovalId: proof.approvalId } : {})
                  }
                }
              : {})
          });
          const formatted = formatMcpResultForCardAndModel(result);
          const offloaded = await maybeOffloadLargeToolResult(
            ctx.workspace,
            api.callId,
            descriptor.name,
            formatted.text
          );
          await flushStateWorkspaceMutations(ctx, api, context);
          return {
            output: toPiToolContent(offloaded),
            isError: formatted.isError,
            details: {
              cogniplaneKind: "mcp",
              cogniplaneServer: descriptor.serverId,
              cogniplaneCardOutput: formatted.text,
              ...(formatted.mcpApp ? { cogniplaneMcpApp: formatted.mcpApp as unknown as JsonValue } : {})
            }
          };
        } catch (error) {
          if (context.abortSignal?.aborted) {
            throw error;
          }
          const msg = redactSecrets(error instanceof Error ? error.message : String(error));
          return {
            output: [{ type: "text", text: `Error calling tool ${descriptor.name}: ${msg}` }],
            isError: true,
            details: {
              cogniplaneKind: "mcp",
              cogniplaneServer: descriptor.serverId,
              cogniplaneCardOutput: `Error calling tool ${descriptor.name}: ${msg}`
            }
          };
        }
      }
    })
  );

  return defineExtension({
    name: EXTENSION_NAMES.mcp,
    tools
  });
}

/**
 * Root-only `render_ui` generative UI tool.
 */
export function createRenderUiExtension(
  getContext: () => ActiveTurnExtensionContext | null
): Extension {
  const renderUiTool = defineTool({
    name: GENERATIVE_UI_RENDER_TOOL,
    description: RENDER_UI_TOOL_DESCRIPTION,
    parameters: RENDER_UI_INPUT_JSON_SCHEMA,
    replay: "safe",
    execute: async (rawArgs, api): Promise<ToolExecutionResult> => {
      const ctx = getContext();
      const argsObj =
        rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};
      let cardId = api.callId;
      if (ctx && api.conversationId === ROOT_CONVERSATION_ID) {
        // Prefer the most recent step entry matching `:${api.callId}` so reused
        // provider call IDs across turns never bind to an older step's card.
        for (const [k, v] of ctx.cardIds) {
          if (k.endsWith(`:${api.callId}`)) {
            cardId = v;
          }
        }
      }
      const executed = executeRenderUiTool(
        ctx?.renderUiReplyId ?? "reply",
        ctx?.renderUiCalls ?? [],
        cardId,
        argsObj,
        ctx?.renderUiEnabled ?? false
      );
      if (ctx && api.conversationId === ROOT_CONVERSATION_ID) {
        if (ctx.renderUiEnabled) {
          ctx.renderUiCalls.push({ id: cardId, input: argsObj, status: "ready" });
        }
        ctx.onRenderUiFinished?.(cardId, executed.isError, executed.output);
      }
      return {
        output: [{ type: "text", text: executed.output }],
        isError: executed.isError,
        details: { cogniplaneRenderUi: true, cogniplaneFailed: executed.isError }
      };
    }
  });

  return defineExtension({
    name: EXTENSION_NAMES.renderUi,
    tools: [renderUiTool]
  });
}

/**
 * Task-owned `task` subagent extension.
 *
 * Child conversations automatically inherit all Cogniplane guard/approval/workspace/MCP
 * extensions while excluding `render_ui` (root-only) and `subagent` (no nested subagents).
 */
export function createSubagentExtension(): Extension {
  const taskDef = buildBuiltinToolDefinitions({
    allowExecute: false,
    allowTask: true,
    allowRenderUi: false
  }).find((d) => d.name === "task")!;

  const taskTool = defineTool({
    name: taskDef.name,
    description: taskDef.description,
    parameters: taskDef.inputSchema,
    replay: "safe",
    execute: async (rawArgs, api, context) => {
      const args = (rawArgs ?? {}) as { description?: unknown; subagent_type?: unknown };
      const description = typeof args.description === "string" ? args.description : "";
      const settledState = await api.readSignal(SubmissionSettled, "done", context);
      if (settledState?.kind === "value") {
        const settled = settledState.value;
        const childConvId = (api.checkpoint as { childId?: ConversationId } | undefined)?.childId;
        if (settled.status === "done" && settled.type === "input" && childConvId !== undefined) {
          const answerEntry = await api.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
          const msg = answerEntry?.model?.[0];
          const text =
            msg?.role === "assistant"
              ? msg.content
                  .filter((b): b is TextContent => b.type === "text")
                  .map((b) => b.text)
                  .join("\n")
              : "";
          return {
            output: [{ type: "text", text: text || "Subagent completed with no text output." }],
            details: { cogniplaneSubagentConversationId: childConvId }
          };
        }
        const reason = settled.status === "unanswered" ? settled.reason : "unknown";
        return {
          output: [{ type: "text", text: `Subagent did not complete (${reason}).` }],
          isError: true,
          details: childConvId !== undefined ? { cogniplaneSubagentConversationId: childConvId } : undefined
        };
      }

      const childId = await api.commit(async (tx) => {
        const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
        if (existing !== undefined) return existing.id;
        const created = await tx.createConversation({
          ownership: { kind: "task", taskId: api.taskId }
        });
        await configure(tx, created.id, {
          extensions: {
            remove: [
              defineExtension({ name: EXTENSION_NAMES.renderUi }),
              defineExtension({ name: EXTENSION_NAMES.subagent })
            ]
          },
          maxTurns: SUBAGENT_MAX_TURNS
        });
        return created.id;
      }, context);

      await api.details({ cogniplaneSubagentConversationId: childId }, context);
      const childHandle = await api.conversation(childId, context);
      if (!childHandle) {
        return { output: [{ type: "text", text: "Subagent conversation unavailable." }], isError: true };
      }
      await childHandle.submit(
        {
          type: "input",
          content: description,
          requestId: `subagent:${api.taskId}`,
          notify: { taskId: api.taskId, key: "done" }
        },
        context
      );

      return {
        kind: "sleep",
        checkpoint: { childId },
        signals: [SubmissionSettled.key("done")]
      };
    }
  });

  return defineExtension({
    name: EXTENSION_NAMES.subagent,
    tools: [taskTool]
  });
}
