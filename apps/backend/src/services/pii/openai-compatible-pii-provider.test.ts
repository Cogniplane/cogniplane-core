import { test, expect, vi } from "vitest";

import {
  OpenAiCompatiblePiiProvider,
  OpenAiCompatiblePiiProviderError
} from "./openai-compatible-pii-provider.js";
import { InMemoryPiiCircuitBreaker } from "./pii-circuit-breaker.js";

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function buildFakeFetch(options: {
  responsePayload?: unknown;
  status?: number;
  responseBodyText?: string;
  capture?: CapturedRequest[];
  delayMs?: number;
}): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const capture = options.capture;
    if (capture) {
      const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
      capture.push({
        url,
        method: init?.method ?? "GET",
        headers: rawHeaders,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body
      });
    }

    if (options.delayMs && options.delayMs > 0) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, options.delayMs);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    }

    const body =
      options.responseBodyText ??
      JSON.stringify(
        options.responsePayload ?? {
          choices: [{ message: { content: JSON.stringify({ findings: [] }) } }]
        }
      );
    return new Response(body, {
      status: options.status ?? 200,
      headers: { "Content-Type": "application/json" }
    });
  }) as typeof fetch;
}

function buildProvider(fetchImpl: typeof fetch, overrides: Partial<ConstructorParameters<typeof OpenAiCompatiblePiiProvider>[0]> = {}) {
  return new OpenAiCompatiblePiiProvider({
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-or-test",
    model: "google/gemini-3.5-flash-lite",
    timeoutMs: 5000,
    fetch: fetchImpl,
    ...overrides
  });
}

test("detectText returns normalized findings from PII model JSON response", async () => {
  const capture: CapturedRequest[] = [];
  const fetchImpl = buildFakeFetch({
    capture,
    responsePayload: {
      choices: [
        {
          message: {
            content: JSON.stringify({
              findings: [
                { entityType: "email", value: "a@b.co", start: 12, end: 18, confidence: "high" }
              ]
            })
          }
        }
      ]
    }
  });

  const provider = buildProvider(fetchImpl);
  const result = await provider.detectText({
    text: "contact me: a@b.co",
    entityTypes: ["email", "phone"]
  });

  expect(result.providerType).toBe("openai-compatible");
  expect(result.providerModel).toBe("google/gemini-3.5-flash-lite");
  expect(result.findings.length).toBe(1);
  expect(result.findings[0]?.entityType).toBe("email");
  expect(result.findings[0]?.start).toBe(12);
  expect(result.findings[0]?.end).toBe(18);

  const request = capture[0];
  expect(request).toBeTruthy();
  expect(request.method).toBe("POST");
  expect(request.url).toBe("https://openrouter.ai/api/v1/chat/completions");
  expect(request.headers.Authorization).toBe("Bearer sk-or-test");
  const body = request.body as { model: string; response_format: { type: string } };
  expect(body.model).toBe("google/gemini-3.5-flash-lite");
  expect(body.response_format.type).toBe("json_object");
});

test("detectText honors per-call model override in both request body and result", async () => {
  const capture: CapturedRequest[] = [];
  const fetchImpl = buildFakeFetch({
    capture,
    responsePayload: {
      choices: [{ message: { content: JSON.stringify({ findings: [] }) } }]
    }
  });

  const provider = buildProvider(fetchImpl);
  const result = await provider.detectText({
    text: "hi",
    entityTypes: ["email"],
    model: "tenant/custom-model"
  });

  const body = capture[0]?.body as { model: string };
  expect(body.model).toBe("tenant/custom-model");
  expect(result.providerModel).toBe("tenant/custom-model");
});

