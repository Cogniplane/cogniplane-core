import type { FastifyBaseLogger } from "fastify";

import type { ModelProvider } from "@cogniplane/shared-types";

import type { AppConfig } from "../config.js";
import { buildProviderCredentials } from "./runtime/provider-credentials.js";
import type { Pool } from "../lib/db.js";
import type { IntegrationRegistryService } from "./integrations/integration-registry-service.js";
import type { Redis } from "ioredis";
import { ArtifactProcessor } from "./artifacts/artifact-processor.js";
import { OfficePreviewer } from "./artifacts/office-previewer.js";
import { PdfPagePreviewer } from "./artifacts/pdf-page-previewer.js";
import { createArtifactStorage } from "./artifacts/artifact-storage.js";
import { DynamicConfigService } from "./dynamic-config-service.js";
import { McpAdminService } from "./mcp/mcp-admin-service.js";
import type { ManagedToolCatalog } from "./managed-tools/catalog.js";
import { RedisRequestLimits } from "./redis-request-limits.js";
import { RequestLimits, type RequestLimitsInterface } from "./request-limits.js";
import { createSkillBundleStorage } from "./skills/skill-bundle-storage.js";
import { SkillMarketplaceService } from "./skills/skill-marketplace-service.js";
import { StorageGc } from "./storage/storage-gc.js";
import { TenantOrgSettingsStore } from "./tenant-org-settings-store.js";

import type { Stores } from "./build-stores.js";

export function buildBootstrapServices(input: {
  config: AppConfig;
  db: Pool;
  privilegedDb: Pool;
  logger: FastifyBaseLogger;
  stores: Stores;
  managedToolCatalog: ManagedToolCatalog;
  integrationTools: IntegrationRegistryService;
  redis: Redis | null;
}) {
  const { config, db, privilegedDb, logger, stores, managedToolCatalog } = input;

  const skillBundleStorage = createSkillBundleStorage(config);
  const artifactStorage = createArtifactStorage(config);
  const skillMarketplace = new SkillMarketplaceService(config);
  // Storage cleanup queues of every tenant: the reference checks must read
  // all tenants, so it runs on the maintenance pool (storage/storage-gc.ts).
  const storageGc = new StorageGc({ maintenanceDb: privilegedDb, artifactStorage, skillBundleStorage, logger });
  const dynamicConfig = new DynamicConfigService(
    config,
    {
      skills: stores.skills,
      personalSkills: stores.personalSkills,
      projectSkills: stores.projectSkills,
      sessions: stores.sessions,
      skillRevisions: stores.skillRevisions,
      mcpServers: stores.mcpServers,
      memberMcpCredentials: stores.memberMcpCredentials,
      tenantMembers: stores.tenantMembers,
      tenantSettings: stores.tenantSettings,
      storageGc
    },
    skillBundleStorage,
    managedToolCatalog,
    input.integrationTools
  );
  const mcpAdmin = new McpAdminService(config, {
    mcpServers: stores.mcpServers,
    tenantSettings: stores.tenantSettings
  });
  const { redis } = input;
  const limits: RequestLimitsInterface = redis
    ? RedisRequestLimits.fromAppConfig(redis, config, logger)
    : RequestLimits.fromAppConfig(config);
  if (!redis) {
    logger.warn(
      { authMode: config.AUTH_MODE },
      "Rate limits are running in per-process (in-memory) mode because REDIS_URL is not set. " +
        "Quotas will NOT be shared across backend instances — each instance enforces its own counter."
    );
  }
  const artifactProcessor = new ArtifactProcessor({
    config,
    logger,
    storage: artifactStorage
  });
  const pdfPagePreviewer = PdfPagePreviewer.fromAppConfig({ config, logger, storage: artifactStorage });
  const officePreviewer = new OfficePreviewer({ logger, storage: artifactStorage });

  // Request stores use the RLS pool. Provider-key resolution and background PII
  // policy reads use the privileged pool because they run outside request scope.
  const tenantOrgSettings = new TenantOrgSettingsStore(db, config.DATA_ENCRYPTION_SECRET);
  const tenantOrgSettingsPrivileged = new TenantOrgSettingsStore(
    privilegedDb,
    config.DATA_ENCRYPTION_SECRET
  );

  const getTenantAnthropicApiKey = (tenantId: string): Promise<string | null> =>
    tenantOrgSettingsPrivileged.getDecryptedApiKey(tenantId, "anthropic");
  // Provider-aware tenant key lookup (privileged — bypasses RLS like the
  // Anthropic-only lookup above). Feeds the ProviderCredentials resolver used
  // by the runtime and the presence checkers.
  const getTenantProviderKey = (
    tenantId: string,
    provider: ModelProvider
  ): Promise<string | null> => tenantOrgSettingsPrivileged.getDecryptedApiKey(tenantId, provider);
  const providerCredentials = buildProviderCredentials({
    config,
    getTenantProviderKey
  });

  return {
    skillBundleStorage,
    artifactStorage,
    storageGc,
    skillMarketplace,
    dynamicConfig,
    mcpAdmin,
    limits,
    artifactProcessor,
    pdfPagePreviewer,
    officePreviewer,
    tenantOrgSettings,
    tenantOrgSettingsPrivileged,
    getTenantAnthropicApiKey,
    getTenantProviderKey,
    providerCredentials
  };
}
