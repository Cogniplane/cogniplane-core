import { describe, expect, it, vi } from "vitest";

import {
  buildBuiltinToolDefinitions,
  detectParallelMutationConflicts,
  executeWorkspaceTool,
  maybeOffloadLargeToolResult,
  RESERVED_BUILTIN_TOOL_NAMES,
  validateBuiltinToolArgs
} from "../tools.js";
import { CompositeWorkspace } from "./composite-workspace.js";
import { StateWorkspace } from "./state-workspace.js";
import { formatLineRange, matchGlob, type Workspace } from "./types.js";

const OUTSIDE = { error: "Path is outside the session workspace" };

function stored(path: string, content: string | Uint8Array, mimeType: string) {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  return [path, { path, content: bytes, mimeType, updatedAt: "2026-01-01T00:00:00.000Z" }] as const;
}

function textFiles(files: Record<string, string>) {
  return Object.fromEntries(Object.entries(files).map(([p, content]) => [p, { content, mimeType: "text/plain" }]));
}

describe("buildBuiltinToolDefinitions", () => {
  it("adds execute, task and render_ui only when they are allowed", () => {
    const names = (options: Parameters<typeof buildBuiltinToolDefinitions>[0]) =>
      buildBuiltinToolDefinitions(options).map((tool) => tool.name);

    const base = names({ allowExecute: false, allowTask: false, allowRenderUi: false });
    expect(base).toEqual(["ls", "read_file", "write_file", "edit_file", "delete", "glob", "grep", "write_todos"]);
    expect(names({ allowExecute: true, allowTask: true, allowRenderUi: true })).toEqual([
      ...base,
      "execute",
      "task",
      "render_ui"
    ]);
    for (const name of names({ allowExecute: true, allowTask: true, allowRenderUi: true })) {
      expect(RESERVED_BUILTIN_TOOL_NAMES.has(name)).toBe(true);
    }
  });
});

describe("validateBuiltinToolArgs", () => {
  it.each([
    ["ls", { path: 3 }, "Error: 'path' must be a string."],
    ["read_file", {}, "Error: 'file_path' must be a non-empty string."],
    ["read_file", { file_path: "  " }, "Error: 'file_path' must be a non-empty string."],
    ["read_file", { file_path: "/a", offset: -1 }, "Error: 'offset' must be a non-negative integer."],
    ["read_file", { file_path: "/a", offset: 1.5 }, "Error: 'offset' must be a non-negative integer."],
    ["read_file", { file_path: "/a", limit: 0 }, "Error: 'limit' must be a positive integer."],
    ["read_file", { file_path: "/a", limit: "5" }, "Error: 'limit' must be a positive integer."],
    ["write_file", { content: "x" }, "Error: 'file_path' must be a non-empty string."],
    ["write_file", { file_path: "/a" }, "Error: 'content' is required and must be a string."],
    ["edit_file", { old_string: "a", new_string: "b" }, "Error: 'file_path' must be a non-empty string."],
    ["edit_file", { file_path: "/a", old_string: "", new_string: "b" }, "Error: 'old_string' must be a non-empty string."],
    ["edit_file", { file_path: "/a", old_string: "a" }, "Error: 'new_string' is required and must be a string."],
    ["edit_file", { file_path: "/a", old_string: "a", new_string: "b", replace_all: "yes" }, "Error: 'replace_all' must be a boolean."],
    ["delete", { file_path: "" }, "Error: 'file_path' must be a non-empty string."],
    ["glob", { pattern: " " }, "Error: 'pattern' must be a non-empty string."],
    ["glob", { pattern: "*", path: 1 }, "Error: 'path' must be a string."],
    ["grep", { pattern: "" }, "Error: 'pattern' must be a non-empty string."],
    ["grep", { pattern: "a", path: 1 }, "Error: 'path' must be a string."],
    ["grep", { pattern: "a", glob: 1 }, "Error: 'glob' must be a string."],
    ["grep", { pattern: "a", max_count: 0 }, "Error: 'max_count' must be a positive integer."],
    ["grep", { pattern: "a", max_count: 2.5 }, "Error: 'max_count' must be a positive integer."],
    ["grep", { pattern: "a", output_mode: "lines" }, "Error: 'output_mode' must be 'content', 'files_with_matches', or 'count'."],
    ["grep", { pattern: "a", output_mode: 1 }, "Error: 'output_mode' must be 'content', 'files_with_matches', or 'count'."],
    ["execute", { command: " " }, "Error: 'command' must be a non-empty string."],
    ["write_todos", {}, "Error: 'todos' is required and must be an array."],
    ["write_todos", { todos: [null] }, "Error: each todo entry must be an object with 'content' and 'status'."],
    ["write_todos", { todos: [[]] }, "Error: each todo entry must be an object with 'content' and 'status'."],
    ["write_todos", { todos: [{ status: "pending" }] }, "Error: each todo entry must include a string 'content'."],
    [
      "write_todos",
      { todos: [{ content: "x", status: "done" }] },
      "Error: each todo entry must include a valid 'status' ('pending', 'in_progress', or 'completed')."
    ],
    ["task", { description: "" }, "Error: 'description' must be a non-empty string."],
    ["task", { description: "do it", subagent_type: 1 }, "Error: 'subagent_type' must be a string."]
  ])("refuses %s with %j", (name, args, error) => {
    expect(validateBuiltinToolArgs(name, args as Record<string, unknown>)).toBe(error);
  });

  it.each([
    ["ls", {}],
    ["read_file", { file_path: "/a", offset: 0, limit: 1 }],
    ["write_file", { file_path: "/a", content: "" }],
    ["edit_file", { file_path: "/a", old_string: "a", new_string: "", replace_all: true }],
    ["delete", { file_path: "/a" }],
    ["glob", { pattern: "*", path: "/" }],
    ["grep", { pattern: "a", path: null, glob: null, max_count: null, output_mode: "count" }],
    ["execute", { command: "ls" }],
    ["write_todos", { todos: [{ content: "x", status: "in_progress" }] }],
    ["task", { description: "do it", subagent_type: "general-purpose" }],
    ["an_mcp_tool", { anything: true }]
  ])("accepts %s with %j", (name, args) => {
    expect(validateBuiltinToolArgs(name, args as Record<string, unknown>)).toBeNull();
  });
});

