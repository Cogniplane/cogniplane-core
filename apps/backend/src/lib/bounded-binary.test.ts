import { expect, test } from "vitest";

import { runBoundedBinary } from "./bounded-binary.js";

const node = process.execPath;
const limits = (signal = new AbortController().signal) => ({ signal, maxOutputBytes: 1024 });

test("runBoundedBinary returns stdout and ignores stderr", async () => {
  const out = await runBoundedBinary(node, ["-e", "process.stdout.write('ok'); process.stderr.write('secret')"], limits());
  expect(out).toBe("ok");
});

test("runBoundedBinary rejects a non-zero exit without the tool output", async () => {
  const error = await runBoundedBinary(node, ["-e", "process.stderr.write('jane@example.com'); process.exit(3)"], limits())
    .catch((e: unknown) => e as Error);
  expect((error as Error).message).toMatch(/code 3/);
  expect((error as Error).message).not.toContain("example.com");
});

test("runBoundedBinary kills a tool whose output passes the limit", async () => {
  const error = await runBoundedBinary(node, ["-e", "setInterval(() => process.stdout.write('x'.repeat(512)), 1)"], limits())
    .catch((e: unknown) => e as Error);
  expect((error as Error).message).toMatch(/output limit/);
});

test("runBoundedBinary kills the tool on abort and settles after it exits", async () => {
  const controller = new AbortController();
  const pending = runBoundedBinary(node, ["-e", "setInterval(() => {}, 1000)"], limits(controller.signal));
  setTimeout(() => controller.abort(), 50);
  await expect(pending).rejects.toThrow(/aborted/);
});

test("runBoundedBinary rejects a missing binary", async () => {
  await expect(runBoundedBinary("/nonexistent/pdftoppm", [], limits())).rejects.toThrow();
});
