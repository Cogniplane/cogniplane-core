import Fastify from "fastify";
import { describe, expect, onTestFinished, test } from "vitest";
import { registerApplicationRoutes } from "../routes/applications.js";
import { devDataRoutes } from "../test-helpers/data-routes.js";
import { createTestConfig } from "../test-helpers/test-config.js";
import { adminDatabaseUrl, appPool, superuserPool } from "./support/database.js";
import { seedMembership, seedTenant, seedUser } from "./support/fixtures.js";
import { ownerRoutes } from "./support/owner-routes.js";
import { approvedReport } from "./support/publication.js";

async function setup(solo = false) {
  const tenantId = await seedTenant();
  const member = async (role: "owner" | "member" = "member") => {
    const userId = await seedUser();
    await seedMembership(tenantId, userId, role);
    return { tenantId, userId, role, coolingOffMs: 0, session: { familyId: "test", securityVersion: 0 } };
  };
  const alex = await member("owner");
  const priya = solo ? alex : await member();
  const report = await approvedReport(tenantId, alex.userId, priya.userId);
  const { applications, datasets, applicationId, datasetId } = report;
  const app = Fastify();
  let actor = priya;
  app.addHook("onRequest", async (request) => {
    request.auth = actor as never;
  });
  await registerApplicationRoutes(app, {
    db: appPool(),
    datasets,
    applications,
    dataRoutes: devDataRoutes(),
    config: { ...createTestConfig(), APPLICATION_APPROVER_COOLING_OFF_MS: 0 }
  });
  onTestFinished(() => app.close());
  const url = "/applications/" + applicationId + "/publication";
  const request = async (who: typeof priya, status: number, payload?: object, path = url) => {
    actor = who;
    const res = await app.inject({ method: payload ? "POST" : "GET", url: path, payload });
    expect(res.statusCode, res.body).toBe(status);
    return res.body ? res.json() : null;
  };
  const grant = (who: typeof priya, role: "reader" | "data_owner", canReview = false) =>
    datasets.upsertDatasetGrant(tenantId, datasetId, { userId: who.userId, role, canReview }, alex);
  return { ...report, tenantId, member, priya, alex, grant, request, url };
}

