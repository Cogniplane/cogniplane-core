import type { Artifact } from "@cogniplane/shared-types";

import { ApiError, buildApiUrl } from "./api-client";
import { createArtifactDownload, deleteArtifact } from "./artifact-api";

export const MAX_BATCH_FILES = 20;
export const MAX_EXPORT_BYTES = 32 * 1024 * 1024;
const EXPORT_DEADLINE_MS = 10 * 60_000;
export type BatchFile = Pick<Artifact, "artifactId" | "artifactName" | "fileSizeBytes">;
export type FileResult = { file: BatchFile; success: boolean; message: string };
type Report = (result: FileResult) => void;

function checkBatch(files: BatchFile[]) {
  if (files.length > MAX_BATCH_FILES) throw new RangeError("Too many files selected.");
}

function failureMessage(error: unknown) {
  if (error instanceof ApiError) {
    if (error.code === "artifact_busy") return "Processing. Try again when the file is ready.";
    if (error.code === "artifact_not_ready") return "Unavailable for download.";
    if ([403, 404, 409, 410].includes(error.status)) return "Unavailable or access changed.";
    if (error.status === 429) return "Too many requests. Try again later.";
  }
  return "Request failed. Try again.";
}

export async function deleteArtifacts(files: BatchFile[], signal: AbortSignal, report: Report) {
  checkBatch(files);
  for (const file of files) {
    if (signal.aborted) {
      report({ file, success: false, message: "Skipped." });
      continue;
    }
    // Finish the current delete so Stop can report its outcome.
    try {
      await deleteArtifact(file.artifactId, AbortSignal.timeout(30_000));
      report({ file, success: true, message: "Deleted." });
    } catch (error) {
      report({ file, success: false, message: failureMessage(error) });
    }
  }
}

class ExportLimitError extends Error {}

// Use a flat, numbered name so duplicate and legacy path-like names extract safely.
function zipName(index: number, name: string) {
  const base = name.split(/[\\/]/u).pop() ?? "";
  const safe = base.replace(/[^\p{L}\p{N} ._()-]/gu, "_").trim().replace(/[. ]+$/u, "");
  const extension = /\.[a-z0-9_-]{1,16}$/iu.exec(safe)?.[0] ?? "";
  const stem = safe.slice(0, safe.length - extension.length);
  const short = Array.from(stem).slice(0, 60 - extension.length).join("");
  return `${String(index + 1).padStart(2, "0")}-${short || "artifact"}${extension}`;
}

async function readFile(file: BatchFile, space: Uint8Array, signal: AbortSignal) {
  const handle = await createArtifactDownload(file.artifactId, signal);
  const response = await fetch(buildApiUrl(handle.url), {
    signal, cache: "no-store", credentials: "omit", redirect: "error"
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new ApiError({ method: "GET", path: "/downloads", status: response.status, message: "Download failed." });
  }
  if (Number(response.headers.get("content-length")) > space.length) {
    await response.body.cancel();
    throw new ExportLimitError();
  }
  const reader = response.body.getReader();
  let size = 0;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      if (chunk.value.length > space.length - size) {
        await reader.cancel();
        throw new ExportLimitError();
      }
      space.set(chunk.value, size);
      size += chunk.value.length;
    }
    return size;
  } finally {
    reader.releaseLock();
  }
}

export async function exportArtifacts(files: BatchFile[], signal: AbortSignal, report: Report): Promise<Blob | null> {
  checkBatch(files);
  const { default: JSZip } = await import("jszip");
  const zip = new JSZip();
  const data = new Uint8Array(MAX_EXPORT_BYTES);
  let used = 0;
  const included: BatchFile[] = [];
  const deadline = AbortSignal.timeout(EXPORT_DEADLINE_MS);
  const transfer = AbortSignal.any([signal, deadline]);

  for (const [index, file] of files.entries()) {
    signal.throwIfAborted();
    try {
      transfer.throwIfAborted();
      if (file.fileSizeBytes > data.length - used) throw new ExportLimitError();
      const size = await readFile(file, data.subarray(used), transfer);
      zip.file(zipName(index, file.artifactName), data.subarray(used, used + size));
      used += size;
      included.push(file);
    } catch (error) {
      signal.throwIfAborted();
      let message = failureMessage(error);
      if (error instanceof ExportLimitError) message = "Exceeds the remaining 32 MiB export budget.";
      if (deadline.aborted) message = "Export time limit reached. Retry with fewer files.";
      report({ file, success: false, message });
    }
  }

  signal.throwIfAborted();
  if (!included.length) return null;
  const blob = await zip.generateAsync({ type: "blob", compression: "STORE" });
  signal.throwIfAborted();
  for (const file of included) report({ file, success: true, message: "Included in ZIP." });
  return blob;
}
