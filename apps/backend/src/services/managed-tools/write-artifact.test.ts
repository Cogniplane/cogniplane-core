import { Readable } from "node:stream";
import { test, expect } from "vitest";

import type { ArtifactRecord } from "../artifacts/artifact-store.js";
import type { ToolExecutionContext } from "../auth/tool-execution-context-store.js";

import { createWriteArtifactTool, inferMimeType } from "./write-artifact.js";

function ctx(o: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    toolContextId: "ctx-1",
    tenantId: "t",
    sessionId: "s",
    userId: "u",
    runtimeId: "rt",
    runtimePolicyId: "default",
    messageId: "m1",
    credentialEnvelope: {},
    metadata: {},
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    createdAt: new Date().toISOString(),
    ...o
  };
}

function makeDeps(opts: {
  putReturns?: Partial<{ storageBackend: "local" | "bucket"; storageKey: string; fileSizeBytes: number; checksumSha256: string }>;
  artifactReturns?: Partial<ArtifactRecord>;
  putThrows?: boolean;
  createThrows?: boolean;
  /** The audit insert in the artifact's transaction fails, so no row commits. */
  auditThrows?: boolean;
  readRuntimeFile?: (s: string, r: string, p: string) => Promise<Uint8Array>;
  artifactMaxBytes?: number;
} = {}) {
  const auditCalls: unknown[] = [];
  const artifactCalls: unknown[] = [];
  const storageCalls: Array<{ storageKey: string }> = [];
  const deleteCalls: string[] = [];
  const deps: Parameters<typeof createWriteArtifactTool>[0] = {
    artifacts: {
      async createGenerated(input, audit) {
        artifactCalls.push(input);
        if (opts.createThrows) throw new Error("artifact create failed");
        const artifact: ArtifactRecord = {
          id: 1,
          artifactId: "a-1",
          sessionId: input.sessionId,
          userId: input.userId,
          artifactType: input.artifactType,
          sourceArtifactId: input.sourceArtifactId ?? null,
          artifactName: input.artifactName,
          tags: input.tags ?? [],
          description: input.description ?? "",
          mimeType: input.mimeType,
          storageBackend: input.storageBackend,
          storageKey: input.storageKey,
          fileSizeBytes: input.fileSizeBytes,
          checksumSha256: input.checksumSha256,
          status: input.status,
          createdByType: input.createdByType,
          createdByRef: input.createdByRef ?? null,
          detail: input.detail ?? {},
          createdAt: "now",
          updatedAt: "now",
          ...opts.artifactReturns
        };
        if (opts.auditThrows) throw new Error("audit insert failed");
        auditCalls.push(audit(artifact));
        return artifact;
      }
    },
    storage: {
      async put(input) {
        storageCalls.push({ storageKey: input.storageKey });
        if (opts.putThrows) throw new Error("storage put failed");
        for await (const _ of input.stream) {
          // Drain the stream so the buffer is consumed.
        }
        return {
          storageBackend: opts.putReturns?.storageBackend ?? "local",
          storageKey: opts.putReturns?.storageKey ?? input.storageKey,
          fileSizeBytes: opts.putReturns?.fileSizeBytes ?? 4,
          checksumSha256: opts.putReturns?.checksumSha256 ?? "stored-csum"
        };
      },
      async openReadStream() {
        return { stream: Readable.from([]), fileSizeBytes: 0 };
      },
      async delete(storageKey) {
        deleteCalls.push(storageKey);
      }
    },
    artifactMaxBytes: opts.artifactMaxBytes ?? 10_000_000,
    readRuntimeFile: opts.readRuntimeFile
  };
  return {
    auditCalls,
    artifactCalls,
    storageCalls,
    deleteCalls,
    deps
  };
}

const tool = (deps: ReturnType<typeof makeDeps>["deps"]) =>
  createWriteArtifactTool(deps).find(
    (x) => x.name === "write_artifact"
  )!;

test("inferMimeType: returns text/plain for filenames without extension", () => {
  expect(inferMimeType("README")).toBe("text/plain");
});

test("inferMimeType: returns mapped mime for known extensions and is case-insensitive", () => {
  expect(inferMimeType("a.PY")).toBe("text/x-python");
  expect(inferMimeType("a.json")).toBe("application/json");
  expect(inferMimeType("img.PNG")).toBe("image/png");
});

test("inferMimeType: unknown extensions fall back to text/plain", () => {
  expect(inferMimeType("a.unknownext")).toBe("text/plain");
});

test("write_artifact: requires name", async () => {
  const { deps } = makeDeps();
  await expect(() => tool(deps).handler({ context: ctx(), arguments: { content: "x" } })).rejects.toThrow(/name is required/);
});

