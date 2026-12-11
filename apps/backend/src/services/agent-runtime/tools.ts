import path from "node:path";

import { GENERATIVE_UI_RENDER_TOOL, RENDER_UI_INPUT_JSON_SCHEMA, RENDER_UI_TOOL_DESCRIPTION } from "./render-ui.js";
import type { ToolDefinition, UserContentBlock } from "./providers/types.js";
import type { TodoItem } from "./thread-types.js";
import type { Workspace } from "./workspace/types.js";

export const MUTATING_BUILTIN_TOOLS = ["execute", "write_file", "edit_file", "delete"] as const;
export const READ_ONLY_BUILTIN_TOOLS = ["ls", "read_file", "glob", "grep"] as const;

export const RESERVED_BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...MUTATING_BUILTIN_TOOLS,
  ...READ_ONLY_BUILTIN_TOOLS,
  "task",
  "write_todos",
  GENERATIVE_UI_RENDER_TOOL,
  "start_async_task",
  "check_async_task",
  "update_async_task",
  "cancel_async_task",
  "list_async_tasks"
]);

const LARGE_TOOL_RESULT_CHARS = 80_000;
const OFFLOAD_PREVIEW_CHARS = 4_000;
const GREP_OUTPUT_MODES = new Set(["content", "files_with_matches", "count"]);
const TODO_STATUSES = new Set(["pending", "in_progress", "completed"]);

export function buildBuiltinToolDefinitions(options: {
  allowExecute: boolean;
  allowTask: boolean;
  allowRenderUi: boolean;
}): ToolDefinition[] {
  const tools: ToolDefinition[] = [
    {
      name: "ls",
      description: "List files and directories at a workspace path.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory path relative to workspace (default '/')." }
        }
      }
    },
    {
      name: "read_file",
      description: "Read a file from the workspace or read-only /skills/ library with line numbers.",
      inputSchema: {
        type: "object",
        properties: {
          file_path: { type: "string", description: "Path to the file to read." },
          offset: { type: "integer", description: "0-based starting line number (default 0)." },
          limit: { type: "integer", description: "Maximum number of lines to return (default 100)." }
        },
        required: ["file_path"]
      }
    },
    {
      name: "write_file",
      description: "Create or overwrite a text file in the workspace.",
      inputSchema: {
        type: "object",
        properties: {
          file_path: { type: "string", description: "Path to write relative to workspace." },
          content: { type: "string", description: "Complete text content to write." }
        },
        required: ["file_path", "content"]
      }
    },
    {
      name: "edit_file",
      description: "Replace an exact string occurrence in an existing workspace text file.",
      inputSchema: {
        type: "object",
        properties: {
          file_path: { type: "string", description: "Path to the file to edit." },
          old_string: { type: "string", description: "Exact substring to replace." },
          new_string: { type: "string", description: "Replacement text." },
          replace_all: { type: "boolean", description: "Replace all occurrences instead of requiring uniqueness." }
        },
        required: ["file_path", "old_string", "new_string"]
      }
    },
    {
      name: "delete",
      description: "Delete a file or directory inside the workspace.",
      inputSchema: {
        type: "object",
        properties: {
          file_path: { type: "string", description: "Path to delete inside the workspace." }
        },
        required: ["file_path"]
      }
    },
    {
      name: "glob",
      description: "Find files matching a glob pattern in the workspace or /skills/.",
      inputSchema: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob pattern (e.g. '**/*.ts', '*.csv')." },
          path: { type: "string", description: "Optional base directory." }
        },
        required: ["pattern"]
      }
    },
    {
      name: "grep",
      description: "Search for a literal text pattern across workspace or /skills/ files.",
      inputSchema: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Literal substring to search for." },
          path: { type: "string", description: "Optional directory or file path (default '/')." },
          glob: { type: "string", description: "Optional filename glob filter." },
          max_count: { type: "integer", description: "Maximum number of matches to return." },
          output_mode: {
            type: "string",
            enum: ["content", "files_with_matches", "count"],
            description: "Output format (default 'content')."
          }
        },
        required: ["pattern"]
      }
    },
    {
      name: "write_todos",
      description: "Create or update the structured task list for complex multi-step requests. Never call write_todos multiple times in parallel.",
      inputSchema: {
        type: "object",
        properties: {
          todos: {
            type: "array",
            items: {
              type: "object",
              properties: {
                content: { type: "string" },
                status: { type: "string", enum: ["pending", "in_progress", "completed"] }
              },
              required: ["content", "status"]
            }
          }
        },
        required: ["todos"]
      }
    }
  ];

  if (options.allowExecute) {
    tools.push({
      name: "execute",
      description: "Run a shell command in the isolated session sandbox with working directory set to the session workspace.",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to run." }
        },
        required: ["command"]
      }
    });
  }

  if (options.allowTask) {
    tools.push({
      name: "task",
      description: "Delegate a self-contained subtask to an isolated general-purpose subagent sharing this workspace and permissions.",
      inputSchema: {
        type: "object",
        properties: {
          description: { type: "string", description: "Detailed instructions for the delegated subtask." },
          subagent_type: {
            type: "string",
            description: "Subagent profile (use 'general-purpose')."
          }
        },
        required: ["description", "subagent_type"]
      }
    });
  }

  if (options.allowRenderUi) {
    tools.push({
      name: GENERATIVE_UI_RENDER_TOOL,
      description: RENDER_UI_TOOL_DESCRIPTION,
      inputSchema: RENDER_UI_INPUT_JSON_SCHEMA
    });
  }

  return tools;
}

