import path from "node:path";

import type { StoredVirtualFile, VirtualFileMutation } from "../runtime-types.js";
import {
  formatLineRange,
  matchGlob,
  type DeleteResult,
  type EditResult,
  type GlobResult,
  type GrepMatch,
  type GrepResult,
  type LsEntry,
  type LsResult,
  type ReadResult,
  type Workspace,
  type WriteResult
} from "./types.js";

const MAX_VIRTUAL_FILE_BYTES = 10 * 1024 * 1024;
const MAX_VIRTUAL_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_VIRTUAL_FILES = 1000;
const OUTSIDE_WORKSPACE_ERROR = "Path is outside the session workspace";

export type VirtualFileEntry = {
  content: string | Uint8Array;
  mimeType: string;
};

function normalizeVirtualPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  const prefixed = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const parts: string[] = [];
  for (const seg of prefixed.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return `/${parts.join("/")}`;
}

function asText(content: string | Uint8Array): string {
  return typeof content === "string" ? content : new TextDecoder().decode(content);
}

function asBytes(content: string | Uint8Array): Uint8Array {
  return typeof content === "string" ? new TextEncoder().encode(content) : content;
}

function isTextMime(mimeType: string): boolean {
  return (
    mimeType.startsWith("text/") ||
    mimeType === "application/json" ||
    mimeType === "application/javascript" ||
    mimeType === "image/svg+xml"
  );
}

/**
 * In-memory virtual filesystem used when command execution is off (replacing
 * deepagents `StateBackend`) and as the backing reader for read-only `/skills/`.
 * Tracks dirty mutations so the agent loop persists changed files atomically in
 * `agent_thread_files` under RLS.
 */
export class StateWorkspace implements Workspace {
  readonly supportsExecute = false;
  private readonly files = new Map<string, VirtualFileEntry>();
  private readonly pendingMutations = new Map<string, VirtualFileMutation>();

  constructor(
    initial?: Map<string, StoredVirtualFile> | Record<string, { content: string | Uint8Array; mimeType: string }>,
    private readonly readOnly = false
  ) {
    if (initial instanceof Map) {
      this.hydrate(initial);
    } else if (initial) {
      for (const [p, entry] of Object.entries(initial)) {
        const norm = normalizeVirtualPath(p);
        if (!norm) continue;
        this.files.set(norm, { content: entry.content, mimeType: entry.mimeType });
      }
    }
  }

  /**
   * Synchronizes the workspace baseline from durable storage without marking
   * files as dirty mutations. Removes baseline entries deleted on another
   * replica while preserving any unsynced local `pendingMutations`.
   */
  hydrate(initial: ReadonlyMap<string, StoredVirtualFile>): void {
    const incomingPaths = new Set<string>();
    for (const [p, entry] of initial) {
      const norm = normalizeVirtualPath(p);
      if (!norm) continue;
      incomingPaths.add(norm);
      if (this.pendingMutations.has(norm)) continue;
      this.files.set(norm, {
        content: isTextMime(entry.mimeType) ? asText(entry.content) : entry.content,
        mimeType: entry.mimeType
      });
    }
    for (const existingPath of [...this.files.keys()]) {
      if (!incomingPaths.has(existingPath) && !this.pendingMutations.has(existingPath)) {
        this.files.delete(existingPath);
      }
    }
  }

  resolveMutationKey(filePath: string): string | null {
    return normalizeVirtualPath(filePath);
  }

  private entryByteLength(entry: VirtualFileEntry | undefined): number {
    if (!entry) return 0;
    return typeof entry.content === "string" ? Buffer.byteLength(entry.content, "utf8") : entry.content.byteLength;
  }

  private totalByteLength(): number {
    let total = 0;
    for (const entry of this.files.values()) {
      total += this.entryByteLength(entry);
    }
    return total;
  }

  /** Returns a snapshot of pending mutations without clearing them. */
  peekMutations(): VirtualFileMutation[] {
    return [...this.pendingMutations.values()];
  }

  /**
   * Clears only mutations whose exact object reference was committed, so
   * concurrent writes to the same path remain pending for the next commit.
   */
  acknowledgeMutations(committed: readonly VirtualFileMutation[]): void {
    for (const mutation of committed) {
      if (this.pendingMutations.get(mutation.path) === mutation) {
        this.pendingMutations.delete(mutation.path);
      }
    }
  }

  drainMutations(): VirtualFileMutation[] {
    const out = [...this.pendingMutations.values()];
    this.pendingMutations.clear();
    return out;
  }

