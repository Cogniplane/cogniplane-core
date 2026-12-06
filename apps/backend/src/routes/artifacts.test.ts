import { skipUploadScan } from "../test-helpers/composition-stubs.js";
import multipart from "@fastify/multipart";
import Fastify from "fastify";
import { describe, test, expect, vi } from "vitest";
import { ArtifactEnvelopeSchema } from "@cogniplane/shared-types";

import { handleAppError } from "../app.js";
import { registerArtifactRoutes } from "./artifacts.js";
import { ArtifactCursorError } from "../services/artifacts/artifact-store.js";
import { OfficePreviewError } from "../services/artifacts/office-previewer.js";
import { PdfPreviewError } from "../services/artifacts/pdf-page-previewer.js";
import { FakePool } from "../test-helpers/fake-pool.js";
import { InMemoryAuditEventStore } from "../test-helpers/in-memory-audit-events.js";
import { createTestConfig } from "../test-helpers/test-config.js";

type FakeTokenRow = {
  token: string;
  tenantId: string;
  artifactId: string;
  sessionId: string;
  userId: string;
  storageBackend: "local";
  storageKey: string;
  fileName: string;
  contentType: string;
  expiresAt: string;
  createdAt: string;
  consumedAt: string | null;
};

function makeRow(overrides: Partial<FakeTokenRow> = {}): FakeTokenRow {
  const now = Date.now();
  return {
    token: "tok-1",
    tenantId: "tenant-A",
    artifactId: "artifact-1",
    sessionId: "session-1",
    userId: "user-1",
    storageBackend: "local",
    storageKey: "tenant-A/artifact-1.bin",
    fileName: "report.bin",
    contentType: "application/octet-stream",
    expiresAt: new Date(now + 60_000).toISOString(),
    createdAt: new Date(now).toISOString(),
    consumedAt: null,
    ...overrides
  };
}

function toRecord(row: FakeTokenRow) {
  return {
    token: row.token,
    tenantId: row.tenantId,
    artifactId: row.artifactId,
    sessionId: row.sessionId,
    userId: row.userId,
    storageBackend: row.storageBackend,
    storageKey: row.storageKey,
    fileName: row.fileName,
    contentType: row.contentType,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt
  };
}

function buildApp(opts: {
  initialRows: FakeTokenRow[];
  auth: { userId: string; tenantId: string; role: "owner" | "admin" | "member" };
  openReadStream?: (storageKey: string) => Promise<{ stream: unknown; fileSizeBytes: number }>;
}) {
  const rows = new Map(opts.initialRows.map((row) => [row.token, row]));
  const audit = new InMemoryAuditEventStore();

  const stores = {
    piiScanEnqueuer: skipUploadScan,
    sessions: { async getOwned() { return null; }, async getReadable() { return null; } },
    messages: { async getOwned() { return null; } },
    artifacts: {
      async getReadable() { return null; },
      async create() { throw new Error("not used"); },
      async listBySession() { return []; },
      async createDownloadToken() { throw new Error("not used"); },
      // Mirrors the SQL gating: unknown and already-consumed tokens match no
      // rows. Does NOT consume and does NOT filter on expiry (the route turns
      // expiry into a 410).
      async peekDownloadToken(input: { token: string }) {
        const row = rows.get(input.token);
        if (!row) return null;
        if (row.consumedAt !== null) return null;
        return toRecord(row);
      },
      // Same gating as peek plus the single-use flip and `expires_at > NOW()`
      // predicate — an expired token is never consumed. The audit event is
      // written in the consume's transaction: when it fails, the token stays.
      async consumeDownloadToken(input: {
        token: string;
        audit: (token: ReturnType<typeof toRecord>) => Parameters<InMemoryAuditEventStore["create"]>[0];
      }) {
        const row = rows.get(input.token);
        if (!row) return null;
        if (row.consumedAt !== null) return null;
        if (new Date(row.expiresAt).getTime() <= Date.now()) return null;
        await audit.create(input.audit(toRecord(row)));
        row.consumedAt = new Date().toISOString();
        return toRecord(row);
      }
    },
    storage: {
      openReadStream:
        opts.openReadStream ??
        (async () => {
          const { Readable } = await import("node:stream");
          return { stream: Readable.from([Buffer.from("PAYLOAD")]), fileSizeBytes: 7 };
        })
    },
    processor: { async extractArtifactText() { return null; } }
  };

  const app = Fastify();
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId: opts.auth.userId,
      tenantId: opts.auth.tenantId,
      isAdmin: opts.auth.role !== "member",
      role: opts.auth.role
    };
  });
  return { app, stores, audit, rows };
}

test("GET /downloads/:token streams once, then returns 404 on replay (single-use)", async () => {
  const { app, stores } = buildApp({
    initialRows: [makeRow()],
    auth: { userId: "user-1", tenantId: "tenant-A", role: "member" }
  });
  await registerArtifactRoutes(app, stores as never);
  await app.ready();

  const first = await app.inject({ method: "GET", url: "/downloads/tok-1" });
  expect(first.statusCode).toBe(200);
  expect(first.body).toBe("PAYLOAD");

  const second = await app.inject({ method: "GET", url: "/downloads/tok-1" });
  expect(second.statusCode).toBe(404);
  expect(second.json().error).toBe("download_not_found");

  await app.close();
});

// New objects have a tenant segment first. Rows written before it keep their
// key, so readers use the stored key as it is and never rebuild it.
const STORED_KEY_LAYOUTS = [
  ["the layout before the tenant segment", "user-1/session-1/0196f7ca-8d4b-7a70-9f3f-aaaaaaaaaaaa.bin"],
  ["the tenant layout", "tenant-A/user-1/session-1/0196f7ca-8d4b-7a70-9f3f-bbbbbbbbbbbb.bin"]
] as const;

test.each(STORED_KEY_LAYOUTS)("GET /downloads/:token reads a stored key in %s unchanged", async (_label, storageKey) => {
  const opened: string[] = [];
  const { app, stores } = buildApp({
    initialRows: [makeRow({ storageKey })],
    auth: { userId: "user-1", tenantId: "tenant-A", role: "member" },
    openReadStream: async (key) => {
      opened.push(key);
      const { Readable } = await import("node:stream");
      return { stream: Readable.from([Buffer.from("PAYLOAD")]), fileSizeBytes: 7 };
    }
  });
  await registerArtifactRoutes(app, stores as never);
  await app.ready();

  const response = await app.inject({ method: "GET", url: "/downloads/tok-1" });

  expect(response.statusCode).toBe(200);
  expect(opened).toEqual([storageKey]);
  await app.close();
});

