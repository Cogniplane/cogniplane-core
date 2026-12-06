import { Readable } from "node:stream";

import { describe, expect, test, vi } from "vitest";
import { DOCX_MIME_TYPE } from "@cogniplane/shared-types";

import { buildDocx, docxParagraph } from "../../test-helpers/office-fixtures.js";
import { OfficeExtractError } from "./office-preview-extract.js";
import { OfficePreviewer, OfficePreviewError } from "./office-previewer.js";

const context = { tenantId: "tenant-A" };

function storageOf(file: Buffer, reportedSize = file.byteLength) {
  return {
    openReadStream: vi.fn(async () => ({ stream: Readable.from([file]), fileSizeBytes: reportedSize }))
  };
}

async function failureOf(promise: Promise<unknown>): Promise<OfficePreviewError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof OfficePreviewError) return error;
    throw error;
  }
  throw new Error("The preview did not fail.");
}

describe("OfficePreviewer", () => {
  test("reads the stored file and returns its preview", async () => {
    const file = await buildDocx(docxParagraph("Hello"));
    const storage = storageOf(file);
    const previewer = new OfficePreviewer({ storage });

    const preview = await previewer.preview({ storageKey: "key", mimeType: DOCX_MIME_TYPE }, context);

    expect(preview).toEqual({ kind: "document", truncated: false, blocks: [{ type: "paragraph", text: "Hello" }] });
    expect(storage.openReadStream).toHaveBeenCalledExactlyOnceWith("key", { signal: expect.any(AbortSignal) });
  });

  test("refuses a file over the size limit by its reported size and by the bytes read", async () => {
    const extract = vi.fn();
    const file = Buffer.alloc(64);
    const reported = new OfficePreviewer({ storage: storageOf(file, 1_000), maxSourceBytes: 32, extract });
    expect((await failureOf(reported.preview({ storageKey: "k", mimeType: DOCX_MIME_TYPE }, context))).reason).toBe("too_large");

    const counted = new OfficePreviewer({ storage: storageOf(file, 10), maxSourceBytes: 32, extract });
    expect((await failureOf(counted.preview({ storageKey: "k", mimeType: DOCX_MIME_TYPE }, context))).reason).toBe("too_large");
    expect(extract).not.toHaveBeenCalled();
  });

  test("answers a malformed file with a failure that holds no file content, and logs the step only", async () => {
    const warn = vi.fn();
    const previewer = new OfficePreviewer({ storage: storageOf(Buffer.from("SECRET BODY")), logger: { warn } });

    const failure = await failureOf(previewer.preview({ storageKey: "k", mimeType: DOCX_MIME_TYPE }, context));

    expect(failure.reason).toBe("failed");
    expect(failure.message).not.toContain("SECRET");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("SECRET");
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ reason: "failed", step: "extract", timedOut: false }), expect.any(String));
  });

  test("stops an extraction at the time budget", async () => {
    const extract = vi.fn((_file: Buffer, _mime: string, signal: AbortSignal) =>
      new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
    );
    const previewer = new OfficePreviewer({ storage: storageOf(Buffer.from("x")), timeoutMs: 20, extract });

    const failure = await failureOf(previewer.preview({ storageKey: "k", mimeType: DOCX_MIME_TYPE }, context));

    expect(failure.reason).toBe("failed");
    expect(failure.step).toBe("extract");
  });

  test("answers busy when no slot becomes free in time, and gives the slot back after each call", async () => {
    let finish: () => void = () => {};
    const extract = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ kind: "document", blocks: [], truncated: false }); }))
      .mockResolvedValue({ kind: "document", blocks: [], truncated: false });
    const previewer = new OfficePreviewer({ storage: storageOf(Buffer.from("x")), maxConcurrent: 1, queueTimeoutMs: 20, extract });
    const source = { storageKey: "k", mimeType: DOCX_MIME_TYPE };

    const first = previewer.preview(source, context);
    await vi.waitFor(() => expect(extract).toHaveBeenCalledTimes(1));
    expect((await failureOf(previewer.preview(source, context))).reason).toBe("busy");

    finish();
    await first;
    await expect(previewer.preview(source, context)).resolves.toEqual({ kind: "document", blocks: [], truncated: false });
  });

  test("throws the reason of the caller's signal when the caller goes away", async () => {
    const controller = new AbortController();
    const extract = vi.fn(async () => {
      controller.abort(new Error("caller closed"));
      throw new OfficeExtractError("stopped");
    });
    const previewer = new OfficePreviewer({ storage: storageOf(Buffer.from("x")), extract });

    await expect(previewer.preview({ storageKey: "k", mimeType: DOCX_MIME_TYPE }, { ...context, signal: controller.signal }))
      .rejects.toThrow("caller closed");
  });

  test("passes a storage failure through, so the route answers it as an unexpected error", async () => {
    const storage = { openReadStream: vi.fn(async () => { throw new Error("bucket down"); }) };
    const previewer = new OfficePreviewer({ storage });
    await expect(previewer.preview({ storageKey: "k", mimeType: DOCX_MIME_TYPE }, context)).rejects.toThrow("bucket down");
  });
});
