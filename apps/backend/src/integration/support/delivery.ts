import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { expect, onTestFinished } from "vitest";
import { registerApplicationRoutes } from "../../routes/applications.js";
import { LocalArtifactStorage } from "../../services/artifacts/artifact-storage.js";
import type { RequestLimits } from "../../services/request-limits.js";
import type { ReportModel } from "../../services/applications/report-actions.js";
import type { SubmitPublication } from "@cogniplane/shared-types";
import { TeamStore } from "../../services/team-store.js";
import { devDataRoutes } from "../../test-helpers/data-routes.js";
import { createTestConfig } from "../../test-helpers/test-config.js";
import { appPool, superuserPool } from "./database.js";
import { seedMembership, seedTenant, seedUser } from "./fixtures.js";
import { approvedReport } from "./publication.js";

export const referenceTime = new Date("2026-12-07T09:00:00Z");
export const sourceSnapshotAt = new Date("2026-12-07T08:30:00Z");
export const metrics = {
  executorStartMs: 1,
  executorDurationMs: 10,
  inputBytes: 150,
  outputBytes: 20,
  estimatedCostMicrousd: 0
};

export async function setup(reportModel?: ReportModel, limits?: RequestLimits) {
  const tenantId = await seedTenant();
  async function member(role: "owner" | "member" = "member", org = tenantId) {
    const userId = await seedUser();
    await seedMembership(org, userId, role);
    return { userId, tenantId: org, role, coolingOffMs: 0, securityVersion: 0 };
  }
  const alex = await member("owner"),
    priya = await member(),
    david = await member(),
    lea = await member(),
    sarah = await member();
  const root = await mkdtemp(join(tmpdir(), "result-delivery-"));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  const report = await approvedReport(tenantId, alex.userId, priya.userId, new LocalArtifactStorage(root), true);
  const { applications, datasets, applicationId, datasetId, author, expected, columns } = report;
  await datasets.upsertDatasetGrant(
    tenantId,
    datasetId,
    { userId: david.userId, role: "reader", canReview: true },
    alex
  );
  await datasets.upsertDatasetGrant(tenantId, datasetId, { userId: lea.userId, role: "data_owner" }, alex);
  await report.addEvidence();
  const upload = (at = sourceSnapshotAt) =>
    datasets.uploadCsvSnapshot(tenantId, datasetId, Buffer.from(report.csvText), {
      uploadedByUserId: alex.userId,
      sourceSnapshotAt: at
    });
  const snap = await upload();
  async function propose(...readers: (typeof sarah)[]) {
    const proposal = await report.proposal(sarah.userId);
    await applications.submitPublication(tenantId, applicationId, author, {
      ...proposal,
      readerIds: readers.map((r) => r.userId)
    });
    const { contractId, revision } = (await report.preview()).current!;
    return async () => {
      for (const kind of ["calculation", "audience"] as const)
        await applications.decidePublication(
          tenantId,
          applicationId,
          kind === "calculation" ? david : lea,
          { contractId, revision, kind, outcome: "approve", reason: "Verified" },
          "step_up"
        );
    };
  }
  async function distribute(terms: Partial<SubmitPublication> = {}) {
    const proposal = await report.proposal(sarah.userId);
    await applications.submitPublication(tenantId, applicationId, author, { ...proposal, ...terms });
    const { contractId, revision } = (await report.preview()).current!;
    for (const kind of ["calculation", "audience"] as const) {
      const decision = { contractId, revision, kind, outcome: "approve" as const, reason: "Checked terms" };
      if (kind === "audience" && terms.permissions)
        await expect(
          applications.decidePublication(tenantId, applicationId, lea, decision, "step_up")
        ).rejects.toMatchObject({ statusCode: 409 });
      await applications.decidePublication(
        tenantId,
        applicationId,
        kind === "calculation" ? david : lea,
        { ...decision, confirmDistribution: true },
        "step_up"
      );
    }
  }
  const enqueue = () =>
    applications.enqueueRun(tenantId, applicationId, {
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: alex.userId,
      referenceTime
    });
  const claim = async (run?: Awaited<ReturnType<typeof enqueue>>) => {
    const { runId } = run ?? (await enqueue());
    const { attempt } = (await applications.claimRunAttempt(tenantId, runId, "worker", 60000))!;
    return {
      tenantId,
      runId,
      attemptId: attempt.attemptId,
      fencingToken: attempt.fencingToken,
      columns,
      previewRows: [expected],
      totalRowCount: 1,
      sourceSnapshotAt,
      inputSnapshotIds: { sales: snap.snapshotId },
      ...metrics
    };
  };
  const app = Fastify();
  let actor = sarah;
  app.addHook("onRequest", async (request) => {
    request.auth = { ...actor, session: { securityVersion: actor.securityVersion } } as never;
  });
  await registerApplicationRoutes(app, {
    db: appPool(),
    reportModel,
    limits,
    datasets,
    applications,
    dataRoutes: devDataRoutes(),
    config: createTestConfig({ APPLICATION_APPROVER_COOLING_OFF_MS: 0 })
  });
  onTestFinished(() => app.close());
  async function request(who: typeof sarah, url: string, status: number, payload?: object, remove = false) {
    actor = who;
    const response = await app.inject({ method: remove ? "DELETE" : payload ? "POST" : "GET", url, payload });
    expect(response.statusCode, response.body).toBe(status);
    if (!payload && !url.startsWith("/applications/"))
      expect(response.headers["cache-control"]).toBe("private, no-store");
    if (response.headers["content-type"]?.startsWith("text/csv")) return response.body;
    return response.body ? response.json() : null;
  }
  const lifecyclePath = "/applications/" + applicationId + "/publication/lifecycle";
  async function changeDelivery(action: "pause" | "resume" | "retire", status = 204) {
    const { lifecycle } = await report.preview(lea);
    return request(lea, lifecyclePath, status, { action, version: lifecycle!.version, reason: "Owner decision" });
  }
  const history = "/reports/" + applicationId + "/publications";
  const withdrawals = "/datasets/" + datasetId + "/withdrawals";
  const read = (id: string, who = sarah, status = 200) => request(who, "/publications/" + id, status);
  const publish = async () => applications.publishAttemptOutput(await claim());
  const approve = async (...readers: (typeof sarah)[]) => (await propose(...readers))();
  return {
    ...report,
    secondReport: () =>
      approvedReport(
        tenantId,
        alex.userId,
        priya.userId,
        new LocalArtifactStorage(root),
        true,
        undefined,
        undefined,
        datasetId
      ),
    distribute,
    changeDelivery,
    lifecyclePath,
    tenantId,
    alex,
    priya,
    lea,
    david,
    sarah,
    member,
    request,
    history,
    withdrawals,
    read,
    propose,
    approve,
    enqueue,
    claim,
    publish,
    snap,
    upload,
    app
  };
}

