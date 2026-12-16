import { afterEach, describe, expect, it, vi } from "vitest";

import { AVAILABLE_MODELS } from "../../domain/models.js";
import {
  applyReasoningEffort,
  defaultEffortForModel,
  defaultModelId,
  ProviderKeyMissingError,
  resolveModelConstruction
} from "./model-registry.js";
import { readSseStream, type SseEvent } from "./sse.js";

const encoder = new TextEncoder();

/** A body that sends each chunk as it is, then closes. */
function bodyOf(chunks: Array<string | Uint8Array>) {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      controller.close();
    },
    cancel
  });
  return { body, cancel };
}

/** A body that sends the chunks, then waits for ever. */
function hangingBody(chunks: string[] = []) {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
    },
    cancel
  });
  return { body, cancel };
}

async function collect(stream: AsyncIterable<SseEvent>): Promise<SseEvent[]> {
  const events: SseEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe("readSseStream", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("parses events across chunk boundaries and a split UTF-8 character, and drops an unfinished last line", async () => {
    const accent = encoder.encode("é");
    const { body } = bodyOf([
      "event: message\ndata: {\"a\":",
      "1}\n\n",
      "data: caf",
      accent.slice(0, 1),
      accent.slice(1),
      "\n\nevent: done\ndata: end\n\n",
      "data: never dispatched\n"
    ]);

    expect(await collect(readSseStream(body, new AbortController().signal))).toEqual([
      { event: "message", data: '{"a":1}' },
      { event: "message", data: "café" },
      { event: "done", data: "end" }
    ]);
  });

  it("throws the abort reason at once when the signal is already aborted, and cancels the body", async () => {
    const { body, cancel } = hangingBody();
    const controller = new AbortController();
    controller.abort(new Error("stopped"));

    await expect(collect(readSseStream(body, controller.signal))).rejects.toThrow("stopped");
    expect(cancel).toHaveBeenCalled();
  });

  it.each([
    ["a string reason", "user stop", "user stop"],
    ["no reason", undefined, "This operation was aborted"]
  ])("ends a read that waits when the signal aborts, with %s", async (_, reason, message) => {
    const { body } = hangingBody(["data: first\n\n"]);
    const controller = new AbortController();
    const events: SseEvent[] = [];

    const reading = (async () => {
      for await (const event of readSseStream(body, controller.signal, 0)) {
        events.push(event);
        controller.abort(reason);
      }
    })();

    await expect(reading).rejects.toThrow(message);
    expect(events).toEqual([{ event: "message", data: "first" }]);
  });

  it("names the error AbortError when the reason is not an error", async () => {
    const { body } = hangingBody();
    const controller = new AbortController();
    controller.abort("plain");

    const error = await collect(readSseStream(body, controller.signal)).catch((err: unknown) => err);
    expect(error).toMatchObject({ name: "AbortError", message: "plain" });
  });

  it("fails a stream that stays silent past the idle limit", async () => {
    vi.useFakeTimers();
    const { body, cancel } = hangingBody();

    const reading = collect(readSseStream(body, new AbortController().signal, 1_000));
    const outcome = expect(reading).rejects.toThrow("Provider stream idle timeout after 1000ms.");
    await vi.advanceTimersByTimeAsync(1_000);

    await outcome;
    expect(cancel).toHaveBeenCalled();
  });

  it("fails an unfinished event that grows past the size limit", async () => {
    const { body } = bodyOf([`data: ${"x".repeat(4 * 1024 * 1024)}`]);

    await expect(collect(readSseStream(body, new AbortController().signal))).rejects.toThrow(
      "Provider SSE unfinished event exceeded maximum size."
    );
  });

  it("stops the body when the consumer leaves early", async () => {
    const { body, cancel } = hangingBody(["data: one\n\ndata: two\n\n"]);

    for await (const event of readSseStream(body, new AbortController().signal)) {
      expect(event).toEqual({ event: "message", data: "one" });
      break;
    }

    expect(cancel).toHaveBeenCalled();
  });
});