test("extraHeaders (OpenRouter attribution) are merged into the request without clobbering the base headers", async () => {
  // The constructor merges extraHeaders (HTTP-Referer / X-Title) into the request
  // headers. They must appear ALONGSIDE Authorization + Content-Type — a merge
  // reorder letting the spread overwrite Content-Type would break the JSON body.
  const capture: CapturedRequest[] = [];
  const fetchImpl = buildFakeFetch({
    capture,
    responsePayload: { choices: [{ message: { content: JSON.stringify({ findings: [] }) } }] }
  });
  const provider = buildProvider(fetchImpl, {
    extraHeaders: { "HTTP-Referer": "https://cogniplane.ai", "X-Title": "Cogniplane" }
  });

  await provider.detectText({ text: "hi", entityTypes: ["email"] });

  const headers = capture[0]!.headers;
  expect(headers["HTTP-Referer"]).toBe("https://cogniplane.ai");
  expect(headers["X-Title"]).toBe("Cogniplane");
  expect(headers.Authorization).toBe("Bearer sk-or-test");
  expect(headers["Content-Type"]).toBe("application/json");
});

test("detectText drops findings with unknown entityType", async () => {
  const fetchImpl = buildFakeFetch({
    responsePayload: {
      choices: [
        {
          message: {
            content: JSON.stringify({
              findings: [
                { entityType: "ssn", value: "123-45-6789", start: 0, end: 11, confidence: "high" },
                { entityType: "email", value: "a@b.co", start: 0, end: 6, confidence: "medium" }
              ]
            })
          }
        }
      ]
    }
  });

  const provider = buildProvider(fetchImpl);
  const result = await provider.detectText({ text: "a@b.co", entityTypes: ["email"] });
  expect(result.findings.length).toBe(1);
  expect(result.findings[0]?.entityType).toBe("email");
});

test("detectText drops findings whose entityType is not in the allowed list", async () => {
  const fetchImpl = buildFakeFetch({
    responsePayload: {
      choices: [
        {
          message: {
            content: JSON.stringify({
              findings: [
                { entityType: "phone", value: "555-1212", start: 0, end: 8, confidence: "high" }
              ]
            })
          }
        }
      ]
    }
  });

  const provider = buildProvider(fetchImpl);
  const result = await provider.detectText({ text: "555-1212", entityTypes: ["email"] });
  expect(result.findings.length).toBe(0);
});

test("detectText drops findings whose value cannot be anchored in the source text", async () => {
  const fetchImpl = buildFakeFetch({
    responsePayload: {
      choices: [
        {
          message: {
            content: JSON.stringify({
              findings: [
                // Normalized phone the model returned with bad offsets; doesn't match source verbatim.
                { entityType: "phone", value: "+14155552671", start: -1, end: -1, confidence: "high" },
                { entityType: "email", value: "a@b.co", start: -1, end: -1, confidence: "high" }
              ]
            })
          }
        }
      ]
    }
  });

  const provider = buildProvider(fetchImpl);
  const result = await provider.detectText({
    text: "call (415) 555-2671 or email a@b.co",
    entityTypes: ["phone", "email"]
  });

  // Phone finding is dropped (unanchorable); email is kept via indexOf fallback.
  expect(result.findings.length).toBe(1);
  expect(result.findings[0]?.entityType).toBe("email");
  expect(result.findings[0]?.value).toBe("a@b.co");
});

test("detectText rejects offsets whose slice does not match the claimed value", async () => {
  const fetchImpl = buildFakeFetch({
    responsePayload: {
      choices: [
        {
          message: {
            content: JSON.stringify({
              findings: [
                // Offsets 0..6 slice "hello " — not the claimed "a@b.co". Fallback indexOf also fails.
                { entityType: "email", value: "a@b.co", start: 0, end: 6, confidence: "high" }
              ]
            })
          }
        }
      ]
    }
  });

  const provider = buildProvider(fetchImpl);
  const result = await provider.detectText({ text: "hello world", entityTypes: ["email"] });
  expect(result.findings.length).toBe(0);
});

test("transformText returns transformed content and findings", async () => {
  const fetchImpl = buildFakeFetch({
    responsePayload: {
      choices: [
        {
          message: {
            content: JSON.stringify({
              transformedText: "contact me: [REDACTED:email]",
              findings: [
                { entityType: "email", value: "a@b.co", start: 12, end: 18, confidence: "high" }
              ]
            })
          }
        }
      ]
    }
  });

  const provider = buildProvider(fetchImpl);
  const result = await provider.transformText({
    text: "contact me: a@b.co",
    entityTypes: ["email"]
  });

  expect(result.transformedText).toBe("contact me: [REDACTED:email]");
  expect(result.findings.length).toBe(1);
});

