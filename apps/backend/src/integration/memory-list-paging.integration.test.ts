// Paging of the settings memory list (GET /me/memories) on PostgreSQL (issue
// #45, "Make older memories reachable"). The unit tests read SQL text, so they
// cannot show that keyset pages neither repeat nor skip a row when rows share
// the sort time, that a row updated or deleted between two pages breaks
// nothing, or that a cursor never reads another user's rows. These tests run
// the store and the route as `app_user` under RLS.
//
// Rows go in through the superuser pool with a set `updated_at`, so the tests
// control ties and microsecond differences.

import { randomUUID } from "node:crypto";

import Fastify from "fastify";
import { describe, expect, onTestFinished, test } from "vitest";

import { registerMemoryRoutes } from "../routes/memories.js";
import { AuditEventStore } from "../services/audit-event-store.js";
import {
  encodeMemoryListCursor,
  MemoryStore,
  type MemoryListCursor
} from "../services/memory-store.js";
import { adminDatabaseUrl, appPool, superuserPool } from "./support/database.js";
import { seedMembership, seedTenant, seedUser } from "./support/fixtures.js";

async function seedPerson(tenantId: string): Promise<string> {
  const userId = await seedUser();
  await seedMembership(tenantId, userId, "member");
  return userId;
}

/** Inserts one memory with the given update time. Returns its id. */
async function seedMemory(tenantId: string, userId: string, updatedAt: string, memoryId = `memory_${randomUUID()}`) {
  await superuserPool().query(
    `INSERT INTO agent_memories (memory_id, tenant_id, user_id, slug, content, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6::timestamptz)`,
    [memoryId, tenantId, userId, `fact-${randomUUID().slice(0, 12)}`, `text of ${memoryId}`, updatedAt]
  );
  return memoryId;
}

/** The ids of the user's memories in the order that the list must give. */
async function expectedOrder(tenantId: string, userId: string): Promise<string[]> {
  const result = await superuserPool().query(
    `SELECT memory_id FROM agent_memories WHERE tenant_id = $1 AND user_id = $2
     ORDER BY updated_at DESC, memory_id DESC`,
    [tenantId, userId]
  );
  return result.rows.map((row) => String(row.memory_id));
}

/** Reads all pages. Fails if the pages do not end. */
async function readAllPages(store: MemoryStore, tenantId: string, userId: string, limit: number) {
  const ids: string[] = [];
  let cursor: MemoryListCursor | null = null;
  for (let page = 0; page < 1000; page += 1) {
    const result = await store.list(tenantId, userId, { limit, cursor });
    ids.push(...result.memories.map((memory) => memory.memoryId));
    if (!result.nextCursor) return ids;
    cursor = result.nextCursor;
  }
  throw new Error("The pages did not end.");
}

