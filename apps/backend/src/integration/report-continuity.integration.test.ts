import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import multipart from "@fastify/multipart";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { registerApplicationRoutes } from "../routes/applications.js";
import { LocalArtifactStorage } from "../services/artifacts/artifact-storage.js";
import { ApplicationPolicyGuard } from "../services/applications/application-policy.js";
import { ApplicationRunWorker } from "../services/applications/application-run-worker.js";
import { PolicyDecisionStore } from "../services/policy/policy-decision-store.js";
import { PolicyRuleStore } from "../services/policy/policy-rule-store.js";
import { TenantSettingsStore } from "../services/tenant-settings-store.js";
import { devDataRoutes } from "../test-helpers/data-routes.js";
import { createSilentLogger } from "../test-helpers/silent-logger.js";
import { createTestConfig } from "../test-helpers/test-config.js";
import { adminDatabaseUrl, appPool, maintenancePool, superuserPool } from "./support/database.js";
import { seedMembership, seedScheduledJob, seedTenant, seedUser } from "./support/fixtures.js";
import { approvedReport } from "./support/publication.js";
import { ownerRoutes } from "./support/owner-routes.js";

async function setup(solo = false) {
  const tenantId = await seedTenant();
  const db = superuserPool();
  async function member(name: string, role: "owner" | "member" = "member") {
    const userId = await seedUser();
    await seedMembership(tenantId, userId, role);
    await db.query("UPDATE users SET display_name=$1 WHERE user_id=$2", [name, userId]);
    return { tenantId, userId, role, coolingOffMs: 0, securityVersion: 0 };
  }
  const alex = await member("Alex", "owner");
  const priya = solo ? alex : await member("Priya");
  const noor = solo ? alex : await member("Noor");
  const lea = solo ? alex : await member("Léa");
  const david = solo ? alex : await member("David");
  const sarah = solo ? alex : await member("Sarah");
  const root = await mkdtemp(join(tmpdir(), "continuity-"));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  const report = await approvedReport(tenantId, alex.userId, priya.userId, new LocalArtifactStorage(root), true, tenantId);
  const { applications, datasets, applicationId, datasetId, author, columns } = report;
  const path = "/applications/" + applicationId;
  const upload = "/datasets/" + datasetId + "/snapshots/csv";
  const grant = async (canUpload = false) =>
    datasets.upsertDatasetGrant(tenantId, datasetId, { userId: noor.userId, role: "reader", canUpload }, lea);
  if (!solo) {
    await datasets.upsertDatasetGrant(tenantId, datasetId, { userId: lea.userId, role: "data_owner" }, alex);
    await datasets.upsertDatasetGrant(tenantId, datasetId, { userId: david.userId, role: "reader", canReview: true }, lea);
    await datasets.upsertDatasetGrant(
      tenantId,
      datasetId,
      { userId: priya.userId, role: "reader", canBuild: true, canSubmit: true, canUpload: true },
      lea
    );
    await grant();
  }
  await report.addEvidence();
  async function approve() {
    const proposal = await report.proposal(sarah.userId);
    await applications.submitPublication(tenantId, applicationId, author, {
      ...proposal,
      policy: solo ? "sole_owner_self_only" : "independent"
    });
    const { contractId, revision } = (await report.preview()).current!;
    for (const kind of solo ? (["solo"] as const) : (["calculation", "audience"] as const))
      await applications.decidePublication(
        tenantId,
        applicationId,
        kind === "calculation" ? david : lea,
        { contractId, revision, kind, outcome: "approve", reason: "Checked the weekly total" },
        solo ? "strong" : "step_up"
      );
  }
  await approve();
  const app = Fastify();
  await app.register(multipart);
  let actor = sarah;
  app.addHook("onRequest", async (request) => {
    request.auth = { ...actor, session: { familyId: "fixture", securityVersion: actor.securityVersion } } as never;
  });
  await registerApplicationRoutes(app, {
    db: appPool(),
    datasets,
    applications,
    dataRoutes: devDataRoutes(),
    config: createTestConfig()
  });
  onTestFinished(() => app.close());
  const inject = async (who: typeof alex, url: string, payload?: object) => {
    actor = who;
    return app.inject({ method: payload ? "POST" : "GET", url, payload });
  };
  const request = async (who: typeof alex, url: string, status = 200, payload?: object) => {
    const res = await inject(who, url, payload);
    expect(res.statusCode, res.body).toBe(status);
    if (url === "/report-tasks") expect(res.headers["cache-control"]).toBe("private, no-store");
    return res.body ? res.json() : null;
  };
  const tasks = async (who: typeof alex) => request(who, "/report-tasks");
  const archive = await ownerRoutes({ tenantId, ownerId: alex.userId });
  // The worker resolves and checks the real CSV. Only the E2B boundary is simulated.
  const executeDuckDb = vi.fn(async ({ inputs }: { inputs: { bytes: Buffer }[] }) => {
    const lines = inputs[0]!.bytes
      .toString()
      .trim()
      .split("\n")
      .slice(1)
      .map((line) => line.split(","));
    const booked = lines.reduce((total, row) => total + (row[3] === "Booked" ? Number(row[2]) : 0), 0);
    return {
      sandboxId: null,
      columns,
      rows: [{ week_start: lines[0]![0]!, week_end: lines.at(-1)![0]!, booked }],
      totalRowCount: 1,
      executorStartMs: 1,
      executorDurationMs: 10,
      inputBytes: inputs[0]!.bytes.length,
      outputBytes: 20,
      estimatedCostMicrousd: 0
    };
  });
  const worker = new ApplicationRunWorker({
    executors: ["e2b_duckdb"],
    db: appPool(),
    maintenanceDb: maintenancePool(),
    applications,
    datasets,
    executor: { ...applications.getRuntimeDescriptor(), executeDuckDb },
    logger: createSilentLogger(),
    policyGuard: new ApplicationPolicyGuard({
      rules: new PolicyRuleStore(appPool()),
      decisions: new PolicyDecisionStore(appPool()),
      tenantSettings: new TenantSettingsStore(appPool())
    })
  });
  onTestFinished(() => worker.close());
  const due = async () => {
    await db.query(
      "UPDATE applications SET next_run_at=least(now(),$3::timestamptz)-interval '1 minute' WHERE tenant_id=$1 AND application_id=$2",
      [tenantId, applicationId, new Date()]
    );
    expect(await worker.tick()).toMatchObject({ enqueued: 1, processed: 1 });
  };
  const handover = async () => {
    const app = (await request(priya, path)).application;
    await request(alex, path + "/maintenance", 204, {
      action: "offer",
      version: app.responsibilityVersion,
      userId: noor.userId
    });
    const [offer] = (await tasks(noor)).assignments;
    expect(offer).not.toHaveProperty("builderDatasetId");
    await request(noor, path + "/maintenance", 204, { action: "accept", version: offer.responsibilityVersion });
  };
  return {
    alex,
    priya,
    noor,
    lea,
    david,
    sarah,
    tenantId,
    applicationId,
    datasetId,
    app,
    csvText: report.csvText,
    inject,
    path,
    upload,
    grant,
    approve,
    request,
    tasks,
    archive,
    worker,
    due,
    handover,
    executeDuckDb,
    db,
    applications,
    datasets,
    member
  };
}