test("GET /downloads/:token takes identity from the token, not from request.auth", async () => {
  // The route is public: browser navigations and <img> tags cannot send the
  // Bearer header. Whatever the auth hook set, the audit event names the token
  // user, and the SQL gate checks that user's current session access.
  const { app, stores, rows, audit } = buildApp({
    initialRows: [makeRow({ tenantId: "tenant-A", userId: "user-1" })],
    auth: { userId: "someone-else", tenantId: "tenant-B", role: "member" }
  });
  await registerArtifactRoutes(app, stores as never);
  await app.ready();

  const response = await app.inject({ method: "GET", url: "/downloads/tok-1" });
  expect(response.statusCode).toBe(200);
  expect(response.body).toBe("PAYLOAD");
  expect(rows.get("tok-1")?.consumedAt).not.toBeNull();
  const event = audit.events.find((entry) => entry.type === "artifact_downloaded");
  expect(event?.userId).toBe("user-1");
  expect(event?.payload).toEqual({ artifactId: "artifact-1", fileName: expect.any(String) });

  await app.close();
});

test("GET /downloads/:token returns 410 when the token has expired — and does NOT consume it (repeatable)", async () => {
  const expired = makeRow({ expiresAt: new Date(Date.now() - 10_000).toISOString() });
  const { app, stores, rows } = buildApp({
    initialRows: [expired],
    auth: { userId: "user-1", tenantId: "tenant-A", role: "member" }
  });
  await registerArtifactRoutes(app, stores as never);
  await app.ready();

  const first = await app.inject({ method: "GET", url: "/downloads/tok-1" });
  expect(first.statusCode).toBe(410);
  expect(first.json().error).toBe("download_expired");
  // Expiry is surfaced without spending the token, so the 410 is repeatable.
  expect(rows.get("tok-1")?.consumedAt).toBeNull();

  const second = await app.inject({ method: "GET", url: "/downloads/tok-1" });
  expect(second.statusCode).toBe(410);

  await app.close();
});

test("GET /downloads/:token does NOT consume the token when the storage read fails — so a retry can still download", async () => {
  let calls = 0;
  const { app, stores, rows } = buildApp({
    initialRows: [makeRow()],
    auth: { userId: "user-1", tenantId: "tenant-A", role: "member" },
    openReadStream: async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error("transient S3 error");
      }
      const { Readable } = await import("node:stream");
      return { stream: Readable.from([Buffer.from("PAYLOAD")]), fileSizeBytes: 7 };
    }
  });
  await registerArtifactRoutes(app, stores as never);
  await app.ready();

  const failed = await app.inject({ method: "GET", url: "/downloads/tok-1" });
  expect(failed.statusCode).toBe(500);
  // The single-use flag must survive a failed storage read.
  expect(rows.get("tok-1")?.consumedAt).toBeNull();

  // The retry succeeds and consumes the token exactly once.
  const ok = await app.inject({ method: "GET", url: "/downloads/tok-1" });
  expect(ok.statusCode).toBe(200);
  expect(ok.body).toBe("PAYLOAD");
  expect(rows.get("tok-1")?.consumedAt).not.toBeNull();

  await app.close();
});

test("GET /downloads/:token sends no file when the audit write fails, keeps the token, and closes the stream", async () => {
  let destroyed = 0;
  const { app, stores, audit, rows } = buildApp({
    initialRows: [makeRow()],
    auth: { userId: "user-1", tenantId: "tenant-A", role: "member" },
    openReadStream: async () => {
      const { Readable } = await import("node:stream");
      const stream = Readable.from([Buffer.from("PAYLOAD")]);
      const destroy = stream.destroy.bind(stream);
      stream.destroy = (error?: Error) => { destroyed += 1; return destroy(error); };
      return { stream, fileSizeBytes: 7 };
    }
  });
  // The event commits with the consume, so a failed event leaves no
  // download without evidence and no burned token.
  const create = audit.create.bind(audit);
  audit.create = async () => {
    throw new Error("audit table unavailable");
  };
  app.setErrorHandler(handleAppError);
  await registerArtifactRoutes(app, stores as never);
  await app.ready();

  const failed = await app.inject({ method: "GET", url: "/downloads/tok-1" });
  expect(failed.statusCode).toBe(500);
  expect(failed.body).not.toContain("PAYLOAD");
  expect(failed.body).not.toContain("audit table unavailable");
  expect(rows.get("tok-1")?.consumedAt).toBeNull();
  expect(destroyed).toBe(1);

  audit.create = create;
  const retry = await app.inject({ method: "GET", url: "/downloads/tok-1" });
  expect(retry.statusCode).toBe(200);
  expect(retry.body).toBe("PAYLOAD");
  expect(audit.events.filter((entry) => entry.type === "artifact_downloaded")).toHaveLength(1);

  await app.close();
});

test("GET /downloads/:token destroys the opened stream when the single-use consume race is lost", async () => {
  let destroyed = false;
  const { app, stores } = buildApp({
    initialRows: [makeRow()],
    auth: { userId: "user-1", tenantId: "tenant-A", role: "member" },
    // We open the stream BEFORE consuming; on a lost race it must be destroyed
    // so an S3/HTTP body isn't left dangling.
    openReadStream: async () => ({
      stream: { destroy: () => { destroyed = true; } },
      fileSizeBytes: 7
    })
  });
  // Simulate a concurrent request consuming the token first: peek still
  // succeeds, but consume finds no pending row.
  stores.artifacts.consumeDownloadToken = async () => null;

  await registerArtifactRoutes(app, stores as never);
  await app.ready();

  const res = await app.inject({ method: "GET", url: "/downloads/tok-1" });
  expect(res.statusCode).toBe(404);
  expect(res.json().error).toBe("download_not_found");
  expect(destroyed).toBe(true);

  await app.close();
});

// ── GET /artifacts (cross-session browser) ───────────────────────────────────

type BrowseArtifact = {
  artifactId: string;
  userId: string;
  artifactType: "upload" | "generated" | "derived";
  status: string;
  artifactName: string;
};

function buildBrowseApp(opts: {
  artifacts: BrowseArtifact[];
  auth: { userId: string; tenantId: string };
  onListForUser?: (tenantId: string, userId: string, listOpts: Record<string, unknown>) => unknown;
}) {
  const stores = {
    piiScanEnqueuer: skipUploadScan,
    sessions: { async getOwned() { return null; }, async getReadable() { return null; } },
    messages: { async getOwned() { return null; } },
    artifacts: {
      async getReadable() { return null; },
      async create() { throw new Error("not used"); },
      async listBySession() { return []; },
      async createDownloadToken() { throw new Error("not used"); },
      async peekDownloadToken() { return null; },
      async consumeDownloadToken() { return null; },
      // Realistic-enough fake: honors user isolation + derived exclusion and
      // returns a {items,nextCursor} shape so the route wiring is exercised.
      async listForUser(
        tenantId: string,
        userId: string,
        listOpts: Record<string, unknown>
      ) {
        if (opts.onListForUser) {
          return opts.onListForUser(tenantId, userId, listOpts);
        }
        const items = opts.artifacts
          .filter((a) => a.userId === userId)
          .filter((a) => a.artifactType !== "derived")
          .filter((a) => a.status !== "deleted");
        return { items, nextCursor: null };
      }
    },
    storage: { async openReadStream() { return { stream: null, fileSizeBytes: 0 }; } },
    processor: { async extractArtifactText() { return null; } }
  };

  const app = Fastify();
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId: opts.auth.userId,
      tenantId: opts.auth.tenantId,
      isAdmin: false,
      role: "member"
    };
  });
  return { app, stores };
}

