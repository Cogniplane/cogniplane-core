import Fastify from "fastify";
import { describe, expect, onTestFinished, test, vi } from "vitest";

import { registerProjectFileRoutes } from "./project-files.js";
import { ProjectAccessError } from "../services/project-access.js";
import { ProjectFileError } from "../services/project-file-store.js";
import { FakePool } from "../test-helpers/fake-pool.js";

// The store SQL is covered by integration/project-files.integration.test.ts.
// These tests cover what each route validates and passes to the store.
const projectId = "0196f7ca-8d4b-7a70-9f3f-111111111111";
const fileId = "0196f7ca-8d4b-7a70-9f3f-222222222222";
const versionId = "0196f7ca-8d4b-7a70-9f3f-333333333333";
const folderId = "0196f7ca-8d4b-7a70-9f3f-444444444444";
const artifactId = "0196f7ca-8d4b-7a70-9f3f-555555555555";
const NOW = "2026-01-02T03:04:05.000Z";
const auth = { userId: "user-1", tenantId: "tenant-A", isAdmin: false, role: "member" } as const;
const LIBRARY = `/projects/${projectId}/library`;
const FILE = `${LIBRARY}/files/${fileId}`;
const FOLDER = `${LIBRARY}/folders/${folderId}`;

const version = {
  versionId, fileId, versionNumber: 1, mimeType: "text/plain", fileSizeBytes: 4,
  checksumSha256: "a".repeat(64), createdBy: "user-1", createdAt: NOW, restoredFromVersionId: null
};
const file = {
  fileId, folderId: null, name: "notes.txt", kind: "published", targetFileId: null, baseVersionId: null,
  createdByType: "user", trashedAt: null, updatedAt: NOW, version
};
const folder = { folderId, parentId: null, name: "Docs", deletedAt: null };
const pickerEntry = { fileId, name: "notes.txt", kind: "published", folderId: null, folderPath: "", versionId, versionNumber: 1 };

async function setup(projectFiles: Record<string, unknown>, limited: { retryAfterMs: number } | null = null) {
  const app = Fastify();
  onTestFinished(() => app.close());
  const artifactStorage = {};
  const consumeRateLimit = vi.fn(async () => limited && { error: "rate_limited", message: "Wait.", ...limited });
  app.decorate("db", new FakePool().asPool());
  app.decorate("config", { ARTIFACT_MAX_UPLOAD_BYTES: 1000 } as never);
  app.addHook("preHandler", async (request) => {
    request.auth = auth;
  });
  await registerProjectFileRoutes(app, {
    artifactStorage, artifactProcessor: {}, limits: { consumeRateLimit }, projectFiles
  } as never);
  return { app, artifactStorage, consumeRateLimit };
}

const create = { artifactId, name: "notes.txt", kind: "published" };
const location = { name: "moved.txt", folderId };

type Case = {
  name: string; method: "GET" | "POST" | "PUT" | "DELETE"; url: string; body?: object; badBody?: object; badQuery?: string;
  store: string; result?: unknown; args: unknown[]; status: number; response?: unknown;
};
const cases: Case[] = [
  { name: "a page of files", method: "GET", url: `${LIBRARY}/files?section=trash&limit=2`, badQuery: `${LIBRARY}/files?section=other`,
    store: "listFilesPage", result: { items: [{ ...file, folderPath: "", target: null }], nextCursor: "n" },
    args: [expect.objectContaining({ section: "trash", limit: 2, sort: "updated" })], status: 200,
    response: { items: [{ fileId }], nextCursor: "n" } },
  { name: "a page of the picker", method: "GET", url: `${LIBRARY}/picker?q=no`, badQuery: `${LIBRARY}/picker?limit=0`,
    store: "pickerPage", result: { items: [pickerEntry], nextCursor: null },
    args: [expect.objectContaining({ q: "no", kind: "any", limit: 50 })], status: 200, response: { items: [pickerEntry] } },
  { name: "the picker selection", method: "GET", url: `${LIBRARY}/picker/selection?ids=${fileId}`, badQuery: `${LIBRARY}/picker/selection?ids=bad`,
    store: "pickerSelection", result: [pickerEntry], args: [[fileId]], status: 200, response: { items: [pickerEntry] } },
  { name: "a page of folders", method: "GET", url: `${LIBRARY}/folders?parentId=${folderId}`, badQuery: `${LIBRARY}/folders?parentId=${folderId}&q=a`,
    store: "listFolders", result: { items: [], nextCursor: null },
    args: [expect.objectContaining({ parentId: folderId, limit: 50 })], status: 200, response: { items: [], nextCursor: null } },
  { name: "one folder", method: "GET", url: FOLDER, store: "getFolder",
    result: { folder, ancestors: [], ancestorsTruncated: false, nearestLiveFolderId: null }, args: [folderId], status: 200, response: { folder } },
  { name: "a new folder at the top", method: "POST", url: `${LIBRARY}/folders`, body: { name: " Docs " }, badBody: { name: "a/b" },
    store: "createFolder", result: folder, args: ["Docs", null], status: 201, response: folder },
  { name: "a folder rename", method: "PUT", url: FOLDER, body: { name: "Docs" }, badBody: { name: ".." },
    store: "renameFolder", args: [folderId, "Docs"], status: 204 },
  { name: "a folder removal", method: "DELETE", url: FOLDER, store: "removeFolder", args: [folderId], status: 204 },
  { name: "a file move", method: "PUT", url: `${FILE}/location`, body: location, badBody: { name: "x" },
    store: "relocate", args: [fileId, "moved.txt", folderId], status: 204 },
  { name: "a restore from the trash", method: "PUT", url: `${FILE}/restore`, body: location, badBody: { name: "x" },
    store: "restoreTrash", args: [fileId, "moved.txt", folderId], status: 204 },
  { name: "a draft saved as a new file", method: "PUT", url: `${FILE}/save-as-new`, body: location, badBody: { name: "x" },
    store: "saveDraftAsNew", args: [fileId, "moved.txt", folderId], status: 204 },
  { name: "a draft promotion", method: "POST", url: `${FILE}/promote`, store: "promote", result: file, args: [fileId], status: 200, response: { fileId } },
  { name: "a move to the trash", method: "DELETE", url: FILE, store: "trash", args: [fileId], status: 204 },
  { name: "a permanent deletion", method: "DELETE", url: `${LIBRARY}/trash/${fileId}`, store: "permanentlyDelete", args: [fileId], status: 204 },
  { name: "a version restore", method: "POST", url: `${FILE}/versions/${versionId}/restore`, body: { expectedVersionId: versionId }, badBody: {},
    store: "restoreVersion", result: file, args: [fileId, versionId, versionId], status: 200, response: { fileId } },
];

