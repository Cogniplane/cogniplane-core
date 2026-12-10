// Per-session native runtime: owns the lazy workspace (E2B or virtual StateWorkspace
// with /skills/ read-only mount), MCP gateway tool catalog, and runs turns via
// runAgentLoop with zero LangChain/LangGraph/deepagents dependencies.

import { runAgentLoop } from "./agent-loop.js";
import type { McpToolFacts } from "./approval-gate.js";
import { GatewayMcpClient, type GatewayMcpToolDescriptor } from "./gateway-mcp-client.js";
import { createDefaultModelTransport } from "./providers/index.js";
import { ProviderKeyMissingError, resolveModelConstruction } from "./providers/model-registry.js";
import { RESERVED_BUILTIN_TOOL_NAMES } from "./tools.js";
import type { NativeRuntimeFactory, NativeSessionRuntime } from "./types.js";
import { CompositeWorkspace } from "./workspace/composite-workspace.js";
import { E2bWorkspace } from "./workspace/e2b-workspace.js";
import {
  buildSkillsPromptSection,
  createSkillsWorkspace,
  SKILLS_LIBRARY_PREFIX
} from "./workspace/skills-library.js";
import { StateWorkspace } from "./workspace/state-workspace.js";

export const createNativeSessionRuntime: NativeRuntimeFactory = (init) => {
  const transport = init.transport ?? createDefaultModelTransport();

  const createSandbox = (options: NonNullable<typeof init.e2b>) =>
    new E2bWorkspace({
      apiKey: options.apiKey,
      templateId: options.templateId,
      sandboxTimeoutMs: options.sandboxTimeoutMs,
      executeTimeoutMs: options.executeTimeoutMs,
      workspacePath: init.workspacePath,
      sessionId: init.sessionId,
      runtimeId: init.runtimeId,
      onSandboxRecreated: init.onSandboxRecreated,
      sandboxBinding: init.sandboxBinding,
      resolveNetworkPolicy: options.resolveNetworkPolicy,
      networkConfirmTimeoutMs: options.networkConfirmTimeoutMs,
      networkRequestTimeoutMs: options.networkRequestTimeoutMs,
      maxFileReadBytes: options.maxFileReadBytes,
      requireOwnership: init.requireExecution,
      logger: init.logger
    });

  let sandbox: E2bWorkspace | null = init.e2b ? createSandbox(init.e2b) : null;
  let allowCommandExecution = Boolean(sandbox);
  let skillsFiles = init.skillsLibraryFiles ?? {};
  let baseSystemPrompt = init.systemPrompt;
  let mcpServers = init.mcpServers ?? [];
  let approvals = init.approvals;

  const mcpToolNames = new Set<string>();
  const mcpToolServers = new Map<string, string>();
  const mcpToolFacts = new Map<string, McpToolFacts>();
  let mcpClient: GatewayMcpClient | null = null;
  let mcpToolsPromise: Promise<GatewayMcpToolDescriptor[]> | null = null;

  const buildWorkspaceNote = (): string | null => {
    if (!sandbox || !allowCommandExecution) return null;
    return [
      "## Workspace",
      "",
      `Your working directory is ${init.workspacePath}. Shell commands run there,`,
      "and file tools resolve paths against it. ALWAYS use relative paths (e.g.",
      "`sales.csv`, `artifacts/chart.png`) in both shell commands and file tools",
      "so they refer to the same files. Never write to filesystem-root paths",
      'like "/file.txt".',
      ...(init.workspaceLifetime === "turn"
        ? [
            "",
            "This is a project chat. Each turn starts with a new workspace. It holds only",
            "the artifacts copied in for this turn. Files written in earlier turns are gone,",
            "even when earlier messages name them. Create a file again before you use it.",
            "To keep a file after this turn, save it as an artifact or in the project library."
          ]
        : []),
      "",
      `The read-only skills library at ${SKILLS_LIBRARY_PREFIX} is served by the`,
      "file tools only (ls, read_file, grep, glob) — shell commands cannot see",
      "it. To run a skill's script, read_file it and re-create it in the",
      "workspace first."
    ].join("\n");
  };

  const buildFullSystemPrompt = (): string | null => {
    const parts = [
      baseSystemPrompt,
      buildWorkspaceNote(),
      buildSkillsPromptSection(skillsFiles)
    ].filter((part): part is string => Boolean(part && part.trim()));
    return parts.length > 0 ? parts.join("\n\n") : null;
  };

  const loadMcpTools = (): Promise<GatewayMcpToolDescriptor[]> => {
    if (mcpToolsPromise) return mcpToolsPromise;
    const servers = mcpServers;
    if (servers.length === 0) {
      mcpToolsPromise = Promise.resolve([]);
      return mcpToolsPromise;
    }
    const client = new GatewayMcpClient({
      servers,
      logger: init.logger,
      sessionId: init.sessionId,
      fetchFn: init.fetchFn
    });
    mcpClient = client;
    mcpToolsPromise = (async () => {
      const loaded = await client.loadTools();
      const byServer = new Map(loaded.map(({ serverId, tools }) => [serverId, tools]));
      const accepted: GatewayMcpToolDescriptor[] = [];

      for (const server of servers) {
        const serverTools = byServer.get(server.id) ?? [];
        for (const tool of serverTools) {
          if (RESERVED_BUILTIN_TOOL_NAMES.has(tool.name)) {
            init.logger.warn(
              { toolName: tool.name, serverId: server.id, sessionId: init.sessionId },
              "MCP tool name collides with a built-in tool; dropped"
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
            readOnly: managedFacts?.readOnly ?? tool.readOnlyHint,
            category: managedFacts?.category ?? server.id,
            fromManagedServer: server.mode === "managed",
            requiresUserApproval: managedFacts?.requiresUserApproval === true
          });
          accepted.push(tool);
        }
      }
      return accepted;
    })();
    return mcpToolsPromise;
  };

  const runtime: NativeSessionRuntime = {
    setApprovalSettings(next) {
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
      mcpToolNames.clear();
      mcpToolServers.clear();
      mcpToolFacts.clear();
      mcpServers = next.mcpServers;
      if (next.approvals) approvals = next.approvals;
      allowCommandExecution = nextAllowCommandExecution;
      if (allowCommandExecution && !sandbox && sandboxOptions) {
        sandbox = createSandbox(sandboxOptions);
      }
      if (next.systemPrompt !== undefined) baseSystemPrompt = next.systemPrompt;
      skillsFiles = next.skillsLibraryFiles;
      syncSandboxAccess();
    },

    async runTurn(params) {
      params.signal.throwIfAborted();
      const resolved = resolveModelConstruction(params.modelId, params.contextWindow);
      const [apiKey, mcpTools] = await Promise.all([
        init.resolveProviderKey(resolved.provider),
        loadMcpTools()
      ]);
      params.signal.throwIfAborted();
      if (!apiKey) {
        throw new ProviderKeyMissingError(resolved.provider);
      }
      await params.onReady?.();

      const skillsWs = createSkillsWorkspace(skillsFiles);
      const useSandbox = Boolean(sandbox && allowCommandExecution);
      const loadedThread = init.threadStore
        ? await init.threadStore.loadThread(init.tenantId, init.sessionId, { includeFiles: !useSandbox })
        : undefined;
      let stateWorkspace: StateWorkspace | null = null;
      let primaryWorkspace;
      if (useSandbox && sandbox) {
        primaryWorkspace = sandbox;
      } else {
        stateWorkspace = new StateWorkspace(loadedThread?.files, false);
        primaryWorkspace = stateWorkspace;
      }
      const workspace = new CompositeWorkspace(primaryWorkspace, skillsWs);

      const overrideBaseUrl = init.providerBaseUrls?.[resolved.provider] ?? null;
      const effectiveBaseUrl = overrideBaseUrl ?? resolved.baseUrl;

      await runAgentLoop({
        tenantId: init.tenantId,
        sessionId: init.sessionId,
        assistantMessageId: params.assistantMessageId,
        provider: resolved.provider,
        modelId: params.modelId,
        vendorModel: resolved.vendorModel,
        contextWindow: resolved.contextWindow,
        apiKey,
        baseUrl: effectiveBaseUrl,
        effort: params.effort,
        transport,
        fetchFn: init.fetchFn,
        systemPrompt: buildFullSystemPrompt(),
        promptText: params.promptText,
        initialHistory: params.conversationMessages,
        loadedThread,
        projectInstructions: params.projectInstructions,
        memoryContext: params.memoryContext,
        generativeUiContext: params.generativeUiContext,
        generativeUiTransport: params.generativeUiTransport,
        turnImages: params.turnImages,
        workspace,
        stateWorkspace,
        mcpClient,
        mcpTools,
        mcpToolNames,
        mcpToolServers,
        mcpToolFacts,
        threadStore: init.threadStore,
        checkpointFence: params.checkpointFence,
        signal: params.signal,
        approvals,
        policyService: init.policyService,
        policyContext: params.policyContext,
        toolContextId: params.toolContextId,
        requireExecution: init.requireExecution,
        requireLiveToolContext: init.requireLiveToolContext,
        spendingMeter: params.spendingMeter,
        onUsage: params.onUsage,
        awaitDecisions: params.awaitDecisions,
        onApprovalRound: params.onApprovalRound,
        emit: params.emit
      });
    },

    getMcpToolNames() {
      return mcpToolNames;
    },

    getMcpToolServers() {
      return mcpToolServers;
    },

    async dispose(): Promise<void> {
      await mcpClient?.close().catch((err: unknown) => {
        init.logger.warn({ err, sessionId: init.sessionId }, "Failed to close MCP client");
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
