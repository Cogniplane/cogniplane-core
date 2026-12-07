import { test, expect } from "vitest";
import { isArtifactPiiEligible as sharedIsArtifactPiiEligible } from "@cogniplane/shared-types";

import type { Pool } from "../../lib/db.js";

import {
  ArtifactCursorError,
  ArtifactStore,
  artifactPiiEligibleSql,
  isArtifactPiiEligible,
  type ArtifactPiiDetail,
  type ArtifactRecord
} from "./artifact-store.js";

class CaptureDatabase {
  lastQuery: { text: string; values: unknown[] } | null = null;
  // Rows returned for the next non-bookkeeping query (lets list queries that
  // map results — like listForUser — exercise their post-processing).
  nextRows: Record<string, unknown>[] = [];

  async connect() {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    return {
      async query(text: string, values: unknown[] = []) {
        return self._query(text, values);
      },
      async release() {}
    };
  }

  _query(text: string, values: unknown[] = []) {
    if (
      text === "BEGIN" ||
      text === "COMMIT" ||
      text === "ROLLBACK" ||
      text.startsWith("SELECT set_config")
    ) {
      return { rows: [], rowCount: 0 };
    }
    this.lastQuery = { text, values };
    return { rows: this.nextRows, rowCount: this.nextRows.length };
  }

  async query(text: string, values: unknown[] = []) {
    return this._query(text, values);
  }

  get requiredLastQuery(): { text: string; values: unknown[] } {
    if (!this.lastQuery) {
      throw new Error("Expected the store to issue a query.");
    }
    return this.lastQuery;
  }
}

class GeneratedCreateDatabase extends CaptureDatabase {
  readonly seenQueries: string[] = [];

  override _query(text: string, values: unknown[] = []) {
    this.seenQueries.push(text);
    if (text.includes("pg_current_xact_id()")) {
      return { rows: [{ xid: "42" }], rowCount: 1 };
    }
    if (text.includes("SELECT project_id FROM sessions")) {
      return { rows: [{ project_id: null }], rowCount: 1 };
    }
    if (text.includes("SELECT session_id FROM sessions s")) {
      return { rows: [{ session_id: "session-1" }], rowCount: 1 };
    }
    if (text.includes("INSERT INTO artifacts")) {
      return { rows: [artifactRow()], rowCount: 1 };
    }
    return super._query(text, values);
  }
}

const downloadAudit = (token: { tenantId: string; sessionId: string; userId: string }) => ({
  tenantId: token.tenantId, sessionId: token.sessionId, userId: token.userId,
  type: "artifact_downloaded" as const, payload: {}
});

function artifactRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 1,
    artifact_id: "artifact-1",
    session_id: "session-1",
    user_id: "user-1",
    artifact_type: "upload",
    source_artifact_id: null,
    artifact_name: "report.pdf",
    mime_type: "application/pdf",
    storage_backend: "local",
    storage_key: "user-1/session-1/report.pdf",
    file_size_bytes: 1234,
    checksum_sha256: "",
    status: "ready",
    created_by_type: "user",
    created_by_ref: null,
    detail_json: {},
    created_at: "2026-05-31T00:00:00.000Z",
    // The list query writes this column with utcMicrosText.
    cursor_created_at: new Date(String(overrides.created_at ?? "2026-05-31T00:00:00.000Z")).toISOString().replace("Z", "000Z"),
    updated_at: "2026-05-31T00:00:00.000Z",
    ...overrides
  };
}