  async ls(dirPath: string): Promise<LsResult> {
    const norm = normalizeVirtualPath(dirPath || "/");
    if (!norm) return { error: OUTSIDE_WORKSPACE_ERROR };
    const prefix = norm === "/" ? "/" : `${norm}/`;
    const dirs = new Set<string>();
    const entries: LsEntry[] = [];

    for (const [filePath, entry] of this.files) {
      if (!filePath.startsWith(prefix)) continue;
      const rest = filePath.slice(prefix.length);
      if (!rest) continue;
      const slash = rest.indexOf("/");
      if (slash !== -1) {
        dirs.add(`${prefix}${rest.slice(0, slash)}/`);
      } else {
        const size = typeof entry.content === "string" ? Buffer.byteLength(entry.content, "utf8") : entry.content.byteLength;
        entries.push({ path: filePath, isDir: false, size });
      }
    }
    for (const dir of dirs) {
      entries.push({ path: dir, isDir: true });
    }
    entries.sort((a, b) => a.path.localeCompare(b.path));
    return { entries };
  }

  async read(filePath: string, offset = 0, limit = 100): Promise<ReadResult> {
    const norm = normalizeVirtualPath(filePath);
    if (!norm) return { error: OUTSIDE_WORKSPACE_ERROR };
    const entry = this.files.get(norm);
    if (!entry) return { error: `Error: File '${filePath}' not found` };
    if (entry.content instanceof Uint8Array && !isTextMime(entry.mimeType)) {
      return { content: entry.content.slice(), mimeType: entry.mimeType };
    }
    const text = asText(entry.content);
    const totalLines = text === "" ? 0 : text.split("\n").length;
    return { content: formatLineRange(text, offset, limit), mimeType: entry.mimeType, totalLines };
  }

  async write(filePath: string, content: string): Promise<WriteResult> {
    if (this.readOnly) return { error: "Workspace is read-only." };
    const norm = normalizeVirtualPath(filePath);
    if (!norm || norm === "/") return { error: OUTSIDE_WORKSPACE_ERROR };
    const bytes = asBytes(content);
    if (bytes.byteLength > MAX_VIRTUAL_FILE_BYTES) {
      return { error: `Error: File exceeds ${MAX_VIRTUAL_FILE_BYTES} byte limit` };
    }
    if (!this.files.has(norm) && this.files.size >= MAX_VIRTUAL_FILES) {
      return { error: `Error: Workspace reached maximum file count (${MAX_VIRTUAL_FILES})` };
    }
    const existingBytes = this.entryByteLength(this.files.get(norm));
    if (this.totalByteLength() - existingBytes + bytes.byteLength > MAX_VIRTUAL_TOTAL_BYTES) {
      return { error: `Error: Workspace exceeds ${MAX_VIRTUAL_TOTAL_BYTES} byte aggregate size limit` };
    }
    this.files.set(norm, { content, mimeType: "text/plain" });
    this.pendingMutations.set(norm, { op: "write", path: norm, content: bytes, mimeType: "text/plain" });
    return { path: norm };
  }

  async edit(filePath: string, oldString: string, newString: string, replaceAll = false): Promise<EditResult> {
    if (this.readOnly) return { error: "Workspace is read-only." };
    const norm = normalizeVirtualPath(filePath);
    if (!norm) return { error: OUTSIDE_WORKSPACE_ERROR };
    const entry = this.files.get(norm);
    if (!entry) return { error: `Error: File '${filePath}' not found` };
    if (entry.content instanceof Uint8Array && !isTextMime(entry.mimeType)) {
      return { error: `Error: Cannot edit binary file '${filePath}'` };
    }
    const text = asText(entry.content);
    if (!oldString) return { error: "Error: old_string must not be empty" };
    const count = text.split(oldString).length - 1;
    if (count === 0) return { error: `Error: String not found in '${filePath}'` };
    if (!replaceAll && count > 1) {
      return {
        error: `Error: String appears ${count} times in '${filePath}'. Pass replace_all=true or provide more surrounding context.`
      };
    }
    const updated = replaceAll ? text.replaceAll(oldString, newString) : text.replace(oldString, newString);
    const bytes = asBytes(updated);
    if (bytes.byteLength > MAX_VIRTUAL_FILE_BYTES) {
      return { error: `Error: File exceeds ${MAX_VIRTUAL_FILE_BYTES} byte limit` };
    }
    const existingBytes = this.entryByteLength(entry);
    if (this.totalByteLength() - existingBytes + bytes.byteLength > MAX_VIRTUAL_TOTAL_BYTES) {
      return { error: `Error: Workspace exceeds ${MAX_VIRTUAL_TOTAL_BYTES} byte aggregate size limit` };
    }
    this.files.set(norm, { content: updated, mimeType: entry.mimeType });
    this.pendingMutations.set(norm, { op: "write", path: norm, content: bytes, mimeType: entry.mimeType });
    return { path: norm, occurrences: replaceAll ? count : 1 };
  }

