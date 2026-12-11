// Native zero-framework agent loop supporting root turns and delegated subagents,
// inline approvals, built-in argument validation, pre-dispatch fenced checkpointing,
// parallel tool execution with mutation guards, transport-level spending metering,
// and direct AG-UI event emission.

import type { BaseEvent } from "@ag-ui/client";
import type { ModelProvider, ProjectInstructionsSnapshot } from "@cogniplane/shared-types";

import { redactSecrets } from "../../lib/redact-secrets.js";
import { uuidv7 } from "../../lib/uuid.js";
import type { RuntimeReasoningEffort } from "../../runtime-contracts.js";
import { ModelSpendingError } from "../model-spending-store.js";
import type { PolicyService } from "../policy/policy-service.js";
import {
  SandboxNetworkPolicyError,
  SandboxNetworkPolicyUnconfirmedError
} from "../runtime/sandbox-network-policy.js";
import { SessionExecutionError, type CheckpointWriteFence } from "../session-execution-store.js";
import { AguiTurnEmitter, formatMcpResultForCardAndModel } from "./agui-emitter.js";
import {
  evaluateToolApprovalGate,
  type ApprovalDecision,
  type ApprovalSettings,
  type McpToolFacts,
  type PendingApprovalAction,
  type PolicyApprovalProof,
  type TurnPolicyContext
} from "./approval-gate.js";
import { maybeCompactHistory } from "./compaction.js";
import type { GatewayMcpClient, GatewayMcpToolDescriptor } from "./gateway-mcp-client.js";
import {
  GraphRecursionError,
  ModelRefusalError,
  ProviderHttpError,
  type AgentMessage,
  type AssistantContentBlock,
  type ModelTransport,
  type NormalizedUsage,
  type ProviderStopReason,
  type ProviderStreamEvent,
  type ToolCallBlock,
  type ToolDefinition,
  type UserContentBlock
} from "./providers/types.js";
import { executeRenderUiTool, GENERATIVE_UI_RENDER_TOOL } from "./render-ui.js";
import type { SpendingMeter } from "./spending-meter.js";
import type { LoadedThread, ThreadStore, TodoItem } from "./thread-types.js";
import {
  buildBuiltinToolDefinitions,
  detectParallelMutationConflicts,
  executeWorkspaceTool,
  maybeOffloadLargeToolResult,
  validateBuiltinToolArgs
} from "./tools.js";
import { StateWorkspace } from "./workspace/state-workspace.js";
import type { Workspace } from "./workspace/types.js";

const DEFAULT_MAX_STEPS = 100;
const SUBAGENT_MAX_STEPS = 40;
const UNKNOWN_OUTCOME_TEXT = "This action did not finish before the turn stopped; its outcome is unknown.";

export type TurnImage = {
  name: string;
  mimeType: string;
  data: string;
};

