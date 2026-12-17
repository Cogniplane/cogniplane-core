import { noIntegrationTools } from "../test-helpers/composition-stubs.js";
import { Response, type fetch as undiciFetch } from "undici";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { test, expect, onTestFinished, vi } from "vitest";

import JSZip from "jszip";

import { createTestConfig } from "../test-helpers/test-config.js";
import { testRuntimePolicy } from "../test-helpers/test-runtime-policy.js";

import {
  type AdminMcpServerRecord,
  type ImportedSkillBundleRecord,
  type RuntimeSkillDefinition
} from "./admin-config-records.js";

import { DynamicConfigService, parseGitHubSkillSource } from "./dynamic-config-service.js";
import { ManagedToolCatalog } from "./managed-tools/catalog.js";
import { ManagedToolFactoryRegistry } from "./managed-tools/factory.js";
import { registerAllBuiltinManagedTools } from "../test-helpers/builtin-managed-tools.js";
import { LocalSkillBundleStorage } from "./skills/skill-bundle-storage.js";
import {
  buildDefaultTenantSettingsInput,
  type TenantSettingsInput,
  type TenantSettingsRecord
} from "./tenant-settings-store.js";

function makeManagedToolCatalog(): ManagedToolCatalog {
  const catalog = new ManagedToolCatalog();
  registerAllBuiltinManagedTools(catalog, new ManagedToolFactoryRegistry());
  return catalog;
}

type CapturedImport = {
  skillId: string;
  sourceType: string;
  bundleStorageUri: string | null;
};

type DynamicConfigStores = ConstructorParameters<typeof DynamicConfigService>[1];
type DynamicConfigStoreOverrides = {
  [StoreName in keyof DynamicConfigStores]?: Partial<DynamicConfigStores[StoreName]>;
};
type ImportSkillBundleInput = Parameters<DynamicConfigStores["skillRevisions"]["importSkillBundle"]>[1];
type DynamicConfigSkillBundleStorage = ConstructorParameters<typeof DynamicConfigService>[2];

function makeStores(overrides: DynamicConfigStoreOverrides = {}): DynamicConfigStores {
  return {
    skills: {
      async listSkills() { return []; },
      async disableSkill() { return null; },
      async getSkillOwnerTenantId() { return null; },
      async setSkillPublished() { return null; },
      ...overrides.skills
    },
    skillRevisions: {
      async listSkillRevisions() { return []; },
      async getSkillRevision() { return null; },
      async activateSkillRevision() { return null; },
      async listAllSkillRevisions() { return []; },
      async listActiveRuntimeSkillReferences() { return []; },
      async deleteSkillRevision() { return null; },
      async listAcceptedSubmissionRevisions() { return []; },
      async importSkillBundle() {
        throw new Error("importSkillBundle should not be called");
      },
      ...overrides.skillRevisions
    },
    mcpServers: {
      async listMcpServers() { return []; },
      async getVisibleMcpServer() { return null; },
      ...overrides.mcpServers
    },
    tenantSettings: {
      async get() { return null; },
      async upsert() { throw new Error("upsert should not be called"); },
      ...overrides.tenantSettings
    },
    ...(overrides.storageGc ? { storageGc: overrides.storageGc as DynamicConfigStores["storageGc"] } : {})
  };
}

test("session config reads persisted selections and fails closed when that read fails", async () => {
  let calls = 0;
  let fail = false;
  const service = new DynamicConfigService(createTestConfig(), {
    ...makeStores(),
    sessions: { async getCapabilitySelection(tenantId, sessionId, userId) {
      expect([tenantId, sessionId, userId]).toEqual(["tenant", "session", "user"]);
      calls++;
      if (fail) throw new Error("capabilities unavailable");
      return { skillIds: [], connectorIds: [] };
    } }
  }, { storeBundle: async () => { throw new Error("unused"); }, deleteBundle: async () => {} }, makeManagedToolCatalog(), noIntegrationTools);
  service.getRuntimePolicy = async () => testRuntimePolicy;
  await service.compileRuntimeConfig("tenant", false);
  expect(calls).toBe(0);
  expect((await service.compileRuntimeConfig("tenant", false, { sessionId: "session", userId: "user" })).runtimePolicy.enabledMcpServers).toEqual([]);
  expect(calls).toBe(1);
  fail = true;
  await expect(service.compileRuntimeConfig("tenant", false, { sessionId: "session", userId: "user" })).rejects.toThrow("capabilities unavailable");
});

