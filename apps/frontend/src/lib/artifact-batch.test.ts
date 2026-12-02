import JSZip from "jszip";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "./api-client";
import { createArtifactDownload, deleteArtifact } from "./artifact-api";
import { deleteArtifacts, exportArtifacts, MAX_BATCH_FILES, MAX_EXPORT_BYTES } from "./artifact-batch";

vi.mock("./artifact-api", () => ({ createArtifactDownload: vi.fn(), deleteArtifact: vi.fn() }));
const file = (id: string) => ({ artifactId: id, artifactName: "../same.txt", fileSizeBytes: 1 });
const fresh = () => new AbortController();
const handle = (id: string) => ({ token: id, url: `/downloads/${id}`, expiresAt: new Date().toISOString() });
afterEach(() => { vi.resetAllMocks(); vi.unstubAllGlobals(); });

it("packages only successful downloads with distinct flat names after issuance and redemption checks", async () => {
  vi.mocked(createArtifactDownload).mockImplementation(async id => {
    if (id === "blocked") throw new ApiError({ status: 409, code: "artifact_not_ready", method: "POST", path: "", message: "" });
    return handle(id);
  });
  const fetcher = vi.fn(async (url: string) => url.endsWith("/revoked")
    ? new Response("Denied", { status: 404 }) : new Response(url.split("/").pop()));
  vi.stubGlobal("fetch", fetcher);
  const files = ["one", "blocked", "revoked", "two"].map(file);
  const report = vi.fn();
  const blob = await exportArtifacts(files, fresh().signal, report);
  const zip = await JSZip.loadAsync(await blob!.arrayBuffer());
  expect(Object.keys(zip.files)).toEqual(["01-same.txt", "04-same.txt"]);
  expect(await zip.file("01-same.txt")!.async("string")).toBe("one");
  expect(await zip.file("04-same.txt")!.async("string")).toBe("two");
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(report.mock.calls.map(([r]) => [r.file.artifactId, r.success])).toEqual([
    ["blocked", false], ["revoked", false], ["one", true], ["two", true]
  ]);
});

it("checks both the reported length and the streamed bytes against the remaining budget", async () => {
  vi.mocked(createArtifactDownload).mockImplementation(async id => handle(id));
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(new Response("ok"))
    .mockResolvedValueOnce(new Response("short", { headers: { "content-length": String(MAX_EXPORT_BYTES) } }))
    .mockResolvedValueOnce(new Response(new Uint8Array(MAX_EXPORT_BYTES), { headers: { "content-length": "1" } })));
  const report = vi.fn();
  const files = [file("fit"), { ...file("oversize"), fileSizeBytes: MAX_EXPORT_BYTES }, file("header"), file("stream")];
  const blob = await exportArtifacts(files, fresh().signal, report);
  expect(vi.mocked(createArtifactDownload).mock.calls.map(([id]) => id)).toEqual(["fit", "header", "stream"]);
  expect(Object.keys((await JSZip.loadAsync(await blob!.arrayBuffer())).files)).toEqual(["01-same.txt"]);
  expect(report.mock.calls.filter(([r]) => !r.success).map(([r]) => r.file.artifactId)).toEqual(["oversize", "header", "stream"]);
});

it("discards the export on cancel and stops requesting tokens", async () => {
  const controller = fresh();
  vi.mocked(createArtifactDownload).mockResolvedValue(handle("one"));
  vi.stubGlobal("fetch", vi.fn(async () => { controller.abort(); return new Response("one"); }));
  const report = vi.fn();
  await expect(exportArtifacts(["one", "two"].map(file), controller.signal, report)).rejects.toThrow();
  expect(createArtifactDownload).toHaveBeenCalledTimes(1);
  expect(report).not.toHaveBeenCalled();
});

it("bounds both operations and allows an in-flight delete to finish when stopped", async () => {
  const controller = fresh();
  const report = vi.fn();
  const files = Array.from({ length: MAX_BATCH_FILES + 1 }, (_, i) => file(String(i)));
  for (const run of [deleteArtifacts, exportArtifacts]) {
    await expect(run(files, controller.signal, report)).rejects.toThrow(RangeError);
  }
  vi.mocked(deleteArtifact).mockImplementationOnce(async () => { controller.abort(); });
  await deleteArtifacts(files.slice(0, 2), controller.signal, report);
  expect(deleteArtifact).toHaveBeenCalledTimes(1);
  expect(report.mock.calls.map(([r]) => [r.file.artifactId, r.message])).toEqual([["0", "Deleted."], ["1", "Skipped."]]);
});

it("preserves a long filename's extension and skips unstarted files at the export deadline", async () => {
  const deadline = fresh();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  try {
    vi.mocked(createArtifactDownload).mockResolvedValue(handle("one"));
    vi.stubGlobal("fetch", vi.fn(async () => { deadline.abort(); return new Response("ready"); }));
    const files = [{ ...file("one"), artifactName: "x".repeat(150) + ".pdf" }, file("late")];
    const report = vi.fn();
    const blob = await exportArtifacts(files, fresh().signal, report);
    const zip = await JSZip.loadAsync(await blob!.arrayBuffer());
    expect(Object.keys(zip.files)).toEqual(["01-" + "x".repeat(56) + ".pdf"]);
    expect(createArtifactDownload).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith({ file: files[1], success: false, message: "Export time limit reached. Retry with fewer files." });
  } finally {
    timeout.mockRestore();
  }
});
