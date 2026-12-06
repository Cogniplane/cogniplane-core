import { test, expect, vi } from "vitest";

import multipart from "@fastify/multipart";
import Fastify, { type FastifyInstance } from "fastify";
import JSZip from "jszip";

import { registerAdminRoutes, type AdminRouteFeatures } from "../admin.js";
import { handleAppError } from "../../app.js";
import type { Pool } from "../../lib/db.js";
import { AdminConfigError } from "../../services/admin-config-error.js";
import type { DynamicConfigService } from "../../services/dynamic-config-service.js";
import type { McpAdminService } from "../../services/mcp/mcp-admin-service.js";
import { TenantSettingsConflictError } from "../../services/tenant-settings-store.js";
import type { RuntimeManifest } from "../../domain/runtime-manifest.js";
import type {
  TenantSettingsInput,
  TenantSettingsRecord
} from "../../services/tenant-settings-store.js";
import { FakeDatabase } from "../../test-helpers/fake-database.js";
import { InMemoryAuditEventStore } from "../../test-helpers/in-memory-audit-events.js";
import type { AuditEventInput } from "../../services/audit-event-store.js";
import { createTestConfig } from "../../test-helpers/test-config.js";
import { devDataRoutes } from "../../test-helpers/data-routes.js";
import type { AdminMcpServerRecord } from "../../services/admin-config-records.js";

function createMarketplaceStore(): AdminRouteStores["skillMarketplace"] {
  return {
    async getCatalog() {
      return {
        status: "ready" as const,
        sourceUrl: "https://raw.githubusercontent.com/example-org/agent-skills-marketplace/main/marketplace.json",
        title: "Reviewed Agent Skills",
        description: "Curated onboarding skills.",
        repositoryUrl: "https://github.com/example-org/agent-skills-marketplace",
        fetchedAt: new Date().toISOString(),
        error: null,
        skills: [
          {
            slug: "meeting-brief",
            name: "Meeting Brief",
            description: "Turn raw meeting notes into actions and risks.",
            repositoryUrl: "https://github.com/example-org/agent-skills-marketplace",
            ref: "0123456789abcdef",
            subdirectory: "skills/meeting-brief",
            publisher: "example-org",
            reviewStatus: "reviewed" as const,
            tags: ["onboarding", "knowledge-work"],
            recommended: true,
            skillVersion: "1.0.0",
            lastReviewedAt: "2026-03-28T00:00:00.000Z",
            sourceUrl:
              "https://github.com/example-org/agent-skills-marketplace/tree/0123456789abcdef/skills/meeting-brief"
          }
        ]
      };
    }
  };
}

function createSkillBundleStorage(): AdminRouteStores["skillBundleStorage"] {
  return {
    async materializeBundle() {
      throw new Error("Unexpected skill bundle materialization");
    }
  };
}

// The tests of this file give one flat set of fakes. The helper below gives
// each feature the entries that it owns.
type AdminRouteStores = AdminRouteFeatures["skills"] &
  AdminRouteFeatures["users"] &
  AdminRouteFeatures["runtime"] &
  Omit<AdminRouteFeatures["tenantSettings"], "listCustomModels"> &
  AdminRouteFeatures["models"] &
  AdminRouteFeatures["policy"] &
  AdminRouteFeatures["integrations"] &
  AdminRouteFeatures["mcpServers"] &
  Pick<AdminRouteFeatures, "personAccess" | "modelSpending">;

type RequiredAdminTestRouteStore =
  | "dynamicConfig"
  | "skillMarketplace"
  | "skillBundleStorage"
  | "auditEvents"
  | "runtimeSessions"
  | "deepAgentsAdapter"
  | "tenantMembers";

type AdminTestRouteStores = Pick<AdminRouteStores, RequiredAdminTestRouteStore> &
  Partial<Omit<AdminRouteStores, RequiredAdminTestRouteStore>>;

async function registerTestAdminRoutes(
  app: FastifyInstance,
  stores: AdminTestRouteStores
): Promise<void> {
  const flat: AdminRouteStores = {
    integrationDescriptors: { get: () => null },
    dataRoutes: devDataRoutes(),
    config: createTestConfig({}),
    managedToolCatalog: {
      listTenantConfigurable() {
        return [];
      }
    },
    runtimeAdapter: {
      async invalidateTenantRuntimes() {
        return [];
      }
    },
    customModels: {
      async list() {
        return [];
      },
      async create() {
        throw new Error("Unexpected custom model creation");
      },
      async delete() {
        return false;
      }
    },
    async providerKeySources() {
      return {
        anthropic: "none",
        openai: "none",
        google: "none",
        openrouter: "none",
        zai: "none"
      };
    },
    async fetchOpenRouterCatalog() {
      return [];
    },
    policyRules: {
      async list() {
        return [];
      },
      async listForLint() {
        return [];
      },
      async create() {
        throw new Error("Unexpected policy rule creation");
      },
      async update() {
        throw new Error("Unexpected policy rule update");
      },
      async delete() {
        return null;
      },
      async reorder() {
        return [];
      }
    },
    policyDecisions: {
      async get() {
        return null;
      },
      async list() {
        throw new Error("Unexpected policy decision listing");
      },
      async summarizeMonitor() {
        throw new Error("Unexpected policy monitor summary");
      }
    },
    policyService: {
      async evaluate() {
        throw new Error("Unexpected policy evaluation");
      },
      async invalidate() {}
    },
    integrationRegistry: {
      async getIntegrationsForAdmin() {
        return [];
      },
      async isReadyToEnable() {
        return true;
      }
    },
    integrationStates: {
      async get() {
        return null;
      },
      async applyChanges() {
        throw new Error("Unexpected integration state update");
      },
      async clearConfig() {
        throw new Error("Unexpected integration config clear");
      }
    },
    // The fake of the tests serves the settings and the MCP administration.
    mcpAdmin: stores.dynamicConfig as unknown as AdminRouteStores["mcpAdmin"],
    ...stores
  };
  await registerAdminRoutes(app, {
    history: { list: vi.fn(), detail: vi.fn() },
    artifacts: { artifacts: { listForAdmin: vi.fn() } },
    skills: flat,
    users: flat,
    personAccess: flat.personAccess,
    modelSpending: flat.modelSpending,
    runtime: flat,
    tenantSettings: {
      ...flat,
      listCustomModels: async (tenantId) =>
        (await flat.customModels.list(tenantId)).map((record) => ({
          id: record.modelId,
          provider: record.provider,
          supportedEfforts: []
        }))
    },
    models: flat,
    policy: flat,
    integrations: flat,
    mcpServers: flat
  });
}

type AdminDynamicConfig = AdminRouteStores["dynamicConfig"] & AdminRouteStores["mcpAdmin"];

class InMemoryAdminConfig implements AdminDynamicConfig {
  // Receives the audit events that the real service writes inside the change
  // transaction. Routes must not write these events to the route audit store.
  constructor(readonly transactionAudits?: InMemoryAuditEventStore) {}

  skills: Array<{
    skillId: string;
    skillName: string;
    description: string | null;
    instructions: string;
    version: number;
    contentHash: string;
    enabled: boolean;
    isPublished: boolean;
    createdBy: string;
    createdAt: string;
    updatedAt: string;
    activeRevisionId: number | null;
    activeSourceType: string | null;
    activeBundleName: string | null;
    activeBundleStorageUri: string | null;
    activeBundleHash: string | null;
    activeValidationStatus: string | null;
    activeReviewStatus: string | null;
    isInherited: boolean;
  }> = [
    {
      skillId: "document-analysis",
      skillName: "Document analysis",
      description: "Analyze uploaded artifacts",
      instructions: "Use the selected artifact scope.",
      version: 1,
      contentHash: "hash-document-analysis",
      enabled: true,
      isPublished: true,
      createdBy: "admin-user",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      activeRevisionId: 1,
      activeSourceType: "zip",
      activeBundleName: "document-analysis",
      activeBundleStorageUri: "file:///tmp/document-analysis",
      activeBundleHash: "hash-document-analysis",
      activeValidationStatus: "validated",
      activeReviewStatus: "active",
      isInherited: false
    }
  ];

  bundleSkills = [
    {
      skillId: "pdf-processing",
      skillName: "PDF Processing",
      description: "Bundle backed",
      instructions: "Use the bundle.",
      version: 1,
      contentHash: "hash-pdf-processing",
      enabled: true,
      isPublished: true,
      createdBy: "admin-user",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      activeRevisionId: 3,
      activeSourceType: "github",
      activeBundleName: "pdf-processing",
      activeBundleStorageUri: "file:///tmp/pdf-processing",
      activeBundleHash: "hash-pdf-processing",
      activeValidationStatus: "validated",
      activeReviewStatus: "active",
      isInherited: false
    }
  ];

