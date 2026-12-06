// Production DeepAgentsRuntimeFactory: compiles a deepagentsjs agent with
// initChatModel, the shared Postgres checkpointer, the lazy E2B sandbox
// backend, MCP gateway tools, and interrupt-based HITL approvals.
//
// MCP: GatewayMcpClient speaks streamable HTTP to the platform
// gateway (/mcp/:serverId) with the session's Bearer rt_* token, in a header
// only, never in `?token=`. The client reads the per-turn toolContextId and any
// approval proof from backend refs at CALL time and sends them in the
// request's `_meta`, so it never needs rebuilding between turns.
//
// Approvals: `interruptOn` (langchain humanInTheLoopMiddleware)
// pauses BEFORE tool execution and checkpoints. It holds no promise and needs
// no in-sandbox bridge. The adapter detects the pending interrupt after the
// stream ends, runs the approval round-trip, and resumes with a Command.
// Each gated call's HITL description carries the model's call ID, so a
// pending action of the main agent names its proposed call (`modelCallId`).

import { MemorySaver, Command, type BaseCheckpointSaver } from "@langchain/langgraph";
import { executionAuthorizationMiddleware, toolContextLivenessMiddleware } from "./execution-authorization-middleware.js";
import type { ServerTool, StructuredTool } from "@langchain/core/tools";
import { initChatModel, createMiddleware } from "langchain";
import { AsyncCaller } from "@langchain/core/utils/async_caller";
import { CompositeBackend, StateBackend, createDeepAgent } from "deepagents";

import type { ModelProvider } from "@cogniplane/shared-types";
import { MODEL_PROVIDERS, MODEL_PROVIDER_META } from "@cogniplane/shared-types";

import { AVAILABLE_MODELS } from "../../domain/models.js";
import type { RuntimeReasoningEffort } from "../../runtime-contracts.js";
import { deriveActionSeverity } from "../mcp/policy-gate.js";
import {
  stripPolicyApprovalMetadata,
  withoutPolicyApprovalMetadata
} from "../policy/policy-approval-proof.js";

import { E2bDeepAgentsSandbox } from "./deep-agents-e2b-backend.js";
import { GatewayMcpClient } from "./gateway-mcp-client.js";
import { hitlCallDescription, modelCallIdOf, PolicyProofLedger } from "./policy-proof-ledger.js";
import { memoryContextMiddleware, memoryContextSchema } from "./memory-context-middleware.js";
import { generativeUiContextMiddleware, generativeUiContextSchema } from "./generative-ui-context-middleware.js";
import { projectInstructionsContextSchema, projectInstructionsMiddleware } from "./project-instructions-middleware.js";
import { turnImagesContextSchema, turnImagesMiddleware } from "./turn-images-middleware.js";
import { CurrentSkillsCheckpointer } from "./current-skills-checkpointer.js";
import { SKILLS_LIBRARY_PREFIX, createSkillsLibraryBackend } from "./deep-agents-skills-library.js";
import type {
  DeepAgentsGraph,
  DeepAgentsPendingAction,
  DeepAgentsRuntimeFactory,
  DeepAgentsSessionRuntime
} from "./deep-agents-types.js";

/**
 * Resolves the construction facts for an AVAILABLE_MODELS id:
 *   - `provider` — the public provider id (drives credential resolution).
 *   - `initModelId` — the LangChain `initChatModel` string
 *     ("<initPrefix>:<vendorModel>"). The initPrefix is NOT always the public
 *     provider ("openrouter" → "openai", "google" → "google-genai").
 *   - `baseUrl` — OpenAI-client base URL override (OpenRouter); null otherwise.
 *
 * The catalog id is namespaced "<catalogPrefix>/<vendorModel>" (e.g.
 * "deepagents/claude-sonnet-5", "openai/gpt-5.4",
 * "openrouter/meta-llama/llama-4-70b"). Only the FIRST path segment is the
 * namespace; the remainder is the vendor model id (which may itself contain
 * slashes, as OpenRouter ids do). The provider comes from the catalog entry,
 * not the namespace, so a mislabeled namespace can't pick the wrong client.
 */
export function resolveModelConstruction(modelId: string): {
  provider: ModelProvider;
  /** Bare vendor model id (namespace stripped; inner slashes preserved). */
  vendorModel: string;
  initModelId: string;
  baseUrl: string | null;
} {
  const entry = AVAILABLE_MODELS.find((m) => m.id === modelId);
  const slash = modelId.indexOf("/");
  const namespace = slash === -1 ? null : modelId.slice(0, slash);
  // Provider resolution order:
  //   1. the static catalog entry (builtin models — namespace may be a legacy
  //      alias like "deepagents", so the entry is authoritative),
  //   2. the id's namespace when it names a provider — admin-added custom
  //      models (tenant_custom_models) are constructed server-side as
  //      "<provider>/<vendorModelId>" exactly so this lookup needs no DB call,
  //   3. Anthropic as the never-throw fallback (legacy/test paths); the
  //      resolver validates ids upstream.
  const provider: ModelProvider =
    entry?.provider ??
    (namespace && (MODEL_PROVIDERS as readonly string[]).includes(namespace)
      ? (namespace as ModelProvider)
      : "anthropic");
  const meta = MODEL_PROVIDER_META[provider];
  const vendorModel = slash === -1 ? modelId : modelId.slice(slash + 1);
  return {
    provider,
    vendorModel,
    initModelId: `${meta.initPrefix}:${vendorModel}`,
    baseUrl: meta.baseUrl
  };
}

/**
 * Thrown by getAgentForModel when the selected model's provider has no
 * configured key. The adapter maps this to a client-safe turn failure.
 */
