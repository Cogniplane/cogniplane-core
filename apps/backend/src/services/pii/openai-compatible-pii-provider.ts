import type { PiiCircuitBreaker } from "./pii-circuit-breaker.js";
import { PII_ENTITY_TYPES, type PiiEntityType } from "@cogniplane/shared-types";
import type {
  PiiArtifactScanResult,
  PiiDetectTextInput,
  PiiDetectionResult,
  PiiFinding,
  PiiFindingConfidence,
  PiiProvider,
  PiiScanArtifactInput,
  PiiScanCsvPreviewInput,
  PiiTransformResult,
  PiiTransformTextInput
} from "./pii-provider.js";

/**
 * Which HTTP dialect the endpoint speaks.
 * - `openai`: POST `<baseUrl>/chat/completions`, body uses `response_format`
 *   and top-level `temperature`, reply at `choices[0].message.content`. Works
 *   for OpenRouter, vLLM, and Ollama's OpenAI-compat `/v1` layer.
 * - `ollama`: POST `<baseUrl>/api/chat`, body uses `format:"json"`,
 *   `options.temperature`, and (when `disableThinking`) a top-level
 *   `think:false` — reply at `message.content`. This is the ONLY path that
 *   honors `think:false`; Ollama's `/v1` compat layer silently ignores it.
 *   `disableThinking` cut latency by about 40% for a reasoning-tuned model,
 *   with no loss of detection recall.
 */
export type PiiWireFormat = "openai" | "ollama";

export interface OpenAiCompatiblePiiProviderOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  fetch?: typeof fetch;
  /**
   * Optional extra request headers. OpenRouter uses `HTTP-Referer`/`X-Title`
   * for attribution; an in-VPC vLLM server ignores unknown headers. Wire
   * whatever the configured endpoint wants.
   */
  extraHeaders?: Record<string, string>;
  /** When provided, calls are gated by the breaker and outcomes recorded. */
  breaker?: PiiCircuitBreaker;
  /** HTTP dialect to speak. Defaults to `openai`. */
  wireFormat?: PiiWireFormat;
  /**
   * Only meaningful for `wireFormat:"ollama"`. Sends `think:false` so
   * reasoning-tuned models skip the thought channel. Ignored for `openai`
   * (that layer has no such control — use a non-reasoning model instead).
   */
  disableThinking?: boolean;
}

interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface OpenAiChatRequest {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  response_format?: { type: "json_object" };
}

interface OllamaChatRequest {
  model: string;
  messages: ChatMessage[];
  stream: false;
  format: "json";
  think?: boolean;
  options?: { temperature?: number };
}

interface OpenAiChatResponse {
  choices?: Array<{
    message?: { content?: string | null };
  }>;
  error?: { message?: string; code?: string | number };
}

interface OllamaChatResponse {
  message?: { content?: string | null };
  error?: string;
}

interface RawFinding {
  entityType?: string;
  value?: string;
  start?: number;
  end?: number;
  confidence?: string;
}

interface RawDetectionResponse {
  findings?: RawFinding[];
}

interface RawTransformResponse {
  transformedText?: string;
  findings?: RawFinding[];
}

interface RawArtifactResponse {
  findings?: RawFinding[];
  summary?: string;
}

export class OpenAiCompatiblePiiProviderError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "OpenAiCompatiblePiiProviderError";
    this.code = code;
  }
}

const VALID_ENTITY_TYPES = new Set<PiiEntityType>(PII_ENTITY_TYPES);

