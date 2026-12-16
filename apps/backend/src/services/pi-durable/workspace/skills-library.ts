import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

import type { FastifyBaseLogger } from "fastify";

import type { RuntimeSkillDefinition } from "../../admin-config-records.js";
import { hasSkillInstructions } from "../../capability-selection.js";
import type { SkillBundleStorage } from "../../skills/skill-bundle-storage.js";
import { StateWorkspace } from "./state-workspace.js";
import type { DeleteResult, EditResult, Workspace, WriteResult } from "./types.js";

export const SKILLS_LIBRARY_PREFIX = "/skills/";

export type SkillsLibraryFileData = {
  content: string | Uint8Array;
  mimeType: string;
  created_at: string;
  modified_at: string;
};

export type SkillsLibraryFiles = Record<string, SkillsLibraryFileData>;

const MAX_COMPANION_FILE_BYTES = 10 * 1024 * 1024;
const COMPANION_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const COMPANION_CACHE_MAX_ENTRIES = 256;
const MAX_SKILL_SLUG_LENGTH = 64;

const TEXT_MIME_BY_EXTENSION: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".html": "text/html",
  ".css": "text/css",
  ".xml": "text/xml",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".toml": "text/plain",
  ".ini": "text/plain",
  ".sh": "text/x-shellscript",
  ".py": "text/x-python",
  ".sql": "text/plain",
  ".js": "application/javascript",
  ".mjs": "application/javascript",
  ".cjs": "application/javascript",
  ".ts": "text/plain",
  ".tsx": "text/plain",
  ".jsx": "text/plain",
  ".json": "application/json",
  ".svg": "image/svg+xml"
};

const BINARY_MIME_BY_EXTENSION: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation"
};

function mimeTypeFor(filePath: string): { mimeType: string; isText: boolean } {
  const ext = path.extname(filePath).toLowerCase();
  const textMime = TEXT_MIME_BY_EXTENSION[ext];
  if (textMime) return { mimeType: textMime, isText: true };
  return { mimeType: BINARY_MIME_BY_EXTENSION[ext] ?? "application/octet-stream", isText: false };
}

export function slugifySkillName(name: string, fallback: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SKILL_SLUG_LENGTH)
    .replace(/-+$/, "");
  return slug || fallback;
}

function yamlScalar(value: string): string {
  return JSON.stringify(value);
}

function buildSkillMarkdown(slug: string, skill: RuntimeSkillDefinition): string {
  const description = (skill.description?.trim() || `Skill: ${skill.name}`).slice(0, 1024);
  return [
    "---",
    `name: ${yamlScalar(slug)}`,
    `description: ${yamlScalar(description)}`,
    "metadata:",
    `  displayName: ${yamlScalar(skill.name)}`,
    `  skillId: ${yamlScalar(skill.id)}`,
    "---",
    "",
    skill.instructions.trim(),
    ""
  ].join("\n");
}

async function collectBundleFiles(
  rootPath: string,
  relativeDir = ""
): Promise<Array<{ relativePath: string; absolutePath: string }>> {
  const entries = await readdir(path.join(rootPath, relativeDir), { withFileTypes: true });
  const collected: Array<{ relativePath: string; absolutePath: string }> = [];
  for (const entry of entries) {
    const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      collected.push(...(await collectBundleFiles(rootPath, relativePath)));
    } else if (entry.isFile()) {
      collected.push({ relativePath, absolutePath: path.join(rootPath, relativePath) });
    }
  }
  return collected;
}

type CompanionFile = {
  relativePath: string;
  mimeType: string;
  content: string | Uint8Array;
};

type CompanionSet = { files: readonly CompanionFile[]; bytes: number };
type CacheSlot = { load: Promise<CompanionSet>; bytes: number };

export class SkillCompanionCache {
  private readonly slots = new Map<string, CacheSlot>();
  private readonly storageIds = new WeakMap<object, number>();
  private nextStorageId = 1;
  private cachedBytes = 0;