test("GET artifact relationships validates ids, uses the caller identity and hides inaccessible roots", async () => {
  const { app, stores } = buildBrowseApp({ artifacts: [], auth: { tenantId: "tenant-A", userId: "reader" } });
  const artifactId = "0196f7ca-8d4b-7a70-9f3f-aaaaaaaaaaaa";
  const cursor = "0196f7ca-8d4b-7a70-9f3f-bbbbbbbbbbbb";
  const getRelationships = vi.fn().mockResolvedValue(null);
  await registerArtifactRoutes(app, { ...stores, artifacts: { ...stores.artifacts, getRelationships } } as never);
  try {
    const path = `/artifacts/${artifactId}/relationships`;
    for (const url of ["/artifacts/invalid/relationships", `${path}?cursor=invalid`]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe("invalid_request");
    }
    expect(getRelationships).not.toHaveBeenCalled();
    const res = await app.inject({ method: "GET", url: `${path}?cursor=${cursor}&userId=other` });
    expect(getRelationships).toHaveBeenCalledWith("tenant-A", artifactId, "reader", cursor);
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe("artifact_not_found");

    const artifact = { artifactId, artifactName: "Report", mimeType: "text/plain", fileSizeBytes: 10, canReadContent: true };
    getRelationships.mockResolvedValue({ artifact: { ...artifact, sourceArtifactId: "hidden" }, source: null, derived: [], nextCursor: null });
    const visible = await app.inject({ method: "GET", url: path });
    expect(visible.statusCode).toBe(200);
    expect(visible.headers["cache-control"]).toBe("private, no-store");
    expect(visible.json()).toEqual({ artifact, source: null, derived: [], nextCursor: null });
  } finally {
    await app.close();
  }
});

test("GET /artifacts returns the caller's own artifacts and excludes others' / derived", async () => {
  const { app, stores } = buildBrowseApp({
    auth: { userId: "user-1", tenantId: "tenant-A" },
    artifacts: [
      { artifactId: "a1", userId: "user-1", artifactType: "upload", status: "ready", artifactName: "mine.pdf" },
      { artifactId: "a2", userId: "user-2", artifactType: "upload", status: "ready", artifactName: "theirs.pdf" },
      { artifactId: "a3", userId: "user-1", artifactType: "derived", status: "ready", artifactName: "shadow.txt" }
    ]
  });
  await registerArtifactRoutes(app, stores as never);
  await app.ready();

  const res = await app.inject({ method: "GET", url: "/artifacts" });
  expect(res.statusCode).toBe(200);
  const body = res.json();
  expect(body.items.map((a: BrowseArtifact) => a.artifactId)).toEqual(["a1"]);
  expect(body.nextCursor).toBeNull();

  await app.close();
});

test("GET /artifacts forwards parsed filters/sort/limit to the store", async () => {
  let captured: Record<string, unknown> | null = null;
  const { app, stores } = buildBrowseApp({
    auth: { userId: "user-1", tenantId: "tenant-A" },
    artifacts: [],
    onListForUser: (_t, _u, listOpts) => {
      captured = listOpts;
      return { items: [], nextCursor: null };
    }
  });
  await registerArtifactRoutes(app, stores as never);
  await app.ready();

  const res = await app.inject({
    method: "GET",
    url: "/artifacts?q=report&tag=Q4&type=upload&type=generated&status=ready&mimeClass=pdf&sort=name_asc&limit=10"
  });
  expect(res.statusCode).toBe(200);
  expect(captured).toEqual({
    q: "report",
    tag: "q4",
    artifactType: ["upload", "generated"],
    status: ["ready"],
    mimeClass: ["pdf"],
    sort: "name_asc",
    limit: 10,
    cursor: undefined
  });

  await app.close();
});

test("GET /artifacts returns 400 on an invalid sort value", async () => {
  const { app, stores } = buildBrowseApp({
    auth: { userId: "user-1", tenantId: "tenant-A" },
    artifacts: []
  });
  await registerArtifactRoutes(app, stores as never);
  await app.ready();

  const res = await app.inject({ method: "GET", url: "/artifacts?sort=bogus" });
  expect(res.statusCode).toBe(400);

  await app.close();
});

test("GET /artifacts returns 400 when the store rejects a malformed cursor", async () => {
  const { app, stores } = buildBrowseApp({
    auth: { userId: "user-1", tenantId: "tenant-A" },
    artifacts: [],
    onListForUser: () => {
      throw new ArtifactCursorError("malformed_cursor");
    }
  });
  await registerArtifactRoutes(app, stores as never);
  await app.ready();

  const res = await app.inject({ method: "GET", url: "/artifacts?cursor=garbage" });
  expect(res.statusCode).toBe(400);
  expect(res.json().error).toBe("malformed_cursor");

  await app.close();
});

test("GET /artifacts returns 400 when the store rejects a sort/filter-mismatched cursor", async () => {
  const { app, stores } = buildBrowseApp({
    auth: { userId: "user-1", tenantId: "tenant-A" },
    artifacts: [],
    onListForUser: () => {
      throw new ArtifactCursorError("cursor_sort_filter_mismatch");
    }
  });
  await registerArtifactRoutes(app, stores as never);
  await app.ready();

  const res = await app.inject({ method: "GET", url: "/artifacts?cursor=valid-but-stale" });
  expect(res.statusCode).toBe(400);
  expect(res.json().error).toBe("cursor_sort_filter_mismatch");

  await app.close();
});

// ── GET /downloads/:token (Content-Disposition) ──────────────────────────────