  tenantSettings: TenantSettingsRecord = {
    tenantId: "admin-tenant",
    showEffortSelector: false,
    webSearchMode: "disabled" as const,
    approvalPolicy: "on-request" as const,
    approvalReviewer: "user" as const,
    allowCommandExecution: false,
    autoApproveReadOnlyTools: true,
    policyEnforcementMode: "monitor" as const,
    developerInstructions: null as string | null,
    enabledToolIds: [
      "managed-session-context",
      "session_context",
      "list_artifacts",
      "read_text_artifact",
      "write_artifact"
    ],
    enabledMcpServerIds: ["managed-session-context"],
    enabledProviders: ["anthropic", "openai", "google", "openrouter", "zai"],
    enabledModelIds: null as string[] | null,
    modelDefaultEfforts: {},
    approvedSandboxEgressDomains: [],
    defaultModelId: null,
    version: 1,
    configHash: "hash-tenant-settings",
    updatedAt: new Date().toISOString()
  };

  async listSkills(_tenantId: string) {
    return [...this.skills, ...this.bundleSkills];
  }

  async disableSkill(_tenantId: string, skillId: string, _expectedSnapshot?: unknown,
    options?: { audit?: (skill: never) => AuditEventInput }) {
    const existing = this.skills.find((skill) => skill.skillId === skillId);
    if (!existing) {
      return null;
    }

    existing.enabled = false;
    existing.version += 1;
    existing.updatedAt = new Date().toISOString();
    if (options?.audit) await this.transactionAudits?.create(options.audit(existing as never));
    return existing;
  }

  async importSkillBundleFromZip(_tenantId: string, input: {
    archiveBuffer: Buffer;
    originalFileName: string;
    actorUserId: string;
    audit?: (imported: never) => AuditEventInput;
  }) {
    expect(input.archiveBuffer.byteLength > 0).toBeTruthy();
    const skill = {
      skillId: "pdf-processing",
      skillName: "PDF Processing",
      description: "Import PDFs from a bundle.",
      instructions: "Use the skill bundle.",
      version: 0,
      contentHash: "hash-pdf-processing",
      enabled: false,
      isPublished: true,
      createdBy: input.actorUserId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      activeRevisionId: null,
      activeSourceType: null,
      activeBundleName: null,
      activeBundleStorageUri: null,
      activeBundleHash: null,
      activeValidationStatus: null,
      activeReviewStatus: null,
      isInherited: false
    };
    const revision = {
      skillRevisionId: 2,
      skillId: skill.skillId,
      revisionNumber: 1,
      sourceType: "zip",
      sourceLabel: input.originalFileName,
      bundleName: "pdf-processing",
      bundleStorageUri: "file:///tmp/pdf-processing",
      bundleHash: "hash-pdf-processing",
      validationStatus: "validated",
      validationMessages: [],
      reviewStatus: "pending_review",
      reviewNotes: null,
      metadata: {},
      createdBy: input.actorUserId,
      createdAt: new Date().toISOString(),
      reviewedBy: null,
      reviewedAt: null,
      activatedAt: null
    };
    const imported = { skill, revision, previousActiveRevisionId: 2, previousActiveRevisionNumber: 2 };
    if (input.audit) await this.transactionAudits?.create(input.audit(imported as never));
    return imported;
  }

  async importSkillBundleFromInline(_tenantId: string, input: {
    skillId: string;
    skillName: string;
    description: string;
    instructions: string;
    actorUserId: string;
    audit?: (imported: never) => AuditEventInput;
  }) {
    const imported = await this.importSkillBundleFromZip(_tenantId, {
      archiveBuffer: Buffer.from(input.instructions),
      originalFileName: `${input.skillId}.zip`,
      actorUserId: input.actorUserId
    });
    const inline = {
      ...imported,
      skill: {
        ...imported.skill,
        skillId: input.skillId,
        skillName: input.skillName,
        description: input.description,
        instructions: input.instructions
      }
    };
    if (input.audit) await this.transactionAudits?.create(input.audit(inline as never));
    return inline;
  }

  async cleanupInactiveSkillRevisions(_tenantId: string, input: { dryRun?: boolean }) {
    return {
      dryRun: input.dryRun ?? false,
      deletedRevisionIds: input.dryRun ? [] : [2],
      deletedBundleStorageUris: input.dryRun ? [] : ["file:///tmp/pdf-processing-old"],
      pendingBundleStorageUris: [],
      keptRevisionDecisions: [{ skillRevisionId: 3, reason: "active_registry_revision" }],
      failures: []
    };
  }

  async importSkillBundleFromGithub(_tenantId: string, input: {
    githubUrl: string;
    ref?: string;
    subdirectory?: string;
    actorUserId: string;
    audit?: (imported: never) => AuditEventInput;
  }) {
    expect(input.githubUrl).toBe("https://github.com/example-org/pdf-processing");
    const skill = {
      skillId: "pdf-processing",
      skillName: "PDF Processing",
      description: "Import PDFs from GitHub.",
      instructions: "Use the GitHub bundle.",
      version: 0,
      contentHash: "hash-pdf-processing-github",
      enabled: false,
      isPublished: true,
      createdBy: input.actorUserId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      activeRevisionId: null,
      activeSourceType: null,
      activeBundleName: null,
      activeBundleStorageUri: null,
      activeBundleHash: null,
      activeValidationStatus: null,
      activeReviewStatus: null,
      isInherited: false
    };
    const revision = {
      skillRevisionId: 3,
      skillId: skill.skillId,
      revisionNumber: 1,
      sourceType: "github",
      sourceLabel: "example-org/pdf-processing@main",
      bundleName: "pdf-processing",
      bundleStorageUri: "file:///tmp/pdf-processing-github",
      bundleHash: "hash-pdf-processing-github",
      validationStatus: "validated",
      validationMessages: [],
      reviewStatus: "pending_review",
      reviewNotes: null,
      metadata: {
        github: {
          url: input.githubUrl,
          ref: input.ref ?? "main",
          subdirectory: input.subdirectory ?? null
        }
      },
      createdBy: input.actorUserId,
      createdAt: new Date().toISOString(),
      reviewedBy: null,
      reviewedAt: null,
      activatedAt: null
    };
    const imported = { skill, revision, previousActiveRevisionId: 2, previousActiveRevisionNumber: 2 };
    if (input.audit) await this.transactionAudits?.create(input.audit(imported as never));
    return imported;
  }

  async listSkillRevisions(_tenantId: string, skillId: string) {
    if (skillId !== "pdf-processing") {
      return [];
    }

    return [
      {
        skillRevisionId: 3,
        skillId,
        revisionNumber: 1,
        sourceType: "github",
        sourceLabel: "example-org/pdf-processing@main",
        bundleName: "pdf-processing",
        bundleStorageUri: "file:///tmp/pdf-processing-github",
        bundleHash: "hash-pdf-processing-github",
        validationStatus: "validated",
        validationMessages: [],
        reviewStatus: "pending_review",
        reviewNotes: null,
        metadata: {
          skillName: "PDF Processing",
          description: "Import PDFs from GitHub.",
          instructions: "Use the GitHub bundle."
        },
        createdBy: "admin-user",
        createdAt: new Date().toISOString(),
        reviewedBy: null,
        reviewedAt: null,
        activatedAt: null
      }
    ];
  }

  async getSkillRevision(_tenantId: string, _skillId: string, _revisionId: number) {
    return null;
  }

  async activateSkillRevision(_tenantId: string, input: {
    skillId: string;
    skillRevisionId: number;
    actorUserId: string;
    reviewNotes?: string | null;
    audit?: (activated: never) => AuditEventInput[];
  }) {
    if (input.skillId !== "pdf-processing" || input.skillRevisionId !== 3) {
      return null;
    }

    const skill = {
      skillId: "pdf-processing",
      skillName: "PDF Processing",
      description: "Import PDFs from GitHub.",
      instructions: "Use the GitHub bundle.",
      version: 1,
      contentHash: "hash-pdf-processing-github",
      enabled: true,
      isPublished: true,
      createdBy: input.actorUserId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      activeRevisionId: 3,
      activeSourceType: "github",
      activeBundleName: "pdf-processing",
      activeBundleStorageUri: "file:///tmp/pdf-processing-github",
      activeBundleHash: "hash-pdf-processing-github",
      activeValidationStatus: "validated",
      activeReviewStatus: "active",
      isInherited: false
    };
    const revision = {
      skillRevisionId: 3,
      skillId: "pdf-processing",
      revisionNumber: 3,
      sourceType: "github",
      sourceLabel: "example-org/pdf-processing@main",
      bundleName: "pdf-processing",
      bundleStorageUri: "file:///tmp/pdf-processing-github",
      bundleHash: "hash-pdf-processing-github",
      validationStatus: "validated",
      validationMessages: [],
      reviewStatus: "active",
      reviewNotes: input.reviewNotes ?? null,
      metadata: {
        skillName: "PDF Processing",
        description: "Import PDFs from GitHub.",
        instructions: "Use the GitHub bundle."
      },
      createdBy: input.actorUserId,
      createdAt: new Date().toISOString(),
      reviewedBy: input.actorUserId,
      reviewedAt: new Date().toISOString(),
      activatedAt: new Date().toISOString()
    };

    const activated = { skill, revision, previousActiveRevisionId: 2, previousActiveRevisionNumber: 2 };
    for (const event of input.audit?.(activated as never) ?? []) await this.transactionAudits?.create(event);
    return activated;
  }