/**
 * Validates required and typed arguments for built-in tools BEFORE approval
 * prompting or execution. Prevents omitted fields (such as missing `content` on
 * `write_file` or missing `new_string` on `edit_file`) from silently coercing to
 * empty strings and corrupting existing files, while preserving intentional `""`.
 */
export function validateBuiltinToolArgs(name: string, args: Record<string, unknown>): string | null {
  switch (name) {
    case "ls":
      if (args.path !== undefined && typeof args.path !== "string") {
        return "Error: 'path' must be a string.";
      }
      return null;

    case "read_file":
      if (typeof args.file_path !== "string" || !args.file_path.trim()) {
        return "Error: 'file_path' must be a non-empty string.";
      }
      if (args.offset !== undefined && (typeof args.offset !== "number" || !Number.isInteger(args.offset) || args.offset < 0)) {
        return "Error: 'offset' must be a non-negative integer.";
      }
      if (args.limit !== undefined && (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1)) {
        return "Error: 'limit' must be a positive integer.";
      }
      return null;

    case "write_file":
      if (typeof args.file_path !== "string" || !args.file_path.trim()) {
        return "Error: 'file_path' must be a non-empty string.";
      }
      if (typeof args.content !== "string") {
        return "Error: 'content' is required and must be a string.";
      }
      return null;

    case "edit_file":
      if (typeof args.file_path !== "string" || !args.file_path.trim()) {
        return "Error: 'file_path' must be a non-empty string.";
      }
      if (typeof args.old_string !== "string" || args.old_string.length === 0) {
        return "Error: 'old_string' must be a non-empty string.";
      }
      if (typeof args.new_string !== "string") {
        return "Error: 'new_string' is required and must be a string.";
      }
      if (args.replace_all !== undefined && typeof args.replace_all !== "boolean") {
        return "Error: 'replace_all' must be a boolean.";
      }
      return null;

    case "delete":
      if (typeof args.file_path !== "string" || !args.file_path.trim()) {
        return "Error: 'file_path' must be a non-empty string.";
      }
      return null;

    case "glob":
      if (typeof args.pattern !== "string" || !args.pattern.trim()) {
        return "Error: 'pattern' must be a non-empty string.";
      }
      if (args.path !== undefined && typeof args.path !== "string") {
        return "Error: 'path' must be a string.";
      }
      return null;

    case "grep":
      if (typeof args.pattern !== "string" || args.pattern.length === 0) {
        return "Error: 'pattern' must be a non-empty string.";
      }
      if (args.path !== undefined && args.path !== null && typeof args.path !== "string") {
        return "Error: 'path' must be a string.";
      }
      if (args.glob !== undefined && args.glob !== null && typeof args.glob !== "string") {
        return "Error: 'glob' must be a string.";
      }
      if (
        args.max_count !== undefined &&
        args.max_count !== null &&
        (typeof args.max_count !== "number" || !Number.isInteger(args.max_count) || args.max_count < 1)
      ) {
        return "Error: 'max_count' must be a positive integer.";
      }
      if (args.output_mode !== undefined && (typeof args.output_mode !== "string" || !GREP_OUTPUT_MODES.has(args.output_mode))) {
        return "Error: 'output_mode' must be 'content', 'files_with_matches', or 'count'.";
      }
      return null;

    case "execute":
      if (typeof args.command !== "string" || !args.command.trim()) {
        return "Error: 'command' must be a non-empty string.";
      }
      return null;

    case "write_todos":
      if (!Array.isArray(args.todos)) {
        return "Error: 'todos' is required and must be an array.";
      }
      for (const entry of args.todos) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          return "Error: each todo entry must be an object with 'content' and 'status'.";
        }
        const rec = entry as Record<string, unknown>;
        if (typeof rec.content !== "string") {
          return "Error: each todo entry must include a string 'content'.";
        }
        if (typeof rec.status !== "string" || !TODO_STATUSES.has(rec.status)) {
          return "Error: each todo entry must include a valid 'status' ('pending', 'in_progress', or 'completed').";
        }
      }
      return null;

    case "task":
      if (typeof args.description !== "string" || !args.description.trim()) {
        return "Error: 'description' must be a non-empty string.";
      }
      if (args.subagent_type !== undefined && typeof args.subagent_type !== "string") {
        return "Error: 'subagent_type' must be a string.";
      }
      return null;

    default:
      return null;
  }
}