export class ProviderKeyMissingError extends Error {
  // 400 so clientSafeTurnFailureMessage passes the message through as
  // user-actionable (configure a key) rather than collapsing it to a generic
  // internal-failure string.
  readonly statusCode = 400;
  constructor(public readonly provider: ModelProvider) {
    super(
      `No API key is configured for the "${provider}" model provider. ` +
        `Add a ${provider} API key in organization settings or choose a different model.`
    );
    this.name = "ProviderKeyMissingError";
  }
}

/**
 * The AsyncCaller hook that runs after each failed provider request. It keeps
 * the default decision (a hook error stops the retries) and then checks the
 * tool context, so a dead context gets no more requests. The check runs before
 * the wait between two requests, not after it.
 */
export function checkBeforeRetry(check: () => Promise<void>): (error: unknown) => Promise<void> {
  const caller = new DefaultRetryDecision({});
  return async (error) => {
    await caller.decide(error);
    await check();
  };
}

/** The default AsyncCaller decision: it throws for an error that must not be retried. */
class DefaultRetryDecision extends AsyncCaller {
  decide(error: unknown): unknown {
    return this.onFailedAttempt?.(error);
  }
}

/**
 * initChatModel base-URL option shaped per provider client. Each LangChain
 * chat client names this option differently. Critically for OpenAI/OpenRouter,
 * the OpenAI client IGNORES a top-level `baseUrl`/`baseURL`. It only reads
 * `configuration.baseURL` (verified against @langchain/openai). Returns an
 * empty object when no override applies (each client hits its own default).
 */
export function buildProviderBaseUrlOptions(
  provider: ModelProvider,
  baseUrl: string | null
): Record<string, unknown> {
  if (!baseUrl) return {};
  const prefix = MODEL_PROVIDER_META[provider].initPrefix;
  switch (prefix) {
    case "anthropic":
      return { anthropicApiUrl: baseUrl };
    case "openai":
      // Includes OpenRouter (rides the OpenAI client). Must be nested under
      // `configuration`, not a top-level baseURL.
      return { configuration: { baseURL: baseUrl } };
    case "google-genai":
      return { baseUrl };
    default:
      return unreachableMapping(prefix);
  }
}

/**
 * initChatModel options that pin native OpenAI models to the Responses API.
 *
 * ChatOpenAI picks Chat Completions or Responses per model through a hardcoded
 * allowlist (`_modelPrefersResponsesAPI`). The allowlist lags new releases. The
 * GPT-5.6 family is not in it as of @langchain/openai 1.5.3. For those models,
 * OpenAI rejects function tools with `reasoning_effort` on /v1/chat/completions
 * ("use /v1/responses or set reasoning_effort to 'none'"). The Responses API is
 * OpenAI's recommended path for all GPT-5.x. So this function forces it for the
 * whole native-OpenAI catalog and does not chase the family list.
 *
 * Keyed on the provider, NOT the initPrefix: OpenRouter and Z.AI ride the
 * OpenAI client but their gateways speak Chat Completions.
 */
export function buildOpenAiResponsesApiOptions(
  provider: ModelProvider
): Record<string, unknown> {
  return provider === "openai" ? { useResponsesApi: true } : {};
}

/**
 * initChatModel options that bake reasoning effort into the chat model, shaped
 * per provider client. Each SDK names its knob differently and
 * accepts a different value set:
 *
 * - Anthropic (`@langchain/anthropic`): `outputConfig.effort` takes
 *   low/medium/high/xhigh/max and `thinking: { type: "adaptive" }` turns on
 *   extended thinking. `none` disables thinking (no outputConfig, no thinking).
 * - OpenAI (`@langchain/openai`, also OpenRouter): `reasoning.effort` takes
 *   none/minimal/low/medium/high/xhigh directly — pass the level through.
 * - Google (`@langchain/google-genai`): `thinkingConfig.thinkingLevel` takes
 *   LOW/MEDIUM/HIGH; `none` sets `thinkingBudget: 0` to disable thinking.
 *
 * The mapping comes from `MODEL_PROVIDER_META[provider].reasoningEffort`, a
 * required field, and the switch has a `never` check: a new provider or a new
 * mapping fails to compile until it has a branch. `"unsupported"` and a turn
 * without effort return an empty object, so the client keeps its own default.
 * Effort levels a provider can't express are clamped to its nearest supported
 * level.
 */
export function applyReasoningEffort(
  provider: ModelProvider,
  effort: RuntimeReasoningEffort | null | undefined
): Record<string, unknown> {
  if (!effort) return {};
  const mapping = MODEL_PROVIDER_META[provider].reasoningEffort;
  switch (mapping) {
    case "anthropic": {
      if (effort === "none") return {};
      // Anthropic's effort scale starts at "low"; "minimal" clamps up to it.
      const anthropicEffort = effort === "minimal" ? "low" : effort;
      return {
        thinking: { type: "adaptive" },
        outputConfig: { effort: anthropicEffort }
      };
    }
    case "openai":
      // OpenAI, and the providers that ride its client (OpenRouter, Z.AI).
      // OpenAI's ReasoningEffort enum covers none/minimal/low/medium/high/xhigh,
      // so the level passes through.
      return { reasoning: { effort } };
    case "google": {
      if (effort === "none") return { thinkingConfig: { thinkingBudget: 0 } };
      // Gemini thinkingLevel is LOW/MEDIUM/HIGH; minimal→LOW, xhigh/max→HIGH.
      const level =
        effort === "minimal" || effort === "low"
          ? "LOW"
          : effort === "medium"
            ? "MEDIUM"
            : "HIGH";
      return { thinkingConfig: { thinkingLevel: level } };
    }
    case "unsupported":
      return {};
    default:
      return unreachableMapping(mapping);
  }
}