describe.skipIf(!adminDatabaseUrl())("memory list paging", () => {
  test("pages neither repeat nor skip a row when rows share the update time or differ by one microsecond", async () => {
    const tenantId = await seedTenant();
    const userId = await seedPerson(tenantId);
    for (let index = 0; index < 9; index += 1) await seedMemory(tenantId, userId, "2026-03-01T10:00:00.123456Z");
    for (let index = 0; index < 4; index += 1) await seedMemory(tenantId, userId, "2026-03-01T10:00:00.123457Z");
    for (let index = 0; index < 4; index += 1) await seedMemory(tenantId, userId, "2026-03-01T10:00:00.123455Z");
    const store = new MemoryStore(appPool());

    for (const limit of [1, 2, 4, 5, 17, 18]) {
      expect(await readAllPages(store, tenantId, userId, limit)).toEqual(await expectedOrder(tenantId, userId));
    }
    // A page that ends at the last row has no next cursor.
    const exact = await store.list(tenantId, userId, { limit: 17 });
    expect(exact.memories).toHaveLength(17);
    expect(exact.nextCursor).toBeNull();
    expect(exact.total).toBe(17);
    // The cursor keeps the microseconds of the row.
    const first = await store.list(tenantId, userId, { limit: 1 });
    expect(first.nextCursor?.updatedAt).toBe("2026-03-01T10:00:00.123457Z");
  });

  test("an edit or a delete between two pages gives no error, no repeated row and no endless paging", async () => {
    const tenantId = await seedTenant();
    const userId = await seedPerson(tenantId);
    const ids: string[] = [];
    for (let index = 0; index < 12; index += 1) {
      ids.push(await seedMemory(tenantId, userId, `2026-03-01T10:00:${String(59 - index).padStart(2, "0")}.000000Z`));
    }
    // `ids` is newest first: ids[0..3] are page 1, ids[4..7] page 2, ids[8..11] page 3.
    const store = new MemoryStore(appPool());
    const first = await store.list(tenantId, userId, { limit: 4 });
    expect(first.memories.map((memory) => memory.memoryId)).toEqual(ids.slice(0, 4));

    // The user edits a row of page 1. The agent changes a row of page 3. The
    // user deletes a row of page 2 and the row that the cursor points at.
    const edited = await store.get(tenantId, userId, first.memories[1]!.slug);
    await store.updateByUser(tenantId, userId, ids[1]!, { content: "edited on the page", expectedVersion: edited!.version });
    await superuserPool().query("UPDATE agent_memories SET updated_at = NOW() WHERE memory_id = $1", [ids[9]]);
    await superuserPool().query("DELETE FROM agent_memories WHERE memory_id = ANY($1)", [[ids[5], ids[3]]]);

    const rest: string[] = [];
    let cursor = first.nextCursor;
    for (let page = 0; cursor && page < 10; page += 1) {
      const result = await store.list(tenantId, userId, { limit: 4, cursor });
      rest.push(...result.memories.map((memory) => memory.memoryId));
      cursor = result.nextCursor;
    }
    expect(cursor).toBeNull();
    // The rows below the cursor, less the deleted row. The rows that changed
    // moved above the cursor, so the later pages do not repeat them.
    expect(rest).toEqual([ids[4], ids[6], ids[7], ids[8], ids[10], ids[11]]);

    // A new read from the first page shows the changed rows at the top.
    const again = await readAllPages(store, tenantId, userId, 4);
    expect(again).toEqual(await expectedOrder(tenantId, userId));
    expect(again).toHaveLength(10);
    expect(again.slice(0, 2).sort()).toEqual([ids[1], ids[9]].sort());
  });

  test("the route refuses a malformed cursor with 400 and reads any well-formed one without error", async () => {
    const tenantId = await seedTenant();
    const userId = await seedPerson(tenantId);
    await seedMemory(tenantId, userId, "2026-03-01T10:00:00.000001Z", "m-b");
    await seedMemory(tenantId, userId, "2026-03-01T10:00:00.000001Z", "m-a");
    const app = Fastify();
    onTestFinished(() => app.close());
    app.addHook("preHandler", async (request) => { request.auth = { tenantId, userId, role: "member", isAdmin: false }; });
    await registerMemoryRoutes(app, { memories: new MemoryStore(appPool()), auditEvents: new AuditEventStore(appPool()) });
    const page = (cursor: string) => app.inject(`/me/memories?limit=1&cursor=${encodeURIComponent(cursor)}`);
    const raw = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

    const first = await app.inject("/me/memories?limit=1");
    expect(first.json()).toMatchObject({ total: 2, memories: [{ id: "m-b" }] });
    const second = await page(first.json().nextCursor);
    expect(second.json()).toMatchObject({ memories: [{ id: "m-a" }], nextCursor: null });

    for (const cursor of [
      "garbage",
      raw({ updatedAt: "1", memoryId: "m-a" }),
      raw({ updatedAt: "2026-02-30T00:00:00.000000Z", memoryId: "m-a" }),
      raw({ updatedAt: "2026-03-01T10:00:00.000001Z", memoryId: "m\u0000a" })
    ]) {
      const response = await page(cursor);
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toBe("invalid_cursor");
    }
    // Text that PostgreSQL accepts but that no row holds: the page is empty or
    // holds the rows below it, never an error.
    for (const cursor of [
      { updatedAt: "9999-12-31T23:59:59.999999Z", memoryId: "z" },
      { updatedAt: "1000-01-01T00:00:00.000000Z", memoryId: "' OR 1=1 --" },
      { updatedAt: "2026-03-01T10:00:00.000001Z", memoryId: "m-aé\u{1F600}" }
    ]) {
      const response = await page(encodeMemoryListCursor(cursor));
      expect(response.statusCode).toBe(200);
    }
    expect((await page(encodeMemoryListCursor({ updatedAt: "1000-01-01T00:00:00.000000Z", memoryId: "z" }))).json().memories)
      .toEqual([]);
  });

  test("a cursor reads only the rows of the signed-in user in their organization", async () => {
    const tenantId = await seedTenant();
    const otherTenantId = await seedTenant();
    const alice = await seedPerson(tenantId);
    const bob = await seedPerson(tenantId);
    await seedMembership(otherTenantId, alice, "member");
    // The three users have rows at the same times. The ids are fixed, so the
    // tie on the time is broken the same way on every run: at 10:00:05, the
    // rows of Bob ("m-bob-…") and of the other tenant ("m-other-…") sort above
    // Alice's cursor row ("m-alice-…").
    const run = randomUUID().slice(0, 8);
    for (const second of [5, 4, 3]) {
      const time = `2026-03-01T10:00:0${second}.000000Z`;
      await seedMemory(tenantId, alice, time, `m-alice-${run}-${second}`);
      await seedMemory(tenantId, bob, time, `m-bob-${run}-${second}`);
      await seedMemory(otherTenantId, alice, time, `m-other-${run}-${second}`);
    }
    const store = new MemoryStore(appPool());

    expect(await readAllPages(store, tenantId, alice, 1)).toEqual([5, 4, 3].map((second) => `m-alice-${run}-${second}`));
    expect(await readAllPages(store, otherTenantId, alice, 2)).toEqual([5, 4, 3].map((second) => `m-other-${run}-${second}`));

    // A cursor is a position only. Another user who sends Alice's cursor reads
    // their own rows below that position, never Alice's rows.
    const alicePage = await store.list(tenantId, alice, { limit: 1 });
    expect(alicePage.nextCursor).toEqual({ updatedAt: "2026-03-01T10:00:05.000000Z", memoryId: `m-alice-${run}-5` });
    const bobAfter = await store.list(tenantId, bob, { limit: 10, cursor: alicePage.nextCursor });
    expect(bobAfter.memories.map((memory) => memory.memoryId)).toEqual([`m-bob-${run}-4`, `m-bob-${run}-3`]);
    expect(bobAfter.total).toBe(3);
    const otherTenantAfter = await store.list(otherTenantId, alice, { limit: 10, cursor: alicePage.nextCursor });
    expect(otherTenantAfter.memories.map((memory) => memory.memoryId)).toEqual([`m-other-${run}-4`, `m-other-${run}-3`]);
  });
});