test("ArtifactStore.setPiiDetail binds the full PII detail as the JSON patch, scoped to tenant + artifact", async () => {
  const db = new CaptureDatabase();
  const store = new ArtifactStore(db as unknown as Pool);

  await store.setPiiDetail("test-tenant", "artifact-1", {
    status: "scanned",
    modeApplied: "detect",
    scanRunId: "scan-123",
    findingsCount: 2
  });

  expect(db.lastQuery).toBeTruthy();
  // Bound contract: $1 tenant, $2 artifact, $3 the serialized PII patch.
  expect(db.requiredLastQuery.values[0]).toBe("test-tenant");
  expect(db.requiredLastQuery.values[1]).toBe("artifact-1");
  const patch = JSON.parse(String(db.requiredLastQuery.values[2]));
  expect(patch).toEqual({
    status: "scanned",
    modeApplied: "detect",
    scanRunId: "scan-123",
    findingsCount: 2
  });
});

test("ArtifactStore.createGenerated rechecks session upload access and writes its audit event in the insert's transaction", async () => {
  const db = new GeneratedCreateDatabase();
  const store = new ArtifactStore(db as unknown as Pool);

  const artifact = await store.createGenerated({
    tenantId: "test-tenant",
    artifactType: "generated",
    sessionId: "session-1",
    userId: "user-1",
    artifactName: "generated.txt",
    mimeType: "text/plain",
    storageBackend: "local",
    storageKey: "user-1/session-1/generated.txt",
    fileSizeBytes: 1,
    checksumSha256: "checksum",
    status: "ready",
    createdByType: "tool"
  }, (created) => ({
    tenantId: "test-tenant", sessionId: "session-1", userId: "user-1",
    type: "artifact_generated", payload: { artifactId: created.artifactId }
  }));

  expect(artifact.artifactId).toBe("artifact-1");
  expect(db.seenQueries.some((query) => query.includes("upload_project.archived_at IS NULL"))).toBe(true);
  const insertAt = db.seenQueries.findIndex((query) => query.includes("INSERT INTO artifacts"));
  const auditAt = db.seenQueries.findIndex((query) => query.includes("INSERT INTO audit_events"));
  expect(auditAt).toBeGreaterThan(insertAt);
  expect(auditAt).toBeLessThan(db.seenQueries.indexOf("COMMIT"));
});

test("ArtifactStore.setPiiDetail sends only the caller's partial fields as the patch (server-side merge owns the rest)", async () => {
  const db = new CaptureDatabase();
  const store = new ArtifactStore(db as unknown as Pool);

  await store.setPiiDetail("test-tenant", "artifact-1", { status: "transformed" });

  expect(db.lastQuery).toBeTruthy();
  // Only the field the caller passed is sent — the merge semantics live in the
  // DB, so the patch must not be padded with undefined keys that would clobber
  // previously-stored PII detail.
  const patch = JSON.parse(String(db.requiredLastQuery.values[2]));
  expect(patch).toEqual({ status: "transformed" });
});

test("ArtifactStore.consumeDownloadToken binds only the token and gates on token expiry", async () => {
  const db = new CaptureDatabase();
  const store = new ArtifactStore({} as Pool, db as unknown as Pool);

  await store.consumeDownloadToken({ token: "tok-123", audit: downloadAudit });

  expect(db.lastQuery).toBeTruthy();
  // The token is the credential: identity comes from the token row, so the
  // token is the only bound value.
  expect(db.requiredLastQuery.values).toEqual(["tok-123"]);
  // Structural invariant with no fake equivalent: consume must reject expired
  // tokens in SQL so an expired token is never burned (the route surfaces
  // expiry as a repeatable 410). The expiry predicate is the ONLY way to assert
  // this against a query-capturing fake.
  expect(db.requiredLastQuery.text.includes("expires_at > NOW()")).toBe(true);
});

