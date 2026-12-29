import { DeleteObjectCommand, GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";

import type { AppConfig } from "../../config.js";

export type StoredArtifact = {
  storageBackend: "local" | "bucket";
  storageKey: string;
  fileSizeBytes: number;
  checksumSha256: string;
};

export type ArtifactReadHandle = {
  stream: NodeJS.ReadableStream;
  fileSizeBytes: number;
};

export interface ArtifactStorage {
  readonly backend: "local" | "bucket";
  put(input: { storageKey: string; stream: Readable }): Promise<StoredArtifact>;
  openReadStream(storageKey: string, options?: { signal?: AbortSignal }): Promise<ArtifactReadHandle>;
  /**
   * Removes the stored object. Idempotent: a missing key is a no-op, not an
   * error, so re-runs are safe. Used to purge bytes that must not persist.
   *
   * NOTE: on a versioning-enabled bucket this deletes the current version (adds
   * a delete marker). A bucket lifecycle rule handles noncurrent versions
   * out-of-band.
   */
  delete(storageKey: string): Promise<void>;
}

type BucketClient = Pick<S3Client, "send">;

function createDigestTransform(onChunk: (size: number, chunk: Buffer) => void): Transform {
  return new Transform({
    transform(chunk, _encoding, callback) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      onChunk(buffer.length, buffer);
      callback(null, buffer);
    }
  });
}

function resolveStoragePath(root: string, storageKey: string): string {
  const resolved = path.resolve(root, storageKey);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error("Invalid storage key.");
  }

  return resolved;
}

function resolveBucketKey(prefix: string, storageKey: string): string {
  const normalizedKey = storageKey.replace(/^\/+/, "");
  const normalizedPrefix = prefix.trim().replace(/^\/+|\/+$/g, "");
  return normalizedPrefix ? `${normalizedPrefix}/${normalizedKey}` : normalizedKey;
}

function toNodeReadableStream(body: unknown): NodeJS.ReadableStream {
  if (body && typeof body === "object" && "pipe" in body && typeof body.pipe === "function") {
    return body as NodeJS.ReadableStream;
  }

  if (
    body &&
    typeof body === "object" &&
    "transformToWebStream" in body &&
    typeof body.transformToWebStream === "function"
  ) {
    return Readable.fromWeb(
      (body as { transformToWebStream(): ReadableStream }).transformToWebStream() as NodeReadableStream
    );
  }

  throw new Error("Unsupported bucket object body stream.");
}

export class LocalArtifactStorage implements ArtifactStorage {
  readonly backend = "local" as const;

  constructor(private readonly root: string) {}

  async put(input: { storageKey: string; stream: Readable }): Promise<StoredArtifact> {
    const targetPath = resolveStoragePath(this.root, input.storageKey);
    await mkdir(path.dirname(targetPath), { recursive: true });

    let fileSizeBytes = 0;
    const hash = createHash("sha256");
    const digest = createDigestTransform((size, chunk) => {
      fileSizeBytes += size;
      hash.update(chunk);
    });

    try {
      await pipeline(input.stream, digest, createWriteStream(targetPath, { flags: "wx" }));
    } catch (error) {
      await rm(targetPath, { force: true });
      throw error;
    }

    return {
      storageBackend: this.backend,
      storageKey: input.storageKey,
      fileSizeBytes,
      checksumSha256: hash.digest("hex")
    };
  }

  async openReadStream(storageKey: string, options?: { signal?: AbortSignal }): Promise<ArtifactReadHandle> {
    options?.signal?.throwIfAborted();
    const targetPath = resolveStoragePath(this.root, storageKey);
    const info = await stat(targetPath);
    return {
      stream: createReadStream(targetPath),
      fileSizeBytes: info.size
    };
  }

  async delete(storageKey: string): Promise<void> {
    const targetPath = resolveStoragePath(this.root, storageKey);
    // force: a missing file is a no-op, so a re-run (or a never-persisted key)
    // doesn't throw.
    await rm(targetPath, { force: true });
  }
}

export type BucketArtifactUploader = (input: {
  bucketName: string;
  key: string;
  body: Readable;
}) => Promise<void>;

// Stream uploads via `@aws-sdk/lib-storage` so Node heap stays bounded by
// multipart part size rather than buffering the entire artifact in memory.
// `queueSize: 1` avoids `@aws-sdk/lib-storage`'s multi-worker hang where idle
// sibling workers remain blocked reading from a stalled stream after a
// CreateMultipartUpload / UploadPart failure.
function defaultBucketArtifactUploader(client: BucketClient): BucketArtifactUploader {
  return async ({ bucketName, key, body }) => {
    const upload = new Upload({
      client: client as unknown as S3Client,
      queueSize: 1,
      params: {
        Bucket: bucketName,
        Key: key,
        Body: body
      }
    });
    await upload.done();
  };
}

export class BucketArtifactStorage implements ArtifactStorage {
  readonly backend = "bucket" as const;
  private readonly uploader: BucketArtifactUploader;

  constructor(
    private readonly deps: {
      client: BucketClient;
      bucketName: string;
      keyPrefix?: string;
      uploader?: BucketArtifactUploader;
    }
  ) {
    this.uploader = deps.uploader ?? defaultBucketArtifactUploader(deps.client);
  }

