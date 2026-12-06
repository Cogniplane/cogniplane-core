import type { FastifyReply } from "fastify";
import { expect, test } from "vitest";

import { PdfPreviewError } from "../services/artifacts/pdf-page-previewer.js";
import { pdfPageNumberSchema, pdfPreviewFailure } from "./pdf-preview-responses.js";

function fakeReply() {
  const sent: { status?: number; headers: Record<string, unknown> } = { headers: {} };
  const reply = {
    code(status: number) {
      sent.status = status;
      return reply;
    },
    header(name: string, value: unknown) {
      sent.headers[name] = value;
      return reply;
    }
  };
  return { reply: reply as unknown as FastifyReply, sent };
}

const open = new AbortController().signal;

test.each([
  ["too_large", 422, "pdf_preview_too_large"],
  ["failed", 422, "pdf_preview_failed"],
  ["busy", 503, "pdf_preview_busy"]
] as const)("a %s preview gets status %i with a fixed code and text", (reason, status, code) => {
  const { reply, sent } = fakeReply();

  const payload = pdfPreviewFailure(reply, new PdfPreviewError(reason, "pdftoppm /tmp/x/input.pdf"), open);

  expect(sent.status).toBe(status);
  expect(payload.error).toBe(code);
  expect(payload.message).toBeTruthy();
  expect(JSON.stringify(payload)).not.toContain("/tmp/x");
  expect(sent.headers["retry-after"]).toBe(reason === "busy" ? 2 : undefined);
});

test("a caller that closed the request is answered outside the server error range", () => {
  const { reply, sent } = fakeReply();

  // The previewer throws the abort reason, which is not a preview error.
  const payload = pdfPreviewFailure(reply, new DOMException("aborted", "AbortError"), AbortSignal.abort());

  expect(sent.status).toBe(499);
  expect(payload).toEqual({ error: "pdf_preview_cancelled" });
});

test("an error that is not a preview failure is thrown again for the error handler", () => {
  const { reply, sent } = fakeReply();
  const unexpected = new Error("bucket is down");

  expect(() => pdfPreviewFailure(reply, unexpected, open)).toThrow(unexpected);
  expect(sent.status).toBeUndefined();
});

test("the page number of a route accepts whole pages of the preview only", () => {
  expect(pdfPageNumberSchema.parse("1")).toBe(1);
  expect(pdfPageNumberSchema.parse("200")).toBe(200);
  for (const value of ["0", "201", "-3", "1.5", "abc", ""]) {
    expect(pdfPageNumberSchema.safeParse(value).success, value).toBe(false);
  }
});