test("ArtifactStore.peekDownloadToken is read-only and omits the expiry filter so the route can answer 410", async () => {
  const db = new CaptureDatabase();
  const store = new ArtifactStore({} as Pool, db as unknown as Pool);

  await store.peekDownloadToken({ token: "tok-123" });

  expect(db.lastQuery).toBeTruthy();
  expect(db.requiredLastQuery.values).toEqual(["tok-123"]);
  // Structural invariants with no DB-backed equivalent in a fake:
  // 1. Peek must NOT mutate the row — a failed storage read later cannot have
  //    already burned the token. The absence of an UPDATE / consumed_at write
  //    is the only observable proof against a query-capturing fake.
  expect(db.requiredLastQuery.text.includes("UPDATE")).toBe(false);
  expect(db.requiredLastQuery.text.includes("consumed_at = NOW()")).toBe(false);
  // 2. Peek deliberately omits the expiry filter (which consume includes) so an
  //    expired-but-unconsumed token still resolves and the route can answer 410.
  expect(db.requiredLastQuery.text.includes("expires_at > NOW()")).toBe(false);
});

test("ArtifactStore peek and consume both gate on the shared download eligibility SQL", async () => {
  const eligible = artifactPiiEligibleSql("artifact");

  const peekDb = new CaptureDatabase();
  await new ArtifactStore({} as Pool, peekDb as unknown as Pool).peekDownloadToken({ token: "tok-123" });
  const consumeDb = new CaptureDatabase();
  await new ArtifactStore({} as Pool, consumeDb as unknown as Pool).consumeDownloadToken({ token: "tok-123", audit: downloadAudit });

  // Redemption re-checks eligibility, so a token minted before a later PII block
  // stops working. Peek and consume share one clause, so a refused request never
  // burns the token. The clause must be the shared one, not a copy of it.
  expect(peekDb.requiredLastQuery.text).toContain(eligible);
  expect(consumeDb.requiredLastQuery.text).toContain(eligible);
  expect(eligible).toContain("artifact.status = 'ready'");
  expect(eligible).toContain("artifact.detail_json->'pii'->>'status'");
});

const PII_STATUSES: NonNullable<ArtifactPiiDetail["status"]>[] = [
  "pending",
  "scanning",
  "scanned",
  "blocked",
  "transformed",
  "failed"
];

function eligibilityInput(
  status: ArtifactRecord["status"],
  pii?: ArtifactPiiDetail
): Pick<ArtifactRecord, "status" | "detail"> {
  return { status, detail: pii ? { pii } : {} };
}

// Every pair of artifact status and PII verdict, with the one answer the rule
// gives. Only a ready artifact with no verdict, or a scanned or transformed
// verdict, is eligible. A failed scan and an unknown verdict fail closed.
const ARTIFACT_STATUSES: ArtifactRecord["status"][] = ["pending", "processing", "ready", "failed", "deleted"];
const ELIGIBLE_WHEN_READY = new Set<string | undefined>([undefined, "scanned", "transformed"]);

test("isArtifactPiiEligible answers every (status, PII status) pair with the allow-list", () => {
  for (const status of ARTIFACT_STATUSES) {
    for (const pii of [undefined, ...PII_STATUSES]) {
      const expected = status === "ready" && ELIGIBLE_WHEN_READY.has(pii);
      expect(isArtifactPiiEligible(eligibilityInput(status, pii ? { status: pii } : undefined)), `${status} / ${pii}`)
        .toBe(expected);
    }
  }
});

test("isArtifactPiiEligible keeps a detect-only verdict and an unscanned record eligible", () => {
  // Findings alone are not a block: detect mode reports them and allows the file.
  expect(
    isArtifactPiiEligible(
      eligibilityInput("ready", { status: "scanned", modeApplied: "detect", findingsCount: 3 })
    )
  ).toBe(true);
  expect(isArtifactPiiEligible({ status: "ready", detail: undefined as never })).toBe(true);
  expect(isArtifactPiiEligible({ status: "ready", detail: { pii: {} } })).toBe(true);
});

test("isArtifactPiiEligible refuses a failed scan and a verdict it does not know", () => {
  expect(isArtifactPiiEligible(eligibilityInput("ready", { status: "failed" }))).toBe(false);
  expect(isArtifactPiiEligible({ status: "ready", detail: { pii: { status: "quarantined" as never } } })).toBe(false);
  expect(isArtifactPiiEligible({ status: "ready", detail: { pii: { status: 1 as never } } })).toBe(false);
});

