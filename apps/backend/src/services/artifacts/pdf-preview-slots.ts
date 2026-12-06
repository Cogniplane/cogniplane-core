/**
 * Limits the tool runs of the PDF page preview in this process.
 *
 * - At most `limit` runs at the same time, for all tenants.
 * - One tenant holds at most `maxActivePerTenant` of them. A tenant with
 *   documents that render slowly then cannot hold every slot, so a call of
 *   another tenant does not wait behind those documents.
 * - A free slot goes to the waiting tenants in turn, and the tenant whose run
 *   just ended goes last. In a tenant, calls go in arrival order.
 * - A full wait queue, or a tenant at its own wait limit, is refused at once.
 */
export type PdfPreviewSlotLimits = {
  limit: number;
  maxActivePerTenant: number;
  maxWaiting: number;
  maxWaitingPerTenant: number;
};

export class PdfPreviewSlots {
  private active = 0;
  private waiting = 0;
  private readonly activeByTenant = new Map<string, number>();
  // Waiters per tenant. The map order is the order of the tenants' turns. A
  // tenant with no waiter has no entry.
  private readonly queues = new Map<string, Array<() => void>>();

  constructor(private readonly limits: PdfPreviewSlotLimits) {}

  /**
   * Resolves with true when the caller has a slot and must call `release`.
   * Resolves with false when the call is refused, or when `signal` aborts
   * while the call waits; the caller then has no slot.
   */
  acquire(signal: AbortSignal, tenant: string): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    // No call that could run is waiting: `dispatch` gives a free slot to each
    // waiter whose tenant is under its limit before this point.
    if (this.canRun(tenant)) {
      this.start(tenant);
      return Promise.resolve(true);
    }
    const queue = this.queues.get(tenant) ?? [];
    if (this.waiting >= this.limits.maxWaiting || queue.length >= this.limits.maxWaitingPerTenant) {
      return Promise.resolve(false);
    }
    if (!this.queues.has(tenant)) this.queues.set(tenant, queue);
    return new Promise<boolean>((resolve) => {
      const grant = () => {
        signal.removeEventListener("abort", onAbort);
        resolve(true);
      };
      const onAbort = () => {
        const index = queue.indexOf(grant);
        if (index < 0) return;
        queue.splice(index, 1);
        this.waiting -= 1;
        if (queue.length === 0 && this.queues.get(tenant) === queue) this.queues.delete(tenant);
        resolve(false);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      queue.push(grant);
      this.waiting += 1;
    });
  }

  release(tenant: string): void {
    this.active -= 1;
    const remaining = (this.activeByTenant.get(tenant) ?? 1) - 1;
    if (remaining > 0) this.activeByTenant.set(tenant, remaining);
    else this.activeByTenant.delete(tenant);
    // The tenant whose run ended goes to the end of the turn order.
    const own = this.queues.get(tenant);
    if (own) {
      this.queues.delete(tenant);
      this.queues.set(tenant, own);
    }
    this.dispatch();
  }

  /** Calls that wait for a slot. For tests and diagnostics. */
  waitingCount(): number {
    return this.waiting;
  }

  private canRun(tenant: string): boolean {
    return this.active < this.limits.limit && (this.activeByTenant.get(tenant) ?? 0) < this.limits.maxActivePerTenant;
  }

  private start(tenant: string): void {
    this.active += 1;
    this.activeByTenant.set(tenant, (this.activeByTenant.get(tenant) ?? 0) + 1);
  }

  /** Gives each free slot to the next waiting tenant that is under its own limit. */
  private dispatch(): void {
    while (this.active < this.limits.limit) {
      const next = [...this.queues].find(([tenant]) => this.canRun(tenant));
      if (!next) return;
      const [tenant, queue] = next;
      const grant = queue.shift()!;
      this.waiting -= 1;
      // The tenant goes to the end of the turn order, or leaves it.
      this.queues.delete(tenant);
      if (queue.length > 0) this.queues.set(tenant, queue);
      this.start(tenant);
      grant();
    }
  }
}