test.each([
  ["NUL", "report\0.txt"],
  ["a control character", "re\nport.txt"],
  ["a C1 control character", "re\u0085port.txt"],
  ["a bidirectional override", "report\u202Etxt.exe"]
])("write_artifact: rejects a name with %s before reading or storing anything", async (_label, name) => {
  let readCalls = 0;
  const { deps, storageCalls, artifactCalls, auditCalls } = makeDeps({
    readRuntimeFile: async () => {
      readCalls += 1;
      return new TextEncoder().encode("from-disk");
    }
  });

  // The error is a ToolCallError, so the gateway relays its message to the model.
  await expect(() =>
    tool(deps).handler({ context: ctx(), arguments: { name, content: "hi" } })
  ).rejects.toMatchObject({ name: "ToolCallError", message: expect.stringContaining("Artifact name must not contain") });
  await expect(() =>
    tool(deps).handler({ context: ctx(), arguments: { name, filePath: "./x" } })
  ).rejects.toMatchObject({ name: "ToolCallError" });

  expect(readCalls).toBe(0);
  expect(storageCalls).toEqual([]);
  expect(artifactCalls).toEqual([]);
  expect(auditCalls).toEqual([]);
});

test("write_artifact: accepts a Unicode name and one with a directory part", async () => {
  // The validator refuses controls, not characters or separators: the download
  // path reduces a name to its basename.
  const { deps, artifactCalls } = makeDeps();
  await tool(deps).handler({ context: ctx(), arguments: { name: "résumé 日本語.txt", content: "x" } });
  await tool(deps).handler({ context: ctx(), arguments: { name: "out/report.txt", content: "x" } });
  expect(artifactCalls.map((call) => (call as { artifactName: string }).artifactName)).toEqual([
    "résumé 日本語.txt",
    "out/report.txt"
  ]);
});

test("write_artifact stores normalized metadata with the artifact and its generation event", async () => {
  const { deps, artifactCalls, auditCalls } = makeDeps();
  await tool(deps).handler({
    context: ctx(),
    arguments: { name: "report.csv", content: "123", tags: [" Q4 ", "Finance"], description: "  Quarterly results  " }
  });
  expect(artifactCalls).toMatchObject([{ tags: ["q4", "finance"], description: "Quarterly results" }]);
  expect(auditCalls).toMatchObject([{ type: "artifact_generated", payload: {
    artifactId: "a-1", tagCount: 2, hasDescription: true
  } }]);
  expect(JSON.stringify(auditCalls)).not.toMatch(/finance|Quarterly results/);
});

test.each([
  { tags: ["   "] }, { tags: ["Q4", " q4 "] }, { tags: "q4" }, { tags: ["q".repeat(41)] },
  { tags: Array.from({ length: 13 }, (_, i) => String(i)) }, { tags: ["x\0y"] },
  { description: "d".repeat(1001) }, { description: "x\0y" }
])("write_artifact rejects invalid metadata before reading or saving the file", async (metadata) => {
  const { deps, storageCalls, artifactCalls, auditCalls } = makeDeps({
    readRuntimeFile: async () => { throw new Error("unexpected file read"); }
  });
  await expect(tool(deps).handler({
    context: ctx(), arguments: { name: "x.txt", filePath: "./x", ...metadata }
  })).rejects.toMatchObject({ statusCode: 400, code: "invalid_artifact_metadata" });
  expect([storageCalls, artifactCalls, auditCalls]).toEqual([[], [], []]);
});

test("write_artifact: requires either content or filePath", async () => {
  const { deps } = makeDeps();
  await expect(() => tool(deps).handler({ context: ctx(), arguments: { name: "x.txt" } })).rejects.toThrow(/Either content or filePath is required/);
});

test("write_artifact: rejects when both content and filePath are given", async () => {
  const { deps } = makeDeps();
  await expect(() =>
        tool(deps).handler({
          context: ctx(),
          arguments: { name: "x.txt", content: "hi", filePath: "./x.txt" }
        })).rejects.toThrow(/Provide content or filePath, not both/);
});

test("write_artifact: filePath rejected when readRuntimeFile not configured", async () => {
  const { deps } = makeDeps(); // no readRuntimeFile
  await expect(() =>
        tool(deps).handler({
          context: ctx(),
          arguments: { name: "x.txt", filePath: "./x.txt" }
        })).rejects.toThrow(/filePath is not supported on this runtime backend/);
});

test("write_artifact: rejects empty content", async () => {
  const { deps } = makeDeps({ readRuntimeFile: async () => new Uint8Array() });
  await expect(() => tool(deps).handler({ context: ctx(), arguments: { name: "x.txt", filePath: "./x" } })).rejects.toThrow(/File is empty/);
});

test("write_artifact: rejects content above the configured artifact limit", async () => {
  const huge = new Uint8Array(10_000_001);
  const { deps } = makeDeps({ readRuntimeFile: async () => huge });
  await expect(() => tool(deps).handler({ context: ctx(), arguments: { name: "x.bin", filePath: "./x" } })).rejects.toThrow(/File too large/);
});

test("write_artifact: enforces a non-default configured artifact limit", async () => {
  const { deps } = makeDeps({ artifactMaxBytes: 3 });
  await expect(() => tool(deps).handler({
    context: ctx(),
    arguments: { name: "note.txt", content: "four" }
  })).rejects.toThrow(/File too large/);
});