  /** Servers that saveMcpServerWithAudience stored, as the real store lists them. */
  savedMcpServers = new Map<string, AdminMcpServerRecord>();

  /** Shared system servers that the tenant can turn on (setInheritedMcpAudience). */
  inheritedMcpServerIds = ["built-in"];

  // Like the real store: every record names its owner tenant, and the list
  // includes the shared system servers.
  async listMcpServers(tenantId: string) {
    return [
      ...[...this.savedMcpServers.values()].map((server) => ({ ...server, ownerTenantId: tenantId })),
      ...this.inheritedMcpServerIds.map((serverId) => ({
        serverId, ownerTenantId: "system", serverName: serverId, description: null, transportKind: "http" as const,
        mode: "proxy" as const, routePath: `/mcp/${serverId}`, upstreamUrl: "https://example.com/mcp",
        upstreamAuthType: "none" as const, upstreamAuthName: null, upstreamAuthConfigured: false,
        credentialScope: "organization" as const, credentialBindingId: "00000000-0000-0000-0000-000000000002",
        version: 1, configHash: `hash-${serverId}`, enabled: true, isPublished: true, createdBy: "system",
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      })),
      {
        ownerTenantId: tenantId,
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
      credentialBindingId: "00000000-0000-0000-0000-000000000001",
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

  async createMcpServer(
    _tenantId: string,
    _input?: unknown,
    audit?: Parameters<McpAdminService["createMcpServer"]>[2]
  ) {
    const saved = {
      serverId: "unused",
      serverName: "unused",
      description: null,
      transportKind: "http" as const,
      mode: "managed" as const,
      routePath: "/mcp/unused",
      upstreamUrl: null,
      upstreamAuthType: "none" as const,
      upstreamAuthName: null,
      upstreamAuthConfigured: false,
      credentialScope: "organization" as const,
      credentialBindingId: "00000000-0000-0000-0000-000000000001",
      version: 1,
      configHash: "unused",
      enabled: true,
      isPublished: true,
      createdBy: "admin-user",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    if (audit) await this.transactionAudits?.create(audit(saved));
    return saved;
  }

  async updateMcpServer(_tenantId: string) {
    return null;
  }

  async disableMcpServer(_tenantId: string, _serverId: string) {
    return null;
  }

  async setSkillPublished(_tenantId: string, _skillId: string, _isPublished: boolean) {
    return null;
  }

  async setMcpServerPublished(_tenantId: string, _serverId: string, _isPublished: boolean) {
    return null;
  }

  async saveMcpServerWithAudience(
    _tenantId: string,
    input: Parameters<McpAdminService["saveMcpServerWithAudience"]>[1],
    audience: Parameters<McpAdminService["saveMcpServerWithAudience"]>[2],
    _editing?: Parameters<McpAdminService["saveMcpServerWithAudience"]>[3],
    audit?: Parameters<McpAdminService["saveMcpServerWithAudience"]>[4]
  ) {
    const saved = {
      serverId: input.serverId,
      serverName: input.serverName,
      description: input.description,
      transportKind: input.transportKind,
      mode: input.mode,
      routePath: input.routePath,
      upstreamUrl: input.upstreamUrl ?? null,
      upstreamAuthType: input.upstreamAuthType ?? "none",
      upstreamAuthName: input.upstreamAuthName ?? null,
      upstreamAuthConfigured: Boolean(input.upstreamAuthSecret),
      credentialScope: input.credentialScope ?? "organization",
      credentialBindingId: "00000000-0000-0000-0000-000000000001",
      version: 1,
      configHash: "test",
      enabled: audience !== "off",
      isPublished: audience === "members",
      createdBy: input.actorUserId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    if (audit) await this.transactionAudits?.create(audit(saved));
    this.savedMcpServers.set(saved.serverId, saved);
    return saved;
  }

  async setInheritedMcpAudience(
    _tenantId: string,
    _serverId: string,
    _audience: Parameters<McpAdminService["setInheritedMcpAudience"]>[2],
    audit?: Parameters<McpAdminService["setInheritedMcpAudience"]>[3]
  ) {
    const server = {
      serverId: _serverId,
      ownerTenantId: "system",
      serverName: "Built-in",
      description: null,
      transportKind: "http" as const,
      mode: "managed" as const,
      routePath: `/mcp/${_serverId}`,
      upstreamUrl: null,
      upstreamAuthType: "none" as const,
      upstreamAuthName: null,
      upstreamAuthConfigured: false,
      credentialScope: "organization" as const,
      credentialBindingId: "00000000-0000-0000-0000-000000000001",
      version: 1,
      configHash: "test",
      enabled: true,
      isPublished: true,
      createdBy: "system",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    if (audit) await this.transactionAudits?.create(audit(server));
    return server;
  }

  async listAllowedMcpServerIds(tenantId: string) {
    return (await this.getOrCreateTenantSettings(tenantId)).enabledMcpServerIds;
  }

  async getOrCreateTenantSettings(_tenantId: string) {
    return {
      ...this.tenantSettings,
      tenantId: _tenantId
    };
  }

  async lockTenantSettings(tenantId: string) {
    return this.getOrCreateTenantSettings(tenantId);
  }

  lastUpdateInput: Record<string, unknown> | null = null;

  async updateTenantSettings(
    _tenantId: string,
    input: TenantSettingsInput,
    audit?: Parameters<DynamicConfigService["updateTenantSettings"]>[2]
  ) {
    this.lastUpdateInput = input;
    this.tenantSettings = {
      ...this.tenantSettings,
      tenantId: _tenantId,
      ...input,
      version: this.tenantSettings.version + 1,
      updatedAt: new Date().toISOString()
    };
    const saved = await this.getOrCreateTenantSettings(_tenantId);
    if (audit) await this.transactionAudits?.create(audit(saved));
    return saved;
  }
}

test("admin routes list, disable skills, and show runtime rollout state", async () => {
  const auditEvents = new InMemoryAuditEventStore();
  const adminConfig = new InMemoryAdminConfig(auditEvents);
  const app = Fastify();
  const testConfig = createTestConfig({
    LOCAL_DEV_USER_ID: "admin-user",
    ANTHROPIC_API_KEY: "sk-ant-test",
    OPENAI_API_KEY: "sk-openai-test"
  });

  const manifestMetadata: RuntimeManifest = {
    manifestVersion: "cogniplane.runtime-manifest.v1",
    manifestHash: "hash-manifest",
    configBundleHash: "hash-bundle",
    sessionId: "session-1",
    userId: "admin-user",
    generatedAt: new Date().toISOString(),
    workspacePath: "/tmp/session-1",
    runtimePolicy: {
      id: "test-tools",
      version: 2,
      hash: "hash-test-tools",
      approvalPolicy: "on-request",
      sandboxMode: "workspace-write",
      networkMode: "restricted",
      allowCommandExecution: true,
      autoApproveReadOnlyTools: true,
      webSearchMode: "disabled",
      enabledToolIds: []
    },
    skills: [],
    mcpServers: [],
    configSources: {
      runtimePolicy: {
        id: "test-tools",
        version: 2,
        hash: "hash-test-tools"
      },
      skills: [],
      mcpServers: []
    },
    config: {
      skillsPath: "/tmp/session-1/.codex/skills",
      customSkillsEnabled: false,
      customMcpServersEnabled: false
    }
  };

  app.decorate("config", testConfig);
  app.decorate("db", new FakeDatabase() as unknown as Pool);
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId: request.headers["x-user-id"]?.toString() || "admin-user",
      tenantId: request.headers["x-tenant-id"]?.toString() || "admin-tenant",
      isAdmin: true,
      role: "owner" as const
    };
  });

  await registerTestAdminRoutes(app, {
    dynamicConfig: adminConfig,
    skillMarketplace: createMarketplaceStore(),
    skillBundleStorage: createSkillBundleStorage(),
    auditEvents,
    runtimeSessions: {
      async listRecent(_tenantId: string) {
        return [
          {
            id: 1,
            sessionId: "session-1",
            userId: "admin-user",
            runtimeId: "runtime-1",
            workspacePath: "/tmp/session-1",
            runtimeVersion: "1.0.0",
            runtimeSchemaVersion: "v1",
            manifestPath: "/tmp/session-1/.framework/runtime-manifest.json",
            manifestMetadata,
            healthStatus: "healthy",
            lastActiveAt: new Date().toISOString(),
            startedAt: new Date().toISOString(),
            terminatedAt: null,
            lifecycleMetadata: {},
            status: "active",
            // Production rows populate this column ("deep-agents" or null). The
            // fake must too — the response schema requires the key to be present
            // even when the value is null.
            runtimeProvider: "deep-agents",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }
        ];
      }
    },
    deepAgentsAdapter: {
      getRuntimeHealthDetail() {
        return [];
      },
      async invalidateTenantRuntimes(
        _tenantId: string,
        options?: { idleOnly?: boolean; workspaceResetReason?: string }
      ) {
        expect(options).toMatchObject({
          idleOnly: true,
          workspaceResetReason: expect.stringContaining("workspace was reset")
        });
        return ["session-1"];
      }
    },
    tenantMembers: {
      async listTenantMembers() { return []; },
      async setUserBetaTester() { return null; }
    }
  });
  await app.ready();

  const skillsResponse = await app.inject({
    method: "GET",
    url: "/admin/skills"
  });
  expect(skillsResponse.statusCode).toBe(200);
  expect(skillsResponse.json().skills.length).toBe(2);

  const marketplaceResponse = await app.inject({
    method: "GET",
    url: "/admin/skills/marketplace"
  });
  expect(marketplaceResponse.statusCode).toBe(200);
  expect(marketplaceResponse.json().marketplace.status).toBe("ready");
  expect(marketplaceResponse.json().marketplace.skills[0].slug).toBe("meeting-brief");

  const disableResponse = await app.inject({
    method: "POST",
    url: "/admin/skills/document-analysis/disable",
    payload: { expectedSnapshot: { version: 1, activeRevisionId: null, latestRevisionId: null, enabled: true, isPublished: false } }
  });
  expect(disableResponse.statusCode).toBe(200);
  expect(disableResponse.json().skill.enabled).toBe(false);

  const runtimeSessionsResponse = await app.inject({
    method: "GET",
    url: "/admin/runtime-sessions"
  });
  expect(runtimeSessionsResponse.statusCode).toBe(200);
  expect(runtimeSessionsResponse.json().runtimeSessions[0].configSummary.runtimePolicy.id).toBe("test-tools");

  const rolloutResponse = await app.inject({
    method: "POST",
    url: "/admin/runtime-sessions/rollout",
    payload: {
      action: "refresh_idle"
    }
  });
  expect(rolloutResponse.statusCode).toBe(200);
  expect(rolloutResponse.json().affectedSessionIds).toEqual(["session-1"]);
  expect(auditEvents.events.length).toBe(2);

  const runtimeConfigResponse = await app.inject({
    method: "GET",
    url: "/admin/runtime-config"
  });
  expect(runtimeConfigResponse.statusCode).toBe(200);
  expect(runtimeConfigResponse.json().e2bTemplateId).toBe(testConfig.E2B_TEMPLATE_ID);
  // Report both configured providers without an Anthropic-only alias.
  expect(runtimeConfigResponse.json().platformProviders).toEqual(["anthropic", "openai"]);
  expect(runtimeConfigResponse.json()).not.toHaveProperty("anthropicKeyConfigured");

  await app.close();
});

test("admin routes reject non-admin callers", async () => {
  const app = Fastify();
  app.decorate("config", createTestConfig({ LOCAL_DEV_USER_ID: "user-1" }));
  app.decorate("db", new FakeDatabase() as unknown as Pool);
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId: request.headers["x-user-id"]?.toString() || "user-1",
      tenantId: request.headers["x-tenant-id"]?.toString() || "tenant-1",
      isAdmin: false,
      role: "member" as const
    };
  });

  await registerTestAdminRoutes(app, {
    dynamicConfig: new InMemoryAdminConfig(),
    skillMarketplace: createMarketplaceStore(),
    skillBundleStorage: createSkillBundleStorage(),
    auditEvents: new InMemoryAuditEventStore(),
    runtimeSessions: {
      async listRecent(_tenantId: string) {
        return [];
      }
    },
    deepAgentsAdapter: {
      getRuntimeHealthDetail() {
        return [];
      },
      async invalidateTenantRuntimes() {
        return [];
      }
    },
    tenantMembers: {
      async listTenantMembers() { return []; },
      async setUserBetaTester() { return null; }
    }
  });
  await app.ready();

  const response = await app.inject({
    method: "GET",
    url: "/admin/skills"
  });

  expect(response.statusCode).toBe(403);
  expect(response.json()).toEqual({ error: "admin_required" });

  await app.close();
});