describe.skipIf(!adminDatabaseUrl())("publication review", () => {
  test("a team proposal binds only active direct members and expires if the roster changes before approval", async () => {
    const { tenantId, member, priya, grant, request, url, addEvidence, proposal } = await setup();
    const david = await member(),
      lea = await member(),
      sarah = await member(),
      pending = await member();
    await grant(david, "reader", true);
    await grant(lea, "data_owner");
    await addEvidence();
    const db = superuserPool();
    await db.query(
      `INSERT INTO teams(tenant_id,team_id,name,preset,parent_id) VALUES
      ($1,'sales','Sales','consumer',NULL),($1,'child','East','consumer','sales'),
      ($2,'sales','Other tenant','consumer',NULL)`,
      [tenantId, await seedTenant()]
    );
    await db.query(
      `INSERT INTO team_assignments(tenant_id,team_id,user_id,duty,pending) VALUES
      ($1,'sales',$2,'manager',false),($1,'sales',$3,'member',false),
      ($1,'sales',$4,'member',true),($1,'child',$5,'member',false)`,
      [tenantId, priya.userId, sarah.userId, pending.userId, david.userId]
    );
    const { teams } = await request(priya, 200);
    expect(teams).toEqual([
      { teamId: "sales", name: "Sales", readerIds: [sarah.userId], rosterHash: expect.any(String) },
      { teamId: "sales", name: "Sales", mode: "continuing", readerIds: [sarah.userId], rosterHash: expect.any(String) }
    ]);
    const input = { ...(await proposal(sarah.userId)), team: { teamId: "sales", rosterHash: teams[0].rosterHash } };
    await request(priya, 409, { ...input, readerIds: [sarah.userId, pending.userId] });
    await request(priya, 409, { ...input, team: { ...input.team, teamId: "child" } });
    await request(priya, 409, { ...input, team: { ...input.team, rosterHash: "a".repeat(64) } });
    await request(priya, 204, input);
    const review = await request(david, 200);
    expect(review).toMatchObject({
      teams: [],
      current: { team: { name: "Sales" }, readers: [{ userId: sarah.userId }] }
    });
    expect(review.current).not.toHaveProperty("readerMemberships");
    // A process running the earlier named-reader check must deny team grants.
    const legacy = await db.query(
      `SELECT terms->'readerMemberships'->>0=extract(epoch FROM m.created_at)::text AS visible
         FROM application_publication_contracts c JOIN tenant_memberships m USING (tenant_id)
         WHERE c.tenant_id=$1 AND c.contract_id=$2 AND m.user_id=$3`,
      [tenantId, review.current.contractId, sarah.userId]
    );
    expect(legacy.rows).toEqual([{ visible: false }]);
    const decision = { contractId: review.current.contractId, revision: 1, outcome: "approve", reason: "Checked" };
    await request(david, 204, { ...decision, kind: "calculation" }, url + "/decisions");
    await db.query("UPDATE team_assignments SET pending=false WHERE tenant_id=$1 AND pending", [tenantId]);
    await request(lea, 409, { ...decision, kind: "audience" }, url + "/decisions");
    expect(await request(lea, 200)).toMatchObject({ status: "stale", canDecide: null });
    await request(priya, 409, { ...input, expectedRevision: 1 });
  });

  test("release approval alone grants no publication and two independent reviewers must approve the same terms", async () => {
    const {
      member,
      priya,
      alex,
      grant,
      request,
      url,
      addEvidence,
      proposal,
      preview,
      applicationId,
      tenantId,
      applications
    } = await setup();
    const david = await member(),
      lea = await member(),
      sarah = await member();
    await grant(david, "reader", true);
    await grant(lea, "data_owner");
    expect(await preview()).toMatchObject({ candidate: null, status: "unsubmitted" });
    await addEvidence();
    const input = await proposal(sarah.userId);
    expect(await request(sarah, 404)).toMatchObject({ error: "publication_unavailable" });
    await request(david, 404, input);
    await request(priya, 409, { ...input, policy: "sole_owner_self_only", readerIds: [priya.userId] });
    await request(priya, 409, { ...input, readerIds: ["invited"] });
    await request(priya, 204, input);
    expect(await request(priya, 409, input)).toMatchObject({ error: "publication_changed" });
    const review = await request(david, 200);
    expect(review).toMatchObject({
      status: "calculation",
      canDecide: "calculation",
      members: [],
      candidate: { evidence: [{ row: { booked: 120000 } }] }
    });
    expect((await request(david, 200, undefined, "/publication-reviews"))[0]).toMatchObject({
      applicationId,
      kind: "calculation"
    });
    await request(david, 404, undefined, "/applications/" + applicationId);
    const decision = {
      contractId: review.current.contractId,
      revision: 1,
      kind: "calculation" as const,
      outcome: "approve" as const,
      reason: "Checked the booked sum"
    };
    const path = url + "/decisions";
    expect(await request(priya, 403, decision, path)).toMatchObject({ error: "forbidden" });
    await request(lea, 409, { ...decision, kind: "audience" }, path);
    await expect(
      applications.decidePublication(tenantId, applicationId, { ...david, coolingOffMs: 86400000 }, decision, "step_up")
    ).rejects.toMatchObject({ statusCode: 403 });
    const race = await Promise.allSettled(
      [1, 2].map(() => applications.decidePublication(tenantId, applicationId, david, decision, "step_up"))
    );
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await request(david, 403, { ...decision, kind: "audience" }, path);
    await request(lea, 204, { ...decision, kind: "audience", reason: "Checked named recipients" }, path);
    expect(await preview()).toMatchObject({
      status: "ready",
      decisions: [{ actor: { userId: david.userId } }, { actor: { userId: lea.userId } }]
    });
    await request(sarah, 404);
    await request(sarah, 404, undefined, "/applications/" + applicationId);
    const revision = await proposal(sarah.userId);
    await request(priya, 204, { ...revision, readerIds: [sarah.userId, alex.userId] });
    expect(await preview()).toMatchObject({ status: "calculation", decisions: [], previous: { revision: 1 } });
    await request(lea, 409, { ...decision, kind: "audience" }, path);
    const next = (await preview()).current!;
    await request(
      david,
      204,
      { ...decision, revision: 2, contractId: next.contractId, outcome: "request_changes" },
      path
    );
    expect((await preview()).status).toBe("changes_requested");
    expect(await applications.publicationTasks(tenantId, alex)).toEqual([]);
    expect(await applications.publicationTasks(tenantId, priya)).toMatchObject([{ kind: "resubmit" }]);
    await request(priya, 204, { ...(await proposal(sarah.userId)), readerIds: [sarah.userId, alex.userId] });
    expect(await preview()).toMatchObject({ approvedRevision: 1, current: { revision: 3 }, previous: { revision: 1 } });
    const events = await superuserPool().query(
      "SELECT event_type,payload FROM audit_events WHERE tenant_id=$1 AND event_type LIKE 'application.publication_%'",
      [tenantId]
    );
    expect(events.rows.some((e) => e.event_type === "application.publication_refused")).toBe(true);
    expect(JSON.stringify(events.rows)).not.toContain("120000");
  });

  test("archive shows a pending calculation decision and fences an earlier preview", async () => {
    const { priya, alex, member, tenantId, addEvidence, request, grant, proposal, preview, url } = await setup();
    const david = await member(),
      sarah = await member();
    await grant(david, "reader", true);
    await addEvidence();
    await request(priya, 204, await proposal(sarah.userId));
    const archive = await ownerRoutes({ tenantId, ownerId: alex.userId });
    const initial = (await archive.preview(david.userId)).json();
    const { contractId } = (await preview()).current!;
    await request(
      david,
      204,
      { contractId, revision: 1, kind: "calculation", outcome: "approve", reason: "Checked" },
      url + "/decisions"
    );
    expect((await archive.preview(david.userId)).json().publications).toMatchObject([
      { pendingReview: true, reviews: true }
    ]);
    expect((await archive.archive(david.userId, { revision: initial.revision, successors: [] })).statusCode).toBe(409);
  });

  test("the effective freshness limit and stable evidence are bound to the approval", async () => {
    const {
      priya,
      request,
      preview,
      addEvidence,
      proposal,
      tenantId,
      datasetId,
      applicationId,
      applications,
      releaseId
    } = await setup(true);
    const db = superuserPool();
    await db.query("UPDATE datasets SET max_freshness_seconds=3600 WHERE tenant_id=$1 AND dataset_id=$2", [
      tenantId,
      datasetId
    ]);
    const testCaseId = await addEvidence();
    const submit = await proposal(priya.userId);
    await request(priya, 204, { ...submit, policy: "sole_owner_self_only" });
    const current = (await preview()).current!;
    expect(current.candidate.maxAgeSeconds).toBe(3600);
    await applications.decidePublication(
      tenantId,
      applicationId,
      priya,
      { contractId: current.contractId, revision: 1, kind: "solo", outcome: "approve", reason: "Checked" },
      "strong"
    );
    async function rerun(passed: boolean) {
      const revisionHash = current.candidate.revisionHash;
      const { executionId } = await applications.reserveTestCaseExecution(tenantId, {
        applicationId,
        releaseId,
        testCaseId,
        expectedRevisionHash: revisionHash,
        reserveMs: 5000
      });
      await applications.recordTestResult(tenantId, {
        executionId,
        applicationId,
        releaseId,
        testCaseId,
        revisionHash,
        passed,
        actualRowCount: 1,
        actualRows: [{ booked: 120000 }],
        durationMs: 5,
        actorUserId: priya.userId,
        diffSummary: "Test"
      });
    }
    await rerun(true);
    expect((await preview()).status).toBe("ready");
    await rerun(false);
    expect((await preview()).status).toBe("stale");
    await rerun(true);
    expect((await preview()).status).toBe("stale");
  });

  test("the author and the first reviewer stay disqualified even when they hold both grants", async () => {
    const { member, priya, grant, request, url, addEvidence, proposal, preview, datasets, datasetId, tenantId, alex } =
      await setup();
    const reviewer = await member();
    await grant(reviewer, "data_owner", true);
    await datasets.upsertDatasetGrant(
      tenantId,
      datasetId,
      {
        userId: priya.userId,
        role: "data_owner",
        canBuild: true,
        canSubmit: true,
        canReview: true
      },
      alex
    );
    await addEvidence();
    await request(priya, 204, await proposal((await member()).userId));
    const { contractId } = (await preview()).current!;
    const decision = { contractId, revision: 1, kind: "calculation", outcome: "approve", reason: "Verified" };
    const path = url + "/decisions";
    await request(priya, 403, decision, path);
    await request(reviewer, 204, decision, path);
    await request(priya, 403, { ...decision, kind: "audience" }, path);
    await request(reviewer, 403, { ...decision, kind: "audience" }, path);
    expect((await preview()).status).toBe("audience");
  });

  test("the synthetic Acme total compares fractional amounts at DOUBLE precision", async () => {
    const tenantId = await seedTenant();
    const owner = await seedUser();
    await seedMembership(tenantId, owner, "owner");
    const report = await approvedReport(tenantId, owner, owner, undefined, true);
    await report.addEvidence(true, true);
    expect((await report.preview()).candidate?.evidence[0]?.row.booked).toBeCloseTo(120000.7, 8);
  });

  test("publication requires an explicit known input type for every required column", async () => {
    const cases: Parameters<typeof approvedReport>[6][] = [
      null,
      { amount: "number" },
      { amount: "unknown", state: "text" }
    ];
    for (const types of cases) {
      const tenantId = await seedTenant();
      const owner = await seedUser();
      await seedMembership(tenantId, owner, "owner");
      const report = await approvedReport(tenantId, owner, owner, undefined, false, undefined, types);
      await report.addEvidence();
      expect((await report.preview()).candidate).toBeNull();
    }
  });

  test("erasing an added failed case cannot reinstate signed evidence", async () => {
    const { priya, request, applicationId, tenantId, addEvidence, preview, proposal, applications } = await setup(true);
    await addEvidence();
    await request(priya, 204, { ...(await proposal(priya.userId)), policy: "sole_owner_self_only" });
    const current = (await preview()).current!;
    await applications.decidePublication(
      tenantId,
      applicationId,
      priya,
      { contractId: current.contractId, revision: 1, kind: "solo", outcome: "approve", reason: "Verified" },
      "strong"
    );
    expect((await preview()).status).toBe("ready");
    const failed = await addEvidence(false);
    expect((await preview()).status).toBe("stale");
    await applications.eraseTestFixture(tenantId, applicationId, failed, priya.userId, priya);
    expect((await preview()).status).toBe("stale");
    expect((await preview()).candidate?.candidateHash).not.toEqual(current.candidate.candidateHash);
  });

  test("pending approval follows uninterrupted submission rights, independently of sessions and uploads", async () => {
    const { member, grant, request, priya, alex, url, addEvidence, proposal, tenantId, datasetId, datasets } =
      await setup();
    const david = await member(),
      sarah = await member();
    await grant(david, "reader", true);
    await addEvidence();
    await request(priya, 204, await proposal(sarah.userId));
    const { contractId } = (await request(david, 200)).current;
    await request(
      david,
      204,
      { contractId, revision: 1, kind: "calculation", outcome: "approve", reason: "Verified" },
      url + "/decisions"
    );
    const update = (canSubmit: boolean) =>
      datasets.upsertDatasetGrant(
        tenantId,
        datasetId,
        { userId: priya.userId, role: "reader", canBuild: true, canSubmit, canUpload: true },
        alex
      );
    await update(true);
    await superuserPool().query(
      "UPDATE accounts SET security_version=security_version+1 WHERE tenant_id=$1 AND user_id=$2",
      [tenantId, priya.userId]
    );
    expect((await request(alex, 200)).status).toBe("audience");
    await update(false);
    await update(true);
    expect((await request(alex, 200)).status).toBe("stale");
  });

  test("changed authority and test evidence invalidate pending decisions", async () => {
    const {
      member,
      grant,
      request,
      priya,
      alex,
      url,
      addEvidence,
      proposal,
      preview,
      applications,
      tenantId,
      applicationId,
      datasetId,
      datasets
    } = await setup();
    const david = await member(),
      sarah = await member();
    await grant(david, "reader", true);
    await addEvidence();
    const first = await proposal(sarah.userId);
    await request(priya, 204, first);
    const { contractId } = (await preview()).current!;
    const decision = { contractId, revision: 1, kind: "calculation", outcome: "approve", reason: "Verified" };
    await request(david, 204, decision, url + "/decisions");
    await datasets.deleteDatasetGrant(tenantId, datasetId, david.userId, alex);
    await request(alex, 409, { ...decision, kind: "audience" }, url + "/decisions");
    await grant(david, "reader", true);
    expect((await preview()).status).toBe("stale");
    await request(priya, 204, await proposal(sarah.userId));
    await addEvidence();
    expect((await preview()).status).toBe("stale");
    await expect(applications.getPublication(await seedTenant(), applicationId, alex)).rejects.toMatchObject({
      statusCode: 403
    });
  });

  test("reader reinstatement and switching away from an approved release require new terms", async () => {
    const { member, priya, addEvidence, proposal, preview, request, tenantId, applicationId, releaseId } =
      await setup();
    const reader = await member();
    await addEvidence();
    await request(priya, 204, await proposal(reader.userId));
    const db = superuserPool();
    await db.query("DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2", [tenantId, reader.userId]);
    await seedMembership(tenantId, reader.userId);
    expect((await preview()).status).toBe("stale");
    await request(priya, 204, await proposal(reader.userId));
    await db.query("UPDATE applications SET active_release_id=NULL WHERE tenant_id=$1 AND application_id=$2", [
      tenantId,
      applicationId
    ]);
    await db.query("UPDATE applications SET active_release_id=$3 WHERE tenant_id=$1 AND application_id=$2", [
      tenantId,
      applicationId,
      releaseId
    ]);
    expect((await preview()).status).toBe("stale");
  });

  test("solo is explicit, self-only, strongly confirmed and cannot return after another account leaves", async () => {
    const { alex, member, url, request, addEvidence, proposal, preview, applications, tenantId, applicationId } =
      await setup(true);
    await addEvidence();
    const input = await proposal(alex.userId);
    await request(alex, 204, { ...input, policy: "sole_owner_self_only" });
    const { contractId } = (await preview()).current!;
    const decision = {
      contractId,
      revision: 1,
      kind: "solo" as const,
      outcome: "approve" as const,
      reason: "Confirmed self-only policy"
    };
    await request(alex, 403, decision, url + "/decisions");
    await expect(
      applications.decidePublication(tenantId, applicationId, alex, decision, "step_up")
    ).rejects.toMatchObject({
      statusCode: 403
    });
    await applications.decidePublication(tenantId, applicationId, alex, decision, "strong");
    expect((await preview()).status).toBe("ready");
    const second = await member();
    expect((await preview()).status).toBe("stale");
    await superuserPool().query("DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2", [
      tenantId,
      second.userId
    ]);
    expect((await preview()).soloAvailable).toBe(false);
  });
});