describe("GET /downloads/:token Content-Disposition", () => {
  async function downloadHeader(fileName: string) {
    const { app, stores } = buildApp({
      initialRows: [makeRow({ fileName })],
      auth: { userId: "user-1", tenantId: "tenant-A", role: "member" }
    });
    await registerArtifactRoutes(app, stores as never);
    await app.ready();
    const response = await app.inject({ method: "GET", url: "/downloads/tok-1" });
    await app.close();
    return response;
  }

  test.each([
    ["a relative path", "../../etc/passwd", `attachment; filename="passwd"; filename*=UTF-8''passwd`],
    ["an absolute path", "/etc/shadow", `attachment; filename="shadow"; filename*=UTF-8''shadow`],
    ["a Windows path", "C:\\Users\\bob\\evil.exe", `attachment; filename="evil.exe"; filename*=UTF-8''evil.exe`],
    ["quotes", 'say "hi".txt', `attachment; filename="say _hi_.txt"; filename*=UTF-8''say%20%22hi%22.txt`],
    ["Unicode", "日本語.pdf", `attachment; filename="___.pdf"; filename*=UTF-8''%E6%97%A5%E6%9C%AC%E8%AA%9E.pdf`],
    ["an empty name", "", `attachment; filename="download"; filename*=UTF-8''download`],
    ["a dot-only name", "..", `attachment; filename="download"; filename*=UTF-8''download`]
  ])("names the same safe file in both parameters for %s", async (_label, fileName, expected) => {
    const response = await downloadHeader(fileName);

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-disposition"]).toBe(expected);
  });

  test("a CRLF in a stored name cannot inject a header", async () => {
    const response = await downloadHeader("evil\r\nX-Injected: yes.txt");

    expect(response.statusCode).toBe(200);
    expect(response.headers["x-injected"]).toBeUndefined();
    expect(response.headers["content-disposition"]).toBe(
      `attachment; filename="evilX-Injected: yes.txt"; filename*=UTF-8''evilX-Injected%3A%20yes.txt`
    );
  });
});

// ── POST /artifacts/:artifactId/download-token (PII eligibility) ─────────────

describe("POST /artifacts/:artifactId/download-token", () => {
  const artifactId = "0196f7ca-8d4b-7a70-9f3f-111111111111";

  async function issue(artifact: { status: string; detail: Record<string, unknown>; storageKey?: string }) {
    const issued: unknown[] = [];
    const stores = {
      piiScanEnqueuer: skipUploadScan,
      sessions: { async requireUploadAccess() { return null; }, async getReadable() { return null; } },
      artifacts: {
        async getReadable() {
          return {
            artifactId,
            sessionId: "session-1",
            storageBackend: "local",
            storageKey: "user-1/session-1/report.txt",
            artifactName: "report.txt",
            mimeType: "text/plain",
            ...artifact
          };
        },
        async createDownloadToken(input: unknown) {
          issued.push(input);
          return { token: "tok-new", expiresAt: new Date(Date.now() + 60_000).toISOString() };
        }
      },
      auditEvents: new InMemoryAuditEventStore(),
      storage: {},
      processor: {},
      limits: { async consumeRateLimit() { return null; } }
    };
    const app = Fastify();
    app.decorate("config", createTestConfig());
    app.addHook("preHandler", async (request) => {
      request.auth = { userId: "user-1", tenantId: "tenant-A", isAdmin: false, role: "member" };
    });
    await registerArtifactRoutes(app, stores as never);
    await app.ready();
    const response = await app.inject({ method: "POST", url: `/artifacts/${artifactId}/download-token` });
    await app.close();
    return { response, issued };
  }

  test.each(["blocked", "pending", "scanning"])(
    "refuses a ready artifact whose PII verdict is %s",
    async (piiStatus) => {
      // The status column says ready; only the PII verdict says otherwise.
      const { response, issued } = await issue({ status: "ready", detail: { pii: { status: piiStatus } } });

      expect(response.statusCode).toBe(409);
      expect(response.json().error).toBe("artifact_not_ready");
      expect(issued).toEqual([]);
    }
  );

  test.each([
    ["a detect-only verdict with findings", { pii: { status: "scanned", modeApplied: "detect", findingsCount: 4 } }],
    ["a transformed verdict", { pii: { status: "transformed" } }],
    ["no verdict", {}]
  ])("issues a token for a ready artifact with %s", async (_label, detail) => {
    const { response, issued } = await issue({ status: "ready", detail });

    expect(response.statusCode).toBe(200);
    expect(response.json().download.url).toBe("/downloads/tok-new");
    expect(issued).toHaveLength(1);
  });

  test("refuses an artifact that is not ready, whatever its PII verdict", async () => {
    const { response, issued } = await issue({ status: "pending", detail: { pii: { status: "scanned" } } });

    expect(response.statusCode).toBe(409);
    expect(issued).toEqual([]);
  });

  test.each(STORED_KEY_LAYOUTS)("copies a stored key in %s to the token unchanged", async (_label, storageKey) => {
    const { response, issued } = await issue({ status: "ready", detail: {}, storageKey });

    expect(response.statusCode).toBe(200);
    expect(issued).toEqual([expect.objectContaining({ tenantId: "tenant-A", storageKey })]);
  });
});

// ── GET /artifacts/:artifactId/preview-text (PII eligibility) ────────────────

