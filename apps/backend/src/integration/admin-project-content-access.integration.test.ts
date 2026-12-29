import {seedSessionReview} from "./support/fixtures.js";
import {SessionReview} from "../services/session-review.js";
// Admin access to the content of project sessions on PostgreSQL (issue #15).
// The rule is in docs/architecture/auth.md, "Admin access to session
// content": an owner or admin of the tenant reads the header, the transcript
// and the files of each session of the tenant through the Admin routes, with
// or without a project role, and each read of content writes an audit event
// that names the project. The admin role gives nothing on the other routes,
// and nothing in another tenant.
//
// The routes and the stores are the real ones, on the `app_user` pool under
// RLS. The unit tests use a fake client, so they cannot show which rows a
// role reads.

import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";

import Fastify from "fastify";
import { describe, expect, onTestFinished, test, vi } from "vitest";

import type { AdminArtifactRow } from "@cogniplane/shared-types";

import { registerAdminArtifactRoutes } from "../routes/admin/admin-artifact-routes.js";
import { registerAdminSessionDetailRoute } from "../routes/admin/admin-session-detail.js";
import { registerAdminSessionRoutes } from "../routes/admin/admin-session-routes.js";
import { registerAdminSessionTimelineRoutes } from "../routes/admin/admin-session-timeline.js";
import { registerArtifactRoutes, type ArtifactRouteStores } from "../routes/artifacts.js";
import { registerProjectRoutes, type ProjectRouteStores } from "../routes/projects.js";
import { registerSessionRoutes, type SessionRouteStores } from "../routes/sessions.js";
import { ArtifactStore } from "../services/artifacts/artifact-store.js";
import { AuditEventStore } from "../services/audit-event-store.js";
import { MessageStore } from "../services/message-store.js";
import { ProjectFileStore } from "../services/project-file-store.js";
import { ProjectMemberStore } from "../services/project-member-store.js";
import { ProjectStore } from "../services/project-store.js";
import { SessionStore } from "../services/session-store.js";
import { createTestConfig } from "../test-helpers/test-config.js";
import { adminDatabaseUrl, appPool, superuserPool } from "./support/database.js";
import { seedMembership, seedTenant, seedUser } from "./support/fixtures.js";
import { ownerRoutes } from "./support/owner-routes.js";

type Role = "owner" | "admin" | "member";
type Visibility = "private" | "organization";
type ProjectContent = {
  visibility: Visibility;
  projectId: string;
  projectName: string;
  sessionId: string;
  artifactId: string;
  artifactName: string;
  /** The text of the one message of the session. */
  sentinel: string;
};

/**
 * A tenant with an owner, an admin and three members:
 * - `creatorId` owns the two projects and their content;
 * - `viewerId` has the explicit role `viewer` in the private project;
 * - `outsiderId` has no explicit project role.
 * The owner and the admin have no explicit project role. `private` is a
 * private project. `shared` is visible to the organization as `viewer`.
 */
async function seedWorld() {
  const tenantId = await seedTenant();
  const person = async (role: Role = "member") => {
    const userId = await seedUser();
    await seedMembership(tenantId, userId, role);
    return userId;
  };
  const ownerId = await person("owner");
  const adminId = await person("admin");
  const creatorId = await person();
  const viewerId = await person();
  const outsiderId = await person();

  const projects = new ProjectStore(appPool());
  const members = new ProjectMemberStore(appPool());
  const messages = new MessageStore(appPool());
  // The second pool reads a token before the tenant is known, as in production.
  const artifacts = new ArtifactStore(appPool(), superuserPool());

  const content = async (visibility: Visibility): Promise<ProjectContent> => {
    const projectName = `${visibility} project ${randomUUID()}`;
    const project = await projects.create(tenantId, creatorId, projectName);
    if (visibility === "organization") {
      await superuserPool().query(
        "UPDATE projects SET visibility = 'organization', organization_role = 'viewer' WHERE project_id = $1",
        [project.projectId]);
    }
    const sessionId = (await projects.createSession(tenantId, creatorId, project.projectId, `${visibility} chat`))!;
    const sentinel = `${visibility}-transcript-${randomUUID()}`;
    await messages.create({ tenantId, userId: creatorId, sessionId, role: "user", status: "completed", content: sentinel });
    // A PDF: the member text preview accepts this type only.
    const artifactName = `${visibility}-${randomUUID()}.pdf`;
    const artifact = await artifacts.create({
      tenantId, userId: creatorId, sessionId, artifactType: "upload", artifactName, mimeType: "application/pdf",
      storageBackend: "local", storageKey: `project/${sessionId}`, fileSizeBytes: 4, checksumSha256: "test",
      status: "ready", createdByType: "user", detail: {}
    });
    for(const admin of [ownerId,adminId])await seedSessionReview(tenantId,admin,sessionId);
    return { visibility, projectId: project.projectId, projectName, sessionId, artifactId: artifact.artifactId, artifactName, sentinel };
  };
  const privateContent = await content("private");
  const shared = await content("organization");
  await members.setMember({ tenantId, userId: creatorId, projectId: privateContent.projectId }, viewerId, "viewer");

  return { tenantId, ownerId, adminId, creatorId, viewerId, outsiderId, private: privateContent, shared, artifacts, messages };
}
type World = Awaited<ReturnType<typeof seedWorld>>;

