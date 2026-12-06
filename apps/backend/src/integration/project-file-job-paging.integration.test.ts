// Project list, file version history and scheduled job list on PostgreSQL
// (issue #45, "Page project lists, file version history and scheduled jobs").
// Unit tests of these routes use fakes, so they cannot show that the keyset
// pages neither repeat nor skip a row, that RLS and the project roles still
// select the rows, or that a new file moves its project up the list. These
// tests run the routes and stores as `app_user` under RLS.

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import Fastify from "fastify";
import { describe, expect, onTestFinished, test } from "vitest";

import { registerProjectFileRoutes } from "../routes/project-files.js";
import { registerProjectRoutes, type ProjectRouteStores } from "../routes/projects.js";
import { ArtifactStore } from "../services/artifacts/artifact-store.js";
import { ProjectFileStore } from "../services/project-file-store.js";
import { ProjectStore } from "../services/project-store.js";
import { decodeScheduledJobListCursor, UserSettingsStore } from "../services/user-settings-store.js";
import { disabledDraftPii } from "../test-helpers/composition-stubs.js";
import { adminDatabaseUrl, appPool, superuserPool } from "./support/database.js";
import { seedMembership, seedSession, seedTenant, seedUser } from "./support/fixtures.js";

const deferredActivitySql = fileURLToPath(
  new URL("../../db/deferred/project-artifact-activity.sql", import.meta.url)
);

type Member = { tenantId: string; userId: string };

async function seedMember(tenantId?: string): Promise<Member> {
  const tenant = tenantId ?? await seedTenant();
  const userId = await seedUser();
  await seedMembership(tenant, userId);
  return { tenantId: tenant, userId };
}

async function app(member: Member) {
  const projects = new ProjectStore(appPool());
  const files = new ProjectFileStore(appPool(), { warn() {} }, disabledDraftPii);
  const server = Fastify();
  server.decorate("db", appPool());
  server.addHook("preHandler", async (request) => {
    request.auth = { ...member, role: "member", isAdmin: false };
  });
  await registerProjectRoutes(server, { projects } as unknown as ProjectRouteStores);
  await registerProjectFileRoutes(server, {
    artifactStorage: {}, artifactProcessor: {}, limits: {}, projectFiles: files
  } as never);
  onTestFinished(() => server.close());
  return { server, projects, files };
}