describe("executeWorkspaceTool on a StateWorkspace", () => {
  const run = (workspace: Workspace, name: string, args: Record<string, unknown>) =>
    executeWorkspaceTool(workspace, name, args);

  it("returns the validation error without touching the workspace", async () => {
    const workspace = new StateWorkspace();
    expect(await run(workspace, "write_file", { file_path: "/a.txt" })).toEqual({
      content: "Error: 'content' is required and must be a string.",
      isError: true
    });
    expect(workspace.peekMutations()).toEqual([]);
  });

  it("lists, reads, writes, edits and deletes files", async () => {
    const workspace = new StateWorkspace();

    expect(await run(workspace, "ls", {})).toEqual({ content: "(empty directory)", isError: false });
    expect(await run(workspace, "write_file", { file_path: "notes/a.txt", content: "one\ntwo\none" })).toEqual({
      content: "Successfully wrote to '/notes/a.txt'",
      isError: false
    });
    expect(await run(workspace, "ls", { path: "/" })).toEqual({ content: "/notes/ (dir)", isError: false });
    expect(await run(workspace, "ls", { path: "/notes" })).toEqual({ content: "/notes/a.txt (11 bytes)", isError: false });
    expect(await run(workspace, "read_file", { file_path: "/notes/a.txt", offset: 1, limit: 1 })).toEqual({
      content: "     2\ttwo",
      isError: false
    });
    expect(await run(workspace, "edit_file", { file_path: "/notes/a.txt", old_string: "one", new_string: "1" })).toEqual({
      content: "Error: String appears 2 times in '/notes/a.txt'. Pass replace_all=true or provide more surrounding context.",
      isError: true
    });
    expect(
      await run(workspace, "edit_file", { file_path: "/notes/a.txt", old_string: "one", new_string: "1", replace_all: true })
    ).toEqual({ content: "Successfully replaced 2 occurrence(s) in '/notes/a.txt'", isError: false });
    expect(await run(workspace, "read_file", { file_path: "/notes/a.txt" })).toEqual({
      content: "     1\t1\n     2\ttwo\n     3\t1",
      isError: false
    });
    expect(await run(workspace, "delete", { file_path: "/notes/a.txt" })).toEqual({
      content: "Successfully deleted '/notes/a.txt'",
      isError: false
    });
    expect(await run(workspace, "delete", { file_path: "/notes/a.txt" })).toEqual({
      content: "Error: '/notes/a.txt' not found",
      isError: true
    });
    expect(await run(workspace, "read_file", { file_path: "/notes/a.txt" })).toEqual({
      content: "Error: File '/notes/a.txt' not found",
      isError: true
    });
    expect(await run(workspace, "ls", { path: "../.." })).toEqual({ content: OUTSIDE.error, isError: true });
    expect(await run(workspace, "write_file", { file_path: "/", content: "x" })).toEqual({ content: OUTSIDE.error, isError: true });
  });

  it("finds files with glob and grep in every output mode", async () => {
    const workspace = new StateWorkspace(textFiles({ "/src/a.ts": "hit\nmiss\nhit", "/src/b.ts": "hit", "/c.md": "nothing" }));

    expect(await run(workspace, "glob", { pattern: "**/*.ts" })).toEqual({ content: "/src/a.ts\n/src/b.ts", isError: false });
    expect(await run(workspace, "glob", { pattern: "*.py", path: "/src" })).toEqual({ content: "No files matched.", isError: false });
    expect(await run(workspace, "glob", { pattern: "*", path: "../x" })).toEqual({ content: OUTSIDE.error, isError: true });
    expect(await run(workspace, "grep", { pattern: "hit" })).toEqual({
      content: "/src/a.ts:1:hit\n/src/a.ts:3:hit\n/src/b.ts:1:hit",
      isError: false
    });
    expect(await run(workspace, "grep", { pattern: "hit", output_mode: "files_with_matches" })).toEqual({
      content: "/src/a.ts\n/src/b.ts",
      isError: false
    });
    expect(await run(workspace, "grep", { pattern: "hit", output_mode: "count" })).toEqual({
      content: "/src/a.ts:2\n/src/b.ts:1",
      isError: false
    });
    expect(await run(workspace, "grep", { pattern: "hit", max_count: 1, glob: "*.ts", path: "/src" })).toEqual({
      content: "/src/a.ts:1:hit",
      isError: false
    });
    expect(await run(workspace, "grep", { pattern: "absent" })).toEqual({
      content: "No matches found for pattern 'absent'",
      isError: false
    });
    expect(await run(workspace, "grep", { pattern: "x", path: "../.." })).toEqual({ content: OUTSIDE.error, isError: true });
  });

  it("reports that execute is off, keeps todos, and refuses an unknown tool", async () => {
    const workspace = new StateWorkspace();

    expect(await run(workspace, "execute", { command: "ls" })).toEqual({
      content: "Error: Command execution is not enabled for this session.",
      isError: true
    });
    expect(await run(workspace, "write_todos", { todos: [{ content: "plan", status: "pending" }] })).toEqual({
      content: "Updated todo list (1 item).",
      isError: false,
      todos: [{ content: "plan", status: "pending" }]
    });
    expect(
      await run(workspace, "write_todos", {
        todos: [
          { content: "a", status: "completed" },
          { content: "b", status: "in_progress" }
        ]
      })
    ).toMatchObject({ content: "Updated todo list (2 items)." });
    expect(await run(workspace, "something_else", {})).toEqual({ content: "Error: Unknown tool 'something_else'", isError: true });
  });

  it("returns an image as an image block, and other binary files as a short note", async () => {
    const png = new Uint8Array([137, 80, 78, 71]);
    const workspace = new StateWorkspace(
      new Map([stored("/chart.png", png, "image/png"), stored("/data.zip", new Uint8Array([1, 2]), "application/zip")])
    );

    expect(await run(workspace, "read_file", { file_path: "/chart.png" })).toEqual({
      content: [
        { type: "text", text: "Read binary image '/chart.png' (image/png, 4 bytes)." },
        { type: "image", mimeType: "image/png", data: Buffer.from(png).toString("base64") }
      ],
      isError: false
    });
    expect(await run(workspace, "read_file", { file_path: "/data.zip" })).toEqual({
      content: "[Binary file '/data.zip' (application/zip, 2 bytes)]",
      isError: false
    });
  });
});

