import { describe, expect, it, vi } from "vitest";

import { GatewayMcpClient } from "./gateway-mcp-client.js";

type RpcBody = { id?: number; method: string; params: Record<string, unknown> };
type Reply = Response | ((body: RpcBody) => Response | Promise<Response>);

const json = (value: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" }, ...init });
const sse = (frames: string[]) =>
  new Response(frames.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });

/** A gateway stand-in that answers each JSON-RPC method with its handler. */
function gateway(handlers: Record<string, Reply>) {
  const calls: Array<{ url: string; body: RpcBody; init: RequestInit }> = [];
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as RpcBody;
    calls.push({ url, body, init });
    const reply = handlers[body.method];
    if (!reply) return json({ jsonrpc: "2.0", id: body.id, result: {} });
    return typeof reply === "function" ? reply(body) : reply;
  });
  return { fetchFn: fetchFn as unknown as typeof fetch, calls };
}

function client(fetchFn: typeof fetch, options: Partial<ConstructorParameters<typeof GatewayMcpClient>[0]> = {}) {
  const warn = vi.fn();
  return {
    warn,
    client: new GatewayMcpClient({
      servers: [
        { id: "a", url: "http://gateway/a", authorization: "Bearer a" },
        { id: "b", url: "http://gateway/b", authorization: "Bearer b" }
      ],
      logger: { warn },
      sessionId: "sess-1",
      fetchFn,
      ...options
    })
  };
}

