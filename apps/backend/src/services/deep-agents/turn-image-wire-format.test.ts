// Pins how each provider client writes the image block of a turn. The clients
// decide the wire format, and a client can drop a block that it does not know
// (see buildTurnImagesMessage). A dependency update that changes a format, or
// drops the image, fails here and not in a live provider call.
//
// No request leaves the process: `fetch` is a stub that records the body.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initChatModel } from "langchain";
import { MemorySaver } from "@langchain/langgraph";

import { createSilentLogger } from "../../test-helpers/silent-logger.js";
import {
  buildOpenAiResponsesApiOptions,
  buildProviderBaseUrlOptions,
  createDeepAgentsSessionRuntime,
  resolveModelConstruction
} from "./deep-agents-graph.js";
import { buildTurnImagesMessage } from "./turn-images-middleware.js";

const DATA = "iVBORw0KGgoAAAANSUhEUg==";
const IMAGE = { name: "chart.png", mimeType: "image/png", data: DATA };

let bodies: unknown[] = [];

beforeEach(() => {
  bodies = [];
  vi.stubGlobal("fetch", async (request: unknown, init?: { body?: unknown }) => {
    const body = request instanceof Request ? await request.clone().text() : init?.body;
    bodies.push(JSON.parse(String(body)));
    return new Response(JSON.stringify({ error: { message: "stub" } }), {
      status: 400, headers: { "content-type": "application/json" }
    });
  });
});

afterEach(() => { vi.unstubAllGlobals(); });

/** The request body that the catalog model's client sends for one image turn. */
async function requestBodyFor(modelId: string): Promise<Record<string, unknown>> {
  const { provider, initModelId, baseUrl } = resolveModelConstruction(modelId);
  const model = await initChatModel(initModelId, {
    apiKey: "test-key",
    maxRetries: 0,
    ...buildProviderBaseUrlOptions(provider, baseUrl),
    ...buildOpenAiResponsesApiOptions(provider)
  });
  await model.invoke([buildTurnImagesMessage([IMAGE])]).catch(() => undefined);
  expect(bodies).toHaveLength(1);
  return bodies[0] as Record<string, unknown>;
}

it("Anthropic gets a base64 image source", async () => {
  const body = await requestBodyFor("deepagents/claude-haiku-5-5") as { messages: Array<{ role: string; content: unknown[] }> };
  expect(body.messages).toHaveLength(1);
  expect(body.messages[0]!.role).toBe("user");
  expect(body.messages[0]!.content).toEqual([
    { type: "text", text: expect.stringContaining("Images that the user attached to this turn") },
    { type: "text", text: "Image 1: chart.png" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: DATA } }
  ]);
});

it("OpenAI (Responses API) gets an input_image data URL", async () => {
  const body = await requestBodyFor("openai/gpt-6-luna") as { input: Array<{ role: string; content: Array<Record<string, unknown>> }> };
  expect(body.input).toHaveLength(1);
  expect(body.input[0]!.role).toBe("user");
  expect(body.input[0]!.content.map((part) => part.type)).toEqual(["input_text", "input_text", "input_image"]);
  expect(body.input[0]!.content[2]).toMatchObject({ type: "input_image", image_url: `data:image/png;base64,${DATA}` });
});

it.each([
  ["OpenRouter", "openrouter/x-ai/grok-4.7"],
  // Z.AI models do not get images today (supportsImageInput is false). The
  // client is the same Chat Completions client, so its format is pinned too.
  ["Z.AI", "zai/glm-5.3-flash"]
])("%s (Chat Completions) gets an image_url data URL", async (_name, modelId) => {
  const body = await requestBodyFor(modelId) as { messages: Array<{ role: string; content: unknown[] }> };
  expect(body.messages).toHaveLength(1);
  expect(body.messages[0]!.role).toBe("user");
  expect(body.messages[0]!.content).toEqual([
    { type: "text", text: expect.stringContaining("Images that the user attached to this turn") },
    { type: "text", text: "Image 1: chart.png" },
    { type: "image_url", image_url: { url: `data:image/png;base64,${DATA}` } }
  ]);
});

it("Google gets inline data", async () => {
  const body = await requestBodyFor("google/gemini-4-hydrogen") as { contents: Array<{ role: string; parts: unknown[] }> };
  expect(body.contents).toHaveLength(1);
  expect(body.contents[0]!.role).toBe("user");
  expect(body.contents[0]!.parts).toEqual([
    { text: expect.stringContaining("Images that the user attached to this turn") },
    { text: "Image 1: chart.png" },
    { inlineData: { mimeType: "image/png", data: DATA } }
  ]);
});

// The same check through the complete agent graph: the deepagents middleware
// stack of each provider (prompt caching for Anthropic, summarization, file
// tools, unsupported content) runs between the image middleware and the client.
it.each([
  ["Anthropic", "deepagents/claude-haiku-5-5", `{"type":"image","source":{"type":"base64","media_type":"image/png","data":"${DATA}"`],
  ["OpenAI", "openai/gpt-6-luna", `"image_url":"data:image/png;base64,${DATA}"`],
  ["OpenRouter", "openrouter/x-ai/grok-4.7", `"image_url":{"url":"data:image/png;base64,${DATA}"}`],
  ["Google", "google/gemini-4-hydrogen", `{"inlineData":{"mimeType":"image/png","data":"${DATA}"}}`]
])("the agent graph sends the image of a turn to %s, and a refused request keeps it out of the error", async (_name, modelId, wireImage) => {
  const checkpointer = new MemorySaver();
  const runtime = createDeepAgentsSessionRuntime({
    tenantId: "tenant", sessionId: "session", userId: "owner", runtimeId: "runtime",
    resolveProviderKey: async () => "test-key", systemPrompt: "Organization rule.",
    workspacePath: "/workspace", e2b: null, checkpointer, logger: createSilentLogger()
  });
  try {
    const graph = await runtime.getAgentForModel(modelId);
    let failure: unknown;
    try {
      for await (const _event of graph.streamEvents({ messages: [{ role: "user", content: "What does the chart show?" }] }, {
        version: "v2", configurable: { thread_id: "session" }, context: { projectInstructions: null, turnImages: [IMAGE] }
      })) { /* The stub refuses the request, so the run fails. */ }
    } catch (error) {
      failure = error;
    }

    expect(bodies.length).toBeGreaterThan(0);
    const sent = JSON.stringify(bodies[0]);
    expect(sent).toContain(wireImage);
    // One copy of the image, before the prompt of the turn.
    expect(sent.split(DATA)).toHaveLength(2);
    expect(sent.indexOf(DATA)).toBeLessThan(sent.indexOf("What does the chart show?"));
    expect(sent.indexOf("Image 1: chart.png")).toBeLessThan(sent.indexOf(DATA));

    // The provider refused the request. The error that the backend logs and
    // classifies holds no image bytes.
    expect(failure).toBeInstanceOf(Error);
    const error = failure as Error & { cause?: unknown };
    const errorText = [
      String(error), error.stack ?? "",
      JSON.stringify(error, Object.getOwnPropertyNames(error)),
      error.cause instanceof Error ? JSON.stringify(error.cause, Object.getOwnPropertyNames(error.cause)) : ""
    ].join("\n");
    expect(errorText).not.toContain(DATA);

    // The failed turn saved no image.
    for await (const tuple of checkpointer.list({ configurable: { thread_id: "session" } })) {
      expect(JSON.stringify([tuple.checkpoint, tuple.metadata, tuple.pendingWrites])).not.toContain(DATA);
    }
  } finally { await runtime.dispose(); }
});
