import path from "node:path";

import { DeltaChannel, messagesDeltaReducer, type BaseCheckpointSaver } from "@langchain/langgraph";

import {
  sanitizeMessagesForPersistence,
  sanitizePgJsonValue,
  sanitizePgText
} from "./thread-store.js";
import type {
  AgentMessage,
  AssistantContentBlock,
  StoredVirtualFile,
  TextContentBlock,
  TodoItem,
  ToolCallBlock
} from "./thread-types.js";

/** LangGraph's NULL_TASK_ID for top-level input pending writes on a checkpoint. */
const NULL_TASK_ID = "00000000-0000-0000-0000-000000000000";
const MAX_VIRTUAL_PATH_BYTES = 1024;
const SKILLS_PREFIX = "/skills/";

const EXTENSION_MIME_TYPES: Readonly<Record<string, string>> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".json": "application/json",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "application/javascript",
  ".mjs": "application/javascript",
  ".cjs": "application/javascript",
  ".ts": "text/typescript",
  ".tsx": "text/tsx",
  ".jsx": "text/jsx",
  ".py": "text/x-python",
  ".sh": "text/x-shellscript",
  ".sql": "text/x-sql",
  ".xml": "application/xml",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf"
};

export type LegacySummarizationEvent = {
  cutoffIndex: number;
  summaryMessage: unknown;
  filePath?: string | null;
};

export type LegacyCheckpointSnapshot = {
  checkpointId: string;
  messages: unknown[];
  todos: unknown;
  files: Record<string, unknown>;
  summarizationEvent: LegacySummarizationEvent | null;
  hasPendingInterrupt: boolean;
};

export type ConvertedLegacyThread = {
  legacyCheckpointId: string;
  messages: AgentMessage[];
  todos: TodoItem[];
  summary: string | null;
  summaryThroughSeq: number;
  files: StoredVirtualFile[];
  hasPendingInterrupt: boolean;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function mergeLegacyFiles(
  current: Record<string, unknown>,
  update: unknown
): Record<string, unknown> {
  const rec = asRecord(update);
  if (!rec) return current;
  const next: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(rec)) {
    if (value === null) {
      delete next[key];
    } else if (value !== undefined) {
      next[key] = value;
    }
  }
  return next;
}

/**
 * Reads the latest root checkpoint (`checkpoint_ns = ''`) of a legacy Deep
 * Agents personal thread and reconstructs its effective `messages` (including
 * `DeltaChannel` ancestor replay), `todos`, virtual `files`, and
 * `_summarizationEvent`.
 */
export async function readLegacyCheckpointSnapshot(
  saver: Pick<BaseCheckpointSaver, "getTuple" | "getDeltaChannelHistory">,
  threadId: string
): Promise<LegacyCheckpointSnapshot | null> {
  const tuple = await saver.getTuple({
    configurable: { thread_id: threadId, checkpoint_ns: "" }
  });
  if (!tuple) return null;

  const checkpointId =
    typeof tuple.config.configurable?.checkpoint_id === "string" && tuple.config.configurable.checkpoint_id
      ? tuple.config.configurable.checkpoint_id
      : tuple.checkpoint.id;

  const values = tuple.checkpoint.channel_values ?? {};
  const pendingWrites = tuple.pendingWrites ?? [];
  const hasPendingInterrupt = pendingWrites.some(([, channel]) => channel === "__interrupt__");

  // Reconstruct `messages` the same way LangGraph's `channelsFromCheckpoint`
  // and `savedMessages` do: direct snapshot when present in `channel_values`,
  // otherwise ancestor delta-write replay via `getDeltaChannelHistory`.
  const deltaSpec = new DeltaChannel(messagesDeltaReducer);
  let messagesChannel: ReturnType<typeof deltaSpec.fromCheckpoint>;
  if (Object.hasOwn(values, "messages")) {
    messagesChannel = deltaSpec.fromCheckpoint(values.messages as never);
  } else if (tuple.checkpoint.channel_versions?.messages !== undefined) {
    const history = (
      await saver.getDeltaChannelHistory({
        config: tuple.config,
        channels: ["messages"]
      })
    ).messages;
    messagesChannel = deltaSpec.fromCheckpoint(history?.seed as never);
    messagesChannel.replayWrites(history?.writes ?? []);
  } else {
    messagesChannel = deltaSpec.fromCheckpoint(undefined);
  }

  let todos: unknown = values.todos;
  let files: Record<string, unknown> = mergeLegacyFiles({}, values.files);
  let summarizationEvent: unknown = values._summarizationEvent;

  // Apply any NULL_TASK_ID pending writes (matching LangGraph _prepareSingleSnapshot).
  for (const [taskId, channel, value] of pendingWrites) {
    if (taskId !== NULL_TASK_ID) continue;
    if (channel === "messages") {
      messagesChannel.update([value as never]);
    } else if (channel === "todos") {
      todos = value;
    } else if (channel === "files") {
      files = mergeLegacyFiles(files, value);
    } else if (channel === "_summarizationEvent") {
      summarizationEvent = value;
    }
  }

  const messages = messagesChannel.isAvailable() ? (messagesChannel.get() as unknown[]) : [];
  const parsedSummary = parseSummarizationEvent(summarizationEvent);

  return {
    checkpointId,
    messages,
    todos,
    files,
    summarizationEvent: parsedSummary,
    hasPendingInterrupt
  };
}