/** The Admin routes and the member routes on one app. `as` sets the caller of the next requests. */
async function harness(world: Pick<World, "artifacts" | "messages">) {
  const app = Fastify();
  onTestFinished(() => app.close());
  app.decorate("db", appPool());
  app.decorate("config", createTestConfig());
  let auth = { tenantId: "", userId: "", role: "member" as Role, isAdmin: false };
  app.addHook("preHandler", async (request) => { request.auth = auth; });

  const sessions = new SessionStore(appPool());
  const openReadStream = vi.fn(async (_key: string) => ({ stream: Readable.from(["data"]), fileSizeBytes: 4 }));
  await registerAdminSessionRoutes(app);
  await registerAdminSessionDetailRoute(app);
  await registerAdminSessionTimelineRoutes(app);
  await registerAdminArtifactRoutes(app, { artifacts: world.artifacts });
  // The previews that need a PDF or an Office reader are not called here.
  await registerArtifactRoutes(app, {
    sessions, artifacts: world.artifacts,
    storage: { openReadStream, put: vi.fn(), delete: vi.fn() },
    processor: { extractArtifactText: async () => "file text" },
    limits: { consumeRateLimit: async () => null }
  } as unknown as ArtifactRouteStores);
  await registerSessionRoutes(app, { sessions, messages: world.messages } as unknown as SessionRouteStores);
  await registerProjectRoutes(app, {
    projects: new ProjectStore(appPool()),
    projectFiles: new ProjectFileStore(appPool(), { warn() {} }),
    sessions, artifacts: world.artifacts, auditEvents: new AuditEventStore(appPool())
  } as unknown as ProjectRouteStores);

  const get = (url: string) => app.inject({ method: "GET", url });
  const post = (url: string) => app.inject({ method: "POST", url });
  return {
    app, get, post, openReadStream,
    as(tenantId: string, userId: string, role: Role) {
      auth = { tenantId, userId, role, isAdmin: role !== "member" };
    },
    /** The requests of the Admin routes that return the header, the transcript or the files of `content`. */
    adminReads(content: ProjectContent) {
      const session = `/admin/sessions/${content.sessionId}`;
      return [
        () => get(session),
        () => get(`${session}/messages`),
        () => get(`${session}/tool-results`),
        () => get(`${session}/tool-events`),
        () => post(`/admin/artifacts/${content.artifactId}/download-token`)
      ];
    },
    /** The member routes that return the project, the transcript or the files of `content`. */
    memberReads(content: ProjectContent) {
      return [
        () => get(`/projects/${content.projectId}`),
        () => get(`/projects/${content.projectId}/sessions`),
        () => get(`/projects/${content.projectId}/artifacts`),
        () => get(`/sessions/${content.sessionId}/messages`),
        () => get(`/sessions/${content.sessionId}/artifacts`),
        () => get(`/artifacts/${content.artifactId}/relationships`),
        () => get(`/artifacts/${content.artifactId}/preview-text`),
        () => post(`/artifacts/${content.artifactId}/download-token`)
      ];
    },
    /**
     * More member routes that return content of the file. This app has no PDF
     * or Office reader, so only a refusal (404, before a reader runs) is
     * checked on them.
     */
    memberPreviews(content: ProjectContent) {
      return [
        () => get(`/artifacts/${content.artifactId}/preview-pages`),
        () => get(`/artifacts/${content.artifactId}/preview-pages/1`),
        () => get(`/artifacts/${content.artifactId}/preview-office`)
      ];
    },
    async indexRows(query: string) {
      const response = await get(`/admin/artifacts?${query}`);
      return { statusCode: response.statusCode, items: (response.json().items ?? []) as AdminArtifactRow[] };
    },
    async sessionListIds(userId: string) {
      const response = await get(`/admin/sessions?userId=${encodeURIComponent(userId)}&limit=100`);
      return {
        statusCode: response.statusCode,
        ids: ((response.json().items ?? []) as Array<{ sessionId: string }>).map((item) => item.sessionId)
      };
    }
  };
}