describe("executeWorkspaceTool execute", () => {
  function shell(result: { output: string; exitCode: number | null; truncated: boolean }): Workspace {
    const workspace = new StateWorkspace();
    return Object.assign(workspace, { execute: vi.fn(async () => result) });
  }

  it.each([
    [{ output: "ok", exitCode: 0, truncated: false }, "ok\n[Command succeeded with exit code 0]"],
    [{ output: "", exitCode: 2, truncated: false }, "[Command failed with exit code 2]"],
    [{ output: "partial", exitCode: null, truncated: true }, "partial\n[Output was truncated at maximum character limit]"]
  ])("formats %j", async (result, content) => {
    expect(await executeWorkspaceTool(shell(result), "execute", { command: "run" })).toEqual({
      content,
      isError: false,
      exitCode: result.exitCode
    });
  });
});

describe("detectParallelMutationConflicts", () => {
  it("flags every write_todos call when there are several, and every mutation of the same file", () => {
    const conflicts = detectParallelMutationConflicts([
      { id: "t1", name: "write_todos", args: {} },
      { id: "t2", name: "write_todos", args: {} },
      { id: "w1", name: "write_file", args: { file_path: "a.txt" } },
      { id: "w2", name: "edit_file", args: { file_path: "/x/../a.txt" } },
      { id: "w3", name: "delete", args: { file_path: "/b.txt" } },
      { id: "w4", name: "write_file", args: { file_path: "  " } },
      { id: "r1", name: "read_file", args: { file_path: "/a.txt" } }
    ]);

    expect([...conflicts.keys()].sort()).toEqual(["t1", "t2", "w1", "w2"]);
    expect(conflicts.get("w1")).toBe(
      "Error: Multiple parallel file mutations targeted '/a.txt'. Run mutations on the same file sequentially."
    );
  });

  it("uses the workspace key, so two spellings of one file conflict", () => {
    const workspace = new CompositeWorkspace(new StateWorkspace(), new StateWorkspace(undefined, true));
    const conflicts = detectParallelMutationConflicts(
      [
        { id: "a", name: "write_file", args: { file_path: "/skills" } },
        { id: "b", name: "write_file", args: { file_path: "skills/" } },
        { id: "c", name: "write_file", args: { file_path: "/one.txt" } }
      ],
      workspace
    );

    expect([...conflicts.keys()].sort()).toEqual(["a", "b"]);
  });
});