describe("GET /artifacts/:artifactId/preview-text", () => {
  const artifactId = "0196f7ca-8d4b-7a70-9f3f-333333333333";

  type Version = { status: string; detail: Record<string, unknown> };

  // `reads` are what getReadable returns on each call: the first read gates the
  // request, the second is the re-check after extraction.
  async function preview(
    reads: Version[],
    limits: { consumeRateLimit: (input: unknown) => Promise<unknown> } = { async consumeRateLimit() { return null; } }
  ) {
    let extractions = 0;
    let readCount = 0;
    const stores = {
      piiScanEnqueuer: skipUploadScan,
      sessions: { async requireUploadAccess() { return null; }, async getReadable() { return null; } },
      artifacts: {
        async getReadable() {
          const version = reads[Math.min(readCount, reads.length - 1)] as Version;
          readCount += 1;
          return { artifactId, mimeType: "application/pdf", ...version };
        }
      },
      auditEvents: new InMemoryAuditEventStore(),
      storage: {},
      processor: {
        async extractArtifactText() {
          extractions += 1;
          return "EXTRACTED TEXT";
        }
      },
      limits
    };
    const app = Fastify();
    app.decorate("config", createTestConfig());
    app.addHook("preHandler", async (request) => {
      request.auth = { userId: "user-1", tenantId: "tenant-A", isAdmin: false, role: "member" };
    });
    await registerArtifactRoutes(app, stores as never);
    await app.ready();
    const response = await app.inject({ method: "GET", url: `/artifacts/${artifactId}/preview-text` });
    await app.close();
    return { response, extractions: () => extractions, readCount: () => readCount };
  }

  const ready = (detail: Record<string, unknown>): Version => ({ status: "ready", detail });

  test.each(["blocked", "pending", "scanning"])(
    "withholds the text of a ready artifact whose PII verdict is %s, without extracting it",
    async (piiStatus) => {
      const { response, extractions } = await preview([ready({ pii: { status: piiStatus } })]);

      expect(response.statusCode).toBe(422);
      expect(response.json().error).toBe("artifact_not_ready");
      expect(response.body).not.toContain("EXTRACTED TEXT");
      expect(extractions()).toBe(0);
    }
  );

  test("withholds the text when a block lands while it is being extracted", async () => {
    const { response, extractions } = await preview([
      ready({}),
      ready({ pii: { status: "blocked" } })
    ]);

    expect(extractions()).toBe(1);
    expect(response.statusCode).toBe(422);
    expect(response.json().error).toBe("artifact_not_ready");
    expect(response.body).not.toContain("EXTRACTED TEXT");
  });

  test.each([
    ["a detect-only verdict with findings", { pii: { status: "scanned", modeApplied: "detect", findingsCount: 4 } }],
    ["no verdict", {}]
  ])("returns the text of a ready artifact with %s", async (_label, detail) => {
    const { response } = await preview([ready(detail)]);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ text: "EXTRACTED TEXT" });
  });

  test("still refuses an artifact that is not ready", async () => {
    const { response, extractions } = await preview([{ status: "pending", detail: {} }]);

    expect(response.statusCode).toBe(422);
    expect(extractions()).toBe(0);
  });

  test("counts an allowed request once against the shared resource read limit", async () => {
    const consumeRateLimit = vi.fn(async () => null);
    const { response } = await preview([ready({})], { consumeRateLimit });

    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(consumeRateLimit).toHaveBeenCalledTimes(1);
    expect(consumeRateLimit).toHaveBeenCalledWith({ resource: "resource_read", userId: "user-1", tenantId: "tenant-A" });
  });

  test.each([
    [4_200, "5"],
    [0, "1"]
  ])("refuses over the limit (retry after %i ms) before it reads or extracts the artifact", async (retryAfterMs, header) => {
    const limited = {
      error: "limit_exceeded", limitType: "rate_limit", resource: "resource_read", scope: "user", limit: 20,
      retryAfterMs, resetAt: new Date(0).toISOString(), message: "User resource read rate limit exceeded."
    };
    const { response, extractions, readCount } = await preview([ready({})], { async consumeRateLimit() { return limited; } });

    expect(response.statusCode).toBe(429);
    expect(response.headers["retry-after"]).toBe(header);
    expect(response.json()).toEqual(limited);
    expect(readCount()).toBe(0);
    expect(extractions()).toBe(0);
  });
});

// ── GET /artifacts/:artifactId/preview-pages (PDF page images) ───────────────