describe("resolveModelConstruction", () => {
  it("uses the catalog entry for a known model", () => {
    const model = AVAILABLE_MODELS.find((entry) => entry.provider === "anthropic")!;

    expect(resolveModelConstruction(model.id)).toEqual({
      provider: "anthropic",
      vendorModel: model.id.slice(model.id.indexOf("/") + 1),
      initModelId: `anthropic:${model.id.slice(model.id.indexOf("/") + 1)}`,
      baseUrl: null,
      contextWindow: model.contextWindow
    });
  });

  it("takes the provider from the namespace of a custom id, and keeps the slashes after it", () => {
    expect(resolveModelConstruction("openrouter/vendor/model-x", 64_000)).toEqual({
      provider: "openrouter",
      vendorModel: "vendor/model-x",
      initModelId: "openai:vendor/model-x",
      baseUrl: "https://openrouter.ai/api/v1",
      contextWindow: 64_000
    });
  });

  it.each([
    ["an unknown namespace", "acme/model", "model"],
    ["no namespace", "bare-model", "bare-model"]
  ])("falls back to Anthropic and a 200,000 token window for %s", (_, modelId, vendorModel) => {
    for (const window of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(resolveModelConstruction(modelId, window)).toMatchObject({ provider: "anthropic", vendorModel, contextWindow: 200_000 });
    }
  });
});

describe("applyReasoningEffort", () => {
  it("sends nothing when no effort is set", () => {
    expect(applyReasoningEffort("anthropic", null)).toEqual({});
    expect(applyReasoningEffort("openai", undefined)).toEqual({});
  });

  it("maps efforts to the Anthropic adaptive thinking payload", () => {
    expect(applyReasoningEffort("anthropic", "none")).toEqual({});
    expect(applyReasoningEffort("anthropic", "minimal")).toEqual({ thinking: { type: "adaptive" }, output_config: { effort: "low" } });
    expect(applyReasoningEffort("anthropic", "high")).toEqual({ thinking: { type: "adaptive" }, output_config: { effort: "high" } });
  });

  it("passes the effort to OpenAI-compatible providers as it is", () => {
    for (const provider of ["openai", "openrouter", "zai"] as const) {
      expect(applyReasoningEffort(provider, "minimal")).toEqual({ reasoning: { effort: "minimal" } });
    }
  });

  it("maps efforts to Google thinking levels", () => {
    expect(applyReasoningEffort("google", "none")).toEqual({ thinkingConfig: { thinkingBudget: 0 } });
    expect(applyReasoningEffort("google", "minimal")).toEqual({ thinkingConfig: { thinkingLevel: "LOW" } });
    expect(applyReasoningEffort("google", "low")).toEqual({ thinkingConfig: { thinkingLevel: "LOW" } });
    expect(applyReasoningEffort("google", "medium")).toEqual({ thinkingConfig: { thinkingLevel: "MEDIUM" } });
    expect(applyReasoningEffort("google", "xhigh")).toEqual({ thinkingConfig: { thinkingLevel: "HIGH" } });
  });
});

describe("model defaults", () => {
  it("returns the default model of the catalog and the default effort of a model", () => {
    const expected = AVAILABLE_MODELS.find((model) => model.isDefault) ?? AVAILABLE_MODELS[0]!;

    expect(defaultModelId()).toBe(expected.id);
    expect(defaultEffortForModel(expected.id)).toBe(expected.defaultEffort);
    expect(defaultEffortForModel("not-a-model")).toBeNull();
  });

  it("tells the user which provider key is missing", () => {
    const error = new ProviderKeyMissingError("google");

    expect(error).toMatchObject({ name: "ProviderKeyMissingError", statusCode: 400, provider: "google" });
    expect(error.message).toContain('"google" model provider');
  });
});
