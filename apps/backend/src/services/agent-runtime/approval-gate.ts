// Unified inline approval gating matrix + Policy Center proof generation.
// Eliminates LangGraph `interruptOn`, `PolicyProofLedger` call-id smuggling,
// and keyed `Command` resume payloads.

import type { PolicyEnforcementMode, PolicyTurnContext } from "@cogniplane/shared-types";

import { deriveActionSeverity } from "../mcp/policy-gate.js";
import {
  createPolicyApprovalProof,
  stripPolicyApprovalMetadata,
  withoutPolicyApprovalMetadata,
  type PolicyApprovalProof
} from "../policy/policy-approval-proof.js";
import type { PolicyService } from "../policy/policy-service.js";
import { MUTATING_BUILTIN_TOOLS, READ_ONLY_BUILTIN_TOOLS } from "./tools.js";

export type { PolicyApprovalProof };

export type McpToolFacts = {
  readOnly: boolean;
  category: string;
  fromManagedServer: boolean;
  requiresUserApproval: boolean;
};

export type TurnPolicyContext = {
  toolContextId: string;
  turnContext: PolicyTurnContext;
  enforcementMode: PolicyEnforcementMode;
};

export type ApprovalSettings = {
  gate: boolean;
  autoApproveReadOnly: boolean;
  readOnlyToolNames: string[];
};

export type PendingApprovalAction = {
  name: string;
  args: Record<string, unknown>;
  /** Provider-issued tool call ID (root unique calls only; undefined for subagent or duplicate-ID calls). */
  modelCallId?: string;
  /** Server-minted UUIDv7 card ID (root unique calls only; undefined for subagent or duplicate-ID calls). */
  toolCallId?: string;
  policyApproval?: PolicyApprovalProof;
};

export type ApprovalDecision = { type: "approve" } | { type: "reject"; message?: string };

export type GateEvaluationResult = {
  needsApproval: boolean;
  policyApproval?: PolicyApprovalProof;
  cleanArgs: Record<string, unknown>;
};

const MUTATING_SET: ReadonlySet<string> = new Set(MUTATING_BUILTIN_TOOLS);
const READ_ONLY_SET: ReadonlySet<string> = new Set(READ_ONLY_BUILTIN_TOOLS);
const DURABLE_WRITE_EXPLANATION =
  "This action saves data for later sessions, so it always needs your approval of the exact arguments.";

/**
 * Evaluates whether a single proposed tool call requires human approval and
 * mints a single-use Policy Center / durable-write proof bound to the exact
 * tool, server, toolContextId, and canonical argument hash.
 *
 * Security invariants preserved verbatim:
 * - Always strips `__cogniplanePolicyApproval` / `policyApprovalId` from model args.
 * - Managed tools with `requiresUserApproval` ALWAYS prompt in interactive turns
 *   (unless an enforced Policy Center block refuses them), even when approvalPolicy="never".
 * - Proxy tools NEVER inherit managed read-only auto-approve exemptions.
 * - Scheduled turns return `nativeFallback` for Policy Center / skip durable-write
 *   prompts so the gateway refuses them and logs the authoritative Policy Center decision.
 */
export async function evaluateToolApprovalGate(input: {
  tenantId: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  approvals?: ApprovalSettings;
  mcpToolNames: ReadonlySet<string>;
  mcpToolServers: ReadonlyMap<string, string>;
  mcpToolFacts: ReadonlyMap<string, McpToolFacts>;
  policyService?: Pick<PolicyService, "evaluate">;
  policyContext: TurnPolicyContext | null;
}): Promise<GateEvaluationResult> {
  stripPolicyApprovalMetadata(input.args);
  const cleanArgs = withoutPolicyApprovalMetadata(input.args);

  const { toolName, approvals, mcpToolNames, mcpToolServers, mcpToolFacts, policyService, policyContext } = input;

  // Plan, subagent dispatch (inner calls gated individually), and render_ui are never gated.
  if (toolName === "write_todos" || toolName === "task" || toolName === "render_ui") {
    return { needsApproval: false, cleanArgs };
  }

  // Built-in tools
  if (!mcpToolNames.has(toolName)) {
    if (!approvals?.gate) return { needsApproval: false, cleanArgs };
    if (MUTATING_SET.has(toolName)) return { needsApproval: true, cleanArgs };
    if (READ_ONLY_SET.has(toolName)) return { needsApproval: !approvals.autoApproveReadOnly, cleanArgs };
    return { needsApproval: false, cleanArgs };
  }

  // MCP gateway tools
  const serverId = mcpToolServers.get(toolName);
  const facts = mcpToolFacts.get(toolName);
  const readOnlyBypass = new Set(
    approvals?.autoApproveReadOnly
      ? approvals.readOnlyToolNames.filter((name) => mcpToolFacts.get(name)?.fromManagedServer)
      : []
  );
  const nativeApproval = Boolean(approvals?.gate && !readOnlyBypass.has(toolName));

  const runPolicyEval = async () => {
    if (!policyService || !policyContext || !serverId || !facts) return null;
    return policyService.evaluate(input.tenantId, {
      toolName,
      category: facts.category,
      severity: deriveActionSeverity(toolName, facts.readOnly),
      serverId,
      turnContext: policyContext.turnContext
    });
  };

  // Durable writes (e.g. memory_save): always require exact-argument proof in interactive turns.
  if (facts?.requiresUserApproval && serverId) {
    if (policyContext?.turnContext !== "interactive") {
      return { needsApproval: false, cleanArgs };
    }
    const evaluation = await runPolicyEval();
    if (evaluation && policyContext.enforcementMode === "enforce" && evaluation.gating && evaluation.outcome === "block") {
      return { needsApproval: false, cleanArgs };
    }
    return {
      needsApproval: true,
      cleanArgs,
      policyApproval: createPolicyApprovalProof({
        toolContextId: policyContext.toolContextId,
        toolCallId: input.toolCallId,
        toolName,
        serverId,
        args: cleanArgs,
        ruleId: null,
        explanation: DURABLE_WRITE_EXPLANATION
      })
    };
  }

  // Policy Center evaluation (interactive turns only; scheduled turns fall back to native rule / gateway).
  if (policyService && policyContext && policyContext.turnContext !== "scheduled" && serverId) {
    const evaluation = await runPolicyEval();
    if (
      evaluation &&
      policyContext.enforcementMode === "enforce" &&
      evaluation.gating &&
      evaluation.outcome === "require_approval"
    ) {
      return {
        needsApproval: true,
        cleanArgs,
        policyApproval: createPolicyApprovalProof({
          toolContextId: policyContext.toolContextId,
          toolCallId: input.toolCallId,
          toolName,
          serverId,
          args: cleanArgs,
          ruleId: evaluation.matchedRuleId,
          explanation: evaluation.explanation ?? "Action requires approval."
        })
      };
    }
  }

  return { needsApproval: nativeApproval, cleanArgs };
}
