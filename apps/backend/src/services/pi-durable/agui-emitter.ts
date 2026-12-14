// Direct AG-UI BaseEvent emitter driven natively by the agent loop.

import { EventType, type BaseEvent } from "@ag-ui/client";
import type { McpAppCall } from "@cogniplane/shared-types";

import { redactAppData, redactSecrets } from "../../lib/redact-secrets.js";
import { uuidv7 } from "../../lib/uuid.js";
import { withoutPolicyApprovalMetadata } from "../policy/policy-approval-proof.js";
import { customEvent } from "./agui-events.js";
import type { GatewayMcpToolResult } from "./gateway-mcp-client.js";
import { GENERATIVE_UI_RENDER_TOOL } from "./render-ui.js";
import { RenderUiStream } from "./render-ui-stream.js";
import type { TodoItem } from "./runtime-types.js";

type ToolKind = "command" | "mcp";
type ToolStatus = "in_progress" | "completed" | "failed" | "declined";

type ActiveToolCard = {
  itemId: string;
  kind: ToolKind;
  toolName: string;
  server: string | null;
  command: string | null;
  inputJson: string;
  startedAt: number;
  settled: boolean;
};

export class AguiTurnEmitter {
  private textMessageId: string | null = null;
  private reasoningMessageId: string | null = null;
  private emittedTextThisStep = false;
  private planMarkdown = "";
  private readonly cards = new Map<string, ActiveToolCard>();
  readonly renderUi?: RenderUiStream;

  constructor(
    private readonly emit: (event: BaseEvent) => void,
    private readonly options: {
      assistantMessageId?: string;
      renderUiEnabled?: boolean;
      mcpToolNames: ReadonlySet<string>;
      mcpToolServers: ReadonlyMap<string, string>;
    }
  ) {
    if (options.assistantMessageId && options.renderUiEnabled) {
      this.renderUi = new RenderUiStream(options.assistantMessageId);
    }
  }

  emitTextDelta(delta: string): void {
    if (!delta) return;
    this.emittedTextThisStep = true;
    this.closeReasoning();
    if (this.textMessageId === null) {
      this.textMessageId = uuidv7();
      this.emit({
        type: EventType.TEXT_MESSAGE_START,
        messageId: this.textMessageId,
        role: "assistant"
      } as BaseEvent);
    }
    this.emit({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: this.textMessageId,
      delta
    } as BaseEvent);
  }

  emitThinkingDelta(delta: string): void {
    if (!delta) return;
    if (this.reasoningMessageId === null) {
      this.reasoningMessageId = uuidv7();
      this.emit({
        type: EventType.REASONING_MESSAGE_START,
        messageId: this.reasoningMessageId,
        role: "reasoning"
      } as BaseEvent);
    }
    this.emit({
      type: EventType.REASONING_MESSAGE_CONTENT,
      messageId: this.reasoningMessageId,
      delta
    } as BaseEvent);
  }

  emitToolCallDelta(modelRunId: string, chunk: { index: number; id?: string; name?: string; argsDelta: string }): void {
    if (!this.renderUi) return;
    const snapshots = this.renderUi.push(modelRunId, [
      { index: chunk.index, id: chunk.id, name: chunk.name, args: chunk.argsDelta }
    ]);
    if (snapshots.length > 0) {
      this.closeText();
      this.closeReasoning();
      for (const ev of snapshots) this.emit(ev);
    }
  }

  onModelStepEnd(): void {
    if (this.emittedTextThisStep) {
      this.emittedTextThisStep = false;
      this.closeText();
    }
  }

  flushOpenMessages(finishUi = true): void {
    this.closeText();
    this.closeReasoning();
    if (finishUi && this.renderUi) {
      for (const ev of this.renderUi.finish()) this.emit(ev);
    }
  }

