import { describe, expect, test } from "vitest";
import type { DocumentId, EntryId, StorageWrite } from "@earendil-works/pi-durable";
import type { Pool } from "pg";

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