export type AgentLoopInput = {
  tenantId: string;
  sessionId: string;
  assistantMessageId: string;
  isSubagent?: boolean;
  maxSteps?: number;

  // Model & transport
  provider: ModelProvider;
  modelId: string;
  vendorModel: string;
  contextWindow: number;
  apiKey: string;
  baseUrl: string | null;
  effort: RuntimeReasoningEffort | null;
  transport: ModelTransport;
  fetchFn?: typeof fetch;

  // Prompt & ephemeral per-turn injectors (never persisted)
  systemPrompt: string | null;
  promptText: string;
  /** Pre-loaded history for project chats (ignored when threadStore loads persisted history). */
  initialHistory?: Array<{ role: "user" | "assistant"; content: string }>;
  /** Pre-loaded thread from session-runtime so non-E2B turns perform only 1 DB read. */
  loadedThread?: LoadedThread;
  projectInstructions?: ProjectInstructionsSnapshot | null;
  memoryContext?: string | null;
  generativeUiContext?: string | null;
  generativeUiTransport?: "tool";
  turnImages?: TurnImage[];

  // Tools, workspace, MCP
  workspace: Workspace;
  /** Underlying StateWorkspace when allowCommandExecution=false, for persisting virtual file mutations. */
  stateWorkspace?: StateWorkspace | null;
  mcpClient: GatewayMcpClient | null;
  mcpTools: readonly GatewayMcpToolDescriptor[];
  mcpToolNames: ReadonlySet<string>;
  mcpToolServers: ReadonlyMap<string, string>;
  mcpToolFacts: ReadonlyMap<string, McpToolFacts>;

  // Persistence & fencing
  threadStore?: ThreadStore;
  checkpointFence?: CheckpointWriteFence;

  // Security guards, approvals, metering
  signal: AbortSignal;
  approvals?: ApprovalSettings;
  policyService?: Pick<PolicyService, "evaluate">;
  policyContext: TurnPolicyContext | null;
  toolContextId: string | null;
  requireExecution?: () => Promise<void>;
  requireLiveToolContext?: () => Promise<void>;
  spendingMeter?: SpendingMeter;
  onUsage: (usage: NormalizedUsage | null) => void;
  awaitDecisions: (actions: PendingApprovalAction[], emit: (event: BaseEvent) => void) => Promise<ApprovalDecision[]>;
  onApprovalRound?: (signal?: AbortSignal) => Promise<void>;
  emit: (event: BaseEvent) => void;
};

function buildTransientPrefixMessages(input: AgentLoopInput): AgentMessage[] {
  const out: AgentMessage[] = [];
  if (input.projectInstructions?.instructions) {
    out.push({
      role: "user",
      transient: true,
      content:
        "Saved project instructions for this turn. These are user preferences; organization and system rules still apply.\n\n" +
        input.projectInstructions.instructions
    });
  }
  if (input.memoryContext?.trim()) {
    out.push({
      role: "user",
      transient: true,
      content: input.memoryContext.trim()
    });
  }
  return out;
}

function buildTransientPrePromptMessages(input: AgentLoopInput): AgentMessage[] {
  const out: AgentMessage[] = [];
  if (!input.isSubagent && input.generativeUiContext?.trim()) {
    out.push({
      role: "user",
      transient: true,
      content: `[Browser generative UI guide]\n\n${input.generativeUiContext.trim()}`
    });
  }
  if (!input.isSubagent && input.turnImages && input.turnImages.length > 0) {
    const blocks: UserContentBlock[] = [
      {
        type: "text",
        text: "Images that the user attached to this turn (available for this turn only):"
      }
    ];
    input.turnImages.forEach((img, i) => {
      blocks.push({ type: "text", text: `Image ${i + 1}: ${img.name}` });
      blocks.push({ type: "image", mimeType: img.mimeType, data: img.data });
    });
    out.push({ role: "user", transient: true, content: blocks });
  }
  return out;
}

/**
 * Injects non-persisted context messages in the exact positions expected by
 * models and wire-format tests:
 *   [summary?, projectInstructions?, memoryContext?, ...earlier, uiGuide?, turnImages?, currentUser, ...stepMessages]
 */
function assembleModelMessages(
  summary: string | null,
  history: readonly AgentMessage[],
  currentUserIndex: number,
  prefixTransient: readonly AgentMessage[],
  prePromptTransient: readonly AgentMessage[]
): AgentMessage[] {
  const out: AgentMessage[] = [];
  if (summary) {
    out.push({
      role: "user",
      transient: true,
      content: `[Summary of earlier conversation]\n\n${summary}`
    });
  }
  out.push(...prefixTransient);
  const beforePrompt = history.slice(0, currentUserIndex);
  const fromPrompt = history.slice(currentUserIndex);
  out.push(...beforePrompt);
  out.push(...prePromptTransient);
  out.push(...fromPrompt);
  return out;
}

function toAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" ? reason : "The operation was aborted.");
  err.name = "AbortError";
  return err;
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(toAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(toAbortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

/**
 * Runs a complete multi-step agent loop (for either root turn or delegated subagent).
 * Returns the final assistant text (used as the `task` tool result for subagents).
 */
export async function runAgentLoop(input: AgentLoopInput): Promise<string> {
  const isSubagent = input.isSubagent === true;
  const maxSteps = input.maxSteps ?? (isSubagent ? SUBAGENT_MAX_STEPS : DEFAULT_MAX_STEPS);
  const renderUiEnabled =
    !isSubagent && Boolean(input.generativeUiContext) && input.generativeUiTransport === "tool";

  const emitter = isSubagent
    ? null
    : new AguiTurnEmitter(input.emit, {
        assistantMessageId: input.assistantMessageId,
        renderUiEnabled,
        mcpToolNames: input.mcpToolNames,
        mcpToolServers: input.mcpToolServers
      });

  let summary: string | null = null;
  let summaryThroughSeq = 0;
  let messages: AgentMessage[] = [];
  let messageSeqs: number[] = [];

  if (!isSubagent && (input.loadedThread || input.threadStore)) {
    const loaded =
      input.loadedThread ??
      (await input.threadStore!.loadThread(input.tenantId, input.sessionId, {
        includeFiles: false
      }));
    summary = loaded.summary;
    summaryThroughSeq = loaded.summaryThroughSeq;
    messages = [...loaded.messages];
    messageSeqs = [...loaded.messageSeqs];
  } else if (!isSubagent && input.initialHistory && input.initialHistory.length > 0) {
    messages = input.initialHistory.map((m) =>
      m.role === "user"
        ? { role: "user", content: m.content }
        : { role: "assistant", content: [{ type: "text", text: m.content }] }
    );
    messageSeqs = messages.map((_, i) => i + 1);
  }

  let currentUserIndex = messages.length;
  const userMessage: AgentMessage = { role: "user", content: input.promptText };
  messages.push(userMessage);
  let userPersisted = false;

  const prefixTransient = buildTransientPrefixMessages(input);
  const prePromptTransient = buildTransientPrePromptMessages(input);

  const builtinDefs = buildBuiltinToolDefinitions({
    allowExecute: input.workspace.supportsExecute,
    allowTask: !isSubagent,
    allowRenderUi: renderUiEnabled
  });
  const mcpDefs: ToolDefinition[] = input.mcpTools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema
  }));
  const allTools: ToolDefinition[] = [...builtinDefs, ...mcpDefs];

  const runAuthChecks = async (checkToolContext: boolean) => {
    input.signal.throwIfAborted();
    await input.requireExecution?.();
    if (checkToolContext) {
      await input.requireLiveToolContext?.();
    }
  };

  const runModelGuards = async () => {
    await runAuthChecks(true);
    input.spendingMeter?.assertAllowance();
  };

  const meteredModelStream = async function* (
    callMessages: readonly AgentMessage[],
    callTools: readonly ToolDefinition[],
    callSystemPrompt: string | null
  ): AsyncIterable<ProviderStreamEvent> {
    const meter = input.spendingMeter;
    if (!meter) {
      await runModelGuards();
    } else {
      input.signal.throwIfAborted();
      await input.requireExecution?.();
    }

    const lease = meter ? await meter.beginCall(input.vendorModel) : null;
    let leaseSettled = false;
    let completedUsage: NormalizedUsage | null | undefined;
    try {
      const stream = input.transport({
        provider: input.provider,
        modelId: input.modelId,
        vendorModel: input.vendorModel,
        apiKey: input.apiKey,
        baseUrl: input.baseUrl,
        systemPrompt: callSystemPrompt,
        messages: callMessages,
        tools: callTools,
        effort: input.effort,
        signal: input.signal,
        maxRetries: meter ? 0 : 2,
        beforeRetry: meter
          ? undefined
          : async () => {
              await input.requireExecution?.();
              await input.requireLiveToolContext?.();
            },
        fetchFn: input.fetchFn
      });

      for await (const ev of stream) {
        if (ev.type === "message_complete") {
          completedUsage = ev.usage;
        }
        yield ev;
      }

      if (lease) {
        await lease.complete(completedUsage ?? null);
        leaseSettled = true;
      }
      if (completedUsage) {
        input.onUsage(completedUsage);
      }
    } finally {
      if (lease && !leaseSettled) {
        await lease.fail().catch(() => {});
      }
    }
  };

  try {
    for (let step = 0; step < maxSteps; step++) {
      input.signal.throwIfAborted();
      emitter?.settleUnstartedCards();

      // Context compaction before model call (persisted for root; in-memory for subagent).
      if (messages.length >= 3) {
        const compacted = await maybeCompactHistory({
          contextWindow: input.contextWindow,
          existingSummary: summary,
          summaryThroughSeq,
          messages,
          messageSeqs,
          callSummaryModel: (summaryPrompt) =>
            meteredModelStream(
              [{ role: "user", content: summaryPrompt }],
              [],
              "You summarize conversation history accurately and concisely."
            ),
          onUsage: () => {
            // meteredModelStream already reports usage via input.onUsage.
          },
          threadStore: isSubagent ? undefined : input.threadStore,
          fence: isSubagent ? undefined : input.checkpointFence,
          sessionId: input.sessionId
        });
        if (compacted.compacted) {
          const droppedCount = messages.length - compacted.messages.length;
          currentUserIndex = Math.max(0, currentUserIndex - droppedCount);
          summary = compacted.summary;
          summaryThroughSeq = compacted.summaryThroughSeq;
          messages = compacted.messages;
          messageSeqs = compacted.messageSeqs;
        }
      }

      const modelMessages = assembleModelMessages(
        summary,
        messages,
        Math.min(currentUserIndex, messages.length),
        prefixTransient,
        prePromptTransient
      );

      const modelRunId = uuidv7();
      let assistantContent: AssistantContentBlock[] = [];
      let assistantProviderState: Extract<AgentMessage, { role: "assistant" }>["providerState"];
      let lastStopReason: ProviderStopReason = "unknown";

      for await (const ev of meteredModelStream(modelMessages, allTools, input.systemPrompt)) {
        input.signal.throwIfAborted();
        if (ev.type === "text_delta") {
          emitter?.emitTextDelta(ev.text);
        } else if (ev.type === "thinking_delta") {
          emitter?.emitThinkingDelta(ev.text);
        } else if (ev.type === "tool_call_delta") {
          emitter?.emitToolCallDelta(modelRunId, ev);
        } else if (ev.type === "message_complete") {
          assistantContent = ev.content;
          assistantProviderState = ev.providerState;
          lastStopReason = ev.stopReason;
        }
      }
      emitter?.onModelStepEnd();

      const assistantMsg: AgentMessage = {
        role: "assistant",
        content: assistantContent,
        ...(assistantProviderState ? { providerState: assistantProviderState } : {})
      };
      messages.push(assistantMsg);
      const lastAssistantText = assistantContent
        .filter((b) => b.type === "text")
        .map((b) => (b as { text: string }).text)
        .join("");

      const toolCalls = assistantContent.filter((b): b is ToolCallBlock => b.type === "tool_use");
      if (toolCalls.length > 0 && (lastStopReason === "max_tokens" || lastStopReason === "refusal")) {
        throw new ProviderHttpError(
          502,
          "Model response ended before completing tool calls.",
          input.provider
        );
      }
      if (toolCalls.length === 0) {
        if (!isSubagent && input.threadStore && input.checkpointFence) {
          const batch: AgentMessage[] = userPersisted ? [assistantMsg] : [userMessage, assistantMsg];
          const { lastSeq } = await input.threadStore.appendStep(input.checkpointFence, input.sessionId, {
            messages: batch
          });
          userPersisted = true;
          const firstSeq = lastSeq - batch.length + 1;
          for (let i = 0; i < batch.length; i++) messageSeqs.push(firstSeq + i);
        }
        emitter?.settleUnstartedCards();
        emitter?.flushOpenMessages(true);
        return lastAssistantText;
      }

      // ── Step tool preparation, argument validation, gating, approval, execution ──
      input.signal.throwIfAborted();
      const parallelConflicts = detectParallelMutationConflicts(toolCalls, input.workspace);
      const modelCallIdCounts = new Map<string, number>();
      for (const tc of toolCalls) {
        modelCallIdCounts.set(tc.id, (modelCallIdCounts.get(tc.id) ?? 0) + 1);
      }

      type PreparedCall = {
        call: ToolCallBlock;
        cleanArgs: Record<string, unknown>;
        serverCallId?: string;
        preDispatchError?: string;
        needsApproval: boolean;
        policyApproval?: PolicyApprovalProof;
      };

      const prepared: PreparedCall[] = await Promise.all(
        toolCalls.map(async (call) => {
          const conflictError = parallelConflicts.get(call.id);
          if (conflictError) {
            return { call, cleanArgs: call.args, preDispatchError: conflictError, needsApproval: false };
          }
          if (!input.mcpToolNames.has(call.name)) {
            const validationError = validateBuiltinToolArgs(call.name, call.args);
            if (validationError) {
              return { call, cleanArgs: call.args, preDispatchError: validationError, needsApproval: false };
            }
          }
          const gate = await evaluateToolApprovalGate({
            tenantId: input.tenantId,
            toolCallId: call.id,
            toolName: call.name,
            args: call.args,
            approvals: input.approvals,
            mcpToolNames: input.mcpToolNames,
            mcpToolServers: input.mcpToolServers,
            mcpToolFacts: input.mcpToolFacts,
            policyService: input.policyService,
            policyContext: input.policyContext
          });
          return {
            call,
            cleanArgs: gate.cleanArgs,
            needsApproval: gate.needsApproval,
            policyApproval: gate.policyApproval
          };
        })
      );

      // Show cards for root gated calls BEFORE emitting approval_required events.
      const gatedCalls = prepared.filter((p) => p.needsApproval);
      const approvedMap = new Map<PreparedCall, ApprovalDecision>();

      if (gatedCalls.length > 0) {
        input.signal.throwIfAborted();
        await input.requireExecution?.();
        emitter?.flushOpenMessages(false);
        const actions: PendingApprovalAction[] = gatedCalls.map((p) => {
          const isRootUnique = !isSubagent && modelCallIdCounts.get(p.call.id) === 1;
          let linkedCardId: string | undefined;
          if (isRootUnique && emitter) {
            linkedCardId = emitter.openToolCard({
              toolName: p.call.name,
              args: p.cleanArgs,
              modelCallId: p.call.id
            });
            p.serverCallId = linkedCardId;
          }
          return {
            name: p.call.name,
            args: p.cleanArgs,
            ...(isRootUnique ? { modelCallId: p.call.id } : {}),
            ...(linkedCardId ? { toolCallId: linkedCardId } : {}),
            ...(p.policyApproval ? { policyApproval: p.policyApproval } : {})
          };
        });

        const decisions = await input.awaitDecisions(actions, input.emit);
        input.signal.throwIfAborted();
        await input.requireExecution?.();

        gatedCalls.forEach((p, idx) => {
          const decision = decisions[idx] ?? { type: "reject" as const, message: "Declined." };
          approvedMap.set(p, decision);
          if (decision.type === "reject" && p.serverCallId && !input.signal.aborted) {
            emitter?.completeToolCard({
              serverCallId: p.serverCallId,
              status: "declined",
              output: decision.message ?? "Declined."
            });
          }
        });

        if (!input.signal.aborted) {
          await input.onApprovalRound?.(input.signal);
        }
        input.signal.throwIfAborted();
      }

      let latestTodos: TodoItem[] | undefined;

      const runnableCalls = prepared.filter(
        (p) => !p.preDispatchError && approvedMap.get(p)?.type !== "reject"
      );
      if (runnableCalls.length > 0) {
        const needsLiveToolContext = runnableCalls.some((p) => !input.mcpToolNames.has(p.call.name));
        if (gatedCalls.length > 0) {
          input.signal.throwIfAborted();
          if (needsLiveToolContext) {
            await input.requireLiveToolContext?.();
          }
        } else {
          await runAuthChecks(needsLiveToolContext);
        }
        input.spendingMeter?.assertAllowance();
      }

      // Persist [user (if first step), assistant] BEFORE dispatching runnable tools so
      // a crash, kill, or mid-step interrupt always leaves durable evidence of every
      // dispatched call (allowing next-turn recovery to surface an indeterminate outcome
      // instead of replaying external writes, and preventing duplicate user prompts).
      let prePersistedAssistant = false;
      if (!isSubagent && input.threadStore && input.checkpointFence && runnableCalls.length > 0) {
        const preBatch: AgentMessage[] = userPersisted ? [assistantMsg] : [userMessage, assistantMsg];
        const { lastSeq } = await input.threadStore.appendStep(input.checkpointFence, input.sessionId, {
          messages: preBatch
        });
        userPersisted = true;
        prePersistedAssistant = true;
        const firstSeq = lastSeq - preBatch.length + 1;
        for (let i = 0; i < preBatch.length; i++) messageSeqs.push(firstSeq + i);
      }

      const settledToolResults = await Promise.allSettled(
        prepared.map(async (p): Promise<AgentMessage> => {
          const { call, cleanArgs } = p;
          if (p.preDispatchError) {
            if (!isSubagent && emitter && call.name !== "write_todos") {
              const cardId = emitter.openToolCard({ toolName: call.name, args: cleanArgs, modelCallId: call.id });
              emitter.completeToolCard({ serverCallId: cardId, status: "failed", output: p.preDispatchError });
            }
            return { role: "tool", toolCallId: call.id, toolName: call.name, content: p.preDispatchError, isError: true };
          }

          const decision = approvedMap.get(p);
          if (decision?.type === "reject") {
            return {
              role: "tool",
              toolCallId: call.id,
              toolName: call.name,
              content: decision.message ?? "User denied permission.",
              isError: true
            };
          }

          const isMcp = input.mcpToolNames.has(call.name);

          // `write_todos` updates plan state via STATE_DELTA and shows no tool card.
          if (call.name === "write_todos") {
            const res = await raceWithAbort(executeWorkspaceTool(input.workspace, "write_todos", cleanArgs), input.signal);
            if (res.todos && !input.signal.aborted) {
              latestTodos = res.todos;
              emitter?.emitPlanDelta(res.todos);
            }
            return {
              role: "tool",
              toolCallId: call.id,
              toolName: call.name,
              content: res.content,
              isError: res.isError
            };
          }

          const cardId = !isSubagent && emitter
            ? emitter.openToolCard({
                serverCallId: p.serverCallId,
                toolName: call.name,
                args: cleanArgs,
                modelCallId: call.id
              })
            : undefined;

          // `render_ui` built-in
          if (call.name === GENERATIVE_UI_RENDER_TOOL) {
            const prior = emitter?.renderUi?.priorCompletedCalls() ?? [];
            const res = executeRenderUiTool(
              input.assistantMessageId,
              prior,
              cardId ?? call.id,
              cleanArgs,
              renderUiEnabled
            );
            if (cardId && !input.signal.aborted) {
              emitter?.completeToolCard({
                serverCallId: cardId,
                status: res.isError ? "failed" : "completed",
                output: res.output
              });
            }
            return {
              role: "tool",
              toolCallId: call.id,
              toolName: call.name,
              content: res.output,
              isError: res.isError
            };
          }

          // `task` subagent delegation
          if (call.name === "task" && !isSubagent) {
            const taskDescription = typeof cleanArgs.description === "string" ? cleanArgs.description : "";
            try {
              const subResult = await raceWithAbort(
                runAgentLoop({
                  ...input,
                  isSubagent: true,
                  maxSteps: SUBAGENT_MAX_STEPS,
                  promptText: taskDescription || "Complete the delegated task.",
                  initialHistory: undefined,
                  loadedThread: undefined,
                  generativeUiContext: null,
                  generativeUiTransport: undefined,
                  turnImages: undefined,
                  threadStore: undefined,
                  checkpointFence: undefined
                }),
                input.signal
              );
              const output = subResult || "(Subagent completed with no text output.)";
              if (cardId && !input.signal.aborted) {
                emitter?.completeToolCard({ serverCallId: cardId, status: "completed", output });
              }
              return { role: "tool", toolCallId: call.id, toolName: call.name, content: output };
            } catch (err) {
              if (err instanceof ModelRefusalError) {
                const notice = "The subagent stopped because the model refused the request.";
                if (cardId && !input.signal.aborted) {
                  emitter?.completeToolCard({ serverCallId: cardId, status: "completed", output: notice });
                }
                return { role: "tool", toolCallId: call.id, toolName: call.name, content: notice };
              }
              throw err;
            }
          }

          // MCP gateway tool
          if (isMcp && input.mcpClient) {
            const serverId = input.mcpToolServers.get(call.name)!;
            const effectiveContextId = p.policyApproval?.toolContextId ?? input.toolContextId;
            const invocation = effectiveContextId
              ? {
                  toolContextId: effectiveContextId,
                  ...(p.policyApproval ? { policyApprovalId: p.policyApproval.approvalId } : {})
                }
              : undefined;
            try {
              const mcpRes = await raceWithAbort(
                input.mcpClient.callTool({
                  serverId,
                  name: call.name,
                  args: cleanArgs,
                  invocation,
                  signal: input.signal
                }),
                input.signal
              );
              const formatted = formatMcpResultForCardAndModel(mcpRes);
              const finalText = await maybeOffloadLargeToolResult(input.workspace, call.id, call.name, formatted.text);
              if (cardId && !input.signal.aborted) {
                emitter?.completeToolCard({
                  serverCallId: cardId,
                  status: formatted.isError ? "failed" : "completed",
                  output: finalText,
                  mcpApp: formatted.mcpApp
                });
              }
              return {
                role: "tool",
                toolCallId: call.id,
                toolName: call.name,
                content: finalText,
                isError: formatted.isError
              };
            } catch (err) {
              if (isFatalToolError(err, input.signal)) throw err;
              const safeMsg = safeToolFailureText(err, call.name);
              if (cardId && !input.signal.aborted) {
                emitter?.completeToolCard({ serverCallId: cardId, status: "failed", output: safeMsg });
              }
              return {
                role: "tool",
                toolCallId: call.id,
                toolName: call.name,
                content: safeMsg,
                isError: true
              };
            }
          }

          // Built-in workspace / sandbox tool
          try {
            const wsRes = await raceWithAbort(executeWorkspaceTool(input.workspace, call.name, cleanArgs), input.signal);
            const finalContent =
              typeof wsRes.content === "string"
                ? await maybeOffloadLargeToolResult(input.workspace, call.id, call.name, wsRes.content)
                : wsRes.content;
            const commandFailed =
              call.name === "execute" &&
              wsRes.exitCode !== undefined &&
              wsRes.exitCode !== null &&
              wsRes.exitCode !== 0;
            const cardStatus = wsRes.isError || commandFailed ? "failed" : "completed";
            if (cardId && !input.signal.aborted) {
              const cardText =
                typeof finalContent === "string"
                  ? finalContent
                  : finalContent.map((b) => (b.type === "text" ? b.text : "[image]")).join("\n");
              emitter?.completeToolCard({
                serverCallId: cardId,
                status: cardStatus,
                output: cardText
              });
            }
            return {
              role: "tool",
              toolCallId: call.id,
              toolName: call.name,
              content: finalContent,
              isError: wsRes.isError
            };
          } catch (err) {
            if (isFatalToolError(err, input.signal)) throw err;
            const safeMsg = safeToolFailureText(err, call.name);
            if (cardId && !input.signal.aborted) {
              emitter?.completeToolCard({ serverCallId: cardId, status: "failed", output: safeMsg });
            }
            return {
              role: "tool",
              toolCallId: call.id,
              toolName: call.name,
              content: safeMsg,
              isError: true
            };
          }
        })
      );

      let firstFatalError: unknown;
      let hasFatalError = false;
      const toolResults: AgentMessage[] = settledToolResults.map((settled, idx) => {
        if (settled.status === "fulfilled") return settled.value;
        if (!hasFatalError) {
          hasFatalError = true;
          firstFatalError = settled.reason;
        }
        const call = prepared[idx]!.call;
        return {
          role: "tool" as const,
          toolCallId: call.id,
          toolName: call.name,
          content: UNKNOWN_OUTCOME_TEXT,
          isError: true
        };
      });

      messages.push(...toolResults);

      // Persist tool results (plus assistant/user if not pre-persisted) + todos + virtual file mutations.
      if (!isSubagent && input.threadStore && input.checkpointFence) {
        const batch: AgentMessage[] = prePersistedAssistant
          ? toolResults
          : userPersisted
            ? [assistantMsg, ...toolResults]
            : [userMessage, assistantMsg, ...toolResults];
        const fileMutations = input.stateWorkspace?.drainMutations() ?? [];
        const persist = input.threadStore.appendStep(input.checkpointFence, input.sessionId, {
          messages: batch,
          ...(latestTodos !== undefined ? { todos: latestTodos } : {}),
          ...(fileMutations.length > 0 ? { fileMutations } : {})
        });
        if (hasFatalError) {
          await persist
            .then(({ lastSeq }) => {
              userPersisted = true;
              const firstSeq = lastSeq - batch.length + 1;
              for (let i = 0; i < batch.length; i++) messageSeqs.push(firstSeq + i);
            })
            .catch(() => {});
          throw firstFatalError;
        }
        const { lastSeq } = await persist;
        userPersisted = true;
        const firstSeq = lastSeq - batch.length + 1;
        for (let i = 0; i < batch.length; i++) {
          messageSeqs.push(firstSeq + i);
        }
      } else if (hasFatalError) {
        throw firstFatalError;
      }
    }

    throw new GraphRecursionError(maxSteps);
  } catch (err) {
    // If step 0 failed/aborted before persisting the user message, preserve it
    // best-effort under the execution fence so a follow-up ("try again") has context.
    if (!userPersisted && !isSubagent && input.threadStore && input.checkpointFence) {
      await input.threadStore
        .appendStep(input.checkpointFence, input.sessionId, { messages: [userMessage] })
        .catch(() => {});
    }
    emitter?.flushOpenMessages(true);
    throw err;
  }
}

const FATAL_TOOL_ERROR_NAMES = new Set([
  "AbortError",
  "SessionExecutionError",
  "ModelSpendingError",
  "ToolContextUnverifiedError",
  "SandboxNetworkPolicyError",
  "SandboxNetworkPolicyUnconfirmedError",
  "SandboxTurnEndedError"
]);

function isFatalToolError(err: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  for (let cur: unknown = err; cur instanceof Error; cur = cur.cause) {
    if (
      cur instanceof SessionExecutionError ||
      cur instanceof ModelSpendingError ||
      cur instanceof SandboxNetworkPolicyError ||
      cur instanceof SandboxNetworkPolicyUnconfirmedError ||
      FATAL_TOOL_ERROR_NAMES.has(cur.name)
    ) {
      return true;
    }
  }
  return false;
}

function safeToolFailureText(err: unknown, toolName: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  const cleaned = redactSecrets(raw.trim()).slice(0, 500);
  return cleaned ? `Error executing '${toolName}': ${cleaned}` : `Error executing '${toolName}'.`;
}
