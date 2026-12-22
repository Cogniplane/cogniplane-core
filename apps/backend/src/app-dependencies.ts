import type { FastifyBaseLogger } from "fastify";

import { getRedis } from "./lib/redis.js";
import { ProjectFileStore } from "./services/project-file-store.js";
import { type AppConfig, isMailEnabled } from "./config.js";
import { type Pool } from "./lib/db.js";
import type { AttachOverlaysInput, OverlayHandles } from "./overlay-contracts.js";
import { attachOverlays } from "./overlays.js";
import { buildBootstrapServices } from "./services/build-bootstrap-services.js";
import { buildStores } from "./services/build-stores.js";
import { attachBuiltinConnectors } from "./services/connectors/builtin-connectors.js";
import { ProxyToolMetadataCache } from "./services/mcp/proxy-tool-metadata-cache.js";
import { McpConnectionTestService } from "./services/mcp/mcp-connection-test-service.js";
import { buildIntegrationServices } from "./services/integrations/build-integration-services.js";
import { loadIntegrationEnablement } from "./services/integrations/integration-enablement.js";
import { buildManagedToolRegistries } from "./services/managed-tools/build-managed-tools.js";
import { registerBuiltinManagedToolsAfterConnectors } from "./services/managed-tools/register-builtin-managed-tools.js";
import { buildPiiServices } from "./services/pii/build-pii-services.js";
import { PiiImportScopeRegistry } from "./services/pii/pii-import-scopes.js";
import { UploadAdmission } from "./services/artifacts/upload-admission.js";
import { RedisPolicyInvalidationBus } from "./services/policy/policy-cache-invalidation.js";
import { PolicyService } from "./services/policy/policy-service.js";
import { buildRuntimeAdapter } from "./services/runtime/build-runtime-adapters.js";
import { TurnCoordinationBus } from "./services/turn-coordination-bus.js";
import { ApplicationActionStore } from "./services/applications/application-action-store.js";
import { ApplicationTriggerStore } from "./services/applications/application-trigger-store.js";
import { MailOutbox } from "./services/mail/mail-outbox.js";
import { ApplicationPolicyGuard } from "./services/applications/application-policy.js";
import { ApplicationAuthoringService } from "./services/applications/application-authoring.js";
import {
  CompositeApplicationExecutor,
  E2bApplicationExecutor,
  LocalDuckDbApplicationExecutor
} from "./services/applications/application-executor.js";
import { APPLICATION_ENGINE_VERSION, resolveExecutorTemplateVersion } from "./services/applications/application-sql.js";
import { ApplicationStore } from "./services/applications/application-store.js";
import { ApplicationTestRunner } from "./services/applications/application-test-runner.js";
import { DatasetIngestionService } from "./services/applications/dataset-ingestion.js";
import { DatasetStore } from "./services/applications/dataset-store.js";
import { proxySigningSecret, proxyUpstreamLimits } from "./services/mcp/proxy-forward.js";
import { UtilityLlmClient } from "./services/utility-llm-client.js";

export { buildSchedulerWorker } from "./services/build-scheduler-worker.js";

