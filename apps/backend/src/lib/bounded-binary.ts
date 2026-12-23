import { spawn } from "node:child_process";
import path from "node:path";

/**
 * Runs a binary with a fixed argv. Resolves with stdout only after the child
 * exits. Never returns stderr: tool diagnostics can quote document content.
 */
export type RunBinary = (
  file: string,
  args: string[],
  options: { signal: AbortSignal; maxOutputBytes: number; env?: NodeJS.ProcessEnv }
) => Promise<string>;

// The tools get only the variables that they need, not the secrets in the
// backend environment.
function toolEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "HOME"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return env;
}

/**
 * Spawns without a shell, ignores stdin and stderr, and caps stdout. On abort
 * or an output overrun it sends SIGKILL, then settles only on `close`, after
 * the child has exited.
 */
export const runBoundedBinary: RunBinary = (file, args, { signal, maxOutputBytes, env }) =>
  new Promise<string>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const child = spawn(file, args, { stdio: ["ignore", "pipe", "ignore"], env: env ?? toolEnv(), shell: false });
    const chunks: Buffer[] = [];
    let size = 0;
    let failure: Error | undefined;
    const kill = (error: Error) => {
      failure ??= error;
      child.kill("SIGKILL");
    };
    const onAbort = () => kill(new Error(`${path.basename(file)} aborted`));
    signal.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxOutputBytes) kill(new Error(`${path.basename(file)} output limit`));
      else chunks.push(chunk);
    });
    child.on("error", (error) => {
      failure ??= error;
    });
    child.on("close", (code) => {
      signal.removeEventListener("abort", onAbort);
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(`${path.basename(file)} exited with code ${code}`));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