function parseSummarizationEvent(raw: unknown): LegacySummarizationEvent | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const cutoffIndex = typeof rec.cutoffIndex === "number" && Number.isFinite(rec.cutoffIndex)
    ? Math.max(0, Math.trunc(rec.cutoffIndex))
    : null;
  if (cutoffIndex === null || rec.summaryMessage === undefined || rec.summaryMessage === null) {
    return null;
  }
  return {
    cutoffIndex,
    summaryMessage: rec.summaryMessage,
    filePath: typeof rec.filePath === "string" ? rec.filePath : null
  };
}

function unwrapMessageObject(raw: unknown): {
  type: string | null;
  fields: Record<string, unknown>;
} {
  const rec = asRecord(raw);
  if (!rec) return { type: null, fields: {} };

  // Handle raw LangChain constructor serialization ({ lc: 1, type: "constructor", id: [...], kwargs: {...} }).
  if (rec.lc === 1 && rec.type === "constructor" && Array.isArray(rec.id) && asRecord(rec.kwargs)) {
    const className = String(rec.id[rec.id.length - 1] ?? "");
    const mappedType =
      className === "HumanMessage" || className === "HumanMessageChunk"
        ? "human"
        : className === "AIMessage" || className === "AIMessageChunk"
          ? "ai"
          : className === "ToolMessage" || className === "ToolMessageChunk"
            ? "tool"
            : className === "SystemMessage" || className === "SystemMessageChunk"
              ? "system"
              : className === "RemoveMessage"
                ? "remove"
                : null;
    return { type: mappedType, fields: rec.kwargs as Record<string, unknown> };
  }

  let type: string | null = null;
  if (typeof (rec as { _getType?: unknown })._getType === "function") {
    type = String((rec as { _getType: () => unknown })._getType());
  } else if (typeof (rec as { getType?: unknown }).getType === "function") {
    type = String((rec as { getType: () => unknown }).getType());
  } else if (typeof rec.type === "string") {
    type = rec.type;
  } else if (typeof rec.role === "string") {
    type = rec.role;
  }
  return { type, fields: rec };
}

function extractPlainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    const block = asRecord(item);
    if (block?.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function convertUserContent(content: unknown): string | TextContentBlock[] | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const textBlocks: TextContentBlock[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      textBlocks.push({ type: "text", text: item });
      continue;
    }
    const block = asRecord(item);
    if (!block) continue;
    if (block.type === "text" && typeof block.text === "string") {
      textBlocks.push({ type: "text", text: block.text });
    }
  }
  return textBlocks.length > 0 ? textBlocks : null;
}

function parseToolArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      return asRecord(parsed) ?? {};
    } catch {
      return {};
    }
  }
  return asRecord(raw) ?? {};
}