export type BuiltinToolExecutionResult = {
  content: string | UserContentBlock[];
  isError: boolean;
  exitCode?: number | null;
  todos?: TodoItem[];
};

export async function executeWorkspaceTool(
  workspace: Workspace,
  name: string,
  args: Record<string, unknown>
): Promise<BuiltinToolExecutionResult> {
  const validationError = validateBuiltinToolArgs(name, args);
  if (validationError) {
    return { content: validationError, isError: true };
  }

  switch (name) {
    case "ls": {
      const target = typeof args.path === "string" ? args.path : "/";
      const res = await workspace.ls(target);
      if ("error" in res) return { content: res.error, isError: true };
      if (res.entries.length === 0) return { content: "(empty directory)", isError: false };
      return {
        content: res.entries.map((e) => (e.isDir ? `${e.path} (dir)` : `${e.path} (${e.size ?? 0} bytes)`)).join("\n"),
        isError: false
      };
    }

    case "read_file": {
      const filePath = args.file_path as string;
      const offset = typeof args.offset === "number" ? args.offset : 0;
      const limit = typeof args.limit === "number" ? args.limit : 100;
      const res = await workspace.read(filePath, offset, limit);
      if ("error" in res) return { content: res.error, isError: true };
      if (res.content instanceof Uint8Array) {
        if (res.mimeType.startsWith("image/") && res.content.byteLength <= 10 * 1024 * 1024) {
          return {
            content: [
              { type: "text", text: `Read binary image '${filePath}' (${res.mimeType}, ${res.content.byteLength} bytes).` },
              { type: "image", mimeType: res.mimeType, data: Buffer.from(res.content).toString("base64") }
            ],
            isError: false
          };
        }
        return {
          content: `[Binary file '${filePath}' (${res.mimeType}, ${res.content.byteLength} bytes)]`,
          isError: false
        };
      }
      return { content: res.content, isError: false };
    }

    case "write_file": {
      const filePath = args.file_path as string;
      const content = args.content as string;
      const res = await workspace.write(filePath, content);
      if ("error" in res) return { content: res.error, isError: true };
      return { content: `Successfully wrote to '${res.path}'`, isError: false };
    }

    case "edit_file": {
      const filePath = args.file_path as string;
      const oldString = args.old_string as string;
      const newString = args.new_string as string;
      const replaceAll = args.replace_all === true;
      const res = await workspace.edit(filePath, oldString, newString, replaceAll);
      if ("error" in res) return { content: res.error, isError: true };
      return { content: `Successfully replaced ${res.occurrences} occurrence(s) in '${res.path}'`, isError: false };
    }

    case "delete": {
      const filePath = args.file_path as string;
      const res = await workspace.delete(filePath);
      if ("error" in res) return { content: res.error, isError: true };
      return { content: `Successfully deleted '${res.path}'`, isError: false };
    }

    case "glob": {
      const pattern = args.pattern as string;
      const dirPath = typeof args.path === "string" ? args.path : undefined;
      const res = await workspace.glob(pattern, dirPath);
      if ("error" in res) return { content: res.error, isError: true };
      return { content: res.paths.length > 0 ? res.paths.join("\n") : "No files matched.", isError: false };
    }

    case "grep": {
      const pattern = args.pattern as string;
      const dirPath = typeof args.path === "string" ? args.path : null;
      const globFilter = typeof args.glob === "string" ? args.glob : null;
      const maxCount = typeof args.max_count === "number" ? args.max_count : null;
      const mode = typeof args.output_mode === "string" ? args.output_mode : "content";
      const res = await workspace.grep(pattern, dirPath, globFilter, maxCount);
      if ("error" in res) return { content: res.error, isError: true };
      if (res.matches.length === 0) return { content: `No matches found for pattern '${pattern}'`, isError: false };
      if (mode === "files_with_matches") {
        const files = [...new Set(res.matches.map((m) => m.path))];
        return { content: files.join("\n"), isError: false };
      }
      if (mode === "count") {
        const counts = new Map<string, number>();
        for (const m of res.matches) counts.set(m.path, (counts.get(m.path) ?? 0) + 1);
        return { content: [...counts.entries()].map(([p, c]) => `${p}:${c}`).join("\n"), isError: false };
      }
      return {
        content: res.matches.map((m) => `${m.path}:${m.line}:${m.text}`).join("\n"),
        isError: false
      };
    }

    case "execute": {
      const command = args.command as string;
      if (!workspace.execute) {
        return { content: "Error: Command execution is not enabled for this session.", isError: true };
      }
      const res = await workspace.execute(command);
      const statusLine =
        res.exitCode === 0
          ? "[Command succeeded with exit code 0]"
          : typeof res.exitCode === "number"
            ? `[Command failed with exit code ${res.exitCode}]`
            : "";
      const truncNote = res.truncated ? "\n[Output was truncated at maximum character limit]" : "";
      const text = [res.output, statusLine].filter(Boolean).join("\n") + truncNote;
      return {
        content: text,
        isError: false,
        exitCode: res.exitCode
      };
    }

    case "write_todos": {
      const raw = args.todos as Array<{ content: string; status: TodoItem["status"] }>;
      const todos: TodoItem[] = raw.map((entry) => ({
        content: entry.content,
        status: entry.status
      }));
      return {
        content: `Updated todo list (${todos.length} item${todos.length === 1 ? "" : "s"}).`,
        isError: false,
        todos
      };
    }

    default:
      return { content: `Error: Unknown tool '${name}'`, isError: true };
  }
}

