// Zero-dependency MCP Streamable HTTP JSON-RPC 2.0 client for Cogniplane's
// internal platform gateway (/mcp/:serverId). Passes trusted invocation metadata
// directly in `params._meta["cogniplane.ai/invocation"]` with no AsyncLocalStorage.

import { redactSecrets } from "../../lib/redact-secrets.js";
import {
  MCP_INVOCATION_META_KEY,
  type McpInvocationMetadata
} from "../mcp/invocation-metadata.js";
import { readSseStream } from "./sse.js";

const MCP_PROTOCOL_VERSION = "2025-03-26";
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_LIST_PAGES = 50;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 30_000;
const DEFAULT_TOOL_CALL_TIMEOUT_MS = 120_000;

export type GatewayMcpServer = {
  id: string;
  url: string;
  authorization: string;
  /** Optional dynamic bearer-header supplier for rotating short-lived runtime tokens in-flight. */
  getAuthorization?: () => string;
};

export type GatewayMcpToolDescriptor = {
  serverId: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnlyHint: boolean;
};

export type GatewayMcpToolResult = {
  content: Array<Record<string, unknown>>;
  isError: boolean;
  structuredContent?: Record<string, unknown>;
  meta?: Record<string, unknown>;
};

type Logger = {
  warn: (details: Record<string, unknown>, message: string) => void;
};

type JsonRpcError = {
  code?: number;
  message?: string;
  data?: unknown;
};

type JsonRpcResponse = {
  jsonrpc?: string;
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: JsonRpcError;
};

export class GatewayMcpClient {
  private readonly servers = new Map<string, GatewayMcpServer>();
  private readonly abortController = new AbortController();
  private closed = false;
  private nextRequestId = 1;

  constructor(
    private readonly options: {
      servers: readonly GatewayMcpServer[];
      logger: Logger;
      sessionId: string;
      fetchFn?: typeof fetch;
      /** Per-RPC timeout for `tools/call` so a hung upstream never wedges a turn. */
      toolCallTimeoutMs?: number;
      /** Per-RPC timeout for `initialize` / `tools/list` discovery calls. */
      discoveryTimeoutMs?: number;
    }
  ) {
    for (const server of options.servers) {
      this.servers.set(server.id, server);
    }
  }

  /**
   * Initializes each gateway server and loads its tool catalog in parallel.
   * Preserves configured server order; one broken server degrades to a warning.
   */
  async loadTools(): Promise<Array<{ serverId: string; tools: GatewayMcpToolDescriptor[] }>> {
    const loaded = await Promise.all(
      this.options.servers.map((server) => this.loadServerTools(server))
    );
    if (this.closed) return [];
    return loaded.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  }

  private async loadServerTools(
    server: GatewayMcpServer
  ): Promise<{ serverId: string; tools: GatewayMcpToolDescriptor[] } | null> {
    if (this.closed) return null;
    const discoveryTimeoutMs = this.options.discoveryTimeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
    const discoverySignal = (): AbortSignal =>
      discoveryTimeoutMs > 0
        ? combineSignals(this.abortController.signal, AbortSignal.timeout(discoveryTimeoutMs))
        : this.abortController.signal;
    try {
      await this.rpc(
        server,
        "initialize",
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "cogniplane-runtime", version: "1.0.0" }
        },
        discoverySignal()
      );
      if (this.closed) return null;
      await this.notify(server, "notifications/initialized", {}, discoverySignal());

      const tools: GatewayMcpToolDescriptor[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        if (this.closed) return null;
        const res = await this.rpc(
          server,
          "tools/list",
          cursor ? { cursor } : {},
          discoverySignal()
        );
        if (res.error) {
          throw new Error(res.error.message ?? `tools/list failed with code ${res.error.code ?? "unknown"}`);
        }
        const rawTools = Array.isArray(res.result?.tools) ? (res.result.tools as Array<Record<string, unknown>>) : [];
        for (const t of rawTools) {
          if (typeof t.name !== "string" || !t.name) continue;
          const annotations = t.annotations as { readOnlyHint?: unknown } | undefined;
          const schema =
            t.inputSchema && typeof t.inputSchema === "object" && !Array.isArray(t.inputSchema)
              ? (t.inputSchema as Record<string, unknown>)
              : { type: "object", properties: {} };
          tools.push({
            serverId: server.id,
            name: t.name,
            description: typeof t.description === "string" ? t.description : "",
            inputSchema: schema,
            readOnlyHint: annotations?.readOnlyHint === true
          });
        }
        const nextCursor = typeof res.result?.nextCursor === "string" && res.result.nextCursor ? res.result.nextCursor : undefined;
        if (!nextCursor) break;
        cursor = nextCursor;
      }