describe("maybeOffloadLargeToolResult", () => {
  const big = "x".repeat(80_001);

  it("keeps small results and the results of file tools", async () => {
    const workspace = new StateWorkspace();
    expect(await maybeOffloadLargeToolResult(workspace, "c1", "mcp_tool", "small")).toBe("small");
    for (const tool of ["read_file", "ls", "glob", "grep", "write_file", "edit_file", "delete"]) {
      expect(await maybeOffloadLargeToolResult(workspace, "c1", tool, big)).toBe(big);
    }
    expect(workspace.peekMutations()).toEqual([]);
  });

  it("saves a large result to the workspace and returns a preview", async () => {
    const workspace = new StateWorkspace();

    const result = await maybeOffloadLargeToolResult(workspace, "call/1:x", "execute", big);

    expect(result.startsWith("Tool result (80001 chars) was too large and has been saved to '/large_tool_results/call_1_x.txt'.")).toBe(
      true
    );
    expect(result.endsWith(`Preview:\n${"x".repeat(4_000)}`)).toBe(true);
    expect(await workspace.readFileBytes("/large_tool_results/call_1_x.txt")).toHaveLength(80_001);
  });

  it("truncates a large result when the workspace cannot save it", async () => {
    const readOnly = new StateWorkspace(undefined, true);
    const throwing = Object.assign(new StateWorkspace(), { write: vi.fn(async () => { throw new Error("boom"); }) });

    for (const workspace of [readOnly, throwing]) {
      expect(await maybeOffloadLargeToolResult(workspace, "c1", "mcp_tool", big)).toBe(
        `${"x".repeat(80_000)}\n\n[Truncated 1 characters]`
      );
    }
  });
});

