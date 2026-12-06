import { expect, test } from "vitest";

import { PdfPreviewSlots } from "./pdf-preview-slots.js";

const never = new AbortController().signal;

function slots(limits: Partial<ConstructorParameters<typeof PdfPreviewSlots>[0]> = {}) {
  return new PdfPreviewSlots({ limit: 2, maxActivePerTenant: 1, maxWaiting: 8, maxWaitingPerTenant: 4, ...limits });
}

/** Records the order in which waiting calls get a slot. */
function waitFor(pool: PdfPreviewSlots, tenant: string, order: string[], label = tenant, signal = never) {
  return pool.acquire(signal, tenant).then((held) => {
    if (held) order.push(label);
    return held;
  });
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("one tenant cannot hold every slot, so another tenant runs at once", async () => {
  const pool = slots();

  expect(await pool.acquire(never, "noisy")).toBe(true);
  const order: string[] = [];
  // The second call of the tenant waits, although a slot is free.
  const second = waitFor(pool, "noisy", order, "noisy-2");
  await settle();
  expect(order).toEqual([]);
  expect(pool.waitingCount()).toBe(1);

  // Another tenant takes the free slot without a wait.
  expect(await pool.acquire(never, "other")).toBe(true);

  pool.release("noisy");
  expect(await second).toBe(true);
  expect(pool.waitingCount()).toBe(0);
});

test("a free slot goes to the waiting tenants in turn, and in arrival order in a tenant", async () => {
  const pool = slots({ limit: 1 });
  expect(await pool.acquire(never, "a")).toBe(true);
  const order: string[] = [];
  const waiters = [
    waitFor(pool, "a", order, "a-2"),
    waitFor(pool, "a", order, "a-3"),
    waitFor(pool, "b", order, "b-1"),
    waitFor(pool, "c", order, "c-1")
  ];

  for (const tenant of ["a", "b", "c", "a", "a"]) {
    pool.release(tenant);
    await settle();
  }

  // Tenant a ended a run, so it goes after b and c. Its own calls keep their order.
  expect(await Promise.all(waiters)).toEqual([true, true, true, true]);
  expect(order).toEqual(["b-1", "c-1", "a-2", "a-3"]);
});

test("never runs more than the limit, also when several slots become free", async () => {
  const pool = slots({ limit: 2, maxActivePerTenant: 2 });
  let active = 0;
  let maxActive = 0;
  const run = async (tenant: string) => {
    if (!(await pool.acquire(never, tenant))) return false;
    active += 1;
    maxActive = Math.max(maxActive, active);
    await settle();
    active -= 1;
    pool.release(tenant);
    return true;
  };

  const results = await Promise.all(["a", "a", "b", "b", "c", "a"].map(run));

  expect(results).toEqual(Array(6).fill(true));
  expect(maxActive).toBe(2);
  expect(pool.waitingCount()).toBe(0);
});

test("refuses at once when the queue of the tenant, or the whole queue, is full", async () => {
  const pool = slots({ limit: 1, maxWaiting: 3, maxWaitingPerTenant: 2 });
  expect(await pool.acquire(never, "a")).toBe(true);
  const order: string[] = [];
  const queued = [waitFor(pool, "a", order), waitFor(pool, "a", order)];

  expect(await pool.acquire(never, "a")).toBe(false);
  // Another tenant still has a place, then the whole queue is full.
  const other = waitFor(pool, "b", order);
  expect(await pool.acquire(never, "c")).toBe(false);
  expect(pool.waitingCount()).toBe(3);

  for (const tenant of ["a", "b", "a", "a"]) {
    pool.release(tenant);
    await settle();
  }
  expect(await Promise.all([...queued, other])).toEqual([true, true, true]);
});

test("a call that aborts while it waits leaves the queue and gets no slot", async () => {
  const pool = slots({ limit: 1 });
  expect(await pool.acquire(never, "a")).toBe(true);
  const gone = new AbortController();
  const order: string[] = [];
  const late = new AbortController();
  const aborted = waitFor(pool, "b", order, "b-gone", gone.signal);
  const kept = waitFor(pool, "b", order, "b-kept", late.signal);

  gone.abort();
  expect(await aborted).toBe(false);
  expect(pool.waitingCount()).toBe(1);

  pool.release("a");
  expect(await kept).toBe(true);
  expect(order).toEqual(["b-kept"]);
  // An abort after the call got its slot changes nothing: the caller still releases it.
  late.abort();
  expect(pool.waitingCount()).toBe(0);
  const next = waitFor(pool, "a", order, "a-next");
  await settle();
  expect(order).toEqual(["b-kept"]);
  pool.release("b");
  expect(await next).toBe(true);
});

test("a call whose signal is already aborted gets no slot", async () => {
  const pool = slots();
  expect(await pool.acquire(AbortSignal.abort(), "a")).toBe(false);
  // The slots are all free.
  expect(await pool.acquire(never, "a")).toBe(true);
  expect(await pool.acquire(never, "b")).toBe(true);
});