test("transformText falls back to original input text when transformedText is missing", async () => {
  const fetchImpl = buildFakeFetch({
    responsePayload: {
      choices: [
        {
          message: {
            content: JSON.stringify({
              // no transformedText returned
              findings: []
            })
          }
        }
      ]
    }
  });
  const provider = buildProvider(fetchImpl);
  const result = await provider.transformText({
    text: "leave me alone",
    entityTypes: ["email"]
  });
  expect(result.transformedText).toBe("leave me alone");
});

test("transformText throws when transformedText is missing but findings are present", async () => {
  // The model reported PII but gave us no redacted text. Falling back to the
  // raw input would forward unredacted PII while claiming a transform — instead
  // we fail so the service fails closed.
  const fetchImpl = buildFakeFetch({
    responsePayload: {
      choices: [
        {
          message: {
            content: JSON.stringify({
              // no transformedText returned
              findings: [
                { entityType: "email", value: "a@b.co", start: 0, end: 6, confidence: "high" }
              ]
            })
          }
        }
      ]
    }
  });
  const provider = buildProvider(fetchImpl);
  const error = await provider
    .transformText({ text: "a@b.co", entityTypes: ["email"] })
    .catch((e: unknown) => e);
  expect(error instanceof OpenAiCompatiblePiiProviderError).toBeTruthy();
  expect((error as OpenAiCompatiblePiiProviderError).code).toBe("transform_missing_output");
});

test("transformText honors per-call model override", async () => {
  const captured: CapturedRequest[] = [];
  const fetchImpl = buildFakeFetch({
    responsePayload: {
      choices: [{ message: { content: JSON.stringify({ transformedText: "x", findings: [] }) } }]
    },
    capture: captured
  });
  const provider = buildProvider(fetchImpl);
  const result = await provider.transformText({
    text: "y",
    entityTypes: ["email"],
    model: "custom-model"
  });
  expect(result.providerModel).toBe("custom-model");
  const body = captured[0].body as Record<string, unknown>;
  expect(body.model).toBe("custom-model");
});

test("scanArtifact reads content lazily and surfaces summary", async () => {
  const fetchImpl = buildFakeFetch({
    responsePayload: {
      choices: [
        {
          message: {
            content: JSON.stringify({
              findings: [
                { entityType: "email", value: "a@b.co", start: 0, end: 6, confidence: "high" }
              ],
              summary: "Found one email address."
            })
          }
        }
      ]
    }
  });

  let reads = 0;
  const provider = buildProvider(fetchImpl);
  const result = await provider.scanArtifact({
    artifactId: "art_1",
    contentType: "text/plain",
    readContent: async () => {
      reads += 1;
      return "a@b.co";
    },
    entityTypes: ["email"]
  });

  expect(reads).toBe(1);
  expect(result.summaryText).toBe("Found one email address.");
  expect(result.findings.length).toBe(1);
});

test("callChat throws timeout error when provider exceeds the budget", async () => {
  const fetchImpl = buildFakeFetch({ delayMs: 200 });
  const provider = buildProvider(fetchImpl, { timeoutMs: 25 });

  const error = await provider.detectText({ text: "hi", entityTypes: ["email"] }).catch((e: unknown) => e);
  expect(error instanceof OpenAiCompatiblePiiProviderError).toBeTruthy();
  expect((error as OpenAiCompatiblePiiProviderError).code).toBe("timeout");
});

test("callChat maps a rejected fetch (not a timeout) to network_error", async () => {
  // A fetch that rejects with a plain Error (DNS/connection refused/reset) — not
  // via the timeout AbortController — must map to network_error. The circuit
  // breaker records on this code, so mis-mapping it mis-drives breaker health.
  const fetchImpl = (async () => {
    throw new Error("ECONNREFUSED 127.0.0.1:11434");
  }) as unknown as typeof fetch;

  const provider = buildProvider(fetchImpl);
  const error = await provider.detectText({ text: "hi", entityTypes: ["email"] }).catch((e: unknown) => e);
  expect(error instanceof OpenAiCompatiblePiiProviderError).toBeTruthy();
  expect((error as OpenAiCompatiblePiiProviderError).code).toBe("network_error");
});

