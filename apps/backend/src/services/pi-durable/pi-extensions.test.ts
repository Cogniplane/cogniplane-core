import { A2UI_VERSION } from "@copilotkit/shared";
import { describe, expect, it, vi } from "vitest";

import {
  createPromptExtension,
  createRenderUiExtension,
  deserializeVirtualFilesDoc,
  serializeVirtualFilesDoc,
  type ActiveTurnExtensionContext
} from "./pi-extensions.js";
import { RENDER_UI_TRANSPORT_DISABLED } from "./render-ui.js";

const ROOT = 1;
const create = (surfaceId: string) => ({
  version: A2UI_VERSION,
  createSurface: { surfaceId, components: [{ id: "root", component: "Text", text: "Hi" }] }
});

function context(overrides: Partial<ActiveTurnExtensionContext> = {}): ActiveTurnExtensionContext {
  return {
    renderUiEnabled: true,
    renderUiReplyId: "a1",
    renderUiCalls: [],
    cardIds: new Map(),
    getSystemPrompt: () => "system",
    getWorkspaceNote: () => null,
    getSkillsPromptSection: () => "skills",
    ...overrides
  } as unknown as ActiveTurnExtensionContext;
}

function renderUiTool(ctx: ActiveTurnExtensionContext | null) {
  const extension = createRenderUiExtension(() => ctx);
  const tool = extension.tools![0]!;
  return (args: unknown, callId: string, conversationId = ROOT) =>
    (tool as unknown as { execute: (args: unknown, api: unknown) => Promise<{ output: Array<{ text: string }>; isError: boolean; details: unknown }> }).execute(
      args,
      { callId, conversationId }
    );
}

describe("virtual files document", () => {
  it("stores file bytes as base64 and reads them back", () => {
    const files = new Map([
      ["/a.txt", { path: "/a.txt", content: new TextEncoder().encode("hello"), mimeType: "text/plain", updatedAt: "t1" }],
      ["/b.bin", { path: "/b.bin", content: new Uint8Array([0, 255]), mimeType: "application/octet-stream", updatedAt: "t2" }]
    ]);

    const doc = serializeVirtualFilesDoc(files);

    expect(doc).toEqual({
      "/a.txt": { contentBase64: "aGVsbG8=", mimeType: "text/plain", updatedAt: "t1" },
      "/b.bin": { contentBase64: "AP8=", mimeType: "application/octet-stream", updatedAt: "t2" }
    });
    expect(deserializeVirtualFilesDoc({ files: doc })).toEqual(files);
    expect(deserializeVirtualFilesDoc(undefined)).toEqual(new Map());
  });
});

describe("render_ui extension", () => {
  it("renders on the root conversation, binds the call to its card, and records the call", async () => {
    const onRenderUiFinished = vi.fn();
    const ctx = context({ onRenderUiFinished, cardIds: new Map([["old:call-1", "card-old"], ["entry-7:call-1", "card-7"]]) });

    const result = await renderUiTool(ctx)({ target: "chat", operations: [create("s")] }, "call-1");

    expect(result).toEqual({
      output: [{ type: "text", text: JSON.stringify({ rendered: ["s"], rejected: [] }) }],
      isError: false,
      details: { cogniplaneRenderUi: true, cogniplaneFailed: false }
    });
    expect(ctx.renderUiCalls).toEqual([{ id: "card-7", input: { target: "chat", operations: [create("s")] }, status: "ready" }]);
    expect(onRenderUiFinished).toHaveBeenCalledWith("card-7", false, JSON.stringify({ rendered: ["s"], rejected: [] }));

    // A second create of the same surface in the turn is refused.
    const duplicate = await renderUiTool(ctx)({ target: "chat", operations: [create("s")] }, "call-2");
    expect(duplicate.isError).toBe(true);
  });

  it("refuses the call when the browser transport is off, and records nothing", async () => {
    const onRenderUiFinished = vi.fn();
    const ctx = context({ renderUiEnabled: false, onRenderUiFinished });

    const result = await renderUiTool(ctx)([1, 2], "call-1");

    expect(result.output).toEqual([{ type: "text", text: RENDER_UI_TRANSPORT_DISABLED }]);
    expect(result.isError).toBe(true);
    expect(ctx.renderUiCalls).toEqual([]);
    expect(onRenderUiFinished).toHaveBeenCalledWith("call-1", true, RENDER_UI_TRANSPORT_DISABLED);
  });

  it("does not record a call made in a subagent conversation, or with no active turn", async () => {
    const onRenderUiFinished = vi.fn();
    const ctx = context({ onRenderUiFinished });

    const child = await renderUiTool(ctx)({ target: "chat", operations: [create("s")] }, "call-1", 5);
    expect(child.isError).toBe(false);
    expect(ctx.renderUiCalls).toEqual([]);
    expect(onRenderUiFinished).not.toHaveBeenCalled();

    expect((await renderUiTool(null)({ target: "chat", operations: [create("s")] }, "call-1")).isError).toBe(true);
  });
});

describe("prompt extension", () => {
  it("renders the system, workspace and skills sections from the active turn", () => {
    const sections = (ctx: ActiveTurnExtensionContext | null) =>
      createPromptExtension(() => ctx).sections!.map((section) => (section.render as () => unknown)());

    expect(sections(context())).toEqual(["system", undefined, "skills"]);
    expect(sections(null)).toEqual([undefined, undefined, undefined]);
  });
});