export async function continuingSetup(mode: "continuing" | "subteams" = "subteams") {
  const fixture = await setup();
  const {
    tenantId,
    applicationId,
    alex,
    priya,
    sarah,
    member,
    david,
    lea,
    applications,
    preview,
    proposal,
    request,
    history,
    publish
  } = fixture;
  const newcomer = await member(),
    store = new TeamStore(appPool(), 0);
  const db = superuserPool();
  await db.query(
    "INSERT INTO teams(tenant_id,team_id,name,preset) VALUES ($1,'west','West','consumer'), ($1,'sales','Sales','consumer')",
    [tenantId]
  );
  await db.query(
    "INSERT INTO team_assignments(tenant_id,team_id,user_id,duty) VALUES ($1,'sales',$2,'member'),($1,'west',$3,'manager')",
    [tenantId, sarah.userId, priya.userId]
  );
  const roster = (await preview(alex)).teams.find((t) => t.teamId === "sales" && t.mode === mode)!;
  await applications.submitPublication(tenantId, applicationId, alex, {
    ...(await proposal(sarah.userId)),
    permissions: ["project", "questions", "export"],
    team: { teamId: "sales", mode, rosterHash: roster.rosterHash }
  });
  const { contractId, revision } = (await preview()).current!;
  for (const kind of ["calculation", "audience"] as const)
    await applications.decidePublication(
      tenantId,
      applicationId,
      kind === "calculation" ? david : lea,
      {
        contractId,
        revision,
        kind,
        outcome: "approve",
        confirmDistribution: true,
        reason: "Approve team and history"
      },
      "step_up"
    );
  await publish();
  const [first] = await request(sarah, history, 200);
  const move = { kind: "parent", teamId: "west", parentId: "sales" } as const;
  const commit = async (change: Parameters<typeof store.preview>[2], actor = alex) =>
    store.commit(tenantId, actor, change, (await store.preview(tenantId, actor, change)).version);
  const add = { kind: "roster", action: "add", duty: "member", userId: newcomer.userId, teamId: "west" } as const;
  const reviewPath = "/applications/" + applicationId + "/publication";
  const closePath = reviewPath + "/close-audience";
  const confirmation = async () => ({
    contractId,
    version: (await request(lea, reviewPath, 200)).audienceClosure.version,
    reason: "End admissions"
  });
  const close = async () => request(lea, closePath, 204, await confirmation());
  return { ...fixture, contractId, first, newcomer, store, db, commit, move, add, confirmation, close, closePath };
}