test("the SQL eligibility predicate names exactly the verdicts the TS predicate allows", () => {
  // The SQL twin cannot run here (the integration suite compares them on a real
  // database). This guards the one thing a fake can: both are built from one list.
  const sql = artifactPiiEligibleSql("a");
  for (const status of PII_STATUSES) {
    const allowed = isArtifactPiiEligible(eligibilityInput("ready", { status }));
    expect(sql.includes(`'${status}'`), status).toBe(allowed);
  }
});

test("the backend rule is the shared rule that the frontend shows", () => {
  // One function, so a frontend copy cannot drift and offer a file the backend refuses.
  expect(isArtifactPiiEligible).toBe(sharedIsArtifactPiiEligible);
});

test("ArtifactStore.listForUser always scopes to tenant + user and excludes deleted/derived", async () => {
  const db = new CaptureDatabase();
  const store = new ArtifactStore(db as unknown as Pool);

  await store.listForUser("tenant-A", "user-1", {});

  expect(db.lastQuery).toBeTruthy();
  // tenant_id=$1, user_id=$2 are the isolation predicates (RLS is tenant-only).
  expect(db.requiredLastQuery.values[0]).toBe("tenant-A");
  expect(db.requiredLastQuery.values[1]).toBe("user-1");
  expect(db.requiredLastQuery.text).toContain("tenant_id = $1");
  expect(db.requiredLastQuery.text).toContain("user_id = $2");
  expect(db.requiredLastQuery.text).toContain("status <> 'deleted'");
  expect(db.requiredLastQuery.text).toContain("artifact_type <> 'derived'");
});

test("ArtifactStore.listForUser default sort is created_desc with id DESC tiebreaker", async () => {
  const db = new CaptureDatabase();
  const store = new ArtifactStore(db as unknown as Pool);

  await store.listForUser("tenant-A", "user-1", {});

  expect(db.requiredLastQuery.text).toContain("ORDER BY created_at DESC, id DESC");
});

test("ArtifactStore.listForUser maps each sort to the correct ORDER BY", async () => {
  const cases: Array<[Parameters<ArtifactStore["listForUser"]>[2]["sort"], string]> = [
    ["created_asc", "ORDER BY created_at ASC, id ASC"],
    ["name_asc", "ORDER BY artifact_name ASC, id ASC"],
    ["name_desc", "ORDER BY artifact_name DESC, id DESC"],
    ["size_desc", "ORDER BY file_size_bytes DESC, id DESC"],
    ["size_asc", "ORDER BY file_size_bytes ASC, id ASC"]
  ];
  for (const [sort, expected] of cases) {
    const db = new CaptureDatabase();
    const store = new ArtifactStore(db as unknown as Pool);
    await store.listForUser("tenant-A", "user-1", { sort });
    expect(db.requiredLastQuery.text).toContain(expected);
  }
});

test("ArtifactStore.listForUser fetches limit+1 rows and trims, emitting a cursor only when there is a next page", async () => {
  const db = new CaptureDatabase();
  // limit=2 → asks for 3; return 3 → hasMore.
  db.nextRows = [
    artifactRow({ id: 3, artifact_id: "a3", created_at: "2026-05-31T03:00:00.000Z" }),
    artifactRow({ id: 2, artifact_id: "a2", created_at: "2026-05-31T02:00:00.000Z" }),
    artifactRow({ id: 1, artifact_id: "a1", created_at: "2026-05-31T01:00:00.000Z" })
  ];
  const store = new ArtifactStore(db as unknown as Pool);

  const result = await store.listForUser("tenant-A", "user-1", { limit: 2 });

  // LIMIT bind is the last value and equals limit + 1.
  expect(db.requiredLastQuery.values[db.requiredLastQuery.values.length - 1]).toBe(3);
  expect(result.items).toHaveLength(2);
  expect(result.items.map((a) => a.artifactId)).toEqual(["a3", "a2"]);
  expect(result.nextCursor).toBeTruthy();
});