function csv(start: string, end: string, amount: number) {
  return { csvText: `sale_date,transaction_id,amount,state\n${start},AC-05,${amount},Booked\n${end},AC-06,9000,Pending\n` };
}

describe.skipIf(!adminDatabaseUrl())("weekly publication continuity", () => {
  test.each([false, true])(
    "the scheduled worker keeps the previous week until a fresh upload and retry (solo %s)",
    async (solo) => {
      const {
        alex,
        priya,
        noor,
        sarah,
        tenantId,
        applicationId,
        path,
        upload,
        grant,
        request,
        tasks,
        archive,
        worker,
        due,
        handover,
        executeDuckDb,
        csvText,
        db
      } = await setup(solo);
      vi.useFakeTimers({ toFake: ["Date"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      vi.setSystemTime(new Date("2026-12-07T09:00:00Z"));
      await request(priya, upload, 201, { csvText, sourceSnapshotAt: "2026-12-07T08:30:00.000Z" });
      await due();
      const [original] = await request(sarah, "/reports");
      expect(original.latest.fields.map((field: { value: unknown }) => field.value)).toEqual([
        "2026-11-30",
        "2026-12-06",
        120000
      ]);
      const link = "/reports/" + applicationId + "/periods/" + original.latest.publicationId;
      expect((await request(sarah, link)).contact.name).toBe(solo ? "Alex" : "Priya");
      const jobId = solo ? null : await seedScheduledJob({ tenantId, userId: priya.userId });
      if (!solo) {
        const old = (await archive.preview(priya.userId)).json();
        expect(old.publications).toMatchObject([{ maintains: true, submitted: true, uploads: true, scheduled: true }]);
        await handover();
        expect((await archive.archive(priya.userId, { revision: old.revision, successors: [] })).statusCode).toBe(409);
        const plan = (await archive.preview(priya.userId)).json();
        expect(plan.publications).toMatchObject([{ maintains: false, submitted: true }]);
        const result = await archive.archive(priya.userId, { revision: plan.revision, successors: [] });
        expect(result.statusCode, result.body).toBe(200);
        await request(priya, "/report-tasks", 403);
        await request(noor, upload, 403, csv("2026-12-07", "2026-12-13", 130000));
        await grant(true);
      }
      vi.setSystemTime(new Date("2026-12-14T09:00:00Z"));
      await request(noor, upload, 201, csv("2026-12-07", "2026-12-13", 130000.5));
      await due();
      const [first] = await request(sarah, "/reports");
      expect(first.latest.fields[2].value).toBe(130000.5);
      const read = () => request(sarah, "/reports/" + applicationId);
      expect((await read()).contact.name).toBe(solo ? "Alex" : "Noor");
      vi.setSystemTime(new Date("2026-12-21T09:00:00Z"));
      await due();
      expect(executeDuckDb).toHaveBeenCalledTimes(2);
      expect(await read()).toMatchObject({ timing: { state: "failed" }, periods: [first.latest, original.latest] });
      const [issue] = (await tasks(noor)).refreshes;
      expect(issue).toMatchObject({
        cause: "stale",
        sourceName: "Finance",
        sourceVerifiedAt: first.latest.sourceVerifiedAt,
        canUpload: true
      });
      expect((await request(noor, path)).refreshProblem).toEqual(issue);
      if (!solo) {
        expect((await tasks(sarah)).refreshes).toEqual([]);
        expect((await tasks(alex)).refreshes).toEqual([]);
        await grant();
        expect((await tasks(noor)).refreshes[0]).toMatchObject({ canUpload: false, sourceOwner: "Léa" });
        await request(noor, upload, 403, csv("2026-12-14", "2026-12-20", 140000));
        await grant(true);
      }
      await request(noor, upload, 201, csv("2026-12-14", "2026-12-20", 140000));
      const retry = { retryRunId: issue.runId };
      await request(noor, path + "/runs", 409, { retryRunId: "other" });
      await request(noor, path + "/runs", 202, retry);
      expect((await tasks(noor)).refreshes[0].retrying).toBe(true);
      await request(noor, path + "/runs", 409, retry);
      // The test clock is independent of PostgreSQL's scheduler clock.
      await db.query("UPDATE applications SET next_run_at=now()+interval '1 day' WHERE tenant_id=$1", [tenantId]);
      expect((await worker.tick()).processed).toBe(1);
      expect((await tasks(noor)).refreshes).toEqual([]);
      await request(noor, path + "/runs", 409, retry);
      expect((await read()).periods[0].fields[2].value).toBe(140000);
      const saved = await request(sarah, link);
      expect(saved.selectedId).toBe(original.latest.publicationId);
      expect(saved.periods.at(-1)).toEqual(original.latest);
      expect(saved.contact.name).toBe(solo ? "Alex" : "Noor");
      if (jobId)
        expect(
          (
            await db.query("SELECT enabled,paused_reason FROM scheduled_jobs WHERE tenant_id=$1 AND job_id=$2", [
              tenantId,
              jobId
            ])
          ).rows
        ).toEqual([{ enabled: false, paused_reason: "security_change" }]);
    }
  );

  test("multipart timestamps are validated before and after the file", async () => {
    const { app, upload, priya, request, path } = await setup();
    await request(priya, path);
    const post = async (values: string[], first = false) => {
      const file =
        '--boundary\r\nContent-Disposition: form-data; name="file"; filename="sales.csv"\r\nContent-Type: text/csv\r\n\r\namount,state\n3,Booked\n\r\n';
      const fields = values
        .map((v) => '--boundary\r\nContent-Disposition: form-data; name="sourceSnapshotAt"\r\n\r\n' + v + "\r\n")
        .join("");
      return app.inject({
        method: "POST",
        url: upload,
        headers: { "content-type": "multipart/form-data; boundary=boundary" },
        payload: (first ? fields + file : file + fields) + "--boundary--\r\n"
      });
    };
    const at = "2024-01-01T00:00:00.000Z";
    for (const first of [true, false]) {
      expect((await post(["not-a-date"], first)).statusCode).toBe(400);
      expect((await post([at, at], first)).statusCode).toBe(400);
      expect((await post([at], first)).json().sourceSnapshotAt).toBe(at);
    }
  });

  test("the maintainer sees the invalid column and type without receiving its value", async () => {
    const { request, priya, upload, tasks, due } = await setup();
    await request(priya, upload, 201, {
      csvText: "sale_date,transaction_id,amount,state\n2026-12-07,AC-05,private,Booked\n"
    });
    await due();
    const [issue] = (await tasks(priya)).refreshes;
    expect(issue).toMatchObject({ cause: "input", inputIssue: 'Row 2 column "amount" is not a valid number.' });
    expect(JSON.stringify(issue)).not.toContain("private");
  });

  test("an offer to an account that changed no longer invites acceptance", async () => {
    const { priya, request, alex, path, noor, tasks, db, tenantId } = await setup();
    const version = (await request(priya, path)).application.responsibilityVersion;
    await request(alex, path + "/maintenance", 204, { action: "offer", userId: noor.userId, version });
    expect((await tasks(noor)).assignments).toHaveLength(1);
    await db.query("UPDATE accounts SET security_version=security_version+1 WHERE tenant_id=$1 AND user_id=$2", [
      tenantId,
      noor.userId
    ]);
    expect((await tasks({ ...noor, securityVersion: 1 })).assignments).toEqual([]);
  });

  test("a suspended maintainer leaves a value-free owner task and a valid schedule", async () => {
    const {
      alex,
      priya,
      noor,
      sarah,
      tenantId,
      applicationId,
      path,
      grant,
      request,
      tasks,
      upload,
      due,
      db,
      datasets,
      datasetId,
      lea
    } = await setup();
    await db.query("UPDATE accounts SET status='disabled' WHERE tenant_id=$1 AND user_id=$2", [tenantId, priya.userId]);
    await grant(true);
    await request(noor, upload, 201, csv("2026-12-14", "2026-12-20", 140000));
    await due();
    expect((await request(sarah, "/reports"))[0].latest.fields[2].value).toBe(140000);
    expect((await tasks(sarah)).assignments).toEqual([]);
    const [task] = (await tasks(alex)).assignments;
    expect(task).toMatchObject({ applicationId, maintainerName: null });
    expect(JSON.stringify(task)).not.toMatch(/140000|datasetId|fields|sqlQuery/);
    await request(alex, path + "/maintenance", 204, {
      action: "offer",
      userId: noor.userId,
      version: task.responsibilityVersion
    });
    const [offer] = (await tasks(noor)).assignments;
    await request(noor, path + "/maintenance", 204, { action: "accept", version: offer.responsibilityVersion });
    expect((await tasks(alex)).assignments).toEqual([]);
    await datasets.deleteDatasetGrant(tenantId, datasetId, noor.userId, lea);
    expect((await tasks(noor)).refreshes[0]).toMatchObject({
      cause: "access",
      sourceName: null,
      canUpload: false,
      runId: null,
      sourceVerifiedAt: null
    });
    await request(noor, path, 404);
  });

  test("an archived reviewer blocks delivery even if internal execution succeeds", async () => {
    const { priya, sarah, david, archive, request, due, path, tasks, upload } = await setup();
    const preview = (await archive.preview(david.userId)).json();
    expect((await archive.archive(david.userId, { revision: preview.revision, successors: [] })).statusCode).toBe(200);
    await request(priya, upload, 201, csv("2026-12-14", "2026-12-20", 140000));
    await due();
    const [problem] = (await tasks(priya)).refreshes;
    expect(problem.cause).toBe("review");
    await request(priya, path + "/runs", 409, { retryRunId: problem.runId });
    expect(await request(sarah, "/reports")).toEqual([]);
  });

  test("the archive revision covers the current approved audience and reviewers even without a grant", async () => {
    const { sarah, archive, david, approve, alex, tasks, request } = await setup();
    const before = (await archive.preview(sarah.userId)).json();
    expect(before.publications).toMatchObject([{ reads: true, reviews: false, readerImpact: "named" }]);
    expect((await archive.preview(david.userId)).json().publications).toMatchObject([{ reviews: true, reads: false }]);
    await approve();
    expect((await archive.archive(sarah.userId, { revision: before.revision, successors: [] })).statusCode).toBe(409);
    expect((await tasks(alex)).assignments).toEqual([]);
    await request({ ...alex, securityVersion: 19 }, "/report-tasks", 403);
  });
});