test("personal skills require a trusted standalone session audience", async () => {
  const personal: RuntimeSkillDefinition = {
    id: "personal-skill-1", name: "Private", description: null, instructions: "Private instructions",
    version: 1, hash: "release-1", revisionId: null, bundleHash: null, sourceType: "personal",
    bundleName: null, bundleStorageUri: null, validationStatus: "valid", reviewStatus: "approved",
    associatedToolIds: []
  };
  let personalUserId: string | null = "owner";
  const reads: string[] = [];
  const service = new DynamicConfigService(createTestConfig(), {
    ...makeStores(),
    sessions: {
      async getCapabilitySelection() { throw new Error("Legacy selection lookup must not run"); },
      async getRuntimeCapabilities() { return { selection: null, personalUserId, projectId: null, personalAuthority: true }; }
    },
    personalSkills: {
      async listRuntimeSkills(_tenantId, userId) { reads.push(userId); return [personal]; }
    }
  }, unusedSkillBundleStorage, makeManagedToolCatalog(), noIntegrationTools);
  service.getRuntimePolicy = async () => testRuntimePolicy;

  expect((await service.compileRuntimeConfig("tenant", false)).skills).toEqual([]);
  expect((await service.compilePersonalCatalog("tenant", false, "owner")).skills.map(s => s.id)).toEqual([personal.id]);
  expect((await service.compileRuntimeConfig("tenant", false, { sessionId: "s", userId: "owner" })).skills.map(s => s.id))
    .toEqual([personal.id]);
  personalUserId = null;
  expect((await service.compileRuntimeConfig("tenant", false, { sessionId: "s", userId: "owner" })).skills).toEqual([]);
  expect(reads).toEqual(["owner", "owner"]);
  const noAudience = new DynamicConfigService(createTestConfig(), {
    ...makeStores(), personalSkills: { async listRuntimeSkills() { return [personal]; } }
  }, unusedSkillBundleStorage, makeManagedToolCatalog(), noIntegrationTools);
  await expect(noAudience.compileRuntimeConfig("tenant", false, { sessionId: "s", userId: "owner" }))
    .rejects.toThrow("Session audience is unavailable");
});

test("project skills come only from the session's current project for an executing member", async () => {
  const projectSkill: RuntimeSkillDefinition = {
    id: "project-skill-1", name: "shared-notes", description: "Shared", instructions: "Project instructions",
    version: 2, hash: "release-2", revisionId: null, bundleHash: null, sourceType: "project",
    bundleName: null, bundleStorageUri: null, validationStatus: "valid", reviewStatus: "approved",
    associatedToolIds: []
  };
  let context: { selection: { skillIds: string[]; connectorIds: string[] } | null;
    personalUserId: string | null; projectId: string | null } = { selection: null, personalUserId: null, projectId: "project-a" };
  const reads: string[] = [];
  const service = new DynamicConfigService(createTestConfig(), {
    ...makeStores(),
    sessions: {
      async getCapabilitySelection() { throw new Error("Legacy selection lookup must not run"); },
      async getRuntimeCapabilities() { return { ...context, personalAuthority: false }; }
    },
    personalSkills: { async listRuntimeSkills() { throw new Error("Personal skills must not load in project chats"); } },
    projectSkills: { async listRuntimeSkills(_tenantId, projectId, userId, forExecution) {
      reads.push(JSON.stringify([projectId, userId, Boolean(forExecution)])); return [projectSkill];
    } }
  }, unusedSkillBundleStorage, makeManagedToolCatalog(), noIntegrationTools);
  service.getRuntimePolicy = async () => testRuntimePolicy;
  const session = { sessionId: "s", userId: "editor" };

  const active = await service.compileRuntimeConfig("tenant", false, session);
  expect(active.skills.map(s => [s.id, s.sourceType])).toEqual([["project-skill-1", "project"]]);
  expect(active.skills[0]?.associatedToolIds).toEqual([]);
  expect((await service.compileProjectCatalog("tenant", false, "project-a", "owner")).skills.map(s => s.id)).toEqual(["project-skill-1"]);
  expect((await service.compileRuntimeConfig("tenant", false)).skills).toEqual([]);
  context = { ...context, selection: { skillIds: [], connectorIds: [] } };
  expect((await service.compileRuntimeConfig("tenant", false, session)).skills).toEqual([]);
  context = { selection: null, personalUserId: null, projectId: null };
  expect((await service.compileRuntimeConfig("tenant", false, session)).skills).toEqual([]);
  expect(reads.map(value => JSON.parse(value))).toEqual([
    ["project-a", "editor", true], ["project-a", "owner", false], ["project-a", "editor", true]
  ]);
  const noAudience = new DynamicConfigService(createTestConfig(), {
    ...makeStores(), projectSkills: { async listRuntimeSkills() { return [projectSkill]; } }
  }, unusedSkillBundleStorage, makeManagedToolCatalog(), noIntegrationTools);
  await expect(noAudience.compileRuntimeConfig("tenant", false, session)).rejects.toThrow("Session audience is unavailable");
});