/**
 * The machine-readable error code from a failed PII-endpoint response, if the
 * body is JSON that carries one. Returns "" otherwise.
 *
 * The raw body is deliberately NOT included. This message propagates into
 * `pii_scan_jobs.error_message` and the admin-visible error rollup
 * (`pii-analytics-store.ts`), and OpenAI-compatible gateways commonly echo the
 * offending request back in a 4xx body — which here is the text under scan.
 * Storing it would defeat `rawRetention='never'`: the one guarantee the PII
 * pipeline makes is that scanned text is not retained, and a 400 from a
 * misconfigured gateway must not be the hole in it.
 *
 * A vendor error code (`invalid_api_key`, `model_not_found`,
 * `context_length_exceeded`) is a fixed identifier from the provider's own
 * enum, not caller data, so it is safe — and it is the part an operator
 * actually needs in order to fix the configuration.
 */
function formatUpstreamErrorCode(body: string): string {
  if (!body) return "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return "";
  }
  const error = (parsed as { error?: unknown } | null)?.error;
  if (typeof error !== "object" || error === null) return "";
  const { code, type } = error as { code?: unknown; type?: unknown };
  const identifier = typeof code === "string" ? code : typeof type === "string" ? type : null;
  if (!identifier) return "";
  // Bounded: "code" is an identifier by convention, but an upstream is free to
  // put anything in that field.
  return ` (${identifier.slice(0, 64)})`;
}

/**
 * PII provider backed by any OpenAI-compatible `/chat/completions` endpoint.
 * In Cogniplane Cloud this points at an in-VPC, Cogniplane-operated Gemma
 * served by vLLM. That setup has no third-party inference and no external query
 * logs. In OSS and dev it can point at OpenRouter or a local Ollama/vLLM.
 */
export class OpenAiCompatiblePiiProvider implements PiiProvider {
  readonly type = "openai-compatible";

  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly extraHeaders?: Record<string, string>;
  private readonly breaker?: PiiCircuitBreaker;
  private readonly wireFormat: PiiWireFormat;
  private readonly disableThinking: boolean;

  constructor(options: OpenAiCompatiblePiiProviderOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.timeoutMs = options.timeoutMs;
    this.fetchImpl = options.fetch ?? fetch;
    this.extraHeaders = options.extraHeaders;
    this.breaker = options.breaker;
    this.wireFormat = options.wireFormat ?? "openai";
    this.disableThinking = options.disableThinking ?? false;
  }

  async detectText(
    input: PiiDetectTextInput,
    signal?: AbortSignal
  ): Promise<PiiDetectionResult> {
    const model = input.model ?? this.model;
    const raw = await this.callChat<RawDetectionResponse>(
      [
        { role: "system", content: detectSystemPrompt(input.entityTypes) },
        { role: "user", content: input.text }
      ],
      signal,
      model
    );

    return {
      findings: normalizeFindings(raw.findings, input.text, input.entityTypes),
      providerType: this.type,
      providerModel: model
    };
  }

  async transformText(
    input: PiiTransformTextInput,
    signal?: AbortSignal
  ): Promise<PiiTransformResult> {
    const model = input.model ?? this.model;
    const raw = await this.callChat<RawTransformResponse>(
      [
        { role: "system", content: transformSystemPrompt(input.entityTypes) },
        { role: "user", content: input.text }
      ],
      signal,
      model
    );

    const findings = normalizeFindings(raw.findings, input.text, input.entityTypes);

    // A missing `transformedText` is only safe when the model also reported no
    // findings — then "no change" genuinely means "nothing to redact". If the
    // model flagged PII but gave us no redacted text, falling back to the raw
    // input would forward unredacted PII while claiming a transform happened.
    // Fail the call so the service fails closed instead.
    if (typeof raw.transformedText !== "string") {
      if (findings.length > 0) {
        throw new OpenAiCompatiblePiiProviderError(
          "transform_missing_output",
          "PII model reported findings but returned no transformedText"
        );
      }
      return {
        transformedText: input.text,
        findings,
        providerType: this.type,
        providerModel: model
      };
    }

    return {
      transformedText: raw.transformedText,
      findings,
      providerType: this.type,
      providerModel: model
    };
  }

