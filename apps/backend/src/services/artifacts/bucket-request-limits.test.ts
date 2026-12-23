// The request limits of the real S3 client (createBucketClient), against a
// local HTTP stub of S3 that stalls. A stall must reject and must not leave
// its socket open.

import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { buffer } from "node:stream/consumers";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { createTestConfig } from "../../test-helpers/test-config.js";
import { BucketArtifactStorage, createBucketClient, type BucketRequestLimits } from "./artifact-storage.js";

/** Short limits, so a test does not wait 30 seconds for each request. */
const FAST_LIMITS: BucketRequestLimits = { connectionTimeout: 500, requestTimeout: 600, socketTimeout: 600 };
const BODY = Buffer.from("A short report.\n");

/** A local S3 endpoint (path style). It records its open sockets. */
class BucketStub {
  mode: "ok" | "stall-headers" | "stall-body" = "ok";
  requests = 0;
  readonly sockets = new Set<Socket>();
  private readonly server: Server;

  constructor() {
    this.server = createServer((_request, response) => this.handle(response));
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private handle(response: ServerResponse): void {
    this.requests += 1;
    if (this.mode === "stall-headers") return;
    const length = this.mode === "ok" ? BODY.length : BODY.length * 10;
    response.writeHead(200, { "Content-Type": "text/plain", "Content-Length": String(length) });
    if (this.mode === "ok") response.end(BODY);
    else response.write(BODY.subarray(0, 8));
  }
}

let stub: BucketStub;
let client: ReturnType<typeof createBucketClient>;
let storage: BucketArtifactStorage;

beforeEach(async () => {
  stub = new BucketStub();
  client = createBucketClient(createTestConfig({
    ARTIFACT_BUCKET_REGION: "us-east-1",
    ARTIFACT_BUCKET_ENDPOINT: await stub.listen(),
    ARTIFACT_BUCKET_FORCE_PATH_STYLE: true,
    ARTIFACT_BUCKET_ACCESS_KEY_ID: "test-access-key",
    ARTIFACT_BUCKET_SECRET_ACCESS_KEY: "test-secret-key"
  }), FAST_LIMITS);
  storage = new BucketArtifactStorage({ client, bucketName: "uploads" });
});

afterEach(async () => {
  client.destroy();
  await stub.close();
});

const noOpenSocket = () => vi.waitFor(() => expect(stub.sockets.size).toBe(0), { timeout: 5_000 });

test("a response within the limits is read in full", async () => {
  const { stream } = await storage.openReadStream("report.txt");
  expect(await buffer(stream)).toEqual(BODY);
});

test("a bucket that never sends the first byte rejects with TimeoutError and leaves no socket open", async () => {
  stub.mode = "stall-headers";
  await expect(storage.openReadStream("report.txt")).rejects.toMatchObject({ name: "TimeoutError" });
  expect(stub.requests).toBeGreaterThanOrEqual(1);
  await noOpenSocket();
}, 15_000);

test("a body that stalls rejects the read and leaves no socket open", async () => {
  stub.mode = "stall-body";
  const { stream } = await storage.openReadStream("report.txt");
  await expect(buffer(stream)).rejects.toThrow();
  await noOpenSocket();
}, 15_000);