describe("StateWorkspace", () => {
  it("skips paths that leave the root, and reads text and binary entries", async () => {
    const workspace = new StateWorkspace({
      "../escape.txt": { content: "no", mimeType: "text/plain" },
      "/a.json": { content: new TextEncoder().encode('{"a":1}'), mimeType: "application/json" },
      "/empty.txt": { content: "", mimeType: "text/plain" },
      "/bin.dat": { content: new Uint8Array([1, 2, 3]), mimeType: "application/octet-stream" }
    });

    expect(await workspace.ls("")).toEqual({
      entries: [
        { path: "/a.json", isDir: false, size: 7 },
        { path: "/bin.dat", isDir: false, size: 3 },
        { path: "/empty.txt", isDir: false, size: 0 }
      ]
    });
    expect(await workspace.read("/a.json")).toEqual({ content: '     1\t{"a":1}', mimeType: "application/json", totalLines: 1 });
    expect(await workspace.read("/empty.txt")).toEqual({
      content: "System reminder: File exists but has empty contents",
      mimeType: "text/plain",
      totalLines: 0
    });
    expect(await workspace.read("/bin.dat")).toEqual({ content: new Uint8Array([1, 2, 3]), mimeType: "application/octet-stream" });
    expect(await workspace.read("bad\0path")).toEqual(OUTSIDE);
    expect(await workspace.edit("/bin.dat", "a", "b")).toEqual({ error: "Error: Cannot edit binary file '/bin.dat'" });
    expect(await workspace.grep("\u0001")).toEqual({ matches: [] });
    expect(await workspace.statFile("/bin.dat")).toEqual({ sizeBytes: 3 });
    expect(await workspace.readFileBytes("/a.json")).toEqual(new TextEncoder().encode('{"a":1}'));
  });

  it("decodes text entries on hydrate, and keeps binary entries as bytes", async () => {
    const workspace = new StateWorkspace(
      new Map([stored("/t.txt", "hello", "text/plain"), stored("/i.svg", "<svg/>", "image/svg+xml"), stored("../x", "skip", "text/plain")])
    );

    expect(await workspace.read("/t.txt")).toMatchObject({ content: "     1\thello" });
    expect(await workspace.edit("/i.svg", "svg", "SVG")).toEqual({ path: "/i.svg", occurrences: 1 });
    expect(await workspace.ls("/")).toMatchObject({ entries: [{ path: "/i.svg" }, { path: "/t.txt" }] });
  });

  it("refuses every change when it is read-only", async () => {
    const workspace = new StateWorkspace(textFiles({ "/a.txt": "a" }), true);

    expect(await workspace.write("/b.txt", "b")).toEqual({ error: "Workspace is read-only." });
    expect(await workspace.edit("/a.txt", "a", "b")).toEqual({ error: "Workspace is read-only." });
    expect(await workspace.delete("/a.txt")).toEqual({ error: "Workspace is read-only." });
    await expect(workspace.writeFileBytes("/b.txt", "b")).rejects.toThrow("Workspace is read-only.");
  });

  it("returns errors for paths outside the root and for missing files", async () => {
    const workspace = new StateWorkspace(textFiles({ "/a.txt": "a" }));

    expect(await workspace.ls("/..")).toEqual(OUTSIDE);
    expect(await workspace.edit("../a", "a", "b")).toEqual(OUTSIDE);
    expect(await workspace.edit("/missing", "a", "b")).toEqual({ error: "Error: File '/missing' not found" });
    expect(await workspace.edit("/a.txt", "", "b")).toEqual({ error: "Error: old_string must not be empty" });
    expect(await workspace.edit("/a.txt", "z", "b")).toEqual({ error: "Error: String not found in '/a.txt'" });
    expect(await workspace.delete("../a")).toEqual(OUTSIDE);
    expect(await workspace.delete("/")).toEqual({ error: "The session workspace root cannot be deleted" });
    expect(await workspace.glob("*", "/..")).toEqual(OUTSIDE);
    expect(await workspace.grep("a", "/..")).toEqual(OUTSIDE);
    await expect(workspace.readFileBytes("/..")).rejects.toThrow("Path is outside the session workspace");
    await expect(workspace.readFileBytes("/missing")).rejects.toThrow("File '/missing' not found");
    await expect(workspace.statFile("/..")).rejects.toThrow("Path is outside the session workspace");
    await expect(workspace.statFile("/missing")).rejects.toThrow("File '/missing' not found");
    await expect(workspace.writeFileBytes("/..", "x")).rejects.toThrow("Path is outside the session workspace");
  });

  it("enforces the file size, file count and total size limits", async () => {
    const workspace = new StateWorkspace();
    const tenMiB = 10 * 1024 * 1024;

    expect(await workspace.write("/big.txt", "x".repeat(tenMiB + 1))).toEqual({
      error: `Error: File exceeds ${tenMiB} byte limit`
    });
    await expect(workspace.writeFileBytes("/big.bin", new Uint8Array(tenMiB + 1))).rejects.toThrow(`File exceeds ${tenMiB} byte limit`);

    // Three files of 10 MiB fill 30 of the 32 MiB.
    for (const name of ["a", "b", "c"]) {
      await workspace.writeFileBytes(`/${name}.bin`, new Uint8Array(tenMiB).buffer);
    }
    expect(await workspace.write("/d.txt", "x".repeat(3 * 1024 * 1024))).toEqual({
      error: "Error: Workspace exceeds 33554432 byte aggregate size limit"
    });
    await expect(workspace.writeFileBytes("/d.bin", new Uint8Array(3 * 1024 * 1024))).rejects.toThrow(
      "Workspace exceeds 33554432 byte aggregate size limit"
    );
    // Replacing a file counts its new size only.
    expect(await workspace.writeFileBytes("/a.bin", new Uint8Array(tenMiB))).toBe("/a.bin");

    await workspace.write("/t.txt", "y");
    expect(await workspace.edit("/t.txt", "y", "y".repeat(3 * 1024 * 1024))).toEqual({
      error: "Error: Workspace exceeds 33554432 byte aggregate size limit"
    });
    expect(await workspace.edit("/t.txt", "y", "z".repeat(tenMiB + 1))).toEqual({
      error: `Error: File exceeds ${tenMiB} byte limit`
    });
  });

  it("refuses a new file when it holds 1000 files", async () => {
    const workspace = new StateWorkspace(
      Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`/f${i}`, { content: "", mimeType: "text/plain" }]))
    );

    expect(await workspace.write("/one-more", "x")).toEqual({ error: "Error: Workspace reached maximum file count (1000)" });
    await expect(workspace.writeFileBytes("/one-more", "x")).rejects.toThrow("Workspace exceeds 1000 file limit");
    expect(await workspace.write("/f1", "replaced")).toEqual({ path: "/f1" });
  });

  it("records writes, edits and deletes as pending mutations until they are drained", async () => {
    const workspace = new StateWorkspace(textFiles({ "/a.txt": "a" }));

    await workspace.edit("/a.txt", "a", "b");
    await workspace.writeFileBytes("/s.txt", "text");
    await workspace.writeFileBytes("/b.bin", new Uint8Array([1]));
    await workspace.delete("/a.txt");

    expect(workspace.drainMutations()).toEqual([
      { op: "delete", path: "/a.txt" },
      { op: "write", path: "/s.txt", content: new TextEncoder().encode("text"), mimeType: "text/plain" },
      { op: "write", path: "/b.bin", content: new Uint8Array([1]), mimeType: "application/octet-stream" }
    ]);
    expect(workspace.drainMutations()).toEqual([]);
  });

  it("matches glob patterns against the relative path or the file name", async () => {
    const workspace = new StateWorkspace(textFiles({ "/src/a.ts": "", "/src/deep/b.ts": "", "/c.ts": "" }));

    expect(await workspace.glob("/src/*.ts")).toEqual({ paths: ["/src/a.ts"] });
    expect(await workspace.glob("*.ts")).toEqual({ paths: ["/c.ts", "/src/a.ts", "/src/deep/b.ts"] });
    expect(await workspace.glob("deep/*.ts", "/src")).toEqual({ paths: ["/src/deep/b.ts"] });
    expect(await workspace.grep("", "/src/a.ts")).toEqual({ matches: [{ path: "/src/a.ts", line: 1, text: "" }] });
  });
});