async function readAllProjects(server: Awaited<ReturnType<typeof app>>["server"], query: string) {
  const seen: { projectId: string; updatedAt: string }[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const response = await server.inject({
      method: "GET", url: `/projects?${query}${cursor ? `&cursor=${cursor}` : ""}`
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { projects: { projectId: string; updatedAt: string }[]; nextCursor: string | null };
    seen.push(...body.projects.map(({ projectId, updatedAt }) => ({ projectId, updatedAt })));
    cursor = body.nextCursor;
    pages++;
  } while (cursor && pages < 20);
  return { seen, pages };
}

describe.skipIf(!adminDatabaseUrl())("project list pages", () => {
  test("pages neither repeat nor skip a project, in activity order, with ties in id order", async () => {
    const owner = await seedMember();
    const colleague = await seedMember(owner.tenantId);
    const outsider = await seedMember();
    const { server, projects } = await app(owner);

    const own: string[] = [];
    for (let index = 0; index < 5; index++) {
      own.push((await projects.create(owner.tenantId, owner.userId, `Own ${index}`)).projectId);
    }
    const shared = (await projects.create(owner.tenantId, colleague.userId, "Shared")).projectId;
    const privateToColleague = (await projects.create(owner.tenantId, colleague.userId, "Private")).projectId;
    const foreign = (await projects.create(outsider.tenantId, outsider.userId, "Foreign")).projectId;
    await superuserPool().query("UPDATE projects SET visibility = 'organization' WHERE project_id = $1", [shared]);
    // Three projects share one activity time to the microsecond: only the id
    // orders them, and a cursor without microseconds would skip or repeat one.
    const times = [
      "2026-03-01T10:00:00.000001Z", "2026-03-01T10:00:00.000003Z", "2026-03-01T10:00:00.000003Z",
      "2026-03-01T10:00:00.000002Z", "2026-03-01T10:00:00.000003Z", "2026-02-01T00:00:00Z"
    ];
    const readable = [...own, shared];
    for (const [index, projectId] of readable.entries()) {
      await superuserPool().query("UPDATE projects SET updated_at = $2::timestamptz WHERE project_id = $1", [projectId, times[index]]);
      await superuserPool().query("UPDATE sessions SET updated_at = '2020-01-01' WHERE project_id = $1", [projectId]);
    }
    const expected = readable
      .map((projectId, index) => ({ projectId, at: times[index]! }))
      .sort((left, right) => right.at.localeCompare(left.at) || (left.projectId < right.projectId ? -1 : 1))
      .map(({ projectId }) => projectId);

    const { seen, pages } = await readAllProjects(server, "limit=2");
    expect(pages).toBe(3);
    expect(seen.map(({ projectId }) => projectId)).toEqual(expected);
    expect(seen.map(({ projectId }) => projectId)).not.toContain(privateToColleague);
    expect(seen.map(({ projectId }) => projectId)).not.toContain(foreign);

    // One page with the default limit holds them all, with no cursor.
    const all = (await server.inject({ method: "GET", url: "/projects" })).json();
    expect(all.projects.map((project: { projectId: string }) => project.projectId)).toEqual(expected);
    expect(all.nextCursor).toBeNull();
  });

  test("a cursor of the active list is refused for the archived list", async () => {
    const owner = await seedMember();
    const { server, projects } = await app(owner);
    for (let index = 0; index < 3; index++) await projects.create(owner.tenantId, owner.userId, `P ${index}`);
    const first = (await server.inject({ method: "GET", url: "/projects?limit=1" })).json();
    expect(first.nextCursor).toEqual(expect.any(String));
    const refused = await server.inject({ method: "GET", url: `/projects?archived=true&limit=1&cursor=${first.nextCursor}` });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toBe("invalid_cursor");
  });

  test("a new file in a project session moves the project up; other files do not", async () => {
    const owner = await seedMember();
    const { server, projects } = await app(owner);
    const artifacts = new ArtifactStore(appPool());
    const quiet = await projects.create(owner.tenantId, owner.userId, "Quiet");
    const busy = await projects.create(owner.tenantId, owner.userId, "Busy");
    await superuserPool().query(
      "UPDATE projects SET updated_at = CASE WHEN project_id = $1 THEN '2026-01-02'::timestamptz ELSE '2026-01-01'::timestamptz END WHERE project_id IN ($1, $2)",
      [quiet.projectId, busy.projectId]
    );
    await superuserPool().query("UPDATE sessions SET updated_at = '2020-01-01' WHERE project_id IN ($1, $2)", [quiet.projectId, busy.projectId]);
    const order = async () => (await readAllProjects(server, "limit=1")).seen.map(({ projectId }) => projectId);
    expect(await order()).toEqual([quiet.projectId, busy.projectId]);

    const file = (sessionId: string) => artifacts.create({
      tenantId: owner.tenantId, userId: owner.userId, sessionId, artifactType: "upload", artifactName: "notes.txt",
      mimeType: "text/plain", storageBackend: "local", storageKey: `${owner.tenantId}/${randomUUID()}`,
      fileSizeBytes: 1, checksumSha256: "a".repeat(64), status: "ready", createdByType: "user"
    });
    // A file outside every project changes no project.
    await file(await seedSession(owner.tenantId, owner.userId));
    expect(await order()).toEqual([quiet.projectId, busy.projectId]);

    const sessionId = await projects.createSession(owner.tenantId, owner.userId, busy.projectId, "Work");
    await superuserPool().query("UPDATE sessions SET updated_at = '2020-01-01' WHERE session_id = $1", [sessionId]);
    const created = await file(sessionId!);
    const stored = await superuserPool().query(
      "SELECT artifact_activity_at FROM projects WHERE project_id = $1", [busy.projectId]
    );
    expect(stored.rows[0].artifact_activity_at.toISOString()).toBe(created.createdAt);
    expect(await order()).toEqual([busy.projectId, quiet.projectId]);

    // The deferred file copies the time again; it does not move it back.
    await superuserPool().query("UPDATE projects SET artifact_activity_at = NULL WHERE project_id = $1", [busy.projectId]);
    await superuserPool().query(await readFile(deferredActivitySql, "utf8"));
    const copied = await superuserPool().query("SELECT artifact_activity_at FROM projects WHERE project_id = $1", [busy.projectId]);
    expect(copied.rows[0].artifact_activity_at.toISOString()).toBe(created.createdAt);
    await superuserPool().query("UPDATE projects SET artifact_activity_at = '2030-01-01' WHERE project_id = $1", [busy.projectId]);
    await superuserPool().query(await readFile(deferredActivitySql, "utf8"));
    const kept = await superuserPool().query("SELECT artifact_activity_at FROM projects WHERE project_id = $1", [busy.projectId]);
    expect(kept.rows[0].artifact_activity_at.toISOString()).toBe("2030-01-01T00:00:00.000Z");
  });

  test("migration 105 builds the session index that the activity read uses", async () => {
    const index = await superuserPool().query(
      "SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'sessions_project_updated_idx'"
    );
    expect(index.rows[0]?.indexdef).toBe(
      "CREATE INDEX sessions_project_updated_idx ON public.sessions USING btree (tenant_id, project_id, updated_at) WHERE (project_id IS NOT NULL)"
    );
  });
});

async function seedVersions(member: Member, projectId: string, count: number): Promise<string> {
  const fileId = randomUUID();
  const client = await superuserPool().connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO project_files (tenant_id, project_id, file_id, name, kind, current_version_id, created_by)
       VALUES ($1, $2, $3, 'history.md', 'published', $4, $5)`,
      [member.tenantId, projectId, fileId, `${fileId}-v${count}`, member.userId]
    );
    await client.query(
      `INSERT INTO project_file_versions (tenant_id, project_id, file_id, version_id, version_number, storage_backend,
         storage_key, mime_type, file_size_bytes, checksum_sha256, created_by)
       SELECT $1, $2, $3, $3 || '-v' || n, n, 'local', $3 || '/' || n, 'text/markdown', 1, repeat('a', 64), $4
       FROM generate_series(1, $5::integer) n`,
      [member.tenantId, projectId, fileId, member.userId, count]
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  return fileId;
}

describe.skipIf(!adminDatabaseUrl())("file version history pages", () => {
  test("pages go from the newest version to the first, and an old version can be restored", async () => {
    const owner = await seedMember();
    const { server, projects, files } = await app(owner);
    const project = await projects.create(owner.tenantId, owner.userId, "History");
    const fileId = await seedVersions(owner, project.projectId, 5);
    const url = `/projects/${project.projectId}/library/files/${fileId}/versions`;

    const numbers: number[][] = [];
    let cursor: string | null = null;
    let oldest: string | undefined;
    do {
      const response = await server.inject({ method: "GET", url: `${url}?limit=2${cursor ? `&cursor=${cursor}` : ""}` });
      expect(response.statusCode).toBe(200);
      const body = response.json() as { versions: { versionId: string; versionNumber: number }[]; nextCursor: string | null };
      numbers.push(body.versions.map(({ versionNumber }) => versionNumber));
      oldest = body.versions.at(-1)!.versionId;
      cursor = body.nextCursor;
    } while (cursor);
    expect(numbers).toEqual([[5, 4], [3, 2], [1]]);

    // A client older than paging sends no limit and reads an array.
    const legacy = await server.inject({ method: "GET", url });
    expect(legacy.json().map((version: { versionNumber: number }) => version.versionNumber)).toEqual([5, 4, 3, 2, 1]);

    // Restore takes the version from the last page and the current version from the file row.
    const actor = { ...owner, projectId: project.projectId };
    await files.restoreVersion(actor, fileId, oldest!, `${fileId}-v5`);
    const first = (await server.inject({ method: "GET", url: `${url}?limit=2` })).json();
    expect(first.versions[0]).toMatchObject({ versionNumber: 6, restoredFromVersionId: oldest });
  });

  test("a bad cursor gets 400, and a member of another tenant gets 404", async () => {
    const owner = await seedMember();
    const { server, projects } = await app(owner);
    const project = await projects.create(owner.tenantId, owner.userId, "History");
    const fileId = await seedVersions(owner, project.projectId, 2);
    const url = `/projects/${project.projectId}/library/files/${fileId}/versions`;
    for (const cursor of ["0", "-1", "abc", "2147483648", "01"]) {
      const response = await server.inject({ method: "GET", url: `${url}?cursor=${cursor}` });
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toBe("invalid_cursor");
    }
    const other = await app(await seedMember());
    expect((await other.server.inject({ method: "GET", url: `${url}?limit=2` })).statusCode).toBe(404);
  });
});

describe.skipIf(!adminDatabaseUrl())("scheduled job list pages", () => {
  test("pages neither repeat nor skip a job, and a run between pages does not move a job", async () => {
    const owner = await seedMember();
    const colleague = await seedMember(owner.tenantId);
    const settings = new UserSettingsStore(appPool());
    const created = [
      "2026-03-01T10:00:00.000001Z", "2026-03-01T10:00:00.000002Z", "2026-03-01T10:00:00.000002Z",
      "2026-03-01T10:00:00.000002Z", "2026-02-01T00:00:00Z"
    ];
    const jobs: { jobId: string; createdAt: string }[] = [];
    for (const createdAt of created) {
      const jobId = `job_${randomUUID()}`;
      jobs.push({ jobId, createdAt });
      await superuserPool().query(
        `INSERT INTO scheduled_jobs (job_id, tenant_id, user_id, job_name, cron_expression, time_zone, enabled, created_at)
         VALUES ($1, $2, $3, 'paged job', '0 0 1 1 *', 'UTC', FALSE, $4::timestamptz)`,
        [jobId, owner.tenantId, owner.userId, createdAt]
      );
    }
    await superuserPool().query(
      `INSERT INTO scheduled_jobs (job_id, tenant_id, user_id, job_name, cron_expression, time_zone, enabled)
       VALUES ($1, $2, $3, 'colleague job', '0 0 1 1 *', 'UTC', FALSE)`,
      [`job_${randomUUID()}`, owner.tenantId, colleague.userId]
    );
    const expected = [...jobs]
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || (left.jobId < right.jobId ? 1 : -1))
      .map(({ jobId }) => jobId);

    const seen: string[] = [];
    let page = await settings.listScheduledJobs(owner.tenantId, owner.userId, { limit: 2 });
    seen.push(...page.scheduledJobs.map(({ jobId }) => jobId));
    // A run writes updated_at. The old order (updated_at DESC) would move this job to the top.
    await superuserPool().query("UPDATE scheduled_jobs SET updated_at = NOW() + INTERVAL '1 day' WHERE job_id = $1", [expected.at(-1)]);
    let pages = 1;
    while (page.nextCursor) {
      page = await settings.listScheduledJobs(owner.tenantId, owner.userId, {
        limit: 2, cursor: decodeScheduledJobListCursor(page.nextCursor)
      });
      seen.push(...page.scheduledJobs.map(({ jobId }) => jobId));
      pages++;
    }
    expect(pages).toBe(3);
    expect(seen).toEqual(expected);

    const other = await settings.listScheduledJobs(owner.tenantId, colleague.userId);
    expect(other.scheduledJobs).toHaveLength(1);
    expect(other.nextCursor).toBeNull();
    const foreign = await settings.listScheduledJobs(await seedTenant(), owner.userId);
    expect(foreign).toEqual({ scheduledJobs: [], nextCursor: null });
  });
});

