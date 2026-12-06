import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

import { expect, test, vi } from "vitest";

import { fakePageImage, fakePdfTools } from "../../test-helpers/fake-pdf-tools.js";
import { createTestConfig } from "../../test-helpers/test-config.js";
import {
  PDF_PREVIEW_MAX_PAGES,
  PDF_PREVIEW_RENDER_SIDE_PX,
  PdfPagePreviewer,
  PdfPreviewError,
  type PdfPagePreviewerOptions
} from "./pdf-page-previewer.js";

const source = { storageKey: "tenant/user/session/report.pdf" };
const context = { tenantId: "tenant-A" };

function storageOf(content: string | Buffer, reportedSize?: number) {
  const bytes = Buffer.from(content);
  const streams: Readable[] = [];
  const openReadStream = vi.fn(async (_key: string, _options?: { signal?: AbortSignal }) => {
    const stream = Readable.from([bytes]);
    streams.push(stream);
    return { stream, fileSizeBytes: reportedSize ?? bytes.length };
  });
  return { openReadStream, streams };
}

function previewer(
  tools: ReturnType<typeof fakePdfTools>,
  options: Partial<PdfPagePreviewerOptions> = {}
) {
  const warnings: Array<Record<string, unknown>> = [];
  const storage = options.storage ?? storageOf("%PDF-1.7 body");
  const pages = new PdfPagePreviewer({
    storage,
    pdfinfoPath: "pdfinfo",
    pdftoppmPath: "pdftoppm",
    maxConcurrent: 2,
    timeoutMs: 5_000,
    logger: { warn: (payload) => warnings.push(payload as Record<string, unknown>) },
    runBinary: tools.runBinary,
    ...options
  });
  return { pages, warnings, storage };
}

/** Checks that each tool run had its own private directory and that all are gone. */
function expectDirectoriesRemoved(tools: ReturnType<typeof fakePdfTools>, runs: number): void {
  const dirs = [...tools.inputPaths].map((inputPath) => path.dirname(inputPath));
  expect(dirs).toHaveLength(runs);
  for (const dir of dirs) {
    expect(path.basename(dir)).toMatch(/^cogniplane-pdf-preview-/);
    expect(existsSync(dir)).toBe(false);
  }
}

async function failure(call: Promise<unknown>): Promise<PdfPreviewError> {
  const error = await call.then(
    () => undefined,
    (thrown: unknown) => thrown
  );
  expect(error).toBeInstanceOf(PdfPreviewError);
  return error as PdfPreviewError;
}

test("reads the page count and renders each page of a document with several pages", async () => {
  const tools = fakePdfTools({ pageCount: 3 });
  const { pages, warnings } = previewer(tools);

  expect(await pages.getInfo(source, context)).toEqual({ pageCount: 3, previewPageCount: 3 });
  for (const page of [1, 2, 3]) {
    expect(await pages.renderPage(source, page, context)).toEqual(fakePageImage(page));
  }

  const renders = tools.calls.filter((call) => call.tool === "pdftoppm");
  expect(renders.map((call) => call.toolArgs.slice(0, 8))).toEqual([1, 2, 3].map((page) => [
    "-f", String(page), "-l", String(page), "-scale-to", String(PDF_PREVIEW_RENDER_SIDE_PX), "-png", "-singlefile"
  ]));
  expect(warnings).toEqual([]);
  expectDirectoriesRemoved(tools, 4);
});

test("gives the tool a private copy of the stored bytes and leaves the stored object alone", async () => {
  const stored = "%PDF-1.7 the stored bytes";
  let copy = "";
  const tools = fakePdfTools({
    onTool: async (_tool, args) => {
      copy = await readFile(args.at(-2)!, "utf8");
    }
  });
  const storage = storageOf(stored);
  const { pages } = previewer(tools, { storage });

  await pages.renderPage(source, 1, context);

  expect(copy).toBe(stored);
  expect(storage.openReadStream).toHaveBeenCalledExactlyOnceWith(source.storageKey, expect.anything());
});

test("a long document reports all its pages and previews only the first ones", async () => {
  const tools = fakePdfTools({ pageCount: PDF_PREVIEW_MAX_PAGES + 150 });
  const { pages } = previewer(tools);

  expect(await pages.getInfo(source, context)).toEqual({
    pageCount: PDF_PREVIEW_MAX_PAGES + 150,
    previewPageCount: PDF_PREVIEW_MAX_PAGES
  });
  expect(await pages.renderPage(source, PDF_PREVIEW_MAX_PAGES, context)).toEqual(fakePageImage(PDF_PREVIEW_MAX_PAGES));

  // A page over the limit starts no tool and reads no stored object.
  const runs = tools.calls.length;
  const error = await failure(pages.renderPage(source, PDF_PREVIEW_MAX_PAGES + 1, context));
  expect(error.reason).toBe("failed");
  expect(tools.calls).toHaveLength(runs);
});