describe("CompositeWorkspace", () => {
  function composite(primary: Workspace = new StateWorkspace(textFiles({ "/notes.md": "primary hit" }))) {
    const skills = new StateWorkspace(textFiles({ "/report/SKILL.md": "skill hit" }), true);
    return { workspace: new CompositeWorkspace(primary, skills), primary, skills };
  }

  it("adds /skills/ to the root listing and lists the library under its mount", async () => {
    const { workspace } = composite();

    expect(await workspace.ls("/")).toEqual({
      entries: [
        { path: "/notes.md", isDir: false, size: 11 },
        { path: "/skills/", isDir: true }
      ]
    });
    expect(await workspace.ls("")).toMatchObject({ entries: [{ path: "/notes.md" }, { path: "/skills/" }] });
    expect(await workspace.ls("/skills")).toEqual({ entries: [{ path: "/skills/report/", isDir: true }] });
    expect(await workspace.ls("/skills/report/")).toEqual({
      entries: [{ path: "/skills/report/SKILL.md", isDir: false, size: 9 }]
    });
    expect(await workspace.ls("/skills/../..")).toEqual(OUTSIDE);
    expect(await workspace.ls("/..")).toEqual(OUTSIDE);
    expect(await workspace.ls("/notes")).toEqual({ entries: [] });
  });

  it("does not list /skills/ twice when the primary workspace has it", async () => {
    const { workspace } = composite(new StateWorkspace(textFiles({ "/skills/own.txt": "x" })));

    expect(await workspace.ls("/")).toEqual({ entries: [{ path: "/skills/", isDir: true }] });
  });

  it("sends reads to the library and keeps it read-only", async () => {
    const { workspace } = composite();

    expect(await workspace.read("skills/report/SKILL.md")).toMatchObject({ content: "     1\tskill hit" });
    expect(await workspace.read("/notes.md")).toMatchObject({ content: "     1\tprimary hit" });
    expect(await workspace.write("/skills/x.md", "x")).toEqual({ error: "Workspace is read-only." });
    expect(await workspace.edit("/skills/report/SKILL.md", "skill", "x")).toEqual({ error: "Workspace is read-only." });
    expect(await workspace.delete("/skills/report/SKILL.md")).toEqual({ error: "Workspace is read-only." });
    expect(await workspace.write("/new.md", "x")).toEqual({ path: "/new.md" });
    expect(await workspace.edit("/new.md", "x", "y")).toEqual({ path: "/new.md", occurrences: 1 });
    expect(await workspace.delete("/new.md")).toEqual({ path: "/new.md" });
  });

  it("searches both workspaces when no path is given, and one when a path is given", async () => {
    const { workspace } = composite();

    expect(await workspace.glob("*.md")).toEqual({ paths: ["/notes.md", "/skills/report/SKILL.md"] });
    expect(await workspace.glob("*.md", "/skills")).toEqual({ paths: ["/skills/report/SKILL.md"] });
    expect(await workspace.glob("*.md", "/")).toEqual({ paths: ["/notes.md"] });
    expect(await workspace.glob("*.md", "/skills/../..")).toEqual(OUTSIDE);
    expect(await workspace.grep("hit")).toEqual({
      matches: [
        { path: "/notes.md", line: 1, text: "primary hit" },
        { path: "/skills/report/SKILL.md", line: 1, text: "skill hit" }
      ]
    });
    expect(await workspace.grep("hit", null, null, 1)).toEqual({ matches: [{ path: "/notes.md", line: 1, text: "primary hit" }] });
    expect(await workspace.grep("hit", "/skills/")).toEqual({
      matches: [{ path: "/skills/report/SKILL.md", line: 1, text: "skill hit" }]
    });
    expect(await workspace.grep("hit", "/")).toEqual({ matches: [{ path: "/notes.md", line: 1, text: "primary hit" }] });
    expect(await workspace.grep("hit", "/skills/../..")).toEqual(OUTSIDE);
  });

  it("returns the primary error, and ignores a library error, in a search of both", async () => {
    const failing = Object.assign(new StateWorkspace(), {
      glob: vi.fn(async () => ({ error: "primary glob failed" })),
      grep: vi.fn(async () => ({ error: "primary grep failed" })),
      ls: vi.fn(async () => ({ error: "primary ls failed" }))
    });
    expect(await composite(failing).workspace.glob("*")).toEqual({ error: "primary glob failed" });
    expect(await composite(failing).workspace.grep("x")).toEqual({ error: "primary grep failed" });
    expect(await composite(failing).workspace.ls("/")).toEqual({ error: "primary ls failed" });

    const primary = new StateWorkspace(textFiles({ "/a.md": "hit" }));
    const brokenSkills = Object.assign(new StateWorkspace(), {
      glob: vi.fn(async () => ({ error: "skills glob failed" })),
      grep: vi.fn(async () => ({ error: "skills grep failed" }))
    });
    const workspace = new CompositeWorkspace(primary, brokenSkills);
    expect(await workspace.glob("*.md")).toEqual({ paths: ["/a.md"] });
    expect(await workspace.grep("hit")).toEqual({ matches: [{ path: "/a.md", line: 1, text: "hit" }] });
  });

  it("passes byte operations and execute to the primary workspace only", async () => {
    const { workspace } = composite();

    expect(workspace.supportsExecute).toBe(false);
    await expect(workspace.execute("ls")).rejects.toThrow("Command execution is not enabled for this session.");
    expect(await workspace.writeFileBytes("/b.bin", new Uint8Array([1]))).toBe("/b.bin");
    expect(await workspace.readFileBytes("/b.bin")).toEqual(new Uint8Array([1]));
    expect(await workspace.statFile("/b.bin")).toEqual({ sizeBytes: 1 });
    expect(workspace.resolveMutationKey("skills/a.md")).toBe("/skills/a.md");
    expect(workspace.resolveMutationKey("/x/../y")).toBe("/y");

    const bare: Workspace = {
      supportsExecute: true,
      ls: vi.fn(),
      read: vi.fn(),
      write: vi.fn(),
      edit: vi.fn(),
      delete: vi.fn(),
      glob: vi.fn(),
      grep: vi.fn(),
      execute: vi.fn(async () => ({ output: "ran", exitCode: 0, truncated: false }))
    };
    const withShell = new CompositeWorkspace(bare, new StateWorkspace());
    expect(withShell.supportsExecute).toBe(true);
    expect(await withShell.execute("ls")).toEqual({ output: "ran", exitCode: 0, truncated: false });
    expect(withShell.resolveMutationKey("a.txt")).toBe("a.txt");
    await expect(withShell.readFileBytes("/a")).rejects.toThrow("No sandbox backend for file reads.");
    await expect(withShell.statFile("/a")).rejects.toThrow("No sandbox backend for file stats.");
    await expect(withShell.writeFileBytes("/a", "x")).rejects.toThrow("No sandbox backend for file writes.");
  });
});