test("GET /admin/tenant-settings prunes model ids the catalog dropped, so the form can still save", async () => {
  // PUT rejects unknown model ids, and the admin form resubmits whatever GET
  // handed it. A retired catalog model must not wedge the page. GET prunes the
  // dead id, so it neither renders as a checkbox nor comes back as a 400 on save.
  const app = Fastify();
  app.decorate("config", createTestConfig({ LOCAL_DEV_USER_ID: "admin-user" }));
  app.decorate("db", new FakeDatabase() as unknown as Pool);
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId: "admin-user",
      tenantId: "admin-tenant",
      isAdmin: true,
      role: "owner"
    };
  });

  const adminConfig = new InMemoryAdminConfig();
  adminConfig.tenantSettings = {
    ...adminConfig.tenantSettings,
    // One live model plus one retired in the 2026-09 catalog refresh.
    enabledModelIds: ["deepagents/claude-sonnet-5", "openai/gpt-5.4"]
  };

  await registerTestAdminRoutes(app, {
    dynamicConfig: adminConfig,
    skillMarketplace: createMarketplaceStore(),
    skillBundleStorage: createSkillBundleStorage(),
    auditEvents: new InMemoryAuditEventStore(),
    runtimeSessions: { async listRecent() { return []; } },
    deepAgentsAdapter: {
      getRuntimeHealthDetail() { return []; },
      async invalidateTenantRuntimes() { return []; }
    },
    runtimeAdapter: { async invalidateTenantRuntimes() { return []; } },
    tenantMembers: {
      async listTenantMembers() { return []; },
      async setUserBetaTester() { return null; }
    }
  });
  await app.ready();

  const read = await app.inject({ method: "GET", url: "/admin/tenant-settings" });
  expect(read.statusCode).toBe(200);
  expect(read.json().settings.enabledModelIds).toEqual(["deepagents/claude-sonnet-5"]);

  // Feeding that response straight back must be accepted, not 400'd.
  const save = await app.inject({
    method: "PUT",
    url: "/admin/tenant-settings",
    payload: { enabledModelIds: read.json().settings.enabledModelIds }
  });
  expect(save.statusCode).toBe(200);

  await app.close();
});