describe.each(cases)("$name", ({ method, url, body, badBody, badQuery, store, result, args, status, response }) => {
  test("passes the caller, the project and the checked input to the store", async () => {
    const call = vi.fn(async () => result);
    const { app } = await setup({ [store]: call });
    const reply = await app.inject({ method, url, ...(body ? { payload: body } : {}) });
    expect(reply.statusCode).toBe(status);
    expect(call).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...auth, projectId }), ...args);
    if (response) expect(reply.json()).toMatchObject(response);
    if (method === "GET") expect(reply.headers["cache-control"]).toBe("private, no-store");
  });

  test("refuses invalid input before it calls the store", async () => {
    const call = vi.fn();
    const { app } = await setup({ [store]: call });
    const payload = body ? { payload: body } : {};
    expect((await app.inject({ method, url: url.replace(projectId, "bad"), ...payload })).statusCode).toBe(400);
    if (badBody) expect((await app.inject({ method, url, payload: badBody })).statusCode).toBe(400);
    if (badQuery) expect((await app.inject({ method, url: badQuery })).statusCode).toBe(400);
    expect(call).not.toHaveBeenCalled();
  });
});

describe("POST /projects/:projectId/library/files", () => {
  test("creates the file with the upload limit, after the rate limit", async () => {
    const createFromArtifact = vi.fn(async () => file);
    const { app, artifactStorage, consumeRateLimit } = await setup({ createFromArtifact });
    const response = await app.inject({ method: "POST", url: `${LIBRARY}/files`, payload: create });
    expect(response.statusCode).toBe(201);
    expect(consumeRateLimit).toHaveBeenCalledExactlyOnceWith({ ...auth, resource: "artifact_upload" });
    expect(createFromArtifact).toHaveBeenCalledExactlyOnceWith({ ...auth, projectId },
      { ...create, folderId: null, targetFileId: null, baseVersionId: null }, artifactStorage, 1000);
  });

  test("over the limit, answers 429 with Retry-After and reads no storage", async () => {
    const createFromArtifact = vi.fn();
    const { app } = await setup({ createFromArtifact }, { retryAfterMs: 1 });
    const response = await app.inject({ method: "POST", url: `${LIBRARY}/files`, payload: create });
    expect([response.statusCode, response.headers["retry-after"]]).toEqual([429, "1"]);
    expect(createFromArtifact).not.toHaveBeenCalled();
  });

  test("an update of a file needs a draft and its base version", async () => {
    const createFromArtifact = vi.fn();
    const { app, consumeRateLimit } = await setup({ createFromArtifact });
    const response = await app.inject({ method: "POST", url: `${LIBRARY}/files`, payload: { ...create, targetFileId: fileId } });
    expect(response.statusCode).toBe(400);
    expect(consumeRateLimit).not.toHaveBeenCalled();
  });
});

describe("errors of the project file store", () => {
  test.each([
    ["a file error", new ProjectFileError("project_file_conflict", "This name is in use."), 409, "project_file_conflict", "This name is in use."],
    ["an access error", new ProjectAccessError("project_edit_required", "Editor access is required."), 403, "project_edit_required", "Editor access is required."],
    ["another error", new Error("connect ECONNREFUSED 10.0.0.1"), 500, "project_file_error", "The file operation failed. Try again."],
  ])("%s gives a public error", async (_name, error, status, code, message) => {
    const { app } = await setup({ trash: async () => { throw error; } });
    const response = await app.inject({ method: "DELETE", url: FILE });
    expect(response.statusCode).toBe(status);
    expect(response.json()).toMatchObject({ error: code, message });
    expect(response.body).not.toContain("ECONNREFUSED");
  });
});