test("callChat throws empty_response when a 200 carries no message content", async () => {
  // A syntactically valid 200 whose choices[0].message.content is null must map
  // to empty_response, NOT invalid_json (there's nothing to JSON.parse).
  const fetchImpl = buildFakeFetch({
    responsePayload: { choices: [{ message: { content: null } }] }
  });

  const provider = buildProvider(fetchImpl);
  const error = await provider.detectText({ text: "hi", entityTypes: ["email"] }).catch((e: unknown) => e);
  expect(error instanceof OpenAiCompatiblePiiProviderError).toBeTruthy();
  expect((error as OpenAiCompatiblePiiProviderError).code).toBe("empty_response");
});

test("callChat distinguishes an external-caller abort from the internal timeout", async () => {
  // When the CALLER's signal aborts (turn cancelled / gateway disconnect), the
  // error must NOT be reported as `timeout` — that would blame the PII model for
  // a client-side cancellation and skew breaker/latency signals.
  // A realistic fetch rejects immediately on an already-aborted signal.
  const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
    return new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }) as unknown as typeof fetch;
  const provider = buildProvider(fetchImpl, { timeoutMs: 5_000 });
  const controller = new AbortController();
  controller.abort(); // already aborted before the call

  const pending = provider.detectText({ text: "hi", entityTypes: ["email"] }, controller.signal);
  await expect(pending).rejects.toBeInstanceOf(OpenAiCompatiblePiiProviderError);
  await expect(pending).rejects.toMatchObject({ code: "network_error" });
});

test("callChat surfaces HTTP errors with a bounded message", async () => {
  const fetchImpl = buildFakeFetch({
    status: 500,
    responseBodyText: "upstream exploded"
  });

  const provider = buildProvider(fetchImpl);
  const error = await provider.detectText({ text: "hi", entityTypes: ["email"] }).catch((e: unknown) => e);
  expect(error instanceof OpenAiCompatiblePiiProviderError).toBeTruthy();
  expect((error as OpenAiCompatiblePiiProviderError).code).toBe("http_error");
});

test("callChat never puts a 4xx response body in the error message", async () => {
  // The message goes to pii_scan_jobs.error_message, and the analytics error
  // rollup shows it to admins. OpenAI-compatible gateways
  // commonly echo the offending request back in a 4xx body — which here is the
  // text under scan — so retaining it defeats rawRetention='never'.
  const scannedText = "Jane Doe, SSN 123-45-6789, jane@example.test";
  const fetchImpl = buildFakeFetch({
    status: 400,
    responseBodyText: JSON.stringify({
      error: {
        message: `Invalid request. Input was: ${scannedText}`,
        type: "invalid_request_error",
        code: "context_length_exceeded"
      }
    })
  });

  const provider = buildProvider(fetchImpl);
  const error = await provider
    .detectText({ text: scannedText, entityTypes: ["email"] })
    .catch((e: unknown) => e);

  expect(error instanceof OpenAiCompatiblePiiProviderError).toBeTruthy();
  const message = (error as Error).message;

  // The status and the vendor's error CODE survive — that is what an operator
  // needs to fix the configuration.
  expect(message).toContain("400");
  expect(message).toContain("context_length_exceeded");

  // The echoed request does not.
  expect(message).not.toContain(scannedText);
  expect(message).not.toContain("123-45-6789");
  expect(message).not.toContain("jane@example.test");
  expect(message).not.toContain("Invalid request. Input was");
});

test("callChat omits a code when the 4xx body carries none", async () => {
  // A plain-text or unrecognised body contributes nothing at all, rather than
  // a truncated slice of it.
  const fetchImpl = buildFakeFetch({
    status: 413,
    responseBodyText: "<html>Payload Too Large: Jane Doe, SSN 123-45-6789</html>"
  });

  const provider = buildProvider(fetchImpl);
  const error = await provider.detectText({ text: "hi", entityTypes: ["email"] }).catch((e: unknown) => e);
  const message = (error as Error).message;

  expect(message).toContain("413");
  expect(message).not.toContain("123-45-6789");
  expect(message).not.toContain("Payload Too Large");
});

