import Fastify from "fastify";
import { describe, expect, onTestFinished, test, vi } from "vitest";

import { createTestConfig } from "../../test-helpers/test-config.js";
import { FakePool } from "../../test-helpers/fake-pool.js";
import { ArtifactCursorError, type AdminArtifactIndexRecord, type ArtifactRecord } from "../../services/artifacts/artifact-store.js";
import { registerAdminArtifactRoutes, type AdminArtifactRouteStores } from "./admin-artifact-routes.js";

const artifactId = "0196f7ca-8d4b-7a70-9f3f-111111111111";

async function buildMintApp(artifactRow: Record<string, unknown> = {}, options: { failAudit?: boolean } = {}) {
  const pool = new FakePool()
    .onQuery(/INSERT INTO audit_events/, () => {
      if (options.failAudit) throw new Error("audit insert failed");
      return { rows: [], rowCount: 1 };
    })
    .onQuery(/INSERT INTO users/, () => ({ rows: [], rowCount: 1 }))
    .onQuery(/FROM artifacts/, () => ({
      rows: [
        {
          artifact_id: artifactId,
          session_id: "session-1",
          user_id: "owner-user",
          artifact_type: "generated",
          artifact_name: "report.txt",
          mime_type: "text/plain",
          storage_backend: "local",
          storage_key: `tenant-A/${artifactId}.txt`,
          status: "ready",
          detail_json: {},
          ...artifactRow
        }
      ],
      rowCount: 1
    }))
    .onQuery(/INSERT INTO artifact_download_tokens/, () => ({
      rows: [{ token: "download-token", expires_at: new Date(Date.now() + 60_000) }],
      rowCount: 1
    }));
  const app = Fastify();
  app.decorate("config", createTestConfig());
  app.decorate("db", pool.asPool());
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId: "admin-user",
      tenantId: "tenant-A",
      role: "admin",
      isAdmin: true
    };
  });
  await registerAdminArtifactRoutes(app, { artifacts: { listForAdmin: async () => ({ items: [], nextCursor: null }) } });
  return { app, pool };
}

const mintedToken = (pool: FakePool) =>
  pool.queries.some((query) => query.text.includes("INSERT INTO artifact_download_tokens"));

/** The mint events that the route wrote in the token's transaction. */
const mintEvents = (pool: FakePool) => pool.queries
  .filter((query) => query.text.includes("INSERT INTO audit_events") && query.values[4] === "admin.artifact.download_token_minted")
  .map((query) => ({ tenantId: query.values[0], userId: query.values[2], payload: JSON.parse(String(query.values[5])) }));

