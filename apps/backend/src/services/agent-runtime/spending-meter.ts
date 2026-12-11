import { uuidv7 } from "../../lib/uuid.js";
import {
  ModelSpendingError,
  toMicroUsd,
  type ModelSpendingStore,
  type SpendingReservation
} from "../model-spending-store.js";
import { calculateCostUsd } from "../token-cost-calculator.js";
import { isValidTokenCount, type NormalizedUsage } from "./providers/types.js";

/**
 * Transport-boundary spending meter for one turn.
 * - Serializes EVERY model call (root, subagent, compaction) so concurrent
 *   subagents cannot exceed the turn's spending reservation simultaneously.
 * - Runs admission checks (execution + tool-context liveness) before writing
 *   `startCall`, so an already-revoked turn records no failed call.
 * - Fails closed on missing/invalid usage, unknown model price, or failed/aborted calls.
 */
export class SpendingMeter {
  private tail: Promise<void> = Promise.resolve();
  private readonly openCalls = new Map<string, { release: () => void; model: string }>();
  private readonly writes = new Set<Promise<unknown>>();
  private spentMicroUsd = 0;
  private failed = false;
  private closed = false;
  private finishPromise?: Promise<void>;

  constructor(
    private readonly store: Pick<ModelSpendingStore, "startCall" | "completeCall" | "failCall" | "finish">,
    private readonly reservation: SpendingReservation,
    private readonly defaultModelName: string,
    private readonly signal: AbortSignal,
    private readonly admit?: () => Promise<void>
  ) {}

  assertAllowance(): void {
    if (
      this.closed ||
      this.failed ||
      this.signal.aborted ||
      this.spentMicroUsd >= this.reservation.reservedMicroUsd
    ) {
      throw new ModelSpendingError(
        "model_turn_allowance",
        "This turn's model allowance is exhausted or its usage is incomplete. Saved progress remains available."
      );
    }
  }

  /**
   * Acquires the per-turn model serialization gate, runs admission checks,
   * validates model pricing, and commits `startCall`. Caller MUST call either
   * `complete(usage)` or `fail()` on the returned lease in a `finally` path.
   */
  async beginCall(modelName?: string): Promise<{
    callId: string;
    complete: (usage: NormalizedUsage | null) => Promise<void>;
    fail: () => Promise<void>;
  }> {
    const callId = uuidv7();
    const model = modelName || this.defaultModelName;
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });

    let settled = false;
    const releaseOnce = () => {
      if (!settled) {
        settled = true;
        release();
      }
    };

    try {
      await previous;
      await this.admit?.();
      this.assertAllowance();
      if (
        calculateCostUsd(model, {
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          reasoningOutputTokens: 0,
          totalTokens: 0
        }) === null
      ) {
        throw new ModelSpendingError(
          "model_price_unknown",
          "This model has no cost estimate. Choose a priced model while spending limits are enabled."
        );
      }
      await this.track(
        (async () => {
          await this.store.startCall(this.reservation, callId, model);
          this.openCalls.set(callId, { release: releaseOnce, model });
        })()
      );
      this.assertAllowance();
    } catch (error) {
      if (this.openCalls.has(callId)) {
        await this.failCallInternal(callId);
      } else {
        releaseOnce();
      }
      throw error;
    }

    return {
      callId,
      complete: (usage) => this.completeCallInternal(callId, usage),
      fail: () => this.failCallInternal(callId)
    };
  }

  private async completeCallInternal(callId: string, usage: NormalizedUsage | null): Promise<void> {
    const call = this.openCalls.get(callId);
    if (!call) return;
    let costMicroUsd: number | null = null;
    try {
      if (
        usage &&
        isValidTokenCount(usage.inputTokens) &&
        isValidTokenCount(usage.outputTokens) &&
        isValidTokenCount(usage.cachedInputTokens) &&
        isValidTokenCount(usage.reasoningOutputTokens) &&
        isValidTokenCount(usage.totalTokens) &&
        usage.cachedInputTokens <= usage.inputTokens
      ) {
        const usd = calculateCostUsd(call.model, {
          inputTokens: usage.inputTokens,
          cachedInputTokens: usage.cachedInputTokens,
          outputTokens: usage.outputTokens,
          reasoningOutputTokens: usage.reasoningOutputTokens,
          totalTokens: usage.inputTokens + usage.outputTokens
        });
        if (usd !== null) costMicroUsd = toMicroUsd(usd);
      }

      await this.track(this.store.completeCall(this.reservation, callId, costMicroUsd));
      if (costMicroUsd === null) {
        this.failed = true;
        throw new ModelSpendingError(
          "model_usage_unknown",
          "The model did not report complete usage. Saved progress remains available; an administrator must reconcile the spending record."
        );
      }
      this.spentMicroUsd += costMicroUsd;
    } catch (error) {
      this.failed = true;
      throw error;
    } finally {
      this.openCalls.delete(callId);
      call.release();
    }
  }

  private async failCallInternal(callId: string): Promise<void> {
    const call = this.openCalls.get(callId);
    if (!call) return;
    this.failed = true;
    try {
      await this.track(this.store.failCall(this.reservation, callId));
    } finally {
      this.openCalls.delete(callId);
      call.release();
    }
  }

  private async track<T>(write: Promise<T>): Promise<T> {
    this.writes.add(write);
    try {
      return await write;
    } finally {
      this.writes.delete(write);
    }
  }

  finish(): Promise<void> {
    this.closed = true;
    for (const call of this.openCalls.values()) call.release();
    return (this.finishPromise ??= (async () => {
      while (this.writes.size > 0) await Promise.allSettled([...this.writes]);
      const abandoned = [...this.openCalls.keys()];
      this.openCalls.clear();
      try {
        for (const callId of abandoned) {
          await this.store.failCall(this.reservation, callId);
        }
      } finally {
        await this.store.finish(this.reservation);
      }
    })());
  }
}