test("admin tenant settings updates are audited", async () => {
  const app = Fastify();
  app.decorate("config", createTestConfig({ LOCAL_DEV_USER_ID: "admin-user" }));
  app.decorate("db", new FakeDatabase() as unknown as Pool);
  app.addHook("preHandler", async (request) => {
    const role = request.headers["x-test-role"] === "admin" ? "admin" : "owner";
    request.auth = {
      userId: request.headers["x-user-id"]?.toString() || "admin-user",
      tenantId: request.headers["x-tenant-id"]?.toString() || "admin-tenant",
      isAdmin: true,
      role
    };
  });

  const auditEvents = new InMemoryAuditEventStore();
  const adminConfig = new InMemoryAdminConfig(auditEvents);
  await registerTestAdminRoutes(app, {
    dynamicConfig: adminConfig,
    skillMarketplace: createMarketplaceStore(),
    skillBundleStorage: createSkillBundleStorage(),
    auditEvents,
    runtimeSessions: {
      async listRecent(_tenantId: string) {
        return [];
      }
    },
    deepAgentsAdapter: {
      getRuntimeHealthDetail() {
        return [];
      },
      async invalidateTenantRuntimes() {
        return [];
      }
    },
    runtimeAdapter: {
      async invalidateTenantRuntimes() {
        return [];
      }
    },
    tenantMembers: {
      async listTenantMembers() { return []; },
      async setUserBetaTester() { return null; }
    }
  });
  await app.ready();

  const response = await app.inject({
    method: "PUT",
    url: "/admin/tenant-settings",
    payload: {
      allowCommandExecution: true,
      policyEnforcementMode: "enforce",
      enabledToolIds: ["managed-session-context", "write_artifact"],
      enabledMcpServerIds: ["managed-session-context"]
    }
  });

  expect(response.statusCode).toBe(200);
  expect(auditEvents.events.at(-1)?.type).toBe("admin.tenant_settings.updated");
  expect(auditEvents.events.at(-1)?.payload).toEqual({
        showEffortSelector: false,
        webSearchMode: "disabled",
        approvalPolicy: "on-request",
        approvalReviewer: "user",
        allowCommandExecution: true,
        autoApproveReadOnlyTools: true,
        policyEnforcementMode: "enforce",
        developerInstructions: null,
        enabledToolIds: ["managed-session-context", "write_artifact"],
        enabledMcpServerIds: ["managed-session-context"],
        enabledProviders: ["anthropic", "openai", "google", "openrouter", "zai"],
        enabledModelIds: null,
        defaultModelId: null,
        modelDefaultEfforts: {},
        approvedSandboxEgressDomains: [],
        runtimeRefresh: "next_turn_in_place",
        version: 2,
        configHash: "hash-tenant-settings"
      });

  adminConfig.tenantSettings.defaultModelId = "openai/gpt-5.6-sol";
  const providerVersion = adminConfig.tenantSettings.version;
  const disableProvider = await app.inject({
    method: "PUT", url: "/admin/tenant-settings",
    payload: { enabledProviders: ["anthropic"] }
  });
  expect(disableProvider.statusCode).toBe(200);
  expect(disableProvider.json().settings.defaultModelId).toBeNull();
  expect(adminConfig.lastUpdateInput).toMatchObject({
    defaultModelId: null, expectedVersion: providerVersion
  });

  adminConfig.tenantSettings.defaultModelId = "deepagents/claude-sonnet-5";
  const modelsVersion = adminConfig.tenantSettings.version;
  const removeModel = await app.inject({
    method: "PUT", url: "/admin/tenant-settings",
    payload: { enabledModelIds: ["openai/gpt-5.6-sol"] }
  });
  expect(removeModel.statusCode).toBe(200);
  expect(removeModel.json().settings.defaultModelId).toBeNull();
  expect(adminConfig.lastUpdateInput).toMatchObject({
    defaultModelId: null, expectedVersion: modelsVersion
  });

  const forbidden = await app.inject({
    method: "PUT",
    url: "/admin/tenant-settings",
    headers: { "x-test-role": "admin" },
    payload: {
      allowCommandExecution: false
    }
  });
  expect(forbidden.statusCode).toBe(403);
  expect(forbidden.json()).toEqual({ error: "owner_required_for_sensitive_settings" });
  expect(adminConfig.tenantSettings.allowCommandExecution).toBe(true);

  const adminUpdate = await app.inject({
    method: "PUT",
    url: "/admin/tenant-settings",
    headers: { "x-test-role": "admin" },
    payload: {
      showEffortSelector: true,
      allowCommandExecution: true
    }
  });
  expect(adminUpdate.statusCode).toBe(200);
  expect(adminConfig.tenantSettings.showEffortSelector).toBe(true);
  // The strip actually removes the owner-only keys from the persisted input (not
  // merely that the value happened to match) — so an admin's stale form can never
  // overwrite an owner decision even if it re-submits a now-divergent value.
  expect(adminConfig.lastUpdateInput).not.toHaveProperty("allowCommandExecution");
  expect(adminConfig.lastUpdateInput).toHaveProperty("showEffortSelector", true);

  vi.spyOn(adminConfig, "updateTenantSettings").mockRejectedValueOnce(new TenantSettingsConflictError());
  const auditCount = auditEvents.events.length;
  const conflict = await app.inject({ method: "PUT", url: "/admin/tenant-settings",
    payload: { expectedVersion: 1, developerInstructions: "stale draft" } });
  expect(conflict.statusCode).toBe(409);
  expect(conflict.json()).toMatchObject({ error: "settings_conflict", message: expect.stringContaining("Reload") });
  expect(adminConfig.updateTenantSettings).toHaveBeenLastCalledWith("admin-tenant", expect.objectContaining({ expectedVersion: 1 }), expect.any(Function));
  expect(auditEvents.events).toHaveLength(auditCount);

  await app.close();
});

test("admin tenant settings preserve runtime workspaces and refresh in place next turn", async () => {
  const app = Fastify();
  app.decorate("config", createTestConfig({ LOCAL_DEV_USER_ID: "admin-user" }));
  app.decorate("db", new FakeDatabase() as unknown as Pool);
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId: request.headers["x-user-id"]?.toString() || "admin-user",
      tenantId: request.headers["x-tenant-id"]?.toString() || "admin-tenant",
      isAdmin: true,
      role: "owner" as const
    };
  });

  const invalidatedTenants: string[] = [];
  const auditEvents = new InMemoryAuditEventStore();
  await registerTestAdminRoutes(app, {
    dynamicConfig: new InMemoryAdminConfig(auditEvents),
    skillMarketplace: createMarketplaceStore(),
    skillBundleStorage: createSkillBundleStorage(),
    auditEvents,
    runtimeSessions: {
      async listRecent(_tenantId: string) {
        return [];
      }
    },
    deepAgentsAdapter: {
      getRuntimeHealthDetail() {
        return [];
      },
      async invalidateTenantRuntimes() {
        return [];
      }
    },
    runtimeAdapter: {
      async invalidateTenantRuntimes(tenantId: string) {
        invalidatedTenants.push(tenantId);
        return ["session-a"];
      }
    },
    tenantMembers: {
      async listTenantMembers() { return []; },
      async setUserBetaTester() { return null; }
    }
  });
  await app.ready();

  const response = await app.inject({
    method: "PUT",
    url: "/admin/tenant-settings",
    payload: {
      policyEnforcementMode: "enforce"
    }
  });

  expect(response.statusCode).toBe(200);
  expect(invalidatedTenants).toEqual([]);
  expect(auditEvents.events.at(-1)?.payload).toMatchObject({
    policyEnforcementMode: "enforce",
    runtimeRefresh: "next_turn_in_place"
  });

  await app.close();
});

test("admin tenant settings do not depend on destructive runtime invalidation", async () => {
  const app = Fastify();
  app.decorate("config", createTestConfig({ LOCAL_DEV_USER_ID: "admin-user" }));
  app.decorate("db", new FakeDatabase() as unknown as Pool);
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId: request.headers["x-user-id"]?.toString() || "admin-user",
      tenantId: request.headers["x-tenant-id"]?.toString() || "admin-tenant",
      isAdmin: true,
      role: "owner" as const
    };
  });

  const auditEvents = new InMemoryAuditEventStore();
  await registerTestAdminRoutes(app, {
    dynamicConfig: new InMemoryAdminConfig(auditEvents),
    skillMarketplace: createMarketplaceStore(),
    skillBundleStorage: createSkillBundleStorage(),
    auditEvents,
    runtimeSessions: {
      async listRecent(_tenantId: string) {
        return [];
      }
    },
    deepAgentsAdapter: {
      getRuntimeHealthDetail() {
        return [];
      },
      async invalidateTenantRuntimes() {
        return [];
      }
    },
    runtimeAdapter: {
      async invalidateTenantRuntimes() {
        throw new Error("runtime refresh failed");
      }
    },
    tenantMembers: {
      async listTenantMembers() { return []; },
      async setUserBetaTester() { return null; }
    }
  });
  await app.ready();

  const response = await app.inject({
    method: "PUT",
    url: "/admin/tenant-settings",
    payload: { policyEnforcementMode: "enforce" }
  });

  expect(response.statusCode).toBe(200);
  expect(auditEvents.events).toHaveLength(1);
  expect(auditEvents.events.at(-1)?.payload).toMatchObject({
    policyEnforcementMode: "enforce",
    runtimeRefresh: "next_turn_in_place"
  });

  await app.close();
});

test("MCP updates validate body IDs and pass defaulted fields to the store", async () => {
  const app = Fastify();
  app.decorate("config", createTestConfig({ LOCAL_DEV_USER_ID: "admin-user" }));
  app.decorate("db", new FakeDatabase() as unknown as Pool);
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId: request.headers["x-user-id"]?.toString() || "admin-user",
      tenantId: request.headers["x-tenant-id"]?.toString() || "admin-tenant",
      isAdmin: true,
      role: "owner" as const
    };
  });

  const dynamicConfig = new InMemoryAdminConfig();
  const updateMcpServer = vi.spyOn(dynamicConfig, "updateMcpServer");
  await registerTestAdminRoutes(app, {
    dynamicConfig,
    skillMarketplace: createMarketplaceStore(),
    skillBundleStorage: createSkillBundleStorage(),
    auditEvents: new InMemoryAuditEventStore(),
    runtimeSessions: {
      async listRecent(_tenantId: string) {
        return [];
      }
    },
    deepAgentsAdapter: {
      getRuntimeHealthDetail() {
        return [];
      },
      async invalidateTenantRuntimes() {
        return [];
      }
    },
    tenantMembers: {
      async listTenantMembers() { return []; },
      async setUserBetaTester() { return null; }
    }
  });
  await app.ready();

  const response = await app.inject({
    method: "PUT",
    url: "/admin/mcp-servers/trusted-echo",
    payload: {
      serverId: "different-id",
      serverName: "Trusted echo",
      mode: "proxy",
      routePath: "/mcp/trusted-echo"
    }
  });

  expect(response.statusCode).toBe(400);
  expect(response.json()).toEqual({
        error: "invalid_config",
        message: "serverId must match the route parameter."
      });

  const matchingResponse = await app.inject({
    method: "PUT",
    url: "/admin/mcp-servers/trusted-echo",
    payload: {
      serverId: "trusted-echo",
      serverName: "Trusted echo",
      mode: "proxy",
      routePath: "/mcp/trusted-echo"
    }
  });
  expect(matchingResponse.statusCode).toBe(404);
  expect(updateMcpServer).toHaveBeenCalledWith("admin-tenant", expect.objectContaining({
    serverId: "trusted-echo",
    transportKind: "http",
    enabled: true
  }), expect.any(Function));

  await app.close();
});