describe("admin artifact download tokens", () => {
  test("records the admin actor and artifact owner in the token's transaction", async () => {
    const { app, pool } = await buildMintApp();

    const response = await app.inject({
      method: "POST",
      url: `/admin/artifacts/${artifactId}/download-token`,
      headers: { "user-agent": "test-agent" }
    });

    expect(response.statusCode).toBe(200);
    expect(mintEvents(pool)).toEqual([{
      tenantId: "tenant-A",
      userId: "admin-user",
      payload: {
        artifactId, actorUserId: "admin-user", ownerUserId: "owner-user", sessionId: "session-1", projectId: null
      }
    }]);
    const texts = pool.queries.map((query) => query.text.trim());
    expect(texts.findIndex((text) => text.includes("INSERT INTO audit_events")))
      .toBeLessThan(texts.indexOf("COMMIT"));
    await app.close();
  });

  test("mints a token for a file of a project session and names the project in the event", async () => {
    const { app, pool } = await buildMintApp({ project_id: "project-1" });

    const response = await app.inject({ method: "POST", url: `/admin/artifacts/${artifactId}/download-token` });

    expect(response.statusCode).toBe(200);
    expect(mintEvents(pool).map((event) => event.payload)).toEqual([{
      artifactId, actorUserId: "admin-user", ownerUserId: "owner-user", sessionId: "session-1", projectId: "project-1"
    }]);
    // The tenant is the scope of the lookup: no condition on the project of the session.
    const lookup = pool.queries.find((query) => query.text.includes("FROM artifacts a"))!;
    expect(lookup.text).toContain("WHERE a.tenant_id = $1 AND a.artifact_id = $2");
    expect(lookup.text).not.toContain("project_id IS NULL");
    expect(lookup.values).toEqual(["tenant-A", artifactId]);
    await app.close();
  });

  test("returns no token when the mint's audit event cannot be written", async () => {
    const { app, pool } = await buildMintApp({}, { failAudit: true });

    const response = await app.inject({ method: "POST", url: `/admin/artifacts/${artifactId}/download-token` });

    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain("download-token");
    expect(pool.queries.map((query) => query.text.trim())).toContain("ROLLBACK");
    await app.close();
  });

  test.each(["blocked", "pending", "scanning"] as const)(
    "refuses a ready artifact whose PII verdict is %s, without a token or an audit event",
    async (piiStatus) => {
      // The status column says ready; only the PII verdict says otherwise.
      const { app, pool } = await buildMintApp({
        status: "ready",
        detail_json: { pii: { status: piiStatus } }
      });

      const response = await app.inject({
        method: "POST",
        url: `/admin/artifacts/${artifactId}/download-token`
      });

      expect(response.statusCode).toBe(409);
      expect(response.json().error).toBe("artifact_not_ready");
      expect(mintedToken(pool)).toBe(false);
      expect(mintEvents(pool)).toEqual([]);
      await app.close();
    }
  );

  test("selects the PII verdict so the eligibility rule can read it", async () => {
    const { app, pool } = await buildMintApp();

    await app.inject({ method: "POST", url: `/admin/artifacts/${artifactId}/download-token` });

    const select = pool.queries.find((query) => query.text.includes("FROM artifacts"));
    expect(select?.text).toContain("a.detail_json");
    await app.close();
  });

  test.each([
    ["a detect-only verdict with findings", { pii: { status: "scanned", modeApplied: "detect", findingsCount: 4 } }],
    ["a transformed verdict", { pii: { status: "transformed" } }],
    ["no verdict", {}]
  ])("still mints a token for a ready artifact with %s", async (_label, detail) => {
    const { app, pool } = await buildMintApp({ detail_json: detail });

    const response = await app.inject({
      method: "POST",
      url: `/admin/artifacts/${artifactId}/download-token`
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().download.token).toBe("download-token");
    expect(mintedToken(pool)).toBe(true);
    await app.close();
  });

  test("refuses an artifact that is not ready, whatever its PII verdict", async () => {
    const { app, pool } = await buildMintApp({
      status: "pending",
      detail_json: { pii: { status: "scanned" } }
    });

    const response = await app.inject({
      method: "POST",
      url: `/admin/artifacts/${artifactId}/download-token`
    });

    expect(response.statusCode).toBe(409);
    expect(mintedToken(pool)).toBe(false);
    await app.close();
  });
});

function indexRecord(overrides: Partial<ArtifactRecord> = {}, names: Partial<AdminArtifactIndexRecord> = {}): AdminArtifactIndexRecord {
  return {
    artifact: {
      id: 7,
      artifactId,
      sessionId: "session-1",
      userId: "member-1",
      artifactType: "upload",
      sourceArtifactId: null,
      artifactName: "report.txt",
      tags: ["finance"],
      description: "Quarterly forecast",
      mimeType: "text/plain",
      storageBackend: "bucket",
      storageKey: "tenant-A/member-1/session-1/secret-key.txt",
      fileSizeBytes: 12,
      checksumSha256: "checksum-value",
      status: "ready",
      createdByType: "user",
      createdByRef: null,
      detail: {},
      createdAt: "2026-11-01T10:00:00.000Z",
      updatedAt: "2026-11-01T10:00:00.000Z",
      ...overrides
    },
    userEmail: "member-1@example.test",
    sessionName: "Forecast chat",
    projectId: null,
    projectName: null,
    ...names
  };
}

async function buildIndexApp(
  listForAdmin: AdminArtifactRouteStores["artifacts"]["listForAdmin"],
  auth: { role: "owner" | "admin" | "member"; isAdmin: boolean } = { role: "admin", isAdmin: true }
) {
  const app = Fastify();
  onTestFinished(() => app.close());
  app.decorate("config", createTestConfig());
  app.decorate("db", new FakePool().onQuery(/INSERT INTO users/, () => ({ rows: [], rowCount: 1 })).asPool());
  app.addHook("preHandler", async (request) => {
    request.auth = { userId: "caller", tenantId: "tenant-A", ...auth };
  });
  await registerAdminArtifactRoutes(app, { artifacts: { listForAdmin } });
  return app;
}

describe("admin file index", () => {
  test("refuses a member with 403 admin_required and reads nothing", async () => {
    const listForAdmin = vi.fn();
    const app = await buildIndexApp(listForAdmin, { role: "member", isAdmin: false });

    const response = await app.inject({ method: "GET", url: "/admin/artifacts" });

    expect(response.statusCode).toBe(403);
    expect(response.json().error).toBe("admin_required");
    expect(listForAdmin).not.toHaveBeenCalled();
  });

  test.each(["owner", "admin"] as const)("lists the caller's tenant for an %s, with the filters of the query", async (role) => {
    const listForAdmin = vi.fn(async () => ({ items: [indexRecord()], nextCursor: "next-page" }));
    const app = await buildIndexApp(listForAdmin, { role, isAdmin: true });

    const response = await app.inject({
      method: "GET",
      url: "/admin/artifacts?userId=member-1&q=forecast&tag=Finance&type=upload&status=ready&status=failed" +
        "&mimeClass=text&sort=name_asc&limit=10&cursor=abc"
    });

    expect(response.statusCode).toBe(200);
    // The tenant comes from the caller's session, never from the query.
    expect(listForAdmin).toHaveBeenCalledExactlyOnceWith("tenant-A", {
      userId: "member-1", q: "forecast", tag: "finance", artifactType: ["upload"], status: ["ready", "failed"],
      mimeClass: ["text"], sort: "name_asc", limit: 10, cursor: "abc"
    });
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.json()).toEqual({
      items: [{
        artifactId, sessionId: "session-1", sessionName: "Forecast chat", projectId: null, projectName: null, userId: "member-1",
        userEmail: "member-1@example.test", artifactType: "upload", artifactName: "report.txt", tags: ["finance"],
        description: "Quarterly forecast", mimeType: "text/plain", fileSizeBytes: 12, status: "ready", pii: null,
        canDownload: true, createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z"
      }],
      nextCursor: "next-page"
    });
  });

  test("sends no storage field of the record", async () => {
    const app = await buildIndexApp(async () => ({ items: [indexRecord()], nextCursor: null }));

    const response = await app.inject({ method: "GET", url: "/admin/artifacts" });

    expect(response.body).not.toContain("secret-key");
    expect(response.body).not.toContain("checksum-value");
    expect(Object.keys(response.json().items[0])).not.toEqual(expect.arrayContaining(["storageKey", "storageBackend", "id"]));
  });

  test.each<[string, Pick<ArtifactRecord, "status" | "detail">, boolean]>([
    ["a pending upload", { status: "pending", detail: { pii: { status: "pending" } } }, false],
    ["a file in processing", { status: "processing", detail: {} }, false],
    ["a failed file", { status: "failed", detail: {} }, false],
    ["a ready file with a blocked verdict", { status: "ready", detail: { pii: { status: "blocked", blockReason: "policy" } } }, false],
    ["a ready file with a failed scan", { status: "ready", detail: { pii: { status: "failed" } } }, false],
    ["a ready file with findings in detect mode", { status: "ready", detail: { pii: { status: "scanned", findingsCount: 3 } } }, true]
  ])("lists %s with its state and the result of the download rule", async (_label, overrides, canDownload) => {
    const app = await buildIndexApp(async () => ({ items: [indexRecord(overrides)], nextCursor: null }));

    const response = await app.inject({ method: "GET", url: "/admin/artifacts" });

    expect(response.statusCode).toBe(200);
    expect(response.json().items[0]).toMatchObject({
      status: overrides.status,
      pii: overrides.detail.pii ?? null,
      canDownload
    });
  });

  test.each(["malformed_cursor", "cursor_sort_filter_mismatch"] as const)("answers 400 %s for a cursor that the store refuses", async (reason) => {
    const app = await buildIndexApp(async () => { throw new ArtifactCursorError(reason); });

    const response = await app.inject({ method: "GET", url: "/admin/artifacts?cursor=abc" });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe(reason);
  });

  test.each([
    "sort=newest", "status=deleted", "type=derived", "mimeClass=video", "limit=0", "limit=101", `userId=${"u".repeat(121)}`
  ])("refuses the query %s with 400 and reads nothing", async (query) => {
    const listForAdmin = vi.fn();
    const app = await buildIndexApp(listForAdmin);

    const response = await app.inject({ method: "GET", url: `/admin/artifacts?${query}` });

    expect(response.statusCode).toBe(400);
    expect(listForAdmin).not.toHaveBeenCalled();
  });
});
