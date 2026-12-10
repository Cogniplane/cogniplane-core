import { describe, expect, test } from "vitest";
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from "@langchain/core/messages";
import { DeltaValue, END, MemorySaver, MessagesDeltaValue, START, StateGraph, StateSchema } from "@langchain/langgraph";

import {
  convertLegacySnapshotToNativeThread,
  normalizeLegacyVirtualPath,
  readLegacyCheckpointSnapshot
} from "./legacy-thread-converter.js";

describe("legacy-thread-converter", () => {
  test("converts tool exchanges, thinking blocks, error tool messages, todos, and v1/v2 virtual files without duplicating tool calls", () => {
    const aiWithDualToolUse = new AIMessage({
      content: [
        { type: "thinking", thinking: "Inspect ticket first.", signature: "sig-ant-1" },
        { type: "redacted_thinking", data: "opaque-redacted" },
        { type: "text", text: "Checking ticket." },
        { type: "tool_use", id: "call-1", name: "lookup_ticket", input: { id: "T-1" } }
      ],
      tool_calls: [{ id: "call-1", name: "lookup_ticket", args: { id: "T-1" } }]
    });

    const converted = convertLegacySnapshotToNativeThread({
      checkpointId: "cp-42",
      hasPendingInterrupt: false,
      summarizationEvent: null,
      messages: [
        new SystemMessage("Dynamic system prompt should be skipped"),
        new HumanMessage({
          content: [
            { type: "text", text: "Check ticket T-1" },
            { type: "image_url", image_url: { url: "data:image/png;base64,AAA=" } }
          ]
        }),
        aiWithDualToolUse,
        new ToolMessage({
          tool_call_id: "call-1",
          content: [
            { type: "text", text: "Ticket failed" },
            { type: "image", mimeType: "image/png", data: "BBB=" }
          ],
          status: "error"
        }),
        // Raw LC constructor format + legacy additional_kwargs tool call.
        {
          lc: 1,
          type: "constructor",
          id: ["langchain_core", "messages", "AIMessage"],
          kwargs: {
            content: "",
            tool_calls: [],
            additional_kwargs: {
              tool_calls: [
                {
                  id: "call-legacy-2",
                  type: "function",
                  function: { name: "write_file", arguments: "{\"file_path\":\"/a.txt\",\"content\":\"ok\"}" }
                }
              ]
            }
          }
        },
        new ToolMessage({
          tool_call_id: "call-legacy-2",
          name: "write_file",
          content: "Wrote /a.txt"
        }),
        new AIMessage("All done.")
      ],
      todos: [
        { content: "Check ticket", status: "completed" },
        { content: "Invalid status ignored", status: "unknown" },
        { content: "Write summary\u0000", status: "in_progress" }
      ],
      files: {
        "/notes/v1.md": { content: ["line 1", "line 2"], created_at: "2026-12-01T00:00:00.000Z" },
        "notes/v2.txt": { content: "hello v2", mimeType: "text/plain", modified_at: "2026-12-02T00:00:00.000Z" },
        "/empty.txt": { content: "", mimeType: "text/plain" },
        "/bin/data.bin": { content: new Uint8Array([0, 1, 2, 255]), mimeType: "application/octet-stream" },
        "/bin/buf.bin": { content: { type: "Buffer", data: [9, 8, 7] } },
        "/deleted.txt": null,
        "/skills/example/SKILL.md": { content: "read-only skill must be skipped" },
        "/../escape.txt": { content: "traversal rejected" }
      }
    });

    expect(converted.legacyCheckpointId).toBe("cp-42");
    expect(converted.summary).toBeNull();
    expect(converted.summaryThroughSeq).toBe(0);
    expect(converted.todos).toEqual([
      { content: "Check ticket", status: "completed" },
      { content: "Write summary\uFFFD", status: "in_progress" }
    ]);

    expect(converted.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Check ticket T-1" }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", text: "Inspect ticket first.", signature: "sig-ant-1" },
          { type: "thinking", text: "", redactedData: "opaque-redacted" },
          { type: "text", text: "Checking ticket." },
          { type: "tool_use", id: "call-1", name: "lookup_ticket", args: { id: "T-1" } }
        ]
      },
      {
        role: "tool",
        toolCallId: "call-1",
        toolName: "lookup_ticket",
        content: [
          { type: "text", text: "Ticket failed" },
          { type: "text", text: "[image]" }
        ],
        isError: true
      },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "call-legacy-2", name: "write_file", args: { file_path: "/a.txt", content: "ok" } }
        ]
      },
      {
        role: "tool",
        toolCallId: "call-legacy-2",
        toolName: "write_file",
        content: "Wrote /a.txt"
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "All done." }]
      }
    ]);

    expect(converted.files.map((f) => f.path)).toEqual([
      "/bin/buf.bin",
      "/bin/data.bin",
      "/empty.txt",
      "/notes/v1.md",
      "/notes/v2.txt"
    ]);
    const byPath = new Map(converted.files.map((f) => [f.path, f]));
    expect(new TextDecoder().decode(byPath.get("/notes/v1.md")!.content)).toBe("line 1\nline 2");
    expect(byPath.get("/notes/v1.md")!.mimeType).toBe("text/markdown");
    expect(new TextDecoder().decode(byPath.get("/notes/v2.txt")!.content)).toBe("hello v2");
    expect(byPath.get("/empty.txt")!.content.byteLength).toBe(0);
    expect([...byPath.get("/bin/data.bin")!.content]).toEqual([0, 1, 2, 255]);
    expect([...byPath.get("/bin/buf.bin")!.content]).toEqual([9, 8, 7]);
    expect(byPath.get("/bin/buf.bin")!.mimeType).toBe("application/octet-stream");
  });

  test("maps _summarizationEvent cutoffIndex accurately even when SystemMessage precedes the cutoff", () => {
    const converted = convertLegacySnapshotToNativeThread({
      checkpointId: "cp-sum",
      hasPendingInterrupt: false,
      messages: [
        new SystemMessage("ignored"),
        new HumanMessage("old question"),
        new AIMessage("old answer"),
        new HumanMessage("recent question"),
        new AIMessage("recent answer")
      ],
      todos: [],
      files: {},
      summarizationEvent: {
        cutoffIndex: 3, // raw indices 0 (system), 1 (old question), 2 (old answer)
        summaryMessage: new HumanMessage("Earlier the user asked an old question and received an old answer."),
        filePath: "/conversation_history/sess.md"
      }
    });

    expect(converted.messages).toHaveLength(4);
    expect(converted.summary).toBe("Earlier the user asked an old question and received an old answer.");
    // Only the 2 persisted messages before raw index 3 fall at or below the watermark.
    expect(converted.summaryThroughSeq).toBe(2);
  });

  test("normalizes legacy virtual paths safely", () => {
    expect(normalizeLegacyVirtualPath("notes/a.md")).toBe("/notes/a.md");
    expect(normalizeLegacyVirtualPath("/notes/./sub/../a.md")).toBe("/notes/a.md");
    expect(normalizeLegacyVirtualPath("/../outside")).toBeNull();
    expect(normalizeLegacyVirtualPath("/skills/demo/SKILL.md")).toBeNull();
    expect(normalizeLegacyVirtualPath("/bad\0path")).toBeNull();
    expect(normalizeLegacyVirtualPath("/")).toBeNull();
  });

  test("readLegacyCheckpointSnapshot replays DeltaChannel messages from MemorySaver", async () => {
    const saver = new MemorySaver();
    const State = new StateSchema({
      messages: new DeltaValue(MessagesDeltaValue.valueSchema, {
        inputSchema: MessagesDeltaValue.inputSchema,
        reducer: MessagesDeltaValue.reducer,
        snapshotFrequency: 50
      })
    });
    const graph = new StateGraph(State)
      .addNode("reply", async (state) => ({ messages: [new AIMessage(`echo ${state.messages.length}`)] }))
      .addEdge(START, "reply")
      .addEdge("reply", END)
      .compile({ checkpointer: saver });

    const config = { configurable: { thread_id: "delta-thread" } };
    await graph.invoke({ messages: [new HumanMessage("first")] }, config);
    await graph.invoke({ messages: [new HumanMessage("second")] }, config);

    const rawTuple = await saver.getTuple({ configurable: { thread_id: "delta-thread", checkpoint_ns: "" } });
    // Confirm the latest checkpoint holds delta writes rather than an inline messages copy.
    expect(Object.hasOwn(rawTuple!.checkpoint.channel_values, "messages")).toBe(false);

    const snapshot = await readLegacyCheckpointSnapshot(saver, "delta-thread");
    expect(snapshot).not.toBeNull();
    const converted = convertLegacySnapshotToNativeThread(snapshot!);
    expect(converted.messages).toEqual([
      { role: "user", content: "first" },
      { role: "assistant", content: [{ type: "text", text: "echo 1" }] },
      { role: "user", content: "second" },
      { role: "assistant", content: [{ type: "text", text: "echo 3" }] }
    ]);
  });
});