test("ArtifactStore.listForUser emits no cursor when the page is not full", async () => {
  const db = new CaptureDatabase();
  db.nextRows = [artifactRow({ id: 1 })];
  const store = new ArtifactStore(db as unknown as Pool);

  const result = await store.listForUser("tenant-A", "user-1", { limit: 50 });
  expect(result.nextCursor).toBeNull();
});

test("ArtifactStore.listForUser round-trips its own cursor and emits the keyset predicate", async () => {
  // Page 1 → mint a cursor.
  const db1 = new CaptureDatabase();
  db1.nextRows = [
    artifactRow({ id: 2, created_at: "2026-05-31T02:00:00.000Z" }),
    artifactRow({ id: 1, created_at: "2026-05-31T01:00:00.000Z" })
  ];
  const store1 = new ArtifactStore(db1 as unknown as Pool);
  const page1 = await store1.listForUser("tenant-A", "user-1", { limit: 1 });
  expect(page1.nextCursor).toBeTruthy();

  // Page 2 → feed the cursor back; it must decode and add the keyset predicate.
  const db2 = new CaptureDatabase();
  const store2 = new ArtifactStore(db2 as unknown as Pool);
  await store2.listForUser("tenant-A", "user-1", { limit: 1, cursor: page1.nextCursor! });

  expect(db2.requiredLastQuery.text).toContain("(created_at, id) < ($");
  expect(db2.requiredLastQuery.text).toContain("::timestamptz");
  expect(db2.requiredLastQuery.values.slice(-3)).toEqual(["2026-05-31T02:00:00.000000Z", 2, 2]);
});

test("ArtifactStore.listForUser rejects a malformed cursor", async () => {
  const db = new CaptureDatabase();
  const store = new ArtifactStore(db as unknown as Pool);

  await expect(
    store.listForUser("tenant-A", "user-1", { cursor: "not-base64-json" })
  ).rejects.toBeInstanceOf(ArtifactCursorError);
});

test("ArtifactStore.listForUser accepts a cursor from before the tag filter", async () => {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const fv = encode({ q: "forecast", type: null, status: null, mimeClass: null });
  const cursor = encode({ k: "2026-01-01T00:00:00.000000Z", id: 1, sort: "created_desc", fv });
  const db = new CaptureDatabase();
  await new ArtifactStore(db as unknown as Pool).listForUser("tenant-A", "user-1", { q: "forecast", cursor });
  expect(db.requiredLastQuery.text).toContain("(created_at, id) <");
});

// Before the cursor held UTC text with six fraction digits, it held
// `created_at::text`: the time zone of the database session, and no zeros at
// the end of the fraction.
test.each([
  ["2026-05-31 02:00:00.123456+00", "2026-05-31T02:00:00.123456Z"],
  ["2026-05-31 02:00:00.12+00", "2026-05-31T02:00:00.120000Z"],
  ["2026-05-31 02:00:00+00", "2026-05-31T02:00:00.000000Z"],
  ["2026-05-30 21:00:00.123456-05", "2026-05-31T02:00:00.123456Z"],
  ["2026-05-31 07:30:00.5+05:30", "2026-05-31T02:00:00.500000Z"],
  ["2027-01-01 00:15:00+01", "2026-12-31T23:15:00.000000Z"]
])("ArtifactStore.listForUser reads the older cursor time %s as %s", async (older, expected) => {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const fv = encode({ q: null, type: null, status: null, mimeClass: null });
  const cursor = encode({ k: older, id: 7, sort: "created_asc", fv });
  const db = new CaptureDatabase();
  await new ArtifactStore(db as unknown as Pool).listForUser("tenant-A", "user-1", { sort: "created_asc", cursor });
  expect(db.requiredLastQuery.values.slice(-3)).toEqual([expected, 7, 51]);
});

