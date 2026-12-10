import { describe, expect, test, vi } from "vitest";

import { MCP_INVOCATION_META_KEY } from "../mcp/invocation-metadata.js";
import { GatewayMcpClient } from "./gateway-mcp-client.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function sseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });
}

describe("GatewayMcpClient", () => {
  test("loads paginated tools across multiple servers and degrades a failing server to a warning", async () => {
    const warn = vi.fn();
    let listCalls = 0;
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { cursor?: string } };
      if (target.includes("/broken")) {
        return new Response("upstream failure", { status: 502 });
      }
      if (body.method === "initialize") {
        return jsonResponse({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } });
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "tools/list") {
        listCalls++;
        if (!body.params?.cursor) {
          return jsonResponse({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "crm_read",
                  description: "Read CRM",
                  inputSchema: { type: "object", properties: { id: { type: "string" } } },
                  annotations: { readOnlyHint: true }
                },
                { name: "" } // skipped
              ],
              nextCursor: "page-2"
            }
          });
        }
        return jsonResponse({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [{ name: "crm_write" }]
          }
        });
      }
      throw new Error(`Unexpected method ${body.method}`);
    }) as unknown as typeof fetch;

    const client = new GatewayMcpClient({
      servers: [
        { id: "crm", url: "http://gateway.local/mcp/crm", authorization: "Bearer rt-tok" },
        { id: "broken", url: "http://gateway.local/mcp/broken", authorization: "Bearer rt-tok" }
      ],
      logger: { warn },
      sessionId: "s1",
      fetchFn
    });

    const loaded = await client.loadTools();
    expect(listCalls).toBe(2);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.serverId).toBe("crm");
    expect(loaded[0]?.tools).toEqual([
      {
        serverId: "crm",
        name: "crm_read",
        description: "Read CRM",
        inputSchema: { type: "object", properties: { id: { type: "string" } } },
        readOnlyHint: true
      },
      {
        serverId: "crm",
        name: "crm_write",
        description: "",
        inputSchema: { type: "object", properties: {} },
        readOnlyHint: false
      }
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test("forwards trusted _meta invocation metadata, supports SSE responses, and redacts JSON-RPC errors", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    let callIndex = 0;
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { id: number; params: Record<string, unknown> };
      seenBodies.push(body);
      callIndex++;
      if (callIndex === 1) {
        return jsonResponse({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [{ type: "text", text: "ok" }],
            structuredContent: { count: 3 },
            _meta: { widget: "card" },
            isError: false
          }
        });
      }
      if (callIndex === 2) {
        return sseResponse([
          "data: not-json\n\n",
          `data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id + 99, result: {} })}\n\n`,
          `data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "from-sse" }] } })}\n\n`
        ]);
      }
      return jsonResponse({
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32004, message: "Blocked with Bearer super-secret-token-value" }
      });
    }) as unknown as typeof fetch;

    const client = new GatewayMcpClient({
      servers: [{ id: "crm", url: "http://gateway.local/mcp/crm", authorization: "Bearer rt-tok" }],
      logger: { warn: vi.fn() },
      sessionId: "s1",
      fetchFn
    });

    const invocation = { toolContextId: "tc-1", turnContext: "interactive" as const };
    const res1 = await client.callTool({ serverId: "crm", name: "crm_read", args: { id: "1" }, invocation });
    expect(res1).toEqual({
      content: [{ type: "text", text: "ok" }],
      isError: false,
      structuredContent: { count: 3 },
      meta: { widget: "card" }
    });
    expect((seenBodies[0]?.params as { _meta?: Record<string, unknown> })?._meta?.[MCP_INVOCATION_META_KEY]).toEqual(
      invocation
    );

    const res2 = await client.callTool({ serverId: "crm", name: "crm_stream", args: {} });
    expect(res2).toEqual({ content: [{ type: "text", text: "from-sse" }], isError: false });

    const res3 = await client.callTool({ serverId: "crm", name: "crm_blocked", args: {} });
    expect(res3.isError).toBe(true);
    expect(String(res3.content[0]?.text)).not.toContain("super-secret-token-value");
  });

  test("rejects unknown servers, mismatched JSON-RPC ids, closed SSE streams, HTTP errors, and calls after close", async () => {
    let mode: "mismatch" | "empty_sse" | "http_err" = "mismatch";
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { id: number };
      if (mode === "mismatch") {
        return jsonResponse({ jsonrpc: "2.0", id: body.id + 1, result: {} });
      }
      if (mode === "empty_sse") {
        return sseResponse(["data: \n\n"]);
      }
      return new Response("Authorization: Bearer raw-token-should-redact", { status: 500 });
    }) as unknown as typeof fetch;

    const client = new GatewayMcpClient({
      servers: [{ id: "crm", url: "http://gateway.local/mcp/crm", authorization: "Bearer rt-tok" }],
      logger: { warn: vi.fn() },
      sessionId: "s1",
      fetchFn
    });

    await expect(client.callTool({ serverId: "unknown", name: "x", args: {} })).rejects.toThrow("Unknown MCP gateway server");
    await expect(client.callTool({ serverId: "crm", name: "x", args: {} })).rejects.toThrow("mismatched JSON-RPC id");

    mode = "empty_sse";
    await expect(client.callTool({ serverId: "crm", name: "x", args: {} })).rejects.toThrow("without matching response");

    mode = "http_err";
    let httpErr: Error | undefined;
    try {
      await client.callTool({ serverId: "crm", name: "x", args: {} });
    } catch (err) {
      httpErr = err as Error;
    }
    expect(httpErr?.message).toContain("HTTP 500");
    expect(httpErr?.message).not.toContain("raw-token-should-redact");

    const aborted = new AbortController();
    aborted.abort(new Error("caller aborted"));
    await client.close();
    await expect(client.callTool({ serverId: "crm", name: "x", args: {}, signal: aborted.signal })).rejects.toThrow(
      "closed"
    );
    expect(await client.loadTools()).toEqual([]);
  });
});