describe("GET /artifacts/:artifactId/preview-pages", () => {
  const artifactId = "0196f7ca-8d4b-7a70-9f3f-444444444444";
  const storageKey = "tenant-A/user-1/session-1/report.pdf";
  const pageImage = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("PAGE IMAGE")]);

  type Version = { status: string; detail: Record<string, unknown>; mimeType?: string } | null;
  type Limits = { consumeRateLimit: (input: unknown) => Promise<unknown> };

  // `reads` are what getReadable returns on each call: the first read gates the
  // request, the second is the check after the tool ran.
  async function preview(path: string, reads: Version[], options: {
    limits?: Limits;
    pdfPages?: { getInfo?: () => Promise<unknown>; renderPage?: (source: unknown, page: number) => Promise<Buffer> };
  } = {}) {
    let readCount = 0;
    const getInfo = vi.fn(options.pdfPages?.getInfo ?? (async () => ({ pageCount: 3, previewPageCount: 3 })));
    const renderPage = vi.fn(options.pdfPages?.renderPage ?? (async () => pageImage));
    const stores = {
      piiScanEnqueuer: skipUploadScan,
      sessions: { async requireUploadAccess() { return null; }, async getReadable() { return null; } },
      artifacts: {
        async getReadable() {
          const version = reads[Math.min(readCount, reads.length - 1)] as Version;
          readCount += 1;
          return version ? { artifactId, mimeType: "application/pdf", storageKey, ...version } : null;
        }
      },
      auditEvents: new InMemoryAuditEventStore(),
      storage: {},
      processor: {},
      pdfPages: { getInfo, renderPage },
      limits: options.limits ?? { async consumeRateLimit() { return null; } }
    };
    const app = Fastify();
    app.setErrorHandler(handleAppError);
    app.decorate("config", createTestConfig());
    app.addHook("preHandler", async (request) => {
      request.auth = { userId: "user-1", tenantId: "tenant-A", isAdmin: false, role: "member" };
    });
    await registerArtifactRoutes(app, stores as never);
    await app.ready();
    const response = await app.inject({ method: "GET", url: `/artifacts/${artifactId}/preview-pages${path}` });
    await app.close();
    return { response, getInfo, renderPage, readCount: () => readCount };
  }

  const ready = (detail: Record<string, unknown> = {}): Version => ({ status: "ready", detail });

  test("returns the page count of a readable PDF and counts it against the page preview limit", async () => {
    const consumeRateLimit = vi.fn(async () => null);
    const { response, getInfo, readCount } = await preview("", [ready()], { limits: { consumeRateLimit } });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ pageCount: 3, previewPageCount: 3 });
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(getInfo).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ storageKey }),
      { tenantId: "tenant-A", signal: expect.any(AbortSignal) }
    );
    expect(readCount()).toBe(2);
    expect(consumeRateLimit).toHaveBeenCalledExactlyOnceWith({ resource: "pdf_page_preview", userId: "user-1", tenantId: "tenant-A" });
  });

  test("returns one page as a PNG image that is never cached, and counts it against the page preview limit", async () => {
    const consumeRateLimit = vi.fn(async () => null);
    const { response, renderPage } = await preview("/2", [ready()], { limits: { consumeRateLimit } });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("image/png");
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.rawPayload.equals(pageImage)).toBe(true);
    expect(renderPage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ storageKey }), 2, { tenantId: "tenant-A", signal: expect.any(AbortSignal) }
    );
    expect(consumeRateLimit).toHaveBeenCalledExactlyOnceWith({ resource: "pdf_page_preview", userId: "user-1", tenantId: "tenant-A" });
  });

  test.each(["", "/1"])("answers 404 for an artifact that the caller cannot read (%s)", async (path) => {
    const { response, getInfo, renderPage } = await preview(path, [null]);

    expect(response.statusCode).toBe(404);
    expect(response.json().error).toBe("artifact_not_found");
    expect(getInfo).not.toHaveBeenCalled();
    expect(renderPage).not.toHaveBeenCalled();
  });

  test.each(["blocked", "pending", "scanning", "failed"])(
    "withholds the pages of a ready artifact whose PII verdict is %s, without a tool run",
    async (piiStatus) => {
      for (const path of ["", "/1"]) {
        const { response, getInfo, renderPage } = await preview(path, [ready({ pii: { status: piiStatus } })]);

        expect(response.statusCode).toBe(422);
        expect(response.json().error).toBe("artifact_not_ready");
        expect(getInfo).not.toHaveBeenCalled();
        expect(renderPage).not.toHaveBeenCalled();
      }
    }
  );

  test("refuses an artifact that is not ready, and a file that is not a PDF", async () => {
    const pending = await preview("/1", [{ status: "pending", detail: {} }]);
    expect(pending.response.statusCode).toBe(422);
    expect(pending.response.json().error).toBe("artifact_not_ready");
    expect(pending.renderPage).not.toHaveBeenCalled();

    const text = await preview("/1", [{ status: "ready", detail: {}, mimeType: "text/plain" }]);
    expect(text.response.statusCode).toBe(422);
    expect(text.response.json()).toEqual({ error: "not_a_pdf", message: "Page preview is only available for PDF files." });
    expect(text.renderPage).not.toHaveBeenCalled();
  });

  test("withholds a rendered page when a block lands, or access ends, while the tool runs", async () => {
    const blocked = await preview("/1", [ready(), ready({ pii: { status: "blocked" } })]);
    expect(blocked.renderPage).toHaveBeenCalledTimes(1);
    expect(blocked.response.statusCode).toBe(422);
    expect(blocked.response.json().error).toBe("artifact_not_ready");
    expect(blocked.response.rawPayload.includes(Buffer.from("PAGE IMAGE"))).toBe(false);

    const removed = await preview("/1", [ready(), null]);
    expect(removed.response.statusCode).toBe(404);
    expect(removed.response.rawPayload.includes(Buffer.from("PAGE IMAGE"))).toBe(false);

    const count = await preview("", [ready(), null]);
    expect(count.response.statusCode).toBe(404);
    expect(count.response.body).not.toContain("pageCount");
  });

  test.each(["0", "201", "-1", "1.5", "abc"])("refuses page number %s before it reads the artifact", async (page) => {
    const consumeRateLimit = vi.fn(async () => null);
    const { response, renderPage, readCount } = await preview(`/${page}`, [ready()], { limits: { consumeRateLimit } });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe("invalid_request");
    expect(consumeRateLimit).not.toHaveBeenCalled();
    expect(readCount()).toBe(0);
    expect(renderPage).not.toHaveBeenCalled();
  });

  test.each([
    ["too_large", 422, "pdf_preview_too_large", undefined],
    ["failed", 422, "pdf_preview_failed", undefined],
    ["busy", 503, "pdf_preview_busy", "2"]
  ] as const)("answers a %s render with a fixed public error", async (reason, status, code, retryAfter) => {
    const fail = async () => { throw new PdfPreviewError(reason, "pdftoppm /tmp/private/input.pdf"); };
    for (const path of ["", "/1"]) {
      const { response } = await preview(path, [ready()], { pdfPages: { getInfo: fail, renderPage: fail } });

      expect(response.statusCode).toBe(status);
      expect(response.json().error).toBe(code);
      expect(response.headers["retry-after"]).toBe(retryAfter);
      expect(response.body).not.toContain("/tmp/private");
    }
  });

  test("an unexpected storage error stays an opaque 500", async () => {
    const { response } = await preview("/1", [ready()], {
      pdfPages: { renderPage: async () => { throw new Error("bucket secret-host is down"); } }
    });

    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain("secret-host");
  });

  test("refuses over the limit before it reads or renders the artifact", async () => {
    const limited = {
      error: "limit_exceeded", limitType: "rate_limit", resource: "pdf_page_preview", scope: "user", limit: 120,
      retryAfterMs: 4_200, resetAt: new Date(0).toISOString(), message: "User PDF page preview rate limit exceeded."
    };
    const { response, renderPage, readCount } = await preview("/1", [ready()], { limits: { async consumeRateLimit() { return limited; } } });

    expect(response.statusCode).toBe(429);
    expect(response.headers["retry-after"]).toBe("5");
    expect(response.json()).toEqual(limited);
    expect(readCount()).toBe(0);
    expect(renderPage).not.toHaveBeenCalled();
  });
});

// ── GET /artifacts/:artifactId/preview-office (DOCX and XLSX) ────────────────