test("callChat throws invalid_json when model output is not parseable", async () => {
  const fetchImpl = buildFakeFetch({
    responsePayload: {
      choices: [{ message: { content: "not json at all" } }]
    }
  });

  const provider = buildProvider(fetchImpl);
  const error = await provider.detectText({ text: "hi", entityTypes: ["email"] }).catch((e: unknown) => e);
  expect(error instanceof OpenAiCompatiblePiiProviderError).toBeTruthy();
  expect((error as OpenAiCompatiblePiiProviderError).code).toBe("invalid_json");
  expect((error as OpenAiCompatiblePiiProviderError).message).toBe("PII model response was not valid JSON.");
});

test("callChat surfaces provider_error when payload contains an error object", async () => {
  const fetchImpl = buildFakeFetch({
    responsePayload: { error: { message: "out of credits", code: "insufficient_credits" } }
  });

  const provider = buildProvider(fetchImpl);
  const error = await provider.detectText({ text: "hi", entityTypes: ["email"] }).catch((e: unknown) => e);
  expect(error instanceof OpenAiCompatiblePiiProviderError).toBeTruthy();
  expect((error as OpenAiCompatiblePiiProviderError).code).toBe("provider_error");
});

test("breaker_open: provider rejects calls when the breaker disallows", async () => {
  const fetchImpl = buildFakeFetch({});
  const breaker = new InMemoryPiiCircuitBreaker({
    name: "test",
    failureThreshold: 1,
    windowMs: 60_000,
    cooldownMs: 30_000
  });
  // Pre-trip the breaker.
  const admission = await breaker.admit();
  if (!admission.allowed) throw new Error("expected an admission");
  await breaker.record(admission.permit, "failure");

  let fetchCalled = 0;
  const trackingFetch: typeof fetch = (input, init) => {
    fetchCalled += 1;
    return fetchImpl(input, init);
  };
  const provider = buildProvider(trackingFetch, { breaker });

  const error = await provider.detectText({ text: "hi", entityTypes: ["email"] }).catch((e: unknown) => e);
  expect(error instanceof OpenAiCompatiblePiiProviderError).toBeTruthy();
  expect((error as OpenAiCompatiblePiiProviderError).code).toBe("breaker_open");
  // Critical assertion: fetch was never called. Breaker saved the round trip.
  expect(fetchCalled).toBe(0);
});

test("breaker records failures from real provider errors", async () => {
  const fetchImpl = buildFakeFetch({ status: 500, responseBodyText: "boom" });
  const breaker = new InMemoryPiiCircuitBreaker({
    name: "test",
    failureThreshold: 2,
    windowMs: 60_000,
    cooldownMs: 30_000
  });
  const provider = buildProvider(fetchImpl, { breaker });

  await expect(() => provider.detectText({ text: "hi", entityTypes: ["email"] })).rejects.toThrow();
  await expect(() => provider.detectText({ text: "hi", entityTypes: ["email"] })).rejects.toThrow();

  // After 2 http_error failures the breaker is open.
  const snap = await breaker.snapshot();
  expect(snap.state).toBe("open");
});

test("breaker records success and resets the failure count", async () => {
  const breaker = new InMemoryPiiCircuitBreaker({
    name: "test",
    failureThreshold: 3,
    windowMs: 60_000,
    cooldownMs: 30_000
  });
  // 2 http_error + 1 success (status 200 with empty findings).
  let callCount = 0;
  const flakyFetch: typeof fetch = async (input, init) => {
    callCount += 1;
    if (callCount <= 2) {
      return new Response("boom", { status: 500 });
    }
    return buildFakeFetch({})(input, init);
  };
  const provider = buildProvider(flakyFetch, { breaker });

  await expect(() => provider.detectText({ text: "hi", entityTypes: ["email"] })).rejects.toThrow();
  await expect(() => provider.detectText({ text: "hi", entityTypes: ["email"] })).rejects.toThrow();
  // Just-under-threshold and a success follows: breaker stays closed and the count resets.
  await provider.detectText({ text: "hi", entityTypes: ["email"] });
  const snap = await breaker.snapshot();
  expect(snap.state).toBe("closed");
  expect(snap.failureCount).toBe(0);
});

