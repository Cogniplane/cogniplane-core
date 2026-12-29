import type { PolicyEnforcementMode, PolicyRule } from "@cogniplane/shared-types";
import type { PoolClient } from "pg";

import { evaluateApplicationKillSwitch } from "../policy/policy-engine.js";
import type { PolicyDecisionStore } from "../policy/policy-decision-store.js";
import { lockPolicyRulesShared, mapPolicyRuleRow, type PolicyRuleStore } from "../policy/policy-rule-store.js";
import type { TenantSettingsStore } from "../tenant-settings-store.js";

export type ApplicationPolicyCheckResult =
  | { allowed: true; matchedRuleId: string | null; mode: PolicyEnforcementMode }
  | { allowed: false; matchedRuleId: string | null; reason: string; mode: PolicyEnforcementMode };

/**
 * Evaluates Policy Center kill-switch rules for an approved application run (D21).
 *
 * Rules scoped to `scheduled` chat turns do not match `turnContext: "application"`.
 * Once approved at publish time (D19), an application runs autonomously on its
 * manifest unless an explicit `block` rule (or unreadable enabled rule) matches
 * under `enforce` mode — higher-priority chat `allow` / `require_approval` rules
 * cannot neutralize an application `block`.
 */
export class ApplicationPolicyGuard {
  constructor(
    private readonly deps: {
      rules: Pick<PolicyRuleStore, "list">;
      decisions: Pick<PolicyDecisionStore, "record">;
      tenantSettings: Pick<TenantSettingsStore, "get">;
    }
  ) {}

  async checkRunKillSwitch(input: {
    tenantId: string;
    applicationId: string;
    slug: string;
    runId: string;
  }): Promise<ApplicationPolicyCheckResult> {
    const [rules, settings] = await Promise.all([
      this.deps.rules.list(input.tenantId),
      this.deps.tenantSettings.get(input.tenantId)
    ]);
    const mode: PolicyEnforcementMode = settings?.policyEnforcementMode ?? "monitor";

    const evaluation = evaluateApplicationKillSwitch(rules, {
      toolName: input.slug,
      category: "applications",
      severity: "read_only",
      serverId: input.applicationId,
      turnContext: "application"
    });

    if (evaluation.matchedRuleId) {
      const enforced = mode === "enforce" && evaluation.outcome === "block";
      await this.deps.decisions
        .record(
          input.tenantId,
          {
            sessionId: null,
            userId: null,
            runtimeId: input.runId,
            toolName: input.slug,
            toolCategory: "applications",
            severity: "read_only",
            serverId: input.applicationId,
            matchedRuleId: evaluation.matchedRuleId,
            outcome: evaluation.outcome,
            enforced,
            explanation: evaluation.explanation,
            actionSnapshot: {
              turnContext: "application",
              applicationId: input.applicationId,
              runId: input.runId
            }
          },
          (decision) => ({
            tenantId: input.tenantId,
            sessionId: null,
            type: enforced ? "policy.decision.enforced" : "policy.decision.recorded",
            payload: {
              decisionId: decision.decisionId,
              toolName: input.slug,
              serverId: input.applicationId,
              matchedRuleId: evaluation.matchedRuleId,
              outcome: evaluation.outcome,
              enforced
            }
          })
        )
        .catch(() => undefined);
    }

    if (mode === "enforce" && evaluation.outcome === "block") {
      return {
        allowed: false,
        matchedRuleId: evaluation.matchedRuleId,
        reason: evaluation.explanation ?? "Blocked by Policy Center kill-switch rule.",
        mode
      };
    }

    return { allowed: true, matchedRuleId: evaluation.matchedRuleId, mode };
  }