describe("formatLineRange", () => {
  it("numbers the requested lines and clamps the range", () => {
    expect(formatLineRange("a\nb\nc", 1, 1)).toBe("     2\tb");
    expect(formatLineRange("a\nb", -5, 0)).toBe("     1\ta");
    expect(formatLineRange("a", 0, 100)).toBe("     1\ta");
  });
});

describe("matchGlob", () => {
  it.each([
    ["*.ts", "a.ts", true],
    ["*.ts", "dir/a.ts", false],
    ["**/*.ts", "a.ts", true],
    ["**/*.ts", "x/y/a.ts", true],
    ["src/**", "src/x/y", true],
    ["src/**/b.ts", "src/b.ts", true],
    ["src/**/b.ts", "src/x/y/b.ts", true],
    ["src/**/b.ts", "srcx/b.ts", false],
    ["a?c", "abc", true],
    ["a?c", "a/c", false],
    ["***.md", "deep/x.md", true],
    ["exact", "exact", true],
    ["exact", "exacT", false]
  ])("matches %s against %s: %s", (pattern, target, expected) => {
    expect(matchGlob(pattern, target)).toBe(expected);
  });

  it("refuses a pattern or a target that is too long", () => {
    expect(matchGlob("*".repeat(513), "a")).toBe(false);
    expect(matchGlob("*", "a".repeat(4097))).toBe(false);
  });
});
