import { describe, expect, test } from "vitest";

import { calculateCostUsd } from "../token-cost-calculator.js";
import { maxUsage, parsePublicationState, usageCountersOf, usageDelta, type UsageCounters } from "./publication.js";

function counters(partial: Partial<UsageCounters>): UsageCounters {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0, ...partial };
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

  test("usageDelta subtracts the baseline and marks the cost unknown for a model with no price", () => {
    const baseline = { "openai/gpt-6.2-sol": counters({ input: 100, output: 10, totalTokens: 110, cost: 0.5 }) };
    const current = {
      "openai/gpt-6.2-sol": counters({ input: 150, output: 20, totalTokens: 170, cost: 0.75 }),
      "custom/no-such-model": counters({ input: 5, totalTokens: 5 })
    };
    const delta = usageDelta(current, baseline);
    expect(delta.usage.inputTokens).toBe(55);
    expect(delta.usage.outputTokens).toBe(10);
    expect(delta.usage.totalTokens).toBe(65);
    expect(delta.costUsd).toBeNull();

    const priced = usageDelta({ "openai/gpt-6.2-sol": current["openai/gpt-6.2-sol"] }, baseline);
    expect(priced.costUsd).toBeCloseTo(0.25, 10);
    expect(usageDelta(baseline, baseline).usage.totalTokens).toBe(0);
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
        }
      }
    };
    expect(usageCountersOf(ledger)).toEqual({
      "anthropic/claude-sonnet-4-6": counters({ input: 80, output: 15, cacheRead: 2, cacheWrite: 1, totalTokens: 98, cost: 0.01 })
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
});