/**
 * Checks parallel calls in a single assistant step for conflicting mutations:
 * - Multiple `write_todos` calls in one step are rejected (each replaces the full list).
 * - Multiple file mutations (`write_file`, `edit_file`, `delete`) targeting the
 *   same normalized path in one step are rejected to prevent lost updates.
 */
export function detectParallelMutationConflicts(
  calls: ReadonlyArray<{ id: string; name: string; args: Record<string, unknown> }>,
  workspace?: Pick<Workspace, "resolveMutationKey">
): Map<string, string> {
  const conflicts = new Map<string, string>();
  const todoCalls = calls.filter((c) => c.name === "write_todos");
  if (todoCalls.length > 1) {
    for (const c of todoCalls) {
      conflicts.set(c.id, "Error: write_todos must not be called multiple times in parallel.");
    }
  }

  const fileMutators = new Map<string, string[]>();
  for (const c of calls) {
    if (c.name !== "write_file" && c.name !== "edit_file" && c.name !== "delete") continue;
    const rawPath = typeof c.args.file_path === "string" ? c.args.file_path.trim() : "";
    if (!rawPath) continue;
    const canonical =
      workspace?.resolveMutationKey?.(rawPath) ??
      path.posix.normalize(rawPath.startsWith("/") ? rawPath : `/${rawPath}`);
    const list = fileMutators.get(canonical) ?? [];
    list.push(c.id);
    fileMutators.set(canonical, list);
  }
  for (const [normPath, ids] of fileMutators) {
    if (ids.length > 1) {
      for (const id of ids) {
        conflicts.set(
          id,
          `Error: Multiple parallel file mutations targeted '${normPath}'. Run mutations on the same file sequentially.`
        );
      }
    }
  }
  return conflicts;
}

/**
 * Offloads oversized MCP or `execute` tool results (>80,000 chars) to
 * `/large_tool_results/<id>.txt` in the workspace so context windows stay bounded.
 */
export async function maybeOffloadLargeToolResult(
  workspace: Workspace,
  callId: string,
  toolName: string,
  content: string
): Promise<string> {
  if (content.length <= LARGE_TOOL_RESULT_CHARS) return content;
  if (
    toolName === "read_file" ||
    toolName === "ls" ||
    toolName === "glob" ||
    toolName === "grep" ||
    toolName === "write_file" ||
    toolName === "edit_file" ||
    toolName === "delete"
  ) {
    return content;
  }
  const safeId = callId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
  const offloadPath = `/large_tool_results/${safeId}.txt`;
  const wrote = await workspace.write(offloadPath, content).catch(() => ({ error: "write failed" }));
  if ("error" in wrote) {
    return `${content.slice(0, LARGE_TOOL_RESULT_CHARS)}\n\n[Truncated ${content.length - LARGE_TOOL_RESULT_CHARS} characters]`;
  }
  return [
    `Tool result (${content.length} chars) was too large and has been saved to '${offloadPath}'.`,
    `Use read_file with offset/limit to inspect the full content.`,
    "",
    "Preview:",
    content.slice(0, OFFLOAD_PREVIEW_CHARS)
  ].join("\n");
}