function makeImportedSkillBundle(
  input: ImportSkillBundleInput,
  revisionNumber: number,
  bundleStorageUri: string | null
): ImportedSkillBundleRecord {
  const createdAt = new Date().toISOString();
  return {
    skill: {
      skillId: input.skillId,
      skillName: input.skillName,
      description: input.description,
      instructions: input.instructions,
      version: 0,
      contentHash: input.bundleHash,
      enabled: false,
      isPublished: false,
      createdBy: input.createdBy,
      createdAt,
      updatedAt: createdAt,
      activeRevisionId: null,
      activeSourceType: null,
      activeBundleName: null,
      activeBundleStorageUri: null,
      activeBundleHash: null,
      activeValidationStatus: null,
      activeReviewStatus: null,
      isInherited: false
    },
    revision: {
      skillRevisionId: revisionNumber,
      skillId: input.skillId,
      revisionNumber,
      sourceType: input.sourceType,
      sourceLabel: input.sourceLabel,
      bundleName: input.bundleName,
      bundleStorageUri,
      bundleHash: input.bundleHash,
      validationStatus: input.validationStatus,
      validationMessages: input.validationMessages,
      reviewStatus: "pending_review",
      reviewNotes: null,
      metadata: input.metadata,
      createdBy: input.createdBy,
      createdAt,
      reviewedBy: null,
      reviewedAt: null,
      activatedAt: null
    }
  };
}

const unusedSkillBundleStorage: DynamicConfigSkillBundleStorage = {
  async storeBundle() {
    throw new Error("storeBundle should not be called");
  },
  async deleteBundle() {
    throw new Error("deleteBundle should not be called");
  }
};

test("parseGitHubSkillSource supports tree URLs and validates subdirectories", () => {
  const parsed = parseGitHubSkillSource({
    githubUrl: "https://github.com/example-org/skills/tree/main/pdf-processing",
    subdirectory: "pdf-processing"
  });

  expect(parsed.owner).toBe("example-org");
  expect(parsed.repo).toBe("skills");
  expect(parsed.ref).toBe("main");
  expect(parsed.subdirectory).toBe("pdf-processing");

  expect(() =>
          parseGitHubSkillSource({
            githubUrl: "https://github.com/example-org/skills",
            subdirectory: "../escape"
          })).toThrow(/subdirectory/);

  expect(() =>
          parseGitHubSkillSource({
            githubUrl: "https://github.com/example-org/skills/blob/main/SKILL.md"
          })).toThrow(/repository root or tree path/);

  expect(() =>
          parseGitHubSkillSource({
            githubUrl: "https://github.com/example-org/skills/tree"
          })).toThrow(/include a ref/);
});

test("DynamicConfigService imports a public GitHub skill bundle", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cogniplane-dynamic-config-github-"));
  onTestFinished(async () => {
        await rm(root, { recursive: true, force: true });
      });

  const storage = new LocalSkillBundleStorage(path.join(root, "cache"));
  const archive = new JSZip();
  archive.file(
    "example-org-skills-main/skills/pdf-processing/SKILL.md",
    "---\nname: pdf-processing\ndescription: Process PDFs from GitHub\n---\nUse the bundle.\n"
  );
  // The service does not promote a multi-file bundle, with a companion script,
  // to inline storage. This test checks bundle persistence.
  archive.file(
    "example-org-skills-main/skills/pdf-processing/scripts/extract.py",
    "print('extract')\n"
  );
  const archiveBuffer = await archive.generateAsync({ type: "nodebuffer" });

  const capturedImports: CapturedImport[] = [];
  const service = new DynamicConfigService(
    createTestConfig({ SKILL_BUNDLE_STORAGE_ROOT: path.join(root, "cache") }),
    makeStores({
      skillRevisions: {
        async importSkillBundle(_tenantId, input) {
          const { storageUri } = await input.storeBundle();
          capturedImports.push({
            skillId: input.skillId,
            sourceType: input.sourceType,
            bundleStorageUri: storageUri
          });
          return makeImportedSkillBundle(input, 1, storageUri);
        }
      }
    }),
    storage,
    makeManagedToolCatalog(),
    noIntegrationTools, (async (url: string | URL) => {
      const value = url.toString();
      if (value.includes("/repos/example-org/skills") && !value.includes("zipball")) {
        return new Response(JSON.stringify({ default_branch: "main" }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }

      if (value.includes("/zipball/main")) {
        return new Response(new Uint8Array(archiveBuffer), {
          status: 200,
          headers: { "Content-Type": "application/zip" }
        });
      }

      throw new Error(`Unexpected fetch URL: ${value}`);
    }) as typeof undiciFetch
  );

  const imported = await service.importSkillBundleFromGithub("test-tenant", {
    githubUrl: "https://github.com/example-org/skills",
    subdirectory: "skills/pdf-processing",
    actorUserId: "admin-user"
  });

  expect(imported.skill.skillId).toBe("pdf-processing");
  expect(imported.revision.sourceType).toBe("github");
  expect(capturedImports.length).toBe(1);
  expect(capturedImports[0]?.skillId).toBe("pdf-processing");
  expect(capturedImports[0]?.sourceType).toBe("github");
  expect(typeof capturedImports[0]?.bundleStorageUri).toBe("string");
});

test("DynamicConfigService rejects oversized zip uploads before extraction", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cogniplane-dynamic-config-zip-limit-"));
  onTestFinished(async () => {
        await rm(root, { recursive: true, force: true });
      });

  const service = new DynamicConfigService(
    createTestConfig({
      SKILL_BUNDLE_STORAGE_ROOT: path.join(root, "cache"),
      ARTIFACT_MAX_UPLOAD_BYTES: 8
    }),
    makeStores(),
    new LocalSkillBundleStorage(path.join(root, "cache")),
    makeManagedToolCatalog(),
    noIntegrationTools
  );

  await expect(service.importSkillBundleFromZip("test-tenant", {
        archiveBuffer: Buffer.alloc(9),
        originalFileName: "too-large.zip",
        actorUserId: "admin-user"
      })).rejects.toThrow(/maximum allowed size/);
});