describe("GatewayMcpClient.loadTools", () => {
  it("initializes each server, reads every page of tools, and keeps the server order", async () => {
    const { fetchFn, calls } = gateway({
      "tools/list": (body) => {
        const server = calls.at(-1)!.url.endsWith("/a") ? "a" : "b";
        if (server === "b") {
          return json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "b_tool" }] } });
        }
        if (!body.params.cursor) {
          return json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                { name: "search", description: "Find", inputSchema: { type: "object", required: ["q"] }, annotations: { readOnlyHint: true } },
                { name: "" },
                { description: "no name" },
                { name: "bad_schema", inputSchema: [1] }
              ],
              nextCursor: "page-2"
            }
          });
        }
        return json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "update" }], nextCursor: "" } });
      }
    });
    const { client: mcp } = client(fetchFn, { discoveryTimeoutMs: 0 });

    expect(await mcp.loadTools()).toEqual([
      {
        serverId: "a",
        tools: [
          { serverId: "a", name: "search", description: "Find", inputSchema: { type: "object", required: ["q"] }, readOnlyHint: true },
          { serverId: "a", name: "bad_schema", description: "", inputSchema: { type: "object", properties: {} }, readOnlyHint: false },
          { serverId: "a", name: "update", description: "", inputSchema: { type: "object", properties: {} }, readOnlyHint: false }
        ]
      },
      { serverId: "b", tools: [{ serverId: "b", name: "b_tool", description: "", inputSchema: { type: "object", properties: {} }, readOnlyHint: false }] }
    ]);
    const methodsForA = calls.filter((call) => call.url.endsWith("/a")).map((call) => call.body.method);
    expect(methodsForA).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/list"]);
    expect(calls[0]!.init).toMatchObject({ method: "POST", redirect: "error", headers: { authorization: "Bearer a" } });
    expect(calls.find((call) => call.body.method === "notifications/initialized")!.body.id).toBeUndefined();
  });

  it("drops a server whose discovery fails, and logs a warning", async () => {
    const { fetchFn } = gateway({
      "tools/list": (body) => json({ jsonrpc: "2.0", id: body.id, error: { code: -32601 } })
    });
    const { client: mcp, warn } = client(fetchFn);

    expect(await mcp.loadTools()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]![0].err).toEqual(new Error("tools/list failed with code -32601"));
  });

  it("reports the HTTP status and a short body of a failed request, with secrets removed", async () => {
    const { fetchFn } = gateway({
      initialize: () => new Response("denied for sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789", { status: 403 })
    });
    const { client: mcp, warn } = client(fetchFn);

    await mcp.loadTools();
    const message = (warn.mock.calls[0]![0].err as Error).message;
    expect(message).toMatch(/^MCP gateway a initialize HTTP 403: denied for /);
    expect(message).not.toContain("sk-ant-api03");
  });

  it("returns nothing when the client closes during discovery", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { fetchFn } = gateway({
      initialize: async (body) => {
        await held;
        return json({ jsonrpc: "2.0", id: body.id, result: {} });
      }
    });
    const { client: mcp, warn } = client(fetchFn);

    const loading = mcp.loadTools();
    await mcp.close();
    release();

    expect(await loading).toEqual([]);
    expect(await mcp.loadTools()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("GatewayMcpClient.callTool", () => {
  it("returns content, structured content and metadata of a result", async () => {
    const { fetchFn } = gateway({
      "tools/call": (body) =>
        json({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: "ok" }], structuredContent: { n: 1 }, _meta: { m: true }, isError: true }
        })
    });
    const { client: mcp } = client(fetchFn, { toolCallTimeoutMs: 0 });

    expect(await mcp.callTool({ serverId: "a", name: "t", args: {} })).toEqual({
      content: [{ type: "text", text: "ok" }],
      isError: true,
      structuredContent: { n: 1 },
      meta: { m: true }
    });
  });

  it("ignores malformed result fields", async () => {
    const { fetchFn } = gateway({
      "tools/call": () => json({ jsonrpc: "2.0", id: null, result: { content: "x", structuredContent: [1], _meta: "m" } })
    });
    const { client: mcp } = client(fetchFn);

    expect(await mcp.callTool({ serverId: "a", name: "t", args: {} })).toEqual({ content: [], isError: false });
  });

  it("returns a JSON-RPC error as an error result, with secrets removed", async () => {
    const { fetchFn } = gateway({
      "tools/call": (body) =>
        json({
          jsonrpc: "2.0",
          id: body.id,
          error: body.params.name === "coded" ? { code: -32004 } : { message: "blocked sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" }
        })
    });
    const { client: mcp } = client(fetchFn);

    const blocked = await mcp.callTool({ serverId: "a", name: "t", args: {} });
    expect(blocked.isError).toBe(true);
    expect(String(blocked.content[0]!.text)).not.toContain("sk-ant-api03");
    expect(await mcp.callTool({ serverId: "a", name: "coded", args: {} })).toEqual({
      content: [{ type: "text", text: "Tool call failed (code -32004)." }],
      isError: true
    });
  });

  it("reads the matching response from an event stream", async () => {
    const { fetchFn } = gateway({
      "tools/call": (body) =>
        sse([
          "event: message\ndata: \n\n",
          "data: not json\n\n",
          `data: ${JSON.stringify({ jsonrpc: "2.0", id: 999, result: {} })}\n\n`,
          `data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "streamed" }] } })}\n\n`
        ])
    });
    const { client: mcp } = client(fetchFn);

    expect(await mcp.callTool({ serverId: "a", name: "t", args: {} })).toEqual({
      content: [{ type: "text", text: "streamed" }],
      isError: false
    });
  });

  it.each([
    ["an event stream without the response", () => sse([`data: ${JSON.stringify({ jsonrpc: "2.0", id: 999, result: {} })}\n\n`]), "SSE stream closed without matching response"],
    ["a response with another id", () => json({ jsonrpc: "2.0", id: 999, result: {} }), "returned mismatched JSON-RPC id"],
    ["a response that is too large", () => json({ jsonrpc: "2.0", id: 1, result: { text: "x".repeat(16 * 1024 * 1024) } }), "MCP gateway response exceeded"],
    ["a response without a body", () => new Response(null, { status: 200 }), "Unexpected end of JSON input"]
  ])("fails on %s", async (_, reply, message) => {
    const { fetchFn } = gateway({ "tools/call": reply });
    const { client: mcp } = client(fetchFn);

    await expect(mcp.callTool({ serverId: "a", name: "t", args: {} })).rejects.toThrow(message);
  });

  it("refuses an unknown server and a closed client", async () => {
    const { fetchFn } = gateway({});
    const { client: mcp } = client(fetchFn);

    await expect(mcp.callTool({ serverId: "nope", name: "t", args: {} })).rejects.toThrow("Unknown MCP gateway server: nope");
    await mcp.close();
    await expect(mcp.callTool({ serverId: "a", name: "t", args: {} })).rejects.toThrow("The MCP gateway client is closed.");
  });

  it("throws the abort reason when the call was aborted before the gateway answered with an error", async () => {
    const controller = new AbortController();
    const { fetchFn } = gateway({
      "tools/call": (body) => {
        controller.abort(new Error("Turn cancelled"));
        return json({ jsonrpc: "2.0", id: body.id, error: { message: "late" } });
      }
    });
    const { client: mcp } = client(fetchFn);

    await expect(mcp.callTool({ serverId: "a", name: "t", args: {}, signal: controller.signal })).rejects.toThrow("Turn cancelled");
  });

  it("uses an already aborted signal as it is", async () => {
    const controller = new AbortController();
    controller.abort(new Error("already stopped"));
    const { fetchFn, calls } = gateway({
      "tools/call": (body) => json({ jsonrpc: "2.0", id: body.id, error: { message: "x" } })
    });
    const { client: mcp } = client(fetchFn);

    await expect(mcp.callTool({ serverId: "a", name: "t", args: {}, signal: controller.signal })).rejects.toThrow("already stopped");
    expect(calls[0]!.init.signal).toBe(controller.signal);
  });
});
