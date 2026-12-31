import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const flags = process.env.VITEST_DISABLE_CONCURRENT_RECOMPILATION === "1"
  ? ["--no-concurrent-recompilation", "--no-maglev"]
  : [];
const cli = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));

// Isolated workers import many of the same dependencies. Reuse Node's
// compiled code without sharing module state. V8 coverage needs a fresh compile.
if (!process.argv.some((arg) => arg.startsWith("--coverage"))) {
  process.env.NODE_COMPILE_CACHE ??= fileURLToPath(new URL("../node_modules/.cache/node-compile", import.meta.url));
}

const result = spawnSync(process.execPath, [...process.execArgv, ...flags, cli, ...process.argv.slice(2)], {
  stdio: "inherit"
});

if (result.error) throw result.error;
if (result.signal) process.kill(process.pid, result.signal);
else process.exitCode = result.status ?? 1;
