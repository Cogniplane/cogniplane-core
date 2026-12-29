import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test, vi } from "vitest";
import type { Redis } from "ioredis";
import { checkLocalExecutor, applicationCapacity, configuredExecutors, requireExecutor } from "./execution-capacity.js";

const core = {
  E2B_TEMPLATE_ID: "",
  APPLICATION_WORKER_ENABLED: false,
  APPLICATION_LOCAL_EXECUTOR_ENABLED: false
};
const sandbox = { ...core, E2B_API_KEY: "test-key", E2B_TEMPLATE_ID: "test-template" };

afterEach(() => vi.useRealTimers());

test("a missing or incompatible interpreter cannot advertise local execution", () => {
  expect(() => checkLocalExecutor("/missing/python")).toThrow(/DuckDB 1.2.2/);
  expect(() => checkLocalExecutor(process.execPath)).toThrow(/DuckDB 1.2.2/);
});

test("a local executor requires explicit opt-in and cannot replace E2B", async () => {
  expect(configuredExecutors(core)).toEqual([]);
  const local = applicationCapacity({ ...core, APPLICATION_LOCAL_EXECUTOR_ENABLED: true, APPLICATION_WORKER_ENABLED: true }, null);
  expect(await local.available()).toEqual(["local_duckdb"]);
  expect(() => requireExecutor(local.configured)).toThrow(/not configured/);
  expect(() => requireExecutor(local.configured, "e2b_duckdb")).toThrow(/not configured/);
  expect(() => requireExecutor(local.configured, "local_duckdb")).not.toThrow();
  const embedded = applicationCapacity({ ...sandbox, APPLICATION_WORKER_ENABLED: true }, null, { probe: async () => true });
  expect(await embedded.available()).toEqual([]);
  await embedded.healthy();
  expect(await embedded.available()).toEqual(["e2b_duckdb"]);
});

test("standalone capacity expires, matches a specific template and fails closed during an outage", async () => {
  vi.useFakeTimers();
  const expiry = new Map<string, number>();
  const redis = {
    set: vi.fn(async (key: string, value: string, mode: string, ttl: number) => {
      expect([value, mode]).toEqual(["1", "EX"]);
      expiry.set(key, Date.now() + ttl * 1000);
    }),
    mget: vi.fn(async (...keys: string[]) => keys.map((key) => (expiry.get(key) ?? 0) > Date.now() ? "1" : null))
  };
  const client = redis as unknown as Redis;
  const worker = applicationCapacity(sandbox, client, { probe: async () => true });
  const api = applicationCapacity({ ...sandbox, APPLICATION_LOCAL_EXECUTOR_ENABLED: true }, client);
  expect(await api.available()).toEqual([]);
  const stop = worker.announce(vi.fn());
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await api.available()).toEqual(["e2b_duckdb"]);
  expect(await applicationCapacity({ ...sandbox, E2B_TEMPLATE_ID: "new" }, client).available()).toEqual([]);
  redis.mget.mockRejectedValueOnce(new Error("offline"));
  expect(await api.available()).toEqual([]);
  stop();
  await vi.advanceTimersByTimeAsync(46_000);
  expect(await api.available()).toEqual([]);
});