// A cursor is client input. Its key and its id go into a cast of the query
// (`::timestamptz`, `::bigint`, `::text`). A value that PostgreSQL refuses
// there fails the query (a 500), so the decoder accepts only the values that
// the store writes. integration/admin-artifact-index.integration.test.ts
// sends some of these values to PostgreSQL and shows that the cast fails.
test.each([
  // Not a time, or not the text that the store writes.
  ["created_desc", { k: "not-a-date" }],
  ["created_desc", { k: "1" }],
  ["created_desc", { k: "Dec 6" }],
  ["created_desc", { k: "2026-05-31" }],
  ["created_desc", { k: "2026-05-31T02:00:00.000Z" }],
  ["created_desc", { k: "2026-05-31 02:00:00.000000 UTC" }],
  ["created_desc", { k: 1780192800000 }],
  // The format is correct and the date is not real.
  ["created_asc", { k: "2026-02-31T00:00:00.000000Z" }],
  ["created_asc", { k: "2026-02-31 00:00:00+00" }],
  ["created_asc", { k: "2026-05-31 24:00:00+00" }],
  ["created_asc", { k: "2026-02-31 00:00:00-05" }],
  ["created_asc", { k: "9999-12-31 23:00:00-05" }],
  // Not an integer that `::bigint` reads.
  ["size_desc", { k: "huge" }],
  ["size_desc", { k: 1.5 }],
  ["size_asc", { k: 1e21 }],
  ["size_asc", { k: 1e30 }],
  // Not text, or text with the NUL character.
  ["name_asc", { k: 42 }],
  ["name_desc", { k: "a\u0000b" }],
  // The id of the row.
  ["name_asc", { id: 1e30 }],
  ["name_asc", { id: 1.5 }],
  ["name_asc", { id: "1" }],
  // A name of Object.prototype is not a sort.
  ["created_desc", { sort: "toString" }],
  ["created_desc", { k: undefined }]
] as const)("ArtifactStore.listForUser rejects the edited %s cursor %j before the query", async (sort, edit) => {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  const fv = encode({ q: null, type: null, status: null, mimeClass: null });
  const valid = { created: "2026-05-31T02:00:00.000000Z", name: "a.txt", size: 5 }[sort.split("_")[0] as "created" | "name" | "size"];
  const db = new CaptureDatabase();
  const store = new ArtifactStore(db as unknown as Pool);

  // The cursor without the edit is valid, so the edit is the cause.
  await store.listForUser("tenant-A", "user-1", { sort, cursor: encode({ k: valid, id: 1, sort, fv }) });
  expect(db.lastQuery).not.toBeNull();
  db.lastQuery = null;

  await expect(
    store.listForUser("tenant-A", "user-1", { sort, cursor: encode({ k: valid, id: 1, sort, fv, ...edit }) })
  ).rejects.toMatchObject({ name: "ArtifactCursorError", reason: "malformed_cursor" });
  expect(db.lastQuery).toBeNull();
});

test("ArtifactStore.listForUser rejects a cursor minted under a different sort", async () => {
  const dbA = new CaptureDatabase();
  dbA.nextRows = [artifactRow({ id: 2 }), artifactRow({ id: 1 })];
  const storeA = new ArtifactStore(dbA as unknown as Pool);
  const page = await storeA.listForUser("tenant-A", "user-1", { limit: 1, sort: "created_desc" });

  const dbB = new CaptureDatabase();
  const storeB = new ArtifactStore(dbB as unknown as Pool);
  await expect(
    storeB.listForUser("tenant-A", "user-1", { sort: "name_asc", cursor: page.nextCursor! })
  ).rejects.toBeInstanceOf(ArtifactCursorError);
});

