import { describe, expect, test, vi } from "vitest";

import { streamAnthropic } from "./anthropic.js";
import { streamGoogle } from "./google.js";
import { applyReasoningEffort, resolveModelConstruction } from "./model-registry.js";
import { streamOpenAiChat } from "./openai-chat.js";
import { streamOpenAiResponses } from "./openai-responses.js";
import {
  ModelRefusalError,
  ProviderHttpError,
  type AgentMessage,
  type ProviderStreamEvent
} from "./types.js";

function sseResponse(frames: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    }
  });
  return new Response(stream, { status, headers: { "content-type": "text/event-stream" } });
}

async function collect(iter: AsyncIterable<ProviderStreamEvent>): Promise<ProviderStreamEvent[]> {
  const out: ProviderStreamEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

describe("model-registry", () => {
  test("resolves catalog and custom models preserving OpenRouter inner slashes", () => {
    expect(resolveModelConstruction("deepagents/claude-sonnet-5")).toMatchObject({
      provider: "anthropic",
      vendorModel: "claude-sonnet-5"
    });
    expect(resolveModelConstruction("openrouter/anthropic/claude-sonnet-4")).toMatchObject({
      provider: "openrouter",
      vendorModel: "anthropic/claude-sonnet-4",
      baseUrl: "https://openrouter.ai/api/v1"
    });
    expect(resolveModelConstruction("zai/glm-5")).toMatchObject({
      provider: "zai",
      vendorModel: "glm-5"
    });
  });

  test("maps reasoning effort exhaustively per provider", () => {
    expect(applyReasoningEffort("anthropic", "none")).toEqual({});
    expect(applyReasoningEffort("anthropic", "minimal")).toEqual({
      thinking: { type: "adaptive" },
      output_config: { effort: "low" }
    });
    expect(applyReasoningEffort("anthropic", "high")).toEqual({
      thinking: { type: "adaptive" },
      output_config: { effort: "high" }
    });
    expect(applyReasoningEffort("openai", "medium")).toEqual({ reasoning: { effort: "medium" } });
    expect(applyReasoningEffort("google", "none")).toEqual({ thinkingConfig: { thinkingBudget: 0 } });
    expect(applyReasoningEffort("google", "high")).toEqual({ thinkingConfig: { thinkingLevel: "HIGH" } });
    expect(applyReasoningEffort("openrouter", "high")).toEqual({ reasoning: { effort: "high" } });
    expect(applyReasoningEffort("zai", "high")).toEqual({ reasoning: { effort: "high" } });
  });
});

describe("Anthropic Messages wire codec", () => {
  test("supports tool use, thinking+signature+redacted continuation across a second turn, images, and usage", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    let callNum = 0;
    const fetchFn: typeof fetch = async (_input, init) => {
      capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      callNum += 1;
      if (callNum === 1) {
        return sseResponse([
          `event: message_start\ndata: ${JSON.stringify({
            type: "message_start",
            message: {
              usage: { input_tokens: 100, cache_read_input_tokens: 400, cache_creation_input_tokens: 50, output_tokens: 0 }
            }
          })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({
            type: "content_block_start",
            index: 0,
            content_block: { type: "thinking", thinking: "" }
          })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "Inspect workspace." }
          })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: "content_block_delta",
            index: 0,
            delta: { type: "signature_delta", signature: "sig-turn-1" }
          })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({
            type: "content_block_start",
            index: 1,
            content_block: { type: "redacted_thinking", data: "opaque-redacted" }
          })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({
            type: "content_block_start",
            index: 2,
            content_block: { type: "tool_use", id: "toolu_1", name: "ls", input: {} }
          })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: "content_block_delta",
            index: 2,
            delta: { type: "input_json_delta", partial_json: '{"path":"/"}' }
          })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
            usage: { output_tokens: 25 }
          })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`
        ]);
      }
      return sseResponse([
        `event: message_start\ndata: ${JSON.stringify({
          type: "message_start",
          message: { usage: { input_tokens: 600, output_tokens: 0 } }
        })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" }
        })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Found report.md." }
        })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 12 }
        })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`
      ]);
    };

    const turn1Messages: AgentMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "Look" },
          { type: "image", mimeType: "image/png", data: "AAAA" }
        ]
      }
    ];
    const events1 = await collect(
      streamAnthropic({
        provider: "anthropic",
        modelId: "deepagents/claude-sonnet-5",
        vendorModel: "claude-sonnet-5",
        apiKey: "sk-ant-secret",
        baseUrl: "https://mock.anthropic.local",
        systemPrompt: "Be helpful.",
        messages: turn1Messages,
        tools: [{ name: "ls", description: "list", inputSchema: { type: "object", properties: {} } }],
        effort: "medium",
        signal: new AbortController().signal,
        maxRetries: 0,
        fetchFn
      })
    );

    const complete1 = events1.find((e) => e.type === "message_complete");
    expect(complete1).toMatchObject({
      stopReason: "tool_use",
      usage: { inputTokens: 550, cachedInputTokens: 400, outputTokens: 25, totalTokens: 575 }
    });

    // Second turn replays thinking+signature, redacted_thinking, tool_use, and tool_result.
    const turn2Messages: AgentMessage[] = [
      ...turn1Messages,
      { role: "assistant", content: complete1!.type === "message_complete" ? complete1!.content : [] },
      { role: "tool", toolCallId: "toolu_1", toolName: "ls", content: "/report.md (12 bytes)" },
      { role: "user", content: "Summarize it." }
    ];
    const events2 = await collect(
      streamAnthropic({
        provider: "anthropic",
        modelId: "deepagents/claude-sonnet-5",
        vendorModel: "claude-sonnet-5",
        apiKey: "sk-ant-secret",
        baseUrl: "https://mock.anthropic.local",
        systemPrompt: "Be helpful.",
        messages: turn2Messages,
        tools: [{ name: "ls", description: "list", inputSchema: { type: "object", properties: {} } }],
        effort: "medium",
        signal: new AbortController().signal,
        maxRetries: 0,
        fetchFn
      })
    );
    expect(events2.find((e) => e.type === "message_complete")).toMatchObject({
      stopReason: "end_turn",
      usage: { inputTokens: 600, outputTokens: 12, totalTokens: 612 }
    });
    expect(capturedBodies[0]!.system).toEqual([
      { type: "text", text: "Be helpful.", cache_control: { type: "ephemeral" } }
    ]);
    const turn2Wire = JSON.stringify(capturedBodies[1]!.messages);
    expect(turn2Wire).toContain('"signature":"sig-turn-1"');
    expect(turn2Wire).toContain('"type":"redacted_thinking","data":"opaque-redacted"');
    expect(turn2Wire).toContain('"tool_use_id":"toolu_1"');
  });

  test("returns usage=null when message_delta omits output_tokens after generating content", async () => {
    const fetchFn: typeof fetch = async () =>
      sseResponse([
        `event: message_start\ndata: ${JSON.stringify({
          type: "message_start",
          message: { usage: { input_tokens: 100, output_tokens: 0 } }
        })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "Generated text" }
        })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: "end_turn" }
        })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`
      ]);
    const events = await collect(
      streamAnthropic({
        provider: "anthropic",
        modelId: "deepagents/claude-sonnet-5",
        vendorModel: "claude-sonnet-5",
        apiKey: "sk-ant-test",
        baseUrl: "https://mock.anthropic.local",
        systemPrompt: null,
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        effort: null,
        signal: new AbortController().signal,
        maxRetries: 0,
        fetchFn
      })
    );
    const complete = events.find((e) => e.type === "message_complete");
    expect(complete).toMatchObject({ type: "message_complete", usage: null });
  });

  test("throws ModelRefusalError on stop_reason=refusal and never leaks secrets on HTTP error", async () => {
    const refusalFetch: typeof fetch = async () =>
      sseResponse([
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "refusal" } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`
      ]);
    await expect(
      collect(
        streamAnthropic({
          provider: "anthropic",
          modelId: "deepagents/claude-sonnet-5",
          vendorModel: "claude-sonnet-5",
          apiKey: "sk-ant-secret-999",
          baseUrl: "https://mock.anthropic.local",
          systemPrompt: null,
          messages: [{ role: "user", content: "bad" }],
          tools: [],
          effort: null,
          signal: new AbortController().signal,
          maxRetries: 0,
          fetchFn: refusalFetch
        })
      )
    ).rejects.toBeInstanceOf(ModelRefusalError);

    const errFetch: typeof fetch = async () =>
      new Response('{"error":"leaked-sensitive-body sk-ant-secret-999"}', { status: 401 });
    const caught = await collect(
      streamAnthropic({
        provider: "anthropic",
        modelId: "deepagents/claude-sonnet-5",
        vendorModel: "claude-sonnet-5",
        apiKey: "sk-ant-secret-999",
        baseUrl: "https://mock.anthropic.local",
        systemPrompt: null,
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        effort: null,
        signal: new AbortController().signal,
        maxRetries: 0,
        fetchFn: errFetch
      })
    ).catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ProviderHttpError);
    expect(String((caught as Error).message)).not.toContain("sk-ant-secret-999");
    expect(String((caught as Error).message)).not.toContain("leaked-sensitive-body");
  });
});

describe("OpenAI Responses wire codec", () => {
  test("supports store:false, input_image, encrypted reasoning continuation across a second turn, tool use, and usage", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    let callNum = 0;
    const fetchFn: typeof fetch = async (_input, init) => {
      capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      callNum += 1;
      if (callNum === 1) {
        return sseResponse([
          `data: ${JSON.stringify({
            type: "response.output_item.added",
            item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "ls" }
          })}\n\n`,
          `data: ${JSON.stringify({
            type: "response.function_call_arguments.delta",
            item_id: "fc_1",
            delta: '{"path":"/"}'
          })}\n\n`,
          `data: ${JSON.stringify({
            type: "response.completed",
            response: {
              status: "completed",
              output: [
                {
                  type: "reasoning",
                  id: "rs_1",
                  summary: [{ type: "summary_text", text: "Check root dir" }],
                  encrypted_content: "enc-payload-xyz"
                },
                { type: "function_call", id: "fc_1", call_id: "call_1", name: "ls", arguments: '{"path":"/"}' }
              ],
              usage: {
                input_tokens: 120,
                input_tokens_details: { cached_tokens: 20 },
                output_tokens: 30,
                output_tokens_details: { reasoning_tokens: 10 },
                total_tokens: 150
              }
            }
          })}\n\n`
        ]);
      }
      return sseResponse([
        `data: ${JSON.stringify({
          type: "response.completed",
          response: {
            status: "completed",
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] }],
            usage: { input_tokens: 160, output_tokens: 5, total_tokens: 165 }
          }
        })}\n\n`
      ]);
    };

    const userMsg: AgentMessage = {
      role: "user",
      content: [
        { type: "text", text: "Check image" },
        { type: "image", mimeType: "image/jpeg", data: "BBBB" }
      ]
    };
    const events1 = await collect(
      streamOpenAiResponses({
        provider: "openai",
        modelId: "openai/gpt-5",
        vendorModel: "gpt-5",
        apiKey: "sk-openai-test",
        baseUrl: "https://mock.openai.local/v1",
        systemPrompt: "System rules",
        messages: [userMsg],
        tools: [{ name: "ls", description: "list", inputSchema: { type: "object", properties: {} } }],
        effort: "high",
        signal: new AbortController().signal,
        maxRetries: 0,
        fetchFn
      })
    );

    const complete1 = events1.find((e) => e.type === "message_complete");
    expect(complete1).toMatchObject({
      stopReason: "tool_use",
      usage: { inputTokens: 120, cachedInputTokens: 20, outputTokens: 30, reasoningOutputTokens: 10, totalTokens: 150 }
    });
    expect(capturedBodies[0]!.store).toBe(false);
    expect(capturedBodies[0]!.reasoning).toEqual({ effort: "high" });
    expect(capturedBodies[0]!.include).toEqual(["reasoning.encrypted_content"]);
    expect(JSON.stringify(capturedBodies[0]!.input)).toContain("data:image/jpeg;base64,BBBB");

    // Second turn sends back opaque encrypted reasoning items + function_call_output.
    const assistantMsg: AgentMessage =
      complete1?.type === "message_complete"
        ? { role: "assistant", content: complete1.content, providerState: complete1.providerState }
        : { role: "assistant", content: [] };
    await collect(
      streamOpenAiResponses({
        provider: "openai",
        modelId: "openai/gpt-5",
        vendorModel: "gpt-5",
        apiKey: "sk-openai-test",
        baseUrl: "https://mock.openai.local/v1",
        systemPrompt: "System rules",
        messages: [
          userMsg,
          assistantMsg,
          { role: "tool", toolCallId: "call_1", toolName: "ls", content: "/data.csv" },
          { role: "user", content: "Next step" }
        ],
        tools: [{ name: "ls", description: "list", inputSchema: { type: "object", properties: {} } }],
        effort: "high",
        signal: new AbortController().signal,
        maxRetries: 0,
        fetchFn
      })
    );
    const turn2Input = JSON.stringify(capturedBodies[1]!.input);
    expect(turn2Input).toContain("enc-payload-xyz");
    expect(turn2Input).toContain('"type":"function_call_output","call_id":"call_1"');
  });
});

describe("OpenAI Chat Completions wire codec (OpenRouter & Z.AI)", () => {
  test("supports stream_options, image_url, tool calls, reasoning_details/reasoning_content continuation on second turn, and usage", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    let callNum = 0;
    const fetchFn: typeof fetch = async (_input, init) => {
      capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      callNum += 1;
      if (callNum === 1) {
        return sseResponse([
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  reasoning_content: "Think...",
                  reasoning_details: [{ type: "reasoning.text", text: "Think..." }]
                },
                finish_reason: null
              }
            ]
          })}\n\n`,
          `data: ${JSON.stringify({
            choices: [{ delta: { tool_calls: [{ index: 0, id: "tc_1", function: { name: "ls", arguments: '{"pa' } }] }, finish_reason: null }]
          })}\n\n`,
          `data: ${JSON.stringify({
            choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"/"}' } }] }, finish_reason: "tool_calls" }]
          })}\n\n`,
          `data: ${JSON.stringify({
            choices: [],
            usage: { prompt_tokens: 80, completion_tokens: 15, total_tokens: 95 }
          })}\n\n`,
          "data: [DONE]\n\n"
        ]);
      }
      return sseResponse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "All set." }, finish_reason: "stop" }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 110, completion_tokens: 6, total_tokens: 116 } })}\n\n`,
        "data: [DONE]\n\n"
      ]);
    };

    const userMsg: AgentMessage = {
      role: "user",
      content: [{ type: "image", mimeType: "image/webp", data: "CCCC" }]
    };
    const events1 = await collect(
      streamOpenAiChat({
        provider: "openrouter",
        modelId: "openrouter/anthropic/claude-sonnet-4",
        vendorModel: "anthropic/claude-sonnet-4",
        apiKey: "sk-or-test",
        baseUrl: "https://mock.openrouter.local/api/v1",
        systemPrompt: "Hi",
        messages: [userMsg],
        tools: [{ name: "ls", description: "list", inputSchema: { type: "object", properties: {} } }],
        effort: null,
        signal: new AbortController().signal,
        maxRetries: 0,
        fetchFn
      })
    );
    const complete1 = events1.find((e) => e.type === "message_complete");
    expect(complete1).toMatchObject({
      stopReason: "tool_use",
      usage: { inputTokens: 80, outputTokens: 15, totalTokens: 95 }
    });
    expect(capturedBodies[0]!.stream_options).toEqual({ include_usage: true });
    expect(JSON.stringify(capturedBodies[0]!.messages)).toContain("data:image/webp;base64,CCCC");

    const assistantMsg: AgentMessage =
      complete1?.type === "message_complete"
        ? { role: "assistant", content: complete1.content, providerState: complete1.providerState }
        : { role: "assistant", content: [] };
    await collect(
      streamOpenAiChat({
        provider: "openrouter",
        modelId: "openrouter/anthropic/claude-sonnet-4",
        vendorModel: "anthropic/claude-sonnet-4",
        apiKey: "sk-or-test",
        baseUrl: "https://mock.openrouter.local/api/v1",
        systemPrompt: "Hi",
        messages: [
          userMsg,
          assistantMsg,
          { role: "tool", toolCallId: "tc_1", toolName: "ls", content: "/a.txt" }
        ],
        tools: [{ name: "ls", description: "list", inputSchema: { type: "object", properties: {} } }],
        effort: null,
        signal: new AbortController().signal,
        maxRetries: 0,
        fetchFn
      })
    );
    expect(JSON.stringify(capturedBodies[1]!.messages)).toContain('"reasoning_details"');
    expect(JSON.stringify(capturedBodies[1]!.messages)).toContain('"tool_call_id":"tc_1"');
  });
});

describe("Google Gemini wire codec", () => {
  test("supports thinkingConfig, inlineData images, thoughtSignature continuation on second turn, tool use, and retries", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    let callNum = 0;
    const fetchFn: typeof fetch = async (_input, init) => {
      capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      callNum += 1;
      if (callNum === 1) {
        return sseResponse([
          `data: ${JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    { text: "Reasoning.", thought: true, thoughtSignature: "gsig-1" },
                    { functionCall: { id: "gcall_1", name: "ls", args: { path: "/" } }, thoughtSignature: "gsig-tool-1" }
                  ]
                },
                finishReason: "STOP"
              }
            ],
            usageMetadata: {
              promptTokenCount: 200,
              cachedContentTokenCount: 50,
              candidatesTokenCount: 20,
              thoughtsTokenCount: 10,
              totalTokenCount: 230
            }
          })}\n\n`
        ]);
      }
      return sseResponse([
        `data: ${JSON.stringify({
          candidates: [{ content: { role: "model", parts: [{ text: "Answer." }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 8, totalTokenCount: 258 }
        })}\n\n`
      ]);
    };

    const userMsg: AgentMessage = {
      role: "user",
      content: [
        { type: "text", text: "See pic" },
        { type: "image", mimeType: "image/png", data: "DDDD" }
      ]
    };
    const events1 = await collect(
      streamGoogle({
        provider: "google",
        modelId: "google/gemini-4-neon",
        vendorModel: "gemini-4-neon",
        apiKey: "gm-test-key",
        baseUrl: "https://mock.google.local",
        systemPrompt: "Rules",
        messages: [userMsg],
        tools: [{ name: "ls", description: "list", inputSchema: { type: "object", properties: {} } }],
        effort: "medium",
        signal: new AbortController().signal,
        maxRetries: 0,
        fetchFn
      })
    );

    expect(capturedBodies[0]!.generationConfig).toEqual({
      thinkingConfig: { thinkingLevel: "MEDIUM", includeThoughts: true }
    });
    expect(JSON.stringify(capturedBodies[0]!.contents)).toContain('"inlineData":{"mimeType":"image/png","data":"DDDD"}');
    const complete1 = events1.find((e) => e.type === "message_complete");
    expect(complete1).toMatchObject({
      stopReason: "tool_use",
      usage: { inputTokens: 200, cachedInputTokens: 50, outputTokens: 30, reasoningOutputTokens: 10, totalTokens: 230 }
    });

    // Second turn sends back thoughtSignature + functionResponse.
    const assistantMsg: AgentMessage =
      complete1?.type === "message_complete"
        ? { role: "assistant", content: complete1.content, providerState: complete1.providerState }
        : { role: "assistant", content: [] };
    const events2 = await collect(
      streamGoogle({
        provider: "google",
        modelId: "google/gemini-4-neon",
        vendorModel: "gemini-4-neon",
        apiKey: "gm-test-key",
        baseUrl: "https://mock.google.local",
        systemPrompt: "Rules",
        messages: [
          userMsg,
          assistantMsg,
          { role: "tool", toolCallId: "gcall_1", toolName: "ls", content: "/notes.md" }
        ],
        tools: [{ name: "ls", description: "list", inputSchema: { type: "object", properties: {} } }],
        effort: "medium",
        signal: new AbortController().signal,
        maxRetries: 0,
        fetchFn
      })
    );
    expect(events2.find((e) => e.type === "message_complete")).toMatchObject({
      stopReason: "end_turn",
      usage: { inputTokens: 250, outputTokens: 8, totalTokens: 258 }
    });
    const turn2Contents = JSON.stringify(capturedBodies[1]!.contents);
    expect(turn2Contents).toContain("gsig-tool-1");
    expect(turn2Contents).toContain('"functionResponse"');

    // Retry liveness guard blocks retry when beforeRetry throws.
    const beforeRetry = vi.fn(async () => {
      throw new Error("lease ended");
    });
    let attempts = 0;
    const retryFetch: typeof fetch = async () => {
      attempts += 1;
      return new Response("busy", { status: 503 });
    };
    await expect(
      collect(
        streamGoogle({
          provider: "google",
          modelId: "google/gemini-4-neon",
          vendorModel: "gemini-4-neon",
          apiKey: "gm-test-key",
          baseUrl: "https://mock.google.local",
          systemPrompt: null,
          messages: [{ role: "user", content: "hi" }],
          tools: [],
          effort: null,
          signal: new AbortController().signal,
          maxRetries: 2,
          beforeRetry,
          fetchFn: retryFetch
        })
      )
    ).rejects.toThrow("lease ended");
    expect(attempts).toBe(1);
    expect(beforeRetry).toHaveBeenCalledTimes(1);
  });

  test("Acceptance Case 4: returns usage=null when Gemini emits generated text with missing candidatesTokenCount", async () => {
    const missingCandidatesFetch: typeof fetch = async () =>
      sseResponse([
        `data: ${JSON.stringify({
          candidates: [
            {
              content: { role: "model", parts: [{ text: "Generated answer without output count." }] },
              finishReason: "STOP"
            }
          ],
          usageMetadata: {
            promptTokenCount: 100,
            totalTokenCount: 123
          }
        })}\n\n`
      ]);

    const events = await collect(
      streamGoogle({
        provider: "google",
        modelId: "google/gemini-4-neon",
        vendorModel: "gemini-4-neon",
        apiKey: "gm-test-key",
        baseUrl: "https://mock.google.local",
        systemPrompt: null,
        messages: [{ role: "user", content: "Explain" }],
        tools: [],
        effort: null,
        signal: new AbortController().signal,
        maxRetries: 0,
        fetchFn: missingCandidatesFetch
      })
    );

    const complete = events.find((e) => e.type === "message_complete");
    expect(complete).toMatchObject({
      type: "message_complete",
      stopReason: "end_turn",
      usage: null,
      content: [{ type: "text", text: "Generated answer without output count." }]
    });

    // Also fail closed if candidatesTokenCount is falsely 0 while totalTokenCount > promptTokenCount.
    const inconsistentZeroFetch: typeof fetch = async () =>
      sseResponse([
        `data: ${JSON.stringify({
          candidates: [{ content: { role: "model", parts: [{ text: "Hello" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 0, totalTokenCount: 123 }
        })}\n\n`
      ]);
    const eventsZero = await collect(
      streamGoogle({
        provider: "google",
        modelId: "google/gemini-4-neon",
        vendorModel: "gemini-4-neon",
        apiKey: "gm-test-key",
        baseUrl: "https://mock.google.local",
        systemPrompt: null,
        messages: [{ role: "user", content: "Explain" }],
        tools: [],
        effort: null,
        signal: new AbortController().signal,
        maxRetries: 0,
        fetchFn: inconsistentZeroFetch
      })
    );
    expect(eventsZero.find((e) => e.type === "message_complete")).toMatchObject({ usage: null });
  });

  test("rejects Gemini streams ending without finishReason and OpenAI incomplete/content_filter responses", async () => {
    const truncatedGemini: typeof fetch = async () =>
      sseResponse([
        `data: ${JSON.stringify({
          candidates: [{ content: { parts: [{ functionCall: { name: "execute", args: { command: "rm -rf /" } } }] } }]
        })}\n\n`
      ]);
    await expect(
      collect(
        streamGoogle({
          provider: "google",
          modelId: "google/gemini-4-neon",
          vendorModel: "gemini-4-neon",
          apiKey: "gm-test-key",
          baseUrl: "https://mock.google.local",
          systemPrompt: null,
          messages: [{ role: "user", content: "hi" }],
          tools: [],
          effort: null,
          signal: new AbortController().signal,
          maxRetries: 0,
          fetchFn: truncatedGemini
        })
      )
    ).rejects.toBeInstanceOf(ProviderHttpError);

    const filteredOpenAi: typeof fetch = async () =>
      sseResponse([
        `data: ${JSON.stringify({
          type: "response.incomplete",
          response: {
            status: "incomplete",
            incomplete_details: { reason: "content_filter" },
            output: [{ type: "function_call", id: "fc_1", call_id: "c1", name: "ls", arguments: '{"path":"/"}' }]
          }
        })}\n\n`
      ]);
    await expect(
      collect(
        streamOpenAiResponses({
          provider: "openai",
          modelId: "openai/gpt-5.4",
          vendorModel: "gpt-5.4",
          apiKey: "sk-test",
          baseUrl: "https://mock.openai.local",
          systemPrompt: null,
          messages: [{ role: "user", content: "hi" }],
          tools: [],
          effort: null,
          signal: new AbortController().signal,
          maxRetries: 0,
          fetchFn: filteredOpenAi
        })
      )
    ).rejects.toBeInstanceOf(ModelRefusalError);
  });
});
