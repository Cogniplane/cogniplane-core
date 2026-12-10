import { uuidv7 } from "../../../lib/uuid.js";
import type {
  AgentMessage,
  AssistantContentBlock,
  NormalizedUsage,
  ProviderCallRequest,
  ProviderStopReason,
  ProviderStreamEvent
} from "./types.js";
import { isValidTokenCount, ModelRefusalError, ProviderHttpError } from "./types.js";
import { cleanJsonSchema, fetchProviderStream, sanitizeProviderStreamError } from "./http.js";
import { applyReasoningEffort } from "./model-registry.js";
import { readSseStream } from "./sse.js";

const DEFAULT_GOOGLE_BASE = "https://generativelanguage.googleapis.com";
const BLOCK_FINISH_REASONS = new Set(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII"]);

function stripGeminiUnsupportedSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const cleaned = cleanJsonSchema(schema);
  return sanitizeSchemaNode(cleaned) as Record<string, unknown>;
}

function sanitizeSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(sanitizeSchemaNode);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
    if (key === "$schema" || key === "additionalProperties" || key === "default") continue;
    out[key] = sanitizeSchemaNode(val);
  }
  return out;
}

function toGeminiContents(messages: readonly AgentMessage[], vendorModel: string): unknown[] {
  const contents: Array<{ role: "user" | "model"; parts: unknown[] }> = [];
  const push = (role: "user" | "model", parts: unknown[]) => {
    if (parts.length === 0) return;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) prev.parts.push(...parts);
    else contents.push({ role, parts: [...parts] });
  };

  for (const msg of messages) {
    if (msg.role === "user") {
      const parts =
        typeof msg.content === "string"
          ? [{ text: msg.content }]
          : msg.content.map((part) =>
              part.type === "text"
                ? { text: part.text }
                : { inlineData: { mimeType: part.mimeType, data: part.data } }
            );
      push("user", parts);
    } else if (msg.role === "assistant") {
      if (msg.providerState?.provider === "google" && msg.providerState.model === vendorModel && msg.providerState.items.length > 0) {
        push("model", msg.providerState.items);
        continue;
      }
      const parts: unknown[] = [];
      for (const block of msg.content) {
        if (block.type === "text" && block.text) {
          parts.push({ text: block.text });
        } else if (block.type === "tool_use") {
          const sig =
            block.providerMeta?.provider === "google" && block.providerMeta.model === vendorModel
              ? (block.providerMeta.data as { thoughtSignature?: string } | undefined)?.thoughtSignature
              : undefined;
          parts.push({
            functionCall: { id: block.id, name: block.name, args: block.args },
            ...(sig ? { thoughtSignature: sig } : {})
          });
        }
      }
      push("model", parts);
    } else if (msg.role === "tool") {
      const text =
        typeof msg.content === "string"
          ? msg.content
          : msg.content.map((part) => (part.type === "text" ? part.text : "[image]")).join("\n");
      push("user", [
        {
          functionResponse: {
            id: msg.toolCallId,
            name: msg.toolName,
            response: msg.isError ? { error: text } : { result: text }
          }
        }
      ]);
    }
  }

  return contents;
}