      if (this.closed) return null;
      return { serverId: server.id, tools };
    } catch (err) {
      if (this.closed) return null;
      this.options.logger.warn(
        { err, serverId: server.id, sessionId: this.options.sessionId },
        "Failed to load MCP tools from gateway server"
      );
      return null;
    }
  }

  /**
   * Dispatches `tools/call` to the platform gateway with trusted `_meta`.
   * Gateway JSON-RPC errors (policy blocks -32004, tool errors -32000) return
   * `{ isError: true, content: [redacted] }` so the model can recover and the
   * turn continues; transport failures and aborts propagate as thrown errors.
   */
  async callTool(input: {
    serverId: string;
    name: string;
    args: Record<string, unknown>;
    invocation?: McpInvocationMetadata;
    signal?: AbortSignal;
  }): Promise<GatewayMcpToolResult> {
    if (this.closed) throw new Error("The MCP gateway client is closed.");
    const server = this.servers.get(input.serverId);
    if (!server) throw new Error(`Unknown MCP gateway server: ${input.serverId}`);

    const timeoutMs = this.options.toolCallTimeoutMs ?? DEFAULT_TOOL_CALL_TIMEOUT_MS;
    const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
    const signal = combineSignals(this.abortController.signal, input.signal, timeoutSignal);
    const params: Record<string, unknown> = {
      name: input.name,
      arguments: input.args,
      ...(input.invocation ? { _meta: { [MCP_INVOCATION_META_KEY]: input.invocation } } : {})
    };

    const res = await this.rpc(server, "tools/call", params, signal);
    if (res.error) {
      if (signal.aborted) throw signal.reason ?? new Error("Aborted");
      const message = typeof res.error.message === "string" && res.error.message
        ? res.error.message
        : `Tool call failed (code ${res.error.code ?? "unknown"}).`;
      return {
        content: [{ type: "text", text: redactSecrets(message) }],
        isError: true
      };
    }

    const result = res.result ?? {};
    const rawContent = Array.isArray(result.content)
      ? (result.content as Array<Record<string, unknown>>)
      : [];
    const structuredContent =
      result.structuredContent && typeof result.structuredContent === "object" && !Array.isArray(result.structuredContent)
        ? (result.structuredContent as Record<string, unknown>)
        : undefined;
    const meta =
      result._meta && typeof result._meta === "object" && !Array.isArray(result._meta)
        ? (result._meta as Record<string, unknown>)
        : undefined;

    return {
      content: rawContent,
      isError: result.isError === true,
      ...(structuredContent ? { structuredContent } : {}),
      ...(meta ? { meta } : {})
    };
  }

  private async notify(
    server: GatewayMcpServer,
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<void> {
    const fetchImpl = this.options.fetchFn ?? globalThis.fetch;
    const response = await fetchImpl(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: server.getAuthorization ? server.getAuthorization() : server.authorization
      },
      body: JSON.stringify({ jsonrpc: "2.0", method, params }),
      redirect: "error",
      signal
    });
    await response.body?.cancel().catch(() => {});
  }

  private async rpc(
    server: GatewayMcpServer,
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<JsonRpcResponse> {
    const fetchImpl = this.options.fetchFn ?? globalThis.fetch;
    const id = this.nextRequestId++;
    const response = await fetchImpl(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: server.getAuthorization ? server.getAuthorization() : server.authorization
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      redirect: "error",
      signal
    });

    if (!response.ok) {
      const bodyText = await readBoundedText(response, 4096).catch(() => "");
      throw new Error(
        redactSecrets(`MCP gateway ${server.id} ${method} HTTP ${response.status}${bodyText ? `: ${bodyText}` : ""}`)
      );
    }

    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType.includes("text/event-stream") && response.body) {
      for await (const sse of readSseStream(response.body, signal)) {
        if (!sse.data) continue;
        let parsed: JsonRpcResponse;
        try {
          parsed = JSON.parse(sse.data) as JsonRpcResponse;
        } catch {
          continue;
        }
        if (parsed.id === id) return parsed;
      }
      throw new Error(`MCP gateway ${server.id} ${method} SSE stream closed without matching response.`);
    }

    const text = await readBoundedText(response, MAX_RESPONSE_BYTES);
    const parsed = JSON.parse(text) as JsonRpcResponse;
    if (parsed.id !== undefined && parsed.id !== null && parsed.id !== id) {
      throw new Error(`MCP gateway ${server.id} ${method} returned mismatched JSON-RPC id.`);
    }
    return parsed;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.abortController.abort(new Error("MCP gateway client closed."));
  }
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return (await response.text()).slice(0, maxBytes);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`MCP gateway response exceeded ${maxBytes} bytes.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const chunk of chunks) {
    merged.set(chunk, off);
    off += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal {
  const active = signals.filter((s): s is AbortSignal => s !== undefined);
  if (active.length === 1) return active[0]!;
  for (const s of active) {
    if (s.aborted) return s;
  }
  return AbortSignal.any(active);
}
