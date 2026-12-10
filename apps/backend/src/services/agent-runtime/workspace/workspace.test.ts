import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, test, vi } from "vitest";

import { createSilentLogger } from "../../../test-helpers/silent-logger.js";
import {
  resolveSandboxNetworkPolicy,
  SandboxNetworkPolicyError,
  SandboxNetworkPolicyUnconfirmedError,
  SandboxTurnEndedError
} from "../../runtime/sandbox-network-policy.js";
import { buildBuiltinToolDefinitions, detectParallelMutationConflicts, executeWorkspaceTool } from "../tools.js";
import { CompositeWorkspace } from "./composite-workspace.js";
import { E2bWorkspace, isSandboxGoneError } from "./e2b-workspace.js";
import {
  buildSkillsLibraryFiles,
  buildSkillsPromptSection,
  createSkillsWorkspace,
  SkillCompanionCache,
  slugifySkillName
} from "./skills-library.js";
import { StateWorkspace } from "./state-workspace.js";
import { matchGlob } from "./types.js";

describe("StateWorkspace & CompositeWorkspace", () => {
  test("supports write, read, edit, grep, glob, ls, mutation draining, and blocks path traversal", async () => {
    const ws = new StateWorkspace();
    expect(await ws.write("/notes/plan.md", "alpha\nbeta\ngamma\n")).toEqual({ path: "/notes/plan.md" });
    const read1 = await ws.read("/notes/plan.md");
    expect("content" in read1 && String(read1.content)).toContain("2\tbeta");
    expect(await ws.edit("/notes/plan.md", "beta", "BETA")).toEqual({ path: "/notes/plan.md", occurrences: 1 });
    const read2 = await ws.read("/notes/plan.md");
    expect("content" in read2 && String(read2.content)).toContain("2\tBETA");

    const grepRes = await ws.grep("BETA", "/notes");
    expect("matches" in grepRes && grepRes.matches).toEqual([{ path: "/notes/plan.md", line: 2, text: "BETA" }]);

    const globRes = await ws.glob("*.md", "/notes");
    expect("paths" in globRes && globRes.paths).toEqual(["/notes/plan.md"]);

    const lsRes = await ws.ls("/");
    expect("entries" in lsRes && lsRes.entries).toEqual([{ path: "/notes/", isDir: true }]);

    expect(await ws.write("/../../etc/passwd", "x")).toHaveProperty("error");

    const mutations = ws.drainMutations();
    expect(mutations).toHaveLength(1);
    expect(mutations[0]).toMatchObject({ op: "write", path: "/notes/plan.md" });
    expect(ws.drainMutations()).toEqual([]);
  });

  test("Acceptance Case 1 (direct executor): rejects omitted/non-string content and new_string while preserving intentional empty strings", async () => {
    const ws = new StateWorkspace();
    await ws.write("/keep.txt", "precious bytes");

    const missingWrite = await executeWorkspaceTool(ws, "write_file", { file_path: "/keep.txt" });
    expect(missingWrite.isError).toBe(true);
    const nonStringWrite = await executeWorkspaceTool(ws, "write_file", { file_path: "/keep.txt", content: null });
    expect(nonStringWrite.isError).toBe(true);
    const missingEdit = await executeWorkspaceTool(ws, "edit_file", { file_path: "/keep.txt", old_string: "precious" });
    expect(missingEdit.isError).toBe(true);

    // Original bytes survive completely untouched.
    const preserved = await ws.read("/keep.txt");
    expect("content" in preserved && String(preserved.content)).toContain("precious bytes");

    // Intentional empty strings work as expected.
    const emptyEdit = await executeWorkspaceTool(ws, "edit_file", {
      file_path: "/keep.txt",
      old_string: "precious ",
      new_string: ""
    });
    expect(emptyEdit.isError).toBe(false);
    expect("content" in (await ws.read("/keep.txt")) && String(((await ws.read("/keep.txt")) as { content: string }).content)).toContain("1\tbytes");

    const emptyWrite = await executeWorkspaceTool(ws, "write_file", { file_path: "/empty.txt", content: "" });
    expect(emptyWrite.isError).toBe(false);
    const emptyRead = await ws.read("/empty.txt");
    expect("content" in emptyRead && String(emptyRead.content)).toContain("empty contents");
  });

  test("CompositeWorkspace serves /skills/ read-only while delegating workspace reads/writes to primary", async () => {
    const files = await buildSkillsLibraryFiles({
      skills: [
        {
          id: "s1",
          name: "data-check",
          description: "Check CSVs",
          instructions: "Inspect rows carefully.",
          version: 1,
          hash: "h1",
          revisionId: null,
          bundleHash: null,
          sourceType: "inline",
          bundleName: null,
          bundleStorageUri: null,
          validationStatus: null,
          reviewStatus: null
        }
      ],
      logger: createSilentLogger()
    });
    const primary = new StateWorkspace();
    const composite = new CompositeWorkspace(primary, createSkillsWorkspace(files));

    const skillRead = await composite.read("/skills/data-check/SKILL.md");
    expect("content" in skillRead && String(skillRead.content)).toContain("Inspect rows carefully.");
    const tamper = await composite.write("/skills/data-check/SKILL.md", "tamper");
    expect("error" in tamper && tamper.error).toMatch(/read-only/i);
    expect(await composite.write("/output.txt", "ok")).toEqual({ path: "/output.txt" });
    const outRead = await composite.read("/output.txt");
    expect("content" in outRead && String(outRead.content)).toContain("ok");
  });

  test("isSandboxGoneError classifies SandboxNotFoundError accurately and ignores 500/timeouts/FileNotFoundError", () => {
    expect(isSandboxGoneError(Object.assign(new Error("gone"), { name: "SandboxNotFoundError" }))).toBe(true);
    expect(isSandboxGoneError(new Error("Sandbox sbx-1 was not found"))).toBe(true);
    expect(isSandboxGoneError(Object.assign(new Error("missing file"), { name: "FileNotFoundError" }))).toBe(false);
    expect(isSandboxGoneError(Object.assign(new Error("internal"), { statusCode: 500 }))).toBe(false);
    expect(isSandboxGoneError(Object.assign(new Error("timeout"), { name: "TimeoutError" }))).toBe(false);
  });

  test("E2bWorkspace rethrows network policy and turn-ended errors from read/write/edit instead of swallowing them", async () => {
    const makeWorkspace = (reportedNetwork: Record<string, unknown> | undefined) =>
      new E2bWorkspace({
        apiKey: "test",
        templateId: "tpl",
        sandboxTimeoutMs: 60_000,
        executeTimeoutMs: 1_000,
        workspacePath: "/home/user/workspace/s1",
        sessionId: "s1",
        runtimeId: "r1",
        logger: createSilentLogger(),
        resolveNetworkPolicy: async () => resolveSandboxNetworkPolicy([]),
        networkConfirmTimeoutMs: 1_000,
        networkRequestTimeoutMs: 1_000,
        networkRetryBackoffMs: [0],
        loadSandboxClass: async () => ({
          create: async () => ({
            sandboxId: "sbx-bad",
            files: { write: async () => {}, read: async () => new Blob([]).stream(), getInfo: async () => ({ size: 0 }) },
            commands: { run: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
            setTimeout: async () => {},
            kill: async () => {}
          }),
          connect: async () => {
            throw new Error("unexpected");
          },
          getInfo: async () => ({ network: reportedNetwork as never }),
          kill: async () => true
        })
      });

    // Unconfirmed policy (no turn started) throws SandboxNetworkPolicyUnconfirmedError on read/write/edit.
    const noTurnWs = makeWorkspace({ denyOut: ["0.0.0.0/0"], allowPublicTraffic: false });
    await expect(noTurnWs.read("a.txt")).rejects.toBeInstanceOf(SandboxNetworkPolicyUnconfirmedError);
    await expect(noTurnWs.write("a.txt", "x")).rejects.toBeInstanceOf(SandboxNetworkPolicyUnconfirmedError);
    await expect(noTurnWs.edit("a.txt", "a", "b")).rejects.toBeInstanceOf(SandboxNetworkPolicyUnconfirmedError);

    // Mismatched provider network throws SandboxNetworkPolicyError on read/write/edit (not swallowed as file_not_found).
    const mismatchWs = makeWorkspace({ allowPublicTraffic: true });
    const end1 = mismatchWs.beginTurn();
    await expect(mismatchWs.write("a.txt", "x")).rejects.toBeInstanceOf(SandboxNetworkPolicyError);
    await expect(mismatchWs.read("a.txt")).rejects.toBeInstanceOf(SandboxNetworkPolicyError);
    end1();

    // Ended turn throws SandboxTurnEndedError on write.
    const endedWs = makeWorkspace({ denyOut: ["0.0.0.0/0"], allowPublicTraffic: false });
    const end2 = endedWs.beginTurn();
    end2();
    await expect(endedWs.write("a.txt", "x")).rejects.toBeInstanceOf(SandboxTurnEndedError);

    // Sandbox provider creation errors (e.g. AuthenticationError) propagate directly instead of
    // being swallowed as file_not_found / permission_denied.
    const authErr = Object.assign(new Error("Unauthorized"), { name: "AuthenticationError" });
    const authFailWs = new E2bWorkspace({
      apiKey: "bad",
      templateId: "tpl",
      sandboxTimeoutMs: 60_000,
      executeTimeoutMs: 1_000,
      workspacePath: "/home/user/workspace/s1",
      sessionId: "s1",
      runtimeId: "r1",
      logger: createSilentLogger(),
      resolveNetworkPolicy: async () => resolveSandboxNetworkPolicy([]),
      networkConfirmTimeoutMs: 1_000,
      networkRequestTimeoutMs: 1_000,
      loadSandboxClass: async () => ({
        create: async () => {
          throw authErr;
        },
        connect: async () => {
          throw authErr;
        },
        getInfo: async () => ({}),
        kill: async () => true
      })
    });
    const end3 = authFailWs.beginTurn();
    await expect(authFailWs.write("a.txt", "x")).rejects.toThrow("Unauthorized");
    await expect(authFailWs.read("a.txt")).rejects.toThrow("Unauthorized");
    await expect(authFailWs.edit("a.txt", "a", "b")).rejects.toThrow("Unauthorized");
    end3();
  });

  test("matchGlob runs in linear time without backtracking ReDoS and supports **, *, ?", () => {
    expect(matchGlob("**/*.ts", "a.ts")).toBe(true);
    expect(matchGlob("**/*.ts", "src/foo/bar.ts")).toBe(true);
    expect(matchGlob("src/*.ts", "src/foo/bar.ts")).toBe(false);
    expect(matchGlob("a/**/b.ts", "a/b.ts")).toBe(true);
    expect(matchGlob("a/**/b.ts", "a/x/y/b.ts")).toBe(true);
    expect(matchGlob("file-?.txt", "file-1.txt")).toBe(true);
    expect(matchGlob("file-?.txt", "file-/.txt")).toBe(false);

    const start = performance.now();
    const evil = "*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b";
    expect(matchGlob(evil, `${"a".repeat(80)}c`)).toBe(false);
    expect(performance.now() - start).toBeLessThan(100);
  });

  test("detectParallelMutationConflicts uses workspace canonical mutation keys to catch aliased paths", () => {
    const fakeE2b = {
      resolveMutationKey: (p: string) =>
        p.startsWith("/home/user/workspace/s1/") ? p : `/home/user/workspace/s1/${p.replace(/^\/+/, "")}`
    };
    const conflicts = detectParallelMutationConflicts(
      [
        { id: "c1", name: "edit_file", args: { file_path: "/report.md" } },
        { id: "c2", name: "edit_file", args: { file_path: "/home/user/workspace/s1/report.md" } }
      ],
      fakeE2b
    );
    expect(conflicts.has("c1")).toBe(true);
    expect(conflicts.has("c2")).toBe(true);
  });

  test("skills library builds companion bundles, handles slug collisions, LRU caches, prompt section, and read-only workspace", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "cogniplane-skill-test-"));
    try {
      await writeFile(path.join(tmpDir, "SKILL.md"), "ignored duplicate");
      await writeFile(path.join(tmpDir, "helper.py"), "print('hi')\n");
      await mkdir(path.join(tmpDir, "assets"), { recursive: true });
      await writeFile(path.join(tmpDir, "assets", "icon.png"), Buffer.from([137, 80, 78, 71]));

      const cache = new SkillCompanionCache({ maxBytes: 1024, maxEntries: 2 });
      const materializeBundle = vi.fn(async (uri: string) => {
        if (uri === "broken://bundle") throw new Error("storage offline");
        return { localPath: tmpDir };
      });

      const baseSkill = {
        version: 1,
        hash: "h1",
        revisionId: null,
        bundleHash: null,
        sourceType: "inline" as const,
        bundleName: null,
        validationStatus: null,
        reviewStatus: null
      };

      const files = await buildSkillsLibraryFiles({
        skills: [
          { ...baseSkill, id: "s0", name: "Empty", description: "", instructions: "   ", bundleStorageUri: null },
          { ...baseSkill, id: "s1", name: "CSV Audit!", description: "Audits CSV files", instructions: "Step 1", bundleStorageUri: "bundle://one" },
          { ...baseSkill, id: "s2", name: "CSV Audit!", description: "", instructions: "Step 2", bundleStorageUri: "bundle://one" },
          { ...baseSkill, id: "s3", name: "Broken", description: "Has bad bundle", instructions: "Still works", bundleStorageUri: "broken://bundle" }
        ],
        bundles: { materializeBundle },
        logger: createSilentLogger(),
        companionCache: cache
      });

      expect(slugifySkillName("!!!", "fallback")).toBe("fallback");
      expect(files["/csv-audit/SKILL.md"]).toBeDefined();
      expect(files["/csv-audit-2/SKILL.md"]).toBeDefined();
      expect(files["/csv-audit/helper.py"]?.content).toBe("print('hi')\n");
      expect(files["/csv-audit/assets/icon.png"]?.content).toBeInstanceOf(Uint8Array);
      expect(files["/broken/SKILL.md"]).toBeDefined();
      expect(cache.stats().entries).toBe(1);

      // Eviction and oversized entries in SkillCompanionCache
      const storage = {};
      await cache.get(storage, "k1", async () => ({ files: [], bytes: 100 }));
      await cache.get(storage, "k2", async () => ({ files: [], bytes: 100 }));
      await cache.get(storage, "k3", async () => ({ files: [], bytes: 100 }));
      expect(cache.stats().entries).toBeLessThanOrEqual(2);
      await cache.get(storage, "huge", async () => ({ files: [], bytes: 2048 }));
      expect(cache.stats().bytes).toBeLessThanOrEqual(1024);

      const prompt = buildSkillsPromptSection(files);
      expect(prompt).toContain("`/skills/csv-audit/SKILL.md`");
      expect(prompt).toContain("Audits CSV files");
      expect(buildSkillsPromptSection({})).toBeNull();

      // CompositeWorkspace full surface: ls/glob/grep/edit/delete/execute/bytes delegation
      const primary = new StateWorkspace();
      await primary.write("/work/data.txt", "Step 1 in work\n");
      const skillsWs = createSkillsWorkspace(files);
      const composite = new CompositeWorkspace(primary, skillsWs);

      expect(composite.supportsExecute).toBe(false);
      expect(composite.resolveMutationKey("/skills/csv-audit/SKILL.md")).toBe("/skills/csv-audit/SKILL.md");
      expect(composite.resolveMutationKey("/work/data.txt")).toBe("/work/data.txt");
      expect(await composite.ls("/")).toMatchObject({
        entries: expect.arrayContaining([
          { path: "/skills/", isDir: true },
          { path: "/work/", isDir: true }
        ])
      });
      expect(await composite.ls("/skills/csv-audit")).toMatchObject({
        entries: expect.arrayContaining([expect.objectContaining({ path: "/skills/csv-audit/SKILL.md" })])
      });
      expect(await composite.glob("**/*.md")).toMatchObject({
        paths: expect.arrayContaining(["/skills/csv-audit/SKILL.md"])
      });
      expect(await composite.glob("*.py", "/skills/csv-audit")).toEqual({
        paths: ["/skills/csv-audit/helper.py"]
      });
      expect(await composite.grep("Step 1")).toMatchObject({
        matches: expect.arrayContaining([
          expect.objectContaining({ path: "/work/data.txt" }),
          expect.objectContaining({ path: "/skills/csv-audit/SKILL.md" })
        ])
      });
      expect(await composite.grep("print", "/skills/csv-audit")).toMatchObject({
        matches: [expect.objectContaining({ path: "/skills/csv-audit/helper.py" })]
      });
      expect(await composite.edit("/skills/csv-audit/SKILL.md", "Step 1", "x")).toHaveProperty("error");
      expect(await composite.delete("/skills/csv-audit/SKILL.md")).toHaveProperty("error");
      expect(await composite.delete("/work/data.txt")).toEqual({ path: "/work/data.txt" });
      await expect(composite.execute("echo hi")).rejects.toThrow("Command execution is not enabled");
      await expect(composite.readFileBytes("/x")).rejects.toThrow("No sandbox backend");
      await expect(composite.statFile("/x")).rejects.toThrow("No sandbox backend");
      await expect(composite.writeFileBytes("/x", "a")).rejects.toThrow("No sandbox backend");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("executeWorkspaceTool exercises ls, read_file, edit_file, delete, glob, grep, execute, and tool definitions", async () => {
    const ws = new StateWorkspace();
    await ws.write("/src/a.ts", "const x = 1;\nconst y = 1;\n");
    const defs = buildBuiltinToolDefinitions({
      allowExecute: true,
      allowRenderUi: true,
      allowTask: true
    });
    expect(defs.map((d) => d.name)).toEqual(
      expect.arrayContaining(["ls", "read_file", "write_file", "edit_file", "glob", "grep", "write_todos", "execute", "render_ui", "task"])
    );

    expect((await executeWorkspaceTool(ws, "ls", { path: "/" })).content).toContain("/src/");
    expect((await executeWorkspaceTool(ws, "read_file", { file_path: "/src/a.ts", offset: 1, limit: 1 })).content).toContain("2\tconst y = 1;");
    expect((await executeWorkspaceTool(ws, "read_file", { file_path: "" })).isError).toBe(true);
    expect((await executeWorkspaceTool(ws, "edit_file", { file_path: "/src/a.ts", old_string: "1", new_string: "2" })).isError).toBe(true);
    expect(
      (await executeWorkspaceTool(ws, "edit_file", { file_path: "/src/a.ts", old_string: "1", new_string: "2", replace_all: true })).content
    ).toContain("2 occurrence");
    expect((await executeWorkspaceTool(ws, "glob", { pattern: "**/*.ts" })).content).toContain("/src/a.ts");
    expect((await executeWorkspaceTool(ws, "grep", { pattern: "const y" })).content).toContain("/src/a.ts:2");
    expect((await executeWorkspaceTool(ws, "grep", { pattern: "never-matches" })).content).toContain("No matches found");
    expect((await executeWorkspaceTool(ws, "delete", { file_path: "/src/a.ts" })).content).toContain("deleted");
    expect((await executeWorkspaceTool(ws, "execute", { command: "echo hi" })).isError).toBe(true);
    expect((await executeWorkspaceTool(ws, "unknown_tool", {})).isError).toBe(true);

    // Execute formatting for exitCode 0, non-zero, and null
    const execWs = Object.assign(new StateWorkspace(), {
      supportsExecute: true,
      execute: vi
        .fn()
        .mockResolvedValueOnce({ output: "ok", exitCode: 0, truncated: false })
        .mockResolvedValueOnce({ output: "boom", exitCode: 2, truncated: false })
        .mockResolvedValueOnce({ output: "stopped", exitCode: null, truncated: false })
    });
    expect(await executeWorkspaceTool(execWs, "execute", { command: "a" })).toMatchObject({
      content: "ok\n[Command succeeded with exit code 0]",
      exitCode: 0,
      isError: false
    });
    expect((await executeWorkspaceTool(execWs, "execute", { command: "b" })).content).toContain("exit code 2");
    expect(await executeWorkspaceTool(execWs, "execute", { command: "c" })).toEqual({
      content: "stopped",
      exitCode: null,
      isError: false
    });
  });

  test("E2bWorkspace supports full file/shell lifecycle, path confinement, binary reads, and sandbox-gone recovery", async () => {
    const store = new Map<string, Uint8Array>();
    let createCount = 0;
    let expireOnce = false;
    const workspaceRoot = "/home/user/workspace/s1";
    const makeSandbox = (id: string) => ({
      sandboxId: id,
      files: {
        write: async (entries: Array<{ path: string; data: ArrayBuffer | string }>) => {
          for (const e of entries) {
            if (expireOnce) {
              expireOnce = false;
              throw Object.assign(new Error(`Sandbox ${id} was not found`), { name: "SandboxNotFoundError" });
            }
            const bytes = typeof e.data === "string" ? new TextEncoder().encode(e.data) : new Uint8Array(e.data);
            store.set(e.path, bytes);
          }
        },
        read: async (p: string) => {
          const data = store.get(p);
          if (!data) throw Object.assign(new Error("not found"), { name: "FileNotFoundError" });
          return new Blob([new Uint8Array(data)]).stream();
        },
        getInfo: async (p: string) => {
          const data = store.get(p);
          if (!data) throw Object.assign(new Error("not found"), { name: "FileNotFoundError" });
          return { size: data.byteLength };
        }
      },
      commands: {
        run: async (cmd: string) => {
          if (cmd.includes("__NOT_FOUND__")) {
            return { stdout: `f\t5\t${workspaceRoot}/hello.txt\n`, stderr: "", exitCode: 0 };
          }
          if (cmd.includes("rm -f")) {
            store.delete(`${workspaceRoot}/hello.txt`);
            return { stdout: "", stderr: "", exitCode: 0 };
          }
          if (cmd.includes("find ")) {
            return { stdout: `${workspaceRoot}/hello.txt\n`, stderr: "", exitCode: 0 };
          }
          if (cmd.includes("grep ")) {
            return { stdout: `${workspaceRoot}/hello.txt:1:world\n`, stderr: "", exitCode: 0 };
          }
          if (cmd.includes("timeout-cmd")) {
            throw new Error("command timeout reached");
          }
          if (cmd.includes("gone-cmd")) {
            throw Object.assign(new Error(`Sandbox ${id} was not found`), { name: "SandboxNotFoundError" });
          }
          return { stdout: "ran", stderr: "", exitCode: 0 };
        }
      },
      setTimeout: async () => {},
      kill: async () => {}
    });

    const recreated = vi.fn();
    const ws = new E2bWorkspace({
      apiKey: "test",
      templateId: "tpl",
      sandboxTimeoutMs: 60_000,
      executeTimeoutMs: 1_000,
      workspacePath: workspaceRoot,
      sessionId: "s1",
      runtimeId: "r1",
      logger: createSilentLogger(),
      resolveNetworkPolicy: async () => resolveSandboxNetworkPolicy([]),
      networkConfirmTimeoutMs: 1_000,
      networkRequestTimeoutMs: 1_000,
      networkRetryBackoffMs: [0],
      onSandboxRecreated: recreated,
      loadSandboxClass: async () => ({
        create: async () => makeSandbox(`sbx-${++createCount}`),
        connect: async (id: string) => makeSandbox(id),
        getInfo: async () => ({ network: { denyOut: ["0.0.0.0/0"], allowPublicTraffic: false } }),
        kill: async () => true
      })
    });

    const endTurn = ws.beginTurn();
    try {
      expect(await ws.write("/../../escape.txt", "bad")).toHaveProperty("error");
      expect(await ws.write("/hello.txt", "hello\n")).toEqual({ path: "/hello.txt" });
      expect(await ws.read("/hello.txt")).toMatchObject({ content: expect.stringContaining("1\thello") });
      expect(await ws.edit("/hello.txt", "hello", "world")).toEqual({ path: "/hello.txt", occurrences: 1 });
      expect(await ws.ls("/")).toEqual({ entries: [{ path: "/hello.txt", isDir: false, size: 5 }] });
      expect(await ws.glob("*.txt", "/")).toEqual({ paths: ["/hello.txt"] });
      expect(await ws.grep("world", "/")).toEqual({ matches: [{ path: "/hello.txt", line: 1, text: "world" }] });

      // Binary read + direct byte helpers
      await ws.writeFileBytes("/img.png", new Uint8Array([1, 2, 3]));
      expect(await ws.statFile("/img.png")).toEqual({ sizeBytes: 3 });
      expect(Array.from(await ws.readFileBytes("/img.png"))).toEqual([1, 2, 3]);
      expect(await ws.read("/img.png")).toMatchObject({ mimeType: "image/png" });

      // Execute normal, timeout, and sandbox-gone non-retry safety
      expect(await ws.execute("echo ok")).toMatchObject({ output: "ran", exitCode: 0 });
      expect(await ws.execute("timeout-cmd")).toMatchObject({ exitCode: 124 });
      expect(await ws.execute("gone-cmd")).toMatchObject({ exitCode: 1 });

      // Sandbox-gone on idempotent write recreates sandbox once
      expireOnce = true;
      expect(await ws.write("/after-recreate.txt", "ok")).toEqual({ path: "/after-recreate.txt" });
      expect(recreated).toHaveBeenCalled();

      expect(await ws.delete("/hello.txt")).toEqual({ path: "/hello.txt" });
      await ws.extendTimeout();
    } finally {
      endTurn();
      await ws.kill();
    }
  });
});
