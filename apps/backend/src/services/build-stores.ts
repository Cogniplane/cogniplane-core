import { envSchema } from "../config.js";
import { ModelSpendingStore } from "./model-spending-store.js";
import { ProjectStore } from "./project-store.js";
import { PersonalCapabilityStore } from "./personal-capability-store.js";
import { PersonalSkillStore } from "./skills/personal-skill-store.js";
import { OrganizationSkillSubmissionStore } from "./skills/organization-skill-submission-store.js";
import { SkillReleaseImpactStore } from "./skills/skill-release-impact-store.js";
import { ProjectSkillStore } from "./skills/project-skill-store.js";
import { ProjectMemberStore } from "./project-member-store.js";
import { SessionExecutionStore } from "./session-execution-store.js";
import type { FastifyBaseLogger } from "fastify";

import type { Pool } from "../lib/db.js";
import { ArtifactStore } from "./artifacts/artifact-store.js";
import { ApprovalStore } from "./auth/approval-store.js";
import { ActivationTracker } from "./activation-tracker.js";
import { AdminHistoryStore } from "./admin-history-store.js";
import { AuditEventStore } from "./audit-event-store.js";
import { PlatformEventStore } from "./platform-event-store.js";
import { TenantSettingsStore } from "./tenant-settings-store.js";
import { CustomModelStore } from "./custom-model-store.js";
import { IntegrationStateStore } from "./integrations/integration-state-store.js";
import { MemoryStore } from "./memory-store.js";
import { MessageStore } from "./message-store.js";
import { MemberMcpCredentialStore } from "./member-mcp-credential-store.js";
import { McpServerStore } from "./mcp-server-store.js";
import { McpAppCspStore } from "./mcp/mcp-app-csp-store.js";
import { PiiAnalyticsStore } from "./pii/pii-analytics-store.js";
import { PiiScanJobStore } from "./pii/pii-scan-job-store.js";
import { PiiScanRunStore } from "./pii/pii-scan-run-store.js";
import { PolicyRuleStore } from "./policy/policy-rule-store.js";
import { PolicyDecisionStore } from "./policy/policy-decision-store.js";
import { ActiveTurnsRegistry, deriveStaleAfterMs } from "./active-turns-registry.js";
import { RuntimeSessionStore } from "./runtime/runtime-session-store.js";
import { SessionStore } from "./session-store.js";
import { SkillConfigStore } from "./skills/skill-config-store.js";
import { SkillRevisionStore } from "./skills/skill-revision-store.js";
import { ToolEventStore } from "./tool-event-store.js";
import { ToolExecutionContextStore } from "./auth/tool-execution-context-store.js";
import { TenantMemberStore } from "./tenant-member-store.js";
import { UserSettingsStore } from "./user-settings-store.js";
import { ProjectFileStore } from "./project-file-store.js";

export function buildStores(
  db: Pool,
  schedulerDb: Pool,
  privilegedDb: Pool,
  logger: FastifyBaseLogger,
  // Keep this as a structural subset rather than the whole AppConfig. The
  // timers govern store cleanup and the encryption secret protects MCP
  // upstream credentials at rest.
  timers?: {
    E2B_SANDBOX_TIMEOUT_MS: number;
    TOOL_CONTEXT_TTL_MS: number;
    SESSION_TRASH_RETENTION_DAYS?: number;
    DATA_ENCRYPTION_SECRET: string;
    MCP_UPSTREAM_ALLOW_PRIVATE_ADDRESSES?: boolean;
    MODEL_SPENDING_MONTHLY_LIMIT_USD?: number;
    MODEL_SPENDING_TURN_RESERVATION_USD?: number;
  },
  // `app_user` pool for the checks of a running turn (createTurnControlDatabase).
  // Tests and tools that do not pass one share `db`.
  turnControlDb: Pool = db
) {
  const sessions = new SessionStore(db, schedulerDb, {
    retentionDays: timers?.SESSION_TRASH_RETENTION_DAYS,
  });
  const messages = new MessageStore(db);
  const memories = new MemoryStore(db);
  const activeTurns = new ActiveTurnsRegistry(timers ? deriveStaleAfterMs(timers) : undefined);
  const artifacts = new ArtifactStore(db, privilegedDb);
  const piiScanRuns = new PiiScanRunStore(db);
  const piiScanJobs = new PiiScanJobStore(db, schedulerDb);
  const piiAnalytics = new PiiAnalyticsStore(db);
  // One id names this process as the owner of its leases and its runtime rows.
  const executions = new SessionExecutionStore(db, undefined, turnControlDb);
  const runtimeSessions = new RuntimeSessionStore(db, executions.ownerId);
  const skills = new SkillConfigStore(db);
  const skillRevisions = new SkillRevisionStore(db, skills);
  if (!timers?.DATA_ENCRYPTION_SECRET) {
    throw new Error("DATA_ENCRYPTION_SECRET is required to construct McpServerStore.");
  }
  const mcpServers = new McpServerStore(db, timers.DATA_ENCRYPTION_SECRET, timers.MCP_UPSTREAM_ALLOW_PRIVATE_ADDRESSES);
  const tenantSettings = new TenantSettingsStore(db);
  const customModels = new CustomModelStore(db);
  const userSettings = new UserSettingsStore(db, schedulerDb);
  const tenantMembers = new TenantMemberStore(db);
  const approvals = new ApprovalStore(db);
  const auditEvents = new AuditEventStore(db);
  const platformEvents = new PlatformEventStore(db);
  const activationTracker = new ActivationTracker(db, logger);
  const toolEvents = new ToolEventStore(db);
  // Every tool call of a running turn checks its context: same pool as the lease.
  const toolContexts = new ToolExecutionContextStore(turnControlDb);
  const integrationStates = new IntegrationStateStore(db);
  const policyRules = new PolicyRuleStore(db);
  const policyDecisions = new PolicyDecisionStore(db);

  return {
    modelSpending: new ModelSpendingStore(db, {
      monthlyLimitUsd: timers?.MODEL_SPENDING_MONTHLY_LIMIT_USD ?? null,
      turnReservationUsd: timers?.MODEL_SPENDING_TURN_RESERVATION_USD ?? envSchema.shape.MODEL_SPENDING_TURN_RESERVATION_USD.parse(undefined)
    }),
    executions,
    projects: new ProjectStore(db),
    personalCapabilities: new PersonalCapabilityStore(db),
    personalSkills: new PersonalSkillStore(db),
    organizationSkillSubmissions: new OrganizationSkillSubmissionStore(db),
    skillReleaseImpact: new SkillReleaseImpactStore(db),
    projectSkills: new ProjectSkillStore(db),
    projectFiles: new ProjectFileStore(db, logger, privilegedDb),
    projectMembers: new ProjectMemberStore(db),
    sessions,
    messages,
    memories,
    activeTurns,
    artifacts,
    piiScanRuns,
    piiScanJobs,
    piiAnalytics,
    runtimeSessions,
    skills,
    skillRevisions,
    mcpServers,
    mcpAppCsp: new McpAppCspStore(db),
    memberMcpCredentials: new MemberMcpCredentialStore(db, timers.DATA_ENCRYPTION_SECRET),
    tenantSettings,
    customModels,
    userSettings,
    tenantMembers,
    approvals,
    auditEvents,
    adminHistory: new AdminHistoryStore(db),
    platformEvents,
    activationTracker,
    toolEvents,
    toolContexts,
    integrationStates,
    policyRules,
    policyDecisions
  };
}

export type Stores = ReturnType<typeof buildStores>;