function unreachableMapping(value: never): never {
  throw new Error(`No mapping for provider option ${String(value)}.`);
}

/** Built-in Deep Agents tools that mutate state — gated whenever approvals are on. */
const MUTATING_BUILTIN_TOOLS = ["execute", "write_file", "edit_file", "delete"];
/**
 * Read-only built-ins. They are gated only when the tenant turned OFF
 * autoApproveReadOnlyTools. That flag is the explicit "prompt me even for
 * reads" posture: every tool is gated, and the read-only bypass is opt-in.
 * `write_todos` (plan state) and `task`
 * (subagent dispatch; its inner tool calls are gated individually) stay
 * ungated.
 */
const READ_ONLY_BUILTIN_TOOLS = ["ls", "read_file", "glob", "grep"];

/**
 * The graph task that holds an interrupt of the main agent's HITL middleware
 * (langchain@1.5 `${middleware.name}.after_model`). An interrupt raised inside
 * delegated work surfaces under the `tools` task instead: its calls come from
 * another model message, whose call IDs can equal the main agent's.
 * deep-agents-graph.test.ts pins both names.
 */
export const MAIN_AGENT_APPROVAL_TASK = "HumanInTheLoopMiddleware.after_model";

/**
 * Names we refuse to let an MCP server claim — pinned to deepagents@1.13.3
 * (BUILTIN_TOOL_NAMES in agent.ts = FILESYSTEM_TOOL_NAMES +
 * ASYNC_TASK_TOOL_NAMES + task; the library does not export the constant, so
 * re-check on every SDK bump — deep-agents-graph.test.ts pins this list
 * against createDeepAgent's actual collision check). An MCP tool with one of
 * those names would make createDeepAgent throw TOOL_NAME_COLLISION and brick
 * the session, so such tools (possible via proxy MCP servers exposing
 * arbitrary upstream names) are dropped at load time with a warning instead.
 *
 * `write_todos` is deliberately reserved beyond the library's own set: 1.12.0
 * dropped it from BUILTIN_TOOL_NAMES, but the tool still ships via langchain's
 * todoListMiddleware and drives the plan pane, so an MCP server exposing that
 * name would silently shadow it rather than fail loudly.
 */
export const RESERVED_BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...MUTATING_BUILTIN_TOOLS,
  ...READ_ONLY_BUILTIN_TOOLS,
  "task",
  "write_todos",
  "render_ui",
  "start_async_task",
  "check_async_task",
  "update_async_task",
  "cancel_async_task",
  "list_async_tasks"
]);

type LangchainToolLike = {
  name: string;
  description?: string;
  schema?: unknown;
  metadata?: { annotations?: { readOnlyHint?: boolean } };
  invoke: (args: Record<string, unknown>) => Promise<unknown>;
};

