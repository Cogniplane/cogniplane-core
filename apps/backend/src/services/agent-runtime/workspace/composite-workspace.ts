import { SKILLS_LIBRARY_PREFIX } from "./skills-library.js";
import type {
  DeleteResult,
  EditResult,
  ExecuteResult,
  GlobResult,
  GrepResult,
  LsResult,
  ReadResult,
  Workspace,
  WriteResult
} from "./types.js";

const SKILLS_DIR = SKILLS_LIBRARY_PREFIX.slice(0, -1); // "/skills"

function stripMount(rawPath: string): string | null {
  const normalized = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  if (normalized === SKILLS_DIR || normalized === SKILLS_LIBRARY_PREFIX) return "/";
  if (normalized.startsWith(SKILLS_LIBRARY_PREFIX)) return `/${normalized.slice(SKILLS_LIBRARY_PREFIX.length)}`;
  return null;
}

function prefixMount(p: string): string {
  return `${SKILLS_DIR}${p.startsWith("/") ? p : `/${p}`}`;
}

/**
 * Mounts read-only `/skills/` in front of the primary workspace (E2B or StateWorkspace).
 * Shell commands (`execute`) run on the primary workspace only and never see `/skills/`.
 */
export class CompositeWorkspace implements Workspace {
  constructor(
    private readonly primary: Workspace,
    private readonly skills: Workspace
  ) {}

  get supportsExecute(): boolean {
    return this.primary.supportsExecute;
  }

  resolveMutationKey(filePath: string): string | null {
    const mounted = stripMount(filePath);
    if (mounted !== null) return prefixMount(mounted);
    return this.primary.resolveMutationKey ? this.primary.resolveMutationKey(filePath) : filePath;
  }

  async ls(dirPath: string): Promise<LsResult> {
    const mounted = stripMount(dirPath || "/");
    if (mounted !== null) {
      const res = await this.skills.ls(mounted);
      if ("error" in res) return res;
      return { entries: res.entries.map((e) => ({ ...e, path: prefixMount(e.path) })) };
    }
    const primaryRes = await this.primary.ls(dirPath || "/");
    if ("error" in primaryRes) return primaryRes;
    const isRoot = !dirPath || dirPath === "/" || dirPath === ".";
    if (isRoot) {
      const hasSkillsEntry = primaryRes.entries.some((e) => e.path === SKILLS_LIBRARY_PREFIX || e.path === SKILLS_DIR);
      if (!hasSkillsEntry) {
        return {
          entries: [...primaryRes.entries, { path: SKILLS_LIBRARY_PREFIX, isDir: true }].sort((a, b) =>
            a.path.localeCompare(b.path)
          )
        };
      }
    }
    return primaryRes;
  }

  async read(filePath: string, offset?: number, limit?: number): Promise<ReadResult> {
    const mounted = stripMount(filePath);
    if (mounted !== null) return this.skills.read(mounted, offset, limit);
    return this.primary.read(filePath, offset, limit);
  }

  async write(filePath: string, content: string): Promise<WriteResult> {
    const mounted = stripMount(filePath);
    if (mounted !== null) return this.skills.write(mounted, content);
    return this.primary.write(filePath, content);
  }

  async edit(filePath: string, oldString: string, newString: string, replaceAll?: boolean): Promise<EditResult> {
    const mounted = stripMount(filePath);
    if (mounted !== null) return this.skills.edit(mounted, oldString, newString, replaceAll);
    return this.primary.edit(filePath, oldString, newString, replaceAll);
  }

  async delete(filePath: string): Promise<DeleteResult> {
    const mounted = stripMount(filePath);
    if (mounted !== null) return this.skills.delete(mounted);
    return this.primary.delete(filePath);
  }

  async glob(pattern: string, dirPath?: string): Promise<GlobResult> {
    if (dirPath !== undefined) {
      const mounted = stripMount(dirPath);
      if (mounted !== null) {
        const res = await this.skills.glob(pattern, mounted);
        if ("error" in res) return res;
        return { paths: res.paths.map(prefixMount) };
      }
      return this.primary.glob(pattern, dirPath);
    }
    const [primaryRes, skillsRes] = await Promise.all([
      this.primary.glob(pattern, "/"),
      this.skills.glob(pattern, "/")
    ]);
    if ("error" in primaryRes) return primaryRes;
    const skillPaths = "error" in skillsRes ? [] : skillsRes.paths.map(prefixMount);
    return { paths: [...primaryRes.paths, ...skillPaths].sort() };
  }

  async grep(pattern: string, dirPath?: string | null, globFilter?: string | null, maxCount?: number | null): Promise<GrepResult> {
    if (dirPath != null) {
      const mounted = stripMount(dirPath);
      if (mounted !== null) {
        const res = await this.skills.grep(pattern, mounted, globFilter, maxCount);
        if ("error" in res) return res;
        return { matches: res.matches.map((m) => ({ ...m, path: prefixMount(m.path) })) };
      }
      return this.primary.grep(pattern, dirPath, globFilter, maxCount);
    }
    const [primaryRes, skillsRes] = await Promise.all([
      this.primary.grep(pattern, null, globFilter, maxCount),
      this.skills.grep(pattern, "/", globFilter, maxCount)
    ]);
    if ("error" in primaryRes) return primaryRes;
    const skillMatches = "error" in skillsRes ? [] : skillsRes.matches.map((m) => ({ ...m, path: prefixMount(m.path) }));
    const limit = typeof maxCount === "number" && maxCount > 0 ? maxCount : 500;
    return { matches: [...primaryRes.matches, ...skillMatches].slice(0, limit) };
  }

  execute(command: string): Promise<ExecuteResult> {
    if (!this.primary.execute) {
      return Promise.reject(new Error("Command execution is not enabled for this session."));
    }
    return this.primary.execute(command);
  }

  readFileBytes(filePath: string): Promise<Uint8Array> {
    if (!this.primary.readFileBytes) {
      return Promise.reject(new Error("No sandbox backend for file reads."));
    }
    return this.primary.readFileBytes(filePath);
  }

  statFile(filePath: string): Promise<{ sizeBytes: number }> {
    if (!this.primary.statFile) {
      return Promise.reject(new Error("No sandbox backend for file stats."));
    }
    return this.primary.statFile(filePath);
  }

  writeFileBytes(filePath: string, data: Uint8Array | ArrayBuffer | string): Promise<string> {
    if (!this.primary.writeFileBytes) {
      return Promise.reject(new Error("No sandbox backend for file writes."));
    }
    return this.primary.writeFileBytes(filePath, data);
  }
}