test("DynamicConfigService imports zip bundles from nested archive wrappers", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cogniplane-dynamic-config-zip-wrapper-"));
  onTestFinished(async () => {
        await rm(root, { recursive: true, force: true });
      });

  const archive = new JSZip();
  archive.file(
    "__MACOSX/._ignored",
    "ignored"
  );
  archive.file(
    "downloads/export/pdf-processing/SKILL.md",
    "---\nname: pdf-processing\ndescription: Wrapped zip import\n---\nUse the bundle.\n"
  );
  // The service does not promote a multi-file bundle to inline storage. This
  // test checks bundle persistence through nested archive wrappers.
  archive.file(
    "downloads/export/pdf-processing/scripts/extract.py",
    "print('extract')\n"
  );
  const archiveBuffer = await archive.generateAsync({ type: "nodebuffer" });

  const capturedImports: CapturedImport[] = [];
  const service = new DynamicConfigService(
    createTestConfig({ SKILL_BUNDLE_STORAGE_ROOT: path.join(root, "cache") }),
    makeStores({
      skillRevisions: {
        async importSkillBundle(_tenantId, input) {
          const { storageUri } = await input.storeBundle();
          capturedImports.push({
            skillId: input.skillId,
            sourceType: input.sourceType,
            bundleStorageUri: storageUri
          });
          return makeImportedSkillBundle(input, 1, storageUri);
        }
      }
    }),
    new LocalSkillBundleStorage(path.join(root, "cache")),
    makeManagedToolCatalog(),
    noIntegrationTools
  );

  const imported = await service.importSkillBundleFromZip("test-tenant", {
    archiveBuffer,
    originalFileName: "wrapped.zip",
    actorUserId: "admin-user"
  });

  expect(imported.skill.skillId).toBe("pdf-processing");
  expect(capturedImports.length).toBe(1);
  // Bundle paths are tenant-scoped: <root>/cache/<tenantId>/<bundleName>/...
  expect(capturedImports[0]!.bundleStorageUri).toMatch(/^file:\/\/.*\/cache\/[^/]+\/pdf-processing\//);
});

test("DynamicConfigService rejects inline edits of inherited (system) skills from a tenant", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cogniplane-dynamic-config-inherited-"));
  onTestFinished(async () => {
        await rm(root, { recursive: true, force: true });
      });

  const service = new DynamicConfigService(
    createTestConfig({ SKILL_BUNDLE_STORAGE_ROOT: path.join(root, "cache") }),
    makeStores({
      skills: {
        async getSkillOwnerTenantId() {
          return "system";
        }
      }
    }),
    new LocalSkillBundleStorage(path.join(root, "cache")),
    makeManagedToolCatalog(),
    noIntegrationTools
  );

  await expect(service.importSkillBundleFromInline("acme-tenant", {
        skillId: "write-artifact",
        skillName: "Write Artifact",
        description: "Inherited skill",
        instructions: "# Updated\n",
        actorUserId: "admin-user"
      })).rejects.toThrow(/system-provided skill and cannot be edited/);
});

test("DynamicConfigService allows inline edits when the tenant owns the skill", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cogniplane-dynamic-config-tenant-edit-"));
  onTestFinished(async () => {
        await rm(root, { recursive: true, force: true });
      });

  let importCalled = false;
  const service = new DynamicConfigService(
    createTestConfig({ SKILL_BUNDLE_STORAGE_ROOT: path.join(root, "cache") }),
    makeStores({
      skillRevisions: {
        async importSkillBundle(_tenantId, input) {
          importCalled = true;
          const { storageUri } = await input.storeBundle();
          return makeImportedSkillBundle(input, 2, storageUri);
        }
      },
      skills: {
        async getSkillOwnerTenantId(tenantId) {
          return tenantId;
        }
      }
    }),
    new LocalSkillBundleStorage(path.join(root, "cache")),
    makeManagedToolCatalog(),
    noIntegrationTools
  );

  await service.importSkillBundleFromInline("acme-tenant", {
    skillId: "tenant-owned-skill",
    skillName: "Tenant Owned",
    description: "Tenant-owned skill",
    instructions: "# Body\n",
    actorUserId: "admin-user"
  });

  expect(importCalled).toBe(true);
});