type EventRow = { user_id: string | null; session_id: string | null; payload: Record<string, unknown> };

/** The audit events of one type in a tenant, oldest first. */
async function events(tenantId: string, type: string): Promise<EventRow[]> {
  const result = await superuserPool().query(
    "SELECT user_id, session_id, payload FROM audit_events WHERE tenant_id = $1 AND event_type = $2 ORDER BY id",
    [tenantId, type]);
  return result.rows as EventRow[];
}

async function tokenCount(tenantId: string): Promise<number> {
  const result = await superuserPool().query(
    "SELECT COUNT(*)::int AS count FROM artifact_download_tokens WHERE tenant_id = $1", [tenantId]);
  return Number(result.rows[0].count);
}

/** The explicit project role and the role that the project gives to the user, read as a member read does. */
async function projectRoles(tenantId: string, userId: string, projectId: string) {
  const result = await superuserPool().query(
    `SELECT p.visibility,
            (SELECT pm.role FROM project_memberships pm
              WHERE pm.tenant_id = p.tenant_id AND pm.project_id = p.project_id AND pm.user_id = $2) AS explicit_role
     FROM projects p WHERE p.tenant_id = $1 AND p.project_id = $3`,
    [tenantId, userId, projectId]);
  return result.rows[0] as { visibility: Visibility; explicit_role: string | null };
}