export const createDeepAgentsSessionRuntime: DeepAgentsRuntimeFactory = (init) => {
  // When wired, all sessions share one durable PostgresSaver. Conversations then
  // resume across process restarts. Otherwise a per-session MemorySaver is the
  // fallback. Either way the runtime reuses the same instance across model
  // rebuilds, so a per-turn model switch keeps the thread history.
  const saver = (init.checkpointer as BaseCheckpointSaver | undefined) ?? new MemorySaver();
  const checkpointer = new CurrentSkillsCheckpointer(saver);
  // Construct a lazy sandbox handle when shell is enabled, including after a
  // policy refresh. Disabling detaches it; re-enabling reuses its files.
  const createSandbox = (options: NonNullable<typeof init.e2b>) => new E2bDeepAgentsSandbox({
    apiKey: options.apiKey, templateId: options.templateId,
    sandboxTimeoutMs: options.sandboxTimeoutMs, executeTimeoutMs: options.executeTimeoutMs,
    workspacePath: init.workspacePath, sessionId: init.sessionId, runtimeId: init.runtimeId,
    onSandboxRecreated: init.onSandboxRecreated, sandboxBinding: init.sandboxBinding,
    resolveNetworkPolicy: options.resolveNetworkPolicy,
    networkConfirmTimeoutMs: options.networkConfirmTimeoutMs, networkRequestTimeoutMs: options.networkRequestTimeoutMs,
    maxFileReadBytes: options.maxFileReadBytes,
    // The session lease is checked in the database before a sandbox that does not match the policy is killed.
    requireOwnership: init.requireExecution,
    logger: init.logger
  });
  let sandbox = init.e2b ? createSandbox(init.e2b) : null;

  // Skills library: a CompositeBackend route serves enabled skills read-only at
  // /skills/. The native deepagents skills middleware (`skills` param below)
  // surfaces them to the model with progressive disclosure. Routing, instead of
  // staging files into the sandbox, keeps the sandbox lazy (chat-only sessions
  // with skills still never create one) and the library immutable. When the
  // default backend is the sandbox, CompositeBackend still delegates `execute`
  // to it and exposes its non-empty `id`, so the execute tool stays available.
  // Without a sandbox the composite wraps the same per-run StateBackend that
  // the library would default to, and its empty `id` keeps execute hidden.
  let skillsFiles = init.skillsLibraryFiles ?? {};
  let allowCommandExecution = Boolean(sandbox);
  const buildBackend = () => {
    const skillsRoutes = { [SKILLS_LIBRARY_PREFIX]: createSkillsLibraryBackend(skillsFiles) };
    return sandbox && allowCommandExecution
      ? new CompositeBackend(sandbox, skillsRoutes)
      : // Mirrors createDeepAgent's default backend factory — StateBackend
        // needs the per-run config, so the composite is built per resolve.
        (config: { state: unknown }) =>
          new CompositeBackend(new StateBackend(config as ConstructorParameters<typeof StateBackend>[0]), skillsRoutes);
  };
  let backend = buildBackend();

  const toolContextRef = init.toolContextRef ?? { current: null };
  const policyContextRef = init.policyContextRef ?? { current: null };
  const policyProofs = new PolicyProofLedger();
  const mcpToolNames = new Set<string>();
  const mcpToolServers = new Map<string, string>();
  const mcpToolFacts = new Map<string, {
    readOnly: boolean; category: string; fromManagedServer: boolean; requiresUserApproval?: boolean
  }>();
  let mcpClient: GatewayMcpClient | null = null;
  let mcpToolsPromise: Promise<LangchainToolLike[]> | null = null;
  // Cached compiled agent, keyed by BOTH the model id and the reasoning effort
  // — effort is baked into the chat model at construction, so a change to
  // either invalidates the cache and rebuilds.
  let compiled: {
    modelId: string;
    effort: RuntimeReasoningEffort | null;
    // Retries are set on the chat model, so a change of reservation rebuilds too.
    metered: boolean;
    agent: DeepAgentsGraph;
    streamingAgent: DeepAgentsGraph;
  } | null = null;

  // Path-semantics glue (verified live): the deepagents file tools go through
  // our backend, which roots "/" at the session workspace — but `execute`
  // shell commands see the REAL sandbox filesystem, where "/" is not
  // writable. Relative paths resolve identically on both sides (file tools
  // resolve against the workspace; execute runs with cwd = workspace), so
  // steer the model to relative paths.
  const workspaceNote = () => sandbox && allowCommandExecution
    ? [
        "## Workspace",
        "",
        `Your working directory is ${init.workspacePath}. Shell commands run there,`,
        "and file tools resolve paths against it. ALWAYS use relative paths (e.g.",
        "`sales.csv`, `artifacts/chart.png`) in both shell commands and file tools",
        "so they refer to the same files. Never write to filesystem-root paths",
        'like "/file.txt".',
        // The transcript of a project chat can name files that an earlier turn
        // wrote, and those files are gone (createOrRefreshSession in the adapter).
        ...(init.workspaceLifetime === "turn"
          ? [
              "",
              "This is a project chat. Each turn starts with a new workspace. It holds only",
              "the artifacts copied in for this turn. Files written in earlier turns are gone,",
              "even when earlier messages name them. Create a file again before you use it.",
              "To keep a file after this turn, save it as an artifact or in the project library."
            ]
          : []),
        ...(skillsFiles
          ? [
              "",
              `The read-only skills library at ${SKILLS_LIBRARY_PREFIX} is served by the`,
              "file tools only (ls, read_file, grep, glob) — shell commands cannot see",
              "it. To run a skill's script, read_file it and re-create it in the",
              "workspace first."
            ]
          : [])
      ].join("\n")
    : null;
  let baseSystemPrompt = init.systemPrompt;
  const buildSystemPrompt = () => [baseSystemPrompt, workspaceNote()].filter(Boolean).join("\n\n") || null;
  let systemPrompt = buildSystemPrompt();
  let mcpServers = init.mcpServers ?? [];
  let approvals = init.approvals;


  /**
   * Load gateway tools once per session. The Bearer token is session-scoped;
   * only toolContextId rotates per turn, read below at call time. A load
   * failure from an individual server logs a warning and skips that server's
   * tools. Client construction errors still propagate.
   */
  const loadMcpTools = (): Promise<LangchainToolLike[]> => {
    if (mcpToolsPromise) return mcpToolsPromise;
    const servers = mcpServers;
    if (servers.length === 0) {
      mcpToolsPromise = Promise.resolve([]);
      return mcpToolsPromise;
    }
    // The trusted values of one call, read when the call runs. A proof binds the
    // exact tool, server, arguments and call ID, and it carries the tool context
    // that it was made in. Without a proof, the CURRENT turn's context applies.
    // The managed schemas expose `toolContextId`, so the model writes one into
    // the arguments. That value stays a plain argument. The gateway takes the
    // context from `_meta`, never from the model.
    mcpClient = new GatewayMcpClient({
      servers,
      resolveInvocation: ({ name, serverId, args, toolCallId }) => {
        const proof = policyProofs.forDispatch(toolCallId, { name, serverId, args });
        const toolContextId = proof?.toolContextId ?? toolContextRef.current;
        if (!toolContextId) return undefined;
        return { toolContextId, ...(proof ? { policyApprovalId: proof.approvalId } : {}) };
      },
      logger: init.logger,
      sessionId: init.sessionId
    });
    const client = mcpClient;
    mcpToolsPromise = (async () => {
      const tools: LangchainToolLike[] = [];
      // Per-server loads so (a) tool→server attribution is recorded (the
      // adapter library does not put the server name anywhere on the tool)
      // and (b) one broken server degrades to a warning, not zero MCP tools.
      const toolsets = new Map((await client.loadTools()).map(({ serverId, tools }) => [serverId, tools]));
      for (const server of servers) {
        const serverTools = (toolsets.get(server.id) ?? []) as unknown as LangchainToolLike[];
        for (const tool of serverTools) {
          if (RESERVED_BUILTIN_TOOL_NAMES.has(tool.name)) {
            init.logger.warn(
              { toolName: tool.name, serverId: server.id, sessionId: init.sessionId },
              "MCP tool name collides with a Deep Agents built-in tool; dropped"
            );
            continue;
          }
          if (mcpToolNames.has(tool.name)) {
            init.logger.warn(
              {
                toolName: tool.name,
                serverId: server.id,
                firstServerId: mcpToolServers.get(tool.name),
                sessionId: init.sessionId
              },
              "Duplicate MCP tool name across gateway servers; keeping the first"
            );
            continue;
          }
          mcpToolNames.add(tool.name);
          mcpToolServers.set(tool.name, server.id);
          const managedFacts =
            server.mode === "managed" ? init.managedToolFacts?.[tool.name] : undefined;
          mcpToolFacts.set(tool.name, {
            readOnly: managedFacts?.readOnly ?? tool.metadata?.annotations?.readOnlyHint === true,
            category: managedFacts?.category ?? server.id,
            fromManagedServer: server.mode === "managed",
            // Only our own managed tools can ask for it. A proxy tool that reuses the name cannot.
            requiresUserApproval: managedFacts?.requiresUserApproval === true
          });
          tools.push(tool);
        }
      }
      return tools;
    })();
    return mcpToolsPromise;
  };

  const runtime: DeepAgentsSessionRuntime = {
    setApprovalSettings(next) {
      if (
        approvals?.gate !== next.gate ||
        approvals?.autoApproveReadOnly !== next.autoApproveReadOnly
      ) {
        // Approval configuration is captured when the graph is compiled. Keep
        // the MCP client and sandbox warm, but rebuild the graph for the next
        // turn so a project setting never changes an active graph in place.
        compiled = null;
        policyProofs.reset();
      }
      approvals = next;
    },
    async refreshCapabilities(next) {
      const nextAllowCommandExecution = next.allowCommandExecution ?? allowCommandExecution;
      const sandboxOptions = next.e2b ?? init.e2b;
      if (nextAllowCommandExecution && !sandbox && !sandboxOptions) {
        throw new Error("Cannot enable command execution without sandbox configuration");
      }
      await mcpClient?.close();
      mcpClient = null;
      mcpToolsPromise = null;
      // Rebuild the native skills middleware too: it caches its listing in a closure.
      compiled = null;
      mcpToolNames.clear();
      mcpToolServers.clear();
      mcpToolFacts.clear();
      policyProofs.reset();
      mcpServers = next.mcpServers;
      if (next.approvals) approvals = next.approvals;
      allowCommandExecution = nextAllowCommandExecution;
      if (allowCommandExecution && !sandbox && sandboxOptions) sandbox = createSandbox(sandboxOptions);
      if (next.systemPrompt !== undefined) baseSystemPrompt = next.systemPrompt;
      systemPrompt = buildSystemPrompt();
      skillsFiles = next.skillsLibraryFiles;
      backend = buildBackend();
      syncSandboxAccess();
    },
    async getAgentForModel(
      modelId: string,
      effort?: RuntimeReasoningEffort | null
    ): Promise<DeepAgentsGraph> {
      const normalizedEffort = effort ?? null;
      const metered = init.hasSpendingReservation?.() ?? false;
      if (compiled && compiled.modelId === modelId && compiled.effort === normalizedEffort && compiled.metered === metered) {
        return compiled.streamingAgent;
      }

      // Provider + init string are known only now (the model is selected
      // per-turn); resolve the credential for THIS provider.
      const { provider, initModelId, baseUrl } = resolveModelConstruction(modelId);
      const [apiKey, mcpTools] = await Promise.all([
        init.resolveProviderKey(provider),
        loadMcpTools()
      ]);
      if (!apiKey) {
        // Client-safe: the adapter surfaces provider-key errors as a 400-style
        // turn failure rather than a generic internal error.
        throw new ProviderKeyMissingError(provider);
      }

      // Base URL precedence: an explicit test/proxy override wins, else the
      // provider default (OpenRouter's OpenAI base URL, null otherwise).
      const overrideBaseUrl = init.providerBaseUrls?.[provider] ?? null;
      const effectiveBaseUrl = overrideBaseUrl ?? baseUrl;
      const model = await initChatModel(initModelId, {
        apiKey,
        // Provider retries cannot supply separate usage records for failed attempts.
        // Turn them off only when a reservation meters this turn.
        ...(metered ? { maxRetries: 0 } : {}),
        // The model start callback checks the tool context once per call.
        // The client retries a failed request itself (AsyncCaller), so check
        // again after each failed attempt, before the next request.
        ...(!metered && init.requireLiveToolContext
          ? { onFailedAttempt: checkBeforeRetry(init.requireLiveToolContext) } : {}),
        // The in-process loop calls each provider's API DIRECTLY; usage is
        // accounted from stream usage_metadata.
        ...buildProviderBaseUrlOptions(provider, effectiveBaseUrl),
        // Native OpenAI models must use the Responses API — Chat Completions
        // rejects tools + reasoning_effort for newer families (GPT-5.6).
        ...buildOpenAiResponsesApiOptions(provider),
        // Reasoning effort baked in per provider. Empty object when
        // the model has no effort selected, so the client keeps its default.
        ...applyReasoningEffort(provider, normalizedEffort)
      });

      const interruptOn = buildInterruptOn({
        approvals: approvals && {
          ...approvals,
          // Native read-only exemptions belong to the managed implementation.
          readOnlyToolNames: approvals.readOnlyToolNames.filter((name) => mcpToolFacts.get(name)?.fromManagedServer)
        },
        mcpToolNames: [...mcpToolNames],
        policy: init.policyService
          ? {
              tenantId: init.tenantId,
              policyService: init.policyService,
              contextRef: policyContextRef,
              toolServers: mcpToolServers,
              toolFacts: mcpToolFacts,
              proofs: policyProofs
            }
          : undefined,
        durableWrites: {
          toolNames: new Set([...mcpToolFacts].filter(([, facts]) => facts.requiresUserApproval).map(([name]) => name)),
          toolServers: mcpToolServers,
          contextRef: policyContextRef,
          proofs: policyProofs
        }
      });

      // The tools cast bridges our structural LangchainToolLike view back to
      // the library's tool union (the tools really are DynamicStructuredTools
      // from @langchain/mcp-adapters' loadMcpTools).
      const executionMiddleware = init.requireExecution ? executionAuthorizationMiddleware(init.requireExecution) : null;
      // After the execution check, so a turn whose project access ended keeps that error.
      const livenessMiddleware = init.requireLiveToolContext
        ? toolContextLivenessMiddleware(init.requireLiveToolContext, (toolName) => mcpToolNames.has(toolName)) : null;
      const spendingMiddleware = init.requireSpendingAllowance ? createMiddleware({
        name: "ModelSpendingToolGuard",
        wrapToolCall: async (request, handler) => {
          request.runtime.signal?.throwIfAborted();
          init.requireSpendingAllowance!();
          return handler(request);
        }
      }) : null;
      const guards = [executionMiddleware, livenessMiddleware, spendingMiddleware].filter((guard) => guard !== null);
      const agent = createDeepAgent({
        model,
        checkpointer,
        ...(mcpTools.length > 0 ? { tools: mcpTools as unknown as ServerTool[] } : {}),
        ...(interruptOn ? { interruptOn } : {}),
        ...(backend ? { backend } : {}),
        // Native skills middleware: lists name/description/path in the system
        // prompt; the model reads SKILL.md (and companions) on demand through
        // the composite backend's /skills/ route.
        skills: [SKILLS_LIBRARY_PREFIX],
        contextSchema: projectInstructionsContextSchema.extend(memoryContextSchema.shape)
          .extend(generativeUiContextSchema.shape).extend(turnImagesContextSchema.shape),
        middleware: [...guards, projectInstructionsMiddleware, memoryContextMiddleware, generativeUiContextMiddleware,
          turnImagesMiddleware],
        // deepagents does not append new custom middleware to its default
        // general-purpose agent (it merges with `appendNew: false`). Supply the
        // guards, the project instructions and the memory context explicitly for
        // delegated work, also when there are no guards. The override still
        // inherits the root `interruptOn` through the SDK's `defaultInterruptOn`.
        // The images of the turn stay with the root agent, which gives a
        // subagent what it needs in the task text.
        subagents: [{
          name: "general-purpose", description: "Delegate a task using the current turn's permissions.",
          systemPrompt: systemPrompt ?? "Complete the delegated task using the available tools.",
          tools: mcpTools as unknown as StructuredTool[], skills: [SKILLS_LIBRARY_PREFIX],
          middleware: [...guards, projectInstructionsMiddleware, memoryContextMiddleware]
        }],
        ...(systemPrompt ? { systemPrompt } : {})
      }) as unknown as DeepAgentsGraph;

      const graphSandbox = allowCommandExecution ? sandbox : null;
      const streamingAgent: DeepAgentsGraph = {
        streamEvents(input, config) {
          if (!(input instanceof Command)) policyProofs.reset();
          // Middleware can await a tool or a history read before writing to the shared backend.
          return graphSandbox
            ? graphSandbox.scopeToCurrentTurn(() => agent.streamEvents(input, config))
            : agent.streamEvents(input, config);
        }
      };
      compiled = { modelId, effort: normalizedEffort, metered, agent, streamingAgent };
      return streamingAgent;
    },
    async getPendingActions(threadId: string): Promise<DeepAgentsPendingAction[]> {
      if (!compiled) return [];
      const agent = compiled.agent as unknown as {
        getState: (config: { configurable: { thread_id: string } }) => Promise<unknown>;
      };
      const snapshot = (await agent.getState({ configurable: { thread_id: threadId } })) as {
        tasks?: Array<{ name?: string; interrupts?: Array<{ id?: string; value?: unknown }> }>;
      } | null;
      const actions: DeepAgentsPendingAction[] = [];
      for (const task of snapshot?.tasks ?? []) {
        const mainAgent = task.name === MAIN_AGENT_APPROVAL_TASK;
        for (const interruptEntry of task.interrupts ?? []) {
          const value = interruptEntry.value as
            | { actionRequests?: Array<{ name?: string; args?: Record<string, unknown>; description?: string }> }
            | undefined;
          for (const request of value?.actionRequests ?? []) {
            if (typeof request.name !== "string") continue;
            const args = request.args ?? {};
            const policyApproval = policyProofs.forAction({
              name: request.name, serverId: mcpToolServers.get(request.name), args, description: request.description
            });
            const modelCallId = mainAgent ? modelCallIdOf(request.description) : undefined;
            actions.push({
              interruptId: typeof interruptEntry.id === "string" ? interruptEntry.id : null,
              name: request.name,
              args: withoutPolicyApprovalMetadata(args),
              description: request.description,
              ...(modelCallId ? { modelCallId } : {}),
              ...(policyApproval ? { policyApproval } : {})
            });
          }
        }
      }
      return actions;
    },
    buildResumeInput(actions, decisions) {
      // The HITL middleware raises ONE interrupt per interrupted task and
      // validates decision count against ITS OWN actionRequests. An un-keyed
      // resume value is delivered to EVERY pending task (LangGraph's
      // nullResume fallback), so with two concurrent interrupts (parallel
      // `task` subagents each hitting a gated tool) a flat decisions array
      // mis-routes. Keying the resume by interrupt id makes LangGraph route
      // each group to its own task. Interrupt-id-less entries (pre-id fakes)
      // fall back to the legacy un-keyed shape, which is correct for the
      // single-interrupt case.
      const groups = new Map<string | null, typeof decisions>();
      actions.forEach((action, index) => {
        const decision = decisions[index];
        if (!decision) return;
        const group = groups.get(action.interruptId) ?? [];
        group.push(decision);
        groups.set(action.interruptId, group);
      });
      const keyed = [...groups.entries()].filter(
        (entry): entry is [string, typeof decisions] => entry[0] !== null
      );
      if (keyed.length > 0) {
        // Mixed keyed/id-less groups must NOT fall back to the un-keyed shape:
        // LangGraph delivers an un-keyed resume to EVERY pending task, so the
        // combined payload would be consumed by the wrong interrupt. Resume
        // the keyed groups only; an id-less interrupt stays pending and is
        // re-detected (and re-prompted) on the next loop round.
        if (keyed.length < groups.size) {
          init.logger.warn(
            { sessionId: init.sessionId, keyedGroups: keyed.length, totalGroups: groups.size },
            "Deep Agents resume: dropping decisions for id-less interrupt(s) alongside keyed ones"
          );
        }
        return new Command({
          resume: Object.fromEntries(keyed.map(([id, group]) => [id, { decisions: group }]))
        });
      }
      // All id-less (legacy fakes): the un-keyed shape is only correct for a
      // single pending interrupt, which is the only case such sources produce.
      return new Command({ resume: { decisions } });
    },
    getMcpToolNames() {
      return mcpToolNames;
    },
    getMcpToolServers() {
      return mcpToolServers;
    },
    async dispose(): Promise<void> {
      compiled = null;
      await mcpClient?.close().catch((err: unknown) => {
        init.logger.warn({ err, sessionId: init.sessionId }, "Failed to close Deep Agents MCP client");
      });
      mcpClient = null;
      mcpToolsPromise = null;
      await sandbox?.kill();
    }
  };

  function syncSandboxAccess() {
    const activeSandbox = allowCommandExecution ? sandbox : null;
    if (activeSandbox) {
      runtime.readFileBytes = (filePath) => activeSandbox.readFileBytes(filePath);
      runtime.statFile = (filePath) => activeSandbox.statFile(filePath);
      runtime.writeFileBytes = (filePath, data) => activeSandbox.writeFileBytes(filePath, data);
      runtime.extendSandboxTimeout = () => activeSandbox.extendTimeout();
      runtime.beginSandboxTurn = (signal) => activeSandbox.beginTurn(signal);
    } else {
      delete runtime.readFileBytes;
      delete runtime.statFile;
      delete runtime.writeFileBytes;
      delete runtime.extendSandboxTimeout;
      delete runtime.beginSandboxTurn;
    }
  }
  syncSandboxAccess();
  return runtime;
};