  /**
   * Opens a tool card with a server-minted UUIDv7 ID and returns that ID.
   * Idempotent if the card was already opened at the approval prompt.
   */
  openToolCard(input: {
    serverCallId?: string;
    toolName: string;
    args: Record<string, unknown>;
    modelCallId?: string;
  }): string {
    const id = input.serverCallId ?? uuidv7();
    const existing = this.cards.get(id);
    if (existing) {
      existing.startedAt = Date.now();
      return id;
    }

    const cleanArgs = withoutPolicyApprovalMetadata(input.args);
    const isMcp = this.options.mcpToolNames.has(input.toolName);
    const redactedArgs = redactAppData(cleanArgs) as Record<string, unknown>;
    const inputJson = JSON.stringify(redactedArgs);
    const rawCommand = extractShellCommand(input.toolName, cleanArgs);
    const command = rawCommand ? redactSecrets(rawCommand) : null;
    const server = isMcp ? (this.options.mcpToolServers.get(input.toolName) ?? null) : null;
    const card: ActiveToolCard = {
      itemId: id,
      kind: isMcp ? "mcp" : "command",
      toolName: input.toolName,
      server,
      command,
      inputJson,
      startedAt: Date.now(),
      settled: false
    };
    this.cards.set(id, card);

    const parentMessageId = this.textMessageId;
    this.closeText();
    this.closeReasoning();

    if (input.toolName === GENERATIVE_UI_RENDER_TOOL && this.renderUi) {
      for (const ev of this.renderUi.start(id, inputJson, input.modelCallId)) this.emit(ev);
    }

    this.emit({
      type: EventType.TOOL_CALL_START,
      toolCallId: id,
      toolCallName: input.toolName,
      ...(parentMessageId ? { parentMessageId } : {})
    } as BaseEvent);
    this.emit({
      type: EventType.TOOL_CALL_ARGS,
      toolCallId: id,
      delta: inputJson
    } as BaseEvent);
    this.emit({
      type: EventType.TOOL_CALL_END,
      toolCallId: id
    } as BaseEvent);

    if (server || command || isMcp) {
      this.emit(
        customEvent("tool_meta", {
          toolCallId: id,
          kind: card.kind,
          server,
          command
        })
      );
    }
    return id;
  }

  completeToolCard(input: {
    serverCallId: string;
    status: Exclude<ToolStatus, "in_progress">;
    output: string;
    mcpApp?: McpAppCall;
  }): void {
    const card = this.cards.get(input.serverCallId);
    if (!card || card.settled) return;
    card.settled = true;
    const durationMs = Math.max(0, Date.now() - card.startedAt);
    const sanitized = input.output.includes("\u0000")
      ? input.output.replaceAll("\u0000", "\uFFFD")
      : input.output;
    const safeOutput = redactSecrets(sanitized);

    if (card.toolName === GENERATIVE_UI_RENDER_TOOL && this.renderUi) {
      for (const ev of this.renderUi.end(card.itemId, input.status !== "completed", safeOutput)) {
        this.emit(ev);
      }
    }

    this.emit({
      type: EventType.TOOL_CALL_RESULT,
      messageId: uuidv7(),
      toolCallId: card.itemId,
      content: safeOutput,
      role: "tool"
    } as BaseEvent);

    if (input.status === "failed" || input.status === "declined") {
      this.emit(
        customEvent("tool_status", {
          toolCallId: card.itemId,
          toolName: card.toolName,
          status: input.status,
          durationMs
        })
      );
    }

    if (input.status === "completed" && input.mcpApp && card.kind === "mcp") {
      const parsedInput = safeJsonParseObject(card.inputJson);
      this.emit(
        customEvent("tool_mcp_app", {
          toolCallId: card.itemId,
          app: {
            ...input.mcpApp,
            input: parsedInput,
            result: redactAppData(input.mcpApp.result)
          }
        })
      );
    }
  }

  settleUnstartedCards(): void {
    for (const card of this.cards.values()) {
      if (!card.settled) {
        this.completeToolCard({
          serverCallId: card.itemId,
          status: "failed",
          output: "This action did not run."
        });
      }
    }
  }