describe.skipIf(!adminDatabaseUrl())("admin access to project session content", () => {
  test("restoring an admin role cannot revive an approved or pending review", async () => {
    const world = await seedWorld();
    const { tenantId, adminId, ownerId } = world;
    const h = await harness(world);
    h.as(tenantId, adminId, "admin");
    const owner = await ownerRoutes({ tenantId, ownerId });
    await superuserPool().query(
      "UPDATE session_reviews SET state='pending' WHERE tenant_id=$1 AND user_id=$2 AND session_id=$3",
      [tenantId, adminId, world.shared.sessionId]
    );
    for (const read of h.adminReads(world.private)) expect((await read()).statusCode).toBe(200);
    expect((await owner.setRole(adminId, "member")).statusCode).toBe(200);
    expect((await owner.setRole(adminId, "admin")).statusCode).toBe(200);
    const reviews = await superuserPool().query(
      "SELECT state FROM session_reviews WHERE tenant_id=$1 AND user_id=$2", [tenantId, adminId]
    );
    expect(reviews.rows).toEqual([{ state: "closed" }, { state: "closed" }]);
    for (const read of h.adminReads(world.private)) expect((await read()).statusCode).toBe(404);
    h.as(tenantId, ownerId, "owner");
    for (const read of h.adminReads(world.private)) expect((await read()).statusCode).toBe(200);
  });

  test("requires independent approval and closes access on every content route",async()=>{
    const world=await seedWorld(), h=await harness(world);
    const {tenantId,ownerId,adminId}=world;
    const content=world.private;
    await superuserPool().query("UPDATE session_reviews SET state='closed' WHERE tenant_id=$1",[tenantId]);
    h.as(tenantId,adminId,"admin");
    const reviews=new SessionReview(appPool());
    const actor=async(userId:string)=>({userId,securityVersion:(await superuserPool().query("SELECT security_version FROM accounts WHERE tenant_id=$1 AND user_id=$2",[tenantId,userId])).rows[0].security_version});
    const admin=await actor(adminId),owner=await actor(ownerId);
    const {id}=await reviews.change(tenantId,admin,{purpose:"incident",sessionId:content.sessionId});
    for(const read of h.adminReads(content))expect((await read()).statusCode).toBe(404);
    await expect(reviews.change(tenantId,admin,{id,decision:"approve"})).rejects.toMatchObject({status:403});
    await reviews.change(tenantId,owner,{id,decision:"approve"});
    for(const read of h.adminReads(content))expect((await read()).statusCode).toBe(200);
    for(const read of h.adminReads(world.shared))expect((await read()).statusCode).toBe(404);
    await reviews.change(tenantId,owner,{id,decision:"close"});
    for(const read of h.adminReads(content))expect((await read()).statusCode).toBe(404);
  });

  test("an owner and an admin with session approval and no project role read the header, the transcript and the files of a private and of an organization project", async () => {
    const world = await seedWorld();
    const h = await harness(world);
    const callers = [[world.ownerId, "owner"], [world.adminId, "admin"]] as const;

    for (const [callerId, role] of callers) {
      for (const content of [world.private, world.shared]) {
        const label = `${role}, ${content.visibility} project`;
        // The caller has no explicit role in the project.
        expect(await projectRoles(world.tenantId, callerId, content.projectId), label)
          .toEqual({ visibility: content.visibility, explicit_role: null });
        h.as(world.tenantId, callerId, role);

        // Header: the session is in the list, and the detail names the owner and the project.
        const list = await h.sessionListIds(world.creatorId);
        expect(list.statusCode, label).toBe(200);
        expect(list.ids, label).toContain(content.sessionId);
        const detail = await h.get(`/admin/sessions/${content.sessionId}`);
        expect(detail.statusCode, label).toBe(200);
        expect(detail.json().overview, label).toMatchObject({
          sessionId: content.sessionId, userId: world.creatorId, tenantId: world.tenantId,
          projectId: content.projectId, projectName: content.projectName, trashed: false
        });

        // Transcript: the detail and the message page return the text.
        expect(detail.json().messages.map((message: { contentText: string }) => message.contentText), label)
          .toEqual([content.sentinel]);
        const page = await h.get(`/admin/sessions/${content.sessionId}/messages`);
        expect(page.statusCode, label).toBe(200);
        expect(page.json().items.map((message: { contentText: string }) => message.contentText), label)
          .toEqual([content.sentinel]);
        for (const part of ["tool-results", "tool-events"]) {
          expect((await h.get(`/admin/sessions/${content.sessionId}/${part}`)).statusCode, `${label}, ${part}`).toBe(200);
        }

        // File list: the detail and the index show the file; the index row names the project.
        expect(detail.json().artifacts.map((artifact: { artifactId: string }) => artifact.artifactId), label)
          .toEqual([content.artifactId]);
        const rows = await h.indexRows(`q=${encodeURIComponent(content.artifactName)}`);
        expect(rows.statusCode, label).toBe(200);
        expect(rows.items, label).toMatchObject([{
          artifactId: content.artifactId, sessionId: content.sessionId, userId: world.creatorId,
          projectId: content.projectId, projectName: content.projectName, canDownload: true
        }]);

        // Download: the token route gives a token, and the token gives the file.
        const mint = await h.post(`/admin/artifacts/${content.artifactId}/download-token`);
        expect(mint.statusCode, label).toBe(200);
        const download = await h.get(`/downloads/${mint.json().download.token}`);
        expect(download.statusCode, label).toBe(200);
        expect(download.body, label).toBe("data");
      }
    }

    // Each read of a transcript has its event, with the admin, the owner and the project.
    const views = await events(world.tenantId, "admin.session.viewed");
    const expectedViews = callers.flatMap(([callerId]) => [world.private, world.shared].flatMap((content) =>
      ["detail", "messages", "tool_results", "tool_events"].map((part) => ({
        user_id: callerId,
        payload: {
          sessionId: content.sessionId, actorUserId: callerId, ownerUserId: world.creatorId,
          projectId: content.projectId, part, after: null, trashed: false
        }
      }))));
    expect(views.map(({ user_id, payload }) => ({ user_id, payload }))).toEqual(expectedViews);

    // Each token and each download has its event, with the admin, the owner and the project.
    const perFile = callers.flatMap(([callerId]) => [world.private, world.shared].map((content) => ({ callerId, content })));
    expect(await events(world.tenantId, "admin.artifact.download_token_minted")).toEqual(perFile.map(({ callerId, content }) => ({
      user_id: callerId, session_id: null,
      payload: {
        artifactId: content.artifactId, actorUserId: callerId, ownerUserId: world.creatorId,
        sessionId: content.sessionId, projectId: content.projectId
      }
    })));
    expect(await events(world.tenantId, "artifact_downloaded")).toEqual(perFile.map(({ callerId, content }) => ({
      user_id: callerId, session_id: content.sessionId,
      payload: {
        artifactId: content.artifactId, fileName: content.artifactName,
        ownerUserId: world.creatorId, sessionId: content.sessionId, projectId: content.projectId
      }
    })));
  });

  test("the recent activity of a project shows the download of a project member, not the reads of an owner or admin", async () => {
    const world = await seedWorld();
    const h = await harness(world);
    const { artifactId, sessionId, projectId } = world.private;
    const download = async (mintUrl: string) => {
      const mint = await h.post(mintUrl);
      expect(mint.statusCode).toBe(200);
      expect((await h.get(`/downloads/${mint.json().download.token}`)).statusCode).toBe(200);
    };

    h.as(world.tenantId, world.adminId, "admin");
    expect((await h.get(`/admin/sessions/${sessionId}`)).statusCode).toBe(200);
    await download(`/admin/artifacts/${artifactId}/download-token`);
    h.as(world.tenantId, world.viewerId, "member");
    await download(`/artifacts/${artifactId}/download-token`);

    // Both downloads are in the audit log of the tenant.
    expect((await events(world.tenantId, "artifact_downloaded")).map((event) => event.user_id))
      .toEqual([world.adminId, world.viewerId]);
    // A project member sees the member's download only, and no event of the admin.
    const project = await h.get(`/projects/${projectId}`);
    expect(project.statusCode).toBe(200);
    const activity = project.json().activity as Array<{ type: string; userId: string | null }>;
    expect(activity.filter((event) => event.type === "artifact_downloaded").map((event) => event.userId))
      .toEqual([world.viewerId]);
    expect(activity.map((event) => event.userId)).not.toContain(world.adminId);
    expect(activity.map((event) => event.type).filter((type) => type.startsWith("admin."))).toEqual([]);
  });

  test("the admin role gives no access on the member routes: a private project stays 404 for an owner or admin with no project role", async () => {
    const world = await seedWorld();
    const h = await harness(world);

    for (const [callerId, role] of [[world.ownerId, "owner"], [world.adminId, "admin"]] as const) {
      h.as(world.tenantId, callerId, role);
      for (const read of [...h.memberReads(world.private), ...h.memberPreviews(world.private)]) {
        const response = await read();
        expect(response.statusCode, `${role}: ${response.raw.req.method} ${response.raw.req.url}`).toBe(404);
        for (const secret of [world.private.sentinel, world.private.artifactName, world.private.projectName]) {
          expect(response.body).not.toContain(secret);
        }
      }
      // The lists of the member routes do not name the private project or its chat.
      expect((await h.get("/projects")).body).not.toContain(world.private.projectId);
      expect((await h.get("/sessions?purposes=all")).body).not.toContain(world.private.sessionId);
      // An organization project gives each tenant member the role `viewer`, an owner or admin included.
      for (const read of h.memberReads(world.shared)) {
        const response = await read();
        expect(response.statusCode, `${role}: ${response.raw.req.method} ${response.raw.req.url}`).toBe(200);
      }
      // The member file browser lists the caller's own files only.
      expect((await h.get("/artifacts")).json().items).toEqual([]);
    }

    // A refused member route writes no admin event, and only the organization project gave tokens.
    expect(await events(world.tenantId, "admin.session.viewed")).toEqual([]);
    expect(await events(world.tenantId, "admin.artifact.download_token_minted")).toEqual([]);
    const tokens = await superuserPool().query<{ artifact_id: string; issued_by_user_id: string | null }>(
      "SELECT artifact_id, issued_by_user_id FROM artifact_download_tokens WHERE tenant_id = $1", [world.tenantId]);
    expect(tokens.rows).toEqual([
      { artifact_id: world.shared.artifactId, issued_by_user_id: null },
      { artifact_id: world.shared.artifactId, issued_by_user_id: null }
    ]);
  });

  test("a member gets 403 on each Admin route, with or without a project role, and the member routes follow the project role", async () => {
    const world = await seedWorld();
    const h = await harness(world);
    const members = [
      ["project owner", world.creatorId], ["project viewer", world.viewerId], ["no project role", world.outsiderId]
    ] as const;

    for (const [label, memberId] of members) {
      h.as(world.tenantId, memberId, "member");
      for (const content of [world.private, world.shared]) {
        const refusals = [
          ...h.adminReads(content),
          () => h.get("/admin/sessions"),
          () => h.get(`/admin/artifacts?q=${encodeURIComponent(content.artifactName)}`)
        ];
        for (const read of refusals) {
          const response = await read();
          const request = `${label}: ${response.raw.req.method} ${response.raw.req.url}`;
          expect(response.statusCode, request).toBe(403);
          expect(response.json().error, request).toBe("admin_required");
          // No header, no transcript and no file name in a refusal.
          for (const secret of [content.sentinel, content.artifactName, content.projectName, world.creatorId]) {
            expect(response.body, request).not.toContain(secret);
          }
        }
      }
    }
    // A refusal writes no event and gives no token.
    expect(await events(world.tenantId, "admin.session.viewed")).toEqual([]);
    expect(await events(world.tenantId, "admin.artifact.download_token_minted")).toEqual([]);
    expect(await tokenCount(world.tenantId)).toBe(0);

    // The member routes: the project role decides. A private project needs an
    // explicit role. An organization project is open to each tenant member.
    const expected: Array<[string, string, ProjectContent, number]> = [
      ["project owner", world.creatorId, world.private, 200],
      ["project viewer", world.viewerId, world.private, 200],
      ["no project role", world.outsiderId, world.private, 404],
      ["no project role", world.outsiderId, world.shared, 200]
    ];
    for (const [label, memberId, content, statusCode] of expected) {
      h.as(world.tenantId, memberId, "member");
      const reads = statusCode === 404 ? [...h.memberReads(content), ...h.memberPreviews(content)] : h.memberReads(content);
      for (const read of reads) {
        const response = await read();
        const request = `${label}: ${response.raw.req.method} ${response.raw.req.url}`;
        expect(response.statusCode, request).toBe(statusCode);
        if (statusCode === 404) expect(response.body, request).not.toContain(content.sentinel);
      }
    }
    // The member with no role in the private project got no token for its file.
    const outsiderTokens = await superuserPool().query(
      "SELECT 1 FROM artifact_download_tokens WHERE tenant_id = $1 AND user_id = $2 AND artifact_id = $3",
      [world.tenantId, world.outsiderId, world.private.artifactId]);
    expect(outsiderTokens.rows).toEqual([]);
  });

  test("an owner or admin of another tenant reads nothing", async () => {
    const world = await seedWorld();
    const foreignTenantId = await seedTenant();
    const foreign: Array<[string, Role]> = [];
    for (const role of ["owner", "admin"] as const) {
      const userId = await seedUser();
      await seedMembership(foreignTenantId, userId, role);
      foreign.push([userId, role]);
    }
    const h = await harness(world);

    for (const [callerId, role] of foreign) {
      h.as(foreignTenantId, callerId, role);
      for (const content of [world.private, world.shared]) {
        for (const read of h.adminReads(content)) {
          const response = await read();
          const request = `foreign ${role}: ${response.raw.req.method} ${response.raw.req.url}`;
          expect(response.statusCode, request).toBe(404);
          expect(response.body, request).not.toContain(content.sentinel);
        }
        expect((await h.indexRows(`q=${encodeURIComponent(content.artifactName)}`)).items).toEqual([]);
        for (const read of [...h.memberReads(content), ...h.memberPreviews(content)]) {
          expect((await read()).statusCode).toBe(404);
        }
      }
      expect((await h.indexRows("limit=100")).items).toEqual([]);
      expect((await h.sessionListIds(world.creatorId)).ids).toEqual([]);
    }

    // No event in either tenant, and no token for a file of this tenant.
    for (const tenantId of [world.tenantId, foreignTenantId]) {
      expect(await events(tenantId, "admin.session.viewed")).toEqual([]);
      expect(await events(tenantId, "admin.artifact.download_token_minted")).toEqual([]);
      expect(await tokenCount(tenantId)).toBe(0);
    }
  });

  test("an admin token for a project file stops with the admin role and when the file is no longer ready, and does not depend on project membership or on Trash", async () => {
    const world = await seedWorld();
    const h = await harness(world);
    const { artifactId, sessionId, projectId, artifactName } = world.private;
    const mintAs = async (userId: string, role: Role) => {
      h.as(world.tenantId, userId, role);
      return h.post(`/admin/artifacts/${artifactId}/download-token`);
    };
    const tokenOf = async (userId: string, role: Role) => {
      const mint = await mintAs(userId, role);
      expect(mint.statusCode).toBe(200);
      return mint.json().download.token as string;
    };

    // A token that an admin got, then the admin becomes a member: the token is refused.
    const demoted = await tokenOf(world.adminId, "admin");
    await superuserPool().query(
      "UPDATE tenant_memberships SET role = 'member' WHERE tenant_id = $1 AND user_id = $2", [world.tenantId, world.adminId]);
    expect((await h.get(`/downloads/${demoted}`)).statusCode).toBe(404);
    // The same for an admin who leaves the tenant.
    const secondAdminId = await seedUser();
    await seedMembership(world.tenantId, secondAdminId, "admin");
    await seedSessionReview(world.tenantId,secondAdminId,sessionId);
    const removed = await tokenOf(secondAdminId, "admin");
    await superuserPool().query(
      "DELETE FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2", [world.tenantId, secondAdminId]);
    expect((await h.get(`/downloads/${removed}`)).statusCode).toBe(404);
    expect(h.openReadStream).not.toHaveBeenCalled();

    // An archived project stays readable on the Admin routes.
    await superuserPool().query("UPDATE projects SET archived_at = NOW() WHERE project_id = $1", [projectId]);
    h.as(world.tenantId, world.ownerId, "owner");
    expect((await h.get(`/admin/sessions/${sessionId}`)).json().overview).toMatchObject({ projectId, trashed: false });
    expect((await h.get(`/admin/sessions/${sessionId}/messages`)).statusCode).toBe(200);

    // The project loses its last owner, and the chat goes to Trash: the
    // member routes refuse the file, the Admin routes still give it.
    const beforeTrash = await tokenOf(world.ownerId, "owner");
    await new ProjectMemberStore(appPool()).setMember(
      { tenantId: world.tenantId, userId: world.creatorId, projectId }, world.creatorId, null, { confirmNoOwner: true });
    await superuserPool().query(
      "UPDATE sessions SET status = 'deleted', deleted_at = NOW() WHERE tenant_id = $1 AND session_id = $2",
      [world.tenantId, sessionId]);
    h.as(world.tenantId, world.creatorId, "member");
    for (const read of h.memberReads(world.private)) expect((await read()).statusCode).toBe(404);
    h.as(world.tenantId, world.ownerId, "owner");
    expect((await h.indexRows(`q=${encodeURIComponent(artifactName)}`)).items).toMatchObject([{ artifactId, projectId, canDownload: true }]);
    expect((await h.get(`/admin/sessions/${sessionId}`)).json().overview).toMatchObject({ projectId, trashed: true });
    expect((await h.get(`/downloads/${beforeTrash}`)).statusCode).toBe(200);
    expect((await h.get(`/downloads/${await tokenOf(world.ownerId, "owner")}`)).statusCode).toBe(200);
    // A token is for one download.
    expect((await h.get(`/downloads/${beforeTrash}`)).statusCode).toBe(404);

    // The file fails after the token: the token is refused, and no new token is given.
    const outstanding = await tokenOf(world.ownerId, "owner");
    await superuserPool().query("UPDATE artifacts SET status = 'failed' WHERE artifact_id = $1", [artifactId]);
    expect((await h.get(`/downloads/${outstanding}`)).statusCode).toBe(404);
    expect((await mintAs(world.ownerId, "owner")).statusCode).toBe(409);
    expect((await h.indexRows(`q=${encodeURIComponent(artifactName)}`)).items).toMatchObject([{ artifactId, canDownload: false }]);

    // Two downloads went out, both by the owner, and each event names the session and the project.
    const downloads = await events(world.tenantId, "artifact_downloaded");
    expect(downloads).toEqual([1, 2].map(() => ({
      user_id: world.ownerId, session_id: sessionId,
      payload: { artifactId, fileName: artifactName, ownerUserId: world.creatorId, sessionId, projectId }
    })));
  });

  test("the token route waits for a change of the session row, so its event names the project that the session has", async () => {
    const world = await seedWorld();
    const h = await harness(world);
    const sessions = new SessionStore(appPool());
    const personal = await sessions.create(world.tenantId, world.creatorId, "Personal chat");
    await seedSessionReview(world.tenantId,world.adminId,personal.sessionId);
    const artifact = await world.artifacts.create({
      tenantId: world.tenantId, userId: world.creatorId, sessionId: personal.sessionId, artifactType: "upload",
      artifactName: "moving.txt", mimeType: "text/plain", storageBackend: "local",
      storageKey: `personal/${personal.sessionId}`, fileSizeBytes: 4, checksumSha256: "test", status: "ready",
      createdByType: "user", detail: {}
    });
    h.as(world.tenantId, world.adminId, "admin");

    // A move of the chat into the private project that is not committed yet.
    const mover = await superuserPool().connect();
    onTestFinished(() => mover.release());
    await mover.query("BEGIN");
    await mover.query("UPDATE sessions SET project_id = $2 WHERE tenant_id = $1 AND session_id = $3",
      [world.tenantId, world.private.projectId, personal.sessionId]);

    let settled = false;
    const mint = h.post(`/admin/artifacts/${artifact.artifactId}/download-token`).finally(() => { settled = true; });
    // The token route waits for the lock on the session row.
    await vi.waitFor(async () => {
      const waiting = await superuserPool().query(
        `SELECT 1 FROM pg_stat_activity
         WHERE wait_event_type = 'Lock' AND query LIKE '%FROM artifacts a%session_reviews%' AND pid <> pg_backend_pid()`);
      expect(waiting.rows.length).toBeGreaterThan(0);
    }, { timeout: 5_000, interval: 50 });
    expect(settled).toBe(false);
    expect(await tokenCount(world.tenantId)).toBe(0);

    await mover.query("COMMIT");
    expect((await mint).statusCode).toBe(200);
    expect((await events(world.tenantId, "admin.artifact.download_token_minted")).map((event) => event.payload))
      .toEqual([{
        artifactId: artifact.artifactId, actorUserId: world.adminId, ownerUserId: world.creatorId,
        sessionId: personal.sessionId, projectId: world.private.projectId
      }]);
  });

  test("a personal chat keeps its admin access when its owner moves it into a private project", async () => {
    const world = await seedWorld();
    const h = await harness(world);
    const sessions = new SessionStore(appPool());
    const personal = await sessions.create(world.tenantId, world.creatorId, "Personal chat");
    await seedSessionReview(world.tenantId,world.adminId,personal.sessionId);
    const artifactName = `personal-${randomUUID()}.txt`;
    const artifact = await world.artifacts.create({
      tenantId: world.tenantId, userId: world.creatorId, sessionId: personal.sessionId, artifactType: "upload",
      artifactName, mimeType: "text/plain", storageBackend: "local", storageKey: `personal/${personal.sessionId}`,
      fileSizeBytes: 4, checksumSha256: "test", status: "ready", createdByType: "user", detail: {}
    });
    h.as(world.tenantId, world.adminId, "admin");
    const row = async () => (await h.indexRows(`q=${encodeURIComponent(artifactName)}`)).items;

    expect(await row()).toMatchObject([{ artifactId: artifact.artifactId, projectId: null, projectName: null }]);
    const before = await h.post(`/admin/artifacts/${artifact.artifactId}/download-token`);
    expect(before.statusCode).toBe(200);

    await superuserPool().query("UPDATE sessions SET project_id = $2 WHERE tenant_id = $1 AND session_id = $3",
      [world.tenantId, world.private.projectId, personal.sessionId]);

    // The file stays in the index, now with its project. The token from before the move still works.
    expect(await row()).toMatchObject([{
      artifactId: artifact.artifactId, projectId: world.private.projectId, projectName: world.private.projectName
    }]);
    expect((await h.get(`/admin/sessions/${personal.sessionId}`)).json().overview)
      .toMatchObject({ projectId: world.private.projectId, projectName: world.private.projectName });
    expect((await h.get(`/downloads/${before.json().download.token}`)).statusCode).toBe(200);
    const after = await h.post(`/admin/artifacts/${artifact.artifactId}/download-token`);
    expect(after.statusCode).toBe(200);

    // The event of each token names the project of the session at the time of the token.
    expect((await events(world.tenantId, "admin.artifact.download_token_minted")).map((event) => event.payload.projectId))
      .toEqual([null, world.private.projectId]);
    // The download after the move names the project.
    expect((await events(world.tenantId, "artifact_downloaded")).map((event) => event.payload.projectId))
      .toEqual([world.private.projectId]);
  });
});