/**
 * interruptOn map from tenant approval settings. Gated: all MCP gateway tools
 * (minus read-only ones when autoApproveReadOnly) + the mutating built-ins
 * (always — write_file/edit_file exist on the StateBackend too, not just the
 * sandbox) + the read-only built-ins when the tenant disabled the read-only
 * bypass. Entries for tools that never get called (e.g. execute without a
 * sandbox) are inert. A native `"never"` policy disables native gating, but
 * Policy Center can still add MCP interrupts through its dynamic predicate.
 */
type PredicateToolCall = { id?: string; name: string; args: Record<string, unknown> };

type InterruptEntry = {
  allowedDecisions: Array<"approve" | "reject">;
  when?: (request: { toolCall: PredicateToolCall; state?: unknown }) => Promise<boolean>;
  description?: (toolCall: { id?: string; args: Record<string, unknown> }) => string;
};

type DurableWrites = {
  /** MCP tools that save durable data. Each one always asks the user to approve its exact arguments. */
  toolNames: ReadonlySet<string>;
  toolServers: ReadonlyMap<string, string>;
  contextRef: NonNullable<Parameters<DeepAgentsRuntimeFactory>[0]["policyContextRef"]>;
  proofs: PolicyProofLedger;
};

type PolicyGating = {
  tenantId: string;
  policyService: { evaluate: import("../policy/policy-service.js").PolicyService["evaluate"] };
  contextRef: NonNullable<Parameters<DeepAgentsRuntimeFactory>[0]["policyContextRef"]>;
  toolServers: ReadonlyMap<string, string>;
  toolFacts: ReadonlyMap<string, { readOnly: boolean; category: string }>;
  proofs: PolicyProofLedger;
};