describe("GET /artifacts/:artifactId/preview-office", () => {
  const artifactId = "0196f7ca-8d4b-7a70-9f3f-555555555555";
  const storageKey = "tenant-A/user-1/session-1/plan.docx";
  const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  const officePreview = { kind: "document", truncated: false, blocks: [{ type: "paragraph", text: "SECRET PLAN" }] };

  type Version = { status: string; detail: Record<string, unknown>; mimeType?: string } | null;

  // `reads` are what getReadable returns on each call: the first read gates the
  // request, the second is the check after the extraction.
  async function preview(reads: Version[], options: {
    consumeRateLimit?: () => Promise<unknown>;
    officePreview?: () => Promise<unknown>;
  } = {}) {
    let readCount = 0;
    const officePreviewer = { preview: vi.fn(options.officePreview ?? (async () => officePreview)) };
    const consumeRateLimit = vi.fn(options.consumeRateLimit ?? (async () => null));
    const stores = {
      piiScanEnqueuer: skipUploadScan,
      sessions: { async requireUploadAccess() { return null; }, async getReadable() { return null; } },
      artifacts: {
        async getReadable() {
          const version = reads[Math.min(readCount, reads.length - 1)] as Version;
          readCount += 1;
          return version ? { artifactId, mimeType: docx, storageKey, ...version } : null;
        }
      },
      storage: {},
      processor: {},
      pdfPages: {},
      office: officePreviewer,
      limits: { consumeRateLimit }
    };
    const app = Fastify();
    app.setErrorHandler(handleAppError);
    app.decorate("config", createTestConfig());
    app.addHook("preHandler", async (request) => {
      request.auth = { userId: "user-1", tenantId: "tenant-A", isAdmin: false, role: "member" };
    });
    await registerArtifactRoutes(app, stores as never);
    await app.ready();
    const response = await app.inject({ method: "GET", url: `/artifacts/${artifactId}/preview-office` });
    await app.close();
    return { response, officePreviewer, consumeRateLimit, readCount: () => readCount };
  }

  const ready = (detail: Record<string, unknown> = {}): Version => ({ status: "ready", detail });

  test("returns the preview of a readable DOCX, never cached, and counts it as a resource read", async () => {
    const { response, officePreviewer, consumeRateLimit, readCount } = await preview([ready({ pii: { status: "scanned" } })]);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(officePreview);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(officePreviewer.preview).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ storageKey, mimeType: docx }),
      { tenantId: "tenant-A", signal: expect.any(AbortSignal) }
    );
    expect(readCount()).toBe(2);
    expect(consumeRateLimit).toHaveBeenCalledExactlyOnceWith({ resource: "resource_read", userId: "user-1", tenantId: "tenant-A" });
  });

  test("answers 404 for an artifact that the caller cannot read, without an extraction", async () => {
    const { response, officePreviewer } = await preview([null]);
    expect(response.statusCode).toBe(404);
    expect(response.json().error).toBe("artifact_not_found");
    expect(officePreviewer.preview).not.toHaveBeenCalled();
  });

  test.each(["blocked", "pending", "scanning", "failed"])(
    "withholds the preview of a ready artifact whose PII verdict is %s, without an extraction",
    async (piiStatus) => {
      const { response, officePreviewer } = await preview([ready({ pii: { status: piiStatus } })]);
      expect(response.statusCode).toBe(422);
      expect(response.json().error).toBe("artifact_not_ready");
      expect(officePreviewer.preview).not.toHaveBeenCalled();
    }
  );

  test.each([
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/pdf",
    "text/plain"
  ])("refuses a %s artifact as unsupported", async (mimeType) => {
    const { response, officePreviewer } = await preview([{ status: "ready", detail: {}, mimeType }]);
    expect(response.statusCode).toBe(422);
    expect(response.json().error).toBe("office_preview_unsupported");
    expect(officePreviewer.preview).not.toHaveBeenCalled();
  });

  test("withholds the preview when a block lands, or access ends, during the extraction", async () => {
    const blocked = await preview([ready(), ready({ pii: { status: "blocked" } })]);
    expect(blocked.officePreviewer.preview).toHaveBeenCalledTimes(1);
    expect(blocked.response.statusCode).toBe(422);
    expect(blocked.response.json().error).toBe("artifact_not_ready");
    expect(blocked.response.body).not.toContain("SECRET PLAN");

    const removed = await preview([ready(), null]);
    expect(removed.response.statusCode).toBe(404);
    expect(removed.response.body).not.toContain("SECRET PLAN");
  });

  test.each([
    ["too_large", 422, "office_preview_too_large", undefined],
    ["failed", 422, "office_preview_failed", undefined],
    ["busy", 503, "office_preview_busy", "2"]
  ] as const)("answers a %s extraction with a fixed public error", async (reason, status, code, retryAfter) => {
    const { response } = await preview([ready()], {
      officePreview: async () => { throw new OfficePreviewError(reason, "extract /tmp/private"); }
    });
    expect(response.statusCode).toBe(status);
    expect(response.json().error).toBe(code);
    expect(response.headers["retry-after"]).toBe(retryAfter);
    expect(response.body).not.toContain("/tmp/private");
  });

  test("an unexpected storage error stays an opaque 500", async () => {
    const { response } = await preview([ready()], {
      officePreview: async () => { throw new Error("bucket secret-host is down"); }
    });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain("secret-host");
  });

  test("refuses over the limit before it reads the artifact", async () => {
    const limited = {
      error: "limit_exceeded", limitType: "rate_limit", resource: "resource_read", scope: "user", limit: 120,
      retryAfterMs: 4_200, resetAt: new Date(0).toISOString(), message: "User resource read rate limit exceeded."
    };
    const { response, officePreviewer, readCount } = await preview([ready()], { consumeRateLimit: async () => limited });
    expect(response.statusCode).toBe(429);
    expect(response.json()).toEqual(limited);
    expect(readCount()).toBe(0);
    expect(officePreviewer.preview).not.toHaveBeenCalled();
  });
});

// ── POST /artifacts (upload validation) ──────────────────────────────────────