export async function* streamGoogle(req: ProviderCallRequest): AsyncIterable<ProviderStreamEvent> {
  const base = (req.baseUrl ?? DEFAULT_GOOGLE_BASE).replace(/\/$/, "");
  const effortCfg = applyReasoningEffort("google", req.effort);
  const thinkingConfig =
    "thinkingConfig" in effortCfg && effortCfg.thinkingConfig
      ? "thinkingLevel" in effortCfg.thinkingConfig
        ? { ...effortCfg.thinkingConfig, includeThoughts: true }
        : effortCfg.thinkingConfig
      : undefined;
  const generationConfig: Record<string, unknown> = {
    ...(req.maxTokens ? { maxOutputTokens: req.maxTokens } : {}),
    ...(thinkingConfig ? { thinkingConfig } : {})
  };

  const body: Record<string, unknown> = {
    contents: toGeminiContents(req.messages, req.vendorModel),
    ...(req.systemPrompt ? { systemInstruction: { parts: [{ text: req.systemPrompt }] } } : {}),
    ...(req.tools.length > 0
      ? {
          tools: [
            {
              functionDeclarations: req.tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                parameters: stripGeminiUnsupportedSchema(tool.inputSchema)
              }))
            }
          ]
        }
      : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {})
  };

  const url = `${base}/v1beta/models/${encodeURIComponent(req.vendorModel)}:streamGenerateContent?alt=sse`;
  const response = await fetchProviderStream({
    provider: "google",
    url,
    headers: {
      "content-type": "application/json",
      "x-goog-api-key": req.apiKey
    },
    body,
    signal: req.signal,
    maxRetries: req.maxRetries,
    beforeRetry: req.beforeRetry,
    fetchFn: req.fetchFn
  });

  const content: AssistantContentBlock[] = [];
  const rawParts: unknown[] = [];
  let textBuffer = "";
  let thinkingBuffer = "";
  let toolIndex = 0;
  let finishReason: string | null = null;
  let usageMeta: Record<string, unknown> | null = null;

  const flushBuffers = () => {
    if (thinkingBuffer) {
      content.push({ type: "thinking", text: thinkingBuffer });
      thinkingBuffer = "";
    }
    if (textBuffer) {
      content.push({ type: "text", text: textBuffer });
      textBuffer = "";
    }
  };

  for await (const sse of readSseStream(response.body!, req.signal)) {
    if (!sse.data || sse.data.trim() === "[DONE]") continue;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(sse.data) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (payload.error && typeof payload.error === "object") {
      const errObj = payload.error as { message?: unknown };
      throw new ProviderHttpError(502, sanitizeProviderStreamError("google", errObj.message), "google");
    }

    const promptFeedback = payload.promptFeedback as { blockReason?: unknown; blockReasonMessage?: unknown } | undefined;
    if (typeof promptFeedback?.blockReason === "string" && promptFeedback.blockReason !== "BLOCK_REASON_UNSPECIFIED") {
      throw new ModelRefusalError(
        promptFeedback.blockReason,
        typeof promptFeedback.blockReasonMessage === "string" ? promptFeedback.blockReasonMessage : "Prompt was blocked."
      );
    }

    if (payload.usageMetadata && typeof payload.usageMetadata === "object") {
      usageMeta = payload.usageMetadata as Record<string, unknown>;
    }

    const candidates = Array.isArray(payload.candidates) ? (payload.candidates as Array<Record<string, unknown>>) : [];
    const candidate = candidates[0];
    if (!candidate) continue;

    if (typeof candidate.finishReason === "string") {
      finishReason = candidate.finishReason;
    }

    const candContent = candidate.content as { parts?: unknown[] } | undefined;
    const parts = Array.isArray(candContent?.parts) ? (candContent.parts as Array<Record<string, unknown>>) : [];
    for (const part of parts) {
      rawParts.push(part);
      if (part.thought === true && typeof part.text === "string") {
        thinkingBuffer += part.text;
        if (part.text) yield { type: "thinking_delta", text: part.text };
      } else if (typeof part.text === "string") {
        textBuffer += part.text;
        if (part.text) yield { type: "text_delta", text: part.text };
      } else if (part.functionCall && typeof part.functionCall === "object") {
        flushBuffers();
        const fc = part.functionCall as { id?: unknown; name?: unknown; args?: unknown };
        const idx = toolIndex++;
        const id = typeof fc.id === "string" && fc.id ? fc.id : `gemini_call_${uuidv7()}`;
        const name = typeof fc.name === "string" ? fc.name : "";
        const args =
          fc.args && typeof fc.args === "object" && !Array.isArray(fc.args)
            ? (fc.args as Record<string, unknown>)
            : {};
        const sig = typeof part.thoughtSignature === "string" ? part.thoughtSignature : undefined;
        content.push({
          type: "tool_use",
          id,
          name,
          args,
          ...(sig ? { providerMeta: { provider: "google", model: req.vendorModel, data: { thoughtSignature: sig } } } : {})
        });
        yield { type: "tool_call_delta", index: idx, id, name, argsDelta: JSON.stringify(args) };
      }
    }
  }

  flushBuffers();

  if (finishReason && BLOCK_FINISH_REASONS.has(finishReason)) {
    throw new ModelRefusalError(finishReason, `Gemini stopped with finishReason=${finishReason}.`);
  }

  if (finishReason === null) {
    throw new ProviderHttpError(502, "Google Gemini stream ended before finishReason.", "google");
  }

  const hasToolCalls = content.some((b) => b.type === "tool_use");
  const stopReason: ProviderStopReason =
    finishReason === "MAX_TOKENS"
      ? "max_tokens"
      : hasToolCalls
        ? "tool_use"
        : finishReason === "STOP"
          ? "end_turn"
          : "unknown";

  // Fail closed when output token counts are omitted or inconsistent: missing
  // candidatesTokenCount must surface as `usage: null` so the spending meter
  // retains the full reservation and blocks subsequent work until reconciled.
  let usage: NormalizedUsage | null = null;
  if (
    usageMeta &&
    isValidTokenCount(usageMeta.promptTokenCount) &&
    isValidTokenCount(usageMeta.candidatesTokenCount)
  ) {
    const inputTokens = usageMeta.promptTokenCount;
    const rawCached = usageMeta.cachedContentTokenCount;
    const rawThoughts = usageMeta.thoughtsTokenCount;
    const rawTotal = usageMeta.totalTokenCount;
    const cachedValid = rawCached === undefined || (isValidTokenCount(rawCached) && rawCached <= inputTokens);
    const thoughtsValid = rawThoughts === undefined || isValidTokenCount(rawThoughts);
    const totalValid = rawTotal === undefined || isValidTokenCount(rawTotal);
    if (cachedValid && thoughtsValid && totalValid) {
      const cached = rawCached ?? 0;
      const candTokens = usageMeta.candidatesTokenCount;
      const thoughtTokens = rawThoughts ?? 0;
      const outputTokens = candTokens + thoughtTokens;
      const totalTokens = rawTotal ?? inputTokens + outputTokens;
      if (!(outputTokens === 0 && totalTokens > inputTokens)) {
        usage = {
          inputTokens,
          cachedInputTokens: cached,
          outputTokens,
          reasoningOutputTokens: thoughtTokens,
          totalTokens
        };
      }
    }
  }

  yield {
    type: "message_complete",
    content,
    providerState: rawParts.length > 0 ? { provider: "google", model: req.vendorModel, items: rawParts } : undefined,
    stopReason,
    usage
  };
}