type PolicyTurnContext = NonNullable<PolicyGating["contextRef"]["current"]>;

/**
 * The Policy Center result for one call, from the same facts that the gateway
 * uses. Null when the tool has no server or no facts: nothing can be evaluated.
 */
async function evaluatePolicyCenter(policy: PolicyGating, toolName: string, context: PolicyTurnContext) {
  const serverId = policy.toolServers.get(toolName);
  const facts = policy.toolFacts.get(toolName);
  if (!serverId || !facts) return null;
  return policy.policyService.evaluate(policy.tenantId, {
    toolName,
    category: facts.category,
    severity: deriveActionSeverity(toolName, facts.readOnly),
    serverId,
    turnContext: context.turnContext
  });
}

// Native entries write the same description as the proof entries: it carries the call ID.
const describeCall = (toolCall: { id?: string }) => hitlCallDescription(toolCall.id);

const DURABLE_WRITE_EXPLANATION =
  "This action saves data for later sessions, so it always needs your approval of the exact arguments.";

// The message's other tool calls let the ledger detect a repeated call ID.
function siblingCalls(state: unknown, toolCall: PredicateToolCall): PredicateToolCall[] | undefined {
  const messages = (state as { messages?: Array<{ tool_calls?: PredicateToolCall[] }> } | undefined)?.messages;
  return messages?.find((message) => message.tool_calls?.includes(toolCall))?.tool_calls;
}

