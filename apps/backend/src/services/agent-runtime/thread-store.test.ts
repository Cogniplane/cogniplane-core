import { describe, expect, test } from "vitest";

import {
  InMemoryAgentThreadStore,
  UNKNOWN_OUTCOME_TOOL_RESULT,
  repairTrailingExchange,
  sanitizeMessagesForPersistence,
  sanitizePgJsonValue,
  sanitizePgText
} from "./thread-store.js";
import type { AgentMessage } from "./thread-types.js";

const FENCE = {
  tenantId: "tenant-1",
  sessionId: "session-1",
  userId: "user-1",
  executionId: "exec-1",
  ownerId: "owner-1",
  runtimeId: "runtime-1"
};

describe("thread-store helpers and InMemoryAgentThreadStore", () => {
  test("sanitizeMessagesForPersistence strips transient messages and turn-only image blocks", () => {
    const input: AgentMessage[] = [
      { role: "user", transient: true, content: "Ephemeral memory context" },
      {
        role: "user",
        content: [
          { type: "text", text: "Check this screenshot" },
          { type: "image", mimeType: "image/png", data: "base64-secret" }
        ]
      },
      {
        role: "user",
        content: [{ type: "image", mimeType: "image/png", data: "image-only" }]
      },
      {
        role: "tool",
        toolCallId: "c1",
        toolName: "read_file",
        content: [
          { type: "text", text: "preview:" },
          { type: "image", mimeType: "image/png", data: "tool-image-bytes" }
        ]
      }
    ];

    const out = sanitizeMessagesForPersistence(input);
    expect(out).toEqual([
      { role: "user", content: [{ type: "text", text: "Check this screenshot" }] },
      {
        role: "tool",
        toolCallId: "c1",
        toolName: "read_file",
        content: [
          { type: "text", text: "preview:" },
          { type: "text", text: "[image]" }
        ]
      }
    ]);
  });

  test("repairTrailingExchange preserves completed sibling tool results and synthesizes unknown errors for missing ones", () => {
    const input: AgentMessage[] = [
      { role: "user", content: "Run two tools" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "c1", name: "ls", args: {} },
          { type: "tool_use", id: "c2", name: "write_file", args: { file_path: "/a.txt", content: "hi" } }
        ]
      },
      { role: "tool", toolCallId: "c1", toolName: "ls", content: "ok" }
    ];

    const repaired = repairTrailingExchange(input);
    expect(repaired).toHaveLength(4);
    expect(repaired[2]).toEqual({ role: "tool", toolCallId: "c1", toolName: "ls", content: "ok" });
    expect(repaired[3]).toEqual({
      role: "tool",
      toolCallId: "c2",
      toolName: "write_file",
      content: UNKNOWN_OUTCOME_TOOL_RESULT,
      isError: true
    });
  });

  test("sanitizePgText and sanitizePgJsonValue replace NUL and lone surrogates while keeping valid surrogate pairs", () => {
    const validEmoji = "🚀";
    const dirty = `a\u0000b\uD800c\uDFFFd${validEmoji}`;
    expect(sanitizePgText(dirty)).toBe(`a\uFFFDb\uFFFDc\uFFFDd${validEmoji}`);
    expect(sanitizePgJsonValue({ ["k\u0000"]: [dirty, 42, true] })).toEqual({
      ["k\uFFFD"]: [`a\uFFFDb\uFFFDc\uFFFDd${validEmoji}`, 42, true]
    });
  });

  test("InMemoryAgentThreadStore round-trips messages, todos, files, compaction CAS, and fence validation", async () => {
    const store = new InMemoryAgentThreadStore();

    await expect(
      store.appendStep({ ...FENCE, executionId: "" }, FENCE.sessionId, {
        messages: [{ role: "user", content: "bad" }]
      })
    ).rejects.toThrow("no valid execution fence");

    await expect(
      store.appendStep(FENCE, "other-session", {
        messages: [{ role: "user", content: "bad" }]
      })
    ).rejects.toThrow("not the session of its execution");

    const step1 = await store.appendStep(FENCE, FENCE.sessionId, {
      messages: [
        { role: "user", content: "turn 1" },
        { role: "assistant", content: [{ type: "text", text: "reply 1" }] },
        { role: "user", content: "turn 2" },
        { role: "assistant", content: [{ type: "text", text: "reply 2" }] }
      ],
      todos: [{ content: "Task A", status: "in_progress" }],
      fileMutations: [
        { op: "write", path: "/notes.md", content: new TextEncoder().encode("v1"), mimeType: "text/markdown" }
      ]
    });
    expect(step1.lastSeq).toBe(4);

    // Out-of-range and backward watermarks are rejected.
    expect(
      await store.compactSummary(FENCE, FENCE.sessionId, {
        expectedSummaryThroughSeq: 0,
        newSummaryThroughSeq: 5,
        summary: "too far"
      })
    ).toBe(false);
    expect(
      await store.compactSummary(FENCE, FENCE.sessionId, {
        expectedSummaryThroughSeq: 0,
        newSummaryThroughSeq: 2,
        summary: "Turn 1 summary"
      })
    ).toBe(true);
    expect(
      await store.compactSummary(FENCE, FENCE.sessionId, {
        expectedSummaryThroughSeq: 2,
        newSummaryThroughSeq: 1,
        summary: "backward"
      })
    ).toBe(false);

    const loaded = await store.loadThread(FENCE.tenantId, FENCE.sessionId, { includeFiles: true });
    expect(loaded.nativeOwned).toBe(true);
    expect(loaded.legacyCheckpointId).toBeNull();
    expect(loaded.summary).toBe("Turn 1 summary");
    expect(loaded.summaryThroughSeq).toBe(2);
    expect(loaded.messageSeqs).toEqual([3, 4]);
    expect(loaded.lastSeq).toBe(4);
    expect(loaded.todos).toEqual([{ content: "Task A", status: "in_progress" }]);
    expect(new TextDecoder().decode(loaded.files.get("/notes.md")!.content)).toBe("v1");

    await store.deleteThread(FENCE.tenantId, FENCE.sessionId);
    const cleared = await store.loadThread(FENCE.tenantId, FENCE.sessionId, { includeFiles: true });
    expect(cleared.messages).toEqual([]);
    expect(cleared.files.size).toBe(0);
    expect(cleared.nativeOwned).toBe(false);
  });
});