export function buildAppDependencies(input: {
  db: Pool;
  schedulerDb?: Pool;
  privilegedDb?: Pool;
  /** The turn control pool (`createTurnControlDatabase`). Defaults to `db`. */
  turnControlDb?: Pool;
  config: AppConfig;
  logger: FastifyBaseLogger;
}) {
  const { db, schedulerDb = db, privilegedDb = db, turnControlDb = db, config, logger } = input;

  const stores = buildStores(db, schedulerDb, privilegedDb, logger, config, turnControlDb);
  const { managedToolCatalog, managedToolFactoryRegistry } = buildManagedToolRegistries();
  const mcpConnectionTests = new McpConnectionTestService({
    allowPrivateAddresses: config.MCP_UPSTREAM_ALLOW_PRIVATE_ADDRESSES,
    db,
    servers: stores.mcpServers,
    credentials: stores.memberMcpCredentials,
    timeoutMs: config.MCP_CONNECTION_TEST_TIMEOUT_MS,
    logger
  });

  const redis = getRedis(config, logger);
  const integrations = buildIntegrationServices(config, stores, redis);
  const bootstrap = buildBootstrapServices({
    config,
    db,
    privilegedDb,
    logger,
    stores,
    redis,
    integrationTools: integrations.integrationRegistry,
    managedToolCatalog
  });
  const turnBus = redis ? new TurnCoordinationBus(redis, logger) : undefined;
  // Policy Center — runtime rule engine. Redis pub/sub evicts cached rule sets
  // across replicas after admin mutations; the short TTL remains a fallback
  // for local deployments and transient Redis disconnects.
  const policyService = new PolicyService({
    rules: stores.policyRules,
    decisions: stores.policyDecisions,
    logger,
    invalidationBus: redis
      ? new RedisPolicyInvalidationBus(redis, logger)
      : undefined
  });

  const { deepAgentsAdapter } = buildRuntimeAdapter({
    config,
    logger,
    db,
    stores,
    dynamicConfig: bootstrap.dynamicConfig,
    skillBundleStorage: bootstrap.skillBundleStorage,
    managedToolCatalog,
    providerCredentials: bootstrap.providerCredentials,
    policyService
  });

  const proxyToolMetadataCache = new ProxyToolMetadataCache(logger);

  // PII scans read a PDF through its extracted text.
  const extractPdfText = (pdf: Buffer, signal?: AbortSignal) =>
    bootstrap.artifactProcessor.extractPdfText(pdf, signal);
  // Overlays register their import sources below; the PII services read
  // this registry at scan time, after it is frozen.
  const piiImportScopes = new PiiImportScopeRegistry();
  const pii = buildPiiServices({
    config,
    logger,
    db,
    stores,
    artifactStorage: bootstrap.artifactStorage,
    storageGc: bootstrap.storageGc,
    tenantOrgSettingsPrivileged: bootstrap.tenantOrgSettingsPrivileged,
    redis,
    extractPdfText,
    importScopes: piiImportScopes
  });
  const projectFiles = new ProjectFileStore(db, logger, pii.piiProtection, privilegedDb, extractPdfText);
  const datasets = new DatasetStore(db, bootstrap.artifactStorage);
  const applicationMail = isMailEnabled(config) ? new MailOutbox({ secret: config.DATA_ENCRYPTION_SECRET }) : null;
  const applications = new ApplicationStore(db, {
    mail: applicationMail,
    engineVersion: APPLICATION_ENGINE_VERSION,
    templateVersion: resolveExecutorTemplateVersion(config.E2B_TEMPLATE_ID),
    localTemplateVersion: resolveExecutorTemplateVersion("local-duckdb")
  });
  const applicationTriggers = new ApplicationTriggerStore(db, { secret: config.DATA_ENCRYPTION_SECRET, applications });
  const applicationActions = new ApplicationActionStore(db, { mail: applicationMail });
  const applicationPolicyGuard = new ApplicationPolicyGuard({
    rules: stores.policyRules,
    decisions: stores.policyDecisions,
    tenantSettings: stores.tenantSettings
  });
  const applicationExecutor = new CompositeApplicationExecutor({
    e2b: new E2bApplicationExecutor({
      apiKey: config.E2B_API_KEY,
      templateId: config.E2B_TEMPLATE_ID,
      sandboxTimeoutMs: config.E2B_SANDBOX_TIMEOUT_MS,
      networkConfirmTimeoutMs: config.E2B_NETWORK_CONFIRM_TIMEOUT_MS,
      networkRequestTimeoutMs: config.E2B_NETWORK_REQUEST_TIMEOUT_MS,
      maxReadBytes: config.ARTIFACT_MAX_UPLOAD_BYTES
    }),
    local: new LocalDuckDbApplicationExecutor({
      enabled: config.APPLICATION_LOCAL_EXECUTOR_ENABLED,
      pythonCommand: config.APPLICATION_LOCAL_EXECUTOR_PYTHON,
      templateId: "local-duckdb",
      maxReadBytes: config.ARTIFACT_MAX_UPLOAD_BYTES
    })
  });
  const datasetIngestion = new DatasetIngestionService({
    datasets,
    mcpServers: stores.mcpServers,
    proxyToolMetadataCache,
    piiProtection: pii.piiProtection,
    signingSecret: proxySigningSecret(config),
    rpcLimits: proxyUpstreamLimits(config, logger),
    maxUploadBytes: config.ARTIFACT_MAX_UPLOAD_BYTES,
    checkSyncAllowed: ({ tenantId, datasetId, serverId, toolName }) =>
      applicationPolicyGuard.checkDatasetSyncPolicy({ tenantId, datasetId, serverId, toolName }),
    logger
  });
  const applicationTestRunner = new ApplicationTestRunner({
    applications,
    executor: applicationExecutor,
    policyGuard: applicationPolicyGuard,
    assertReadableDatasets: (tenantId, datasetIds, viewer, auditContext) =>
      datasets.assertReadableDatasets(tenantId, datasetIds, viewer, auditContext)
  });
  const applicationUtilityClient =
    config.UTILITY_LLM_ENABLED && config.UTILITY_LLM_BASE_URL && config.UTILITY_LLM_MODEL
      ? new UtilityLlmClient({
          baseUrl: config.UTILITY_LLM_BASE_URL,
          apiKey: config.UTILITY_LLM_API_KEY,
          model: config.UTILITY_LLM_MODEL,
          timeoutMs: config.UTILITY_LLM_TIMEOUT_MS,
          wireFormat: config.UTILITY_LLM_WIRE_FORMAT,
          disableThinking: config.UTILITY_LLM_DISABLE_THINKING
        })
      : null;
  const applicationAuthoring = new ApplicationAuthoringService({
    sessions: stores.sessions,
    messages: stores.messages,
    artifacts: stores.artifacts,
    artifactStorage: bootstrap.artifactStorage,
    datasets,
    applications,
    piiProtection: pii.piiProtection,
    modelSpending: stores.modelSpending,
    utilityClient: applicationUtilityClient,
    getTenantAnthropicApiKey: bootstrap.getTenantAnthropicApiKey
  });

  // Built-in connector modules and optional overlays get the same input. Only
  // the config differs: connectors get the full config, overlays a narrow one.
  const extensionInput: Omit<AttachOverlaysInput, "config"> = {
    db,
    uploadAdmission: new UploadAdmission({
      sessions: stores.sessions,
      artifacts: stores.artifacts,
      storage: bootstrap.artifactStorage,
      piiScanEnqueuer: pii.piiScanEnqueuer,
      logger
    }),
    stores: {
      auditEvents: stores.auditEvents,
      integrationStates: stores.integrationStates
    },
    integrationDescriptors: integrations.integrationDescriptors,
    loadIntegrationEnablement: (tenantId, integrationId) =>
      loadIntegrationEnablement(integrations.integrationDescriptors, stores.integrationStates, config, tenantId, integrationId),
    oauthStates: integrations.oauthStates,
    runtimeInvalidator: deepAgentsAdapter,
    managedToolCatalog,
    managedToolFactoryRegistry,
    piiImportScopes,
    limits: bootstrap.limits
  };
  const builtinConnectors = attachBuiltinConnectors({ ...extensionInput, config, logger });
  // The core tool factories after the connectors keep the `tools/list` order.
  registerBuiltinManagedToolsAfterConnectors(managedToolFactoryRegistry);

  // Attach optional overlays through the core-owned contract in
  // `overlay-contracts.ts`. The OSS tree ships a no-op implementation.
  const overlays: OverlayHandles = attachOverlays({
    ...extensionInput,
    config: {
      API_ORIGIN: config.API_ORIGIN,
      DATA_ENCRYPTION_SECRET: config.DATA_ENCRYPTION_SECRET,
      JWT_SECRET: config.JWT_SECRET,
      JWT_KEY_ID: config.JWT_KEY_ID,
      JWT_VERIFICATION_KEYS: config.JWT_VERIFICATION_KEYS,
      ARTIFACT_MAX_UPLOAD_BYTES: config.ARTIFACT_MAX_UPLOAD_BYTES
    }
  });
  managedToolCatalog.freeze();
  managedToolFactoryRegistry.freeze();
  integrations.integrationDescriptors.freeze();
  piiImportScopes.freeze();

  return {
    db,
    projects: stores.projects,
    personalCapabilities: stores.personalCapabilities,
    personalSkills: stores.personalSkills,
    organizationSkillSubmissions: stores.organizationSkillSubmissions,
    skillReleaseImpact: stores.skillReleaseImpact,
    projectSkills: stores.projectSkills,
    memberMcpCredentials: stores.memberMcpCredentials,
    projectFiles,
    projectMembers: stores.projectMembers,
    executions: stores.executions,
    sessions: stores.sessions,
    messages: stores.messages,
    modelSpending: stores.modelSpending,
    memories: stores.memories,
    artifacts: stores.artifacts,
    runtimeSessions: stores.runtimeSessions,
    skills: stores.skills,
    skillRevisions: stores.skillRevisions,
    mcpServers: stores.mcpServers,
    mcpAppCsp: stores.mcpAppCsp,
    mcpConnectionTests,
    tenantSettings: stores.tenantSettings,
    customModels: stores.customModels,
    userSettings: stores.userSettings,
    tenantMembers: stores.tenantMembers,
    githubConnectionService: builtinConnectors.githubConnections,
    integrationStates: stores.integrationStates,
    integrationRegistry: integrations.integrationRegistry,
    integrationDescriptors: integrations.integrationDescriptors,
    approvals: stores.approvals,
    auditEvents: stores.auditEvents,
    adminHistory: stores.adminHistory,
    platformEvents: stores.platformEvents,
    activationTracker: stores.activationTracker,
    toolEvents: stores.toolEvents,
    toolContexts: stores.toolContexts,
    skillBundleStorage: bootstrap.skillBundleStorage,
    skillMarketplace: bootstrap.skillMarketplace,
    dynamicConfig: bootstrap.dynamicConfig,
    mcpAdmin: bootstrap.mcpAdmin,
    managedToolCatalog,
    managedToolFactoryRegistry,
    limits: bootstrap.limits,
    artifactStorage: bootstrap.artifactStorage,
    storageGc: bootstrap.storageGc,
    artifactProcessor: bootstrap.artifactProcessor,
    pdfPagePreviewer: bootstrap.pdfPagePreviewer,
    officePreviewer: bootstrap.officePreviewer,
    runtimeAdapter: deepAgentsAdapter,
    // The same adapter exposed concretely for the admin/health routes that
    // call methods not on the RuntimeAdapter interface (getHealthSnapshot,
    // getRuntimeHealthDetail, invalidateTenantRuntimes). Generic routing goes
    // through `runtimeAdapter` above.
    deepAgentsAdapter,
    tenantOrgSettings: bootstrap.tenantOrgSettings,
    getTenantAnthropicApiKey: bootstrap.getTenantAnthropicApiKey,
    getTenantProviderKey: bootstrap.getTenantProviderKey,
    providerCredentials: bootstrap.providerCredentials,
    piiProtection: pii.piiProtection,
    piiCircuitBreaker: pii.piiCircuitBreaker,
    piiScanRuns: stores.piiScanRuns,
    piiScanJobs: stores.piiScanJobs,
    piiAnalytics: stores.piiAnalytics,
    piiScanJobHandler: pii.piiScanJobHandler,
    piiScanEnqueuer: pii.piiScanEnqueuer,
    pdfOcr: pii.pdfOcr,
    piiImportScopes,
    activeTurns: stores.activeTurns,
    turnBus,
    proxyToolMetadataCache,
    policyRules: stores.policyRules,
    policyDecisions: stores.policyDecisions,
    policyService,
    datasets,
    datasetIngestion,
    applications,
    applicationTriggers,
    applicationActions,
    applicationPolicyGuard,
    applicationExecutor,
    applicationTestRunner,
    applicationAuthoring,
    builtinConnectors,
    overlays
  };
}

export type AppDependencies = ReturnType<typeof buildAppDependencies>;