/**
 * The interrupt for a tool that saves durable data. The tenant approval policy
 * and Policy Center never remove it: the user always approves the exact
 * arguments, and the approval is bound to them by the same proof that Policy
 * Center uses. An unattended turn has nobody to ask, so it opens no prompt. The
 * gateway then refuses the call, because it finds no approval.
 *
 * An enforced Policy Center block also opens no prompt. The gateway refuses a
 * blocked call before it reads the approval, so the user would approve an
 * action that cannot run. The gateway evaluates the policy again, and a call
 * without an approval is refused, so this check cannot let a save through.
 */
function durableWriteEntry(durable: DurableWrites, policy: PolicyGating | undefined): InterruptEntry {
  return {
    allowedDecisions: ["approve", "reject"],
    when: async ({ toolCall, state }) => {
      // A model cannot bring a proof of its own.
      stripPolicyApprovalMetadata(toolCall.args);
      // Fix proof ownership before the policy evaluation below awaits.
      const run = durable.proofs.begin({ ...toolCall, serverId: durable.toolServers.get(toolCall.name) });
      const context = durable.contextRef.current;
      if (context?.turnContext !== "interactive") {
        run.release();
        return false;
      }
      const evaluation = policy ? await evaluatePolicyCenter(policy, toolCall.name, context) : null;
      if (evaluation && context.enforcementMode === "enforce" && evaluation.gating && evaluation.outcome === "block") {
        run.release();
        return false;
      }
      return run.interrupt(siblingCalls(state, toolCall), {
        toolContextId: context.toolContextId,
        ruleId: null,
        explanation: DURABLE_WRITE_EXPLANATION
      });
    },
    description: (toolCall) => durable.proofs.description(toolCall.id)
  };
}

