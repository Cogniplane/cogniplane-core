import { describe, expect, test } from "vitest";

import { calculateCostUsd } from "../token-cost-calculator.js";
import {
  maxUsage,
  parsePublicationState,
  readStoredPublication,
  turnEndPublication,
  usageCountersOf,
  usageDelta,
  type UsageCounters
} from "./publication.js";

function counters(partial: Partial<UsageCounters>): UsageCounters {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0, unpricedCalls: 0, ...partial };
}

describe("publication", () => {
  test("usageDelta uses the per-call cost from the ledger, so two calls below a price tier stay below it", () => {
    const perCall = calculateCostUsd("gpt-6.2-sol", {
      inputTokens: 150_000,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 150_000
    })!;
    const summed = calculateCostUsd("gpt-6.2-sol", {
      inputTokens: 300_000,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 300_000
    })!;
    // The sum crosses the long-context threshold; each call does not.
    expect(summed).toBeGreaterThan(perCall * 2);

    const current = { "openai/gpt-6.2-sol": counters({ input: 300_000, totalTokens: 300_000, cost: perCall * 2 }) };
    const delta = usageDelta(current, {});
    expect(delta.usage.totalTokens).toBe(300_000);
    expect(delta.costUsd).toBeCloseTo(perCall * 2, 10);
    expect(delta.modelName).toBe("gpt-6.2-sol");
  });

  test("usageDelta subtracts the baseline and marks the cost unknown when a new call had no price", () => {
    const baseline = { "openai/gpt-6.2-sol": counters({ input: 100, output: 10, totalTokens: 110, cost: 0.5 }) };
    const current = {
      "openai/gpt-6.2-sol": counters({ input: 150, output: 20, totalTokens: 170, cost: 0.75 }),
      "custom/no-such-model": counters({ input: 5, totalTokens: 5, unpricedCalls: 1 })
    };
    const delta = usageDelta(current, baseline);
    expect(delta.usage.inputTokens).toBe(55);
    expect(delta.usage.outputTokens).toBe(10);
    expect(delta.usage.totalTokens).toBe(65);
    expect(delta.costUsd).toBeNull();
    // The model with the most new tokens names the delta.
    expect(delta.modelName).toBe("gpt-6.2-sol");

    const priced = usageDelta({ "openai/gpt-6.2-sol": current["openai/gpt-6.2-sol"] }, baseline);
    expect(priced.costUsd).toBeCloseTo(0.25, 10);
    expect(usageDelta(baseline, baseline).usage.totalTokens).toBe(0);
  });

  test("usageDelta keeps a cost unknown when the model got a price after the call", () => {
    // The ledger key names a priced model, but the call ran with no price.
    const current = { "openai/gpt-6.2-sol": counters({ input: 10, totalTokens: 10, unpricedCalls: 1 }) };
    expect(usageDelta(current, {}).costUsd).toBeNull();
    // Unpriced calls before the baseline do not make new priced calls unknown.
    const later = { "openai/gpt-6.2-sol": counters({ input: 30, totalTokens: 30, cost: 0.2, unpricedCalls: 1 }) };
    expect(usageDelta(later, current).costUsd).toBeCloseTo(0.2, 10);
  });

  test("maxUsage keeps the larger value of each counter", () => {
    const a = { "p/m": counters({ input: 10, cost: 0.2 }), "p/a": counters({ output: 1 }) };
    const b = { "p/m": counters({ input: 5, output: 3, cost: 0.3 }) };
    expect(maxUsage(a, b)).toEqual({
      "p/m": counters({ input: 10, output: 3, cost: 0.3 }),
      "p/a": counters({ output: 1 })
    });
  });

  test("usageCountersOf reads the ledger's model buckets and their cost total", () => {
    const ledger = {
      models: {
        "anthropic/claude-sonnet-4-6": {
          input: 80,
          output: 15,
          cacheRead: 2,
          cacheWrite: 1,
          totalTokens: 98,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 }
        },
        "custom/no-price": {
          input: 5,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 6,
          cost: { input: 2, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
        }
      }
    };
    expect(usageCountersOf(ledger)).toEqual({
      "anthropic/claude-sonnet-4-6": counters({ input: 80, output: 15, cacheRead: 2, cacheWrite: 1, totalTokens: 98, cost: 0.01 }),
      "custom/no-price": counters({ input: 5, output: 1, totalTokens: 6, unpricedCalls: 2 })
    });
  });

  test("parsePublicationState accepts a stored state and rejects malformed values", () => {
    expect(parsePublicationState(null)).toBeNull();
    expect(parsePublicationState({ usage: {} })).toBeNull();
    expect(parsePublicationState({ lastEntryId: 1.5, usage: {} })).toBeNull();
    expect(
      parsePublicationState({
        lastEntryId: 7,
        lastFailureTaskId: "task-1",
        openMessageId: "m-1",
        usage: { "p/m": { input: 3, output: "2", cost: -1 } }
      })
    ).toEqual({
      lastEntryId: 7,
      lastFailureTaskId: "task-1",
      openMessageId: "m-1",
      usage: { "p/m": counters({ input: 3, output: 2 }) }
    });
  });

  test("readStoredPublication tells a new session from a marked or malformed one", () => {
    expect(readStoredPublication(null)).toEqual({ kind: "none" });
    expect(readStoredPublication(undefined)).toEqual({ kind: "none" });
    expect(readStoredPublication({ baseline: "existing" })).toEqual({ kind: "reset" });
    expect(readStoredPublication({ lastEntryId: "x" })).toEqual({ kind: "reset" });
    expect(readStoredPublication({ lastEntryId: 3, usage: {} })).toEqual({
      kind: "state",
      state: { lastEntryId: 3, usage: {} }
    });
  });

  describe("turnEndPublication", () => {
    const stored = {
      lastEntryId: 10,
      lastFailureTaskId: "task-old",
      usage: { "p/m": counters({ input: 100, totalTokens: 100, cost: 1 }) },
      openMessageId: "row-1"
    };
    const snapshot = {
      latestEntryId: 30,
      failureTaskId: "task-new",
      usage: { "p/m": counters({ input: 150, totalTokens: 150, cost: 1.5 }) }
    };

    test("skips when the open row is not this turn's row", () => {
      for (const s of [null, { ...stored, openMessageId: undefined }, { ...stored, openMessageId: "row-2" }]) {
        expect(
          turnEndPublication({ stored: s, responseId: "row-1", superseded: false, ownBound: 20, snapshot })
        ).toEqual({ kind: "skip" });
      }
    });

    test("moves to Pi's newest entry and records the usage when the lease is still the turn's lease", () => {
      const plan = turnEndPublication({ stored, responseId: "row-1", superseded: false, ownBound: 20, snapshot });
      expect(plan.kind).toBe("advance");
      if (plan.kind !== "advance") return;
      expect(plan.next).toEqual({ lastEntryId: 30, lastFailureTaskId: "task-new", usage: stored.usage });
      expect(plan.usage?.delta.usage.totalTokens).toBe(50);
      expect(plan.usage?.delta.costUsd).toBeCloseTo(0.5, 10);
      expect(plan.usage?.after).toEqual(snapshot.usage);
    });

    test("moves only over the turn's own records when a newer execution replaced the lease", () => {
      const plan = turnEndPublication({ stored, responseId: "row-1", superseded: true, ownBound: 20, snapshot });
      expect(plan).toEqual({
        kind: "advance",
        next: { lastEntryId: 20, lastFailureTaskId: "task-old", usage: stored.usage },
        usage: null
      });
      expect(
        turnEndPublication({ stored, responseId: "row-1", superseded: true, ownBound: undefined, snapshot })
      ).toEqual({ kind: "skip" });
    });
  });
});