  async put(input: { storageKey: string; stream: Readable }): Promise<StoredArtifact> {
    const key = resolveBucketKey(this.deps.keyPrefix ?? "", input.storageKey);
    const hash = createHash("sha256");
    let fileSizeBytes = 0;
    const digestStream = createDigestTransform((size, chunk) => {
      fileSizeBytes += size;
      hash.update(chunk);
    });
    const pipelinePromise = pipeline(input.stream, digestStream);
    const uploadPromise = this.uploader({
      bucketName: this.deps.bucketName,
      key,
      body: digestStream
    }).catch((error: unknown) => {
      const err = error instanceof Error ? error : new Error(String(error));
      if (!digestStream.destroyed) digestStream.destroy(err);
      if (!input.stream.destroyed) input.stream.destroy(err);
      throw error;
    });
    // Await both together so premature source close aborts the upload and an
    // early upload rejection destroys the source stream without hanging or
    // leaking unhandled rejections.
    await Promise.all([pipelinePromise, uploadPromise]);

    return {
      storageBackend: this.backend,
      storageKey: input.storageKey,
      fileSizeBytes,
      checksumSha256: hash.digest("hex")
    };
  }

  async openReadStream(storageKey: string, options?: { signal?: AbortSignal }): Promise<ArtifactReadHandle> {
    const key = resolveBucketKey(this.deps.keyPrefix ?? "", storageKey);
    const response = await this.deps.client.send(
      new GetObjectCommand({
        Bucket: this.deps.bucketName,
        Key: key
      }),
      { abortSignal: options?.signal }
    );

    if (!response.Body) {
      throw new Error("Bucket object response was missing a body.");
    }

    return {
      stream: toNodeReadableStream(response.Body),
      fileSizeBytes: Number(response.ContentLength ?? 0)
    };
  }

  async delete(storageKey: string): Promise<void> {
    // Same key resolution as put()/openReadStream() so the prefix is applied
    // exactly once — a prefix mismatch here would silently delete the wrong key
    // (S3 delete succeeds on a nonexistent key), leaving the real object behind.
    const key = resolveBucketKey(this.deps.keyPrefix ?? "", storageKey);
    await this.deps.client.send(
      new DeleteObjectCommand({
        Bucket: this.deps.bucketName,
        Key: key
      })
    );
  }
}

/**
 * Limits of each bucket request (`@smithy/node-http-handler`). Its defaults
 * have none: a slow bucket held a socket of the 50 per client.
 *
 * - `connectionTimeout`: the TCP and TLS connection.
 * - `requestTimeout` with `throwOnRequestTimeout`: from the start of the
 *   request to the response headers, so also the wait for the first byte, and
 *   for a PUT the time to send the body. Without `throwOnRequestTimeout` the
 *   handler only logs a warning. The timer stops at the headers: it does not
 *   bound the body of a GET.
 * - `socketTimeout`: the longest time with no data on the socket, also while
 *   the body of a response streams. The handler then destroys the response,
 *   so a stalled download frees its socket.
 *
 * A timeout rejects with `TimeoutError`.
 */
export type BucketRequestLimits = { connectionTimeout: number; requestTimeout: number; socketTimeout: number };

export const BUCKET_REQUEST_LIMITS: BucketRequestLimits = {
  connectionTimeout: 5_000,
  requestTimeout: 30_000,
  socketTimeout: 30_000
};

type BucketClientConfig = Pick<
  AppConfig,
  | "ARTIFACT_BUCKET_REGION"
  | "ARTIFACT_BUCKET_ENDPOINT"
  | "ARTIFACT_BUCKET_FORCE_PATH_STYLE"
  | "ARTIFACT_BUCKET_ACCESS_KEY_ID"
  | "ARTIFACT_BUCKET_SECRET_ACCESS_KEY"
  | "ARTIFACT_BUCKET_SESSION_TOKEN"
>;

/** The S3 client of artifact and skill bundle storage, with BUCKET_REQUEST_LIMITS. */
export function createBucketClient(config: BucketClientConfig, limits: BucketRequestLimits = BUCKET_REQUEST_LIMITS): S3Client {
  return new S3Client({
    region: config.ARTIFACT_BUCKET_REGION,
    endpoint: config.ARTIFACT_BUCKET_ENDPOINT,
    forcePathStyle: config.ARTIFACT_BUCKET_FORCE_PATH_STYLE,
    credentials: config.ARTIFACT_BUCKET_ACCESS_KEY_ID
      ? {
          accessKeyId: config.ARTIFACT_BUCKET_ACCESS_KEY_ID,
          secretAccessKey: config.ARTIFACT_BUCKET_SECRET_ACCESS_KEY as string,
          sessionToken: config.ARTIFACT_BUCKET_SESSION_TOKEN
        }
      : undefined,
    // The client builds its NodeHttpHandler from these options.
    requestHandler: { ...limits, throwOnRequestTimeout: true }
  });
}

export function createArtifactStorage(config: AppConfig): ArtifactStorage {
  if (config.ARTIFACT_STORAGE_BACKEND === "local") {
    return new LocalArtifactStorage(config.ARTIFACT_STORAGE_ROOT);
  }

  const client = createBucketClient(config);

  return new BucketArtifactStorage({
    client,
    bucketName: config.ARTIFACT_BUCKET_NAME as string,
    keyPrefix: config.ARTIFACT_BUCKET_PREFIX
  });
}
