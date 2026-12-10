import { runBackfillAgentThreads } from "./backfill-agent-threads-lib.js";

const controller = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, () => controller.abort());
}

const { exitCode } = await runBackfillAgentThreads(process.argv.slice(2), process.env, {
  signal: controller.signal
});
process.exitCode = exitCode;
