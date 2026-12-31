import { describe, expect, test } from "vitest";
import type { DocumentId, EntryId, StorageWrite } from "@earendil-works/pi-durable";
import type { Pool } from "pg";

import { FakePool } from "../../test-helpers/fake-pool.js";
import { PostgresDurableStorage } from "./postgres-durable-storage.js";
import {
  addressKey,
  claimOf,
  isCurrentOnly,
  prepareDocumentActions,
  toSafeInt
} from "./postgres-storage-commit.js";

const FAKE_POOL = {} as Pool;

describe("PostgresDurableStorage unit guards and commit helpers", () => {
  test("open() rejects a fence missing identity fields or naming a different session/tenant", async () => {
    await expect(
      PostgresDurableStorage.open({
        pool: FAKE_POOL,
        tenantId: "t1",
        sessionId: "s1",
        fence: {
          tenantId: "t1",
          sessionId: "s1",
          userId: "u1",
          executionId: "",
          ownerId: "o1",
          runtimeId: "r1"
        }
      })
    ).rejects.toThrow("missing required identity fields");

    await expect(
      PostgresDurableStorage.open({
        pool: FAKE_POOL,
        tenantId: "t1",
        sessionId: "s1",
        fence: {
          tenantId: "t1",
          sessionId: "s2",
          userId: "u1",
          executionId: "e1",
          ownerId: "o1",
          runtimeId: "r1"
        }
      })
    ).rejects.toThrow("does not match its storage session");
  });

  test("fenced writes lock an existing session without a second tenant setup or an insert", async () => {
    const fence = { tenantId: "t1", sessionId: "s1", userId: "u1", executionId: "e1", ownerId: "o1", runtimeId: "r1" };
    const pool = new FakePool()
      .onQuery(/FROM (tenants|sessions|session_executions)\b/, () => ({ rows: [{ ok: 1 }], rowCount: 1 }))
      .onQuery("FROM pi_durable_sessions", () => ({
        rows: [{ next_id: "2", next_seq: "1", wake_active: false, wake_at: null, publication: null }],
        rowCount: 1
      }))
      .onQuery("INSERT INTO pi_durable_sessions", () => ({ rows: [], rowCount: 0 }))
      .onQuery("UPDATE pi_durable_sessions", () => ({ rows: [], rowCount: 1 }));
    const storage = await PostgresDurableStorage.open({ pool: pool.asPool(), tenantId: "t1", sessionId: "s1", fence });
    pool.queries.length = 0;

    await storage.setWake({ active: true });
    const result = await storage.publish({ fenced: true }, async (_client, stored) => ({ next: null, result: stored }));

    expect(result).toEqual({ kind: "none" });
    const sql = pool.queries.map(({ text }) => text);
    expect(sql.filter((text) => text.includes("app.current_tenant_id"))).toHaveLength(2);
    const parentLocks = sql.filter((text) => text.includes("FOR KEY SHARE"));
    expect(parentLocks).toHaveLength(2);
    for (const statement of parentLocks) {
      expect(statement).toMatch(/FROM sessions.*FROM tenants.*FOR KEY SHARE.*FOR KEY SHARE/s);
    }
    expect(sql.filter((text) => /FROM pi_durable_sessions\b.*FOR UPDATE/s.test(text))).toHaveLength(2);
    expect(sql.some((text) => text.includes("INSERT INTO pi_durable_sessions"))).toBe(false);
  });

  test("prepareDocumentActions() rejects duplicate content commands or double retirement in one batch", () => {
    const docId = 10 as DocumentId;
    const baseRecord = {
      id: docId,
      kind: "app.doc",
      scope: { kind: "session" as const }
    };

    const dupContent: StorageWrite[] = [
      { type: "document.create", record: baseRecord, content: { kind: "base", version: 1, value: {} } },
      { type: "document.change", id: docId, content: { kind: "base", version: 1, value: { a: 1 } } }
    ];
    expect(() => prepareDocumentActions(dupContent)).toThrow("more than one content command");

    const dupRetire: StorageWrite[] = [
      { type: "document.retire", id: docId },
      { type: "document.retire", id: docId }
    ];
    expect(() => prepareDocumentActions(dupRetire)).toThrow("retired more than once");
  });

  test("claimOf(), addressKey(), isCurrentOnly(), and toSafeInt() behave consistently", () => {
    const entryId = 42 as EntryId;
    expect(
      claimOf({
        type: "entry",
        value: { id: entryId, conversationId: 1 as never, kind: "app.note" }
      })
    ).toEqual({ id: 42, table: "entry" });

    expect(
      addressKey({ kind: "app.doc", scope: { kind: "session" } })
    ).not.toBe(addressKey({ kind: "app.doc", scope: { kind: "session" }, key: "" }));

    expect(
      isCurrentOnly({
        id: 10 as DocumentId,
        kind: "app.doc",
        scope: { kind: "conversation", conversationId: 1 as never },
        history: "rewindable",
        fork: "asOf",
        createdAt: 1 as never
      })
    ).toBe(false);

    expect(toSafeInt("9007199254740991", "id")).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => toSafeInt("9007199254740992", "id")).toThrow("Invalid safe integer");
  });
});
