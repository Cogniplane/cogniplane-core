import { disabledDraftPii, skipUploadScan } from "../test-helpers/composition-stubs.js";
import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { text as readText } from "node:stream/consumers";
import type { PoolClient } from "pg";
import { describe, test, expect, onTestFinished, vi } from "vitest";
import { poolWithFirstCommit } from "./support/commit-fault.js";
import { UploadAdmission } from "../services/artifacts/upload-admission.js";
import { createWriteArtifactTool } from "../services/managed-tools/write-artifact.js";
import { StoredFileCommitUnknownError } from "../services/storage/stored-file-transaction.js";
import { collectArtifactObject } from "../services/storage/storage-gc.js";
import { ProjectMemberStore } from "../services/project-member-store.js";
import { ProjectStore } from "../services/project-store.js";
import { SessionStore } from "../services/session-store.js";
import { ArtifactStore, isArtifactPiiEligible, type ArtifactRecord } from "../services/artifacts/artifact-store.js";
import { ProjectFileStore } from "../services/project-file-store.js";
import { LocalArtifactStorage } from "../services/artifacts/artifact-storage.js";
import { ArtifactProcessor } from "../services/artifacts/artifact-processor.js";
import { OfficePreviewer } from "../services/artifacts/office-previewer.js";
import { PdfPagePreviewer } from "../services/artifacts/pdf-page-previewer.js";
import { fakePageImage, fakePdfTools } from "../test-helpers/fake-pdf-tools.js";
import { registerProjectFileRoutes } from "../routes/project-files.js";
import { piiPolicyReader } from "../services/pii/build-pii-services.js";
import { PiiProtectionService } from "../services/pii/pii-protection-service.js";
import { RuleBasedPiiDetector } from "../services/pii/rule-based-pii-detector.js";
import { TenantOrgSettingsStore } from "../services/tenant-org-settings-store.js";
import { PII_SAVE_ALLOWED } from "../test-helpers/data-routes.js";
import { createTestConfig } from "../test-helpers/test-config.js";
import { Pool, withTenantScope } from "../lib/db.js";
import {
  adminDatabaseUrl,
  runAppUserUrl,
  appPool,
  maintenancePool,
  superuserPool,
} from "./support/database.js";
import { seedTenant, seedUser, seedMembership, seedTenantGraph } from "./support/fixtures.js";
import { DEFAULT_PII_PROTECTION, type ProjectFile } from "@cogniplane/shared-types";

const SETTINGS_SECRET = "project-files-integration-secret";

