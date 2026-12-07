import { disabledDraftPii, skipUploadScan } from "../test-helpers/composition-stubs.js";
import { createSessionTools } from "../services/managed-tools/session-tools.js";
import type { ToolExecutionContext } from "../services/auth/tool-execution-context-store.js";
import Fastify from "fastify";
import { Readable } from "node:stream";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { registerSessionCapabilityRoutes, type SessionCapabilityStores } from "../routes/session-capabilities.js";
import { ActiveTurnsRegistry } from "../services/active-turns-registry.js";
import { ProjectStore } from "../services/project-store.js";
import { ProjectFileStore } from "../services/project-file-store.js";
import { ProjectMemberStore } from "../services/project-member-store.js";
import { SessionStore } from "../services/session-store.js";
import { MessageStore } from "../services/message-store.js";
import { ArtifactStore } from "../services/artifacts/artifact-store.js";
import { OfficePreviewer } from "../services/artifacts/office-previewer.js";
import { PdfPagePreviewer } from "../services/artifacts/pdf-page-previewer.js";
import { buildDocx, docxParagraph } from "../test-helpers/office-fixtures.js";
import { fakePageImage, fakePdfTools } from "../test-helpers/fake-pdf-tools.js";
import { AuditEventStore } from "../services/audit-event-store.js";
import { registerProjectRoutes, type ProjectRouteStores } from "../routes/projects.js";
import { registerAdminArtifactRoutes } from "../routes/admin/admin-artifact-routes.js";
import { registerArtifactRoutes } from "../routes/artifacts.js";
import { registerSessionRoutes, type SessionRouteStores } from "../routes/sessions.js";
import { createTestConfig } from "../test-helpers/test-config.js";
import { appPool, superuserPool, adminDatabaseUrl } from "./support/database.js";
import { seedTenant, seedUser, seedMembership } from "./support/fixtures.js";
import { auditRows, failAuditInserts, sqlText } from "./support/audit-faults.js";
import { downloadAudit } from "../test-helpers/download-audit.js";

async function setup() {
  const tenantId = await seedTenant(), userId = await seedUser();
  await seedMembership(tenantId, userId);
  const projects = new ProjectStore(appPool());
  const projectFiles = new ProjectFileStore(appPool(), { warn() {} }, disabledDraftPii);
  const project = await projects.create(tenantId, userId, "Shared research");
  const actor = { tenantId, userId, projectId: project.projectId };
  const members = new ProjectMemberStore(appPool());
  const viewerId = await seedUser();
  await seedMembership(tenantId, viewerId);
  await members.setMember(actor, viewerId, "viewer");
  const sessionId = (await projects.createSession(tenantId, userId, project.projectId, "Research"))!;
  const sessions = new SessionStore(appPool());
  const messages = new MessageStore(appPool());
  const artifacts = new ArtifactStore(appPool(), superuserPool());
  const first = await messages.create({ tenantId, userId, sessionId, role: "user", status: "completed", content: "Question" });
  const second = await messages.create({ tenantId, userId: viewerId, sessionId, role: "assistant", status: "completed", content: "Shared result" });
  await messages.upsertToolResult({ tenantId, userId: viewerId, sessionId, messageId: second.messageId,
    toolResultId: "tool-" + sessionId, kind: "mcp", title: "Read", status: "completed", command: null,
    cwd: null, server: "source", toolName: "read", input: "{}", output: "Shared source", exitCode: null, durationMs: 1, textOffset: 0 });
  const artifact = await artifacts.create({ tenantId, userId, sessionId, artifactType: "upload", artifactName: "report.pdf",
    mimeType: "application/pdf", storageBackend: "local", storageKey: "shared/" + sessionId,
    fileSizeBytes: 4, checksumSha256: "test", status: "ready", createdByType: "user", detail: {} });
  const app = Fastify();
  app.decorate("db", appPool());
  app.decorate("config", createTestConfig());
  let auth = { tenantId, userId: viewerId, role: "member" as "member" | "admin", isAdmin: false };
  app.addHook("preHandler", async request => { request.auth = auth; });
  const openReadStream = vi.fn(async (_key: string) => ({ stream: Readable.from(["data"]), fileSizeBytes: 4 }));
  const extractArtifactText = vi.fn(async () => "PDF text");
  const docx = await buildDocx(docxParagraph("Shared plan"));
  // The real previewer with a fake Poppler: a document of three pages.
  const onPdfTool = vi.fn(async (_tool: string) => {});
  const pdfTools = fakePdfTools({ pageCount: 3, onTool: (tool) => onPdfTool(tool) });
  const pdfPages = new PdfPagePreviewer({ storage: { openReadStream }, pdfinfoPath: "pdfinfo", pdftoppmPath: "pdftoppm",
    maxConcurrent: 2, runBinary: pdfTools.runBinary });
  await registerArtifactRoutes(app, {
    piiScanEnqueuer: skipUploadScan, sessions, artifacts,
    storage: { openReadStream, put: vi.fn(), delete: vi.fn() }, processor: { extractArtifactText }, pdfPages,
    // The real extractor. Every stored object reads as the same DOCX file.
    office: new OfficePreviewer({ storage: { openReadStream: async () => ({ stream: Readable.from([docx]), fileSizeBytes: docx.byteLength }) } }),
    limits: { consumeRateLimit: async () => null } });
  await registerSessionCapabilityRoutes(app, {
    sessions, activeTurns: new ActiveTurnsRegistry(), runtimeAdapter: { hasActiveTurn: () => false },
    tenantMembers: { isUserBetaTester: async () => false },
    dynamicConfig: { compileProjectCatalog: async () => ({ skills: [], mcpServers: [] }), compileRuntimeConfig: async () => ({ skills: [], mcpServers: [] }), listMcpServers: async () => [] },
  } as unknown as SessionCapabilityStores);
  await registerAdminArtifactRoutes(app, { artifacts });
  await registerSessionRoutes(app, { sessions, messages } as unknown as SessionRouteStores);
  await registerProjectRoutes(app, {
    projects,
    projectFiles,
    sessions,
    artifacts,
    auditEvents: new AuditEventStore(appPool()),
  } as unknown as ProjectRouteStores);
  onTestFinished(() => app.close());
  const mint = async () => {
    const response = await app.inject({ method: "POST", url: `/artifacts/${artifact.artifactId}/download-token` });
    expect(response.statusCode).toBe(200);
    return response.json().download.token as string;
  };
  return { tenantId, userId, viewerId, sessionId, actor, projects, members, sessions, messages, artifacts,
    artifact, first, second, app, mint, openReadStream, extractArtifactText, onPdfTool, pdfTools,
    authenticate: (user: string, tenant = tenantId, admin = false) => {
      auth = { tenantId: tenant, userId: user, role: admin ? "admin" : "member", isAdmin: admin };
    } };
}

