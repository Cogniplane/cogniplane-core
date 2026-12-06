import Fastify from "fastify";
import { Readable } from "node:stream";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";

import { handleAppError } from "../app.js";
import { registerProjectFileRoutes } from "./project-files.js";
import { OfficePreviewError } from "../services/artifacts/office-previewer.js";
import { PdfPreviewError } from "../services/artifacts/pdf-page-previewer.js";
import { ProjectAccessError } from "../services/project-access.js";
import { RequestLimitsUnavailableError } from "../services/redis-request-limits.js";
import { FakePool } from "../test-helpers/fake-pool.js";

const projectId = "0196f7ca-8d4b-7a70-9f3f-111111111111";
const fileId = "0196f7ca-8d4b-7a70-9f3f-222222222222";
const versionId = "0196f7ca-8d4b-7a70-9f3f-333333333333";

afterEach(() => {
  vi.restoreAllMocks();
});

const auth = { userId: "user-1", tenantId: "tenant-A", isAdmin: false, role: "member" } as const;

describe("project file route dependencies", () => {
  test("the routes use the injected project file store and build no store of their own", async () => {
    const list = vi.fn(async () => ({ files: [], folders: [], truncated: false }));
    const app = Fastify();
    onTestFinished(() => app.close());
    // A store built from app.db would send a query that this pool has no handler for.
    app.decorate("db", new FakePool().asPool());
    app.addHook("preHandler", async (request) => {
      request.auth = auth;
    });
    await registerProjectFileRoutes(app, {
      artifactStorage: {},
      artifactProcessor: {},
      limits: {},
      projectFiles: { list }
    } as never);

    const response = await app.inject({ method: "GET", url: `/projects/${projectId}/library` });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ files: [], folders: [] });
    expect(list).toHaveBeenCalledExactlyOnceWith({ ...auth, projectId });
  });
});

describe("GET /projects/:projectId/library/files/:fileId/versions", () => {
  const stored = {
    versionId, fileId, versionNumber: 7, mimeType: "text/plain", fileSizeBytes: 4,
    checksumSha256: "a".repeat(64), createdBy: "user-1", createdAt: "2026-01-02T03:04:05.000Z",
    restoredFromVersionId: null
  };
  async function versions(query: string) {
    const history = vi.fn(async () => ({ versions: [stored], nextCursor: "7" }));
    const app = Fastify();
    onTestFinished(() => app.close());
    app.decorate("db", new FakePool().asPool());
    app.addHook("preHandler", async (request) => {
      request.auth = auth;
    });
    await registerProjectFileRoutes(app, {
      artifactStorage: {}, artifactProcessor: {}, limits: {}, projectFiles: { history }
    } as never);
    const response = await app.inject({ method: "GET", url: `/projects/${projectId}/library/files/${fileId}/versions${query}` });
    return { response, history };
  }

  test("a request with no limit gets the array of the newest 100 versions, as before paging", async () => {
    const { response, history } = await versions("");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([stored]);
    expect(history).toHaveBeenCalledExactlyOnceWith({ ...auth, projectId, fileId }, fileId, { limit: 100 });
  });

  test("a request with a limit or a cursor gets a page and its cursor", async () => {
    const limited = await versions("?limit=2");
    expect(limited.response.json()).toEqual({ versions: [stored], nextCursor: "7" });
    expect(limited.history).toHaveBeenCalledWith(expect.anything(), fileId, { limit: 2, cursor: undefined });
    const next = await versions("?cursor=7");
    expect(next.response.statusCode).toBe(200);
    expect(next.history).toHaveBeenCalledWith(expect.anything(), fileId, { limit: 50, cursor: "7" });
  });

  test.each(["?limit=0", "?limit=101", "?limit=x", "?other=1", `?cursor=${"9".repeat(21)}`])(
    "refuses %s before it reads the store", async (query) => {
      const { response, history } = await versions(query);
      expect(response.statusCode).toBe(400);
      expect(history).not.toHaveBeenCalled();
    });
});