  constructor(private readonly limits: { maxBytes: number; maxEntries: number }) {}

  stats(): { entries: number; bytes: number } {
    return { entries: this.slots.size, bytes: this.cachedBytes };
  }

  get(storage: object, storageUri: string, load: () => Promise<CompanionSet>): Promise<CompanionSet> {
    const key = `${this.storageId(storage)}:${storageUri}`;
    const cached = this.slots.get(key);
    if (cached) {
      this.slots.delete(key);
      this.slots.set(key, cached);
      return cached.load;
    }
    const slot: CacheSlot = { load: load(), bytes: 0 };
    this.slots.set(key, slot);
    this.evict();
    slot.load.then(
      (set) => this.settle(key, slot, set),
      () => {
        if (this.slots.get(key) === slot) this.slots.delete(key);
      }
    );
    return slot.load;
  }

  private storageId(storage: object): number {
    let id = this.storageIds.get(storage);
    if (id === undefined) {
      id = this.nextStorageId++;
      this.storageIds.set(storage, id);
    }
    return id;
  }

  private settle(key: string, slot: CacheSlot, set: CompanionSet): void {
    if (this.slots.get(key) !== slot) return;
    if (set.bytes > this.limits.maxBytes) {
      this.slots.delete(key);
      return;
    }
    slot.bytes = set.bytes;
    this.cachedBytes += set.bytes;
    this.evict();
  }

  private evict(): void {
    for (const [key, slot] of this.slots) {
      if (this.slots.size <= this.limits.maxEntries && this.cachedBytes <= this.limits.maxBytes) return;
      this.slots.delete(key);
      this.cachedBytes -= slot.bytes;
    }
  }
}

const processCompanionCache = new SkillCompanionCache({
  maxBytes: COMPANION_CACHE_MAX_BYTES,
  maxEntries: COMPANION_CACHE_MAX_ENTRIES
});

function ownedBytes(data: Buffer): Uint8Array {
  return data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
    ? new Uint8Array(data.buffer, 0, data.byteLength)
    : new Uint8Array(data);
}

async function loadCompanions(
  localPath: string,
  skillId: string,
  logger: FastifyBaseLogger
): Promise<CompanionSet> {
  const files: CompanionFile[] = [];
  let bytes = 0;
  for (const companion of await collectBundleFiles(localPath)) {
    if (companion.relativePath === "SKILL.md") continue;
    const data = await readFile(companion.absolutePath);
    if (data.byteLength > MAX_COMPANION_FILE_BYTES) {
      logger.warn(
        { skillId, file: companion.relativePath, sizeBytes: data.byteLength },
        "Skill bundle companion file exceeds size cap; skipped from skills library"
      );
      continue;
    }
    const { mimeType, isText } = mimeTypeFor(companion.relativePath);
    files.push({
      relativePath: companion.relativePath,
      mimeType,
      content: isText ? data.toString("utf8") : ownedBytes(data)
    });
    bytes += data.byteLength;
  }
  return { files, bytes };
}