describe.skipIf(!adminDatabaseUrl())("shared session reads", () => {
  test("reads all authors and tool results through HTTP, including archived sessions", async () => {
    const h = await setup();
    expect((await h.app.inject("/projects")).json().projects).toMatchObject([{ projectId: h.actor.projectId }]);
    const detail = await h.app.inject(`/projects/${h.actor.projectId}`);
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ sessions: [{ sessionId: h.sessionId }], files: [{ artifactId: h.artifact.artifactId }] });
    expect(await h.projects.getOwned(h.tenantId, h.viewerId, h.actor.projectId)).toBeNull();
    // A reader without the owner role gets 403, not 404.
    expect((await h.app.inject({ method: "PUT", url: `/projects/${h.actor.projectId}`, payload: { name: "Denied" } })).statusCode).toBe(403);
    const history = await h.app.inject(`/sessions/${h.sessionId}/messages`);
    expect(history.statusCode).toBe(200);
    expect(history.json().messages).toMatchObject([
      { userId: h.userId, content: "Question" },
      { userId: h.viewerId, content: "Shared result", toolResults: [{ output: "Shared source" }] },
    ]);
    expect((await h.sessions.listPage(h.tenantId, h.viewerId)).sessions).toMatchObject([{ sessionId: h.sessionId, latestTurnId: h.second.messageId }]);
    expect((await h.app.inject(`/sessions/${h.sessionId}/artifacts`)).json().artifacts).toMatchObject([{ artifactId: h.artifact.artifactId }]);
    expect(await h.artifacts.listByProject(h.tenantId, h.viewerId, h.actor.projectId)).toHaveLength(1);
    await superuserPool().query("UPDATE sessions SET status='archived' WHERE session_id=$1", [h.sessionId]);
    await h.projects.setArchived(h.tenantId, h.userId, h.actor.projectId, true);
    expect((await h.app.inject(`/sessions/${h.sessionId}/messages`)).statusCode).toBe(200);
    expect((await h.app.inject(`/sessions/${h.sessionId}/artifacts`)).statusCode).toBe(200);
    expect((await h.app.inject(`/artifacts/${h.artifact.artifactId}/preview-text`)).json()).toEqual({ text: "PDF text" });
    const token = await h.mint();
    const download = await h.app.inject(`/downloads/${token}`);
    expect(download.statusCode).toBe(200);
    expect(download.headers["cache-control"]).toBe("private, no-store");
    expect((await h.app.inject(`/downloads/${token}`)).statusCode).toBe(404);
  });

  test("filters artifact metadata within the caller's tenant and current session access", async () => {
    const h = await setup();
    const save = (description: string) => h.artifacts.createGenerated({
      tenantId: h.tenantId, sessionId: h.sessionId, userId: h.viewerId,
      artifactType: "generated", artifactName: "forecast.csv", mimeType: "text/csv", storageBackend: "local",
      storageKey: "forecast", fileSizeBytes: 4, checksumSha256: "test", status: "ready", createdByType: "tool",
      tags: [" Finance "], description
    }, artifact => ({
      tenantId: h.tenantId, sessionId: h.sessionId, userId: h.viewerId,
      type: "artifact_generated", payload: { artifactId: artifact.artifactId }
    }));
    const browse = async (query: string) => {
      const response = await h.app.inject(`/artifacts?${query}`);
      expect(response.statusCode).toBe(200);
      return response.json();
    };
    await expect(save("Read only")).rejects.toMatchObject({ status: 403 });
    await h.members.setMember(h.actor, h.viewerId, "editor");
    const first = await save("Margin 50%_target");
    const second = await save("Margin 500 target");
    const filter = "tag=FINANCE&q=50%25_Target";
    expect((await browse(filter)).items).toMatchObject([{
      artifactId: first.artifactId, tags: ["finance"], description: "Margin 50%_target"
    }]);
    expect((await browse("tag=fin&q=margin")).items).toEqual([]);
    const page = await browse("tag=finance&limit=1");
    expect(page.items).toMatchObject([{ artifactId: second.artifactId }]);
    expect(page.nextCursor).toEqual(expect.any(String));
    expect(await browse(`tag=finance&limit=1&cursor=${page.nextCursor}`)).toMatchObject({
      items: [{ artifactId: first.artifactId }], nextCursor: null
    });
    const changedTag = await h.app.inject(`/artifacts?tag=other&cursor=${page.nextCursor}`);
    expect(changedTag.statusCode).toBe(400);
    expect(changedTag.json().error).toBe("cursor_sort_filter_mismatch");

    h.authenticate(h.userId);
    expect((await browse(filter)).items).toEqual([]);
    h.authenticate(h.viewerId, await seedTenant());
    expect((await browse(filter)).items).toEqual([]);
    h.authenticate(h.viewerId);
    await h.members.setMember(h.actor, h.viewerId, null);
    expect((await browse(filter)).items).toEqual([]);
  });

  test("revokes creator and member reads without granting organization admins access", async () => {
    const h = await setup();
    const token = await h.mint();
    await h.members.setMember(h.actor, h.viewerId, null);
    expect((await h.app.inject(`/projects/${h.actor.projectId}`)).statusCode).toBe(404);
    expect((await h.app.inject("/projects")).json().projects).toEqual([]);
    expect(await h.sessions.getReadable(h.tenantId, h.sessionId, h.viewerId)).toBeNull();
    expect((await h.sessions.listPage(h.tenantId, h.viewerId)).sessions).toEqual([]);
    expect((await h.messages.listBySession(h.tenantId, h.sessionId, h.viewerId)).messages).toEqual([]);
    expect(await h.artifacts.listBySession(h.tenantId, h.sessionId, h.viewerId)).toEqual([]);
    expect((await h.app.inject(`/downloads/${token}`)).statusCode).toBe(404);
    const admin = await seedUser();
    await seedMembership(h.tenantId, admin, "admin");
    h.authenticate(admin, h.tenantId, true);
    expect((await h.app.inject(`/sessions/${h.sessionId}/messages`)).statusCode).toBe(404);
    expect((await h.app.inject(`/downloads/${token}`)).statusCode).toBe(404);
    await h.members.setMember(h.actor, h.userId, null, { confirmNoOwner: true });
    h.authenticate(h.userId);
    expect((await h.app.inject(`/sessions/${h.sessionId}/messages`)).statusCode).toBe(404);
    expect((await h.artifacts.listForUser(h.tenantId, h.userId, {})).items).toEqual([]);
    expect(await h.artifacts.getReadable(h.tenantId, h.artifact.artifactId, h.userId)).toBeNull();
  });

  test("takes identity from the token and rejects revocation between peek and consumption", async () => {
    const h = await setup();
    const token = await h.mint();
    // The token is the credential: the request identity does not matter, but
    // the token user's access is checked again at consumption.
    h.authenticate(h.userId, await seedTenant());
    const stream = Readable.from(["data"]);
    h.openReadStream.mockImplementationOnce(async () => {
      await h.members.setMember(h.actor, h.viewerId, null);
      return { stream, fileSizeBytes: 4 };
    });
    expect((await h.app.inject(`/downloads/${token}`)).statusCode).toBe(404);
    expect(stream.destroyed).toBe(true);
    const row = await superuserPool().query("SELECT consumed_at FROM artifact_download_tokens WHERE token=$1", [token]);
    expect(row.rows[0].consumed_at).toBeNull();
  });

  test("rechecks access after PDF extraction and honors organization baseline departure", async () => {
    const h = await setup();
    await h.members.setSharing(h.actor, { visibility: "organization", organizationRole: "viewer", confirmAudience: true,
      expected: { visibility: "private", organizationRole: "viewer" } });
    await h.members.setMember(h.actor, h.viewerId, null, { confirmRetainedRole: "viewer" });
    expect(await h.sessions.getReadable(h.tenantId, h.sessionId, h.viewerId)).not.toBeNull();
    h.extractArtifactText.mockImplementationOnce(async () => {
      await superuserPool().query("DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2", [h.tenantId, h.viewerId]);
      return "No longer authorized";
    });
    const response = await h.app.inject(`/artifacts/${h.artifact.artifactId}/preview-text`);
    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain("No longer authorized");
  });

  test("shows PDF pages to project members only, and follows the download rule", async () => {
    const h = await setup();
    const pages = `/artifacts/${h.artifact.artifactId}/preview-pages`;
    // The viewer did not upload the file: project membership gives the access.
    expect((await h.app.inject(pages)).json()).toEqual({ pageCount: 3, previewPageCount: 3 });
    for (const page of [1, 2, 3]) {
      const response = await h.app.inject(`${pages}/${page}`);
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toBe("image/png");
      expect(response.headers["cache-control"]).toBe("private, no-store");
      expect(response.rawPayload.equals(fakePageImage(page))).toBe(true);
    }
    expect((await h.app.inject(`${pages}/4`)).json().error).toBe("pdf_preview_failed");
    expect((await h.app.inject(`${pages}/201`)).statusCode).toBe(400);
    // A preview spends no download token and writes no download event.
    expect((await superuserPool().query("SELECT token FROM artifact_download_tokens WHERE artifact_id=$1", [h.artifact.artifactId])).rows).toEqual([]);

    // A member of the tenant with no role in the project.
    const outsider = await seedUser();
    await seedMembership(h.tenantId, outsider);
    h.authenticate(outsider);
    const runs = h.pdfTools.calls.length;
    expect((await h.app.inject(pages)).statusCode).toBe(404);
    expect((await h.app.inject(`${pages}/1`)).statusCode).toBe(404);
    // A member of another tenant.
    h.authenticate(await seedUser(), await seedTenant());
    expect((await h.app.inject(`${pages}/1`)).statusCode).toBe(404);

    // A viewer who loses the project role loses the pages.
    await h.members.setMember(h.actor, h.viewerId, null);
    h.authenticate(h.viewerId);
    expect((await h.app.inject(pages)).statusCode).toBe(404);
    expect((await h.app.inject(`${pages}/1`)).statusCode).toBe(404);
    expect(h.pdfTools.calls).toHaveLength(runs);

    // The download rule: a blocked PII verdict withholds the pages from the owner too.
    h.authenticate(h.userId);
    expect((await h.app.inject(`${pages}/1`)).statusCode).toBe(200);
    await superuserPool().query(
      `UPDATE artifacts SET detail_json = '{"pii":{"status":"blocked"}}'::jsonb WHERE artifact_id=$1`, [h.artifact.artifactId]);
    expect((await h.app.inject(`${pages}/1`)).json().error).toBe("artifact_not_ready");
    expect((await h.app.inject(pages)).json().error).toBe("artifact_not_ready");
    expect((await h.app.inject({ method: "POST", url: `/artifacts/${h.artifact.artifactId}/download-token` })).statusCode).toBe(409);
  });

  test("shows an Office preview to project members only, and follows the download rule", async () => {
    const h = await setup();
    const docx = await h.artifacts.create({ tenantId: h.tenantId, userId: h.userId, sessionId: h.sessionId,
      artifactType: "upload", artifactName: "plan.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      storageBackend: "local", storageKey: "shared-docx/" + h.sessionId, fileSizeBytes: 4, checksumSha256: "test",
      status: "ready", createdByType: "user", detail: {} });
    const url = `/artifacts/${docx.artifactId}/preview-office`;
    // The viewer did not upload the file: project membership gives the access.
    const shown = await h.app.inject(url);
    expect(shown.statusCode).toBe(200);
    expect(shown.headers["cache-control"]).toBe("private, no-store");
    expect(shown.json()).toEqual({ kind: "document", truncated: false, blocks: [{ type: "paragraph", text: "Shared plan" }] });
    // A preview spends no download token.
    expect((await superuserPool().query("SELECT token FROM artifact_download_tokens WHERE artifact_id=$1", [docx.artifactId])).rows).toEqual([]);
    // A PDF has no Office preview.
    expect((await h.app.inject(`/artifacts/${h.artifact.artifactId}/preview-office`)).json().error).toBe("office_preview_unsupported");

    // A member of the tenant with no role in the project, and a member of another tenant.
    const outsider = await seedUser();
    await seedMembership(h.tenantId, outsider);
    h.authenticate(outsider);
    expect((await h.app.inject(url)).statusCode).toBe(404);
    h.authenticate(await seedUser(), await seedTenant());
    expect((await h.app.inject(url)).statusCode).toBe(404);

    // The download rule: a blocked PII verdict withholds the preview from the owner too.
    h.authenticate(h.userId);
    await superuserPool().query(
      `UPDATE artifacts SET detail_json = '{"pii":{"status":"blocked"}}'::jsonb WHERE artifact_id=$1`, [docx.artifactId]);
    const blocked = await h.app.inject(url);
    expect(blocked.json().error).toBe("artifact_not_ready");
    expect(blocked.body).not.toContain("Shared plan");
  });

  test("rechecks access after a page render", async () => {
    const h = await setup();
    h.onPdfTool.mockImplementationOnce(async () => {
      await h.members.setMember(h.actor, h.viewerId, null);
    });
    const response = await h.app.inject(`/artifacts/${h.artifact.artifactId}/preview-pages/1`);
    expect(h.pdfTools.calls).toHaveLength(1);
    expect(response.statusCode).toBe(404);
    expect(response.rawPayload.includes(fakePageImage(1))).toBe(false);
  });

  test("keeps remaining members readable without an owner and consumes a token only once", async () => {
    const h = await setup();
    const token = await h.mint();
    await h.members.setMember(h.actor, h.userId, null, { confirmNoOwner: true });
    expect((await h.app.inject(`/projects/${h.actor.projectId}`)).statusCode).toBe(200);
    expect((await h.app.inject(`/sessions/${h.sessionId}/messages`)).statusCode).toBe(200);
    const consume = () => h.artifacts.consumeDownloadToken({ token, audit: downloadAudit });
    const results = await Promise.all([consume(), consume()]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.filter(result => result === null)).toHaveLength(1);
  });

  test("deletes only owned files with current write access and commits cleanup and audit once", async () => {
    const h = await setup();
    const url = `/artifacts/${h.artifact.artifactId}`;
    const remove = () => h.app.inject({ method: "DELETE", url });
    const gc = () => superuserPool().query(
      "SELECT storage_key FROM session_storage_gc WHERE tenant_id=$1 AND session_id=$2",
      [h.tenantId, h.sessionId]);
    const token = await h.mint();
    await h.members.setMember(h.actor, h.viewerId, "editor");
    expect((await remove()).statusCode).toBe(404); // Another editor's artifact.
    h.authenticate(h.userId);
    expect((await h.app.inject("/artifacts")).json().items[0].artifactId).toBe(h.artifact.artifactId);
    await h.members.setMember(h.actor, h.viewerId, "owner");
    await h.members.setMember(h.actor, h.userId, "viewer");
    expect((await remove()).statusCode).toBe(403);
    const newOwner = { ...h.actor, userId: h.viewerId };
    await h.members.setMember(newOwner, h.userId, "editor");
    await h.projects.setArchived(h.tenantId, h.viewerId, h.actor.projectId, true);
    expect((await remove()).statusCode).toBe(409);
    await h.projects.setArchived(h.tenantId, h.viewerId, h.actor.projectId, false);
    await h.artifacts.update(h.tenantId, h.artifact.artifactId, { status: "processing" });
    expect((await remove()).json()).toMatchObject({ error: "artifact_busy" });
    await h.artifacts.update(h.tenantId, h.artifact.artifactId, { status: "ready" });

    const undo = await failAuditInserts(`NEW.event_type='artifact.deleted' AND NEW.tenant_id=${sqlText(h.tenantId)}`);
    try {
      expect((await remove()).statusCode).toBe(500);
      expect((await gc()).rows).toEqual([]);
      expect((await h.artifacts.getReadable(h.tenantId, h.artifact.artifactId, h.userId))?.status).toBe("ready");
    } finally {
      await undo();
    }

    expect((await Promise.all([remove(), remove()])).map(response => response.statusCode)).toEqual([204, 204]);
    expect((await gc()).rows).toEqual([{ storage_key: h.artifact.storageKey }]);
    expect(await auditRows(h.tenantId, { type: "artifact.deleted" })).toMatchObject([{
      user_id: h.userId, session_id: h.sessionId, payload: { artifactId: h.artifact.artifactId }
    }]);
    expect((await h.app.inject("/artifacts")).json().items).toEqual([]);
    expect((await h.app.inject(`/downloads/${token}`)).statusCode).toBe(404);
    expect(h.openReadStream).not.toHaveBeenCalled();
  });

  test("deletes blocked personal files and their internal derivatives while retaining independent copies", async () => {
    const h = await setup();
    h.authenticate(h.userId);
    const { sessionId } = await h.sessions.create(h.tenantId, h.userId, "Personal files");
    const input = { ...h.artifact, sessionId, tenantId: h.tenantId, storageKey: "source/" + sessionId };
    const source = await h.artifacts.create({ ...input, status: "ready", detail: { pii: { status: "blocked" } } });
    const copy = await h.artifacts.create({ ...input, artifactType: "generated", sourceArtifactId: source.artifactId });
    const derived = await h.artifacts.create({ ...input, artifactType: "derived", sourceArtifactId: source.artifactId,
      storageKey: "derived/" + sessionId });
    const failed = await h.artifacts.create({ ...input, status: "failed" });
    const remove = (id: string) => h.app.inject({ method: "DELETE", url: `/artifacts/${id}` });

    expect((await h.app.inject({ method: "POST", url: `/artifacts/${source.artifactId}/download-token` })).statusCode).toBe(409);
    const token = await h.app.inject({ method: "POST", url: `/artifacts/${derived.artifactId}/download-token` });
    expect(token.statusCode).toBe(200);
    expect((await remove(derived.artifactId)).statusCode).toBe(404);
    expect((await remove(source.artifactId)).statusCode).toBe(204);
    expect((await h.app.inject(token.json().download.url)).statusCode).toBe(404);
    expect((await h.artifacts.getReadable(h.tenantId, copy.artifactId, h.userId))?.artifactId).toBe(copy.artifactId);
    const keys = await superuserPool().query("SELECT storage_key FROM session_storage_gc WHERE tenant_id=$1 AND session_id=$2",
      [h.tenantId, sessionId]);
    expect(keys.rows.map(row => row.storage_key).sort()).toEqual([derived.storageKey, source.storageKey].sort());
    expect((await remove(failed.artifactId)).statusCode).toBe(204);

    await h.sessions.remove(h.tenantId, sessionId, h.userId);
    expect((await remove(copy.artifactId)).statusCode).toBe(404);
    expect((await h.artifacts.getReadable(h.tenantId, copy.artifactId, h.userId))?.status).toBe("ready");
  });

  test("refuses a stale delete when a personal chat joins a project during the access check", async () => {
    const h = await setup();
    h.authenticate(h.userId);
    const { sessionId } = await h.sessions.create(h.tenantId, h.userId, "Moving chat");
    const file = await h.artifacts.create({ ...h.artifact, tenantId: h.tenantId, sessionId });
    const db = await superuserPool().connect();
    let request: Promise<{ statusCode: number; body: string }> | undefined;
    try {
      await db.query("BEGIN");
      await db.query("UPDATE sessions SET project_id=$2 WHERE session_id=$1", [sessionId, h.actor.projectId]);
      const pid = (await db.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      request = h.app.inject({ method: "DELETE", url: `/artifacts/${file.artifactId}` }).then(response => response);
      await expect.poll(async () => {
        const wait = await superuserPool().query(
          "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))) AS blocked", [pid]);
        return wait.rows[0].blocked;
      }).toBe(true);
      await db.query("COMMIT");
      const response = await request;
      expect(response.statusCode).toBe(409);
      expect(JSON.parse(response.body).error).toBe("session_changed");
      expect((await h.artifacts.getReadable(h.tenantId, file.artifactId, h.userId))?.status).toBe("ready");
    } finally {
      await db.query("ROLLBACK");
      db.release();
      await request;
    }
  });

  test("rejects a token after artifact deletion or a storage location change", async () => {
    const h = await setup();
    const token = await h.mint();
    await superuserPool().query("UPDATE artifacts SET storage_key='replaced' WHERE artifact_id=$1", [h.artifact.artifactId]);
    expect((await h.app.inject(`/downloads/${token}`)).statusCode).toBe(404);
    await superuserPool().query("UPDATE artifacts SET storage_key=$2, status='deleted' WHERE artifact_id=$1",
      [h.artifact.artifactId, h.artifact.storageKey]);
    expect((await h.app.inject(`/downloads/${token}`)).statusCode).toBe(404);
    expect(h.openReadStream).not.toHaveBeenCalled();
  });

  // The rule: admin-project-content-access.integration.test.ts.
  test("mints an admin token for a project artifact with no project role, with the owner as the token user and the project in the audit", async () => {
    const h = await setup();
    const adminId = await seedUser();
    await seedMembership(h.tenantId, adminId, "admin");
    h.authenticate(adminId, h.tenantId, true);
    // The member routes still refuse an admin with no project role.
    expect((await h.app.inject({ method: "POST", url: `/artifacts/${h.artifact.artifactId}/download-token` })).statusCode).toBe(404);
    const minted = await h.app.inject({ method: "POST", url: `/admin/artifacts/${h.artifact.artifactId}/download-token` });
    expect(minted.statusCode).toBe(200);
    const adminToken = minted.json().download.token;
    const persisted = await superuserPool().query("SELECT user_id, issued_by_user_id FROM artifact_download_tokens WHERE artifact_id=$1", [h.artifact.artifactId]);
    expect(persisted.rows).toEqual([{ user_id: h.userId, issued_by_user_id: adminId }]);
    const mintEvents = await superuserPool().query("SELECT user_id, payload FROM audit_events WHERE tenant_id=$1 AND event_type='admin.artifact.download_token_minted'", [h.tenantId]);
    expect(mintEvents.rows).toEqual([{ user_id: adminId, payload: {
      artifactId: h.artifact.artifactId, actorUserId: adminId, ownerUserId: h.userId, sessionId: h.sessionId, projectId: h.actor.projectId } }]);
    expect((await h.app.inject(`/downloads/${adminToken}`)).statusCode).toBe(200);
    const downloaded = await superuserPool().query(
      "SELECT user_id, payload FROM audit_events WHERE tenant_id=$1 AND event_type='artifact_downloaded' ORDER BY id DESC LIMIT 1",
      [h.tenantId]);
    expect(downloaded.rows[0]).toMatchObject({ user_id: adminId, payload: { ownerUserId: h.userId, projectId: h.actor.projectId } });
    // A member's token for the same file still names the member and no issuer.
    h.authenticate(h.viewerId);
    const token = await h.mint();
    expect((await h.app.inject(`/downloads/${token}`)).statusCode).toBe(200);
  });

  test("retains personal artifacts after chat deletion, including administrative downloads", async () => {
    const h = await setup();
    const personal = await h.sessions.create(h.tenantId, h.userId, "Personal");
    const artifact = await h.artifacts.create({ tenantId: h.tenantId, userId: h.userId,
      sessionId: personal.sessionId, artifactType: "upload", artifactName: "retained.pdf",
      mimeType: "application/pdf", storageBackend: "local", storageKey: "personal/" + personal.sessionId,
      fileSizeBytes: 4, checksumSha256: "test", status: "ready", createdByType: "user", detail: {} });
    h.authenticate(h.userId);
    expect(await h.sessions.setArchived(h.tenantId, personal.sessionId, h.userId, true)).not.toBeNull();
    expect((await h.app.inject(`/sessions/${personal.sessionId}/messages`)).statusCode).toBe(404);
    expect((await h.app.inject(`/sessions/${personal.sessionId}/artifacts`)).statusCode).toBe(404);
    expect((await h.app.inject(`/artifacts/${artifact.artifactId}/preview-text`)).statusCode).toBe(200);
    expect(await h.sessions.remove(h.tenantId, personal.sessionId, h.userId)).toEqual({ releasedSandboxId: null });
    expect((await h.app.inject(`/sessions/${personal.sessionId}/messages`)).statusCode).toBe(404);
    expect((await h.app.inject("/artifacts")).json().items).toEqual(expect.arrayContaining([
      expect.objectContaining({ artifactId: artifact.artifactId }),
    ]));
    expect((await h.app.inject(`/artifacts/${artifact.artifactId}/preview-text`)).statusCode).toBe(200);
    const mint = await h.app.inject({ method: "POST", url: `/artifacts/${artifact.artifactId}/download-token` });
    expect(mint.statusCode).toBe(200);
    const token = mint.json().download.token;
    expect((await h.app.inject(`/downloads/${token}`)).statusCode).toBe(200);
    const adminId = await seedUser();
    await seedMembership(h.tenantId, adminId, "admin");
    h.authenticate(adminId, h.tenantId, true);
    const adminMint = await h.app.inject({ method: "POST", url: `/admin/artifacts/${artifact.artifactId}/download-token` });
    expect(adminMint.statusCode).toBe(200);
    const adminToken = adminMint.json().download.token;
    const persisted = await superuserPool().query("SELECT user_id, issued_by_user_id FROM artifact_download_tokens WHERE token=$1", [adminToken]);
    expect(persisted.rows[0]).toEqual({ user_id: h.userId, issued_by_user_id: adminId });
    expect((await h.app.inject(`/downloads/${adminToken}`)).statusCode).toBe(200);
    const downloaded = await superuserPool().query(
      "SELECT user_id, payload FROM audit_events WHERE tenant_id=$1 AND event_type='artifact_downloaded' ORDER BY id DESC LIMIT 1",
      [h.tenantId]);
    expect(downloaded.rows[0]).toMatchObject({ user_id: adminId, payload: { ownerUserId: h.userId } });

    // An admin token is checked against the issuing admin, not the owner: it
    // survives the owner's removal and stops working when the admin is demoted.
    const mintAdminToken = async () =>
      (await h.app.inject({ method: "POST", url: `/admin/artifacts/${artifact.artifactId}/download-token` })).json().download.token;
    await superuserPool().query("DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2", [h.tenantId, h.userId]);
    expect((await h.app.inject(`/downloads/${await mintAdminToken()}`)).statusCode).toBe(200);
    const demotedToken = await mintAdminToken();
    await superuserPool().query("UPDATE tenant_memberships SET role='member' WHERE tenant_id=$1 AND user_id=$2", [h.tenantId, adminId]);
    expect((await h.app.inject(`/downloads/${demotedToken}`)).statusCode).toBe(404);
  });

  // The PII verdict, not the status column, decides: setPiiDetail leaves a ready
  // record without a pending marker as `ready` even after a block.
  async function personalArtifact(h: Awaited<ReturnType<typeof setup>>) {
    const personal = await h.sessions.create(h.tenantId, h.userId, "Personal");
    return h.artifacts.create({ tenantId: h.tenantId, userId: h.userId,
      sessionId: personal.sessionId, artifactType: "upload", artifactName: "report.pdf",
      mimeType: "application/pdf", storageBackend: "local", storageKey: "personal/" + personal.sessionId,
      fileSizeBytes: 4, checksumSha256: "test", status: "ready", createdByType: "user", detail: {} });
  }

  test("denies user and admin tokens for a ready artifact with a blocked PII verdict, including a token issued earlier", async () => {
    const h = await setup();
    const artifact = await personalArtifact(h);
    const adminId = await seedUser();
    await seedMembership(h.tenantId, adminId, "admin");
    const userMint = () => {
      h.authenticate(h.userId);
      return h.app.inject({ method: "POST", url: `/artifacts/${artifact.artifactId}/download-token` });
    };
    const adminMint = () => {
      h.authenticate(adminId, h.tenantId, true);
      return h.app.inject({ method: "POST", url: `/admin/artifacts/${artifact.artifactId}/download-token` });
    };

    // Positive control: both mint while the artifact is eligible.
    const earlier = await userMint();
    expect(earlier.statusCode).toBe(200);
    const earlierAdmin = await adminMint();
    expect(earlierAdmin.statusCode).toBe(200);

    await h.artifacts.setPiiDetail(h.tenantId, artifact.artifactId, { status: "blocked", blockReason: "pii_detected" });
    const stored = await superuserPool().query("SELECT status FROM artifacts WHERE artifact_id=$1", [artifact.artifactId]);
    expect(stored.rows[0].status).toBe("ready");

    for (const refused of [await userMint(), await adminMint()]) {
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toBe("artifact_not_ready");
    }
    const tokens = await superuserPool().query("SELECT token FROM artifact_download_tokens WHERE artifact_id=$1", [artifact.artifactId]);
    expect(tokens.rows).toHaveLength(2);

    // Redemption re-checks: tokens issued before the block no longer download.
    for (const token of [earlier.json().download.token, earlierAdmin.json().download.token]) {
      expect((await h.app.inject(`/downloads/${token}`)).statusCode).toBe(404);
      const row = await superuserPool().query("SELECT consumed_at FROM artifact_download_tokens WHERE token=$1", [token]);
      expect(row.rows[0].consumed_at).toBeNull();
    }
    expect(h.openReadStream).not.toHaveBeenCalled();
  });

  test("keeps a ready artifact with a detect-only PII verdict downloadable for user and admin tokens", async () => {
    const h = await setup();
    const artifact = await personalArtifact(h);
    await h.artifacts.setPiiDetail(h.tenantId, artifact.artifactId, { status: "scanned", modeApplied: "detect", findingsCount: 2 });
    const adminId = await seedUser();
    await seedMembership(h.tenantId, adminId, "admin");

    h.authenticate(h.userId);
    const userToken = await h.app.inject({ method: "POST", url: `/artifacts/${artifact.artifactId}/download-token` });
    expect(userToken.statusCode).toBe(200);
    h.authenticate(adminId, h.tenantId, true);
    const adminToken = await h.app.inject({ method: "POST", url: `/admin/artifacts/${artifact.artifactId}/download-token` });
    expect(adminToken.statusCode).toBe(200);

    expect((await h.app.inject(`/downloads/${userToken.json().download.token}`)).statusCode).toBe(200);
    expect((await h.app.inject(`/downloads/${adminToken.json().download.token}`)).statusCode).toBe(200);
  });

  test("lets members inspect capabilities without granting mutation access", async () => {
    const h = await setup();
    const response = await h.app.inject(`/sessions/${h.sessionId}/capabilities`);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ selection: null, version: 0, canEdit: false });
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect((await h.app.inject({ method: "PUT", url: `/sessions/${h.sessionId}/capabilities`,
      payload: { selection: null, version: 0 } })).statusCode).toBe(403);
    await h.members.setMember(h.actor, h.viewerId, null);
    expect((await h.app.inject(`/sessions/${h.sessionId}/capabilities`)).statusCode).toBe(404);
    await expect(h.sessions.getCapabilities(h.tenantId, h.sessionId, h.viewerId)).rejects.toMatchObject({ statusCode: 404 });
    h.authenticate(h.userId);
    expect((await h.app.inject(`/sessions/${h.sessionId}/capabilities`)).json().canEdit).toBe(true);
  });

  test("reports an unready PDF consistently before and after extraction", async () => {
    const h = await setup();
    await h.artifacts.update(h.tenantId, h.artifact.artifactId, { status: "processing" });
    const before = await h.app.inject(`/artifacts/${h.artifact.artifactId}/preview-text`);
    expect(before.statusCode).toBe(422);
    expect(h.extractArtifactText).not.toHaveBeenCalled();
    await h.artifacts.update(h.tenantId, h.artifact.artifactId, { status: "ready" });
    h.extractArtifactText.mockImplementationOnce(async () => {
      await h.artifacts.update(h.tenantId, h.artifact.artifactId, { status: "processing" });
      return "Unavailable text";
    });
    const after = await h.app.inject(`/artifacts/${h.artifact.artifactId}/preview-text`);
    expect(after.statusCode).toBe(422);
    expect(after.json()).toEqual(before.json());
    expect(after.body).not.toContain("Unavailable text");
  });

  test("keeps private conversations isolated and hides deleted project sessions", async () => {
    const h = await setup();
    const privateSession = await h.sessions.create(h.tenantId, h.userId, "Private");
    expect(await h.sessions.getReadable(h.tenantId, privateSession.sessionId, h.viewerId)).toBeNull();
    expect(await h.sessions.getReadable(h.tenantId, privateSession.sessionId, h.userId)).not.toBeNull();
    await superuserPool().query("UPDATE sessions SET status='deleted' WHERE session_id=$1", [h.sessionId]);
    expect((await h.app.inject(`/sessions/${h.sessionId}/messages`)).statusCode).toBe(404);
    expect(await h.artifacts.listByProject(h.tenantId, h.viewerId, h.actor.projectId)).toEqual([]);
    expect((await h.app.inject({ method: "POST", url: `/artifacts/${h.artifact.artifactId}/download-token` })).statusCode).toBe(404);
  });
});


