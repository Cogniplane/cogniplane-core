// Publication state of one Pi Durable session: what the backend has already
// shown in `public.messages`. It is stored in `pi_durable_sessions.publication`
// and changes in the same transaction as the message rows it describes, so a
// crash between the two cannot show output twice or lose it.

import type { TokenUsageRecord } from "../message-store.js";
import { hasModelPrice } from "../token-cost-calculator.js";
import { normalizePiUsage } from "./metered-models.js";

/**
 * One `provider/modelId` bucket of Pi's usage ledger (`Harness.usage()`).
 * `cost` is the sum of the per-call Cogniplane prices that `metered-models.ts`
 * writes on each model result, so a price tier applies per call.
 */
export type UsageCounters = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
};

export type PublicationState = {
  /** The newest root conversation entry that is shown or deliberately skipped. */
  lastEntryId: number;
  /** The task of the newest failed run that the user saw, live or as a notice. */
  lastFailureTaskId?: string;
  /** Model usage of the whole session (subagents included) already recorded in `messages`. */
  usage: Record<string, UsageCounters>;
  /**
   * The assistant row of the interactive turn that runs now, or that stopped
   * before it recorded its end. Output and usage past this state belong to it.
   */
  openMessageId?: string;
};

const COUNTER_KEYS = ["input", "output", "cacheRead", "cacheWrite", "totalTokens", "cost"] as const;

function finiteNonNegative(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Reads a stored state. Returns null for a missing or malformed value. */
export function parsePublicationState(raw: unknown): PublicationState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.lastEntryId !== "number" || !Number.isSafeInteger(value.lastEntryId)) return null;
  const usage: Record<string, UsageCounters> = {};
  if (value.usage && typeof value.usage === "object" && !Array.isArray(value.usage)) {
    for (const [key, counters] of Object.entries(value.usage as Record<string, unknown>)) {
      if (!counters || typeof counters !== "object") continue;
      const c = counters as Record<string, unknown>;
      usage[key] = {
        input: finiteNonNegative(c.input),
        output: finiteNonNegative(c.output),
        cacheRead: finiteNonNegative(c.cacheRead),
        cacheWrite: finiteNonNegative(c.cacheWrite),
        totalTokens: finiteNonNegative(c.totalTokens),
        cost: finiteNonNegative(c.cost)
      };
    }
  }
  return {
    lastEntryId: value.lastEntryId,
    ...(typeof value.lastFailureTaskId === "string" ? { lastFailureTaskId: value.lastFailureTaskId } : {}),
    usage,
    ...(typeof value.openMessageId === "string" ? { openMessageId: value.openMessageId } : {})
  };
}

/** The model buckets of Pi's usage ledger as counters. Tool buckets have no model and no price. */
export function usageCountersOf(ledger: { models: Record<string, unknown> }): Record<string, UsageCounters> {
  const counters: Record<string, UsageCounters> = {};
  for (const [key, raw] of Object.entries(ledger.models)) {
    const u = (raw ?? {}) as Record<string, unknown>;
    const cost = (u.cost ?? {}) as Record<string, unknown>;
    counters[key] = {
      input: finiteNonNegative(u.input),
      output: finiteNonNegative(u.output),
      cacheRead: finiteNonNegative(u.cacheRead),
      cacheWrite: finiteNonNegative(u.cacheWrite),
      totalTokens: finiteNonNegative(u.totalTokens),
      cost: finiteNonNegative(cost.total)
    };
  }
  return counters;
}

/**
 * The larger value of each counter. Pi's ledger only grows, so two snapshots
 * taken at different times merge to the newer one, also when a slower replica
 * writes after a faster one.
 */
export function maxUsage(
  a: Record<string, UsageCounters>,
  b: Record<string, UsageCounters>
): Record<string, UsageCounters> {
  const merged: Record<string, UsageCounters> = {};
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = Object.hasOwn(a, key) ? a[key] : undefined;
    const y = Object.hasOwn(b, key) ? b[key] : undefined;
    const counters = {} as UsageCounters;
    for (const name of COUNTER_KEYS) counters[name] = Math.max(x?.[name] ?? 0, y?.[name] ?? 0);
    Object.defineProperty(merged, key, { value: counters, enumerable: true, writable: true });
  }
  return merged;
}

/**
 * Usage and cost added since `baseline`, normalized as live usage is
 * (`normalizePiUsage`). The cost is the sum of per-call prices from the ledger.
 * It is null when a model with new usage has no price.
 */
export function usageDelta(
  current: Record<string, UsageCounters>,
  baseline: Record<string, UsageCounters>
): { usage: TokenUsageRecord; costUsd: number | null; modelName: string | null } {
  const usage: TokenUsageRecord = {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0
  };
  let costUsd: number | null = 0;
  let modelName: string | null = null;
  for (const [key, now] of Object.entries(current)) {
    const before = Object.hasOwn(baseline, key) ? baseline[key] : undefined;
    const diff = {
      input: Math.max(0, now.input - (before?.input ?? 0)),
      output: Math.max(0, now.output - (before?.output ?? 0)),
      cacheRead: Math.max(0, now.cacheRead - (before?.cacheRead ?? 0)),
      cacheWrite: Math.max(0, now.cacheWrite - (before?.cacheWrite ?? 0)),
      totalTokens: Math.max(0, now.totalTokens - (before?.totalTokens ?? 0))
    };
    const normalized = normalizePiUsage({
      ...diff,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    });
    if (!normalized) continue;
    usage.inputTokens += normalized.inputTokens;
    usage.cachedInputTokens += normalized.cachedInputTokens;
    usage.outputTokens += normalized.outputTokens;
    usage.reasoningOutputTokens += normalized.reasoningOutputTokens;
    usage.totalTokens += normalized.totalTokens;
    const modelId = key.slice(key.indexOf("/") + 1);
    const callCost = hasModelPrice(modelId) ? Math.max(0, now.cost - (before?.cost ?? 0)) : null;
    costUsd = costUsd === null || callCost === null ? null : costUsd + callCost;
    modelName = modelId;
  }
  return { usage, costUsd, modelName };
}