test("MCP creates validate required IDs and pass defaulted fields to the store", async () => {
  const app = Fastify();
  app.decorate("config", createTestConfig({ LOCAL_DEV_USER_ID: "admin-user" }));
  app.decorate("db", new FakeDatabase() as unknown as Pool);
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId: request.headers["x-user-id"]?.toString() || "admin-user",
      tenantId: request.headers["x-tenant-id"]?.toString() || "admin-tenant",
      isAdmin: true,
      role: "owner" as const
    };
  });

  const auditEvents = new InMemoryAuditEventStore();
  const dynamicConfig = new InMemoryAdminConfig(auditEvents);
  const createMcpServer = vi.spyOn(dynamicConfig, "createMcpServer");
  const saveMcpServerWithAudience = vi.spyOn(dynamicConfig, "saveMcpServerWithAudience");
  await registerTestAdminRoutes(app, {
    dynamicConfig,
    skillMarketplace: createMarketplaceStore(),
    skillBundleStorage: createSkillBundleStorage(),
    auditEvents,
    runtimeSessions: {
      async listRecent(_tenantId: string) {
        return [];
      }
    },
    deepAgentsAdapter: {
      getRuntimeHealthDetail() {
        return [];
      },
      async invalidateTenantRuntimes() {
        return [];
      }
    },
    tenantMembers: {
      async listTenantMembers() { return []; },
      async setUserBetaTester() { return null; }
    }
  });
  await app.ready();

  const response = await app.inject({
    method: "POST",
    url: "/admin/mcp-servers",
    payload: {
      serverName: "Trusted echo",
      mode: "proxy",
      routePath: "/mcp/trusted-echo"
    }
  });

  expect(response.statusCode).toBe(400);
  expect(response.json()).toEqual({
    error: "invalid_request",
    details: [{ path: "serverId", message: expect.any(String) }]
  });

  const invalidIdResponse = await app.inject({
    method: "POST",
    url: "/admin/mcp-servers",
    payload: {
      serverId: "Invalid ID",
      serverName: "Trusted echo",
      mode: "proxy",
      routePath: "/mcp/trusted-echo"
    }
  });
  expect(invalidIdResponse.statusCode).toBe(400);
  expect(invalidIdResponse.json().error).toBe("invalid_request");

  const defaultedResponse = await app.inject({
    method: "POST",
    url: "/admin/mcp-servers",
    payload: {
      serverId: "defaulted-server",
      serverName: "Defaulted server",
      mode: "managed",
      routePath: "/mcp/defaulted-server"
    }
  });
  expect(defaultedResponse.statusCode).toBe(201);
  expect(defaultedResponse.json().mcpServer).toMatchObject({
    transportKind: "http",
    enabled: true
  });
  expect(createMcpServer).toHaveBeenCalledWith("admin-tenant", expect.objectContaining({
    serverId: "defaulted-server",
    transportKind: "http",
    enabled: true
  }), expect.any(Function));
  expect(auditEvents.events.at(-1)?.type).toBe("admin.mcp_server.created");

  const setupResponse = await app.inject({
    method: "POST",
    url: "/admin/mcp-servers/setup",
    payload: {
      serverId: "setup-server",
      serverName: "Setup server",
      mode: "proxy",
      routePath: "/mcp/setup-server",
      upstreamUrl: "https://vendor.example/mcp",
      audience: "test_users"
    }
  });
  expect(setupResponse.statusCode).toBe(201);
  expect(setupResponse.json().mcpServer).toMatchObject({ enabled: true, isPublished: false });
  expect(saveMcpServerWithAudience).toHaveBeenLastCalledWith(
    "admin-tenant",
    expect.objectContaining({
      serverId: "setup-server",
      actorUserId: "admin-user",
      upstreamAuthType: "none",
      credentialScope: "organization"
    }),
    "test_users",
    undefined,
    expect.any(Function)
  );
  expect(auditEvents.events.at(-1)?.payload).toEqual({
    serverId: "setup-server",
    credentialScope: "organization",
    version: 1,
    enabled: true,
    audience: "test_users",
    isPublished: false,
    isAllowed: true
  });

  const offResponse = await app.inject({
    method: "PUT",
    url: "/admin/mcp-servers/setup-server/setup",
    payload: {
      serverId: "setup-server",
      serverName: "Setup server",
      mode: "proxy",
      routePath: "/mcp/setup-server",
      upstreamUrl: "https://vendor.example/mcp",
      audience: "off",
      expectedVersion: 1
    }
  });
  expect(offResponse.statusCode).toBe(200);
  expect(offResponse.json().mcpServer).toMatchObject({ enabled: false, isPublished: false });
  expect(saveMcpServerWithAudience).toHaveBeenLastCalledWith(
    "admin-tenant",
    expect.objectContaining({ serverId: "setup-server" }),
    "off",
    { serverId: "setup-server", expectedVersion: 1 },
    expect.any(Function)
  );
  // An edit parses with the update schema. Omitted auth fields stay omitted,
  // so the store keeps the stored auth type, secret and credential scope.
  const editInput = saveMcpServerWithAudience.mock.lastCall?.[1];
  expect(editInput).not.toHaveProperty("upstreamAuthType");
  expect(editInput).not.toHaveProperty("credentialScope");
  expect(editInput).not.toHaveProperty("upstreamAuthName");
  expect(editInput).not.toHaveProperty("expectedVersion");
  expect(auditEvents.events.at(-1)?.payload).toEqual({
    serverId: "setup-server",
    credentialScope: "organization",
    version: 1,
    enabled: false,
    audience: "off",
    isPublished: false,
    isAllowed: false
  });

  const membersResponse = await app.inject({
    method: "PUT",
    url: "/admin/mcp-servers/setup-server/setup",
    payload: {
      serverId: "setup-server",
      serverName: "Setup server",
      mode: "proxy",
      routePath: "/mcp/setup-server",
      upstreamUrl: "https://vendor.example/mcp",
      audience: "members",
      expectedVersion: 1
    }
  });
  expect(membersResponse.statusCode).toBe(200);
  expect(auditEvents.events.at(-1)?.payload).toEqual({
    serverId: "setup-server",
    credentialScope: "organization",
    version: 1,
    enabled: true,
    audience: "members",
    isPublished: true,
    isAllowed: true
  });

  const inheritedAudience = vi.spyOn(dynamicConfig, "setInheritedMcpAudience");
  const inheritedResponse = await app.inject({
    method: "PUT",
    url: "/admin/mcp-servers/built-in/inherited-availability",
    payload: { audience: "off" }
  });
  expect(inheritedResponse.statusCode).toBe(200);
  expect(inheritedResponse.json().mcpServer).toMatchObject({
    serverId: "built-in", ownerTenantId: "system", isAllowed: false
  });
  expect(inheritedAudience).toHaveBeenCalledWith("admin-tenant", "built-in", "off", expect.any(Function));
  expect(auditEvents.events.at(-1)?.payload).toEqual({
    serverId: "built-in",
    version: 1,
    audience: "off",
    inherited: true,
    enabled: true,
    isPublished: true,
    isAllowed: false
  });
  const inheritedRecord = await dynamicConfig.setInheritedMcpAudience("admin-tenant", "built-in", "members");
  const leakyRecord = {
    ...inheritedRecord,
    upstreamAuth: { type: "bearer", secret: "must-not-leak" }
  };
  inheritedAudience.mockResolvedValueOnce(leakyRecord);
  const redactedResponse = await app.inject({
    method: "PUT",
    url: "/admin/mcp-servers/built-in/inherited-availability",
    payload: { audience: "members" }
  });
  expect(redactedResponse.statusCode).toBe(200);
  expect(redactedResponse.body).not.toContain("must-not-leak");
  expect(redactedResponse.json().mcpServer).not.toHaveProperty("upstreamAuth");

  const authenticatedResponse = await app.inject({
    method: "POST",
    url: "/admin/mcp-servers",
    payload: {
      serverId: "authenticated-server",
      serverName: "Authenticated server",
      mode: "proxy",
      routePath: "/mcp/authenticated-server",
      upstreamUrl: "https://vendor.example/mcp",
      upstreamAuthType: "bearer",
      upstreamAuthSecret: "write-only-secret"
    }
  });
  expect(authenticatedResponse.statusCode).toBe(201);
  expect(authenticatedResponse.body).not.toContain("write-only-secret");
  expect(authenticatedResponse.json().mcpServer).not.toHaveProperty("upstreamAuthSecret");
  expect(createMcpServer).toHaveBeenLastCalledWith(
    "admin-tenant",
    expect.objectContaining({
      upstreamAuthType: "bearer",
      upstreamAuthSecret: "write-only-secret"
    }),
    expect.any(Function)
  );

  const localResponse = await app.inject({
    method: "POST",
    url: "/admin/mcp-servers",
    payload: {
      serverId: "local-proxy",
      serverName: "Local proxy",
      mode: "proxy",
      routePath: "/mcp/local-proxy",
      upstreamUrl: "http://100.108.24.234:3108/mcp"
    }
  });
  expect(localResponse.statusCode).toBe(400);
  expect(localResponse.json()).toHaveProperty("error");
  expect(createMcpServer).not.toHaveBeenCalledWith(
    "admin-tenant", expect.objectContaining({ upstreamUrl: "http://100.108.24.234:3108/mcp" }), expect.any(Function)
  );

  const managedUrlResponse = await app.inject({
    method: "POST",
    url: "/admin/mcp-servers",
    payload: {
      serverId: "managed-with-url",
      serverName: "Managed with URL",
      mode: "managed",
      routePath: "/mcp/managed-with-url",
      upstreamUrl: "http://100.108.24.234:3108/mcp"
    }
  });
  expect(managedUrlResponse.statusCode).toBe(400);
  expect(managedUrlResponse.json().details).toContainEqual({
    path: "upstreamUrl",
    message: "Managed MCP servers cannot configure an upstreamUrl"
  });

  await app.close();
});