describe("POST /artifacts upload validation", () => {
  const sessionId = "0196f7ca-8d4b-7a70-9f3f-222222222222";
  const boundary = "----cogniplane-upload-boundary";

  // Raw bytes, so a NUL really reaches the multipart parser.
  function multipartBody(input: {
    fields?: Record<string, string>;
    filename: string;
    content?: string;
    fileField?: string;
    truncated?: boolean;
  }) {
    const chunks: Buffer[] = [];
    for (const [name, value] of Object.entries({ sessionId, ...input.fields })) {
      chunks.push(
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n`),
        Buffer.from(value),
        Buffer.from("\r\n")
      );
    }
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${input.fileField ?? "file"}"; ` +
          `filename="${input.filename}"\r\nContent-Type: text/plain\r\n\r\n`
      ),
      Buffer.from(input.content ?? "artifact body")
    );
    if (!input.truncated) chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));
    return Buffer.concat(chunks);
  }

  // `fileError` makes request.file() reject with it. The real parser raises
  // the size error from toBuffer(), so the size branch of request.file()
  // needs this stub.
  async function buildUploadApp(maxUploadBytes?: number, fileError?: Error) {
    const calls = {
      requireUploadAccess: 0,
      put: [] as string[],
      createUpload: [] as Array<{ artifactName: string }>
    };
    // A whole stored record, with one field (`scanNote`) that is not public.
    const record = (artifactName: string) => ({
      id: 7,
      artifactId: "artifact-1",
      sessionId,
      userId: "user-1",
      artifactType: "upload",
      sourceArtifactId: null,
      artifactName,
      mimeType: "text/plain",
      storageBackend: "local",
      storageKey: "tenant-A/artifact-1",
      fileSizeBytes: 5,
      checksumSha256: "sum",
      status: "pending",
      createdByType: "user",
      createdByRef: "user-1",
      detail: {},
      createdAt: "2026-11-01T10:00:00.000Z",
      updatedAt: "2026-11-01T10:00:00.000Z",
      scanNote: "internal"
    });
    let lastName = "";
    const auditEvents = new InMemoryAuditEventStore();
    const stores = {
      piiScanEnqueuer: skipUploadScan,
      sessions: {
        async requireUploadAccess() {
          calls.requireUploadAccess += 1;
          return null;
        },
        async getReadable() { return null; }
      },
      artifacts: {
        async createUpload(
          input: { artifactName: string },
          audit: (artifact: ReturnType<typeof record>) => Parameters<InMemoryAuditEventStore["create"]>[0]
        ) {
          calls.createUpload.push({ artifactName: input.artifactName });
          lastName = input.artifactName;
          const created = record(input.artifactName);
          await auditEvents.create(audit(created));
          return created;
        },
        async update() { return null; },
        async getReadable() { return record(lastName); }
      },
      auditEvents,
      storage: {
        async put(input: { storageKey: string; stream: AsyncIterable<Buffer> }) {
          calls.put.push(input.storageKey);
          let size = 0;
          for await (const chunk of input.stream) size += chunk.length;
          return { storageBackend: "local", storageKey: input.storageKey, fileSizeBytes: size, checksumSha256: "sum" };
        },
        async delete() {}
      },
      processor: {},
      limits: { async consumeRateLimit() { return null; } }
    };
    const config = createTestConfig(maxUploadBytes ? { ARTIFACT_MAX_UPLOAD_BYTES: maxUploadBytes } : {});
    const app = Fastify();
    app.setErrorHandler(handleAppError);
    app.decorate("config", config);
    app.decorate("db", new FakePool().onQuery(/INSERT INTO users/, () => ({ rows: [], rowCount: 1 })).asPool());
    await app.register(multipart, { limits: { fileSize: config.ARTIFACT_MAX_UPLOAD_BYTES, files: 1 } });
    app.addHook("preHandler", async (request) => {
      request.auth = { userId: "user-1", tenantId: "tenant-A", isAdmin: false, role: "member" };
      if (fileError) {
        request.file = async () => {
          throw fileError;
        };
      }
    });
    await registerArtifactRoutes(app, stores as never);
    await app.ready();
    const upload = (body: Buffer, contentType = `multipart/form-data; boundary=${boundary}`) =>
      app.inject({
        method: "POST",
        url: "/artifacts",
        headers: { "content-type": contentType },
        payload: body
      });
    return { app, calls, upload };
  }

  test("stores an upload with a valid name (positive control)", async () => {
    const { app, calls, upload } = await buildUploadApp();

    const response = await upload(multipartBody({ filename: "notes.txt" }));

    expect(response.statusCode).toBe(201);
    expect(calls.put).toHaveLength(1);
    expect(calls.createUpload).toEqual([{ artifactName: "notes.txt" }]);
    await app.close();
  });

  test("answers with the public artifact fields, and with no other field of the stored record", async () => {
    const { app, upload } = await buildUploadApp();

    const response = await upload(multipartBody({ filename: "notes.txt" }));

    expect(response.statusCode).toBe(201);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    // The upload response as clients receive it today. Change it on purpose only.
    expect(response.json()).toEqual({
      artifact: {
        id: 7,
        artifactId: "artifact-1",
        sessionId,
        userId: "user-1",
        artifactType: "upload",
        sourceArtifactId: null,
        artifactName: "notes.txt",
        mimeType: "text/plain",
        storageBackend: "local",
        storageKey: "tenant-A/artifact-1",
        fileSizeBytes: 5,
        checksumSha256: "sum",
        status: "pending",
        createdByType: "user",
        createdByRef: "user-1",
        detail: {},
        createdAt: "2026-11-01T10:00:00.000Z",
        updatedAt: "2026-11-01T10:00:00.000Z"
      }
    });
    expect(ArtifactEnvelopeSchema.safeParse(response.json()).success).toBe(true);
    await app.close();
  });

  test.each([
    ["NUL", "a\0b.txt"],
    ["a control character", "a\tb.txt"],
    ["a C1 control character", "a\u0085b.txt"],
    ["a bidirectional override", "invoice\u202Etxt.exe"]
  ])("rejects a custom name field with %s before storing anything", async (_label, name) => {
    const { app, calls, upload } = await buildUploadApp();

    const response = await upload(multipartBody({ fields: { name }, filename: "notes.txt" }));

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe("invalid_filename");
    expect(response.body).not.toContain("invoice");
    expect(calls.put).toEqual([]);
    expect(calls.createUpload).toEqual([]);
    expect(calls.requireUploadAccess).toBe(0);
    await app.close();
  });

  test("rejects a NUL in the multipart filename before storing anything", async () => {
    const { app, calls, upload } = await buildUploadApp();

    const response = await upload(multipartBody({ filename: "no\0tes.txt" }));

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe("invalid_filename");
    expect(response.json().message).toMatch(/NUL/);
    expect(calls.put).toEqual([]);
    expect(calls.createUpload).toEqual([]);
    expect(calls.requireUploadAccess).toBe(0);
    await app.close();
  });

  test("keeps serving uploads after refusing a bad name", async () => {
    const { app, calls, upload } = await buildUploadApp();

    expect((await upload(multipartBody({ filename: "no\0tes.txt" }))).statusCode).toBe(400);
    const next = await upload(multipartBody({ filename: "notes.txt" }));

    expect(next.statusCode).toBe(201);
    expect(calls.put).toHaveLength(1);
    await app.close();
  });

  test("still enforces the upload size limit before the name check", async () => {
    const { app, calls, upload } = await buildUploadApp(8);

    const response = await upload(multipartBody({ filename: "no\0tes.txt", content: "far more than eight bytes" }));

    expect(response.statusCode).toBe(413);
    expect(response.json()).toEqual(tooLarge);
    expect(calls.put).toEqual([]);
    await app.close();
  });

  const tooLarge = { error: "artifact_too_large", message: "This file exceeds the upload size limit." };
  const malformed = { error: "invalid_multipart", message: "The multipart upload is malformed." };

  test("answers a size error from request.file() with the same fixed 413", async () => {
    const error = Object.assign(new Error("request file too large"), {
      code: "FST_REQ_FILE_TOO_LARGE",
      statusCode: 413
    });
    const { app, calls, upload } = await buildUploadApp(undefined, error);

    const response = await upload(multipartBody({ filename: "notes.txt" }));

    expect(response.statusCode).toBe(413);
    expect(response.json()).toEqual(tooLarge);
    expect(calls.put).toEqual([]);
    await app.close();
  });

  test("does not report a truncated body as too large", async () => {
    const { app, calls, upload } = await buildUploadApp();

    const response = await upload(multipartBody({ filename: "notes.txt", truncated: true }));

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual(malformed);
    expect(calls.put).toEqual([]);
    await app.close();
  });

  test("does not report a body without a multipart boundary as too large", async () => {
    const { app, calls, upload } = await buildUploadApp();

    const response = await upload(multipartBody({ filename: "notes.txt" }), "multipart/form-data");

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual(malformed);
    expect(calls.put).toEqual([]);
    await app.close();
  });

  test("keeps unexpected upload failures opaque", async () => {
    const { app, calls, upload } = await buildUploadApp(undefined, new Error("storage.internal connection failed"));
    const response = await upload(multipartBody({ filename: "notes.txt" }));
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: "internal_error", message: "An unexpected error occurred." });
    expect(calls.put).toEqual([]);
    await app.close();
  });

  test("keeps the status and code of a 4xx parser error", async () => {
    const { app, calls, upload } = await buildUploadApp();

    const response = await upload(multipartBody({ filename: "notes.txt", fileField: "toString" }));

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: "FST_PROTO_VIOLATION",
      message: "prototype property is not allowed as field name"
    });
    expect(calls.put).toEqual([]);
    await app.close();
  });
});