async function setup() {
  const tenantId = await seedTenant(),
    userId = await seedUser();
  await seedMembership(tenantId, userId);
  const projects = new ProjectStore(appPool()),
    sessions = new SessionStore(appPool());
  const artifacts = new ArtifactStore(appPool());
  const project = await projects.create(tenantId, userId, "Library");
  const actor = { tenantId, userId, projectId: project.projectId };
  const root = await mkdtemp(join(tmpdir(), "project-versions-"));
  const storage = new LocalArtifactStorage(root);
  const app = Fastify();
  // As in app-dependencies.ts: the PII service reads the stored tenant policy
  // with the privileged pool. The default policy is off.
  const settings = new TenantOrgSettingsStore(appPool(), SETTINGS_SECRET);
  const files = new ProjectFileStore(appPool(), app.log, new PiiProtectionService({
    policyReader: piiPolicyReader(new TenantOrgSettingsStore(maintenancePool(), SETTINGS_SECRET)),
    ruleDetector: new RuleBasedPiiDetector(),
    timeoutMs: 5000,
  }), maintenancePool());
  const config = createTestConfig();
  app.decorate("db", appPool());
  app.decorate("config", config);
  let auth = { tenantId, userId, role: "member" as const, isAdmin: false };
  app.addHook("preHandler", async (request) => {
    request.auth = auth;
  });
  const processor = new ArtifactProcessor({
    config,
    storage,
    logger: app.log,
    extractPdfText: async () => "Extracted PDF",
  });
  // The real previewer with a fake Poppler: each PDF has two pages.
  const onPdfTool = vi.fn(async (_tool: string) => {});
  const pdfTools = fakePdfTools({ pageCount: 2, onTool: (tool) => onPdfTool(tool) });
  const pdfPagePreviewer = new PdfPagePreviewer({ storage, pdfinfoPath: "pdfinfo", pdftoppmPath: "pdftoppm",
    maxConcurrent: 2, runBinary: pdfTools.runBinary });
  await registerProjectFileRoutes(app, {
    artifactStorage: storage,
    artifactProcessor: processor,
    pdfPagePreviewer,
    officePreviewer: new OfficePreviewer({ storage }),
    limits: { consumeRateLimit: async () => null } as never,
    projectFiles: files,
  });
  onTestFinished(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  let count = 0;
  const source = async (text = "Original", mimeType = "text/plain") => {
    const stored = await storage.put({
      storageKey: `source/${count++}`,
      stream: Readable.from([text]),
    });
    return artifacts.create({
      tenantId,
      userId,
      sessionId: project.referenceSessionId,
      artifactType: "upload",
      artifactName: "Brief.txt",
      mimeType,
      status: "ready",
      createdByType: "user",
      ...stored,
    });
  };
  const add = async (
    options: Partial<{
      kind: "published" | "draft";
      name: string;
      folderId: string | null;
      target: ProjectFile;
      text: string;
    }> = {},
  ) => {
    const artifact = await source(options.text);
    return files.createFromArtifact(
      actor,
      {
        artifactId: artifact.artifactId,
        kind: options.kind ?? "published",
        name: options.name ?? "Brief.txt",
        folderId: options.folderId ?? null,
        targetFileId: options.target?.fileId ?? null,
        baseVersionId: options.target?.version.versionId ?? null,
      },
      storage,
      10000,
    );
  };
  const url = `/projects/${project.projectId}/library`;
  return {
    actor,
    project,
    projects,
    sessions,
    artifacts,
    files,
    settings,
    storage,
    processor,
    onPdfTool,
    pdfTools,
    app,
    source,
    add,
    url,
    setAuth: (next: typeof auth) => {
      auth = next;
    },
  };
}

type ProjectRef = { tenantId: string; projectId: string };

/** Moves Trash entries past the 30-day window without waiting for it. */
async function expireTrash(project: ProjectRef, fileIds: string[]) {
  await superuserPool().query(
    "UPDATE project_files SET trashed_at=NOW()-INTERVAL '31 days' WHERE tenant_id=$1 AND project_id=$2 AND file_id=ANY($3)",
    [project.tenantId, project.projectId, fileIds],
  );
}

/** Reads the file links and object keys that the API does not return. */
async function storedFiles(project: ProjectRef) {
  const files = await superuserPool().query<{
    file_id: string;
    kind: string;
    target_file_id: string | null;
    base_version_id: string | null;
    trashed_at: Date | null;
  }>(
    "SELECT file_id, kind, target_file_id, base_version_id, trashed_at FROM project_files WHERE tenant_id=$1 AND project_id=$2",
    [project.tenantId, project.projectId],
  );
  const versions = await superuserPool().query<{ file_id: string; storage_key: string }>(
    "SELECT file_id, storage_key FROM project_file_versions WHERE tenant_id=$1 AND project_id=$2",
    [project.tenantId, project.projectId],
  );
  return {
    rows: new Map(files.rows.map((row) => [row.file_id, row])),
    keys: (fileId: string) =>
      versions.rows.filter((row) => row.file_id === fileId).map((row) => row.storage_key),
  };
}

async function retentionAudits(project: ProjectRef) {
  const { rows } = await superuserPool().query<{
    payload: { fileIds: string[]; detachedFileIds?: string[] };
  }>(
    `SELECT payload FROM audit_events
     WHERE tenant_id=$1 AND event_type='project_file_retention_deleted' AND payload->>'projectId'=$2`,
    [project.tenantId, project.projectId],
  );
  return rows.map((row) => row.payload);
}

async function queuedProjectObjects(project: ProjectRef) {
  const { rows } = await superuserPool().query<{ storage_key: string }>(
    "SELECT storage_key FROM project_file_storage_gc WHERE tenant_id=$1 AND project_id=$2",
    [project.tenantId, project.projectId],
  );
  return rows.map(({ storage_key }) => ({
    queue: "project_file_storage_gc" as const, tenantId: project.tenantId,
    ownerId: project.projectId, storageKey: storage_key,
  }));
}

describe.skipIf(!adminDatabaseUrl())("lost file commit acknowledgement", () => {
  describe.each(["upload", "generated artifact", "project draft", "project copy"] as const)("%s", (kind) => {
    test.each(["committed", "aborted", "late commit", "late abort", "in progress", "lookup unavailable"] as const)("%s", async (outcome) => {
      const lostReply = new Error("lost COMMIT reply");
      const settlesDuringRetry = outcome === "late commit" || outcome === "late abort";
      const holdTransaction = settlesDuringRetry || outcome === "in progress";
      const aborted = outcome === "aborted" || outcome === "late abort";
      let finishCommit!: () => void;
      const waitForCommit = new Promise<void>((resolve) => { finishCommit = resolve; });
      let pending: Promise<unknown> = Promise.resolve();
      const onCommit = vi.fn(async (client: PoolClient) => {
        const finish = () => client.query(aborted ? "ROLLBACK" : "COMMIT");
        if (holdTransaction) pending = waitForCommit.then(finish);
        else await finish();
        throw lostReply;
      });
      const db = poolWithFirstCommit(appPool(), onCommit, {
        afterQuery: /INSERT INTO (artifacts|project_file_versions)\b/,
        holdRelease: holdTransaction ? () => pending : undefined
      });
      const h = await setup();
      const { actor, storage } = h;
      const source = await h.source("bytes");
      await h.projects.setAgentFileMode(actor.tenantId, actor.userId, actor.projectId, "create-only");
      const { sessionId } = await h.sessions.create(actor.tenantId, actor.userId, "File commit");
      const fileDb = new Proxy(db, {
        get(target, property) {
          if (property !== "query") return Reflect.get(target, property);
          return async (sql: string, values: unknown[]) => {
            if (outcome === "lookup unavailable") throw new Error("database offline");
            const result = await target.query(sql, values);
            if (settlesDuringRetry && result.rows[0]?.status === "in progress") {
              finishCommit();
              await pending;
            }
            return result;
          };
        }
      });
      const files = new ProjectFileStore(fileDb, h.app.log, disabledDraftPii, maintenancePool());
      const artifacts = new ArtifactStore(fileDb);
      const put = vi.spyOn(storage, "put");
      const publish = async () => {
        if (kind === "project copy") return files.createFromArtifact(actor, {
          artifactId: source.artifactId, name: "copy.txt", kind: "published",
          folderId: null, targetFileId: null, baseVersionId: null
        }, storage, 1000);
        if (kind === "project draft") return files.createAgentDraftFromContent({
          actor, name: "draft.txt", mimeType: "text/plain", content: Buffer.from("bytes"),
          folderId: null, targetFileId: null, baseVersionId: null, storage, maxBytes: 1000
        });
        if (kind === "upload") {
          const admission = new UploadAdmission({ piiScanEnqueuer: skipUploadScan, sessions: h.sessions, artifacts, storage });
          const ticket = await admission.begin({ ...actor, sessionId });
          return admission.admit(ticket, {
            artifactName: "upload.txt", mimeType: "text/plain", source: "upload", stream: Readable.from(["bytes"])
          });
        }
        return createWriteArtifactTool({ artifacts, storage, artifactMaxBytes: 1000 })[0].handler({
          arguments: { name: "output.txt", content: "bytes" },
          context: {
            ...actor, sessionId, toolContextId: "tool", runtimeId: "runtime", runtimePolicyId: "default",
            messageId: null, credentialEnvelope: {}, metadata: {},
            createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString()
          }
        });
      };
      try {
        if (outcome === "committed" || outcome === "late commit") await publish();
        else if (aborted) await expect(publish()).rejects.toBe(lostReply);
        else await expect(publish()).rejects.toBeInstanceOf(StoredFileCommitUnknownError);
      } finally {
        finishCommit();
        await pending;
      }
      expect(onCommit).toHaveBeenCalledTimes(1);
      expect(put).toHaveBeenCalledTimes(1);
      const key = put.mock.calls[0][0].storageKey;
      const references = await superuserPool().query(
        `SELECT storage_key FROM artifacts WHERE tenant_id=$1 AND storage_key=$2
         UNION ALL SELECT storage_key FROM project_file_versions WHERE tenant_id=$1 AND storage_key=$2`,
        [actor.tenantId, key]
      );
      if (aborted) {
        expect(references.rows).toHaveLength(0);
        await expect(storage.openReadStream(key)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        expect(references.rows).toHaveLength(1);
        const { stream } = await storage.openReadStream(key);
        expect(await readText(stream)).toBe("bytes");
      }
    });
  });
});

describe.skipIf(!adminDatabaseUrl())("versioned project files", () => {
  test("reaches every folder across pages when the project has more than one page", async () => {
    const h = await setup();
    const ids = Array.from({ length: 205 }, () => randomUUID());
    const names = ids.map((_, index) => `Folder ${String(index).padStart(3, "0")}`);
    await superuserPool().query(
      `INSERT INTO project_folders (tenant_id, project_id, folder_id, name)
       SELECT $1, $2, folder_id, name FROM unnest($3::text[], $4::text[]) AS entry(folder_id, name)`,
      [h.actor.tenantId, h.actor.projectId, ids, names],
    );
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const params = new URLSearchParams({ limit: "37" });
      if (cursor) params.set("cursor", cursor);
      const response = await h.app.inject(`${h.url}/folders?${params}`);
      expect(response.statusCode).toBe(200);
      const page = response.json();
      expect(page.items.length).toBeLessThanOrEqual(37);
      for (const item of page.items) seen.add(item.folderId);
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen.size).toBe(ids.length);
    const legacy = await h.app.inject(h.url);
    expect(legacy.statusCode).toBe(200);
    expect(legacy.json().folders).toHaveLength(100);
    expect(legacy.headers["x-library-truncated"]).toBe("true");
    expect((await h.app.inject(`${h.url}/folders?q=Folder%20204`)).json().items[0].folderId)
      .toBe(ids[204]);
  });

  test("pages folders and resolves deep paths without a project-wide folder read", async () => {
    const h = await setup();
    const alpha = await h.files.createFolder(h.actor, "Alpha", null);
    const bravo = await h.files.createFolder(h.actor, "Bravo", null);
    const charlie = await h.files.createFolder(h.actor, "Charlie", null);
    const rootUrl = `${h.url}/folders?limit=2`;
    const first = await h.app.inject(rootUrl);
    expect(first.statusCode).toBe(200);
    expect(first.json().items.map((item: { folderId: string }) => item.folderId))
      .toEqual([alpha.folderId, bravo.folderId]);
    await h.files.createFolder(h.actor, "Aardvark", null);
    const second = await h.app.inject(`${rootUrl}&cursor=${encodeURIComponent(first.json().nextCursor)}`);
    expect(second.statusCode).toBe(200);
    expect(second.json().items.map((item: { folderId: string }) => item.folderId))
      .toEqual([charlie.folderId]);
    expect(second.json().nextCursor).toBeNull();
    expect((await h.app.inject(`${h.url}/folders?parentId=${alpha.folderId}&cursor=${encodeURIComponent(first.json().nextCursor)}`)).statusCode)
      .toBe(400);
    expect((await h.app.inject(`${h.url}/folders?parentId=${alpha.folderId}&q=Alpha`)).statusCode).toBe(400);

    let parent = alpha;
    for (let depth = 0; depth < 9; depth += 1)
      parent = await h.files.createFolder(h.actor, `Level ${depth}`, parent.folderId);
    const detail = await h.app.inject(`${h.url}/folders/${parent.folderId}`);
    expect(detail.statusCode).toBe(200);
    expect(detail.json().ancestors).toHaveLength(8);
    expect(detail.json().ancestorsTruncated).toBe(true);
    const search = await h.app.inject(`${h.url}/folders?q=Level%208&limit=1`);
    expect(search.statusCode).toBe(200);
    expect(search.json().items[0].folderId).toBe(parent.folderId);
    expect(search.json().items[0].path).toMatch(/^Files \/ … \/ /);
    const file = await h.add({ name: "Deep.txt", folderId: parent.folderId });
    const page = await h.app.inject(`${h.url}/files?section=published&folderId=${parent.folderId}`);
    expect(page.json().items[0].fileId).toBe(file.fileId);
    expect(page.json().items[0].folderPath).toMatch(/^Files \/ … \/ /);
    const picker = await h.app.inject(`${h.url}/picker?q=Alpha`);
    expect(picker.json().items.map((item: { fileId: string }) => item.fileId)).toContain(file.fileId);
  });

  test("shows a deleted folder's nearest live ancestor and denies folder reads after revocation", async () => {
    const h = await setup();
    const parent = await h.files.createFolder(h.actor, "Parent", null);
    const child = await h.files.createFolder(h.actor, "Child", parent.folderId);
    await h.files.removeFolder(h.actor, child.folderId);
    const detail = await h.app.inject(`${h.url}/folders/${child.folderId}`);
    expect(detail.statusCode).toBe(200);
    expect(detail.json().nearestLiveFolderId).toBe(parent.folderId);
    expect((await h.app.inject(`${h.url}/folders?parentId=${parent.folderId}`)).json().items).toEqual([]);
    const outsider = await seedUser();
    await seedMembership(h.actor.tenantId, outsider);
    h.setAuth({ tenantId: h.actor.tenantId, userId: outsider, role: "member", isAdmin: false });
    expect((await h.app.inject(`${h.url}/folders/${parent.folderId}`)).statusCode).toBe(404);
    expect((await h.app.inject(`${h.url}/folders`)).statusCode).toBe(404);
    expect((await h.app.inject(`${h.url}/files?section=published`)).statusCode).toBe(404);
    expect((await h.app.inject(`${h.url}/picker`)).statusCode).toBe(404);
  });

  test("pages files without shifting unchanged rows when an earlier row is inserted", async () => {
    const h = await setup();
    const first = await h.add({ name: "Bravo.txt" });
    const second = await h.add({ name: "Charlie.txt" });
    const third = await h.add({ name: "Delta.txt" });
    const path = `${h.url}/files?section=published&sort=name&limit=2`;
    const page1 = await h.app.inject(path);
    expect(page1.statusCode).toBe(200);
    expect(page1.json().items.map((item: ProjectFile) => item.fileId)).toEqual([first.fileId, second.fileId]);
    expect(page1.json().nextCursor).toBeTruthy();

    await h.add({ name: "Alpha.txt" });
    const page2 = await h.app.inject(`${path}&cursor=${encodeURIComponent(page1.json().nextCursor)}`);
    expect(page2.statusCode).toBe(200);
    expect(page2.json().items.map((item: ProjectFile) => item.fileId)).toEqual([third.fileId]);
    expect(page2.json().nextCursor).toBeNull();
    expect((await h.app.inject(`${h.url}/files?section=draft&cursor=${encodeURIComponent(page1.json().nextCursor)}`)).statusCode).toBe(400);
    expect((await h.app.inject(`${path}&cursor=not-base64`)).statusCode).toBe(400);
  });

  test("includes draft target metadata even when the target is outside the file page", async () => {
    const h = await setup();
    const target = await h.add({ name: "Published.txt" });
    const draft = await h.add({ kind: "draft", name: "Revision.txt", target });
    const page = await h.app.inject(`${h.url}/files?section=draft&limit=1`);
    expect(page.statusCode).toBe(200);
    expect(page.json().items[0].fileId).toBe(draft.fileId);
    expect(page.json().items[0].target).toEqual({
      fileId: target.fileId, name: target.name,
      currentVersionId: target.version.versionId, available: true,
    });
    await h.files.trash(h.actor, target.fileId);
    const afterTrash = await h.app.inject(`${h.url}/files?section=draft&limit=1`);
    expect(afterTrash.json().items[0].target.available).toBe(false);
  });

  test("keeps an unfetched file that is edited between name-sorted pages", async () => {
    const h = await setup();
    const alpha = await h.add({ name: "Alpha.txt" });
    const edited = await h.add({ name: "Bravo.txt" });
    const path = `${h.url}/files?section=published&sort=name&limit=1`;
    const first = await h.app.inject(path);
    expect(first.json().items.map((item: ProjectFile) => item.fileId)).toEqual([alpha.fileId]);
    const picker = await h.app.inject(`${h.url}/picker?limit=1`);
    await superuserPool().query(
      "UPDATE project_files SET updated_at=clock_timestamp() + interval '1 second' WHERE file_id=$1", [edited.fileId]);
    const second = await h.app.inject(`${path}&cursor=${encodeURIComponent(first.json().nextCursor)}`);
    expect(second.statusCode).toBe(200);
    expect(second.json().items.map((item: ProjectFile) => item.fileId)).toEqual([edited.fileId]);
    // The edit does not move the file in the name sort, so no reload hint.
    expect(second.json().listChanged).toBe(false);
    const pickerSecond = await h.app.inject(
      `${h.url}/picker?limit=1&cursor=${encodeURIComponent(picker.json().nextCursor)}`);
    expect(pickerSecond.json().items.map((item: { fileId: string }) => item.fileId)).toEqual([edited.fileId]);
  });

  test("flags an updated-sorted scroll when an unfetched file is edited between pages", async () => {
    const h = await setup();
    const edited = await h.add({ name: "Alpha.txt" });
    const middle = await h.add({ name: "Bravo.txt" });
    const newest = await h.add({ name: "Charlie.txt" });
    const path = `${h.url}/files?section=published&sort=updated&limit=1`;
    const first = await h.app.inject(path);
    expect(first.json().items.map((item: ProjectFile) => item.fileId)).toEqual([newest.fileId]);
    expect(first.json().listChanged).toBe(false);
    const next = `${path}&cursor=${encodeURIComponent(first.json().nextCursor)}`;
    const unchanged = await h.app.inject(next);
    expect(unchanged.json().items.map((item: ProjectFile) => item.fileId)).toEqual([middle.fileId]);
    expect(unchanged.json().listChanged).toBe(false);

    await superuserPool().query(
      "UPDATE project_files SET updated_at=clock_timestamp() + interval '1 second' WHERE file_id=$1", [edited.fileId]);
    const second = await h.app.inject(next);
    expect(second.statusCode).toBe(200);
    expect(second.json().items.map((item: ProjectFile) => item.fileId)).toEqual([middle.fileId]);
    // The edited file moved before the cursor, so the scroll ends without it.
    // The flag is the client's signal to reload.
    expect(second.json().nextCursor).toBeNull();
    expect(second.json().listChanged).toBe(true);
  });

  test("continues after an unfetched file is removed between pages", async () => {
    const h = await setup();
    await h.add({ name: "Alpha.txt" });
    const removed = await h.add({ name: "Bravo.txt" });
    const last = await h.add({ name: "Charlie.txt" });
    const path = `${h.url}/files?section=published&sort=name&limit=1`;
    const first = await h.app.inject(path);
    await h.files.trash(h.actor, removed.fileId);
    const second = await h.app.inject(`${path}&cursor=${encodeURIComponent(first.json().nextCursor)}`);
    expect(second.statusCode).toBe(200);
    expect(second.json().items.map((item: ProjectFile) => item.fileId)).toEqual([last.fileId]);
    expect(second.json().nextCursor).toBeNull();
  });

  test("returns compact picker rows and validates exact selected IDs", async () => {
    const h = await setup();
    const folder = await h.files.createFolder(h.actor, "Research", null);
    const nested = await h.files.createFolder(h.actor, "Notes", folder.folderId);
    const published = await h.add({ name: "Brief.txt", folderId: nested.folderId });
    const draft = await h.add({ kind: "draft", name: "Draft.txt", folderId: nested.folderId });
    const picker = await h.app.inject(`${h.url}/picker?q=Research&limit=1`);
    expect(picker.statusCode).toBe(200);
    expect(picker.json().items).toHaveLength(1);
    expect(picker.json().items[0].folderPath).toBe("Files / Research / Notes");
    expect(picker.json().items[0]).not.toHaveProperty("checksumSha256");
    expect(picker.json().nextCursor).toBeTruthy();
    expect((await h.app.inject(`${h.url}/picker?q=Files`)).json().items).toHaveLength(2);

    const selection = await h.app.inject(`${h.url}/picker/selection?ids=${published.fileId}&ids=${draft.fileId}`);
    expect(selection.statusCode).toBe(200);
    expect(selection.json().items.map((item: { fileId: string }) => item.fileId).sort())
      .toEqual([published.fileId, draft.fileId].sort());
    await h.files.trash(h.actor, draft.fileId);
    const afterTrash = await h.app.inject(`${h.url}/picker/selection?ids=${published.fileId}&ids=${draft.fileId}`);
    expect(afterTrash.json().items.map((item: { fileId: string }) => item.fileId)).toEqual([published.fileId]);
    const tooMany = new URLSearchParams();
    for (let index = 0; index < 21; index += 1) tooMany.append("ids", randomUUID());
    expect((await h.app.inject(`${h.url}/picker/selection?${tooMany}`)).statusCode).toBe(400);
  });

  test("shares versions and sources with members, denies viewer writes, and revokes access", async () => {
    const h = await setup();
    const members = new ProjectMemberStore(appPool());
    const viewerId = await seedUser(), editorId = await seedUser();
    await seedMembership(h.actor.tenantId, viewerId);
    await seedMembership(h.actor.tenantId, editorId);
    await members.setMember(h.actor, viewerId, "viewer");
    await members.setMember(h.actor, editorId, "editor");
    const viewer = { ...h.actor, userId: viewerId };
    const editor = { ...h.actor, userId: editorId };
    const file = await h.add();
    h.setAuth({ ...viewer, role: "member", isAdmin: false });
    expect((await h.app.inject(h.url)).statusCode).toBe(200);
    const contentUrl = `${h.url}/files/${file.fileId}/versions/${file.version.versionId}/content`;
    const content = await h.app.inject(contentUrl);
    expect(content.statusCode).toBe(200);
    expect(content.body).toBe("Original");
    expect(content.headers["cache-control"]).toBe("private, no-store");
    expect((await h.files.history(viewer, file.fileId)).versions).toHaveLength(1);
    await expect(h.files.createFolder(viewer, "Denied", null)).rejects.toMatchObject({ status: 403 });
    expect((await h.app.inject({ method: "DELETE", url: `${h.url}/files/${file.fileId}` })).statusCode).toBe(403);
    const source = await h.source("Another member's source");
    const shared = await h.files.createFromArtifact(editor, {
      artifactId: source.artifactId, name: "Shared.txt", kind: "published", folderId: null,
      targetFileId: null, baseVersionId: null,
    }, h.storage, 10000);
    expect(shared.version.createdBy).toBe(editorId);
    await h.files.trash(editor, shared.fileId);
    await members.setMember(h.actor, viewerId, null);
    expect((await h.app.inject(contentUrl)).statusCode).toBe(404);
    await expect(h.files.history(viewer, file.fileId)).rejects.toMatchObject({ status: 404 });
    await members.setMember(h.actor, editorId, "viewer");
    await expect(h.files.createFolder(editor, "Denied", null)).rejects.toMatchObject({ status: 403 });
    await h.projects.setArchived(h.actor.tenantId, h.actor.userId, h.actor.projectId, true);
    expect((await h.files.content(editor, file.fileId, file.version.versionId)).mimeType).toBe("text/plain");
    await expect(h.files.trash(h.actor, file.fileId)).rejects.toMatchObject({ code: "project_archived" });
  });

  test.each(["unchanged", "deleted", "metadata", "bytes", "archived", "revoked", "downgraded"])(
    "releases the pool and project lock during copy, then revalidates %s source",
    async (change) => {
      const h = await setup();
      const artifact = await h.source();
      const pool = new Pool({
        connectionString: runAppUserUrl(),
        max: 1,
        connectionTimeoutMillis: 1000,
        statement_timeout: 1000,
      });
      const files = new ProjectFileStore(pool, h.app.log, disabledDraftPii);
      let markEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        markEntered = resolve;
      });
      let releaseCopy!: () => void;
      const released = new Promise<void>((resolve) => {
        releaseCopy = resolve;
      });
      if (change === "bytes")
        vi.spyOn(h.storage, "openReadStream").mockResolvedValueOnce({
          stream: Readable.from(["Changed bytes"]),
          fileSizeBytes: artifact.fileSizeBytes,
        });
      const originalPut = h.storage.put.bind(h.storage);
      let copiedKey = "";
      vi.spyOn(h.storage, "put").mockImplementationOnce(async (input) => {
        copiedKey = input.storageKey;
        markEntered();
        await released;
        return originalPut(input);
      });
      const result = files
        .createFromArtifact(
          h.actor,
          {
            artifactId: artifact.artifactId,
            name: "Copy.txt",
            kind: "published",
            folderId: null,
            targetFileId: null,
            baseVersionId: null,
          },
          h.storage,
          10000,
        )
        .then(
          (value) => ({ value, error: null }),
          (error: unknown) => ({ value: null, error }),
        );
      try {
        await entered;
        // A one-connection pool catches a pinned connection as well as a held project lock.
        await files.createFolder(h.actor, "Concurrent folder", null);
        if (change === "deleted")
          await h.artifacts.update(h.actor.tenantId, artifact.artifactId, {
            status: "deleted",
          });
        if (change === "metadata")
          await superuserPool().query(
            "UPDATE artifacts SET mime_type='text/markdown' WHERE tenant_id=$1 AND artifact_id=$2",
            [h.actor.tenantId, artifact.artifactId],
          );
        if (change === "archived")
          await h.projects.setArchived(
            h.actor.tenantId,
            h.actor.userId,
            h.actor.projectId,
            true,
          );
        if (change === "revoked" || change === "downgraded") {
          const memberships = new ProjectMemberStore(appPool());
          await memberships.setMember(h.actor, h.actor.userId, change === "revoked" ? null : "viewer", { confirmNoOwner: true });
        }
        releaseCopy();
        const outcome = await result;
        if (change === "unchanged") {
          expect(outcome.error).toBeNull();
          expect(outcome.value?.name).toBe("Copy.txt");
        } else {
          expect(outcome.error).toMatchObject({
            code:
              change === "deleted"
                ? "project_source_unavailable"
                : change === "archived"
                  ? "project_archived"
                  : change === "revoked" ? "project_not_found"
                    : change === "downgraded" ? "project_role_required" : "project_source_changed",
          });
          const persisted = await superuserPool().query(
            "SELECT file_id FROM project_files WHERE tenant_id=$1 AND project_id=$2",
            [h.actor.tenantId, h.actor.projectId],
          );
          expect(persisted.rows).toHaveLength(0);
          await expect(
            h.storage.openReadStream(copiedKey),
          ).rejects.toMatchObject({ code: "ENOENT" });
        }
      } finally {
        releaseCopy();
        await result;
        await pool.end();
      }
    },
  );

  test("preserves the conflict response and logs failed orphan cleanup", async () => {
    const h = await setup();
    await h.add({ name: "Occupied.txt" });
    const source = await h.source();
    const cleanupError = new Error("Storage unavailable");
    vi.spyOn(h.storage, "delete").mockRejectedValueOnce(cleanupError);
    const warn = vi.spyOn(h.app.log, "warn");
    const response = await h.app.inject({
      method: "POST",
      url: `${h.url}/files`,
      payload: {
        artifactId: source.artifactId,
        name: "Occupied.txt",
        kind: "published",
      },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: "project_path_occupied" });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        err: cleanupError,
        tenantId: h.actor.tenantId,
        projectId: h.actor.projectId,
        storageKey: expect.stringContaining("project-files/"),
      }),
      "Failed to remove an uncommitted project file copy",
    );
    expect((await h.files.list(h.actor)).files).toHaveLength(1);
  });

  test("direct store validation returns a client error before database work", async () => {
    const h = await setup();
    await expect(
      h.files.createFolder(h.actor, "../bad", null),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      h.files.renameFolder(h.actor, "missing", ""),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      h.files.relocate(h.actor, "missing", "bad/name", null),
    ).rejects.toMatchObject({ status: 400 });
  });

  test("preview failures provide readable messages", async () => {
    const h = await setup();
    const text = await h.add();
    const textResponse = await h.app.inject(
      `${h.url}/files/${text.fileId}/versions/${text.version.versionId}/preview-text`,
    );
    expect(textResponse.statusCode).toBe(422);
    expect(textResponse.json()).toMatchObject({
      error: "not_a_pdf",
      message: "Text preview is only available for PDF files.",
    });
    const source = await h.source("%PDF", "application/pdf");
    const pdf = await h.files.createFromArtifact(
      h.actor,
      {
        artifactId: source.artifactId,
        name: "Broken.pdf",
        kind: "published",
        folderId: null,
        targetFileId: null,
        baseVersionId: null,
      },
      h.storage,
      10000,
    );
    vi.spyOn(h.processor, "extractArtifactText").mockResolvedValueOnce(null);
    const response = await h.app.inject(
      `${h.url}/files/${pdf.fileId}/versions/${pdf.version.versionId}/preview-text`,
    );
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({
      error: "pdf_extraction_failed",
      message:
        "This PDF could not be previewed. Download it to view its contents.",
    });
  });

  test("a PDF preview is not returned when the file is trashed during extraction", async () => {
    const h = await setup();
    const source = await h.source("%PDF", "application/pdf");
    const pdf = await h.files.createFromArtifact(
      h.actor,
      { artifactId: source.artifactId, name: "Report.pdf", kind: "published", folderId: null,
        targetFileId: null, baseVersionId: null },
      h.storage,
      10000,
    );
    // Extraction is slow; another member trashes the file meanwhile.
    vi.spyOn(h.processor, "extractArtifactText").mockImplementationOnce(async () => {
      await h.files.trash(h.actor, pdf.fileId);
      return "Confidential text";
    });
    const response = await h.app.inject(
      `${h.url}/files/${pdf.fileId}/versions/${pdf.version.versionId}/preview-text`,
    );
    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain("Confidential text");
  });

  test("shows the pages of a PDF version to project members only", async () => {
    const h = await setup();
    const source = await h.source("%PDF-1.7 two pages", "application/pdf");
    const pdf = await h.files.createFromArtifact(
      h.actor,
      { artifactId: source.artifactId, name: "Report.pdf", kind: "published", folderId: null,
        targetFileId: null, baseVersionId: null },
      h.storage,
      10000,
    );
    const pages = `${h.url}/files/${pdf.fileId}/versions/${pdf.version.versionId}/preview-pages`;
    const read = async () => {
      const info = await h.app.inject(pages);
      const page = await h.app.inject(`${pages}/2`);
      return { info, page };
    };

    // The owner.
    const owner = await read();
    expect(owner.info.json()).toEqual({ pageCount: 2, previewPageCount: 2 });
    expect(owner.page.statusCode).toBe(200);
    expect(owner.page.headers["content-type"]).toBe("image/png");
    expect(owner.page.headers["cache-control"]).toBe("private, no-store");
    expect(owner.page.rawPayload.equals(fakePageImage(2))).toBe(true);
    // The stored version is the source of the render and stays as it was.
    const stored = await h.app.inject(`${h.url}/files/${pdf.fileId}/versions/${pdf.version.versionId}/content`);
    expect(stored.body).toBe("%PDF-1.7 two pages");
    expect((await h.app.inject(`${pages}/3`)).json().error).toBe("pdf_preview_failed");

    // A member of the tenant with no role in the private project.
    const memberId = await seedUser();
    await seedMembership(h.actor.tenantId, memberId);
    h.setAuth({ tenantId: h.actor.tenantId, userId: memberId, role: "member", isAdmin: false });
    const runs = h.pdfTools.calls.length;
    const outsider = await read();
    expect([outsider.info.statusCode, outsider.page.statusCode]).toEqual([404, 404]);
    expect(outsider.page.json().error).toBe("project_not_found");
    expect(h.pdfTools.calls).toHaveLength(runs);

    // The same member as a project viewer.
    const members = new ProjectMemberStore(appPool());
    await members.setMember(h.actor, memberId, "viewer");
    const viewer = await read();
    expect(viewer.info.json()).toEqual({ pageCount: 2, previewPageCount: 2 });
    expect(viewer.page.rawPayload.equals(fakePageImage(2))).toBe(true);

    // The role is removed.
    await members.setMember(h.actor, memberId, null);
    const removed = await read();
    expect([removed.info.statusCode, removed.page.statusCode]).toEqual([404, 404]);

    // A file that is not a PDF.
    h.setAuth({ ...h.actor, role: "member", isAdmin: false });
    const text = await h.add();
    const notPdf = await h.app.inject(`${h.url}/files/${text.fileId}/versions/${text.version.versionId}/preview-pages/1`);
    expect(notPdf.statusCode).toBe(422);
    expect(notPdf.json().error).toBe("not_a_pdf");
  });

  test("a PDF page is not returned when the file is trashed during the render", async () => {
    const h = await setup();
    const source = await h.source("%PDF", "application/pdf");
    const pdf = await h.files.createFromArtifact(
      h.actor,
      { artifactId: source.artifactId, name: "Report.pdf", kind: "published", folderId: null,
        targetFileId: null, baseVersionId: null },
      h.storage,
      10000,
    );
    // The render is slow; another member trashes the file meanwhile.
    h.onPdfTool.mockImplementationOnce(async () => {
      await h.files.trash(h.actor, pdf.fileId);
    });
    const response = await h.app.inject(
      `${h.url}/files/${pdf.fileId}/versions/${pdf.version.versionId}/preview-pages/1`,
    );
    expect(h.pdfTools.calls).toHaveLength(1);
    expect(response.statusCode).toBe(404);
    expect(response.rawPayload.includes(fakePageImage(1))).toBe(false);
  });

  test("stores independent bytes, survives source deletion, and serves authenticated downloads", async () => {
    const h = await setup();
    const source = await h.source();
    const response = await h.app.inject({
      method: "POST",
      url: `${h.url}/files`,
      payload: {
        artifactId: source.artifactId,
        name: "Brief.txt",
        kind: "published",
      },
    });
    expect(response.statusCode).toBe(201);
    const saved: ProjectFile = response.json();
    const content = await h.files.content(
      h.actor,
      saved.fileId,
      saved.version.versionId,
    );
    expect(content.storageKey).not.toBe(source.storageKey);
    await h.artifacts.update(h.actor.tenantId, source.artifactId, {
      status: "deleted",
    });
    await h.storage.delete(source.storageKey);
    const download = await h.app.inject(
      `${h.url}/files/${saved.fileId}/versions/${saved.version.versionId}/content`,
    );
    expect(download.statusCode).toBe(200);
    expect(download.body).toBe("Original");
    expect(download.headers["cache-control"]).toBe("private, no-store");
    expect(download.headers["content-disposition"]).toContain("attachment;");
    expect(download.headers["x-content-type-options"]).toBe("nosniff");
    expect(JSON.stringify((await h.app.inject(h.url)).json())).not.toContain(
      "storageKey",
    );
  });
  test("isolates reads, writes, histories, downloads and PDF previews by current owner and tenant", async () => {
    const h = await setup(),
      saved = await h.add();
    for (const actor of [
      { ...h.actor, userId: await seedUser() },
      { ...h.actor, tenantId: await seedTenant() },
    ]) {
      h.setAuth({ ...actor, role: "member", isAdmin: false });
      expect((await h.app.inject(h.url)).statusCode).toBe(404);
      expect(
        (await h.app.inject(`${h.url}/files/${saved.fileId}/versions`))
          .statusCode,
      ).toBe(404);
      expect(
        (
          await h.app.inject(
            `${h.url}/files/${saved.fileId}/versions/${saved.version.versionId}/content`,
          )
        ).statusCode,
      ).toBe(404);
      expect(
        (
          await h.app.inject(
            `${h.url}/files/${saved.fileId}/versions/${saved.version.versionId}/preview-text`,
          )
        ).statusCode,
      ).toBe(404);
      await expect(h.files.trash(actor, saved.fileId)).rejects.toMatchObject({
        status: 404,
      });
      await expect(
        h.files.createFolder(actor, "No access", null),
      ).rejects.toMatchObject({ status: 404 });
    }
    const otherTenant = await seedTenant();
    for (const table of [
      "project_files",
      "project_file_versions",
      "project_folders",
    ]) {
      const rows = await withTenantScope(appPool(), otherTenant, (db) =>
        db.query(`SELECT * FROM ${table} WHERE project_id=$1`, [
          h.actor.projectId,
        ]),
      );
      expect(rows.rows).toEqual([]);
    }
  });
  test("concurrent stale promotions preserve the losing draft and immutable history", async () => {
    const h = await setup(),
      initial = await h.add();
    const first = await h.add({
      kind: "draft",
      target: initial,
      text: "First",
    });
    const second = await h.add({
      kind: "draft",
      target: initial,
      text: "Second",
    });
    const results = await Promise.allSettled([
      h.files.promote(h.actor, first.fileId),
      new ProjectFileStore(appPool(), h.app.log, disabledDraftPii).promote(
        h.actor,
        second.fileId,
      ),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.find((result) => result.status === "rejected"),
    ).toMatchObject({ reason: { code: "project_version_conflict" } });
    const library = await h.files.list(h.actor);
    expect(
      library.files.filter((entry) => entry.kind === "draft"),
    ).toHaveLength(1);
    const published = library.files.find(
      (entry) => entry.kind === "published",
    )!;
    expect(published.fileId).toBe(initial.fileId);
    expect(published.version.versionNumber).toBe(2);
    expect((await h.files.history(h.actor, initial.fileId)).versions).toHaveLength(2);
    await expect(
      withTenantScope(appPool(), h.actor.tenantId, (db) =>
        db.query(
          "UPDATE project_file_versions SET checksum_sha256='forged' WHERE file_id=$1",
          [initial.fileId],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    // The runtime has no UPDATE grant. The trigger must also protect history
    // if an operator has that privilege.
    await expect(
      withTenantScope(superuserPool(), h.actor.tenantId, (db) =>
        db.query(
          "UPDATE project_file_versions SET checksum_sha256='forged' WHERE file_id=$1",
          [initial.fileId],
        ),
      ),
    ).rejects.toThrow("immutable");
    const restored = await h.files.restoreVersion(
      h.actor,
      initial.fileId,
      initial.version.versionId,
      published.version.versionId,
    );
    expect(restored.version.versionNumber).toBe(3);
    expect(restored.version.checksumSha256).toBe(
      initial.version.checksumSha256,
    );
    expect(restored.version.restoredFromVersionId).toBe(
      initial.version.versionId,
    );
    expect((await h.files.history(h.actor, initial.fileId)).versions).toHaveLength(3);
    await expect(
      h.files.restoreVersion(
        h.actor,
        initial.fileId,
        initial.version.versionId,
        published.version.versionId,
      ),
    ).rejects.toMatchObject({ code: "project_version_conflict" });
  });
  test("publishes new drafts only on promotion and allows manual recovery of a conflicting update", async () => {
    const h = await setup(),
      initial = await h.add();
    const draft = await h.add({
      kind: "draft",
      target: initial,
      text: "Proposal",
    });
    expect(
      (await h.files.list(h.actor)).files.filter(
        (entry) => entry.kind === "published",
      ),
    ).toEqual([initial]);
    await h.files.saveDraftAsNew(
      h.actor,
      draft.fileId,
      "Alternative.txt",
      null,
    );
    const alternative = await h.files.promote(h.actor, draft.fileId);
    expect(alternative.fileId).toBe(draft.fileId);
    expect(alternative.name).toBe("Alternative.txt");
    expect(
      (await h.files.list(h.actor)).files.filter(
        (entry) => entry.kind === "published",
      ),
    ).toHaveLength(2);
  });
  test("folder operations and file moves preserve identity and reject occupied or nonempty paths", async () => {
    const h = await setup();
    const folder = await h.files.createFolder(h.actor, "Research", null);
    await expect(
      h.files.createFolder(h.actor, "research", null),
    ).rejects.toMatchObject({ code: "project_path_occupied" });
    const child = await h.files.createFolder(h.actor, "Notes", folder.folderId);
    await expect(
      h.files.removeFolder(h.actor, folder.folderId),
    ).rejects.toMatchObject({ code: "project_folder_not_empty" });
    const saved = await h.add({ folderId: child.folderId });
    await expect(
      h.files.removeFolder(h.actor, child.folderId),
    ).rejects.toMatchObject({ code: "project_folder_not_empty" });
    await h.files.renameFolder(h.actor, folder.folderId, "Reference");
    await h.files.relocate(h.actor, saved.fileId, "Renamed.txt", null);
    const moved = (await h.files.list(h.actor)).files[0];
    expect(moved.version).toEqual(saved.version);
    expect(moved.folderId).toBeNull();
    await h.files.removeFolder(h.actor, child.folderId);
    await h.files.removeFolder(h.actor, folder.folderId);
    await expect(h.add({ folderId: child.folderId })).rejects.toMatchObject({
      code: "project_folder_missing",
    });
    await expect(
      h.files.createFolder(h.actor, "Renamed.txt", null),
    ).rejects.toMatchObject({ code: "project_path_occupied" });
  });
  test("Trash retains bytes and history, rejects restore collisions, and expires after 30 days", async () => {
    const h = await setup(),
      saved = await h.add();
    await h.files.trash(h.actor, saved.fileId);
    await h.files.trash(h.actor, saved.fileId);
    expect((await h.files.list(h.actor)).files[0].trashedAt).toBeTruthy();
    await expect(
      h.files.content(h.actor, saved.fileId, saved.version.versionId),
    ).rejects.toMatchObject({ status: 404 });
    await h.add();
    await expect(
      h.files.restoreTrash(h.actor, saved.fileId, saved.name, null),
    ).rejects.toMatchObject({ code: "project_path_occupied" });
    await h.files.restoreTrash(h.actor, saved.fileId, "Recovered.txt", null);
    expect((await h.files.history(h.actor, saved.fileId)).versions).toHaveLength(1);
    await h.files.trash(h.actor, saved.fileId);
    await superuserPool().query(
      "UPDATE project_files SET trashed_at=NOW()-INTERVAL '31 days' WHERE file_id=$1",
      [saved.fileId],
    );
    await expect(
      h.files.restoreTrash(h.actor, saved.fileId, "Recovered.txt", null),
    ).rejects.toMatchObject({ code: "project_trash_expired" });
    const removed = await h.files.cleanupExpired(h.storage);
    expect(removed.deletedFiles).toBeGreaterThanOrEqual(1);
    expect((await superuserPool().query("SELECT 1 FROM project_files WHERE file_id=$1", [saved.fileId])).rowCount).toBe(0);

  });
  test("permanent deletion removes the selected file and its history and preserves its drafts", async () => {
    const h = await setup();
    const target = await h.add();
    const promoted = await h.add({ kind: "draft", target, text: "Second version" });
    await h.files.promote(h.actor, promoted.fileId);
    const draft = await h.add({ kind: "draft", target, text: "Another proposal" });
    const before = await storedFiles(h.actor);
    const [originalKey] = before.keys(target.fileId).filter(key => !before.keys(promoted.fileId).includes(key));
    expect(before.keys(target.fileId)).toHaveLength(2);
    const remove = (fileId: string) => h.app.inject({ method: "DELETE", url: `${h.url}/trash/${fileId}` });

    await h.files.trash(h.actor, target.fileId);
    const editor = await seedUser();
    await seedMembership(h.actor.tenantId, editor);
    await new ProjectMemberStore(appPool()).setMember(h.actor, editor, "editor");
    h.setAuth({ ...h.actor, userId: editor, role: "member", isAdmin: false });
    expect((await remove(target.fileId)).statusCode).toBe(204);
    const after = await storedFiles(h.actor);
    expect(after.rows.has(target.fileId)).toBe(false);
    expect(after.keys(target.fileId)).toEqual([]);
    expect(after.rows.get(draft.fileId)).toMatchObject({ kind: "draft", target_file_id: null, base_version_id: null });
    const queued = await queuedProjectObjects(h.actor);
    expect(queued.map(row => row.storageKey)).toEqual([originalKey]);
    expect(await collectArtifactObject(maintenancePool(), h.storage, queued[0]!)).toBe("deleted");
    await expect(h.storage.openReadStream(originalKey!)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await queuedProjectObjects(h.actor)).toEqual([]);
    expect(await readText((await h.storage.openReadStream(after.keys(promoted.fileId)[0]!)).stream)).toBe("Second version");
    expect(await readText((await h.storage.openReadStream(after.keys(draft.fileId)[0]!)).stream)).toBe("Another proposal");
    const repeated = await remove(target.fileId);
    expect(repeated.statusCode).toBe(404);
    expect(repeated.json().error).toBe("project_file_not_found");
    const audits = await superuserPool().query(
      `SELECT user_id, payload FROM audit_events WHERE tenant_id=$1 AND event_type='project_file_permanently_deleted'
       AND payload->>'projectId'=$2`,
      [h.actor.tenantId, h.actor.projectId],
    );
    expect(audits.rows).toEqual([{ user_id: editor, payload: {
      projectId: h.actor.projectId, fileId: target.fileId, name: target.name, kind: "published",
      versionCount: 2, detachedFileIds: expect.arrayContaining([draft.fileId, promoted.fileId]),
    } }]);
    expect(audits.rows[0]!.payload.detachedFileIds).toHaveLength(2);
    await h.files.trash(h.actor, draft.fileId);
    expect((await remove(draft.fileId)).statusCode).toBe(204);
    expect((await storedFiles(h.actor)).rows.has(draft.fileId)).toBe(false);
  });

  test("permanent deletion keeps an object used by another tenant's chat artifact", async () => {
    const h = await setup();
    const draft = await h.add({ kind: "draft", text: "Shared content" });
    const { storageKey } = await h.files.content(h.actor, draft.fileId, draft.version.versionId);
    const other = await seedTenantGraph();
    await superuserPool().query("UPDATE artifacts SET storage_key=$3 WHERE tenant_id=$1 AND artifact_id=$2",
      [other.tenantId, other.artifactId, storageKey]);
    await h.files.trash(h.actor, draft.fileId);
    await h.files.permanentlyDelete(h.actor, draft.fileId);
    const queued = await queuedProjectObjects(h.actor);
    expect(queued.map(row => row.storageKey)).toEqual([storageKey]);
    expect(await collectArtifactObject(maintenancePool(), h.storage, queued[0]!)).toBe("retained");
    expect(await readText((await h.storage.openReadStream(storageKey)).stream)).toBe("Shared content");
    expect(await queuedProjectObjects(h.actor)).toEqual([]);
  });

  test("the route and the database refuse permanent deletion of a promoted row in Trash", async () => {
    const h = await setup();
    const target = await h.add();
    const draft = await h.add({ kind: "draft", target });
    await h.files.promote(h.actor, draft.fileId);
    const params = [h.actor.tenantId, h.actor.projectId, draft.fileId];
    const promoted = await superuserPool().query(
      `UPDATE project_files SET trashed_at=NOW()
       WHERE tenant_id=$1 AND project_id=$2 AND file_id=$3 AND kind='promoted'`, params,
    );
    expect(promoted.rowCount).toBe(1);
    const response = await h.app.inject({ method: "DELETE", url: `${h.url}/trash/${draft.fileId}` });
    expect(response.statusCode).toBe(404);
    expect(response.json().error).toBe("project_file_not_found");
    const direct = await withTenantScope(appPool(), h.actor.tenantId, db => db.query(
      "DELETE FROM project_files WHERE tenant_id=$1 AND project_id=$2 AND file_id=$3", params,
    ));
    expect(direct.rowCount).toBe(0);
    expect((await storedFiles(h.actor)).rows.get(draft.fileId)).toMatchObject({ kind: "promoted" });
  });

  test("permanent deletion requires a trashed file and edit access to its active project", async () => {
    const h = await setup();
    const file = await h.add();
    const remove = () => h.app.inject({ method: "DELETE", url: `${h.url}/trash/${file.fileId}` });
    const live = await remove();
    expect(live.statusCode).toBe(409);
    expect(live.json().error).toBe("project_file_not_trashed");
    const liveDelete = await withTenantScope(appPool(), h.actor.tenantId, db => db.query(
      "DELETE FROM project_files WHERE tenant_id=$1 AND project_id=$2 AND file_id=$3",
      [h.actor.tenantId, h.actor.projectId, file.fileId],
    ));
    expect(liveDelete.rowCount).toBe(0);
    await h.files.trash(h.actor, file.fileId);
    const auth = { ...h.actor, role: "member" as const, isAdmin: false };
    h.setAuth({ ...auth, tenantId: await seedTenant() });
    const foreign = await remove();
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json().error).toBe("project_not_found");
    const viewer = await seedUser();
    await seedMembership(h.actor.tenantId, viewer);
    await new ProjectMemberStore(appPool()).setMember(h.actor, viewer, "viewer");
    h.setAuth({ ...auth, userId: viewer });
    const forbidden = await remove();
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json().error).toBe("project_role_required");
    h.setAuth(auth);
    await h.projects.setArchived(h.actor.tenantId, h.actor.userId, h.actor.projectId, true);
    const archived = await remove();
    expect(archived.statusCode).toBe(409);
    expect(archived.json().error).toBe("project_archived");
    expect((await storedFiles(h.actor)).rows.get(file.fileId)).toMatchObject({ trashed_at: expect.any(Date) });
  });

  test("retention removes an expired update target but keeps its unexpired drafts as new-file drafts", async () => {
    const h = await setup();
    const target = await h.add({ text: "Original" });
    await h.projects.setAgentFileMode(h.actor.tenantId, h.actor.userId, h.actor.projectId, "read-write");
    const agentWrite = (text: string) =>
      h.files.createAgentDraftFromContent({
        actor: h.actor,
        name: target.name,
        folderId: target.folderId,
        targetFileId: target.fileId,
        baseVersionId: target.version.versionId,
        mimeType: "text/plain",
        content: new TextEncoder().encode(text),
        storage: h.storage,
        maxBytes: 10_000,
        createdByType: "agent",
      });
    const live = await agentWrite("Live one");
    const liveLatest = await agentWrite("Live two");
    const freshTrash = await h.add({ kind: "draft", target, text: "Fresh trash" });
    await h.files.trash(h.actor, freshTrash.fileId);
    const expiredDraft = await h.add({ kind: "draft", target, text: "Expired draft" });
    await h.files.trash(h.actor, expiredDraft.fileId);
    // Promotion gives the target a version that shares the promoted row's object.
    const promotedDraft = await h.add({ kind: "draft", target, text: "Promoted" });
    await h.files.promote(h.actor, promotedDraft.fileId);
    await h.files.trash(h.actor, target.fileId);
    await expireTrash(h.actor, [target.fileId, expiredDraft.fileId]);

    const before = await storedFiles(h.actor);
    const liveHistory = (await h.files.history(h.actor, live.fileId)).versions;
    expect(liveHistory).toHaveLength(2);
    const removedKeys = [target.fileId, expiredDraft.fileId, promotedDraft.fileId].flatMap(before.keys);
    const keptKeys = [live.fileId, freshTrash.fileId].flatMap(before.keys);
    const deleteObject = vi.spyOn(h.storage, "delete");

    // Large batch: rows that other tests left behind must not crowd these out.
    await h.files.cleanupExpired(h.storage, 10_000);

    const after = await storedFiles(h.actor);
    expect([...after.rows.keys()].sort()).toEqual([live.fileId, freshTrash.fileId].sort());
    expect(after.rows.get(live.fileId)).toMatchObject({
      kind: "draft",
      target_file_id: null,
      base_version_id: null,
      trashed_at: null,
    });
    // A dependent in Trash keeps its own 30-day window.
    expect(after.rows.get(freshTrash.fileId)).toMatchObject({
      kind: "draft",
      target_file_id: null,
      base_version_id: null,
      trashed_at: before.rows.get(freshTrash.fileId)!.trashed_at,
    });
    expect((await h.files.history(h.actor, live.fileId)).versions).toEqual(liveHistory);
    const deletedKeys = deleteObject.mock.calls.map(([key]) => key);
    expect(deletedKeys).toEqual(expect.arrayContaining(removedKeys));
    for (const key of keptKeys) expect(deletedKeys).not.toContain(key);
    const audits = await retentionAudits(h.actor);
    expect(audits).toHaveLength(1);
    expect([...audits[0]!.fileIds].sort())
      .toEqual([target.fileId, expiredDraft.fileId, promotedDraft.fileId].sort());
    expect([...(audits[0]!.detachedFileIds ?? [])].sort()).toEqual([live.fileId, freshTrash.fileId].sort());

    for (const version of liveHistory) {
      const download = await h.app.inject(
        `${h.url}/files/${live.fileId}/versions/${version.versionId}/content`,
      );
      expect(download.statusCode).toBe(200);
      expect(download.body).toBe(version.versionNumber === 2 ? "Live two" : "Live one");
    }
    // The target's name is free again, so the draft can take it as a new file.
    await h.files.saveDraftAsNew(h.actor, live.fileId, target.name, target.folderId);
    expect(await h.files.promote(h.actor, live.fileId)).toMatchObject({
      fileId: live.fileId,
      kind: "published",
      name: target.name,
      targetFileId: null,
      version: { versionId: liveLatest.version.versionId },
    });
    await h.files.restoreTrash(h.actor, freshTrash.fileId, "Fresh.txt", null);
    expect((await h.files.list(h.actor)).files.find((entry) => entry.fileId === freshTrash.fileId))
      .toMatchObject({ kind: "draft", targetFileId: null, baseVersionId: null, trashedAt: null });
  });
  test("retention detaches drafts only in the expired target's project and keeps shared objects", async () => {
    const h = await setup();
    const target = await h.add({ text: "Original" });
    const draft = await h.add({ kind: "draft", target, text: "Proposal" });
    await h.files.trash(h.actor, target.fileId);
    await expireTrash(h.actor, [target.fileId]);
    const [targetKey] = (await storedFiles(h.actor)).keys(target.fileId);

    // Another project in this tenant and a project in another tenant hold rows
    // with the same file ids, a live target and an update draft for it. They
    // also reference the expiring target's object.
    const otherTenant = await seedTenant();
    const otherUser = await seedUser();
    await seedMembership(otherTenant, otherUser);
    const others: ProjectRef[] = [
      { tenantId: h.actor.tenantId, projectId: (await h.projects.create(h.actor.tenantId, h.actor.userId, "Other")).projectId },
      { tenantId: otherTenant, projectId: (await h.projects.create(otherTenant, otherUser, "Other tenant")).projectId },
    ];
    for (const other of others) {
      const client = await superuserPool().connect();
      try {
        await client.query("BEGIN");
        for (const [fileId, kind, targetFileId, baseVersionId] of [
          [target.fileId, "published", null, null],
          [draft.fileId, "draft", target.fileId, target.version.versionId],
        ] as const) {
          const versionId = fileId === target.fileId ? target.version.versionId : draft.version.versionId;
          await client.query(
            `INSERT INTO project_files (tenant_id,project_id,file_id,name,kind,current_version_id,target_file_id,base_version_id,created_by)
             VALUES ($1,$2,$3,'Brief.txt',$4,$5,$6,$7,$8)`,
            [other.tenantId, other.projectId, fileId, kind, versionId, targetFileId, baseVersionId, h.actor.userId],
          );
          await client.query(
            `INSERT INTO project_file_versions (tenant_id,project_id,file_id,version_id,version_number,storage_backend,storage_key,mime_type,file_size_bytes,checksum_sha256,created_by)
             VALUES ($1,$2,$3,$4,1,'local',$5,'text/plain',8,'checksum',$6)`,
            [other.tenantId, other.projectId, fileId, versionId, targetKey, h.actor.userId],
          );
        }
        await client.query("COMMIT");
      } finally {
        client.release();
      }
    }
    const deleteObject = vi.spyOn(h.storage, "delete");

    await h.files.cleanupExpired(h.storage, 10_000);

    expect((await storedFiles(h.actor)).rows.get(draft.fileId)).toMatchObject({
      target_file_id: null,
      base_version_id: null,
    });
    for (const other of others) {
      const stored = await storedFiles(other);
      expect(stored.rows.get(target.fileId)).toMatchObject({ kind: "published", trashed_at: null });
      expect(stored.rows.get(draft.fileId)).toMatchObject({
        kind: "draft",
        target_file_id: target.fileId,
        base_version_id: target.version.versionId,
      });
      expect(await retentionAudits(other)).toEqual([]);
    }
    expect(deleteObject).not.toHaveBeenCalledWith(targetKey);
    const gc = await superuserPool().query(
      "SELECT 1 FROM project_file_storage_gc WHERE storage_key=$1",
      [targetKey],
    );
    expect(gc.rowCount).toBe(0);
  });
  test("retention waits for a concurrent change to a dependent draft and keeps it", async () => {
    const h = await setup();
    const target = await h.add();
    const draft = await h.add({ kind: "draft", target, text: "Proposal" });
    await h.files.trash(h.actor, target.fileId);
    await expireTrash(h.actor, [target.fileId]);

    // A user moves the draft to Trash in a transaction that is still open.
    const user = await appPool().connect();
    let cleanup: ReturnType<ProjectFileStore["cleanupExpired"]> | undefined;
    try {
      await user.query("BEGIN");
      await user.query("SELECT set_config('app.current_tenant_id', $1, true)", [h.actor.tenantId]);
      await user.query(
        "UPDATE project_files SET trashed_at=NOW(), updated_at=NOW() WHERE tenant_id=$1 AND project_id=$2 AND file_id=$3",
        [h.actor.tenantId, h.actor.projectId, draft.fileId],
      );
      cleanup = h.files.cleanupExpired(h.storage, 10_000);
      await vi.waitFor(async () => {
        const waiting = await superuserPool().query(
          "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
        );
        expect(waiting.rowCount).toBeGreaterThan(0);
      }, { timeout: 5_000 });
      await user.query("COMMIT");
    } catch (error) {
      await user.query("ROLLBACK");
      throw error;
    } finally {
      user.release();
    }
    await cleanup;

    const stored = await storedFiles(h.actor);
    expect([...stored.rows.keys()]).toEqual([draft.fileId]);
    expect(stored.rows.get(draft.fileId)).toMatchObject({
      target_file_id: null,
      base_version_id: null,
      trashed_at: expect.any(Date),
    });
    await h.files.restoreTrash(h.actor, draft.fileId, draft.name, null);
  });
  test("missing destinations require an explicit replacement when restoring a trashed draft", async () => {
    const h = await setup();
    const folder = await h.files.createFolder(h.actor, "Work", null);
    const draft = await h.add({ kind: "draft", folderId: folder.folderId });
    await h.files.trash(h.actor, draft.fileId);
    await h.files.removeFolder(h.actor, folder.folderId);
    await expect(
      h.files.restoreTrash(h.actor, draft.fileId, draft.name, folder.folderId),
    ).rejects.toMatchObject({ code: "project_folder_missing" });
    await h.files.restoreTrash(h.actor, draft.fileId, draft.name, null);
    expect((await h.files.promote(h.actor, draft.fileId)).kind).toBe(
      "published",
    );
  });
  test("archived projects remain readable but reject all file mutations", async () => {
    const h = await setup(),
      saved = await h.add(),
      draft = await h.add({ kind: "draft" });
    await h.projects.setArchived(
      h.actor.tenantId,
      h.actor.userId,
      h.actor.projectId,
      true,
    );
    expect((await h.files.list(h.actor)).files).toHaveLength(2);
    expect(
      (await h.files.content(h.actor, saved.fileId, saved.version.versionId))
        .fileId,
    ).toBe(saved.fileId);
    for (const operation of [
      () => h.files.promote(h.actor, draft.fileId),
      () => h.files.trash(h.actor, saved.fileId),
      () => h.files.relocate(h.actor, saved.fileId, "Other", null),
      () => h.files.createFolder(h.actor, "No", null),
      () =>
        h.files.restoreVersion(
          h.actor,
          saved.fileId,
          saved.version.versionId,
          saved.version.versionId,
        ),
    ]) {
      await expect(operation()).rejects.toMatchObject({
        code: "project_archived",
      });
    }
  });
  test("imports a source file only when the shared eligibility rule allows it, for every status and PII status", async () => {
    // The library import uses the same rule as chat context and downloads
    // (artifactPiiEligibleSql). A failed or unknown verdict fails closed.
    const h = await setup();
    const statuses: ArtifactRecord["status"][] = ["pending", "processing", "ready", "failed"];
    const verdicts = [undefined, "pending", "scanning", "scanned", "blocked", "transformed", "failed", "quarantined"];
    let index = 0;
    for (const status of statuses) {
      for (const verdict of verdicts) {
        const source = await h.source();
        const detail = verdict ? { pii: { status: verdict } } : {};
        await superuserPool().query(
          "UPDATE artifacts SET status = $3, detail_json = $4::jsonb WHERE tenant_id = $1 AND artifact_id = $2",
          [h.actor.tenantId, source.artifactId, status, JSON.stringify(detail)],
        );
        const outcome = await h.files.createFromArtifact(h.actor, {
          artifactId: source.artifactId,
          name: `Pair-${index++}.txt`,
          kind: "published",
          folderId: null,
          targetFileId: null,
          baseVersionId: null,
        }, h.storage, 10000).then(() => "imported", (error: { code?: string }) => error.code);
        expect(outcome, `${status} / ${verdict ?? "no verdict"}`).toBe(
          isArtifactPiiEligible({ status, detail: detail as ArtifactRecord["detail"] })
            ? "imported"
            : "project_source_unavailable",
        );
      }
    }
  });
  test("rejects unavailable and oversized source files", async () => {
    const h = await setup();
    for (const status of ["pending", "failed", "deleted"] as const) {
      const source = await h.source();
      await h.artifacts.update(h.actor.tenantId, source.artifactId, { status });
      const response = await h.app.inject({
        method: "POST",
        url: `${h.url}/files`,
        payload: {
          artifactId: source.artifactId,
          name: "No.txt",
          kind: "published",
        },
      });
      expect(response.statusCode).toBe(404);
    }
    const blocked = await h.source();
    await h.artifacts.setPiiDetail(h.actor.tenantId, blocked.artifactId, {
      status: "blocked",
    });
    const input = {
      artifactId: blocked.artifactId,
      name: "No.txt",
      kind: "draft" as const,
      folderId: null,
      targetFileId: null,
      baseVersionId: null,
    };
    await expect(
      h.files.createFromArtifact(h.actor, input, h.storage, 100),
    ).rejects.toMatchObject({ code: "project_source_unavailable" });
    const huge = await h.source("a".repeat(101));
    await expect(
      h.files.createFromArtifact(
        h.actor,
        { ...input, artifactId: huge.artifactId },
        h.storage,
        100,
      ),
    ).rejects.toMatchObject({ status: 413 });
    expect((await h.files.list(h.actor)).files).toHaveLength(0);
  });
  test("published discovery excludes drafts and Trash, and moved targets require a destination review", async () => {
    const h = await setup();
    const initial = await h.add();
    const draft = await h.add({ kind: "draft", target: initial });
    const removed = await h.add({ name: "Removed.txt" });
    await h.files.trash(h.actor, removed.fileId);
    expect(
      (await h.files.listPublished(h.actor)).map((file) => file.fileId),
    ).toEqual([initial.fileId]);
    const folder = await h.files.createFolder(h.actor, "Moved", null);
    await h.files.relocate(
      h.actor,
      initial.fileId,
      initial.name,
      folder.folderId,
    );
    await expect(h.files.promote(h.actor, draft.fileId)).rejects.toMatchObject({
      code: "project_destination_changed",
    });
    await h.files.relocate(
      h.actor,
      draft.fileId,
      initial.name,
      folder.folderId,
    );
    expect(
      (await h.files.promote(h.actor, draft.fileId)).version.versionNumber,
    ).toBe(2);
  });

  test("captures stable agent snapshots, audits reads, and enforces agent file modes", async () => {
    const h = await setup();
    const published = await h.add({ text: "Original" });
    const pendingUpdate = await h.add({
      kind: "draft",
      target: published,
      text: "Proposed update",
    });
    const defaultSnapshot = await h.files.captureRuntimeSnapshot(h.actor);
    expect(defaultSnapshot.files.map((entry) => entry.fileId)).toEqual([
      published.fileId,
    ]);
    const selectedSnapshot = await h.files.captureRuntimeSnapshot(h.actor, [
      pendingUpdate.fileId,
    ]);
    expect(selectedSnapshot.files.map((entry) => entry.fileId)).toContain(
      pendingUpdate.fileId,
    );

    const current = await h.files.promote(h.actor, pendingUpdate.fileId);
    const postPromotionSelection = await h.files.captureRuntimeSnapshot(h.actor, [
      pendingUpdate.fileId,
    ]);
    expect(postPromotionSelection.files.map((entry) => entry.fileId)).toEqual([
      published.fileId,
    ]);
    const historical = await h.files.readRuntimeSnapshotFile({
      actor: h.actor,
      snapshot: defaultSnapshot,
      fileId: published.fileId,
      sessionId: h.project.referenceSessionId,
      messageId: null,
      storage: h.storage,
    });
    const chunks: Buffer[] = [];
    for await (const chunk of historical.stream.stream)
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString()).toBe("Original");
    expect(historical.versionId).toBe(published.version.versionId);
    expect(current.version.versionId).not.toBe(historical.versionId);
    const reads = await withTenantScope(appPool(), h.actor.tenantId, (db) =>
      db.query(
        `SELECT payload FROM audit_events
         WHERE tenant_id=$1 AND event_type='project_file_read' AND payload->>'fileId'=$2`,
        [h.actor.tenantId, published.fileId],
      ),
    );
    expect(reads.rows).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          projectId: h.actor.projectId,
          versionId: published.version.versionId,
        }),
      }),
    ]);

    const content = new TextEncoder().encode("agent draft");
    await expect(
      h.files.createAgentDraftFromContent({
        actor: h.actor,
        name: "Empty.txt",
        folderId: null,
        targetFileId: null,
        baseVersionId: null,
        mimeType: "text/plain",
        content: new Uint8Array(),
        storage: h.storage,
        maxBytes: 10000,
      }),
    ).rejects.toMatchObject({ code: "project_file_empty", status: 400 });

    await expect(
      h.files.createAgentDraftFromContent({
        actor: h.actor,
        name: "Agent.txt",
        folderId: null,
        targetFileId: null,
        baseVersionId: null,
        mimeType: "text/plain",
        content,
        storage: h.storage,
        maxBytes: 10000,
      }),
    ).rejects.toMatchObject({ code: "project_agent_read_only" });

    await h.projects.setAgentFileMode(
      h.actor.tenantId,
      h.actor.userId,
      h.actor.projectId,
      "create-only",
    );
    const created = await h.files.createAgentDraftFromContent({
      actor: h.actor,
      name: "Agent.txt",
      folderId: null,
      targetFileId: null,
      baseVersionId: null,
      mimeType: "text/plain",
      content,
      storage: h.storage,
      maxBytes: 10000,
    });
    expect(created.kind).toBe("draft");
    await expect(
      h.files.createAgentDraftFromContent({
        actor: h.actor,
        name: current.name,
        folderId: current.folderId,
        targetFileId: current.fileId,
        baseVersionId: current.version.versionId,
        mimeType: current.version.mimeType,
        content,
        storage: h.storage,
        maxBytes: 10000,
      }),
    ).rejects.toMatchObject({ code: "project_agent_create_only" });

    await h.projects.setAgentFileMode(
      h.actor.tenantId,
      h.actor.userId,
      h.actor.projectId,
      "read-write",
    );
    const replacement = await h.files.createAgentDraftFromContent({
      actor: h.actor,
      name: current.name,
      folderId: current.folderId,
      targetFileId: current.fileId,
      baseVersionId: current.version.versionId,
      mimeType: current.version.mimeType,
      content,
      storage: h.storage,
      maxBytes: 10000,
    });
    expect(replacement.targetFileId).toBe(current.fileId);
    expect(replacement.baseVersionId).toBe(current.version.versionId);
  });

  test("reconciles a text conflict against the latest version without changing the original draft", async () => {
    const h = await setup();
    const published = await h.add({ text: "Original" });
    const originalDraft = await h.add({ kind: "draft", target: published, text: "Proposed" });
    const latestDraft = await h.add({ kind: "draft", target: published, text: "Latest" });
    const latest = await h.files.promote(h.actor, latestDraft.fileId);

    const conflict = await h.files.readConflictContext({
      actor: h.actor,
      draftId: originalDraft.fileId,
      sessionId: h.project.referenceSessionId,
      messageId: "conflict-message",
      storage: h.storage,
    });
    expect(conflict).toMatchObject({
      baseContent: "Original",
      latestContent: "Latest",
      proposedContent: "Proposed",
      baseVersionId: published.version.versionId,
      latestVersionId: latest.version.versionId,
    });

    await h.projects.setAgentFileMode(
      h.actor.tenantId,
      h.actor.userId,
      h.actor.projectId,
      "read-write",
    );

    const reconciled = await h.files.createAgentDraftFromContent({
      actor: h.actor,
      name: conflict.name,
      folderId: conflict.folderId,
      targetFileId: conflict.targetFileId,
      baseVersionId: conflict.latestVersionId,
      mimeType: conflict.mimeType,
      content: new TextEncoder().encode("Latest plus proposed"),
      storage: h.storage,
      maxBytes: 10_000,
      createdByType: "agent",
    });
    expect(reconciled.targetFileId).toBe(published.fileId);
    expect(reconciled.baseVersionId).toBe(latest.version.versionId);
    expect(reconciled.fileId).not.toBe(originalDraft.fileId);
    expect((await h.files.list(h.actor)).files.find((file) => file.fileId === originalDraft.fileId)?.version.versionId)
      .toBe(originalDraft.version.versionId);
  });

  test("agent update writes skip a trashed draft and keep iterating the live draft", async () => {
    const h = await setup();
    const published = await h.add({ text: "Original" });
    await h.projects.setAgentFileMode(h.actor.tenantId, h.actor.userId, h.actor.projectId, "read-write");
    const write = (text: string, actor = h.actor) =>
      h.files.createAgentDraftFromContent({
        actor,
        name: published.name,
        folderId: published.folderId,
        targetFileId: published.fileId,
        baseVersionId: published.version.versionId,
        mimeType: "text/plain",
        content: new TextEncoder().encode(text),
        storage: h.storage,
        maxBytes: 10_000,
        createdByType: "agent",
      });

    const trashed = await write("First");
    const trashedLatest = await write("Second");
    expect(trashedLatest).toMatchObject({ fileId: trashed.fileId, version: { versionNumber: 2 } });
    await h.files.trash(h.actor, trashed.fileId);

    const live = await write("Third");
    expect(live.fileId).not.toBe(trashed.fileId);
    expect(live).toMatchObject({ kind: "draft", trashedAt: null, version: { versionNumber: 1 } });
    expect(await write("Fourth")).toMatchObject({ fileId: live.fileId, version: { versionNumber: 2 } });
    expect((await h.files.list(h.actor)).files.find((file) => file.fileId === trashed.fileId)).toMatchObject({
      trashedAt: expect.any(String),
      version: { versionId: trashedLatest.version.versionId },
    });

    // The reuse lookup relies on the target check to stay in one project.
    const other = await h.projects.create(h.actor.tenantId, h.actor.userId, "Other");
    await h.projects.setAgentFileMode(h.actor.tenantId, h.actor.userId, other.projectId, "read-write");
    await expect(write("Cross-project", { ...h.actor, projectId: other.projectId }))
      .rejects.toMatchObject({ code: "project_file_not_found", status: 404 });

    const promoted = await h.files.promote(h.actor, live.fileId);
    expect(promoted).toMatchObject({ fileId: published.fileId, version: { versionNumber: 2 } });
    const download = await h.app.inject(
      `${h.url}/files/${promoted.fileId}/versions/${promoted.version.versionId}/content`,
    );
    expect(download.body).toBe("Fourth");
  });

  test("agent drafts follow the tenant's upload PII policy through the store that the routes use", async () => {
    const h = await setup();
    await h.projects.setAgentFileMode(h.actor.tenantId, h.actor.userId, h.actor.projectId, "read-write");
    const put = vi.spyOn(h.storage, "put");
    const write = (name: string, text: string) =>
      h.files.createAgentDraftFromContent({
        actor: h.actor,
        name,
        folderId: null,
        targetFileId: null,
        baseVersionId: null,
        mimeType: "text/plain",
        content: new TextEncoder().encode(text),
        storage: h.storage,
        maxBytes: 10_000,
        createdByType: "agent",
      });

    // The default policy is off: the service allows the draft.
    expect(await write("Off.txt", "Contact jane.doe@example.com")).toMatchObject({ kind: "draft" });

    // Block mode without the uploads scope still allows it.
    await h.settings.setPiiProtection(h.actor.tenantId, {
      ...DEFAULT_PII_PROTECTION,
      enabled: true,
      mode: "block",
      scopes: { ...DEFAULT_PII_PROTECTION.scopes, uploads: false },
    }, PII_SAVE_ALLOWED);
    expect(await write("Out of scope.txt", "Contact jane.doe@example.com")).toMatchObject({ kind: "draft" });

    await h.settings.setPiiProtection(h.actor.tenantId, {
      ...DEFAULT_PII_PROTECTION,
      enabled: true,
      mode: "block",
      scopes: { ...DEFAULT_PII_PROTECTION.scopes, uploads: true },
    }, PII_SAVE_ALLOWED);
    put.mockClear();
    await expect(write("Blocked.txt", "Contact jane.doe@example.com"))
      .rejects.toMatchObject({ code: "pii_block", status: 422 });
    expect(put).not.toHaveBeenCalled();
    expect(await write("Clean.txt", "Quarterly totals")).toMatchObject({ kind: "draft" });

    // The library route reads through the same store.
    const list = vi.spyOn(h.files, "list");
    const library = await h.app.inject(h.url);
    expect(library.statusCode).toBe(200);
    expect(list).toHaveBeenCalledOnce();
    expect(library.json().files.map((file: ProjectFile) => file.name).sort())
      .toEqual(["Clean.txt", "Off.txt", "Out of scope.txt"]);
  });

  test("agent drafts enforce the MIME allow-list and PII blocking gate", async () => {
    const h = await setup();
    const put = vi.spyOn(h.storage, "put");
    const evaluateArtifact = vi.fn().mockResolvedValue({
      action: "block",
      findings: [],
      blockReason: "email",
      providerType: null,
      providerModel: null
    });
    const files = new ProjectFileStore(appPool(), h.app.log, { evaluateArtifact });
    const input = {
      actor: h.actor,
      name: "Agent.txt",
      folderId: null,
      targetFileId: null,
      baseVersionId: null,
      content: new TextEncoder().encode("secret@example.com"),
      storage: h.storage,
      maxBytes: 10000
    };

    await expect(files.createAgentDraftFromContent({
      ...input,
      mimeType: "application/octet-stream"
    })).rejects.toMatchObject({ code: "unsupported_media_type", status: 415 });
    expect(evaluateArtifact).not.toHaveBeenCalled();

    await h.projects.setAgentFileMode(
      h.actor.tenantId,
      h.actor.userId,
      h.actor.projectId,
      "read-write",
    );
    await expect(files.createAgentDraftFromContent({
      ...input,
      mimeType: "text/plain"
    })).rejects.toMatchObject({ code: "pii_block", status: 422 });
    expect(evaluateArtifact).toHaveBeenCalledOnce();
    expect(put).not.toHaveBeenCalled();
    expect((await h.files.list(h.actor)).files).toEqual([]);
    const rows = await superuserPool().query(
      "SELECT file_id FROM project_files WHERE tenant_id = $1 AND project_id = $2",
      [h.actor.tenantId, h.actor.projectId]
    );
    expect(rows.rows).toEqual([]);
  });

  test("PDF preview uses the existing text extractor and version identity", async () => {
    const h = await setup(),
      source = await h.source("%PDF", "application/pdf");
    const response = await h.app.inject({
      method: "POST",
      url: `${h.url}/files`,
      payload: {
        artifactId: source.artifactId,
        name: "Brief.pdf",
        kind: "published",
      },
    });
    const saved = response.json();
    expect(
      (
        await h.app.inject(
          `${h.url}/files/${saved.fileId}/versions/${saved.version.versionId}/preview-text`,
        )
      ).json(),
    ).toEqual({ text: "Extracted PDF" });
  });
});