test("the installed E2B SDK checks the configured template with a GET and no sandbox", async () => {
  const calls: string[] = [];
  const server = createServer((request, response) => {
    calls.push(request.method + " " + request.url);
    if (request.url === "/v2/templates/slow") return;
    const valid = request.headers["x-api-key"] === sandbox.E2B_API_KEY;
    response.writeHead(valid ? 200 : 401, { "content-type": "application/json" });
    const build = { status: "ready", buildID: "build-1" };
    response.end(JSON.stringify(!valid ? { code: 401, message: "private provider error" }
      : request.url === "/v2/templates/unbuilt" ? { templateID: "unbuilt", buildStatus: "building" }
      : request.url?.includes("/builds?") ? [build]
      : { templateID: "test-template", buildStatus: "building", defaultBuild: build }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  vi.stubEnv("E2B_API_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  try {
    const rejected = applicationCapacity({ ...sandbox, E2B_API_KEY: "bad" }, null);
    await expect(rejected.requireHealthy()).rejects.toMatchObject({
      statusCode: 503, code: "executor_unavailable", message: "The report executor is unavailable. Try again later."
    });
    expect(await applicationCapacity(sandbox, null).healthy()).toEqual(["e2b_duckdb"]);
    const tagged = applicationCapacity({ ...sandbox, E2B_TEMPLATE_ID: "test-template:staging" }, null);
    expect(await tagged.healthy()).toEqual(["e2b_duckdb"]);
    for (const template of ["unbuilt", "slow"]) {
      expect(await applicationCapacity({ ...sandbox, E2B_TEMPLATE_ID: template }, null).healthy()).toEqual([]);
    }
    expect(calls).toEqual([
      "GET /v2/templates/test-template",
      "GET /v2/templates/test-template",
      expect.stringMatching(/^GET \/templates\/test-template\/builds\?.*tags=staging/),
      "GET /v2/templates/unbuilt",
      "GET /v2/templates/slow"
    ]);
  } finally {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    server.close();
  }
}, 10_000);

test("checks are shared and recover without disabling local runs or logging provider details", async () => {
  vi.useFakeTimers();
  const probe = vi.fn().mockRejectedValueOnce(new Error("secret")).mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  const onChange = vi.fn();
  const embedded = applicationCapacity({
    ...sandbox, APPLICATION_LOCAL_EXECUTOR_ENABLED: true, APPLICATION_WORKER_ENABLED: true
  }, null, { probe, onChange });
  await embedded.requireHealthy("local_duckdb");
  expect(probe).not.toHaveBeenCalled();
  await Promise.all([embedded.healthy(), embedded.healthy(), expect(embedded.requireHealthy()).rejects.toMatchObject({statusCode: 503})]);
  expect(await embedded.available()).toEqual(["local_duckdb"]);
  expect(probe).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await embedded.healthy()).toEqual(["local_duckdb"]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await embedded.healthy()).toEqual(["e2b_duckdb", "local_duckdb"]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await embedded.healthy()).toEqual(["local_duckdb"]);
  expect(onChange.mock.calls).toEqual([[false], [true], [false]]);
});

test("a sandbox rejection takes precedence over an in-flight template read", async () => {
  vi.useFakeTimers();
  const worker = applicationCapacity({ ...sandbox, APPLICATION_WORKER_ENABLED: true }, null, { probe: async () => true });
  await worker.requireHealthy();
  await vi.advanceTimersByTimeAsync(30_000);
  const reading = worker.healthy();
  worker.markE2bUnavailable();
  expect(await reading).toEqual([]);
  await expect(worker.requireHealthy()).rejects.toMatchObject({ code: "executor_unavailable" });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await worker.healthy()).toEqual(["e2b_duckdb"]);
});

test("only healthy workers renew E2B capacity and a stopped worker cannot advertise a late result", async () => {
  vi.useFakeTimers();
  const redis = { set: vi.fn().mockResolvedValue("OK") };
  const probe = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValue(false);
  const worker = applicationCapacity(sandbox, redis as unknown as Redis, { probe });
  const stop = worker.announce(vi.fn());
  await vi.advanceTimersByTimeAsync(29_999);
  expect(redis.set).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(15_001);
  expect(redis.set).toHaveBeenCalledTimes(2);
  expect(redis.set).toHaveBeenCalledWith(expect.stringContaining("application-worker:checked:"), "1", "EX", 45);
  await vi.advanceTimersByTimeAsync(60_000);
  stop();
  const late = applicationCapacity(sandbox, redis as unknown as Redis, { probe: async () => true });
  late.announce(vi.fn())();
  await vi.advanceTimersByTimeAsync(1);
  expect(redis.set).toHaveBeenCalledTimes(2);
});

test("repeated launch refusals back off until a sandbox starts, even when the template stays readable", async () => {
  vi.useFakeTimers();
  const probe = vi.fn().mockResolvedValue(true);
  const worker = applicationCapacity(sandbox, null, { probe });
  await worker.requireHealthy();
  for (const delay of [30, 60, 120, 240, 480, 900, 900]) {
    worker.markE2bUnavailable();
    const calls = probe.mock.calls.length;
    await vi.advanceTimersByTimeAsync(delay * 1000 - 1);
    expect(await worker.healthy()).toEqual([]);
    expect(probe).toHaveBeenCalledTimes(calls);
    await vi.advanceTimersByTimeAsync(1);
    await worker.requireHealthy();
  }
  worker.markE2bStarted();
  worker.markE2bUnavailable();
  await vi.advanceTimersByTimeAsync(30_000);
  await worker.requireHealthy();
});