  async checkDatasetSyncPolicy(input: {
    tenantId: string;
    datasetId: string;
    serverId: string;
    toolName: string;
  }): Promise<ApplicationPolicyCheckResult> {
    const [rules, settings] = await Promise.all([
      this.deps.rules.list(input.tenantId),
      this.deps.tenantSettings.get(input.tenantId)
    ]);
    const mode: PolicyEnforcementMode = settings?.policyEnforcementMode ?? "monitor";

    // Evaluate both per-server category (matching proxy policy-gate) and "mcp",
    // failing closed on either "block" or "require_approval" in enforce mode (H1).
    let matchedCategory = input.serverId;
    let evaluation = evaluateApplicationKillSwitch(
      rules,
      {
        toolName: input.toolName,
        category: input.serverId,
        severity: "read_only",
        serverId: input.serverId,
        turnContext: "application"
      },
      { blockRequireApproval: true }
    );
    if (!evaluation.matchedRuleId) {
      const mcpEval = evaluateApplicationKillSwitch(
        rules,
        {
          toolName: input.toolName,
          category: "mcp",
          severity: "read_only",
          serverId: input.serverId,
          turnContext: "application"
        },
        { blockRequireApproval: true }
      );
      if (mcpEval.matchedRuleId) {
        evaluation = mcpEval;
        matchedCategory = "mcp";
      }
    }

    const blocksInEnforce =
      mode === "enforce" && (evaluation.outcome === "block" || evaluation.outcome === "require_approval");

    if (evaluation.matchedRuleId) {
      await this.deps.decisions
        .record(
          input.tenantId,
          {
            sessionId: null,
            userId: null,
            runtimeId: `dataset:${input.datasetId}`,
            toolName: input.toolName,
            toolCategory: matchedCategory,
            severity: "read_only",
            serverId: input.serverId,
            matchedRuleId: evaluation.matchedRuleId,
            outcome: evaluation.outcome,
            enforced: blocksInEnforce,
            explanation: evaluation.explanation,
            actionSnapshot: {
              turnContext: "application",
              datasetId: input.datasetId,
              serverId: input.serverId,
              toolName: input.toolName
            }
          },
          (decision) => ({
            tenantId: input.tenantId,
            sessionId: null,
            type: blocksInEnforce ? "policy.decision.enforced" : "policy.decision.recorded",
            payload: {
              decisionId: decision.decisionId,
              datasetId: input.datasetId,
              toolName: input.toolName,
              serverId: input.serverId,
              matchedRuleId: evaluation.matchedRuleId,
              outcome: evaluation.outcome,
              enforced: blocksInEnforce
            }
          })
        )
        .catch(() => undefined);
    }

    if (blocksInEnforce) {
      return {
        allowed: false,
        matchedRuleId: evaluation.matchedRuleId,
        reason:
          evaluation.outcome === "require_approval"
            ? "Blocked: background dataset ingestion cannot proceed under a require_approval policy rule."
            : evaluation.explanation ?? "Blocked by Policy Center rule.",
        mode
      };
    }

    return { allowed: true, matchedRuleId: evaluation.matchedRuleId, mode };
  }
}

/** A rule on this category stops the external actions of applications, and their reports continue. */
const APPLICATION_ACTION_POLICY = { category: "application_actions", severity: "file_change" } as const;

export async function lockTenantSettingsShared(client: PoolClient, tenantId: string): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended('tenant_settings:' || $1, 0))`, [tenantId]);
}

/**
 * In-transaction Policy Center kill-switch check used inside publication (C2).
 * Acquires the tenant-settings and policy-rule locks in canonical order before
 * evaluating so concurrent mode or rule updates serialize cleanly with output
 * publication.
 */
export async function checkRunKillSwitchInTx(
  client: PoolClient,
  input: {
    tenantId: string;
    applicationId: string;
    slug: string;
    /** Checks the external action of the run, not the read: see APPLICATION_ACTION_POLICY. */
    externalAction?: boolean;
  }
): Promise<ApplicationPolicyCheckResult> {
  await lockTenantSettingsShared(client, input.tenantId);
  await lockPolicyRulesShared(client, input.tenantId);
  const rulesRes = await client.query<Record<string, unknown>>(
    `SELECT * FROM policy_rule WHERE tenant_id = $1 ORDER BY priority ASC, rule_id ASC`,
    [input.tenantId]
  );
  const rules: PolicyRule[] = rulesRes.rows.map(mapPolicyRuleRow);
  const settingsRes = await client.query<{ policy_enforcement_mode: string | null }>(
    `SELECT policy_enforcement_mode FROM tenant_settings WHERE tenant_id = $1`,
    [input.tenantId]
  );
  const mode: PolicyEnforcementMode =
    settingsRes.rows[0]?.policy_enforcement_mode === "enforce" ? "enforce" : "monitor";

  const evaluation = evaluateApplicationKillSwitch(rules, {
    toolName: input.slug,
    ...(input.externalAction ? APPLICATION_ACTION_POLICY : { category: "applications", severity: "read_only" as const }),
    serverId: input.applicationId,
    turnContext: "application"
  });

  if (mode === "enforce" && evaluation.outcome === "block") {
    return {
      allowed: false,
      matchedRuleId: evaluation.matchedRuleId,
      reason: evaluation.explanation ?? "Blocked by Policy Center kill-switch rule.",
      mode
    };
  }
  return { allowed: true, matchedRuleId: evaluation.matchedRuleId, mode };
}