test.each([0, -1, 1.5, Number.NaN])("refuses page number %s without a tool run", async (page) => {
  const tools = fakePdfTools();
  const { pages, storage } = previewer(tools);

  expect((await failure(pages.renderPage(source, page, context))).reason).toBe("failed");
  expect(tools.calls).toEqual([]);
  expect(storage.openReadStream).not.toHaveBeenCalled();
});

test("refuses a stored PDF over the size limit before it copies or runs a tool", async () => {
  const tools = fakePdfTools();
  const storage = storageOf("%PDF", 1025);
  const { pages, warnings } = previewer(tools, { storage, maxSourceBytes: 1024 });

  expect((await failure(pages.getInfo(source, context))).reason).toBe("too_large");
  expect((await failure(pages.renderPage(source, 1, context))).reason).toBe("too_large");

  expect(tools.calls).toEqual([]);
  for (const stream of storage.streams) expect(stream.destroyed).toBe(true);
  expect(warnings).toMatchObject([{ reason: "too_large", step: "source" }, { reason: "too_large", step: "source" }]);
});

test("stops the copy at the size limit when the stored object is larger than its reported size", async () => {
  const tools = fakePdfTools();
  const storage = storageOf(Buffer.alloc(4096, 1), 10);
  const { pages } = previewer(tools, { storage, maxSourceBytes: 1024 });

  expect((await failure(pages.renderPage(source, 1, context))).reason).toBe("too_large");
  expect(tools.calls).toEqual([]);
});

test("refuses a page image over the size limit and removes it", async () => {
  const tools = fakePdfTools({ imageFill: 2048 });
  const { pages, warnings } = previewer(tools, { maxImageBytes: 1024 });

  expect((await failure(pages.renderPage(source, 1, context))).reason).toBe("failed");
  expect(warnings).toMatchObject([{ reason: "failed", step: "image" }]);
  expectDirectoriesRemoved(tools, 1);
});

test("refuses tool output that is not a PNG image", async () => {
  const tools = fakePdfTools({ image: () => Buffer.from("<html>not an image</html>") });
  const { pages } = previewer(tools);

  expect((await failure(pages.renderPage(source, 1, context))).reason).toBe("failed");
});

test("a tool failure gives a fixed error with no tool text, and cleans up", async () => {
  const tools = fakePdfTools({
    onTool: () => {
      throw new Error("Syntax Error: jane.doe@example.com in object 12");
    }
  });
  const { pages, warnings } = previewer(tools);

  const info = await failure(pages.getInfo(source, context));
  const page = await failure(pages.renderPage(source, 1, context));

  expect([info.reason, info.step]).toEqual(["failed", "pdfinfo"]);
  expect([page.reason, page.step]).toEqual(["failed", "pdftoppm"]);
  expect(`${info.message}${page.message}${JSON.stringify(warnings)}`).not.toContain("jane.doe");
  expect(warnings).toMatchObject([{ toolMissing: false, timedOut: false }, { toolMissing: false, timedOut: false }]);
  expectDirectoriesRemoved(tools, 2);
});

test("a tool that is not on the host fails with a flag in the log for the operator", async () => {
  const tools = fakePdfTools({
    onTool: () => {
      throw Object.assign(new Error("spawn pdftoppm ENOENT"), { code: "ENOENT" });
    }
  });
  const { pages, warnings } = previewer(tools);

  const error = await failure(pages.renderPage(source, 1, context));

  expect([error.reason, error.step, error.toolMissing]).toEqual(["failed", "pdftoppm", true]);
  expect(warnings).toMatchObject([{ reason: "failed", step: "pdftoppm", toolMissing: true }]);
});

test("reads the page count after the lines that hold text of the document", async () => {
  // A title that tries to add a page count line of its own.
  const info = "Title:          Report\nPages:          9999\nAuthor:         x\nPages:          2\nEncrypted:      no\n";
  const { pages } = previewer(fakePdfTools({ info }));

  expect(await pages.getInfo(source, context)).toEqual({ pageCount: 2, previewPageCount: 2 });
});

test("a page that the document does not have, and a page count that cannot be read, fail", async () => {
  const { pages } = previewer(fakePdfTools({ pageCount: 2 }));
  expect((await failure(pages.renderPage(source, 3, context))).reason).toBe("failed");

  const unreadable = previewer(fakePdfTools({ info: "Title: no page line\n" }));
  expect((await failure(unreadable.pages.getInfo(source, context))).reason).toBe("failed");

  const empty = previewer(fakePdfTools({ info: "Pages:          0\n" }));
  expect((await failure(empty.pages.getInfo(source, context))).reason).toBe("failed");
});

