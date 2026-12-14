import { EventType, type BaseEvent } from "@ag-ui/client";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  ToolResultEntry,
  type ConversationView,
  type EntryId,
  type EntryRecord,
  type LiveState
} from "@earendil-works/pi-durable";
import { describe, expect, test } from "vitest";

import { AguiTurnEmitter } from "./agui-emitter.js";
import { PiLiveToAguiBridge } from "./pi-live-agui-bridge.js";

function makeView(entries: EntryRecord[], live?: LiveState): ConversationView {
  return {
    conversation: {
      id: ROOT_CONVERSATION_ID,
      ownership: { kind: "ownerless" }
    } as ConversationView["conversation"],
    entries,
    docs: live ? { [LiveDoc.definition.kind]: live as unknown as ConversationView["docs"][string] } : {}
  };
}

function assistantMsg(content: AssistantMessage["content"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    stopReason: "stop",
    timestamp: 1
  };
}

describe("PiLiveToAguiBridge", () => {
  test("ignores seeded prior-turn entries and streams incremental thinking + text deltas", () => {
    const events: BaseEvent[] = [];
    const emitter = new AguiTurnEmitter((ev) => events.push(ev), {
      mcpToolNames: new Set(),
      mcpToolServers: new Map()
    });
    const bridge = new PiLiveToAguiBridge({
      emitter,
      cardIds: new Map(),
      declinedServerCallIds: new Set()
    });

    const priorEntry: EntryRecord = {
      id: 1 as EntryId,
      conversationId: ROOT_CONVERSATION_ID,
      kind: AssistantEntry.kind,
      model: [assistantMsg([{ type: "text", text: "Old turn reply" }])]
    };
    bridge.seedInitialView(makeView([priorEntry]));

    // Partial 1: thinking + start of text
    bridge.processView(
      makeView([priorEntry], {
        generation: {
          attempt: 1,
          message: assistantMsg([
            { type: "thinking", thinking: "Step 1" },
            { type: "text", text: "Hello" }
          ]) as unknown as NonNullable<LiveState["generation"]>["message"]
        }
      })
    );

    // Partial 2: appended suffix
    bridge.processView(
      makeView([priorEntry], {
        generation: {
          attempt: 1,
          message: assistantMsg([
            { type: "thinking", thinking: "Step 1 done" },
            { type: "text", text: "Hello world" }
          ]) as unknown as NonNullable<LiveState["generation"]>["message"]
        }
      })
    );

    // Final committed AssistantEntry with one extra trailing "!"
    const newEntry: EntryRecord = {
      id: 2 as EntryId,
      conversationId: ROOT_CONVERSATION_ID,
      kind: AssistantEntry.kind,
      model: [
        assistantMsg([
          { type: "thinking", thinking: "Step 1 done" },
          { type: "text", text: "Hello world!" }
        ])
      ]
    };
    bridge.processView(makeView([priorEntry, newEntry]));
    bridge.finish();

    const textDeltas = events
      .filter((e) => e.type === EventType.TEXT_MESSAGE_CONTENT)
      .map((e) => (e as unknown as { delta: string }).delta);
    const thinkingDeltas = events
      .filter((e) => e.type === EventType.REASONING_MESSAGE_CONTENT)
      .map((e) => (e as unknown as { delta: string }).delta);

    expect(textDeltas).toEqual(["Hello", " world", "!"]);
    expect(thinkingDeltas).toEqual(["Step 1", " done"]);
    expect(events.map((e) => e.type)).not.toContain("Old turn reply");
  });

  test("maps tool cards, skips write_todos, classifies declined/failed execute/MCP results", () => {
    const events: BaseEvent[] = [];
    const emitter = new AguiTurnEmitter((ev) => events.push(ev), {
      mcpToolNames: new Set(["search_docs"]),
      mcpToolServers: new Map([["search_docs", "srv-docs"]])
    });
    const cardIds = new Map<string, string>();
    const declinedServerCallIds = new Set<string>();

    const bridge = new PiLiveToAguiBridge({
      emitter,
      cardIds,
      declinedServerCallIds
    });
    bridge.seedInitialView(makeView([]));

    const assistantEntry: EntryRecord = {
      id: 10 as EntryId,
      conversationId: ROOT_CONVERSATION_ID,
      kind: AssistantEntry.kind,
      model: [
        assistantMsg([
          { type: "toolCall", id: "tc-todo", name: "write_todos", arguments: { todos: [] } },
          { type: "toolCall", id: "tc-exec", name: "execute", arguments: { command: "exit 2" } },
          { type: "toolCall", id: "tc-mcp", name: "search_docs", arguments: { q: "pi" } },
          { type: "toolCall", id: "tc-declined", name: "write_file", arguments: { file_path: "/a.txt", content: "x" } }
        ])
      ]
    };
    bridge.processView(makeView([assistantEntry]));

    // Mark tc-declined as declined
    const declinedCardId = cardIds.get("10:tc-declined")!;
    expect(declinedCardId).toBeTruthy();
    declinedServerCallIds.add(declinedCardId);

    const results: EntryRecord[] = [
      {
        id: 11 as EntryId,
        conversationId: ROOT_CONVERSATION_ID,
        kind: ToolResultEntry.kind,
        model: [
          {
            role: "toolResult",
            toolCallId: "tc-todo",
            toolName: "write_todos",
            content: [{ type: "text", text: "Updated" }],
            isError: false,
            timestamp: 2
          } satisfies ToolResultMessage
        ]
      },
      {
        id: 12 as EntryId,
        conversationId: ROOT_CONVERSATION_ID,
        kind: ToolResultEntry.kind,
        model: [
          {
            role: "toolResult",
            toolCallId: "tc-exec",
            toolName: "execute",
            content: [{ type: "text", text: "boom" }],
            details: { cogniplaneKind: "command", cogniplaneExitCode: 2 },
            isError: false,
            timestamp: 2
          } satisfies ToolResultMessage
        ]
      },
      {
        id: 13 as EntryId,
        conversationId: ROOT_CONVERSATION_ID,
        kind: ToolResultEntry.kind,
        model: [
          {
            role: "toolResult",
            toolCallId: "tc-mcp",
            toolName: "search_docs",
            content: [{ type: "text", text: "offloaded preview" }],
            details: { cogniplaneKind: "mcp", cogniplaneServer: "srv-docs", cogniplaneCardOutput: "full card text" },
            isError: false,
            timestamp: 2
          } satisfies ToolResultMessage
        ]
      },
      {
        id: 14 as EntryId,
        conversationId: ROOT_CONVERSATION_ID,
        kind: ToolResultEntry.kind,
        model: [
          {
            role: "toolResult",
            toolCallId: "tc-declined",
            toolName: "write_file",
            content: [{ type: "text", text: "User denied permission." }],
            isError: true,
            timestamp: 2
          } satisfies ToolResultMessage
        ]
      }
    ];

    bridge.processView(makeView([assistantEntry, ...results]));
    bridge.finish();

    const startedTools = events
      .filter((e) => e.type === EventType.TOOL_CALL_START)
      .map((e) => (e as unknown as { toolCallName: string }).toolCallName);
    expect(startedTools).toEqual(["execute", "search_docs", "write_file"]);

    const customStatuses = events
      .filter((e) => e.type === EventType.CUSTOM && (e as unknown as { name: string }).name === "tool_status")
      .map((e) => (e as unknown as { value: { toolName: string; status: string } }).value);
    expect(customStatuses).toEqual([
      expect.objectContaining({ toolName: "execute", status: "failed" }),
      expect.objectContaining({ toolName: "write_file", status: "declined" })
    ]);

    const mcpResult = events.find(
      (e) =>
        e.type === EventType.TOOL_CALL_RESULT &&
        (e as unknown as { toolCallId: string }).toolCallId === cardIds.get("10:tc-mcp")
    ) as unknown as { content: string } | undefined;
    expect(mcpResult?.content).toBe("full card text");
  });
});