test("DynamicConfigService cleans up inactive skill revisions after the retention window", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cogniplane-dynamic-config-cleanup-"));
  onTestFinished(async () => {
        await rm(root, { recursive: true, force: true });
      });

  const deletedRevisions: number[] = [];
  const deletedBundles: string[] = [];
  const service = new DynamicConfigService(
    createTestConfig({
      SKILL_BUNDLE_STORAGE_ROOT: path.join(root, "cache"),
      SKILL_BUNDLE_RETENTION_DAYS: 30
    }),
    makeStores({
      skills: {
        async listSkills() {
          return [
            {
              skillId: "pdf-processing",
              skillName: "PDF Processing",
              description: "Bundle",
              instructions: "Use the bundle.",
              version: 2,
              contentHash: "hash-active",
              enabled: true,
              isPublished: true,
              createdBy: "admin-user",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              activeRevisionId: 2,
              activeSourceType: "github",
              activeBundleName: "pdf-processing",
              activeBundleStorageUri: `file://${path.join(root, "cache", "pdf-processing", "hash-active")}`,
              activeBundleHash: "hash-active",
              activeValidationStatus: "validated",
              activeReviewStatus: "active",
              isInherited: false
            }
          ];
        }
      },
      skillRevisions: {
        async listSkillRevisions() { return []; },
        async getSkillRevision() { return null; },
        async activateSkillRevision() { return null; },
        async listAllSkillRevisions() {
          return [
            {
              skillRevisionId: 2,
              skillId: "pdf-processing",
              revisionNumber: 2,
              sourceType: "github",
              sourceLabel: "repo@main",
              bundleName: "pdf-processing",
              bundleStorageUri: `file://${path.join(root, "cache", "pdf-processing", "hash-active")}`,
              bundleHash: "hash-active",
              validationStatus: "validated",
              validationMessages: [],
              reviewStatus: "active",
              reviewNotes: null,
              metadata: {},
              createdBy: "admin-user",
              createdAt: new Date().toISOString(),
              reviewedBy: "admin-user",
              reviewedAt: new Date().toISOString(),
              activatedAt: new Date().toISOString()
            },
            {
              skillRevisionId: 1,
              skillId: "pdf-processing",
              revisionNumber: 1,
              sourceType: "github",
              sourceLabel: "repo@old",
              bundleName: "pdf-processing",
              bundleStorageUri: `file://${path.join(root, "cache", "pdf-processing", "hash-old")}`,
              bundleHash: "hash-old",
              validationStatus: "validated",
              validationMessages: [],
              reviewStatus: "approved",
              reviewNotes: null,
              metadata: {},
              createdBy: "admin-user",
              createdAt: new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString(),
              reviewedBy: "admin-user",
              reviewedAt: new Date().toISOString(),
              activatedAt: new Date().toISOString()
            }
          ];
        },
        async listActiveRuntimeSkillReferences(_tenantId: string) {
          return [];
        },
        async deleteSkillRevision(_tenantId: string, skillId: string, skillRevisionId: number) {
          deletedRevisions.push(skillRevisionId);
          return {
            skillRevisionId,
            skillId,
            revisionNumber: 1,
            sourceType: "github",
            sourceLabel: "repo@old",
            bundleName: "pdf-processing",
            bundleStorageUri: `file://${path.join(root, "cache", "pdf-processing", "hash-old")}`,
            bundleHash: "hash-old",
            validationStatus: "validated",
            validationMessages: [],
            reviewStatus: "approved",
            reviewNotes: null,
            metadata: {},
            createdBy: "admin-user",
            createdAt: new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString(),
            reviewedBy: "admin-user",
            reviewedAt: new Date().toISOString(),
            activatedAt: new Date().toISOString()
          };
        },
        async importSkillBundle() {
          throw new Error("importSkillBundle should not be called");
        }
      },
      // The queue the delete wrote: the cleanup deletes the bundle through it.
      storageGc: {
        async retryTenantSkillBundles() { return new Map(); },
        async collectSkillBundle(row: { storageUri: string }) {
          deletedBundles.push(row.storageUri);
          return "deleted" as const;
        }
      }
    }),
    {
      async storeBundle() {
        throw new Error("storeBundle should not be called");
      },
      async deleteBundle() {
        throw new Error("cleanup deletes bundles through the storage queue");
      }
    },
    makeManagedToolCatalog(),
    noIntegrationTools
  );

  const report = await service.cleanupInactiveSkillRevisions("test-tenant", {});

  expect(deletedRevisions).toEqual([1]);
  expect(deletedBundles).toEqual([`file://${path.join(root, "cache", "pdf-processing", "hash-old")}`]);
  expect(report.deletedRevisionIds).toEqual([1]);
  expect(report.keptRevisionDecisions.some((decision) => decision.skillRevisionId === 2)).toBeTruthy();
});