test("stops a tool that runs past the time budget and frees its slot", async () => {
  let stopped = 0;
  let hang = true;
  const tools = fakePdfTools({
    onTool: (_tool, _args, signal) => {
      if (!hang) return;
      return new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          stopped += 1;
          reject(new Error("killed"));
        }, { once: true });
      });
    }
  });
  const { pages, warnings } = previewer(tools, { timeoutMs: 40, maxConcurrent: 1 });

  expect((await failure(pages.renderPage(source, 1, context))).reason).toBe("failed");
  expect(stopped).toBe(1);
  expect(warnings).toMatchObject([{ reason: "failed", step: "pdftoppm", timedOut: true }]);
  expectDirectoriesRemoved(tools, 1);

  // The slot is free again: the next call runs.
  hang = false;
  expect(await pages.renderPage(source, 1, context)).toEqual(fakePageImage(1));
});

test("runs at most the configured number of tools at the same time", async () => {
  const waiting: Array<() => void> = [];
  const tools = fakePdfTools({
    pageCount: 6,
    onTool: () => new Promise<void>((resolve) => waiting.push(resolve))
  });
  const { pages } = previewer(tools, { maxConcurrent: 2 });

  const renders = [1, 2, 3, 4, 5, 6].map((page) => pages.renderPage(source, page, { tenantId: `tenant-${page}` }));
  await vi.waitFor(() => expect(waiting).toHaveLength(2));
  while (waiting.length > 0 || tools.calls.length < 6) {
    waiting.shift()?.();
    await new Promise((resolve) => setImmediate(resolve));
  }

  expect((await Promise.all(renders)).map((image) => image.length)).toEqual(Array(6).fill(fakePageImage(1).length));
  expect(tools.maxActive()).toBe(2);
});

test("answers busy when the wait queue of the tenant is full, and when the budget ends in the queue", async () => {
  const waiting: Array<() => void> = [];
  const tools = fakePdfTools({ onTool: () => new Promise<void>((resolve) => waiting.push(resolve)) });
  const { pages, warnings } = previewer(tools, { maxConcurrent: 1, queueTimeoutMs: 60 });

  const running = pages.renderPage(source, 1, context);
  await vi.waitFor(() => expect(waiting).toHaveLength(1));
  // One slot: four calls of the tenant can wait, the fifth is refused at once.
  const queued = [1, 2, 3, 4].map(() => failure(pages.renderPage(source, 1, context)));
  const refused = await failure(pages.renderPage(source, 1, context));
  expect([refused.reason, refused.step]).toEqual(["busy", "slot"]);

  // The queued calls reach the end of their budget while they wait.
  expect((await Promise.all(queued)).map((error) => error.reason)).toEqual(["busy", "busy", "busy", "busy"]);
  expect(tools.calls).toHaveLength(1);
  expect(warnings).toMatchObject([
    { reason: "busy", step: "slot", timedOut: false },
    ...Array(4).fill({ reason: "busy", step: "slot", timedOut: true })
  ]);
  // The wait budget did not stop the tool that runs.
  waiting.shift()!();
  expect(await running).toEqual(fakePageImage(1));
});

test("a tenant with slow documents does not hold every slot", async () => {
  const waiting: Array<() => void> = [];
  let slow = true;
  const tools = fakePdfTools({
    onTool: () => (slow ? new Promise<void>((resolve) => waiting.push(resolve)) : undefined)
  });
  const { pages } = previewer(tools, { maxConcurrent: 2 });

  // Two slots. The tenant gets one; its second call waits.
  const first = pages.renderPage(source, 1, { tenantId: "slow-tenant" });
  const second = pages.renderPage(source, 1, { tenantId: "slow-tenant" });
  await vi.waitFor(() => expect(waiting).toHaveLength(1));
  await new Promise((resolve) => setImmediate(resolve));
  expect(tools.calls).toHaveLength(1);

  // Another tenant runs at once on the other slot.
  slow = false;
  expect(await pages.renderPage(source, 1, { tenantId: "other-tenant" })).toEqual(fakePageImage(1));

  waiting.shift()!();
  expect((await Promise.all([first, second])).map((image) => image.length)).toEqual(Array(2).fill(fakePageImage(1).length));
});