describe.skipIf(!adminDatabaseUrl())("shared managed session tools", () => {
  test("reads another participant's context and derived text, then rejects revocation during storage I/O", async () => {
    const h = await setup();
    const derived = await h.artifacts.create({ tenantId: h.tenantId, userId: h.userId, sessionId: h.sessionId,
      artifactType: "derived", sourceArtifactId: h.artifact.artifactId, artifactName: "report.txt",
      mimeType: "text/plain", storageBackend: "local", storageKey: "derived/" + h.sessionId,
      fileSizeBytes: 4, checksumSha256: "text", status: "ready", createdByType: "system" });
    const context: ToolExecutionContext = {
      tenantId: h.tenantId, userId: h.viewerId, sessionId: h.sessionId, toolContextId: "ctx_test",
      runtimeId: "runtime", runtimePolicyId: "default", messageId: null, credentialEnvelope: {},
      metadata: {}, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const tools = createSessionTools({ sessions: h.sessions, messages: h.messages, artifacts: h.artifacts,
      storage: { openReadStream: h.openReadStream } });
    const call = (name: string, args = {}) => tools.find(tool => tool.name === name)!.handler({ context, arguments: args });
    expect(await call("session_context")).toMatchObject({ session: { sessionId: h.sessionId },
      recentMessages: expect.arrayContaining([expect.objectContaining({ content: "Question" })]) });
    expect(await call("list_artifacts")).toMatchObject({ artifacts: expect.arrayContaining([
      expect.objectContaining({ artifactId: h.artifact.artifactId }),
    ]) });
    expect(await call("read_text_artifact", { artifactId: h.artifact.artifactId })).toMatchObject({
      artifact: { artifactId: derived.artifactId }, content: "data",
    });
    h.openReadStream.mockImplementationOnce(async () => {
      await h.members.setMember(h.actor, h.viewerId, null);
      return { stream: Readable.from(["revoked data"]), fileSizeBytes: 12 };
    });
    await expect(call("read_text_artifact", { artifactId: h.artifact.artifactId })).rejects.toThrow("Artifact not found");
    await expect(call("session_context")).rejects.toThrow("Session not found");
    await expect(call("list_artifacts")).rejects.toThrow("Session not found");
  });
});