test("DynamicConfigService rejects unknown tenant tool IDs before persisting settings", async () => {
  let upsertCalls = 0;
  const service = new DynamicConfigService(
    createTestConfig(),
    makeStores({
      mcpServers: {
        async listMcpServers() {
          return [
            {
              serverId: "trusted-echo",
              serverName: "Trusted echo",
              description: null,
              transportKind: "http" as const,
              mode: "proxy" as const,
              routePath: "/mcp/trusted-echo",
              upstreamUrl: "https://example.com/mcp",
              upstreamAuthType: "none" as const,
              upstreamAuthName: null,
              upstreamAuthConfigured: false,
              credentialScope: "organization" as const,
              credentialBindingId: "binding-trusted-echo",
              version: 1,
              configHash: "hash-trusted-echo",
              enabled: true,
              isPublished: true,
              createdBy: "admin-user",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            }
          ];
        }
      },
      tenantSettings: {
        async upsert() {
          upsertCalls += 1;
          throw new Error("upsert should not be called");
        }
      }
    }),
    unusedSkillBundleStorage,
    makeManagedToolCatalog(),
    noIntegrationTools
  );

  await expect(() => service.updateTenantSettings("tenant-1", {
        enabledToolIds: ["managed-session-context", "write_artfact"],
        enabledMcpServerIds: ["managed-session-context"]
      })).rejects.toThrow(/Unknown enabled tool IDs: write_artfact\./);
  expect(upsertCalls).toBe(0);
});

test("DynamicConfigService rejects unknown tenant MCP server IDs before persisting settings", async () => {
  let upsertCalls = 0;
  const service = new DynamicConfigService(
    createTestConfig(),
    makeStores({
      mcpServers: {
        async listMcpServers() {
          return [
            {
              serverId: "trusted-echo",
              serverName: "Trusted echo",
              description: null,
              transportKind: "http" as const,
              mode: "proxy" as const,
              routePath: "/mcp/trusted-echo",
              upstreamUrl: "https://example.com/mcp",
              upstreamAuthType: "none" as const,
              upstreamAuthName: null,
              upstreamAuthConfigured: false,
              credentialScope: "organization" as const,
              credentialBindingId: "binding-trusted-echo",
              version: 1,
              configHash: "hash-trusted-echo",
              enabled: true,
              isPublished: true,
              createdBy: "admin-user",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            }
          ];
        }
      },
      tenantSettings: {
        async upsert() {
          upsertCalls += 1;
          throw new Error("upsert should not be called");
        }
      }
    }),
    unusedSkillBundleStorage,
    makeManagedToolCatalog(),
    noIntegrationTools
  );

  await expect(() => service.updateTenantSettings("tenant-1", {
        enabledToolIds: ["managed-session-context", "write_artifact"],
        enabledMcpServerIds: ["trusted-ecoh"]
      })).rejects.toThrow(/Unknown enabled MCP server IDs: trusted-ecoh\./);
  expect(upsertCalls).toBe(0);
});

function makeTenantSettingsRecord(enabledToolIds: string[]): TenantSettingsRecord {
  return {
    ...buildDefaultTenantSettingsInput(),
    tenantId: "tenant-1",
    enabledToolIds,
    version: 1,
    configHash: "hash-settings",
    updatedAt: new Date().toISOString()
  };
}

function mcpServer(serverId: string, credentialScope: "personal" | "organization"): AdminMcpServerRecord {
  return {
    serverId, ownerTenantId: "tenant", serverName: serverId, description: null, transportKind: "http", mode: "proxy",
    routePath: `/mcp/${serverId}`, upstreamUrl: "https://example.test/mcp", upstreamAuthType: "bearer",
    upstreamAuthName: null, upstreamAuthConfigured: false, credentialScope, credentialBindingId: "binding-1",
    version: 1, configHash: `hash-${serverId}`, enabled: true, isPublished: true, createdBy: "admin", createdAt: "", updatedAt: ""
  };
}

test("session config starts policy, MCP and integration reads together before checking credentials", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const allowed = mcpServer("docs", "personal");
  const getPolicy = vi.fn(async () => {
    await gate;
    return { ...testRuntimePolicy, enabledMcpServers: [allowed.serverId] };
  });
  const listMcpServers = vi.fn(async () => { await gate; return [allowed, mcpServer("blocked", "personal")]; });
  const resolveSessionIntegrations = vi.fn(async () => { await gate; return { toolIds: [], accounts: {} }; });
  const listStatuses = vi.fn(async () => new Map());
  const service = new DynamicConfigService(createTestConfig(), {
    ...makeStores({ mcpServers: { listMcpServers } }),
    sessions: {
      async getCapabilitySelection() { throw new Error("Unexpected legacy lookup"); },
      async getRuntimeCapabilities() {
        return { selection: null, personalUserId: "member", projectId: null, personalAuthority: true };
      }
    },
    memberMcpCredentials: { listStatuses, async getRuntimeCredential() { throw new Error("unused"); } }
  }, unusedSkillBundleStorage, makeManagedToolCatalog(), { resolveSessionIntegrations });
  service.getRuntimePolicy = getPolicy;

  const pending = service.compileRuntimeConfig("tenant", true, { sessionId: "s", userId: "member" });
  try {
    await new Promise((resolve) => setImmediate(resolve));
    expect(getPolicy).toHaveBeenCalledWith("tenant");
    expect(listMcpServers).toHaveBeenCalledWith("tenant", false, true);
    expect(resolveSessionIntegrations).toHaveBeenCalledWith("tenant", "member", { personalConnections: true });
    expect(listStatuses).not.toHaveBeenCalled();
  } finally {
    release();
  }
  await pending;
  expect(listMcpServers).toHaveBeenCalledOnce();
  expect(listStatuses).toHaveBeenCalledExactlyOnceWith("tenant", "member", [allowed]);
});