  async scanArtifact(
    input: PiiScanArtifactInput,
    signal?: AbortSignal
  ): Promise<PiiArtifactScanResult> {
    const model = input.model ?? this.model;
    const content = await input.readContent();
    const raw = await this.callChat<RawArtifactResponse>(
      [
        { role: "system", content: artifactSystemPrompt(input.entityTypes) },
        {
          role: "user",
          content: `Artifact id: ${input.artifactId}\nContent-Type: ${input.contentType}\n\n${content}`
        }
      ],
      signal,
      model
    );

    return {
      findings: normalizeFindings(raw.findings, content, input.entityTypes),
      summaryText: typeof raw.summary === "string" ? raw.summary : null,
      providerType: this.type,
      providerModel: model
    };
  }

  async scanCsvPreview(
    input: PiiScanCsvPreviewInput,
    signal?: AbortSignal
  ): Promise<PiiArtifactScanResult> {
    const model = input.model ?? this.model;
    const raw = await this.callChat<RawArtifactResponse>(
      [
        { role: "system", content: csvPreviewSystemPrompt(input.entityTypes) },
        {
          role: "user",
          content: `Artifact id: ${input.artifactId}\n\n${input.preview}`
        }
      ],
      signal,
      model
    );

    // Offsets from a preview can't reference the full file, so strip them.
    // We keep entityType + value (subject to retention policy upstream) and
    // a synthetic 0,0 span so admin reads still see "PII of type X exists."
    const findings: PiiFinding[] = (raw.findings ?? [])
      .filter((f): f is { entityType: string; value?: string } =>
        typeof f.entityType === "string"
      )
      .filter((f) => VALID_ENTITY_TYPES.has(f.entityType as PiiEntityType))
      .filter((f) => input.entityTypes.includes(f.entityType as PiiEntityType))
      .map((f) => ({
        entityType: f.entityType as PiiEntityType,
        value: typeof f.value === "string" ? f.value : "",
        start: 0,
        end: 0,
        confidence: "medium" as PiiFindingConfidence
      }));

    return {
      findings,
      summaryText: typeof raw.summary === "string" ? raw.summary : null,
      providerType: this.type,
      providerModel: model
    };
  }

  private async callChat<TResponse>(
    messages: ChatMessage[],
    externalSignal: AbortSignal | undefined,
    model: string
  ): Promise<TResponse> {
    const admission = this.breaker ? await this.breaker.admit() : null;
    if (admission && !admission.allowed) {
      throw new OpenAiCompatiblePiiProviderError(
        "breaker_open",
        "PII provider circuit breaker is open; skipping call"
      );
    }
    const permit = admission?.allowed ? admission.permit : null;
    try {
      const result = await this.doCallChat<TResponse>(messages, externalSignal, model);
      if (permit) await this.breaker?.record(permit, "success");
      return result;
    } catch (error) {
      // A provider error (timeout, network, 5xx, malformed response) is a provider
      // failure. A caller abort or another error says nothing about the provider:
      // the permit is released, so a probe permit does not block the next probe.
      if (permit) {
        if (error instanceof OpenAiCompatiblePiiProviderError && !externalSignal?.aborted) {
          await this.breaker?.record(permit, "failure");
        } else {
          await this.breaker?.release(permit);
        }
      }
      throw error;
    }
  }

