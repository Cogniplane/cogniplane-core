import { Readable } from "node:stream";
import { mkdtemp, rm, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, expect, onTestFinished, vi } from "vitest";
import { DeleteObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";

import { BucketArtifactStorage, LocalArtifactStorage, type BucketArtifactUploader } from "./artifact-storage.js";

function makeMemoryUploader(objects: Map<string, Buffer>): BucketArtifactUploader {
  return async ({ bucketName, key, body }) => {
    const chunks: Buffer[] = [];
    for await (const chunk of body) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    objects.set(`${bucketName}/${key}`, Buffer.concat(chunks));
  };
}

test("local artifact storage writes and reads back file content", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cogniplane-artifact-storage-test-"));
  onTestFinished(async () => {
        await rm(root, { recursive: true, force: true });
      });

  const storage = new LocalArtifactStorage(root);
  const stored = await storage.put({
    storageKey: "user/session/file.txt",
    stream: Readable.from(["hello artifacts"])
  });

  expect(stored.storageBackend).toBe("local");
  expect(stored.fileSizeBytes).toBe("hello artifacts".length);
  expect(stored.checksumSha256).toMatch(/^[a-f0-9]{64}$/);

  const handle = await storage.openReadStream(stored.storageKey);
  const chunks: Buffer[] = [];
  for await (const chunk of handle.stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  expect(handle.fileSizeBytes).toBe("hello artifacts".length);
  expect(Buffer.concat(chunks).toString("utf8")).toBe("hello artifacts");
});

test("bucket artifact storage uploads and downloads through the configured key prefix", async () => {
  const objects = new Map<string, Buffer>();
  const client = {
    async send(command: unknown) {
      if (command instanceof GetObjectCommand) {
        const input = command.input;
        const stored = objects.get(`${input.Bucket}/${input.Key}`);
        if (!stored) {
          throw new Error("Missing object");
        }

        return {
          Body: Readable.from([stored]),
          ContentLength: stored.length
        };
      }

      throw new Error("Unexpected command");
    }
  };

  const storage = new BucketArtifactStorage({
    client,
    bucketName: "artifact-bucket",
    keyPrefix: "tenant-a",
    uploader: makeMemoryUploader(objects)
  });

  const stored = await storage.put({
    storageKey: "user/session/file.txt",
    stream: Readable.from(["hello bucket"])
  });

  expect(stored.storageBackend).toBe("bucket");
  expect(stored.fileSizeBytes).toBe("hello bucket".length);
  expect(stored.checksumSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(objects.get("artifact-bucket/tenant-a/user/session/file.txt")?.toString("utf8")).toBe("hello bucket");

  const handle = await storage.openReadStream("user/session/file.txt");
  const chunks: Buffer[] = [];
  for await (const chunk of handle.stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  expect(handle.fileSizeBytes).toBe("hello bucket".length);
  expect(Buffer.concat(chunks).toString("utf8")).toBe("hello bucket");
});

test("local storage rejects storage keys that escape the root", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cogniplane-as-test-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const storage = new LocalArtifactStorage(root);
  await expect(() =>
        storage.put({
          storageKey: "../escape.txt",
          stream: Readable.from(["x"])
        })).rejects.toThrow(/Invalid storage key/);
});

test("local storage cleans up partial file on stream error during put", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cogniplane-as-test-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const storage = new LocalArtifactStorage(root);

  const target = path.join(root, "user/s/broken.txt");
  const failingStream = new Readable({ read() {} });
  const pending = storage.put({ storageKey: "user/s/broken.txt", stream: failingStream });
  const rejected = expect(pending).rejects.toThrow(/source failed/);
  try {
    failingStream.push("partial content");
    await vi.waitFor(async () => expect(await readFile(target, "utf8")).toBe("partial content"));
    failingStream.destroy(new Error("source failed"));
    await rejected;
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    failingStream.destroy(new Error("source failed"));
    await pending.catch(() => undefined);
  }
});

test("bucket storage uploads under bucketName when no key prefix is set", async () => {
  const objects = new Map<string, Buffer>();
  const client = {
    async send() {
      throw new Error("unexpected command");
    }
  };
  const storage = new BucketArtifactStorage({
    client,
    bucketName: "bkt",
    uploader: makeMemoryUploader(objects)
  });

  await storage.put({
    storageKey: "u/s/file.txt",
    stream: Readable.from(["body"])
  });

  // Stored at the bare key (no prefix segment, no leading slash)
  expect(objects.has("bkt/u/s/file.txt")).toBeTruthy();
});

test("bucket storage strips leading slashes and surrounding whitespace from prefix", async () => {
  const uploadedKeys: string[] = [];
  const client = {
    async send() {
      throw new Error("unexpected command");
    }
  };
  const storage = new BucketArtifactStorage({
    client,
    bucketName: "bkt",
    keyPrefix: "  /tenant-a/",
    uploader: async ({ key, body }) => {
      for await (const _chunk of body) { /* drain */ }
      uploadedKeys.push(key);
    }
  });
  await storage.put({
    storageKey: "/u/s/file.txt", // leading slash should also be stripped
    stream: Readable.from(["x"])
  });
  expect(uploadedKeys).toContain("tenant-a/u/s/file.txt");
});

test("bucket storage GetObject body that uses transformToWebStream is supported", async () => {
  // Simulates the AWS SDK browser/runtime body shape (Web ReadableStream).
  const webReadable = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(new TextEncoder().encode("from-web"));
      ctrl.close();
    }
  });
  const objects = new Map<string, Buffer>();
  const client = {
    async send(command: unknown) {
      if (command instanceof GetObjectCommand) {
        return {
          Body: { transformToWebStream: () => webReadable },
          ContentLength: 8
        };
      }
      throw new Error("unexpected");
    }
  };
  const storage = new BucketArtifactStorage({ client, bucketName: "bkt", uploader: makeMemoryUploader(objects) });
  await storage.put({ storageKey: "k", stream: Readable.from(["seed"]) });

  const handle = await storage.openReadStream("k");
  const chunks: Buffer[] = [];
  for await (const chunk of handle.stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  expect(Buffer.concat(chunks).toString("utf8")).toBe("from-web");
});