async function download(name: string) {
  // The store's SQL is covered by the integration suite; this test is about the
  // header the route builds from the stored name.
  const content = vi.fn(async () => ({ name, mimeType: "text/plain", storageKey: "stored-key" }));
  const app = Fastify();
  app.decorate("db", new FakePool().asPool());
  app.addHook("preHandler", async (request) => {
    request.auth = auth;
  });
  await registerProjectFileRoutes(app, {
    artifactStorage: {
      async openReadStream() {
        return { stream: Readable.from([Buffer.from("BODY")]), fileSizeBytes: 4 };
      }
    },
    artifactProcessor: {},
    limits: {},
    projectFiles: { content }
  } as never);
  await app.ready();
  const response = await app.inject({
    method: "GET",
    url: `/projects/${projectId}/library/files/${fileId}/versions/${versionId}/content`
  });
  await app.close();
  return response;
}

describe("GET /projects/:projectId/library/files/:fileId/versions/:versionId/content", () => {
  test.each([
    ["a plain name", "notes.txt", `attachment; filename="notes.txt"; filename*=UTF-8''notes.txt`],
    ["a relative path", "../../etc/passwd", `attachment; filename="passwd"; filename*=UTF-8''passwd`],
    ["a Windows path", "C:\\Users\\bob\\evil.exe", `attachment; filename="evil.exe"; filename*=UTF-8''evil.exe`],
    ["quotes", 'say "hi".txt', `attachment; filename="say _hi_.txt"; filename*=UTF-8''say%20%22hi%22.txt`],
    ["Unicode", "日本語.txt", `attachment; filename="___.txt"; filename*=UTF-8''%E6%97%A5%E6%9C%AC%E8%AA%9E.txt`],
    ["a dot-only name", "..", `attachment; filename="download"; filename*=UTF-8''download`]
  ])("sends the same safe name in both parameters for %s", async (_label, name, expected) => {
    const response = await download(name);

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("BODY");
    expect(response.headers["content-disposition"]).toBe(expected);
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
  });

  test("a CRLF in a stored name cannot inject a header", async () => {
    const response = await download("evil\r\nX-Injected: yes.txt");

    expect(response.statusCode).toBe(200);
    expect(response.headers["x-injected"]).toBeUndefined();
  });
});

describe("GET /projects/:projectId/library/files/:fileId/versions/:versionId/preview-text", () => {
  const url = `/projects/${projectId}/library/files/${fileId}/versions/${versionId}/preview-text`;

  async function preview(consumeRateLimit: () => Promise<unknown>) {
    // The store's SQL and access rules are covered by the integration suite.
    const content = vi.fn(async () => ({ name: "plan.pdf", mimeType: "application/pdf", storageKey: "stored-key" }));
    const extractArtifactText = vi.fn(async () => "PDF TEXT");
    const limits = { consumeRateLimit: vi.fn(consumeRateLimit) };
    const app = Fastify();
    onTestFinished(() => app.close());
    app.setErrorHandler(handleAppError);
    app.decorate("db", new FakePool().asPool());
    app.addHook("preHandler", async (request) => {
      request.auth = auth;
    });
    await registerProjectFileRoutes(app, {
      artifactStorage: {},
      artifactProcessor: { extractArtifactText },
      limits,
      projectFiles: { content }
    } as never);
    const response = await app.inject({ method: "GET", url });
    return { response, content, extractArtifactText, limits };
  }

  test("counts an allowed request once against the shared resource read limit, then checks access again after extraction", async () => {
    const { response, content, extractArtifactText, limits } = await preview(async () => null);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ text: "PDF TEXT" });
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(limits.consumeRateLimit).toHaveBeenCalledTimes(1);
    expect(limits.consumeRateLimit).toHaveBeenCalledWith({ resource: "resource_read", userId: "user-1", tenantId: "tenant-A" });
    expect(content).toHaveBeenCalledTimes(2);
    expect(extractArtifactText).toHaveBeenCalledTimes(1);
  });

  test("refuses over the limit before it reads the file or extracts text", async () => {
    const limited = {
      error: "limit_exceeded", limitType: "rate_limit", resource: "resource_read", scope: "tenant", limit: 100,
      retryAfterMs: 4_200, resetAt: new Date(0).toISOString(), message: "Tenant resource read rate limit exceeded."
    };
    const { response, content, extractArtifactText } = await preview(async () => limited);

    expect(response.statusCode).toBe(429);
    expect(response.headers["retry-after"]).toBe("5");
    expect(response.json()).toEqual(limited);
    expect(content).not.toHaveBeenCalled();
    expect(extractArtifactText).not.toHaveBeenCalled();
  });

  test("returns the request-limit 503 when the limit store is down, and reads nothing", async () => {
    const { response, content, extractArtifactText } = await preview(async () => {
      throw new RequestLimitsUnavailableError(new Error("private redis address"));
    });

    expect(response.statusCode).toBe(503);
    expect(response.headers["retry-after"]).toBe("5");
    expect(response.json().error).toBe("request_limits_unavailable");
    expect(response.body).not.toContain("private redis");
    expect(content).not.toHaveBeenCalled();
    expect(extractArtifactText).not.toHaveBeenCalled();
  });
});