test("scanCsvPreview: sends preview as user content with CSV-aware system prompt", async () => {
  const capture: CapturedRequest[] = [];
  const fetchImpl = buildFakeFetch({
    capture,
    responsePayload: {
      choices: [
        {
          message: {
            content: JSON.stringify({
              findings: [
                { entityType: "person_name", value: "Alice", confidence: "high" }
              ],
              summary: "name column"
            })
          }
        }
      ]
    }
  });
  const provider = buildProvider(fetchImpl);

  const result = await provider.scanCsvPreview!({
    artifactId: "art-1",
    preview: "name,city\nAlice,Paris",
    entityTypes: ["person_name", "email"]
  });

  expect(result.findings.length).toBe(1);
  expect(result.findings[0]!.entityType).toBe("person_name");
  // Preview-derived findings have synthetic offsets.
  expect(result.findings[0]!.start).toBe(0);
  expect(result.findings[0]!.end).toBe(0);
  expect(result.summaryText).toBe("name column");

  // System prompt mentions CSV preview semantics.
  expect(capture.length).toBe(1);
  const body = capture[0]!.body as { messages: Array<{ role: string; content: string }> };
  const sysPrompt = body.messages.find((m) => m.role === "system")!.content;
  expect(sysPrompt).toMatch(/CSV preview/i);
  // User message contains the preview.
  const userMsg = body.messages.find((m) => m.role === "user")!.content;
  expect(userMsg).toMatch(/Alice,Paris/);
});

test("scanCsvPreview: drops findings with entity types not in the allowed list", async () => {
  const fetchImpl = buildFakeFetch({
    responsePayload: {
      choices: [
        {
          message: {
            content: JSON.stringify({
              findings: [
                { entityType: "email", value: "a@b.co", confidence: "high" },
                { entityType: "person_name", value: "Alice", confidence: "high" }
              ]
            })
          }
        }
      ]
    }
  });
  const provider = buildProvider(fetchImpl);

  // Only allow email; person_name should be filtered out.
  const result = await provider.scanCsvPreview!({
    artifactId: "art-1",
    preview: "name,email\nAlice,a@b.co",
    entityTypes: ["email"]
  });

  expect(result.findings.length).toBe(1);
  expect(result.findings[0]!.entityType).toBe("email");
});

test("scanCsvPreview: drops findings with unknown entity types", async () => {
  const fetchImpl = buildFakeFetch({
    responsePayload: {
      choices: [
        {
          message: {
            content: JSON.stringify({
              findings: [
                { entityType: "passport_number", value: "X1234", confidence: "high" }
              ]
            })
          }
        }
      ]
    }
  });
  const provider = buildProvider(fetchImpl);

  const result = await provider.scanCsvPreview!({
    artifactId: "art-1",
    preview: "id\nX1234",
    entityTypes: ["email", "person_name", "phone", "address", "financial", "government_id"]
  });

  // passport_number isn't in PII_ENTITY_TYPES, so it's dropped.
  expect(result.findings.length).toBe(0);
});

test("ollama wire format posts to /api/chat with format:json and parses message.content", async () => {
  const capture: CapturedRequest[] = [];
  const fetchImpl = buildFakeFetch({
    capture,
    // Ollama native shape: findings live at message.content, not choices[].
    responsePayload: {
      message: {
        content: JSON.stringify({
          findings: [
            { entityType: "email", value: "a@b.co", start: 12, end: 18, confidence: "high" }
          ]
        })
      }
    }
  });

  const provider = buildProvider(fetchImpl, {
    baseUrl: "http://10.0.0.1:11434",
    wireFormat: "ollama"
  });
  const result = await provider.detectText({
    text: "contact me: a@b.co",
    entityTypes: ["email", "phone"]
  });

  expect(result.findings.length).toBe(1);
  expect(result.findings[0]?.entityType).toBe("email");

  const request = capture[0];
  expect(request.url).toBe("http://10.0.0.1:11434/api/chat");
  const body = request.body as {
    stream: boolean;
    format: string;
    options: { temperature: number };
    think?: boolean;
  };
  expect(body.stream).toBe(false);
  expect(body.format).toBe("json");
  expect(body.options.temperature).toBe(0);
  // think is omitted unless disableThinking is set.
  expect(body.think).toBeUndefined();
  // response_format is an OpenAI-only concept; must not leak into ollama body.
  expect((body as Record<string, unknown>).response_format).toBeUndefined();
});