test("bucket storage throws when GetObject body cannot be turned into a Node stream", async () => {
  const objects = new Map<string, Buffer>();
  const client = {
    async send(command: unknown) {
      if (command instanceof GetObjectCommand) {
        return { Body: { weirdShape: true }, ContentLength: 0 };
      }
      throw new Error("unexpected");
    }
  };
  const storage = new BucketArtifactStorage({ client, bucketName: "bkt", uploader: makeMemoryUploader(objects) });
  await storage.put({ storageKey: "k2", stream: Readable.from(["x"]) });
  await expect(() => storage.openReadStream("k2")).rejects.toThrow(/Unsupported bucket object body stream/);
});

test("local storage delete removes the object; missing key is a no-op", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cogniplane-as-del-test-"));
  onTestFinished(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const storage = new LocalArtifactStorage(root);
  await storage.put({ storageKey: "u/s/f.txt", stream: Readable.from(["bytes"]) });

  await storage.delete("u/s/f.txt");
  await expect(storage.openReadStream("u/s/f.txt")).rejects.toThrow();

  // Idempotent: deleting a key that no longer exists must not throw.
  await expect(storage.delete("u/s/f.txt")).resolves.toBeUndefined();
});

test("bucket storage delete issues DeleteObjectCommand with the prefixed key", async () => {
  const deletedKeys: Array<{ Bucket?: string; Key?: string }> = [];
  const client = {
    async send(command: unknown) {
      if (command instanceof DeleteObjectCommand) {
        deletedKeys.push({ Bucket: command.input.Bucket, Key: command.input.Key });
        return {};
      }
      throw new Error("Unexpected command");
    }
  };

  const storage = new BucketArtifactStorage({
    client,
    bucketName: "artifact-bucket",
    keyPrefix: "tenant-a"
  });

  await storage.delete("user/session/file.txt");

  // Prefix applied exactly once — must match the key put() would have written.
  expect(deletedKeys).toEqual([
    { Bucket: "artifact-bucket", Key: "tenant-a/user/session/file.txt" }
  ]);
});

test("bucket storage put rejects cleanly when the source stream closes prematurely without an error", async () => {
  const source = new Readable({
    read() {
      this.push(Buffer.from("abc"));
      this.destroy();
    }
  });
  const storage = new BucketArtifactStorage({
    client: { async send() { return {}; } },
    bucketName: "bkt",
    uploader: async ({ body }) => {
      for await (const chunk of body) {
        void chunk;
      }
    }
  });

  await expect(storage.put({ storageKey: "premature.bin", stream: source })).rejects.toThrow();
});

test("bucket storage put destroys the source stream when the uploader rejects immediately", async () => {
  const source = new Readable({
    read() {
      this.push(Buffer.from("chunk"));
    }
  });
  const storage = new BucketArtifactStorage({
    client: { async send() { return {}; } },
    bucketName: "bkt",
    uploader: async () => {
      throw new Error("s3 rejected upload");
    }
  });

  await expect(storage.put({ storageKey: "reject.bin", stream: source })).rejects.toThrow("s3 rejected upload");
  expect(source.destroyed).toBe(true);
});

test("bucket storage default multipart uploader fails promptly and destroys a stalled 6 MiB source on S3 error", async () => {
  let pushed = false;
  const source = new Readable({
    read() {
      if (pushed) return;
      pushed = true;
      // Push > 5 MiB so `@aws-sdk/lib-storage` enters multipart mode, then stall without EOF.
      this.push(Buffer.alloc(6 * 1024 * 1024, 0x61));
    }
  });
  const storage = new BucketArtifactStorage({
    client: {
      config: { requestChecksumCalculation: async () => "WHEN_REQUIRED" },
      async send() {
        throw new Error("CreateMultipartUpload denied");
      }
    } as never,
    bucketName: "bkt"
  });

  await expect(storage.put({ storageKey: "stalled-mpu.bin", stream: source })).rejects.toThrow(
    "CreateMultipartUpload denied"
  );
  expect(source.destroyed).toBe(true);
});