function convertAssistantMessage(
  fields: Record<string, unknown>,
  toolNameByCallId: Map<string, string>,
  fallbackIndex: number
): Extract<AgentMessage, { role: "assistant" }> | null {
  const blocks: AssistantContentBlock[] = [];
  const toolBlocksById = new Map<string, ToolCallBlock>();

  const pushToolCall = (id: string, name: string, args: Record<string, unknown>) => {
    if (!name) return;
    const existing = toolBlocksById.get(id);
    if (existing) {
      // Prefer non-empty parsed args if the content block carried an empty placeholder.
      if (Object.keys(existing.args).length === 0 && Object.keys(args).length > 0) {
        existing.args = args;
      }
      return;
    }
    const block: ToolCallBlock = { type: "tool_use", id, name, args };
    toolBlocksById.set(id, block);
    toolNameByCallId.set(id, name);
    blocks.push(block);
  };

  const content = fields.content;
  if (typeof content === "string") {
    if (content.length > 0) {
      blocks.push({ type: "text", text: content });
    }
  } else if (Array.isArray(content)) {
    let inlineCallCounter = 0;
    for (const item of content) {
      if (typeof item === "string") {
        if (item.length > 0) blocks.push({ type: "text", text: item });
        continue;
      }
      const block = asRecord(item);
      if (!block) continue;
      if (block.type === "text" && typeof block.text === "string") {
        if (block.text.length > 0) blocks.push({ type: "text", text: block.text });
      } else if (block.type === "thinking") {
        const text =
          typeof block.thinking === "string"
            ? block.thinking
            : typeof block.text === "string"
              ? block.text
              : "";
        const signature = typeof block.signature === "string" && block.signature ? block.signature : undefined;
        if (text.length > 0 || signature) {
          blocks.push({ type: "thinking", text, ...(signature ? { signature } : {}) });
        }
      } else if (block.type === "redacted_thinking" && typeof block.data === "string" && block.data.length > 0) {
        blocks.push({ type: "thinking", text: "", redactedData: block.data });
      } else if (block.type === "reasoning") {
        let reasoningText = typeof block.reasoning === "string" ? block.reasoning : "";
        if (!reasoningText && Array.isArray(block.summary)) {
          reasoningText = block.summary
            .map((entry) => {
              const rec = asRecord(entry);
              return typeof rec?.text === "string" ? rec.text : "";
            })
            .filter(Boolean)
            .join("\n");
        }
        if (reasoningText.length > 0) {
          blocks.push({ type: "thinking", text: reasoningText });
        }
      } else if (block.type === "tool_use" || block.type === "tool_call") {
        const name = typeof block.name === "string" ? block.name : "";
        const id =
          typeof block.id === "string" && block.id
            ? block.id
            : `legacy-call-${fallbackIndex}-${inlineCallCounter++}`;
        const args = parseToolArgs(block.input ?? block.args);
        pushToolCall(id, name, args);
      }
    }
  }

  if (Array.isArray(fields.tool_calls) && fields.tool_calls.length > 0) {
    fields.tool_calls.forEach((rawCall, callIdx) => {
      const call = asRecord(rawCall);
      if (!call || typeof call.name !== "string") return;
      const id =
        typeof call.id === "string" && call.id ? call.id : `legacy-call-${fallbackIndex}-${callIdx}`;
      pushToolCall(id, call.name, parseToolArgs(call.args));
    });
  } else {
    // Older OpenAI Chat Completions checkpoints can store tool_calls under additional_kwargs.
    const additional = asRecord(fields.additional_kwargs);
    if (Array.isArray(additional?.tool_calls)) {
      additional.tool_calls.forEach((rawCall, callIdx) => {
        const call = asRecord(rawCall);
        const fn = asRecord(call?.function);
        if (!call || !fn || typeof fn.name !== "string") return;
        const id =
          typeof call.id === "string" && call.id ? call.id : `legacy-call-${fallbackIndex}-${callIdx}`;
        pushToolCall(id, fn.name, parseToolArgs(fn.arguments));
      });
    }
  }

  if (blocks.length === 0) return null;
  return { role: "assistant", content: blocks };
}

function convertToolContent(content: unknown): string | TextContentBlock[] {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const out: TextContentBlock[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        out.push({ type: "text", text: item });
        continue;
      }
      const block = asRecord(item);
      if (!block) continue;
      if (block.type === "text" && typeof block.text === "string") {
        out.push({ type: "text", text: block.text });
      } else if (block.type === "image" || block.type === "image_url" || block.type === "image_data") {
        out.push({ type: "text", text: "[image]" });
      } else {
        out.push({ type: "text", text: JSON.stringify(block) });
      }
    }
    return out.length > 0 ? out : "";
  }
  if (content === null || content === undefined) return "";
  return JSON.stringify(content);
}

function convertTodos(raw: unknown): TodoItem[] {
  if (!Array.isArray(raw)) return [];
  const out: TodoItem[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec || typeof rec.content !== "string") continue;
    if (rec.status !== "pending" && rec.status !== "in_progress" && rec.status !== "completed") {
      continue;
    }
    out.push({
      content: sanitizePgText(rec.content),
      status: rec.status
    });
  }
  return out;
}

export function normalizeLegacyVirtualPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  const prefixed = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const parts: string[] = [];
  for (const seg of prefixed.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  if (parts.length === 0) return null;
  const normalized = `/${parts.join("/")}`;
  if (Buffer.byteLength(normalized, "utf8") > MAX_VIRTUAL_PATH_BYTES) return null;
  if (normalized.startsWith(SKILLS_PREFIX)) return null;
  return normalized;
}

function inferMimeType(filePath: string, explicitMime: unknown, isBinary: boolean): string {
  if (typeof explicitMime === "string" && explicitMime.trim().length > 0) {
    return sanitizePgText(explicitMime.trim());
  }
  const ext = path.posix.extname(filePath).toLowerCase();
  if (ext && EXTENSION_MIME_TYPES[ext]) {
    return EXTENSION_MIME_TYPES[ext]!;
  }
  return isBinary ? "application/octet-stream" : "text/plain";
}