test("compileRuntimeConfig takes integration tools from the toggles, not tenant settings", async () => {
  const resolved: Array<[string, string]> = [];
  const service = new DynamicConfigService(
    createTestConfig(),
    makeStores({
      tenantSettings: {
        async get() { return makeTenantSettingsRecord(["write_artifact", "github_write_file"]); }
      }
    }),
    unusedSkillBundleStorage,
    makeManagedToolCatalog(),
    {
      async resolveSessionIntegrations(tenantId, userId) {
        resolved.push([tenantId, userId]);
        return { toolIds: ["github_read_file"], accounts: { github: "12345" } };
      }
    }
  );

  // No session means no user connection to check: no integration tools.
  const catalog = await service.compileRuntimeConfig("tenant-1", false);
  expect(catalog.runtimePolicy.enabledToolIds).toEqual(["write_artifact"]);
  expect(resolved).toEqual([]);

  // A stored integration tool ID grants nothing; the toggles add read only.
  const session = await service.compileRuntimeConfig("tenant-1", false, { sessionId: "session-1", userId: "user-1" });
  expect(session.runtimePolicy.enabledToolIds).toEqual(["write_artifact", "github_read_file"]);
  expect(resolved).toEqual([["tenant-1", "user-1"]]);
  // The executing session records the connected account; the catalog does not.
  expect(session.sources.integrationAccounts).toEqual({ github: "12345" });
  expect(catalog.sources.integrationAccounts).toBeUndefined();
});

test("DynamicConfigService rejects new integration tool IDs but keeps stored ones", async () => {
  const upserts: TenantSettingsInput[] = [];
  const service = new DynamicConfigService(
    createTestConfig(),
    makeStores({
      tenantSettings: {
        async get() { return makeTenantSettingsRecord(["write_artifact", "github_write_file"]); },
        async upsert(_tenantId, input) {
          upserts.push(input);
          return makeTenantSettingsRecord(input.enabledToolIds ?? []);
        }
      }
    }),
    unusedSkillBundleStorage,
    makeManagedToolCatalog(),
    noIntegrationTools
  );

  await expect(() => service.updateTenantSettings("tenant-1", {
    enabledToolIds: ["write_artifact", "github_write_file", "notion_create_page"]
  })).rejects.toThrow(/owned by an integration cannot be enabled in tenant settings: notion_create_page\./);
  expect(upserts).toEqual([]);

  // The admin form sends the stored list back; saving it still works.
  await service.updateTenantSettings("tenant-1", { enabledToolIds: ["write_artifact", "github_write_file"] });
  expect(upserts).toHaveLength(1);
});

test("resolves only the acting member's current personal MCP credential", async () => {
  const server: AdminMcpServerRecord = {
    serverId: "docs", ownerTenantId: "tenant", serverName: "Docs", description: null,
    transportKind: "http", mode: "proxy", routePath: "/mcp/docs", upstreamUrl: "https://example.test/mcp",
    upstreamAuthType: "bearer", upstreamAuthName: null, upstreamAuthConfigured: false,
    credentialScope: "personal", credentialBindingId: "binding-1", version: 1, configHash: "hash-1",
    enabled: true, isPublished: true, createdBy: "admin", createdAt: "", updatedAt: ""
  };
  const secrets = new Map([["alice", "alice-secret"], ["bob", "bob-secret"]]);
  const members = new Set(["alice", "bob"]);
  let allow = true;
  const service = new DynamicConfigService(createTestConfig(), {
    ...makeStores({
      mcpServers: {
        // The gateway reads only the target row on each request.
        listMcpServers: async () => { throw new Error("unexpected full server list read"); },
        getVisibleMcpServer: async () => ({ ...server, upstreamAuth: null })
      }
    }),
    tenantMembers: {
      getActiveRole: async (_tenant, user) => members.has(user) ? "member" : null,
      isUserBetaTester: async () => false
    },
    memberMcpCredentials: {
      listStatuses: async (_tenant, _user, servers) => new Map(servers.map(item => [item.serverId,
        { status: "not_connected" as const, credentialVersion: 0, accountLabel: null }])),
      getRuntimeCredential: async (_tenant, user) => {
        const secret = secrets.get(user);
        return secret ? { auth: { type: "bearer", secret }, version: 1 } : null;
      }
    }
  }, { storeBundle: async () => { throw new Error("unused"); }, deleteBundle: async () => {} }, makeManagedToolCatalog(), noIntegrationTools);
  service.getRuntimePolicy = async () => ({ ...testRuntimePolicy, enabledMcpServers: allow ? ["docs"] : [] });
  expect((await service.getMcpServerForUser("tenant", "docs", "alice")).upstreamAuth).toEqual({ type: "bearer", secret: "alice-secret" });
  expect((await service.getMcpServerForUser("tenant", "docs", "bob")).upstreamAuth).toEqual({ type: "bearer", secret: "bob-secret" });
  secrets.delete("bob");
  await expect(service.getMcpServerForUser("tenant", "docs", "bob")).rejects.toThrow("unavailable");
  members.delete("alice");
  await expect(service.getMcpServerForUser("tenant", "docs", "alice")).rejects.toThrow("Unknown MCP server");
  members.add("alice");
  allow = false;
  await expect(service.getMcpServerForUser("tenant", "docs", "alice")).rejects.toThrow("Unknown MCP server");
  allow = true;
  server.isPublished = false;
  await expect(service.getMcpServerForUser("tenant", "docs", "alice")).rejects.toThrow("Unknown MCP server");
  server.isPublished = true;
  server.enabled = false;
  await expect(service.getMcpServerForUser("tenant", "docs", "alice")).rejects.toThrow("Unknown MCP server");
});