test("ollama wire format sends think:false when disableThinking is set", async () => {
  const capture: CapturedRequest[] = [];
  const fetchImpl = buildFakeFetch({
    capture,
    responsePayload: { message: { content: JSON.stringify({ findings: [] }) } }
  });

  const provider = buildProvider(fetchImpl, {
    baseUrl: "http://10.0.0.1:11434",
    wireFormat: "ollama",
    disableThinking: true
  });
  await provider.detectText({ text: "nothing here", entityTypes: ["email"] });

  const body = capture[0].body as { think?: boolean };
  expect(body.think).toBe(false);
});

test("ollama wire format surfaces a string-typed error field as provider_error", async () => {
  const fetchImpl = buildFakeFetch({
    responsePayload: { error: "model not found" }
  });
  const provider = buildProvider(fetchImpl, { wireFormat: "ollama" });

  await expect(
    provider.detectText({ text: "x", entityTypes: ["email"] })
  ).rejects.toMatchObject({ code: "provider_error" });
});

test("a caller abort releases the half-open probe instead of reopening the breaker", async () => {
  let now = 1_000_000;
  const breaker = new InMemoryPiiCircuitBreaker({
    name: "test", failureThreshold: 1, windowMs: 60_000, cooldownMs: 1_000, now: () => now
  });
  const tripping = await breaker.admit();
  if (!tripping.allowed) throw new Error("expected an admission");
  await breaker.record(tripping.permit, "failure");
  now += 1_000;
  // The call that becomes the probe hangs until its caller aborts.
  const fetchImpl = buildFakeFetch({ delayMs: 60_000 });
  const provider = buildProvider(fetchImpl, { breaker, timeoutMs: 30_000 });
  const caller = new AbortController();
  const pending = provider.detectText({ text: "hi", entityTypes: ["email"] }, caller.signal);
  await vi.waitFor(async () => expect((await breaker.snapshot()).state).toBe("half_open"));
  expect(await breaker.admit()).toEqual({ allowed: false });
  caller.abort();
  await expect(pending).rejects.toBeInstanceOf(Error);
  // The abort says nothing about the provider: still half-open, and the next
  // call is the probe at once, without waiting for the probe TTL.
  expect((await breaker.snapshot()).state).toBe("half_open");
  const next = await breaker.admit();
  expect(next.allowed && next.permit.probe).toBeTruthy();
});

test("a provider that sends headers and then stalls the body times out and counts as a failure", async () => {
  const breaker = new InMemoryPiiCircuitBreaker({ name: "test", failureThreshold: 1, windowMs: 60_000, cooldownMs: 30_000 });
  const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        init?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
      }
    });
    return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  const provider = buildProvider(fetchImpl, { breaker, timeoutMs: 50 });
  await expect(provider.detectText({ text: "hi", entityTypes: ["email"] })).rejects.toMatchObject({ code: "timeout" });
  expect((await breaker.snapshot()).state).toBe("open");
});

test("detectText drops an empty finding for a prompt and keeps it for a caller that redacts", async () => {
  const provider = buildProvider(buildFakeFetch({
    responsePayload: {
      choices: [{
        message: {
          content: JSON.stringify({
            findings: [{ entityType: "email", value: "" }, { entityType: "person_name", value: "J. Doe" }]
          })
        }
      }]
    }
  }));
  const input = { text: "What is the capital of France?", entityTypes: ["email" as const, "person_name" as const] };
  expect((await provider.detectText(input)).findings).toEqual([]);
  expect((await provider.detectText({ ...input, keepUnlocated: true })).findings).toEqual([
    { entityType: "email", value: "", start: 0, end: 0, confidence: "medium" },
    { entityType: "person_name", value: "J. Doe", start: 0, end: 0, confidence: "medium" }
  ]);
});
