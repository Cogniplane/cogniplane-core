import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

import type { ApplicationExecutorKind } from "@cogniplane/shared-types";
import type { Redis } from "ioredis";

import type { AppConfig } from "../../config.js";
import { ApplicationDomainError } from "./application-errors.js";
import { APPLICATION_DUCKDB_VERSION, APPLICATION_ENGINE_VERSION, resolveExecutorTemplateVersion } from "./application-sql.js";

type ExecutionConfig = Pick<AppConfig,
  "E2B_API_KEY" | "E2B_TEMPLATE_ID" | "APPLICATION_LOCAL_EXECUTOR_ENABLED" | "APPLICATION_WORKER_ENABLED"
>;

// Probe the same isolated interpreter that will run application SQL.
export function checkLocalExecutor(pythonCommand: string) {
  const probe = spawnSync(pythonCommand, ["-I", "-c", "import duckdb; print(duckdb.__version__)"], {
    timeout: 5000, encoding: "utf8", windowsHide: true, killSignal: "SIGKILL"
  });
  if (probe.status !== 0 || probe.stdout?.trim() !== APPLICATION_DUCKDB_VERSION) {
    throw new Error(`APPLICATION_LOCAL_EXECUTOR_PYTHON must run Python with DuckDB ${APPLICATION_DUCKDB_VERSION} in isolated mode.`);
  }
}

export function configuredExecutors(config: ExecutionConfig): ApplicationExecutorKind[] {
  const kinds: ApplicationExecutorKind[] = [];
  if (config.E2B_API_KEY && config.E2B_TEMPLATE_ID) kinds.push("e2b_duckdb");
  if (config.APPLICATION_LOCAL_EXECUTOR_ENABLED) kinds.push("local_duckdb");
  return kinds;
}

export function requireExecutor(kinds: readonly ApplicationExecutorKind[], kind: ApplicationExecutorKind = "e2b_duckdb") {
  if (!kinds.includes(kind)) {
    throw new ApplicationDomainError(503, "executor_not_configured", "The executor required by this release is not configured.");
  }
}

const HEALTH_INTERVAL_MS = 30_000;
const HEALTH_TIMEOUT_MS = 3_000;

// This checks the service credential and template without creating a sandbox
// or sending any tenant data. The worker still verifies the sandbox at run time.
async function checkE2bTemplate(apiKey: string, template: string): Promise<boolean> {
  const { Template } = await import("e2b");
  const options = { apiKey, requestTimeoutMs: HEALTH_TIMEOUT_MS, retries: 0 };
  const separator = template.indexOf(":");
  if (separator !== -1) {
    const builds = Template.listBuilds(template.slice(0, separator), {
      ...options, tags: [template.slice(separator + 1)], statuses: ["ready"], limit: 1
    });
    return (await builds.nextItems()).some(build => build.status === "ready");
  }
  // A rebuild in progress can still have a usable default build.
  const info = await Template.getInfo(template, options);
  return info.defaultBuild?.status === "ready";
}

type HealthOptions = {
  probe?: typeof checkE2bTemplate;
  onChange?: (ready: boolean) => void;
};

// The API runs test suites itself. Each process checks its own credentials.
// Concurrent tests, worker polls and heartbeats share a single bounded request.
function executorHealth(config: ExecutionConfig, options: HealthOptions) {
  let ready: boolean | undefined;
  let checkedAt = -Infinity;
  let pending: Promise<void> | undefined;
  const current = () => ready === true && Date.now() - checkedAt < 2 * HEALTH_INTERVAL_MS;
  let failures = 0;
  let startupDelay = 0;
  let retryAt = -Infinity;
  function record(ok: boolean) {
    const previous = ready;
    ready = ok;
    checkedAt = Date.now();
    if (previous !== ok) options.onChange?.(ok);
  }
  function markUnavailable() {
    failures++;
    // Reading a template does not prove the account can start a sandbox.
    // Only successful creation resets the delay after repeated refusals.
    startupDelay = Math.min(15 * 60_000, Math.max(HEALTH_INTERVAL_MS, startupDelay * 2));
    retryAt = Date.now() + startupDelay;
    record(false);
  }
  async function refresh() {
    const before = failures;
    if (!config.E2B_API_KEY || !config.E2B_TEMPLATE_ID) return;
    let ok = false;
    try {
      ok = await (options.probe ?? checkE2bTemplate)(config.E2B_API_KEY, config.E2B_TEMPLATE_ID);
    } catch {
      // SDK errors can include request details. Only report the state change.
    }
    // A successful read started before a sandbox rejection is already stale.
    if (before === failures) record(ok);
  }
  async function check() {
    if (Date.now() < retryAt) return false;
    if (Date.now() - checkedAt >= HEALTH_INTERVAL_MS) {
      pending ??= refresh().finally(() => { pending = undefined; });
      await pending;
    }
    return current();
  }
  return { current, check, markUnavailable, started() { startupDelay = 0; } };
}

// A standalone worker advertises each runtime separately. Expiry handles
// crashes and multiple replicas without a failed probe evicting a healthy peer.
export function applicationCapacity(
  config: ExecutionConfig, redis: Pick<Redis, "set" | "mget"> | null, options: HealthOptions = {}
) {
  const configured = configuredExecutors(config);
  const health = executorHealth(config, options);
  const current = () => configured.filter(kind => kind !== "e2b_duckdb" || health.current());
  async function healthy() {
    if (configured.includes("e2b_duckdb")) await health.check();
    return current();
  }
  const keys = configured.map((kind) => {
    const template = kind === "local_duckdb" ? "local-duckdb" : config.E2B_TEMPLATE_ID;
    const version = resolveExecutorTemplateVersion(template);
    const digest = createHash("sha256").update(JSON.stringify([kind, APPLICATION_ENGINE_VERSION, version])).digest("hex");
    // Older workers advertised E2B on configuration alone.
    return `cogniplane:application-worker:${kind === "e2b_duckdb" ? "checked:" : ""}${digest}`;
  });
  return {
    configured,
    healthy,
    markE2bUnavailable: health.markUnavailable,
    markE2bStarted: health.started,
    async requireHealthy(kind: ApplicationExecutorKind = "e2b_duckdb") {
      requireExecutor(configured, kind);
      if (kind === "e2b_duckdb" && !await health.check()) {
        throw new ApplicationDomainError(503, "executor_unavailable", "The report executor is unavailable. Try again later.");
      }
    },
    async available(): Promise<ApplicationExecutorKind[]> {
      // Reading saved work never waits for E2B. The embedded worker refreshes
      // its own state on each poll, including when there are no queued jobs.
      if (config.APPLICATION_WORKER_ENABLED) return current();
      if (!redis || !keys.length) return [];
      const signals = await redis.mget(...keys).catch(() => []);
      return configured.filter((_, index) => signals[index] === "1");
    },
    announce(onFailure: (error: unknown) => void) {
      if (!redis || !keys.length) return () => {};
      let stopped = false;
      const refresh = async () => {
        const live = await healthy();
        if (stopped) return;
        const activeKeys = keys.filter((_, index) => live.includes(configured[index]!));
        await Promise.all(activeKeys.map(key => redis.set(key, "1", "EX", 45)));
      };
      const advertise = () => { void refresh().catch(onFailure); };
      advertise();
      const timer = setInterval(advertise, 15_000);
      timer.unref();
      return () => { stopped = true; clearInterval(timer); };
    }
  };
}