  async delete(filePath: string): Promise<DeleteResult> {
    if (this.readOnly) return { error: "Workspace is read-only." };
    const norm = normalizeVirtualPath(filePath);
    if (!norm) return { error: OUTSIDE_WORKSPACE_ERROR };
    if (norm === "/") return { error: "The session workspace root cannot be deleted" };
    if (!this.files.has(norm)) return { error: `Error: '${filePath}' not found` };
    this.files.delete(norm);
    this.pendingMutations.set(norm, { op: "delete", path: norm });
    return { path: norm };
  }

  async glob(pattern: string, dirPath = "/"): Promise<GlobResult> {
    const base = normalizeVirtualPath(dirPath || "/");
    if (!base) return { error: OUTSIDE_WORKSPACE_ERROR };
    const prefix = base === "/" ? "/" : `${base}/`;
    const normalizedPattern = pattern.startsWith("/") ? pattern.slice(1) : pattern;
    const paths: string[] = [];
    for (const filePath of this.files.keys()) {
      if (!filePath.startsWith(prefix)) continue;
      const rel = filePath.slice(prefix.length);
      if (matchGlob(normalizedPattern, rel) || matchGlob(normalizedPattern, path.posix.basename(rel))) {
        paths.push(filePath);
      }
    }
    paths.sort();
    return { paths };
  }

  async grep(
    pattern: string,
    dirPath?: string | null,
    globFilter?: string | null,
    maxCount?: number | null
  ): Promise<GrepResult> {
    const base = normalizeVirtualPath(dirPath || "/");
    if (!base) return { error: OUTSIDE_WORKSPACE_ERROR };
    const limit = typeof maxCount === "number" && maxCount > 0 ? maxCount : 500;
    const matches: GrepMatch[] = [];

    const sortedPaths = [...this.files.keys()].sort();
    for (const filePath of sortedPaths) {
      if (base !== "/" && filePath !== base && !filePath.startsWith(`${base}/`)) continue;
      if (globFilter && !matchGlob(globFilter, filePath.slice(1)) && !matchGlob(globFilter, path.posix.basename(filePath))) continue;
      const entry = this.files.get(filePath)!;
      if (entry.content instanceof Uint8Array && !isTextMime(entry.mimeType)) continue;
      const lines = asText(entry.content).split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]!.includes(pattern)) {
          matches.push({ path: filePath, line: i + 1, text: lines[i]! });
          if (matches.length >= limit) return { matches };
        }
      }
    }
    return { matches };
  }

  async readFileBytes(filePath: string): Promise<Uint8Array> {
    const norm = normalizeVirtualPath(filePath);
    if (!norm) throw new Error(OUTSIDE_WORKSPACE_ERROR);
    const entry = this.files.get(norm);
    if (!entry) throw new Error(`File '${filePath}' not found`);
    return asBytes(entry.content);
  }

  async statFile(filePath: string): Promise<{ sizeBytes: number }> {
    const norm = normalizeVirtualPath(filePath);
    if (!norm) throw new Error(OUTSIDE_WORKSPACE_ERROR);
    const entry = this.files.get(norm);
    if (!entry) throw new Error(`File '${filePath}' not found`);
    return { sizeBytes: this.entryByteLength(entry) };
  }

  async writeFileBytes(filePath: string, data: Uint8Array | ArrayBuffer | string): Promise<string> {
    if (this.readOnly) throw new Error("Workspace is read-only.");
    const norm = normalizeVirtualPath(filePath);
    if (!norm) throw new Error(OUTSIDE_WORKSPACE_ERROR);
    const bytes =
      typeof data === "string"
        ? new TextEncoder().encode(data)
        : data instanceof Uint8Array
          ? data
          : new Uint8Array(data);
    if (bytes.byteLength > MAX_VIRTUAL_FILE_BYTES) {
      throw new Error(`File exceeds ${MAX_VIRTUAL_FILE_BYTES} byte limit`);
    }
    const existing = this.files.get(norm);
    if (!existing && this.files.size >= MAX_VIRTUAL_FILES) {
      throw new Error(`Workspace exceeds ${MAX_VIRTUAL_FILES} file limit`);
    }
    const existingBytes = this.entryByteLength(existing);
    if (this.totalByteLength() - existingBytes + bytes.byteLength > MAX_VIRTUAL_TOTAL_BYTES) {
      throw new Error(`Workspace exceeds ${MAX_VIRTUAL_TOTAL_BYTES} byte aggregate size limit`);
    }
    const mimeType = typeof data === "string" ? "text/plain" : "application/octet-stream";
    this.files.set(norm, {
      content: typeof data === "string" ? data : bytes,
      mimeType
    });
    this.pendingMutations.set(norm, { op: "write", path: norm, content: bytes, mimeType });
    return norm;
  }
}