// GHSA-v366-9wpc-xrm7: a project session gets no personal authority. Tenant and
// project authority stay; the member's own chat keeps everything.
test("a project session compiles without memories, own chats, personal connections or personal credentials", async () => {
  let personalAuthority = true;
  const credentialReads: string[] = [];
  const integrationReads: unknown[] = [];
  const listMcpServers = vi.fn(async () => [mcpServer("docs", "personal"), mcpServer("org-docs", "organization")]);
  const service = new DynamicConfigService(createTestConfig(), {
    ...makeStores({ mcpServers: { listMcpServers } }),
    sessions: {
      async getCapabilitySelection() { throw new Error("Legacy selection lookup must not run"); },
      async getRuntimeCapabilities() {
        return { selection: null, personalUserId: null, projectId: personalAuthority ? null : "project-1", personalAuthority };
      }
    },
    memberMcpCredentials: {
      async listStatuses(_tenant, userId, servers) {
        credentialReads.push(userId);
        return new Map(servers.map((item) => [item.serverId,
          { status: "connected" as const, credentialVersion: 3, accountLabel: null }]));
      },
      async getRuntimeCredential() { throw new Error("unused"); }
    }
  }, unusedSkillBundleStorage, makeManagedToolCatalog(), {
    async resolveSessionIntegrations(_tenantId, _userId, options): Promise<{ toolIds: string[]; accounts: Record<string, string> }> {
      integrationReads.push(options);
      return options?.personalConnections === false
        ? { toolIds: [], accounts: {} } : { toolIds: ["github_read_file"], accounts: { github: "gh-1" } };
    }
  });
  service.getRuntimePolicy = async () => ({ ...testRuntimePolicy,
    enabledToolIds: ["write_artifact", "memory_search", "memory_save", "memory_delete", "read_skill_corpus"],
    enabledMcpServers: ["docs", "org-docs"] });
  const session = { sessionId: "s", userId: "member" };

  const own = await service.compileRuntimeConfig("tenant", false, session);
  expect(listMcpServers).toHaveBeenCalledExactlyOnceWith("tenant", false, false);
  expect(own.runtimePolicy.enabledToolIds).toEqual(["write_artifact", "memory_search", "memory_save",
    "memory_delete", "read_skill_corpus", "github_read_file"]);
  expect(own.runtimePolicy.enabledMcpServers).toEqual(["docs", "org-docs"]);
  expect(own.sources.mcpServers.find((source) => source.id === "docs")).toMatchObject({ credentialVersion: 3 });
  expect(credentialReads).toEqual(["member"]);

  personalAuthority = false;
  const project = await service.compileRuntimeConfig("tenant", false, session);
  expect(listMcpServers).toHaveBeenCalledTimes(2);
  expect(project.runtimePolicy.enabledToolIds).toEqual(["write_artifact"]);
  expect(project.runtimePolicy.enabledMcpServers).toEqual(["org-docs"]);
  expect(project.sources.integrationAccounts).toBeUndefined();
  expect(project.hash).not.toBe(own.hash);
  // No member credential is read for a project session.
  expect(credentialReads).toEqual(["member"]);
  expect(integrationReads).toEqual([{ personalConnections: true }, { personalConnections: false }]);

  // The project catalog offers no personal-scope connection either.
  expect((await service.compileProjectCatalog("tenant", false, "project-1", "member")).mcpServers.map((server) => server.id))
    .toEqual(["org-docs"]);
});