test("the wait for a slot does not use the time of the tool", async () => {
  // Each tool run takes 60 ms and has a budget of 150 ms. The second call
  // waits 60 ms for the only slot and then needs its own 60 ms.
  const tools = fakePdfTools({ pageCount: 3, onTool: () => new Promise<void>((resolve) => setTimeout(resolve, 60)) });
  const { pages, warnings } = previewer(tools, { maxConcurrent: 1, timeoutMs: 150, queueTimeoutMs: 5_000 });

  const images = await Promise.all([
    pages.renderPage(source, 1, { tenantId: "tenant-A" }),
    pages.renderPage(source, 2, { tenantId: "tenant-B" }),
    pages.renderPage(source, 3, { tenantId: "tenant-C" })
  ]);

  expect(images).toEqual([fakePageImage(1), fakePageImage(2), fakePageImage(3)]);
  expect(warnings).toEqual([]);
});

test("a slow copy of the stored PDF is busy, not a failure of the document", async () => {
  const tools = fakePdfTools();
  // A stored object whose bytes never arrive.
  const stream = new Readable({ read() {} });
  const storage = { openReadStream: vi.fn(async () => ({ stream, fileSizeBytes: 10 })) };
  const { pages, warnings } = previewer(tools, { storage, copyTimeoutMs: 40 });

  const error = await failure(pages.renderPage(source, 1, context));

  expect([error.reason, error.step]).toEqual(["busy", "source"]);
  expect(warnings).toMatchObject([{ reason: "busy", step: "source", timedOut: true }]);
  expect(stream.destroyed).toBe(true);
  expect(tools.calls).toEqual([]);
});

test("a caller that goes away stops the tool, logs nothing and frees the slot", async () => {
  let started: (() => void) | undefined;
  const toolStarted = new Promise<void>((resolve) => { started = resolve; });
  let hang = true;
  const tools = fakePdfTools({
    onTool: (_tool, _args, signal) => {
      if (!hang) return;
      return new Promise<void>((_resolve, reject) => {
        started!();
        signal.addEventListener("abort", () => reject(new Error("killed")), { once: true });
      });
    }
  });
  const { pages, warnings } = previewer(tools, { maxConcurrent: 1 });
  const caller = new AbortController();

  const render = pages.renderPage(source, 1, { tenantId: "tenant-A", signal: caller.signal });
  await toolStarted;
  caller.abort(new Error("caller closed"));

  await expect(render).rejects.toThrow("caller closed");
  expect(warnings).toEqual([]);
  expectDirectoriesRemoved(tools, 1);

  // One slot, and it is free again.
  hang = false;
  expect(await pages.renderPage(source, 1, context)).toEqual(fakePageImage(1));
});

test("a storage failure is not reported as a document failure", async () => {
  const tools = fakePdfTools();
  const storage = { openReadStream: vi.fn(async () => { throw new Error("bucket is down"); }) };
  const { pages, warnings } = previewer(tools, { storage });

  await expect(pages.renderPage(source, 1, context)).rejects.toThrow("bucket is down");
  expect(warnings).toEqual([]);
  expect(tools.calls).toEqual([]);
});

test("runs each tool under prlimit with the address space limit when one is set", async () => {
  const tools = fakePdfTools({ pageCount: 2 });
  const { pages } = previewer(tools, { memoryLimit: { prlimitPath: "/usr/bin/prlimit", bytes: 512 * 1024 * 1024 } });

  expect(await pages.getInfo(source, context)).toEqual({ pageCount: 2, previewPageCount: 2 });
  expect(await pages.renderPage(source, 2, context)).toEqual(fakePageImage(2));

  expect(tools.calls.map((call) => [call.file, ...call.args.slice(0, 3)])).toEqual([
    ["/usr/bin/prlimit", "--as=536870912", "--", "pdfinfo"],
    ["/usr/bin/prlimit", "--as=536870912", "--", "pdftoppm"]
  ]);
});

test("fromAppConfig sets the memory limit on Linux and warns once on another platform", async () => {
  const storage = storageOf("%PDF");
  const build = (platform: NodeJS.Platform, limitMb: number) => {
    const warn = vi.fn();
    const pages = PdfPagePreviewer.fromAppConfig({
      config: createTestConfig({ PDF_PREVIEW_MEMORY_LIMIT_MB: limitMb }),
      storage,
      logger: { warn },
      platform
    });
    return { warn, memoryLimit: (pages as unknown as { options: PdfPagePreviewerOptions }).options.memoryLimit };
  };

  const linux = build("linux", 256);
  expect(linux.memoryLimit).toEqual({ prlimitPath: "prlimit", bytes: 256 * 1024 * 1024 });
  expect(linux.warn).not.toHaveBeenCalled();

  const mac = build("darwin", 256);
  expect(mac.memoryLimit).toBeUndefined();
  expect(mac.warn).toHaveBeenCalledTimes(1);

  const off = build("linux", 0);
  expect(off.memoryLimit).toBeUndefined();
  expect(off.warn).not.toHaveBeenCalled();
});
