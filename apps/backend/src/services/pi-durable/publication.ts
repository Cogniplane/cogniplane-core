// Publication state of one Pi Durable session: what the backend has already
// shown in `public.messages`. It is stored in `pi_durable_sessions.publication`
// and changes in the same transaction as the message rows it describes, so a
// crash between the two cannot show output twice or lose it.

import type { TokenUsageRecord } from "../message-store.js";
import { normalizePiUsage } from "./metered-models.js";

/**
 * One `provider/modelId` bucket of Pi's usage ledger (`Harness.usage()`).
 * `metered-models.ts` writes the cost of each model result (`ledgerCostOf`), and
 * Pi adds it to the bucket in the commit that records the result:
 * - `cost` is the sum of the per-call Cogniplane prices, so a price tier applies per call;
 * - `unpricedCalls` counts the calls that had no Cogniplane price when they ran.
 */
export type UsageCounters = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
  unpricedCalls: number;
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
  /** Stop or account revocation cancelled the open reply before recovery. */
  suppressReply?: boolean;
};

const COUNTER_KEYS = ["input", "output", "cacheRead", "cacheWrite", "totalTokens", "cost", "unpricedCalls"] as const;

/**
 * The `baseline` value that migration 110 writes for sessions that existed
 * before the publication state. Their Pi history and usage were shown before, so the
 * first publication starts at what Pi holds then (`StoredPublication` "reset").
 */
export const EXISTING_SESSION_BASELINE = "existing";

/**
 * A stored publication state:
 * - "none": nothing is stored (a new session);
 * - "state": a valid state;
 * - "reset": the migration marker of an older session, or a value that is not
 *   valid. The next publication starts at what Pi holds then, so it cannot
 *   show old output again or count old usage twice.
 */
export type StoredPublication =
  | { kind: "none" }
  | { kind: "state"; state: PublicationState }
  | { kind: "reset" };

export function readStoredPublication(raw: unknown): StoredPublication {
  if (raw === null || raw === undefined) return { kind: "none" };
  if ((raw as { baseline?: unknown }).baseline === EXISTING_SESSION_BASELINE) return { kind: "reset" };
  const state = parsePublicationState(raw);
  return state ? { kind: "state", state } : { kind: "reset" };
}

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
        cost: finiteNonNegative(c.cost),
        unpricedCalls: finiteNonNegative(c.unpricedCalls)
      };
    }
  }
  return {
    lastEntryId: value.lastEntryId,
    ...(typeof value.lastFailureTaskId === "string" ? { lastFailureTaskId: value.lastFailureTaskId } : {}),
    usage,
    ...(value.suppressReply === true ? { suppressReply: true } : {}),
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
      cost: finiteNonNegative(cost.total),
      unpricedCalls: finiteNonNegative(cost.input)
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
 * It is null when a call in the delta had no price when it ran. The model name
 * is the model with the most new tokens.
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
  let costUsd = 0;
  let unpriced = false;
  let modelName: string | null = null;
  let modelTokens = 0;
  for (const key of Object.keys(current).sort()) {
    const now = current[key]!;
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
    costUsd += Math.max(0, now.cost - (before?.cost ?? 0));
    if (now.unpricedCalls > (before?.unpricedCalls ?? 0)) unpriced = true;
    if (normalized.totalTokens > modelTokens) {
      modelTokens = normalized.totalTokens;
      modelName = key.slice(key.indexOf("/") + 1);
    }
  }
  return { usage, costUsd: unpriced ? null : costUsd, modelName };
}

/**
 * Plan the cursor and usage change for the open reply. For a successful
 * answer, the caller saves the text in the same fenced transaction.
 * A failed or stopped turn can settle usage even after the lease changes.
 *
 * - "skip", write nothing: the open row is not this turn's row (the turn start
 *   did not record it, or a later publication already took the row), or a newer
 *   execution replaced the lease and this turn committed nothing. The next
 *   publication shows what follows the state.
 * - Superseded (a newer execution replaced the lease): Pi can hold output of
 *   that execution, which no one has shown. The state moves only over the
 *   records this turn committed (`ownBound`), and the open row closes. Usage and
 *   failure stay for the next publication.
 * - Else Pi holds only this turn's output past the state: the state moves to
 *   Pi's newest entry and failure, and the usage since the state goes on the
 *   turn's row. `usage.after` is the baseline when that usage is recorded.
 */
export function turnEndPublication(input: {
  stored: PublicationState | null;
  responseId: string;
  superseded: boolean;
  ownBound: number | undefined;
  snapshot: { latestEntryId: number; failureTaskId: string | undefined; usage: Record<string, UsageCounters> };
}):
  | { kind: "skip" }
  | {
      kind: "advance";
      next: PublicationState;
      usage: { delta: ReturnType<typeof usageDelta>; after: Record<string, UsageCounters> } | null;
    } {
  const { stored, snapshot } = input;
  if (!stored || stored.openMessageId !== input.responseId) return { kind: "skip" };
  const { openMessageId: _closed, suppressReply: _cancelled, ...rest } = stored;
  if (input.superseded) {
    if (input.ownBound === undefined) return { kind: "skip" };
    return { kind: "advance", next: { ...rest, lastEntryId: Math.max(stored.lastEntryId, input.ownBound) }, usage: null };
  }
  const lastFailureTaskId = snapshot.failureTaskId ?? stored.lastFailureTaskId;
  return {
    kind: "advance",
    next: {
      lastEntryId: Math.max(stored.lastEntryId, snapshot.latestEntryId),
      ...(lastFailureTaskId !== undefined ? { lastFailureTaskId } : {}),
      usage: stored.usage
    },
    usage: { delta: usageDelta(snapshot.usage, stored.usage), after: maxUsage(stored.usage, snapshot.usage) }
  };
}