test("ArtifactStore.listForUser rejects a cursor minted under a different filter set", async () => {
  const dbA = new CaptureDatabase();
  dbA.nextRows = [artifactRow({ id: 2 }), artifactRow({ id: 1 })];
  const storeA = new ArtifactStore(dbA as unknown as Pool);
  const page = await storeA.listForUser("tenant-A", "user-1", { limit: 1, status: ["ready"] });

  const dbB = new CaptureDatabase();
  const storeB = new ArtifactStore(dbB as unknown as Pool);
  await expect(
    storeB.listForUser("tenant-A", "user-1", { status: ["failed"], cursor: page.nextCursor! })
  ).rejects.toBeInstanceOf(ArtifactCursorError);
});

test("ArtifactStore.listForUser escapes LIKE wildcards in q and binds an ILIKE param", async () => {
  const db = new CaptureDatabase();
  const store = new ArtifactStore(db as unknown as Pool);

  await store.listForUser("tenant-A", "user-1", { q: "50%_off" });

  expect(db.requiredLastQuery.text).toContain("artifact_name ILIKE");
  // % and _ are escaped so they are treated literally, wrapped in %…%.
  expect(db.requiredLastQuery.values).toContain("%50\\%\\_off%");
});

test("ArtifactStore.listForUser binds array filters as text[] ANY predicates", async () => {
  const db = new CaptureDatabase();
  const store = new ArtifactStore(db as unknown as Pool);

  await store.listForUser("tenant-A", "user-1", {
    artifactType: ["upload", "generated"],
    status: ["ready"]
  });

  expect(db.requiredLastQuery.text).toContain("artifact_type = ANY($");
  expect(db.requiredLastQuery.text).toContain("status = ANY($");
  expect(db.requiredLastQuery.values).toContainEqual(["upload", "generated"]);
  expect(db.requiredLastQuery.values).toContainEqual(["ready"]);
});

test.each([
  ["created_desc", "2026-05-31T02:00:00.123456Z"],
  ["created_asc", "2026-05-31T02:00:00.123456Z"],
  ["name_asc", "b.txt"],
  ["name_desc", "b.txt"],
  ["size_desc", 42],
  ["size_asc", 42]
] as const)("ArtifactStore.listForUser keys a %s cursor on the last item's sort value", async (sort, expectedKey) => {
  const db = new CaptureDatabase();
  db.nextRows = [
    artifactRow({ id: 9, artifact_id: "a9", artifact_name: "a.txt", file_size_bytes: 7, cursor_created_at: "2026-05-31T01:00:00.000001Z" }),
    artifactRow({ id: 5, artifact_id: "a5", artifact_name: "b.txt", file_size_bytes: 42, cursor_created_at: "2026-05-31T02:00:00.123456Z" }),
    artifactRow({ id: 3, artifact_id: "a3", artifact_name: "c.txt", file_size_bytes: 99 })
  ];

  const page = await new ArtifactStore(db as unknown as Pool).listForUser("tenant-A", "user-1", { sort, limit: 2 });
  const cursor = JSON.parse(Buffer.from(page.nextCursor!, "base64url").toString("utf8")) as { k: unknown; id: number; sort: string };

  // The cursor names the last item on this page (a5), not the extra row fetched to detect more.
  expect(cursor).toMatchObject({ k: expectedKey, id: 5, sort });
});

test("ArtifactStore.listForAdmin scopes to the tenant, with no member and no project predicate", async () => {
  const db = new CaptureDatabase();

  await new ArtifactStore(db as unknown as Pool).listForAdmin("tenant-A", {});

  const { text, values } = db.requiredLastQuery;
  expect(values).toEqual(["tenant-A", 51]);
  expect(text).toContain("tenant_id = $1");
  // Personal and project sessions: the list has no condition on the project.
  expect(text).not.toContain("project_id IS NULL");
  expect(text).not.toContain("project_memberships");
  expect(text).toContain("status <> 'deleted'");
  expect(text).toContain("artifact_type <> 'derived'");
  expect(text).not.toMatch(/AND user_id = \$/);
});