  emitPlanDelta(todos: readonly TodoItem[]): void {
    if (todos.length === 0) return;
    const rendered = todos
      .map((todo) => {
        const box = todo.status === "completed" ? "[x]" : "[ ]";
        const suffix = todo.status === "in_progress" ? " _(in progress)_" : "";
        return `- ${box} ${todo.content}${suffix}`;
      })
      .join("\n");

    let delta: string;
    if (this.planMarkdown === "") delta = rendered;
    else if (rendered.startsWith(this.planMarkdown)) delta = rendered.slice(this.planMarkdown.length);
    else delta = `\n\n${rendered}`;
    if (!delta) return;

    this.planMarkdown += delta;
    this.emit({
      type: EventType.STATE_DELTA,
      delta: [{ op: "add", path: "/plan", value: this.planMarkdown }]
    } as BaseEvent);
  }

  private closeText(): void {
    if (this.textMessageId === null) return;
    const messageId = this.textMessageId;
    this.textMessageId = null;
    this.emit({ type: EventType.TEXT_MESSAGE_END, messageId } as BaseEvent);
  }

  private closeReasoning(): void {
    if (this.reasoningMessageId === null) return;
    const messageId = this.reasoningMessageId;
    this.reasoningMessageId = null;
    this.emit({ type: EventType.REASONING_MESSAGE_END, messageId } as BaseEvent);
  }
}

export function formatMcpResultForCardAndModel(result: GatewayMcpToolResult): {
  text: string;
  isError: boolean;
  mcpApp?: McpAppCall;
} {
  const parts: string[] = [];
  const resourceLines: string[] = [];
  for (const block of result.content) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "image") {
      parts.push("[image]");
    } else if (block.type === "resource" && block.resource && typeof block.resource === "object") {
      const res = block.resource as Record<string, unknown>;
      if (typeof res.uri === "string") {
        const mime = typeof res.mimeType === "string" ? ` (${res.mimeType})` : "";
        resourceLines.push(`[Embedded resource not displayed: ${res.uri}${mime}]`);
      }
    }
  }
  const text = parts.join("") || resourceLines.join("\n") || (result.structuredContent ? JSON.stringify(result.structuredContent) : "");
  const mcpApp = !result.isError ? extractMcpAppFromResult(result) : undefined;
  return {
    text: text.includes("\u0000") ? text.replaceAll("\u0000", "\uFFFD") : text,
    isError: result.isError,
    ...(mcpApp ? { mcpApp } : {})
  };
}

function extractMcpAppFromResult(result: GatewayMcpToolResult): McpAppCall | undefined {
  const meta = result.meta;
  const resourceUri = meta?.cogniplaneAppResourceUri;
  if (typeof resourceUri !== "string" || !resourceUri.startsWith("ui://") || redactSecrets(resourceUri) !== resourceUri) {
    return undefined;
  }
  const blocks = result.content.filter(
    (b): b is { type: string; [key: string]: unknown } => typeof b.type === "string"
  );
  return {
    resourceUri,
    ...(typeof meta?.cogniplaneAppSourceHash === "string" ? { sourceHash: meta.cogniplaneAppSourceHash } : {}),
    readOnly: meta?.cogniplaneAppReadOnly === true,
    turnContext:
      meta?.cogniplaneAppTurnContext === "interactive" || meta?.cogniplaneAppTurnContext === "scheduled"
        ? meta.cogniplaneAppTurnContext
        : null,
    result: {
      content: blocks,
      ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
      ...(result.isError ? { isError: true } : {})
    }
  };
}

function extractShellCommand(name: string, input: Record<string, unknown>): string | null {
  const lowered = name.toLowerCase();
  if (lowered !== "execute" && lowered !== "bash" && lowered !== "shell") return null;
  const command = input.command;
  return typeof command === "string" && command.trim() ? command : null;
}

function safeJsonParseObject(json: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}