  private async doCallChat<TResponse>(
    messages: ChatMessage[],
    externalSignal: AbortSignal | undefined,
    model: string
  ): Promise<TResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException("timeout", "AbortError")), this.timeoutMs);
    const onExternalAbort = () => controller.abort(externalSignal?.reason);
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
      ...this.extraHeaders
    };

    // Wire-format split: `openai` hits /chat/completions with response_format;
    // `ollama` hits /api/chat and can carry `think:false`. Everything else
    // (prompts, normalization, breaker) is shared above/below this method.
    const isOllama = this.wireFormat === "ollama";
    const url = isOllama
      ? `${this.baseUrl}/api/chat`
      : `${this.baseUrl}/chat/completions`;
    const body: OpenAiChatRequest | OllamaChatRequest = isOllama
      ? {
          model,
          messages,
          stream: false,
          format: "json",
          // Only emit `think` when disabling — omitting it leaves the model's
          // default behavior intact for models that don't support the flag.
          ...(this.disableThinking ? { think: false } : {}),
          options: { temperature: 0 }
        }
      : {
          model,
          messages,
          temperature: 0,
          response_format: { type: "json_object" }
        };

    // The timer and the caller's signal stay armed until the body is read:
    // a provider that sends headers and then stalls must not hold this call
    // (and a breaker probe) open.
    try {
      return await this.readChat<TResponse>(url, headers, body, isOllama, controller, externalSignal);
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    }
  }

  private async readChat<TResponse>(
    url: string,
    headers: Record<string, string>,
    body: OpenAiChatRequest | OllamaChatRequest,
    isOllama: boolean,
    controller: AbortController,
    externalSignal: AbortSignal | undefined
  ): Promise<TResponse> {
    const timedOut = () =>
      new OpenAiCompatiblePiiProviderError("timeout", `PII model request timed out after ${this.timeoutMs}ms`);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      });
    } catch (error) {
      if (controller.signal.aborted && !externalSignal?.aborted) {
        throw timedOut();
      }
      throw new OpenAiCompatiblePiiProviderError(
        "network_error",
        error instanceof Error ? error.message : String(error)
      );
    }
    try {
      return await this.parseChat<TResponse>(response, isOllama);
    } catch (error) {
      // Only the timer makes a body read a provider timeout; other errors
      // keep their type, as before.
      if (!(error instanceof OpenAiCompatiblePiiProviderError) && controller.signal.aborted && !externalSignal?.aborted) {
        throw timedOut();
      }
      throw error;
    }
  }

  private async parseChat<TResponse>(response: Response, isOllama: boolean): Promise<TResponse> {
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new OpenAiCompatiblePiiProviderError(
        "http_error",
        `PII model endpoint returned ${response.status}${formatUpstreamErrorCode(text)}`
      );
    }

    let content: string | null | undefined;
    if (isOllama) {
      const payload = (await response.json()) as OllamaChatResponse;
      if (payload.error) {
        throw new OpenAiCompatiblePiiProviderError("provider_error", payload.error);
      }
      content = payload.message?.content;
    } else {
      const payload = (await response.json()) as OpenAiChatResponse;
      if (payload.error) {
        throw new OpenAiCompatiblePiiProviderError(
          "provider_error",
          payload.error.message ?? "PII model endpoint returned an error"
        );
      }
      content = payload.choices?.[0]?.message?.content;
    }

    if (!content) {
      throw new OpenAiCompatiblePiiProviderError("empty_response", "PII model endpoint returned no message content");
    }

    try {
      return JSON.parse(content) as TResponse;
    } catch {
      throw new OpenAiCompatiblePiiProviderError(
        "invalid_json",
        "PII model response was not valid JSON."
      );
    }
  }
}

function detectSystemPrompt(entityTypes: PiiEntityType[]): string {
  return [
    "You detect personally identifiable information (PII) in user text.",
    `Return ONLY valid JSON of shape: {"findings": [{"entityType": string, "value": string, "start": number, "end": number, "confidence": "low"|"medium"|"high"}]}.`,
    `Allowed entityType values: ${entityTypes.join(", ")}.`,
    "start and end are 0-based character offsets into the input text.",
    "If no PII is present, return {\"findings\": []}."
  ].join(" ");
}

function transformSystemPrompt(entityTypes: PiiEntityType[]): string {
  return [
    "You redact personally identifiable information (PII) from user text.",
    "Replace each finding with a placeholder of the form [REDACTED:<entityType>].",
    `Return ONLY valid JSON of shape: {"transformedText": string, "findings": [{"entityType": string, "value": string, "start": number, "end": number, "confidence": "low"|"medium"|"high"}]}.`,
    `Allowed entityType values: ${entityTypes.join(", ")}.`,
    "Offsets refer to the original input text, not the transformed output.",
    "If no PII is present, return the original text unchanged and {\"findings\": []}."
  ].join(" ");
}

