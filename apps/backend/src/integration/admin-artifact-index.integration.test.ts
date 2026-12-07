import { randomUUID } from "node:crypto";

import Fastify from "fastify";
import { describe, expect, onTestFinished, test } from "vitest";

import type { AdminArtifactRow } from "@cogniplane/shared-types";

import { registerAdminArtifactRoutes } from "../routes/admin/admin-artifact-routes.js";
import { ArtifactStore } from "../services/artifacts/artifact-store.js";
import { ProjectMemberStore } from "../services/project-member-store.js";
import { ProjectStore } from "../services/project-store.js";
import { createTestConfig } from "../test-helpers/test-config.js";
import { adminDatabaseUrl, appPool, superuserPool } from "./support/database.js";
import { seedMembership, seedSession, seedTenant, seedUser } from "./support/fixtures.js";

type Role = "owner" | "admin" | "member";

/**
 * A ready upload. Its id is a UUID, as the token route requires, and its name
 * holds the id, so a search for the id finds this file only.
 */
async function seedArtifact(tenantId: string, userId: string, sessionId: string): Promise<string> {
  const artifactId = randomUUID();
  await superuserPool().query(
    `INSERT INTO artifacts
       (artifact_id, tenant_id, session_id, user_id, artifact_type, artifact_name,
        mime_type, storage_backend, storage_key, status)
     VALUES ($1, $2, $3, $4, 'upload', $5, 'text/plain', 'local', $6, 'ready')`,
    [artifactId, tenantId, sessionId, userId, `${artifactId}.txt`, `${tenantId}/${artifactId}`]
  );
  return artifactId;
}

/** One member of a tenant with a personal session and one file in it. */
async function seedMemberWithFile(tenantId: string, role: Role = "member") {
  const userId = await seedUser();
  await seedMembership(tenantId, userId, role);
  const sessionId = await seedSession(tenantId, userId);
  const artifactId = await seedArtifact(tenantId, userId, sessionId);
  return { userId, sessionId, artifactId };
}

/** A tenant with an owner and two members. Each has one file in a personal session. */
async function seedTenantWithMembers() {
  const tenantId = await seedTenant();
  const owner = await seedMemberWithFile(tenantId, "owner");
  const first = await seedMemberWithFile(tenantId);
  const second = await seedMemberWithFile(tenantId);
  return { tenantId, owner, first, second, artifactIds: [owner.artifactId, first.artifactId, second.artifactId] };
}

