export type LsEntry = {
  path: string;
  isDir: boolean;
  size?: number;
};

export type LsResult = { entries: LsEntry[] } | { error: string };

export type ReadResult =
  | { content: string | Uint8Array; mimeType: string; totalLines?: number }
  | { error: string };

export type WriteResult = { path: string } | { error: string };

export type EditResult = { path: string; occurrences: number } | { error: string };

export type DeleteResult = { path: string } | { error: string };

export type GlobResult = { paths: string[] } | { error: string };

export type GrepMatch = {
  path: string;
  line: number;
  text: string;
};

export type GrepResult = { matches: GrepMatch[] } | { error: string };

export type ExecuteResult = {
  output: string;
  exitCode: number | null;
  truncated: boolean;
};

export interface Workspace {
  readonly supportsExecute: boolean;
  ls(dirPath: string): Promise<LsResult>;
  read(filePath: string, offset?: number, limit?: number): Promise<ReadResult>;
  write(filePath: string, content: string): Promise<WriteResult>;
  edit(filePath: string, oldString: string, newString: string, replaceAll?: boolean): Promise<EditResult>;
  delete(filePath: string): Promise<DeleteResult>;
  glob(pattern: string, dirPath?: string): Promise<GlobResult>;
  grep(pattern: string, dirPath?: string | null, glob?: string | null, maxCount?: number | null): Promise<GrepResult>;
  execute?(command: string): Promise<ExecuteResult>;
  readFileBytes?(filePath: string): Promise<Uint8Array>;
  statFile?(filePath: string): Promise<{ sizeBytes: number }>;
  writeFileBytes?(filePath: string, data: Uint8Array | ArrayBuffer | string): Promise<string>;
  /**
   * Resolves a user/model-supplied file path into a canonical key identifying
   * the same underlying file (used to detect aliased parallel mutations).
   */
  resolveMutationKey?(filePath: string): string | null;
}

/**
 * Formats numbered lines matching the agent-expected read_file format (`1\t...`).
 */
export function formatLineRange(text: string, offset = 0, limit = 100): string {
  if (text === "") {
    return "System reminder: File exists but has empty contents";
  }
  const lines = text.split("\n");
  const start = Math.max(0, offset);
  const end = Math.min(lines.length, start + Math.max(1, limit));
  const slice = lines.slice(start, end);
  return slice.map((line, i) => `${String(start + i + 1).padStart(6, " ")}\t${line}`).join("\n");
}

const MAX_GLOB_PATTERN_LENGTH = 512;
const MAX_GLOB_TARGET_LENGTH = 4096;

type GlobToken =
  | { kind: "globstar_dir" }
  | { kind: "globstar" }
  | { kind: "star" }
  | { kind: "qmark" }
  | { kind: "char"; ch: string };

// Deterministic O(P * T) glob matcher supporting single-segment `*`, recursive
// `**` (including directory prefix matching), and `?` with zero regex
// backtracking (ReDoS-proof).
export function matchGlob(pattern: string, target: string): boolean {
  if (pattern.length > MAX_GLOB_PATTERN_LENGTH || target.length > MAX_GLOB_TARGET_LENGTH) {
    return false;
  }
  const tokens: GlobToken[] = [];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        while (pattern[i + 1] === "*") i++;
        if (pattern[i + 1] === "/") {
          tokens.push({ kind: "globstar_dir" });
          i += 2;
        } else {
          tokens.push({ kind: "globstar" });
          i += 1;
        }
      } else {
        tokens.push({ kind: "star" });
        i += 1;
      }
    } else if (ch === "?") {
      tokens.push({ kind: "qmark" });
      i += 1;
    } else {
      tokens.push({ kind: "char", ch });
      i += 1;
    }
  }

  const n = target.length;
  let prev = new Uint8Array(n + 1);
  let curr = new Uint8Array(n + 1);
  prev[0] = 1;

  for (const tok of tokens) {
    curr.fill(0);
    if (tok.kind === "globstar") {
      let seen = 0;
      for (let j = 0; j <= n; j++) {
        if (prev[j]) seen = 1;
        curr[j] = seen;
      }
    } else if (tok.kind === "globstar_dir") {
      let seen = 0;
      for (let j = 0; j <= n; j++) {
        if (prev[j]) {
          seen = 1;
          curr[j] = 1;
        } else if (seen && j > 0 && target[j - 1] === "/") {
          curr[j] = 1;
        }
      }
    } else if (tok.kind === "star") {
      let run = 0;
      for (let j = 0; j <= n; j++) {
        if (j > 0 && target[j - 1] === "/") run = 0;
        if (prev[j]) run = 1;
        curr[j] = run;
      }
    } else if (tok.kind === "qmark") {
      for (let j = 1; j <= n; j++) {
        if (prev[j - 1] && target[j - 1] !== "/") curr[j] = 1;
      }
    } else {
      const expected = tok.ch;
      for (let j = 1; j <= n; j++) {
        if (prev[j - 1] && target[j - 1] === expected) curr[j] = 1;
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[n] === 1;
}