test("ArtifactStore.listForAdmin binds the member filter and the shared filters", async () => {
  const db = new CaptureDatabase();

  await new ArtifactStore(db as unknown as Pool).listForAdmin("tenant-A", {
    userId: "member-1", q: "50%_off", tag: "finance", status: ["ready"], sort: "name_asc", limit: 10
  });

  const { text, values } = db.requiredLastQuery;
  expect(values).toEqual(["tenant-A", "member-1", "%50\\%\\_off%", "finance", ["ready"], 11]);
  expect(text).toContain("user_id = $2");
  expect(text).toContain("artifact_name ILIKE $3");
  expect(text).toContain("$4 = ANY(tags)");
  expect(text).toContain("status = ANY($5::text[])");
  expect(text).toContain("ORDER BY artifact_name ASC, id ASC");
});

test("ArtifactStore.listForAdmin returns each file with its owner's email and its session name", async () => {
  const db = new CaptureDatabase();
  db.nextRows = [
    artifactRow({ id: 3, artifact_id: "a3", user_id: "member-2", user_email: "two@example.test", session_name: "Chat 2",
      session_project_id: "project-1", session_project_name: "Research" }),
    artifactRow({ id: 2, artifact_id: "a2", user_id: "member-1", user_email: null, session_name: null }),
    artifactRow({ id: 1, artifact_id: "a1" })
  ];

  const page = await new ArtifactStore(db as unknown as Pool).listForAdmin("tenant-A", { limit: 2 });

  expect(page.items.map((item) => [item.artifact.artifactId, item.artifact.userId, item.userEmail, item.sessionName])).toEqual([
    ["a3", "member-2", "two@example.test", "Chat 2"],
    ["a2", "member-1", null, ""]
  ]);
  // A file of a project session names its project; a file of a personal chat has none.
  expect(page.items.map((item) => [item.projectId, item.projectName])).toEqual([["project-1", "Research"], [null, null]]);
  expect(page.nextCursor).toBeTruthy();
});

test("ArtifactStore.listForAdmin pages with its own cursor and refuses a cursor of another list or member", async () => {
  const rows = [artifactRow({ id: 2 }), artifactRow({ id: 1 })];
  const mint = async (run: (store: ArtifactStore) => Promise<{ nextCursor: string | null }>) => {
    const db = new CaptureDatabase();
    db.nextRows = rows;
    return (await run(new ArtifactStore(db as unknown as Pool))).nextCursor!;
  };
  const adminCursor = await mint((store) => store.listForAdmin("tenant-A", { limit: 1 }));
  const memberFilterCursor = await mint((store) => store.listForAdmin("tenant-A", { limit: 1, userId: "member-1" }));
  const browserCursor = await mint((store) => store.listForUser("tenant-A", "member-1", { limit: 1 }));

  const db = new CaptureDatabase();
  const store = new ArtifactStore(db as unknown as Pool);
  await store.listForAdmin("tenant-A", { limit: 1, cursor: adminCursor });
  expect(db.requiredLastQuery.text).toContain("(created_at, id) < ($2::timestamptz, $3::bigint)");

  for (const cursor of [memberFilterCursor, browserCursor]) {
    await expect(store.listForAdmin("tenant-A", { limit: 1, cursor }))
      .rejects.toMatchObject({ reason: "cursor_sort_filter_mismatch" });
  }
  await expect(store.listForUser("tenant-A", "member-1", { limit: 1, cursor: adminCursor }))
    .rejects.toMatchObject({ reason: "cursor_sort_filter_mismatch" });
  await expect(store.listForAdmin("tenant-A", { cursor: "not-base64-json" }))
    .rejects.toMatchObject({ reason: "malformed_cursor" });
});