/** The real route and store on the `app_user` pool. `as` sets the caller of the next requests. */
async function indexApp() {
  const app = Fastify();
  onTestFinished(() => app.close());
  app.decorate("db", appPool());
  app.decorate("config", createTestConfig());
  let auth = { tenantId: "", userId: "", role: "member" as Role, isAdmin: false };
  app.addHook("preHandler", async (request) => { request.auth = auth; });
  await registerAdminArtifactRoutes(app, { artifacts: new ArtifactStore(appPool()) });

  const list = async (query = "") => {
    const response = await app.inject({ method: "GET", url: `/admin/artifacts${query ? `?${query}` : ""}` });
    return {
      statusCode: response.statusCode,
      error: response.json().error as string | undefined,
      items: (response.json().items ?? []) as AdminArtifactRow[],
      nextCursor: (response.json().nextCursor ?? null) as string | null
    };
  };
  return {
    app,
    list,
    as(tenantId: string, userId: string, role: Role) {
      auth = { tenantId, userId, role, isAdmin: role !== "member" };
    },
    /** Every file of the list, read in pages of `limit`. */
    async all(query: string, limit: number) {
      const seen: string[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 20; page += 1) {
        const result = await list(`${query}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
        expect(result.statusCode).toBe(200);
        seen.push(...result.items.map((item) => item.artifactId));
        if (!result.nextCursor) break;
        cursor = result.nextCursor;
      }
      return seen;
    }
  };
}

const ids = (items: AdminArtifactRow[]) => items.map((item) => item.artifactId).sort();

describe.skipIf(!adminDatabaseUrl())("admin file index", () => {
  test("an admin and an owner find the files of two members; a member gets 403", async () => {
    const tenant = await seedTenantWithMembers();
    const admin = await seedMemberWithFile(tenant.tenantId, "admin");
    const h = await indexApp();

    for (const [caller, role] of [[tenant.owner, "owner"], [admin, "admin"]] as const) {
      h.as(tenant.tenantId, caller.userId, role);
      const page = await h.list();
      expect(page.statusCode).toBe(200);
      expect(ids(page.items)).toEqual([...tenant.artifactIds, admin.artifactId].sort());
    }

    const row = (await h.list(`userId=${tenant.first.userId}`)).items;
    expect(row).toMatchObject([{
      artifactId: tenant.first.artifactId,
      sessionId: tenant.first.sessionId,
      sessionName: "integration session",
      userId: tenant.first.userId,
      userEmail: `${tenant.first.userId}@example.test`,
      status: "ready",
      pii: null,
      canDownload: true
    }]);
    expect(ids((await h.list(`userId=${tenant.second.userId}`)).items)).toEqual([tenant.second.artifactId]);

    h.as(tenant.tenantId, tenant.first.userId, "member");
    const refused = await h.list();
    expect(refused).toMatchObject({ statusCode: 403, error: "admin_required", items: [] });
  });

  test("a query or a cursor returns no file of another tenant", async () => {
    const tenant = await seedTenantWithMembers();
    const foreign = await seedTenantWithMembers();
    // A user of the other tenant also has a membership and a file here, so
    // the member filter alone would not tell the two tenants apart.
    await seedMembership(tenant.tenantId, foreign.first.userId);
    const guestSession = await seedSession(tenant.tenantId, foreign.first.userId);
    const guestFile = await seedArtifact(tenant.tenantId, foreign.first.userId, guestSession);
    const own = [...tenant.artifactIds, guestFile].sort();
    const h = await indexApp();

    h.as(tenant.tenantId, tenant.owner.userId, "owner");
    expect(ids((await h.list()).items)).toEqual(own);
    expect(ids((await h.list(`userId=${foreign.first.userId}`)).items)).toEqual([guestFile]);
    expect((await h.list(`userId=${foreign.second.userId}`)).items).toEqual([]);
    expect((await h.list(`q=${foreign.second.artifactId}`)).items).toEqual([]);
    expect(ids((await h.list(`q=${tenant.second.artifactId}`)).items)).toEqual([tenant.second.artifactId]);

    // A cursor is a position, not a scope. A cursor of the other tenant pages
    // this tenant's files only, and the reverse.
    for (const sort of ["created_desc", "name_asc", "size_asc"]) {
      h.as(foreign.tenantId, foreign.owner.userId, "owner");
      const foreignPage = await h.list(`sort=${sort}&limit=1`);
      expect(foreignPage.nextCursor).toBeTruthy();
      expect(foreign.artifactIds).toContain(foreignPage.items[0]!.artifactId);

      h.as(tenant.tenantId, tenant.owner.userId, "owner");
      const crossed = await h.list(`sort=${sort}&limit=100&cursor=${encodeURIComponent(foreignPage.nextCursor!)}`);
      expect(crossed.statusCode).toBe(200);
      for (const item of crossed.items) expect(own).toContain(item.artifactId);
    }

    // The store applies the tenant predicate for a caller with broader database rights too.
    const broad = await new ArtifactStore(superuserPool()).listForAdmin(tenant.tenantId, { limit: 100 });
    expect(broad.items.map((item) => item.artifact.artifactId).sort()).toEqual(own);
  });

  test("pages visit every file of every member once, in order, and a cursor stays with its filters", async () => {
    const tenant = await seedTenantWithMembers();
    const extra = await seedArtifact(tenant.tenantId, tenant.first.userId, tenant.first.sessionId);
    const all = [...tenant.artifactIds, extra];
    // Equal timestamps, names and sizes across members: the id carries the order.
    await superuserPool().query(
      `UPDATE artifacts SET created_at = '2026-11-20T12:00:00.123456Z', artifact_name = 'same.txt', file_size_bytes = 5
       WHERE artifact_id = ANY($1::text[])`, [all]);
    const h = await indexApp();
    h.as(tenant.tenantId, tenant.owner.userId, "owner");

    for (const [sort, column, direction] of [
      ["created_desc", "created_at", "DESC"], ["created_asc", "created_at", "ASC"],
      ["name_asc", "artifact_name", "ASC"], ["size_desc", "file_size_bytes", "DESC"]
    ] as const) {
      const expected = await superuserPool().query<{ artifact_id: string }>(
        `SELECT artifact_id FROM artifacts WHERE tenant_id = $1 ORDER BY ${column} ${direction}, id ${direction}`,
        [tenant.tenantId]);
      expect(await h.all(`sort=${sort}`, 1)).toEqual(expected.rows.map((row) => row.artifact_id));
    }
    expect((await h.all(`userId=${tenant.first.userId}`, 1)).sort()).toEqual([tenant.first.artifactId, extra].sort());

    const cursor = encodeURIComponent((await h.list("limit=1")).nextCursor!);
    expect(await h.list(`limit=1&userId=${tenant.first.userId}&cursor=${cursor}`))
      .toMatchObject({ statusCode: 400, error: "cursor_sort_filter_mismatch" });
    expect(await h.list(`limit=1&sort=name_asc&cursor=${cursor}`))
      .toMatchObject({ statusCode: 400, error: "cursor_sort_filter_mismatch" });
    expect(await h.list("cursor=not-a-cursor")).toMatchObject({ statusCode: 400, error: "malformed_cursor" });
  });

  test("a cursor that the caller edited gets 400 malformed_cursor, in the admin index and in the member browser", async () => {
    const tenant = await seedTenantWithMembers();
    const { userId, sessionId } = tenant.first;
    await seedArtifact(tenant.tenantId, userId, sessionId);
    await superuserPool().query(
      "UPDATE artifacts SET created_at = '2026-11-20T12:00:00.123400Z', file_size_bytes = 5 WHERE tenant_id = $1",
      [tenant.tenantId]);
    const h = await indexApp();
    h.as(tenant.tenantId, tenant.owner.userId, "owner");
    const member = new ArtifactStore(appPool());
    const decode = (cursor: string) =>
      JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>;
    const encode = (cursor: unknown) => Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");

    // PostgreSQL refuses each value in the cast of the query, and a check with
    // `Date.parse` or `Number.isInteger` accepts it. The route then returned 500.
    const edits = [
      { sort: "created_desc", field: "k", cast: "timestamptz", values: ["1", "Dec 6", "2026-02-31T00:00:00.000000Z"] },
      { sort: "size_asc", field: "k", cast: "bigint", values: [1e30, 1e21] },
      { sort: "name_asc", field: "k", cast: "text", values: ["a\u0000b"] },
      { sort: "name_asc", field: "id", cast: "bigint", values: [1e30] }
    ] as const;
    for (const { cast, values } of edits) {
      for (const value of values) {
        await expect(appPool().query(`SELECT $1::${cast}`, [value]), `${JSON.stringify(value)}::${cast}`).rejects.toThrow();
      }
    }

    const results: string[] = [];
    for (const { sort, field, values } of edits) {
      const adminCursor = decode((await h.list(`sort=${sort}&limit=1`)).nextCursor!);
      const memberCursor = decode((await member.listForUser(tenant.tenantId, userId, { sort, limit: 1 })).nextCursor!);
      for (const value of values) {
        const label = `${sort} ${field}=${JSON.stringify(value)}`;
        const response = await h.list(
          `sort=${sort}&limit=1&cursor=${encodeURIComponent(encode({ ...adminCursor, [field]: value }))}`);
        results.push(`admin ${label}: ${response.statusCode} ${response.error}`);
        const error = await member
          .listForUser(tenant.tenantId, userId, { sort, limit: 1, cursor: encode({ ...memberCursor, [field]: value }) })
          .then(() => "no error", (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)));
        results.push(`member ${label}: ${error}`);
      }
    }
    expect(results).toEqual(edits.flatMap(({ sort, field, values }) => values.flatMap((value) => {
      const label = `${sort} ${field}=${JSON.stringify(value)}`;
      return [`admin ${label}: 400 malformed_cursor`, `member ${label}: malformed_cursor`];
    })));

    // The server writes the time of a cursor as UTC text with six fraction
    // digits. A cursor from before that format (`created_at::text`: the time
    // zone of the session, no zeros at the end of the fraction) gives the same page.
    const first = await h.list("limit=1");
    const cursor = decode(first.nextCursor!);
    expect(cursor.k).toBe("2026-11-20T12:00:00.123400Z");
    const next = await h.list(`limit=1&cursor=${encodeURIComponent(first.nextCursor!)}`);
    expect(next.items).toHaveLength(1);
    for (const k of ["2026-11-20 12:00:00.1234+00", "2026-11-20 17:30:00.1234+05:30"]) {
      expect(await h.list(`limit=1&cursor=${encodeURIComponent(encode({ ...cursor, k }))}`), k).toEqual(next);
    }
  });

  // The rule and its role, tenant and audit cases: admin-project-content-access.integration.test.ts.
  test("lists project files with their project, with or without a project role, and with the member filter", async () => {
    const tenant = await seedTenantWithMembers();
    const projects = new ProjectStore(appPool());
    const artifacts = new ArtifactStore(appPool());
    const projectFile = async (visibility: "private" | "organization") => {
      const project = await projects.create(tenant.tenantId, tenant.first.userId, `Project ${visibility}`);
      if (visibility === "organization") {
        await superuserPool().query(
          "UPDATE projects SET visibility = 'organization', organization_role = 'viewer' WHERE project_id = $1",
          [project.projectId]);
      }
      const sessionId = (await projects.createSession(tenant.tenantId, tenant.first.userId, project.projectId, "Project chat"))!;
      const artifact = await artifacts.create({
        tenantId: tenant.tenantId, userId: tenant.first.userId, sessionId, artifactType: "upload",
        artifactName: `${visibility}-project.txt`, mimeType: "text/plain", storageBackend: "local",
        storageKey: `project/${sessionId}`, fileSizeBytes: 4, checksumSha256: "test", status: "ready",
        createdByType: "user", detail: {}
      });
      return { projectId: project.projectId, artifactId: artifact.artifactId };
    };
    const privateFile = await projectFile("private");
    const sharedFile = await projectFile("organization");
    const all = [...tenant.artifactIds, privateFile.artifactId, sharedFile.artifactId].sort();
    const h = await indexApp();
    h.as(tenant.tenantId, tenant.owner.userId, "owner");

    // The owner has no role in the private project.
    expect(ids((await h.list()).items)).toEqual(all);
    const projectRows = (await h.list("q=project&sort=name_asc")).items;
    expect(projectRows).toMatchObject([
      { artifactId: sharedFile.artifactId, projectId: sharedFile.projectId, projectName: "Project organization" },
      { artifactId: privateFile.artifactId, projectId: privateFile.projectId, projectName: "Project private" }
    ]);
    expect(ids((await h.list(`userId=${tenant.first.userId}`)).items))
      .toEqual([tenant.first.artifactId, privateFile.artifactId, sharedFile.artifactId].sort());
    // A file of a personal chat has no project.
    expect((await h.list(`userId=${tenant.second.userId}`)).items)
      .toMatchObject([{ artifactId: tenant.second.artifactId, projectId: null, projectName: null }]);

    // A project role changes nothing: the list and the token route give the same files.
    await new ProjectMemberStore(appPool()).setMember(
      { tenantId: tenant.tenantId, userId: tenant.first.userId, projectId: privateFile.projectId }, tenant.owner.userId, "viewer");
    expect(ids((await h.list()).items)).toEqual(all);
    for (const file of [privateFile, sharedFile]) {
      const mint = await h.app.inject({ method: "POST", url: `/admin/artifacts/${file.artifactId}/download-token` });
      expect(mint.statusCode).toBe(200);
    }

    // Pages of one file visit the personal and the project files once.
    expect((await h.all("sort=created_asc", 1)).sort()).toEqual(all);
  });

  test("lists each state as the download route treats it, and leaves out deleted files and derived records", async () => {
    const tenant = await seedTenantWithMembers();
    const { userId, sessionId } = tenant.first;
    const seed = () => seedArtifact(tenant.tenantId, userId, sessionId);
    const update = (artifactId: string, sql: string, values: unknown[] = []) =>
      superuserPool().query(`UPDATE artifacts SET ${sql} WHERE artifact_id = $1`, [artifactId, ...values]);

    const states = {
      ready: tenant.first.artifactId,
      findings: await seed(),
      pending: await seed(),
      processing: await seed(),
      failed: await seed(),
      blocked: await seed(),
      // The object is gone after a PII rejection; the row and its verdict stay.
      released: await seed()
    };
    await update(states.findings, `detail_json = '{"pii":{"status":"scanned","findingsCount":2}}'`);
    await update(states.pending, `status = 'pending', detail_json = '{"pii":{"status":"pending"}}'`);
    await update(states.processing, "status = 'processing'");
    await update(states.failed, "status = 'failed'");
    await update(states.blocked, `detail_json = '{"pii":{"status":"blocked","blockReason":"policy"}}'`);
    await update(states.released,
      `status = 'failed', storage_released_at = NOW(), detail_json = '{"pii":{"status":"failed"}}'`);
    const deleted = await seed();
    await update(deleted, "status = 'deleted'");
    const derived = await seed();
    await update(derived, "artifact_type = 'derived', source_artifact_id = $2", [states.ready]);

    const h = await indexApp();
    h.as(tenant.tenantId, tenant.owner.userId, "owner");
    const items = (await h.list(`userId=${userId}&limit=100`)).items;

    expect(ids(items)).toEqual(Object.values(states).sort());
    const byId = new Map(items.map((item) => [item.artifactId, item]));
    const expected: Record<keyof typeof states, [AdminArtifactRow["status"], string | null, boolean]> = {
      ready: ["ready", null, true],
      findings: ["ready", "scanned", true],
      pending: ["pending", "pending", false],
      processing: ["processing", null, false],
      failed: ["failed", null, false],
      blocked: ["ready", "blocked", false],
      released: ["failed", "failed", false]
    };
    for (const [name, [status, piiStatus, canDownload]] of Object.entries(expected)) {
      const artifactId = states[name as keyof typeof states];
      expect(byId.get(artifactId), name).toMatchObject({ status, canDownload });
      expect(byId.get(artifactId)!.pii?.status ?? null, name).toBe(piiStatus);
      // The row and the token route give the same answer for each state.
      const mint = await h.app.inject({ method: "POST", url: `/admin/artifacts/${artifactId}/download-token` });
      expect(mint.statusCode, name).toBe(canDownload ? 200 : 409);
    }
    expect(ids((await h.list(`userId=${userId}&status=failed`)).items)).toEqual([states.failed, states.released].sort());
    for (const hidden of [deleted, derived]) expect((await h.list(`q=${hidden}`)).items).toEqual([]);

    // Each token has its audit event with the admin and the owner; a refusal has none.
    const events = await superuserPool().query<{ user_id: string; payload: { artifactId: string; ownerUserId: string } }>(
      "SELECT user_id, payload FROM audit_events WHERE tenant_id = $1 AND event_type = 'admin.artifact.download_token_minted'",
      [tenant.tenantId]);
    expect(events.rows.map((row) => row.payload.artifactId).sort()).toEqual([states.ready, states.findings].sort());
    for (const row of events.rows) {
      expect(row).toMatchObject({ user_id: tenant.owner.userId, payload: { ownerUserId: userId } });
    }
  });

  test("keeps the files of a deleted personal chat and of a removed member", async () => {
    const tenant = await seedTenantWithMembers();
    await superuserPool().query("UPDATE sessions SET status = 'deleted' WHERE session_id = $1", [tenant.first.sessionId]);
    await superuserPool().query("DELETE FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2",
      [tenant.tenantId, tenant.second.userId]);
    const h = await indexApp();
    h.as(tenant.tenantId, tenant.owner.userId, "owner");

    expect(ids((await h.list()).items)).toEqual([...tenant.artifactIds].sort());
    for (const artifactId of [tenant.first.artifactId, tenant.second.artifactId]) {
      const mint = await h.app.inject({ method: "POST", url: `/admin/artifacts/${artifactId}/download-token` });
      expect(mint.statusCode).toBe(200);
    }
  });

  test("has the index that serves a tenant's newest files", async () => {
    const index = await superuserPool().query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE tablename = 'artifacts' AND indexname = 'idx_artifacts_tenant_created'");
    expect(index.rows[0]?.indexdef).toContain("(tenant_id, created_at DESC, id DESC) WHERE (status <> 'deleted'::text)");
  });
});