test("admin routes return structured errors for referenced MCP disables", async () => {
  const app = Fastify();
  app.decorate("config", createTestConfig({ LOCAL_DEV_USER_ID: "admin-user" }));
  app.decorate("db", new FakeDatabase() as unknown as Pool);
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId: request.headers["x-user-id"]?.toString() || "admin-user",
      tenantId: request.headers["x-tenant-id"]?.toString() || "admin-tenant",
      isAdmin: true,
      role: "owner" as const
    };
  });

  await registerTestAdminRoutes(app, {
    dynamicConfig: new InMemoryAdminConfig(),
    skillMarketplace: createMarketplaceStore(),
    skillBundleStorage: createSkillBundleStorage(),
    auditEvents: new InMemoryAuditEventStore(),
    runtimeSessions: {
      async listRecent(_tenantId: string) {
        return [];
      }
    },
    deepAgentsAdapter: {
      getRuntimeHealthDetail() {
        return [];
      },
      async invalidateTenantRuntimes() {
        return [];
      }
    },
    tenantMembers: {
      async listTenantMembers() { return []; },
      async setUserBetaTester() { return null; }
    }
  });
  await app.ready();

  const disableReferencedMcpResponse = await app.inject({
    method: "POST",
    url: "/admin/mcp-servers/trusted-echo/disable"
  });
  // Mock returns null (server not found) — route returns 404
  expect(disableReferencedMcpResponse.statusCode).toBe(404);

  await app.close();
});

test("admin mutations surface AdminConfigError messages but keep internal errors opaque", async () => {
  const app = Fastify({ logger: false });
  app.setErrorHandler(handleAppError);
  app.decorate("config", createTestConfig({ LOCAL_DEV_USER_ID: "admin-user" }));
  app.decorate("db", new FakeDatabase() as unknown as Pool);
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId: "admin-user",
      tenantId: "admin-tenant",
      isAdmin: true,
      role: "owner" as const
    };
  });

  const dynamicConfig = new InMemoryAdminConfig();
  dynamicConfig.disableMcpServer = async () => {
    throw new AdminConfigError('Cannot disable MCP server "trusted-echo" — it is referenced.');
  };
  dynamicConfig.setMcpServerPublished = async () => {
    throw new Error('duplicate key value violates constraint "pg_internal_detail"');
  };

  await registerTestAdminRoutes(app, {
    dynamicConfig,
    skillMarketplace: createMarketplaceStore(),
    skillBundleStorage: createSkillBundleStorage(),
    auditEvents: new InMemoryAuditEventStore(),
    runtimeSessions: {
      async listRecent(_tenantId: string) {
        return [];
      }
    },
    deepAgentsAdapter: {
      getRuntimeHealthDetail() {
        return [];
      },
      async invalidateTenantRuntimes() {
        return [];
      }
    },
    tenantMembers: {
      async listTenantMembers() { return []; },
      async setUserBetaTester() { return null; }
    }
  });
  await app.ready();

  const validationResponse = await app.inject({
    method: "POST",
    url: "/admin/mcp-servers/trusted-echo/disable"
  });
  expect(validationResponse.statusCode).toBe(400);
  expect(validationResponse.json()).toEqual({
    error: "invalid_config",
    message: 'Cannot disable MCP server "trusted-echo" — it is referenced.'
  });

  const internalResponse = await app.inject({
    method: "POST",
    url: "/admin/mcp-servers/trusted-echo/publish"
  });
  expect(internalResponse.statusCode).toBe(500);
  expect(internalResponse.json()).toEqual({
    error: "internal_error",
    message: "An unexpected error occurred."
  });
  expect(internalResponse.body).not.toContain("pg_internal_detail");

  await app.close();
});

test("admin routes import a skill bundle zip", async () => {
  const app = Fastify();
  await app.register(multipart);
  app.decorate("config", createTestConfig({ LOCAL_DEV_USER_ID: "admin-user" }));
  app.decorate("db", new FakeDatabase() as unknown as Pool);
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId: request.headers["x-user-id"]?.toString() || "admin-user",
      tenantId: request.headers["x-tenant-id"]?.toString() || "admin-tenant",
      isAdmin: true,
      role: "owner" as const
    };
  });

  const auditEvents = new InMemoryAuditEventStore();
  await registerTestAdminRoutes(app, {
    dynamicConfig: new InMemoryAdminConfig(auditEvents),
    skillMarketplace: createMarketplaceStore(),
    skillBundleStorage: createSkillBundleStorage(),
    auditEvents,
    runtimeSessions: {
      async listRecent(_tenantId: string) {
        return [];
      }
    },
    deepAgentsAdapter: {
      getRuntimeHealthDetail() {
        return [];
      },
      async invalidateTenantRuntimes() {
        return [];
      }
    },
    tenantMembers: {
      async listTenantMembers() { return []; },
      async setUserBetaTester() { return null; }
    }
  });
  await app.ready();

  const archive = new JSZip();
  archive.file(
    "pdf-processing/SKILL.md",
    "---\nname: pdf-processing\ndescription: Process PDFs\n---\nUse this bundle.\n"
  );
  const archiveBuffer = await archive.generateAsync({ type: "nodebuffer" });
  const boundary = "----cogniplane-skill-boundary";
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="pdf-processing.zip"\r\n` +
        "Content-Type: application/zip\r\n\r\n"
    ),
    archiveBuffer,
    Buffer.from(`\r\n--${boundary}--\r\n`)
  ]);

  const response = await app.inject({
    method: "POST",
    url: "/admin/skills/import/zip",
    headers: {
      "content-type": `multipart/form-data; boundary=${boundary}`
    },
    payload
  });

  expect(response.statusCode).toBe(201);
  expect(response.json().skill.skillId).toBe("pdf-processing");
  expect(response.json().revision.reviewStatus).toBe("pending_review");
  expect(auditEvents.events.at(-1)?.type).toBe("admin.skill.imported");

  await app.close();
});

test("admin zip import returns 413 with a fixed message when the upload exceeds the size limit", async () => {
  const app = Fastify({ logger: false });
  app.setErrorHandler(handleAppError);
  await app.register(multipart);
  app.decorate("config", createTestConfig({
    LOCAL_DEV_USER_ID: "admin-user",
    ARTIFACT_MAX_UPLOAD_BYTES: 64
  }));
  app.decorate("db", new FakeDatabase() as unknown as Pool);
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId: "admin-user",
      tenantId: "admin-tenant",
      isAdmin: true,
      role: "owner" as const
    };
  });

  await registerTestAdminRoutes(app, {
    dynamicConfig: new InMemoryAdminConfig(),
    skillMarketplace: createMarketplaceStore(),
    skillBundleStorage: createSkillBundleStorage(),
    auditEvents: new InMemoryAuditEventStore(),
    runtimeSessions: {
      async listRecent(_tenantId: string) {
        return [];
      }
    },
    deepAgentsAdapter: {
      getRuntimeHealthDetail() {
        return [];
      },
      async invalidateTenantRuntimes() {
        return [];
      }
    },
    tenantMembers: {
      async listTenantMembers() { return []; },
      async setUserBetaTester() { return null; }
    }
  });
  await app.ready();

  const boundary = "----cogniplane-skill-boundary";
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="big.zip"\r\n` +
        "Content-Type: application/zip\r\n\r\n"
    ),
    Buffer.alloc(4096, 0x61),
    Buffer.from(`\r\n--${boundary}--\r\n`)
  ]);

  const response = await app.inject({
    method: "POST",
    url: "/admin/skills/import/zip",
    headers: {
      "content-type": `multipart/form-data; boundary=${boundary}`
    },
    payload
  });

  expect(response.statusCode).toBe(413);
  expect(response.json()).toEqual({
    error: "skill_import_too_large",
    message: "Skill import exceeds size limit."
  });

  await app.close();
});