describe("GET /projects/:projectId/library/files/:fileId/versions/:versionId/preview-pages", () => {
  const base = `/projects/${projectId}/library/files/${fileId}/versions/${versionId}/preview-pages`;
  const pageImage = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("PAGE IMAGE")]);
  const pdf = { name: "plan.pdf", mimeType: "application/pdf", storageKey: "stored-key" };

  async function preview(path: string, options: {
    content?: () => Promise<unknown>;
    consumeRateLimit?: () => Promise<unknown>;
    renderPage?: () => Promise<Buffer>;
    getInfo?: () => Promise<unknown>;
  } = {}) {
    // The store's SQL and access rules are covered by the integration suite.
    const content = vi.fn(options.content ?? (async () => pdf));
    const pdfPagePreviewer = {
      getInfo: vi.fn(options.getInfo ?? (async () => ({ pageCount: 12, previewPageCount: 12 }))),
      renderPage: vi.fn(options.renderPage ?? (async () => pageImage))
    };
    const limits = { consumeRateLimit: vi.fn(options.consumeRateLimit ?? (async () => null)) };
    const app = Fastify();
    onTestFinished(() => app.close());
    app.setErrorHandler(handleAppError);
    app.decorate("db", new FakePool().asPool());
    app.addHook("preHandler", async (request) => {
      request.auth = auth;
    });
    await registerProjectFileRoutes(app, {
      artifactStorage: {},
      artifactProcessor: {},
      pdfPagePreviewer,
      limits,
      projectFiles: { content }
    } as never);
    const response = await app.inject({ method: "GET", url: `${base}${path}` });
    return { response, content, pdfPagePreviewer, limits };
  }

  test("returns the page count, counts it against the page preview limit, and checks access again after the tool", async () => {
    const { response, content, pdfPagePreviewer, limits } = await preview("");

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ pageCount: 12, previewPageCount: 12 });
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(limits.consumeRateLimit).toHaveBeenCalledExactlyOnceWith({ resource: "pdf_page_preview", userId: "user-1", tenantId: "tenant-A" });
    expect(content).toHaveBeenCalledTimes(2);
    expect(content).toHaveBeenCalledWith({ ...auth, projectId }, fileId, versionId);
    expect(pdfPagePreviewer.getInfo).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ storageKey: "stored-key" }), { tenantId: "tenant-A", signal: expect.any(AbortSignal) }
    );
  });

  test("returns one page as an uncached PNG image and counts it against the page preview limit", async () => {
    const { response, content, pdfPagePreviewer, limits } = await preview("/7");

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("image/png");
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.rawPayload.equals(pageImage)).toBe(true);
    expect(limits.consumeRateLimit).toHaveBeenCalledExactlyOnceWith({ resource: "pdf_page_preview", userId: "user-1", tenantId: "tenant-A" });
    expect(content).toHaveBeenCalledTimes(2);
    expect(pdfPagePreviewer.renderPage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ storageKey: "stored-key" }), 7, { tenantId: "tenant-A", signal: expect.any(AbortSignal) }
    );
  });

  test("a caller without access to the project gets the store's refusal and no tool runs", async () => {
    for (const path of ["", "/1"]) {
      const { response, pdfPagePreviewer } = await preview(path, {
        content: async () => { throw new ProjectAccessError("project_not_found", "Project not found.", 404); }
      });

      expect(response.statusCode).toBe(404);
      expect(response.json().error).toBe("project_not_found");
      expect(pdfPagePreviewer.getInfo).not.toHaveBeenCalled();
      expect(pdfPagePreviewer.renderPage).not.toHaveBeenCalled();
    }
  });

  test("withholds a rendered page when access ends, or the version changes, while the tool runs", async () => {
    let reads = 0;
    const lost = await preview("/1", {
      content: async () => {
        reads += 1;
        if (reads > 1) throw new ProjectAccessError("project_not_found", "Project not found.", 404);
        return pdf;
      }
    });
    expect(lost.pdfPagePreviewer.renderPage).toHaveBeenCalledTimes(1);
    expect(lost.response.statusCode).toBe(404);
    expect(lost.response.rawPayload.includes(Buffer.from("PAGE IMAGE"))).toBe(false);

    let versions = 0;
    const changed = await preview("/1", {
      content: async () => ({ ...pdf, storageKey: `stored-key-${versions++}` })
    });
    expect(changed.response.statusCode).toBe(409);
    expect(changed.response.json().error).toBe("project_file_changed");
    expect(changed.response.rawPayload.includes(Buffer.from("PAGE IMAGE"))).toBe(false);
  });

  test("refuses a version that is not a PDF", async () => {
    const { response, pdfPagePreviewer } = await preview("/1", {
      content: async () => ({ ...pdf, mimeType: "text/plain" })
    });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual({ error: "not_a_pdf", message: "Page preview is only available for PDF files." });
    expect(pdfPagePreviewer.renderPage).not.toHaveBeenCalled();
  });

  test.each(["0", "201", "abc"])("refuses page number %s before it reads the file", async (page) => {
    const { response, content, limits } = await preview(`/${page}`);

    expect(response.statusCode).toBe(400);
    expect(limits.consumeRateLimit).not.toHaveBeenCalled();
    expect(content).not.toHaveBeenCalled();
  });

  test.each([
    ["too_large", 422, "pdf_preview_too_large"],
    ["failed", 422, "pdf_preview_failed"],
    ["busy", 503, "pdf_preview_busy"]
  ] as const)("answers a %s render with a fixed public error", async (reason, status, code) => {
    const fail = async () => { throw new PdfPreviewError(reason, "pdftoppm"); };
    for (const path of ["", "/1"]) {
      const { response } = await preview(path, { getInfo: fail, renderPage: fail });

      expect(response.statusCode).toBe(status);
      expect(response.json().error).toBe(code);
    }
  });

  test("refuses over the limit before it reads the file or renders a page", async () => {
    const limited = {
      error: "limit_exceeded", limitType: "rate_limit", resource: "pdf_page_preview", scope: "tenant", limit: 600,
      retryAfterMs: 4_200, resetAt: new Date(0).toISOString(), message: "Tenant PDF page preview rate limit exceeded."
    };
    const { response, content, pdfPagePreviewer } = await preview("/1", { consumeRateLimit: async () => limited });

    expect(response.statusCode).toBe(429);
    expect(response.headers["retry-after"]).toBe("5");
    expect(response.json()).toEqual(limited);
    expect(content).not.toHaveBeenCalled();
    expect(pdfPagePreviewer.renderPage).not.toHaveBeenCalled();
  });
});