function decodeFileContent(raw: unknown): { bytes: Uint8Array; isBinary: boolean } | null {
  if (typeof raw === "string") {
    return { bytes: new TextEncoder().encode(raw), isBinary: false };
  }
  if (Array.isArray(raw) && raw.every((line) => typeof line === "string")) {
    return { bytes: new TextEncoder().encode(raw.join("\n")), isBinary: false };
  }
  if (raw instanceof Uint8Array) {
    return { bytes: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), isBinary: true };
  }
  if (ArrayBuffer.isView(raw)) {
    return { bytes: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), isBinary: true };
  }
  const rec = asRecord(raw);
  if (rec?.type === "Buffer" && Array.isArray(rec.data)) {
    return { bytes: Uint8Array.from(rec.data.map((n) => Number(n) & 0xff)), isBinary: true };
  }
  return null;
}

function parseIsoTimestamp(raw: unknown, fallbackIso: string): string {
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return fallbackIso;
}

function convertFiles(rawFiles: Record<string, unknown>, nowIso: string): StoredVirtualFile[] {
  const byPath = new Map<string, StoredVirtualFile>();
  for (const [rawPath, rawData] of Object.entries(rawFiles)) {
    if (rawData === null || rawData === undefined) continue;
    const normalizedPath = normalizeLegacyVirtualPath(rawPath);
    if (!normalizedPath) continue;
    const rec = asRecord(rawData);
    if (!rec) continue;
    const decoded = decodeFileContent(rec.content);
    if (!decoded) continue;
    const mimeType = inferMimeType(normalizedPath, rec.mimeType, decoded.isBinary);
    const updatedAt = parseIsoTimestamp(rec.modified_at ?? rec.created_at, nowIso);
    byPath.set(normalizedPath, {
      path: normalizedPath,
      content: decoded.bytes,
      mimeType,
      updatedAt
    });
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Pure conversion from a reconstructed legacy LangGraph / Deep Agents
 * checkpoint snapshot into the native `agent_threads*` representation.
 */
export function convertLegacySnapshotToNativeThread(
  snapshot: LegacyCheckpointSnapshot,
  nowIso: string = new Date().toISOString()
): ConvertedLegacyThread {
  const toolNameByCallId = new Map<string, string>();
  const convertedMessages: AgentMessage[] = [];
  const cutoffIndex = snapshot.summarizationEvent?.cutoffIndex ?? 0;
  let summaryThroughSeq = 0;

  snapshot.messages.forEach((rawMsg, index) => {
    const { type, fields } = unwrapMessageObject(rawMsg);
    let converted: AgentMessage | null = null;

    if (type === "human" || type === "user") {
      const content = convertUserContent(fields.content);
      if (content !== null) {
        converted = { role: "user", content };
      }
    } else if (type === "ai" || type === "assistant") {
      converted = convertAssistantMessage(fields, toolNameByCallId, index);
    } else if (type === "tool") {
      const toolCallId =
        typeof fields.tool_call_id === "string"
          ? fields.tool_call_id
          : typeof fields.toolCallId === "string"
            ? fields.toolCallId
            : "";
      const toolName =
        (typeof fields.name === "string" && fields.name) ||
        (typeof fields.toolName === "string" && fields.toolName) ||
        toolNameByCallId.get(toolCallId) ||
        "";
      const isError = fields.status === "error" || fields.isError === true;
      converted = {
        role: "tool",
        toolCallId,
        toolName,
        content: convertToolContent(fields.content),
        ...(isError ? { isError: true } : {})
      };
    }

    if (!converted) return;
    const sanitized = sanitizeMessagesForPersistence([converted]);
    for (const msg of sanitized) {
      const clean = sanitizePgJsonValue(msg) as AgentMessage;
      convertedMessages.push(clean);
      if (snapshot.summarizationEvent && index < cutoffIndex) {
        summaryThroughSeq = convertedMessages.length;
      }
    }
  });

  let summary: string | null = null;
  if (snapshot.summarizationEvent) {
    const { fields } = unwrapMessageObject(snapshot.summarizationEvent.summaryMessage);
    const summaryText = extractPlainText(fields.content).trim();
    if (summaryText.length > 0) {
      summary = sanitizePgText(summaryText);
    } else {
      summaryThroughSeq = 0;
    }
  } else {
    summaryThroughSeq = 0;
  }

  return {
    legacyCheckpointId: sanitizePgText(snapshot.checkpointId),
    messages: convertedMessages,
    todos: convertTodos(snapshot.todos),
    summary,
    summaryThroughSeq,
    files: convertFiles(snapshot.files, nowIso),
    hasPendingInterrupt: snapshot.hasPendingInterrupt
  };
}