function csvPreviewSystemPrompt(entityTypes: PiiEntityType[]): string {
  return [
    "You scan a CSV preview (the header row plus a small sample of data rows) for personally identifiable information (PII).",
    "Identify PII per column based on column-name semantics AND the values in the sampled rows.",
    "Treat the FULL value of each cell as the PII value when a column contains PII — do not split into substrings.",
    `Return ONLY valid JSON of shape: {"findings": [{"entityType": string, "value": string, "confidence": "low"|"medium"|"high"}], "summary": string}.`,
    `Allowed entityType values: ${entityTypes.join(", ")}.`,
    "summary is a short natural-language description of the columns flagged.",
    "Do not include character offsets — the preview is not the full file.",
    "If no PII is present, return {\"findings\": [], \"summary\": \"No PII detected.\"}."
  ].join(" ");
}

function artifactSystemPrompt(entityTypes: PiiEntityType[]): string {
  return [
    "You scan the content of an uploaded artifact for personally identifiable information (PII).",
    `Return ONLY valid JSON of shape: {"findings": [{"entityType": string, "value": string, "start": number, "end": number, "confidence": "low"|"medium"|"high"}], "summary": string}.`,
    `Allowed entityType values: ${entityTypes.join(", ")}.`,
    "summary is a short natural-language description of the findings, safe to show administrators.",
    "If no PII is present, return {\"findings\": [], \"summary\": \"No PII detected.\"}."
  ].join(" ");
}

function normalizeFindings(
  raw: RawFinding[] | undefined,
  sourceText: string,
  allowedEntityTypes: PiiEntityType[]
): PiiFinding[] {
  if (!Array.isArray(raw)) return [];

  const allowed = new Set<PiiEntityType>(allowedEntityTypes);
  const findings: PiiFinding[] = [];

  for (const candidate of raw) {
    const entityType = candidate.entityType;
    if (!entityType || !VALID_ENTITY_TYPES.has(entityType as PiiEntityType)) continue;
    if (!allowed.has(entityType as PiiEntityType)) continue;
    const value = typeof candidate.value === "string" ? candidate.value : "";
    if (!value) {
      findings.push({
        entityType: entityType as PiiEntityType,
        value: "",
        start: 0,
        end: 0,
        confidence: normalizeConfidence(candidate.confidence)
      });
      continue;
    }

    const offsets = clampOffsets(candidate.start, candidate.end, value, sourceText);
    if (!offsets) continue;

    findings.push({
      entityType: entityType as PiiEntityType,
      value,
      start: offsets.start,
      end: offsets.end,
      confidence: normalizeConfidence(candidate.confidence)
    });
  }

  return findings;
}

function clampOffsets(
  rawStart: number | undefined,
  rawEnd: number | undefined,
  value: string,
  sourceText: string
): { start: number; end: number } | null {
  const length = sourceText.length;
  const numericStart = Number.isInteger(rawStart) ? (rawStart as number) : -1;
  const numericEnd = Number.isInteger(rawEnd) ? (rawEnd as number) : -1;

  if (
    numericStart >= 0 &&
    numericEnd > numericStart &&
    numericEnd <= length &&
    sourceText.slice(numericStart, numericEnd) === value
  ) {
    return { start: numericStart, end: numericEnd };
  }

  const fallback = sourceText.indexOf(value);
  if (fallback >= 0) {
    return { start: fallback, end: fallback + value.length };
  }

  return null;
}

function normalizeConfidence(value: unknown): PiiFindingConfidence {
  if (value === "low" || value === "medium" || value === "high") return value;
  return "medium";
}