export function buildInterruptOn(input: {
  approvals?: { gate: boolean; autoApproveReadOnly: boolean; readOnlyToolNames: string[] };
  mcpToolNames: string[];
  policy?: PolicyGating;
  durableWrites?: DurableWrites;
}): Record<string, InterruptEntry> | undefined {
  const { approvals, mcpToolNames, policy, durableWrites } = input;
  const durableTools = new Set(mcpToolNames.filter((name) => durableWrites?.toolNames.has(name)));
  if (!approvals?.gate && !policy && durableTools.size === 0) return undefined;

  // Only catalog read-only IDs skip native approval. A proxy tool's upstream
  // `readOnlyHint` sets its Policy Center severity (toolFacts) but is not
  // trusted here: a third-party server can declare it falsely.
  const readOnly = new Set(
    approvals?.autoApproveReadOnly ? approvals.readOnlyToolNames : []
  );
  const entries: Array<[string, InterruptEntry]> = [];

  // Model arguments never carry approval metadata to the tool or checkpoint.
  // Strip in place, so the checkpoint and the strict tool schema see clean arguments.
  for (const name of mcpToolNames) {
    if (durableWrites && durableTools.has(name)) {
      // Not even approvalPolicy "never" removes this prompt.
      entries.push([name, durableWriteEntry(durableWrites, policy)]);
      continue;
    }
    const nativeApproval = Boolean(approvals?.gate && !readOnly.has(name));
    if (!policy && !nativeApproval) continue;
    if (!policy) {
      entries.push([name, {
        allowedDecisions: ["approve", "reject"],
        when: async ({ toolCall }) => {
          stripPolicyApprovalMetadata(toolCall.args);
          return nativeApproval;
        },
        description: describeCall
      }]);
      continue;
    }
    entries.push([
      name,
      {
        allowedDecisions: ["approve", "reject"],
        when: async ({ toolCall, state }) => {
          stripPolicyApprovalMetadata(toolCall.args);
          // Fix proof ownership before the policy evaluation below awaits.
          const run = policy.proofs.begin({ ...toolCall, serverId: policy.toolServers.get(toolCall.name) });
          const nativeFallback = () => {
            run.release();
            return nativeApproval;
          };
          const context = policy.contextRef.current;
          // A scheduled turn has nobody available to resolve a Policy Center
          // prompt. Let the gateway reject the action with its policy error.
          if (context?.turnContext === "scheduled") return nativeFallback();
          if (!context) return nativeFallback();
          const evaluation = await evaluatePolicyCenter(policy, toolCall.name, context);
          if (!evaluation) return nativeFallback();
          const requiresPolicyApproval =
            context.enforcementMode === "enforce" &&
            evaluation.gating &&
            evaluation.outcome === "require_approval";
          if (!requiresPolicyApproval) return nativeFallback();
          return run.interrupt(siblingCalls(state, toolCall), {
            toolContextId: context.toolContextId,
            ruleId: evaluation.matchedRuleId,
            explanation: evaluation.explanation ?? "Action requires approval."
          });
        },
        description: (toolCall) => policy.proofs.description(toolCall.id)
      }
    ]);
  }

  if (approvals?.gate) {
    for (const name of [
      ...MUTATING_BUILTIN_TOOLS,
      ...(approvals.autoApproveReadOnly ? [] : READ_ONLY_BUILTIN_TOOLS)
    ]) {
      entries.push([name, { allowedDecisions: ["approve", "reject"], description: describeCall }]);
    }
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}