describe("GET /projects/:projectId/library/files/:fileId/versions/:versionId/preview-office", () => {
  const url = `/projects/${projectId}/library/files/${fileId}/versions/${versionId}/preview-office`;
  const xlsx = { name: "budget.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", storageKey: "stored-key" };
  const sheetPreview = {
    kind: "spreadsheet", truncated: false,
    sheets: [{ name: "Budget", hidden: false, truncated: false, rows: [["Item", "Cost"], ["Laptops", "1200"]] }]
  };

  async function preview(options: {
    content?: () => Promise<unknown>;
    consumeRateLimit?: () => Promise<unknown>;
    officePreview?: () => Promise<unknown>;
  } = {}) {
    // The store's SQL and access rules are covered by the integration suite.
    const content = vi.fn(options.content ?? (async () => xlsx));
    const officePreviewer = { preview: vi.fn(options.officePreview ?? (async () => sheetPreview)) };
    const limits = { consumeRateLimit: vi.fn(options.consumeRateLimit ?? (async () => null)) };
    const app = Fastify();
    onTestFinished(() => app.close());
    app.setErrorHandler(handleAppError);
    app.decorate("db", new FakePool().asPool());
    app.addHook("preHandler", async (request) => {
      request.auth = auth;
    });
    await registerProjectFileRoutes(app, {
      artifactStorage: {},
      artifactProcessor: {},
      officePreviewer,
      limits,
      projectFiles: { content }
    } as never);
    const response = await app.inject({ method: "GET", url });
    return { response, content, officePreviewer, limits };
  }

  test("returns the preview of a version that the caller can read, and checks access again after the extraction", async () => {
    const { response, content, officePreviewer, limits } = await preview();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(sheetPreview);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(content).toHaveBeenCalledTimes(2);
    expect(content).toHaveBeenCalledWith({ ...auth, projectId, fileId, versionId }, fileId, versionId);
    expect(officePreviewer.preview).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ storageKey: "stored-key", mimeType: xlsx.mimeType }),
      { tenantId: "tenant-A", signal: expect.any(AbortSignal) }
    );
    expect(limits.consumeRateLimit).toHaveBeenCalledExactlyOnceWith({ resource: "resource_read", userId: "user-1", tenantId: "tenant-A" });
  });

  test("answers the access error of the store, without an extraction", async () => {
    const { response, officePreviewer } = await preview({
      content: async () => { throw new ProjectAccessError("project_not_found", "Project not found.", 404); }
    });
    expect(response.statusCode).toBe(404);
    expect(officePreviewer.preview).not.toHaveBeenCalled();
  });

  test("refuses a version that is not DOCX or XLSX", async () => {
    const { response, officePreviewer } = await preview({
      content: async () => ({ ...xlsx, name: "deck.pptx", mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation" })
    });
    expect(response.statusCode).toBe(422);
    expect(response.json().error).toBe("office_preview_unsupported");
    expect(officePreviewer.preview).not.toHaveBeenCalled();
  });

  test("withholds the preview when access ends during the extraction", async () => {
    let calls = 0;
    const { response, officePreviewer } = await preview({
      content: async () => {
        calls += 1;
        if (calls === 1) return xlsx;
        throw new ProjectAccessError("project_not_found", "Project not found.", 404);
      }
    });
    expect(officePreviewer.preview).toHaveBeenCalledTimes(1);
    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain("Laptops");
  });

  test("withholds the preview when the version changes during the extraction", async () => {
    let calls = 0;
    const { response } = await preview({
      content: async () => (++calls === 1 ? xlsx : { ...xlsx, storageKey: "other-key" })
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe("project_file_changed");
    expect(response.body).not.toContain("Laptops");
  });

  test.each([
    ["too_large", 422, "office_preview_too_large"],
    ["failed", 422, "office_preview_failed"],
    ["busy", 503, "office_preview_busy"]
  ] as const)("answers a %s extraction with a fixed public error", async (reason, status, code) => {
    const { response } = await preview({ officePreview: async () => { throw new OfficePreviewError(reason, "extract"); } });
    expect(response.statusCode).toBe(status);
    expect(response.json().error).toBe(code);
  });
});
