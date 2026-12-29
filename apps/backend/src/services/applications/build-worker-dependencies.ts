import type { FastifyBaseLogger } from "fastify";

import { type AppConfig, isMailEnabled } from "../../config.js";
import type { Pool } from "../../lib/db.js";
import { getRedis } from "../../lib/redis.js";
import { createArtifactStorage } from "../artifacts/artifact-storage.js";
import { MailOutbox } from "../mail/mail-outbox.js";
import { McpServerStore } from "../mcp-server-store.js";
import { ProxyToolMetadataCache } from "../mcp/proxy-tool-metadata-cache.js";
import { proxySigningSecret, proxyUpstreamLimits } from "../mcp/proxy-forward.js";
import { RedisPolicyInvalidationBus } from "../policy/policy-cache-invalidation.js";
import { PolicyDecisionStore } from "../policy/policy-decision-store.js";
import { PolicyRuleStore } from "../policy/policy-rule-store.js";
import { PolicyService } from "../policy/policy-service.js";
import { TenantSettingsStore } from "../tenant-settings-store.js";
import { ApplicationActionStore } from "./application-action-store.js";
import {
  CompositeApplicationExecutor,
  E2bApplicationExecutor,
  LocalDuckDbApplicationExecutor
} from "./application-executor.js";
import { ApplicationPolicyGuard } from "./application-policy.js";
import { APPLICATION_ENGINE_VERSION, resolveExecutorTemplateVersion } from "./application-sql.js";
import { ApplicationStore } from "./application-store.js";
import { ApplicationTriggerStore } from "./application-trigger-store.js";
import { DatasetIngestionService } from "./dataset-ingestion.js";
import { DatasetStore } from "./dataset-store.js";
import { applicationCapacity, checkLocalExecutor } from "./execution-capacity.js";

/**
 * Minimal dependency graph for the standalone `application-worker.ts` process.
 * Avoids booting the chat runtime, OAuth connectors, overlays, skills, and
 * HTTP-only stores that the background application worker never uses.
 */
export function buildApplicationWorkerDependencies(input: {
  db: Pool;
  config: AppConfig;
  logger: FastifyBaseLogger;
}) {
  const { db, config, logger } = input;
  const redis = getRedis(config, logger);
  const artifactStorage = createArtifactStorage(config);
  const mcpServers = new McpServerStore(db, config.DATA_ENCRYPTION_SECRET, config.MCP_UPSTREAM_ALLOW_PRIVATE_ADDRESSES);
  const policyRules = new PolicyRuleStore(db);
  const policyDecisions = new PolicyDecisionStore(db);
  const tenantSettings = new TenantSettingsStore(db);
  const policyService = new PolicyService({
    rules: policyRules,
    decisions: policyDecisions,
    logger,
    invalidationBus: redis ? new RedisPolicyInvalidationBus(redis, logger) : undefined
  });

  const proxyToolMetadataCache = new ProxyToolMetadataCache(logger);
  const datasets = new DatasetStore(db, artifactStorage);
  const applicationMail = isMailEnabled(config) ? new MailOutbox({ secret: config.DATA_ENCRYPTION_SECRET }) : null;
  if (config.APPLICATION_LOCAL_EXECUTOR_ENABLED) checkLocalExecutor(config.APPLICATION_LOCAL_EXECUTOR_PYTHON);
  const capacity = applicationCapacity(config, redis, {
    onChange(ready) {
      if (ready) logger.info("E2B report executor check passed");
      else logger.warn("E2B report executor unavailable. Check the API key, template build and provider connectivity.");
    }
  });
  const applications = new ApplicationStore(db, {
    coolingOffMs: config.APPLICATION_APPROVER_COOLING_OFF_MS,
    capacity,
    mail: applicationMail,
    engineVersion: APPLICATION_ENGINE_VERSION,
    templateVersion: resolveExecutorTemplateVersion(config.E2B_TEMPLATE_ID),
    localTemplateVersion: resolveExecutorTemplateVersion("local-duckdb")
  });
  const applicationTriggers = new ApplicationTriggerStore(db, {
    secret: config.DATA_ENCRYPTION_SECRET,
    applications
  });
  const applicationActions = new ApplicationActionStore(db, { mail: applicationMail });
  const applicationPolicyGuard = new ApplicationPolicyGuard({
    rules: policyRules,
    decisions: policyDecisions,
    tenantSettings
  });
  const applicationExecutor = new CompositeApplicationExecutor({
    e2b: new E2bApplicationExecutor({
      onUnavailable: capacity.markE2bUnavailable,
      onStarted: capacity.markE2bStarted,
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
    mcpServers,
    proxyToolMetadataCache,
    signingSecret: proxySigningSecret(config),
    rpcLimits: proxyUpstreamLimits(config, logger),
    maxUploadBytes: config.ARTIFACT_MAX_UPLOAD_BYTES,
    checkSyncAllowed: ({ tenantId, datasetId, serverId, toolName }) =>
      applicationPolicyGuard.checkDatasetSyncPolicy({ tenantId, datasetId, serverId, toolName }),
    logger
  });

  return {
    policyService,
    datasets,
    datasetIngestion,
    applications,
    applicationTriggers,
    applicationActions,
    applicationPolicyGuard,
    capacity,
    applicationExecutor
  };
}