test("write_artifact (content path): creates artifact with inferred MIME and emits audit", async () => {
  const { deps, artifactCalls, auditCalls } = makeDeps();
  const result = await tool(deps).handler({
    context: ctx(),
    arguments: { name: "data.json", content: "{\"k\":1}" }
  });
  expect(artifactCalls.length).toBe(1);
  const created = artifactCalls[0] as Record<string, unknown>;
  expect(created.artifactType).toBe("generated");
  expect(created.mimeType).toBe("application/json");
  expect(created.createdByType).toBe("tool");
  expect(created.createdByRef).toBe("m1");
  expect(auditCalls.length).toBe(1);
  expect((auditCalls[0] as Record<string, unknown>).type).toBe("artifact_generated");
  expect((result as Record<string, unknown>).artifactId).toBe("a-1");
});

test("write_artifact: removes the stored object when the artifact insert fails", async () => {
  const { deps, storageCalls, deleteCalls } = makeDeps({ createThrows: true });

  await expect(() => tool(deps).handler({
    context: ctx(),
    arguments: { name: "failed.txt", content: "orphan me" }
  })).rejects.toThrow("artifact create failed");

  expect(deleteCalls).toEqual([storageCalls[0]?.storageKey]);
});

test("write_artifact: fails and removes the stored object when its audit event cannot be written", async () => {
  const { deps, storageCalls, deleteCalls, auditCalls } = makeDeps({ auditThrows: true });

  await expect(() => tool(deps).handler({
    context: ctx(),
    arguments: { name: "unaudited.txt", content: "no evidence" }
  })).rejects.toThrow("audit insert failed");

  expect(auditCalls).toEqual([]);
  expect(deleteCalls).toEqual([storageCalls[0]?.storageKey]);
});

test("write_artifact: saves only the session artifact in a project turn", async () => {
  // Project drafts come only from project_write_file, so the gateway checks
  // Policy Center for that tool and its "project" category before any draft.
  const { deps, artifactCalls } = makeDeps();
  const result = await tool(deps).handler({
    context: ctx({
      metadata: {
        projectContext: { projectId: "project-1", agentFileMode: "create-only" },
        runtimePolicy: { enabledToolIds: ["project_write_file"] }
      }
    }),
    arguments: { name: "report.md", content: "draft" }
  });

  expect(artifactCalls).toHaveLength(1);
  expect(result).toEqual({
    artifactId: "a-1",
    artifactName: expect.any(String),
    mimeType: expect.any(String),
    fileSizeBytes: expect.any(Number),
    status: expect.any(String)
  });
});

test("write_artifact: explicit mimeType overrides extension inference", async () => {
  const { deps, artifactCalls } = makeDeps();
  await tool(deps).handler({
    context: ctx(),
    arguments: { name: "report.txt", content: "hi", mimeType: "text/markdown" }
  });
  expect((artifactCalls[0] as Record<string, unknown>).mimeType).toBe("text/markdown");
});

test("write_artifact (filePath path): reads bytes from runtime", async () => {
  let observedPath = "";
  const { deps, storageCalls } = makeDeps({
    readRuntimeFile: async (_s, _r, p) => {
      observedPath = p;
      return new TextEncoder().encode("from-disk");
    }
  });
  await tool(deps).handler({
    context: ctx(),
    arguments: { name: "out.txt", filePath: "  ./out.txt  " }
  });
  expect(observedPath).toBe("./out.txt");
  expect(storageCalls.length === 1).toBeTruthy();
});

test("write_artifact: stores the object under the tenant, user and session of the tool context", async () => {
  const { deps, storageCalls, artifactCalls } = makeDeps();
  await tool(deps).handler({
    context: ctx({ tenantId: "tenant-a", userId: "user-1", sessionId: "session-1" }),
    // A tool argument cannot choose the tenant segment.
    arguments: { name: "report.csv", content: "a,b", tenantId: "tenant-b" }
  });
  const key = storageCalls[0]?.storageKey ?? "";
  expect(key).toMatch(/^tenant-a\/user-1\/session-1\/[0-9a-f-]{36}\.csv$/);
  expect(artifactCalls[0]).toMatchObject({ tenantId: "tenant-a", storageKey: key });
});

// Uploads use the same extension rule (artifact-storage-key.test.ts), also for
// a dot file and for a dot in a folder name only.
test.each([
  ["noext", ""],
  ["weird.tar.g$", ".g"],
  [".env", ""],
  ["reports.v2/summary", ""]
])("write_artifact: stores %j with the upload extension %j", async (name, extension) => {
  const { deps, storageCalls } = makeDeps();
  await tool(deps).handler({ context: ctx(), arguments: { name, content: "x" } });
  const key = storageCalls[0]?.storageKey ?? "";
  // The last segment is `<uuidv7><extension>`; a UUID has 36 characters.
  expect(key.slice(key.lastIndexOf("/") + 1).slice(36)).toBe(extension);
});