test("admin zip import returns 400 (not 500) for a malformed zip upload", async () => {
  const app = Fastify({ logger: false });
  app.setErrorHandler(handleAppError);
  await app.register(multipart);
  app.decorate("config", createTestConfig({ LOCAL_DEV_USER_ID: "admin-user" }));
  app.decorate("db", new FakeDatabase() as unknown as Pool);
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId: "admin-user",
      tenantId: "admin-tenant",
      isAdmin: true,
      role: "owner" as const
    };
  });

  // The real zip parse (and its AdminConfigError) lives in
  // skill-import-service; here the stub throws the same error so the route's
  // error mapping is exercised end-to-end through the prod error handler.
  const dynamicConfig = new InMemoryAdminConfig();
  dynamicConfig.importSkillBundleFromZip = async () => {
    throw new AdminConfigError("Uploaded file is not a valid zip archive.");
  };

  await registerTestAdminRoutes(app, {
    dynamicConfig,
    skillMarketplace: createMarketplaceStore(),
    skillBundleStorage: createSkillBundleStorage(),
    auditEvents: new InMemoryAuditEventStore(),
    runtimeSessions: {
      async listRecent(_tenantId: string) {
        return [];
      }
    },
    deepAgentsAdapter: {
      getRuntimeHealthDetail() {
        return [];
      },
      async invalidateTenantRuntimes() {
        return [];
      }
    },
    tenantMembers: {
      async listTenantMembers() { return []; },
      async setUserBetaTester() { return null; }
    }
  });
  await app.ready();

  const boundary = "----cogniplane-skill-boundary";
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="not-a-zip.zip"\r\n` +
        "Content-Type: application/zip\r\n\r\n"
    ),
    Buffer.from("this is definitely not a zip archive"),
    Buffer.from(`\r\n--${boundary}--\r\n`)
  ]);

  const response = await app.inject({
    method: "POST",
    url: "/admin/skills/import/zip",
    headers: {
      "content-type": `multipart/form-data; boundary=${boundary}`
    },
    payload
  });

  expect(response.statusCode).toBe(400);
  expect(response.json()).toEqual({
    error: "invalid_config",
    message: "Uploaded file is not a valid zip archive."
  });

  await app.close();
});

test("admin routes import a skill bundle from GitHub", async () => {
  const app = Fastify();
  app.decorate("config", createTestConfig({ LOCAL_DEV_USER_ID: "admin-user" }));
  app.decorate("db", new FakeDatabase() as unknown as Pool);
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId: request.headers["x-user-id"]?.toString() || "admin-user",
      tenantId: request.headers["x-tenant-id"]?.toString() || "admin-tenant",
      isAdmin: true,
      role: "owner" as const
    };
  });

  const auditEvents = new InMemoryAuditEventStore();
  await registerTestAdminRoutes(app, {
    dynamicConfig: new InMemoryAdminConfig(auditEvents),
    skillMarketplace: createMarketplaceStore(),
    skillBundleStorage: createSkillBundleStorage(),
    auditEvents,
    runtimeSessions: {
      async listRecent(_tenantId: string) {
        return [];
      }
    },
    deepAgentsAdapter: {
      getRuntimeHealthDetail() {
        return [];
      },
      async invalidateTenantRuntimes() {
        return [];
      }
    },
    tenantMembers: {
      async listTenantMembers() { return []; },
      async setUserBetaTester() { return null; }
    }
  });
  await app.ready();

  const response = await app.inject({
    method: "POST",
    url: "/admin/skills/import/github",
    payload: {
      githubUrl: "https://github.com/example-org/pdf-processing",
      ref: "main"
    }
  });

  expect(response.statusCode).toBe(201);
  expect(response.json().skill.skillId).toBe("pdf-processing");
  expect(response.json().revision.sourceType).toBe("github");
  expect(auditEvents.events.at(-1)?.type).toBe("admin.skill.imported");

  await app.close();
});

test("admin routes list and activate skill revisions", async () => {
  const app = Fastify();
  app.decorate("config", createTestConfig({ LOCAL_DEV_USER_ID: "admin-user" }));
  app.decorate("db", new FakeDatabase() as unknown as Pool);
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId: request.headers["x-user-id"]?.toString() || "admin-user",
      tenantId: request.headers["x-tenant-id"]?.toString() || "admin-tenant",
      isAdmin: true,
      role: "owner" as const
    };
  });

  const auditEvents = new InMemoryAuditEventStore();
  await registerTestAdminRoutes(app, {
    dynamicConfig: new InMemoryAdminConfig(auditEvents),
    skillMarketplace: createMarketplaceStore(),
    skillBundleStorage: createSkillBundleStorage(),
    auditEvents,
    runtimeSessions: {
      async listRecent(_tenantId: string) {
        return [];
      }
    },
    deepAgentsAdapter: {
      getRuntimeHealthDetail() {
        return [];
      },
      async invalidateTenantRuntimes() {
        return [];
      }
    },
    tenantMembers: {
      async listTenantMembers() { return []; },
      async setUserBetaTester() { return null; }
    }
  });
  await app.ready();

  const listResponse = await app.inject({
    method: "GET",
    url: "/admin/skills/pdf-processing/revisions"
  });
  expect(listResponse.statusCode).toBe(200);
  expect(listResponse.json().revisions[0].skillRevisionId).toBe(3);

  const activateResponse = await app.inject({
    method: "POST",
    url: "/admin/skills/pdf-processing/revisions/3/activate",
    payload: {
      reviewNotes: "Looks good",
      expectedSnapshot: { version: 1, activeRevisionId: 2, latestRevisionId: 3, enabled: true, isPublished: true }
    }
  });
  expect(activateResponse.statusCode).toBe(200);
  expect(activateResponse.json().skill.enabled).toBe(true);
  expect(activateResponse.json().revision.reviewStatus).toBe("active");
  expect(auditEvents.events.some((event) => event.type === "admin.skill.reviewed")).toBeTruthy();
  expect(auditEvents.events.some((event) => event.type === "admin.skill.activated")).toBeTruthy();
  // Revision 3 replaces revision 2: a forward upgrade, not a rollback.
  expect(auditEvents.events.some((event) => event.type === "admin.skill.rollback")).toBe(false);

  await app.close();
});

test("admin routes run skill revision cleanup and audit the result", async () => {
  const app = Fastify();
  app.decorate("config", createTestConfig({ LOCAL_DEV_USER_ID: "admin-user" }));
  app.decorate("db", new FakeDatabase() as unknown as Pool);
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId: request.headers["x-user-id"]?.toString() || "admin-user",
      tenantId: request.headers["x-tenant-id"]?.toString() || "admin-tenant",
      isAdmin: true,
      role: "owner" as const
    };
  });

  const auditEvents = new InMemoryAuditEventStore();
  await registerTestAdminRoutes(app, {
    dynamicConfig: new InMemoryAdminConfig(),
    skillMarketplace: createMarketplaceStore(),
    skillBundleStorage: createSkillBundleStorage(),
    auditEvents,
    runtimeSessions: {
      async listRecent(_tenantId: string) {
        return [];
      }
    },
    deepAgentsAdapter: {
      getRuntimeHealthDetail() {
        return [];
      },
      async invalidateTenantRuntimes() {
        return [];
      }
    },
    tenantMembers: {
      async listTenantMembers() { return []; },
      async setUserBetaTester() { return null; }
    }
  });
  await app.ready();

  const response = await app.inject({
    method: "POST",
    url: "/admin/skills/revisions/cleanup",
    payload: {
      dryRun: false
    }
  });

  expect(response.statusCode).toBe(200);
  expect(response.json().report.deletedRevisionIds).toEqual([2]);
  expect(auditEvents.events.at(-1)?.type).toBe("admin.skill.cleanup.completed");

  await app.close();
});