export async function buildSkillsLibraryFiles(input: {
  skills: RuntimeSkillDefinition[];
  bundles?: Pick<SkillBundleStorage, "materializeBundle"> | null;
  logger: FastifyBaseLogger;
  companionCache?: SkillCompanionCache;
}): Promise<SkillsLibraryFiles> {
  const { skills, bundles, logger, companionCache = processCompanionCache } = input;
  const files: SkillsLibraryFiles = {};
  const now = new Date().toISOString();
  const usedSlugs = new Set<string>();

  for (const skill of skills) {
    if (!hasSkillInstructions(skill.instructions)) {
      logger.warn({ skillId: skill.id }, "Skill has no instructions; excluded from skills library");
      continue;
    }
    let slug = slugifySkillName(skill.name, `skill-${slugifySkillName(skill.id, "unnamed")}`);
    for (let n = 2; usedSlugs.has(slug); n += 1) {
      slug = `${slug.slice(0, MAX_SKILL_SLUG_LENGTH - `-${n}`.length)}-${n}`;
    }
    usedSlugs.add(slug);

    files[`/${slug}/SKILL.md`] = {
      content: buildSkillMarkdown(slug, skill),
      mimeType: "text/markdown",
      created_at: now,
      modified_at: now
    };

    const storageUri = skill.bundleStorageUri;
    if (!storageUri || !bundles) continue;
    try {
      const { localPath } = await bundles.materializeBundle(storageUri);
      const companions = await companionCache.get(bundles, storageUri, () =>
        loadCompanions(localPath, skill.id, logger)
      );
      for (const companion of companions.files) {
        files[`/${slug}/${companion.relativePath}`] = {
          content: companion.content,
          mimeType: companion.mimeType,
          created_at: now,
          modified_at: now
        };
      }
    } catch (err) {
      logger.warn(
        { err, skillId: skill.id, bundleStorageUri: skill.bundleStorageUri },
        "Failed to materialize skill bundle; serving SKILL.md without companion files"
      );
    }
  }

  return files;
}

export const SKILLS_READ_ONLY_MESSAGE =
  "The skills library under /skills/ is read-only. Write files to the workspace instead.";

/**
 * Progressive-disclosure skills summary injected into the system prompt so the
 * model discovers enabled skills by name/description/path and reads SKILL.md on demand.
 */
export function buildSkillsPromptSection(files: SkillsLibraryFiles): string | null {
  const entries: Array<{ name: string; description: string; path: string }> = [];
  for (const [filePath, data] of Object.entries(files)) {
    if (!filePath.endsWith("/SKILL.md") || typeof data.content !== "string") continue;
    const fm = /^---\n([\s\S]*?)\n---/.exec(data.content);
    if (!fm) continue;
    const block = fm[1]!;
    const nameMatch = /^name:\s*(.+)$/m.exec(block);
    const descMatch = /^description:\s*(.+)$/m.exec(block);
    const name = parseYamlScalar(nameMatch?.[1]?.trim() ?? "") || filePath.split("/")[1] || "skill";
    const description = parseYamlScalar(descMatch?.[1]?.trim() ?? "") || "";
    entries.push({ name, description, path: `${SKILLS_LIBRARY_PREFIX}${filePath.replace(/^\/+/, "")}` });
  }
  if (entries.length === 0) return null;
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const lines = [
    "## Available Skills",
    "",
    "The following read-only skills are available under `/skills/`. Read a skill's `SKILL.md` with `read_file` when relevant to the user's request:",
    ...entries.map((e) => `- **${e.name}** (\`${e.path}\`): ${e.description}`)
  ];
  return lines.join("\n");
}

function parseYamlScalar(raw: string): string {
  if (!raw) return "";
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      const parsed = JSON.parse(raw);
      return typeof parsed === "string" ? parsed : raw;
    } catch {
      return raw.slice(1, -1);
    }
  }
  return raw;
}

export function createSkillsWorkspace(files: SkillsLibraryFiles): Workspace {
  const delegate = new StateWorkspace(files, true);
  return {
    supportsExecute: false,
    ls: (dirPath) => delegate.ls(dirPath),
    read: (filePath, offset, limit) => delegate.read(filePath, offset, limit),
    glob: (pattern, dirPath) => delegate.glob(pattern, dirPath),
    grep: (pattern, dirPath, globFilter, maxCount) => delegate.grep(pattern, dirPath, globFilter, maxCount),
    write: async (): Promise<WriteResult> => ({ error: SKILLS_READ_ONLY_MESSAGE }),
    edit: async (): Promise<EditResult> => ({ error: SKILLS_READ_ONLY_MESSAGE }),
    delete: async (): Promise<DeleteResult> => ({ error: SKILLS_READ_ONLY_MESSAGE })
  };
}
