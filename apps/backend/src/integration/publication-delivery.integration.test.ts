import { E2bApplicationExecutor } from "../services/applications/application-executor.js";
import { ApplicationTestRunner } from "../services/applications/application-test-runner.js";
import { APPLICATION_DEFAULT_TEMPLATE_ID } from "../services/applications/application-sql.js";
import pg from "pg";
import { describe, expect, test, vi } from "vitest";
import { ApplicationPolicyGuard } from "../services/applications/application-policy.js";
import { ApplicationTriggerStore } from "../services/applications/application-trigger-store.js";
import { ApplicationRunWorker } from "../services/applications/application-run-worker.js";
import { PolicyDecisionStore } from "../services/policy/policy-decision-store.js";
import { PolicyRuleStore } from "../services/policy/policy-rule-store.js";
import { RequestLimits } from "../services/request-limits.js";
import { TENANT_MEMBERSHIP_READ_LOCK_SQL } from "../services/member-authority.js";
import { ProjectStore } from "../services/project-store.js";
import type { ReportModel } from "../services/applications/report-actions.js";
import { WorkStore } from "../services/work-store.js";
import { TeamStore } from "../services/team-store.js";
import { TenantSettingsStore } from "../services/tenant-settings-store.js";
import { createSilentLogger } from "../test-helpers/silent-logger.js";
import { createTestConfig } from "../test-helpers/test-config.js";
import { adminDatabaseUrl, appPool, maintenancePool, superuserPool } from "./support/database.js";
import { seedMembership, seedTenant } from "./support/fixtures.js";
import { ownerRoutes } from "./support/owner-routes.js";
import { referenceTime, sourceSnapshotAt, metrics, setup, continuingSetup } from "./support/delivery.js";

describe.skipIf(!adminDatabaseUrl())("reviewed result delivery", () => {
  test("an inconclusive sandbox test preserves the signed calculation, but a Python exit invalidates it", async () => {
    const { tenantId, applicationId, releaseId, applications, owner, approve, sarah, preview, publish, history, request } = await setup();
    await approve(sarah);
    const evidence = async () => (await superuserPool().query(
      "SELECT result_id, passed, evidence_epoch FROM application_test_results WHERE tenant_id=$1 AND release_id=$2",
      [tenantId, releaseId]
    )).rows;
    const before = await evidence();
    const signed = await preview();
    expect(before).toMatchObject([{ passed: true }]);
    const outage = new Error("sensitive provider details");
    const getInfo = vi.fn().mockRejectedValueOnce(outage).mockResolvedValue({
      network: { denyOut: ["0.0.0.0/0"], allowPublicTraffic: false }
    });
    const run = vi.fn().mockResolvedValue({ exitCode: 0 });
    const kill = vi.fn().mockResolvedValue(undefined);
    const create = vi.fn().mockResolvedValue({
      sandboxId: "test-check", commands: { run }, kill,
      files: { write: vi.fn(), getInfo: vi.fn().mockResolvedValue({ size: 10 }), read: vi.fn().mockRejectedValue(outage) }
    });
    const executor = new E2bApplicationExecutor({
      apiKey: "test-key", templateId: APPLICATION_DEFAULT_TEMPLATE_ID, sandboxTimeoutMs: 60_000,
      networkConfirmTimeoutMs: 5000, networkRequestTimeoutMs: 5000, maxReadBytes: 1024,
      sandboxClass: { create, getInfo, connect: vi.fn(), kill: vi.fn() }
    });
    const runner = new ApplicationTestRunner({ applications, executor });
    const check = () => runner.runReleaseTests(tenantId, applicationId, releaseId, owner.userId, owner);
    for (const commands of [0, 2]) {
      await expect(check()).rejects.toMatchObject({ statusCode: 503, code: "executor_unavailable" });
      expect(run).toHaveBeenCalledTimes(commands);
      expect(await evidence()).toEqual(before);
      expect((await preview()).candidate!.candidateHash).toBe(signed.candidate!.candidateHash);
    }
    await publish();
    expect(await request(sarah, history, 200)).toHaveLength(1);
    const { CommandExitError } = await import("e2b");
    run.mockResolvedValueOnce({ exitCode: 0 }).mockRejectedValueOnce(
      new CommandExitError({ exitCode: 1, stdout: "", stderr: "private data" })
    );
    expect((await check()).results).toMatchObject([{ passed: false, errorMessage: "DuckDB execution failed (exit 1)" }]);
    expect((await evidence())[0].evidence_epoch).not.toBe(before[0].evidence_epoch);
    expect(kill).toHaveBeenCalledTimes(3);
  });

  test("a withdrawal preview and delivery history can run alongside a report reader", async () => {
    const { tenantId, applications, datasetId, lea, approve, sarah, publish, preview } = await setup();
    await approve(sarah);
    await publish();
    const reader = await appPool().connect();
    try {
      await reader.query("BEGIN");
      await reader.query(TENANT_MEMBERSHIP_READ_LOCK_SQL, [tenantId]);
      const checks = Promise.all([
        applications.withdrawalImpact(tenantId, lea, datasetId, { kind: "source" }),
        preview()
      ]);
      let released = false;
      const timer = setTimeout(() => {
        released = true;
        void reader.query("ROLLBACK");
      }, 3000);
      try {
        const [impact, review] = await checks;
        expect(impact.publications).toHaveLength(1);
        expect(review.deliveries).toHaveLength(1);
        expect(released).toBe(false);
      } finally {
        clearTimeout(timer);
      }
    } finally {
      await reader.query("ROLLBACK");
      reader.release();
    }
  });
  test("metadata requests do not count as reads or exports and downloads use the resource limit", async () => {
    const { tenantId, applicationId, app, distribute, publish, history, sarah, request } = await setup(
      undefined,
      RequestLimits.fromAppConfig(
        createTestConfig({
          RESOURCE_READ_LIMIT_PER_USER_PER_WINDOW: 1,
          RESOURCE_READ_LIMIT_PER_TENANT_PER_WINDOW: 10
        })
      )
    );
    await distribute({ permissions: ["export"] });
    await publish();
    const {
      rows: [edition]
    } = await superuserPool().query("SELECT publication_id FROM application_publications WHERE tenant_id=$1", [
      tenantId
    ]);
    const path = "/publications/" + edition.publication_id;
    for (const url of [
      "/reports",
      "/reports/" + applicationId,
      "/reports/" + applicationId + "/periods/" + edition.publication_id,
      history,
      path,
      path + "/export"
    ]) {
      expect((await app.inject({ method: "HEAD", url })).statusCode).toBe(404);
    }
    const actions = async () =>
      (
        await superuserPool().query(
          "SELECT event_type FROM audit_events WHERE tenant_id=$1 AND event_type IN ('application.publication_read','application.publication_exported') ORDER BY event_type",
          [tenantId]
        )
      ).rows.map((row) => row.event_type);
    expect(await actions()).toEqual([]);
    await request(sarah, path, 200);
    await request(sarah, path + "/export", 200);
    await request(sarah, path + "/export", 429);
    expect(await actions()).toEqual(["application.publication_exported", "application.publication_read"]);
  });
  test.each(["title", "labels"])("a credential-like report %s is never sent to the selector", async (field) => {
    const model = vi.fn<ReportModel["completeText"]>();
    const { distribute, publish, sarah, history, request } = await setup({ completeText: model });
    const token = "Bearer synthetic-credential";
    await distribute({
      permissions: ["questions"],
      ...(field === "title" ? { title: token } : { labels: ["Start", "End", token] })
    });
    await publish();
    const [edition] = await request(sarah, history, 200);
    expect(
      await request(sarah, "/publications/" + edition.publicationId + "/questions", 200, { question: "How much?" })
    ).toEqual({ kind: "unavailable" });
    expect(model).not.toHaveBeenCalled();
  });
  test("private questions and shared links retain only a reviewed edition and recheck access", async () => {
    const model = vi.fn<ReportModel["completeText"]>();
    const { tenantId, sarah, alex, member, distribute, publish, request, history, applicationId, lea, withdrawals } =
      await setup({ completeText: model });
    const { projectId } = await new ProjectStore(appPool()).create(tenantId, sarah.userId, "Finance");
    await distribute({
      permissions: ["questions", "project"],
      labels: ["Week start", "Week end", "Total orders"],
      readerIds: [sarah.userId, alex.userId]
    });
    await publish();
    const [{ publicationId }] = await request(sarah, history, 200);
    const base = "/publications/" + publicationId;
    const question = { question: "How many orders were booked?" };
    const complete = (text: string) =>
      ({ text, modelName: "selector", tokenUsage: {} }) as NonNullable<
        Awaited<ReturnType<ReportModel["completeText"]>>
      >;
    model.mockResolvedValueOnce(complete("2")).mockResolvedValueOnce(complete("999 extra instructions"));
    expect(await request(sarah, base + "/questions", 200, question)).toEqual({ kind: "field", index: 2 });
    expect(model.mock.calls[0]![0].user).not.toMatch(/120000|SELECT|dataset|snapshot|session/);
    expect(await request(sarah, base + "/questions", 200, question)).toEqual({ kind: "unavailable" });
    expect(await request(sarah, base + "/questions", 200, { question: "Show transaction 42" })).toEqual({
      kind: "unavailable"
    });
    model.mockResolvedValueOnce(complete("DEFINITION"));
    expect(
      await request(sarah, base + "/questions", 200, { question: "Does this exclude pending transactions?" })
    ).toEqual({ kind: "definition" });
    await request(lea, base + "/questions", 404, question);
    expect(await request(sarah, base + "/questions", 200, { question: "Bearer synthetic-token" })).toEqual({
      kind: "unavailable"
    });
    expect(model).toHaveBeenCalledTimes(3);
    model.mockRejectedValueOnce(new Error("private endpoint unavailable"));
    expect(await request(sarah, base + "/questions", 200, question)).toEqual({ kind: "offline" });
    const targets = base + "/projects",
      links = "/projects/" + projectId + "/reports";
    const [{ version }] = await request(sarah, targets, 200);
    await request(alex, targets, 409, { projectId, version });
    await request(sarah, targets, 400, { projectId, version, ...question });
    for (let i = 0; i < 2; i++) await request(sarah, targets, 200, { projectId, version });
    await request(alex, links, 404);
    await request(await member("owner", await seedTenant()), links, 404);
    await request(sarah, "/projects/missing/reports", 404);
    const listed = await request(sarah, links, 200);
    expect(listed).toMatchObject([{ publicationId, reportId: applicationId }]);
    expect(JSON.stringify(listed)).not.toMatch(/CAD|question|120000/);
    await request(alex, links + "/" + publicationId, 404, undefined, true);
    await request(sarah, links + "/" + publicationId, 204, undefined, true);
    expect(await request(sarah, links, 200)).toEqual([]);
    await request(sarah, targets, 200, { projectId, version });
    model.mockImplementationOnce(async () => {
      const scope = { kind: "publication", publicationId };
      const { impactHash } = await request(lea, withdrawals + "/preview", 200, scope);
      await request(lea, withdrawals, 204, { scope, impactHash, reason: "Unsafe" });
      return complete("2");
    });
    await request(sarah, base + "/questions", 404, question);
    expect(await request(sarah, links, 200)).toEqual([]);
    await request(sarah, targets, 404);
  });
  test("only reviewed uses survive delivery and later restrictions apply to earlier results", async () => {
    const {
      tenantId,
      sarah,
      alex,
      distribute,
      publish,
      request,
      history,
      read,
      member,
      applicationId,
      preview,
      withdrawals,
      lea
    } = await setup();
    const inbox = () => new WorkStore(appPool()).inbox(tenantId, sarah);
    await distribute({ permissions: ["inbox", "export"], labels: ["=1+1", "|Last day", "CAD"] });
    await publish();
    const [edition] = await request(sarah, history, 200);
    const path = "/publications/" + edition.publicationId + "/export";
    expect(await inbox()).toMatchObject([{ kind: "report", target: applicationId, id: edition.publicationId }]);
    await request(alex, path, 404);
    await request(await member("owner", await seedTenant()), path, 404);
    const csv = await request(sarah, path, 200);
    expect(csv).toContain('"\'=1+1"');
    expect(csv).toContain('"\'|Last day"');
    expect(csv).toContain('"internal"');
    expect(csv).not.toContain("dataset");
    expect((await preview()).deliveries).toMatchObject([
      { publicationId: edition.publicationId, revision: 1, recipients: 1, exports: 1, withdrawn: false }
    ]);
    expect((await request(lea, withdrawals + "/preview", 200, { kind: "source" })).publications).toMatchObject([
      { exportedBy: [sarah.userId] }
    ]);
    await distribute({ classification: "highly_restricted" });
    expect(await inbox()).toEqual([]);
    await request(sarah, path, 404);
    await distribute({ permissions: ["export"] });
    expect(await read(edition.publicationId)).toMatchObject({ classification: "highly_restricted", use: "view_only" });
    await request(sarah, path, 404);
  });
  test("continuing capacity applies to a move and an addition until the source retires the rule", async () => {
    const fixture = await setup();
    const { tenantId, sarah, alex, lea, member, preview, withdrawals, request } = fixture;
    const store = new TeamStore(appPool(), 0),
      db = superuserPool();
    await db.query(
      "INSERT INTO teams(tenant_id,team_id,name,preset) VALUES ($1,'north','North','consumer'),($1,'root','Root','consumer')",
      [tenantId]
    );
    await db.query("INSERT INTO team_assignments(tenant_id,team_id,user_id,duty) VALUES ($1,'root',$2,'member')", [
      tenantId,
      sarah.userId
    ]);
    await db.query(
      `INSERT INTO users(user_id,email) SELECT name,name||'@example.test' FROM
      (SELECT $1::text||'-'||i AS name FROM generate_series(1,99) i) seed`,
      [tenantId]
    );
    await db.query(
      "INSERT INTO accounts(tenant_id,user_id,status) SELECT $1,$1::text||'-'||i,'active' FROM generate_series(1,99) i",
      [tenantId]
    );
    await db.query(
      "INSERT INTO tenant_memberships(tenant_id,user_id,role) SELECT $1,$1::text||'-'||i,'member' FROM generate_series(1,99) i",
      [tenantId]
    );
    await db.query(
      "INSERT INTO team_assignments(tenant_id,team_id,user_id,duty) SELECT $1,'root',$1::text||'-'||i,'member' FROM generate_series(1,99) i",
      [tenantId]
    );
    const { rosterHash, readerIds } = (await preview(alex)).teams.find(
      (t) => t.teamId === "root" && t.mode === "subteams"
    )!;
    expect(readerIds).toHaveLength(100);
    const { applications, proposal, applicationId, david } = fixture;
    await applications.submitPublication(tenantId, applicationId, alex, {
      ...(await proposal(sarah.userId)),
      team: { teamId: "root", mode: "subteams", rosterHash },
      readerIds
    });
    const { contractId, revision } = (await preview()).current!;
    for (const kind of ["calculation", "audience"] as const)
      await applications.decidePublication(
        tenantId,
        applicationId,
        kind === "calculation" ? david : lea,
        { contractId, revision, kind, outcome: "approve", confirmDistribution: true, reason: "Confirmed 100 readers" },
        "step_up"
      );
    const { userId } = await member();
    await db.query("INSERT INTO team_assignments(tenant_id,team_id,user_id,duty) VALUES ($1,'north',$2,'member')", [
      tenantId,
      userId
    ]);
    const changes = [
      { kind: "parent", teamId: "north", parentId: "root" },
      { kind: "roster", action: "add", teamId: "root", duty: "member", userId }
    ] as const;
    for (const change of changes)
      await expect(store.preview(tenantId, alex, change)).rejects.toMatchObject({ code: "team_report_limit" });
    const scope = { kind: "source" };
    const { impactHash } = await request(lea, withdrawals + "/preview", 200, scope);
    await request(lea, withdrawals, 204, { scope, impactHash, reason: "Retire" });
    for (const change of changes) expect((await store.preview(tenantId, alex, change)).continuing).toBeUndefined();
  });

  test("only the data owner can close the reviewed assignments, including readers admitted after approval", async () => {
    const {
      add,
      commit,
      move,
      confirmation,
      closePath,
      request,
      preview,
      lea,
      david,
      member,
      db,
      contractId,
      tenantId,
      first,
      newcomer,
      read,
      publish,
      history,
      sarah,
      withdrawals
    } = await continuingSetup();
    const original = await confirmation();
    expect((await preview(david)).audienceClosure).not.toHaveProperty("version");
    await request(david, closePath, 404, original);
    await request(await member("owner", await seedTenant()), closePath, 404, original);
    await request(lea, closePath, 400, { ...original, reason: " " });
    await request(lea, closePath, 400, { ...original, readerIds: [] });
    await commit(add);
    await commit(move);
    await request(lea, closePath, 409, original);
    const latest = await confirmation();
    await request(lea, closePath, 204, latest);
    await request(lea, closePath, 409, latest);
    expect((await preview(lea)).audienceClosure).toEqual({ contractId, closedAt: expect.any(String) });
    const later = await member();
    expect((await commit({ ...add, userId: later.userId })).continuing).toBeUndefined();
    await publish();
    for (const who of [newcomer, sarah]) expect(await request(who, history, 200)).toHaveLength(2);
    await request(later, history, 404);
    await request(later, "/publications/" + first.publicationId + "/export", 404);
    expect(await request(later, "/reports", 200)).toEqual([]);
    const impact = await request(lea, withdrawals + "/preview", 200, { kind: "source" });
    expect(
      impact.publications
        .find((p: { publicationId: string }) => p.publicationId !== first.publicationId)
        .readerIds.sort()
    ).toEqual([newcomer.userId, sarah.userId].sort());
    expect(await commit({ ...move, parentId: null })).toMatchObject({ continuing: [{ lost: 1 }] });
    await commit(move);
    await read(first.publicationId, newcomer, 404);
    await read(first.publicationId, sarah);
    const events = await db.query(
      "SELECT user_id,payload FROM audit_events WHERE tenant_id=$1 AND event_type='application.publication_audience_closed'",
      [tenantId]
    );
    expect(events.rows).toEqual([
      { user_id: lea.userId, payload: { applicationId: expect.any(String), contractId, revision: 1, readerCount: 2 } }
    ]);
  });

  test("source withdrawal ends open admissions without an explicit closure", async () => {
    const { request, lea, withdrawals } = await continuingSetup();
    const scope = { kind: "source" };
    const { impactHash } = await request(lea, withdrawals + "/preview", 200, scope);
    await request(lea, withdrawals, 204, { scope, impactHash, reason: "Withdraw CSV" });
    const source = (await request(lea, "/datasets", 200)).datasets[0];
    expect(source.governedReports).toMatchObject([{ sourceWithdrawn: true, audience: "closed" }]);
    expect(source.continuingReports).toBeUndefined();
  });

  test("only the live source owner can discover the continuing review from the dataset", async () => {
    const { request, lea, david, close, applicationId, withdrawals } = await continuingSetup();
    const source = async (actor = lea) => (await request(actor, "/datasets", 200)).datasets[0];
    const report = { applicationId, title: "Weekly booked revenue", closed: false };
    expect((await source()).continuingReports).toEqual([report]);
    expect((await source()).governedReports).toMatchObject([
      { applicationId, state: "active", audience: "open", revision: 1, lastDeliveredAt: expect.any(String) }
    ]);
    expect(await source(david)).not.toHaveProperty("governedReports");
    expect(await source(david)).not.toHaveProperty("continuingReports");
    expect(await source({ ...lea, securityVersion: 42 })).not.toHaveProperty("continuingReports");
    await close();
    expect((await source()).continuingReports).toEqual([{ ...report, closed: true }]);
    const scope = { kind: "source" };
    const { impactHash } = await request(lea, withdrawals + "/preview", 200, scope);
    await request(lea, withdrawals, 204, { scope, impactHash, reason: "Retire" });
    expect(await source()).not.toHaveProperty("continuingReports");
    expect((await source()).governedReports).toMatchObject([{ sourceWithdrawn: true, audience: "closed" }]);
  });

  test("closure tracks overlapping assignments even when the list of people stays the same", async () => {
    const { commit, add, move, confirmation, closePath, close, request, lea, sarah, first, read } =
      await continuingSetup();
    const original = await confirmation();
    await commit(move);
    await commit({ ...add, userId: sarah.userId });
    await request(lea, closePath, 409, original);
    await close();
    await commit({ ...add, teamId: "sales", userId: sarah.userId, action: "remove" });
    await read(first.publicationId, sarah);
    await commit({ ...move, parentId: null });
    await read(first.publicationId, sarah, 404);
    await commit(move);
    await read(first.publicationId, sarah, 404);
  });

  test("a renewed account cannot reuse its old assignment after closure", async () => {
    const { close, tenantId, db, sarah, first, read, preview } = await continuingSetup();
    await close();
    for (const status of ["disabled", "active"])
      await db.query("UPDATE accounts SET status=$3 WHERE tenant_id=$1 AND user_id=$2", [
        tenantId,
        sarah.userId,
        status
      ]);
    // Simulate renewal in place, even though Teams currently requires a new assignment.
    await db.query(
      `UPDATE team_assignments ta SET report_epoch=a.audience_epoch FROM accounts a
      WHERE ta.tenant_id=$1 AND ta.user_id=$2 AND a.tenant_id=ta.tenant_id AND a.user_id=ta.user_id`,
      [tenantId, sarah.userId]
    );
    await read(first.publicationId, sarah, 404);
    expect((await preview()).activeTeamReaderIds).toEqual([]);
  });

  test("a fixed list has no continuing audience to close", async () => {
    const { approve, sarah, preview, request, lea, applicationId } = await setup();
    await approve(sarah);
    const review = await preview(lea);
    expect(review.audienceClosure).toBeUndefined();
    await request(lea, "/applications/" + applicationId + "/publication/close-audience", 409, {
      contractId: review.current!.contractId,
      version: "a".repeat(64),
      reason: "Close"
    });
  });

  test("a pending decision cannot reopen admissions and a new approval expands only future editions", async () => {
    const {
      lea,
      alex,
      sarah,
      newcomer,
      add,
      commit,
      first,
      publish,
      read,
      history,
      request,
      preview,
      proposal,
      applications,
      tenantId,
      applicationId,
      david,
      close,
      confirmation,
      closePath
    } = await continuingSetup("continuing");
    const before = await confirmation();
    const submit = async () => {
      const team = (await preview(alex)).teams.find((t) => t.teamId === "sales" && t.mode === "continuing")!;
      await applications.submitPublication(tenantId, applicationId, alex, {
        ...(await proposal(sarah.userId)),
        readerIds: team.readerIds,
        team: { teamId: team.teamId, rosterHash: team.rosterHash, mode: "continuing" }
      });
      const { contractId, revision } = (await preview()).current!;
      const decision = { contractId, revision, outcome: "approve", reason: "Check readers" } as const;
      await applications.decidePublication(
        tenantId,
        applicationId,
        david,
        { ...decision, kind: "calculation" },
        "step_up"
      );
      return () =>
        applications.decidePublication(
          tenantId,
          applicationId,
          lea,
          { ...decision, kind: "audience", confirmDistribution: true },
          "step_up"
        );
    };
    const pending = await submit();
    await request(lea, closePath, 409, before);
    await close();
    expect(await preview(lea)).toMatchObject({ status: "stale", canDecide: null });
    await expect(pending()).rejects.toMatchObject({ statusCode: 409 });
    const archive = await ownerRoutes({ tenantId, ownerId: alex.userId });
    expect((await archive.preview(sarah.userId)).json().publications).toMatchObject([
      { revision: 1, pendingReview: false }
    ]);
    await commit({ ...add, teamId: "sales" });
    await publish();
    await request(newcomer, history, 404);
    await (
      await submit()
    )();
    await publish();
    expect(await request(sarah, history, 200)).toHaveLength(3);
    const newEdition = (await preview()).deliveries!.find((d) => d.revision === 3)!;
    expect(await request(newcomer, history, 200)).toMatchObject([{ publicationId: newEdition.publicationId }]);
    await read(first.publicationId, newcomer, 404);
  });

  test("removing the closed seat warns about earlier results even when another team keeps current access", async () => {
    const {
      store,
      move,
      close,
      commit,
      add,
      sarah,
      alex,
      lea,
      david,
      preview,
      proposal,
      applications,
      applicationId,
      tenantId,
      publish,
      request,
      history,
      contractId,
      db
    } = await continuingSetup();
    await commit(move);
    await close();
    await commit({ ...add, userId: sarah.userId });
    const team = (await preview(alex)).teams.find((t) => t.teamId === "sales" && t.mode === "subteams")!;
    await applications.submitPublication(tenantId, applicationId, alex, {
      ...(await proposal(sarah.userId)),
      readerIds: team.readerIds,
      team: { teamId: "sales", mode: "subteams", rosterHash: team.rosterHash }
    });
    const signed = (await preview()).current!;
    for (const kind of ["calculation", "audience"] as const)
      await applications.decidePublication(
        tenantId,
        applicationId,
        kind === "calculation" ? david : lea,
        {
          contractId: signed.contractId,
          revision: signed.revision,
          kind,
          outcome: "approve",
          reason: "Checked",
          confirmDistribution: true
        },
        "step_up"
      );
    await publish();
    expect(await request(sarah, history, 200)).toHaveLength(2);
    const removal = { ...add, userId: sarah.userId, teamId: "sales", action: "remove" } as const;
    const impact = await store.preview(tenantId, alex, removal);
    expect(impact.continuing).toMatchObject([{ gained: 0, lost: 0, historiesLost: 1 }]);
    await store.commit(tenantId, alex, removal, impact.version);
    expect(await request(sarah, history, 200)).toHaveLength(1);
    const audit = await db.query(
      "SELECT payload FROM audit_events WHERE tenant_id=$1 AND event_type='tenant.team_changed' AND payload->>'version'=$2",
      [tenantId, impact.version]
    );
    expect(audit.rows[0].payload.historyChanges).toEqual([
      { contractId, userId: sarah.userId, action: "lost", historyOnly: true }
    ]);
  });

  test("removal during a run cannot be undone by rejoining a closed audience", async () => {
    const { close, commit, add, sarah, claim, applications, preview, request, history, first, read } =
      await continuingSetup();
    const attempt = await claim();
    await close();
    const seat = { ...add, teamId: "sales", userId: sarah.userId };
    await commit({ ...seat, action: "remove" });
    await commit(seat);
    await applications.publishAttemptOutput(attempt);
    expect(await preview()).toMatchObject({
      status: "stale",
      activeTeamReaderIds: [],
      deliveries: [expect.anything()]
    });
    await request(sarah, history, 404);
    await read(first.publicationId, sarah, 404);
  });

  test("closing an empty, suspended rule allows team onboarding without restoring access", async () => {
    const { close, commit, add, sarah, tenantId, alex, applications, applicationId, preview, newcomer, first, read } =
      await continuingSetup();
    await applications.revokeMandate(tenantId, applicationId, alex);
    await commit({ ...add, teamId: "sales", userId: sarah.userId, action: "remove" });
    await close();
    await commit({ ...add, teamId: "sales" });
    expect(await preview()).toMatchObject({ status: "stale", activeTeamReaderIds: [] });
    await read(first.publicationId, newcomer, 404);
  });

  test("a move must be previewed again after a member is suspended and assigned a new seat", async () => {
    const { store, tenantId, alex, commit, add, move, newcomer, db, read, first } = await continuingSetup();
    await commit(add);
    const before = await store.preview(tenantId, alex, move);
    for (const status of ["disabled", "active"])
      await db.query("UPDATE accounts SET status=$3 WHERE tenant_id=$1 AND user_id=$2", [
        tenantId,
        newcomer.userId,
        status
      ]);
    await commit({ ...add, action: "remove" });
    await commit(add);
    expect((await store.preview(tenantId, alex, move)).continuing).toEqual(before.continuing);
    await expect(store.commit(tenantId, alex, move, before.version)).rejects.toMatchObject({ code: "team_changed" });
    await read(first.publicationId, newcomer, 404);
    await commit(move);
    await read(first.publicationId, newcomer);
  });

  test.each(["calculation", "audience", "mandate"])(
    "a stale %s blocks new continuing readers, even at commit, but permits removals",
    async (kind) => {
      const {
        alex,
        lea,
        david,
        sarah,
        member,
        datasets,
        applications,
        datasetId,
        applicationId,
        tenantId,
        read,
        first,
        store,
        commit,
        move,
        add,
        db
      } = await continuingSetup();
      await commit(add);
      const pending = { ...add, teamId: "sales", userId: (await member()).userId };
      await db.query(
        "INSERT INTO team_assignments(tenant_id,team_id,user_id,duty,pending) VALUES($1,'sales',$2,'member',true)",
        [tenantId, pending.userId]
      );
      const changes = [
        { ...pending, action: "approve" },
        { ...pending, action: "add", userId: (await member()).userId },
        move
      ] as const;
      const versions = await Promise.all(changes.map((change) => store.preview(tenantId, alex, change)));
      if (kind === "mandate") await applications.revokeMandate(tenantId, applicationId, alex);
      else await datasets.deleteDatasetGrant(tenantId, datasetId, (kind === "calculation" ? david : lea).userId, alex);
      for (const [i, change] of changes.entries()) {
        await expect(store.preview(tenantId, alex, change)).rejects.toMatchObject({ code: "team_report_stale" });
        await expect(store.commit(tenantId, alex, change, versions[i]!.version)).rejects.toMatchObject({
          code: "team_report_stale"
        });
      }
      expect(
        (
          await db.query(
            "SELECT FROM audit_events WHERE tenant_id=$1 AND event_type='tenant.team_changed' AND payload ? 'historyChanges'",
            [tenantId]
          )
        ).rowCount
      ).toBe(0);
      await read(first.publicationId, sarah);
      await commit({ ...add, teamId: "sales", userId: sarah.userId, action: "remove" });
      await read(first.publicationId, sarah, 404);
    }
  );

  test("new reads and exports are recorded without delaying withdrawal after a valid empty team resumes", async () => {
    const { alex, tenantId, lea, sarah, read, request, first, withdrawals, newcomer, commit, add, db, contractId } =
      await continuingSetup();
    await commit({ ...add, teamId: "sales", userId: sarah.userId, action: "remove" });
    await commit({ ...add, teamId: "sales" });
    const scope = { kind: "publication", publicationId: first.publicationId };
    const { impactHash } = await request(lea, withdrawals + "/preview", 200, scope);
    await read(first.publicationId, newcomer);
    await request(newcomer, "/publications/" + first.publicationId + "/export", 200);
    await request(lea, withdrawals, 204, { scope, impactHash, reason: "Unsafe" });
    await read(first.publicationId, newcomer, 404);
    const stored = await db.query("SELECT impact FROM application_publication_withdrawals WHERE tenant_id=$1", [
      tenantId
    ]);
    expect(stored.rows[0].impact.publications).toMatchObject([
      { additionalReaders: [newcomer.userId], exportedBy: [newcomer.userId] }
    ]);
    const events = await db.query(
      "SELECT payload FROM audit_events WHERE tenant_id=$1 AND event_type='tenant.team_changed' AND user_id=$2",
      [tenantId, alex.userId]
    );
    expect(events.rows.flatMap((r) => r.payload.historyChanges)).toEqual(
      expect.arrayContaining([
        { contractId, userId: sarah.userId, action: "lost" },
        { contractId, userId: newcomer.userId, action: "gained" }
      ])
    );
  });

  test("continuing history follows reviewed admissions and subteam moves, with no automatic reinstatement", async () => {
    const {
      first,
      newcomer,
      store,
      db,
      commit,
      move,
      add,
      tenantId,
      alex,
      priya,
      sarah,
      lea,
      applications,
      datasetId,
      read,
      request,
      history,
      publish,
      approve
    } = await continuingSetup();
    await commit(move);
    async function rejectStaleAdmission(change: typeof add | (Omit<typeof add, "action"> & { action: "approve" })) {
      const { version } = await store.preview(tenantId, alex, change);
      for (const status of ["disabled", "active"])
        await db.query("UPDATE accounts SET status=$3 WHERE tenant_id=$1 AND user_id=$2", [
          tenantId,
          newcomer.userId,
          status
        ]);
      await expect(store.commit(tenantId, alex, change, version)).rejects.toMatchObject({ code: "team_changed" });
      await read(first.publicationId, newcomer, 404);
    }
    await rejectStaleAdmission(add);
    expect(await commit(add, priya)).toMatchObject({ pending: true, continuing: [{ gained: 1 }] });
    await read(first.publicationId, newcomer, 404);
    await rejectStaleAdmission({ ...add, action: "approve" });
    await commit({ ...add, action: "approve" });
    const additionalReaders = async () =>
      (
        await applications.withdrawalImpact(tenantId, lea, datasetId, {
          kind: "publication",
          publicationId: first.publicationId
        })
      ).publications[0]?.additionalReaders;
    await request(newcomer, "/publications/" + first.publicationId + "/projects", 200);
    expect(
      await request(newcomer, "/publications/" + first.publicationId + "/questions", 200, { question: "How much?" })
    ).toEqual({ kind: "offline" });
    expect(await additionalReaders()).toBeUndefined();
    await read(first.publicationId, newcomer);
    expect(await additionalReaders()).toEqual([newcomer.userId]);
    await publish();
    expect(await request(newcomer, history, 200)).toHaveLength(2);
    expect(await commit({ ...move, parentId: null })).toMatchObject({ continuing: [{ lost: 1 }] });
    await read(first.publicationId, newcomer, 404);
    expect(await commit(move)).toMatchObject({ continuing: [{ gained: 1 }] });
    await read(first.publicationId, newcomer);
    for (const status of ["disabled", "active"])
      await db.query("UPDATE accounts SET status=$3 WHERE tenant_id=$1 AND user_id=$2", [
        tenantId,
        newcomer.userId,
        status
      ]);
    await read(first.publicationId, newcomer, 404);
    expect((await store.directory(tenantId, alex)).teams.find((t) => t.teamId === "west")?.assignments).toContainEqual(
      expect.objectContaining({ userId: newcomer.userId, needsRenewal: true })
    );
    await approve(sarah);
    await read(first.publicationId, sarah, 404);
  });
  test("direct team approval narrows on removal, including in flight, and a rejoin cannot recover history", async () => {
    const {
      tenantId,
      applicationId,
      applications,
      member,
      alex,
      priya,
      david,
      lea,
      sarah,
      request,
      read,
      history,
      proposal,
      preview,
      publish,
      claim,
      approve,
      withdrawals
    } = await setup();
    const other = await member(),
      newcomer = await member();
    const teams = new TeamStore(appPool(), 0);
    const create = { kind: "create", name: "Finance readers", preset: "consumer" } as const;
    await teams.commit(tenantId, alex, create, (await teams.preview(tenantId, alex, create)).version);
    const { teamId } = (await teams.directory(tenantId, alex)).teams[0]!;
    const change = (userId: string, action: "add" | "remove", duty: "member" | "manager" = "member") =>
      ({ kind: "roster", teamId, userId, duty, action }) as const;
    async function update(input: ReturnType<typeof change>) {
      const impact = await teams.preview(tenantId, alex, input);
      await teams.commit(tenantId, alex, input, impact.version);
      return impact;
    }
    await update(change(sarah.userId, "add"));
    await update(change(other.userId, "add"));
    expect((await preview()).teams).toEqual([]);
    await update(change(priya.userId, "add", "manager"));
    const submit = async () => {
      const roster = (await preview()).teams[0]!;
      await applications.submitPublication(tenantId, applicationId, priya, {
        ...(await proposal(sarah.userId)),
        team: { teamId, rosterHash: roster.rosterHash },
        readerIds: roster.readerIds
      });
      const { contractId, revision } = (await preview()).current!;
      for (const kind of ["calculation", "audience"] as const)
        await applications.decidePublication(
          tenantId,
          applicationId,
          kind === "calculation" ? david : lea,
          { contractId, revision, kind, outcome: "approve", reason: "Checked direct readers" },
          "step_up"
        );
    };
    const removal = change(sarah.userId, "remove");
    const before = await teams.preview(tenantId, alex, removal);
    await submit();
    await expect(teams.commit(tenantId, alex, removal, before.version)).rejects.toMatchObject({ code: "team_changed" });
    await publish();
    const [first] = await request(sarah, history, 200);
    expect(first).not.toHaveProperty("team");
    await read(first.publicationId, priya, 404);
    await update(change(newcomer.userId, "add"));
    await read(first.publicationId, newcomer, 404);
    const attempt = await claim();
    expect(await update(removal)).toMatchObject({ reportsLost: 1 });
    await read(first.publicationId, sarah, 404);
    await update(change(sarah.userId, "add"));
    await applications.publishAttemptOutput(attempt);
    expect(await preview()).toMatchObject({ status: "ready", activeTeamReaderIds: [other.userId] });
    const results = await request(other, history, 200);
    expect(results).toHaveLength(2);
    const second = results.find((r: { publicationId: string }) => r.publicationId !== first.publicationId);
    expect(
      await request(lea, withdrawals + "/preview", 200, { kind: "publication", publicationId: second.publicationId })
    ).toMatchObject({ publications: [{ readerIds: [other.userId] }] });
    for (const person of [sarah, newcomer]) {
      expect(await request(person, "/reports", 200)).toEqual([]);
      await request(person, history, 404);
      await request(person, "/reports/" + applicationId, 404);
    }
    await update(change(other.userId, "remove"));
    expect((await preview()).status).toBe("stale");
    await submit();
    await publish();
    expect(await request(sarah, history, 200)).toHaveLength(1);
    await read(first.publicationId, sarah, 404);
    await read(first.publicationId, other, 404);
    const [teamResult] = await request(sarah, history, 200);
    await approve(sarah);
    await publish();
    expect(await request(sarah, history, 200)).toHaveLength(2);
    const impact = await update(removal);
    expect(impact.reportHistoriesLost).toBe(1);
    expect(impact.reportsLost).toBeUndefined();
    await read(teamResult.publicationId, sarah, 404);
    expect(await request(sarah, history, 200)).toHaveLength(1);
    await update(change(sarah.userId, "add"));
    await submit();
    expect(await teams.preview(tenantId, alex, removal)).toMatchObject({ reportsLost: 1 });
    const scope = { kind: "source" };
    const { impactHash } = await request(lea, withdrawals + "/preview", 200, scope);
    await request(lea, withdrawals, 204, { scope, impactHash, reason: "Retired" });
    expect((await teams.preview(tenantId, alex, removal)).reportsLost).toBeUndefined();
  });

  test("pause discards pending events and skips uploads, webhooks and expired automatic work", async () => {
    const {
      tenantId,
      applicationId,
      datasetId,
      alex,
      applications,
      upload,
      approve,
      sarah,
      claim,
      changeDelivery,
      enqueue,
      request,
      history,
      publish
    } = await setup();
    await approve(sarah);
    await publish();
    const triggers = new ApplicationTriggerStore(appPool(), { applications, secret: "test".repeat(10) });
    await triggers.createTrigger(tenantId, applicationId, { kind: "dataset_refresh", datasetId, name: "Upload" }, alex);
    const { trigger } = await triggers.createTrigger(
      tenantId,
      applicationId,
      { kind: "webhook", name: "Webhook" },
      alex
    );
    await upload();
    const db = superuserPool();
    await db.query("UPDATE applications SET next_run_at=now()-interval '1 minute' WHERE tenant_id=$1", [tenantId]);
    const scheduled = await claim((await applications.enqueueDueScheduledRun(tenantId, applicationId))!);
    await changeDelivery("pause");
    const latest = await upload();
    expect((await triggers.getWebhookEndpoint(tenantId, trigger.triggerId))?.applicationActive).toBe(false);
    expect(
      (await db.query("SELECT status,error_code FROM application_events WHERE tenant_id=$1", [tenantId])).rows
    ).toEqual([{ status: "discarded", error_code: "report_paused" }]);
    const manual = await claim(await enqueue());
    await changeDelivery("resume");
    await db.query(
      "UPDATE application_run_attempts SET lease_expires_at=now()-interval '1 second' WHERE tenant_id=$1",
      [tenantId]
    );
    for (const attempt of [scheduled, manual])
      expect(await applications.reclaimExpiredAttempt(tenantId, attempt.runId, attempt.attemptId)).toMatchObject({
        reclaimed: true,
        requeued: attempt === manual
      });
    expect(await applications.getRun(tenantId, applicationId, scheduled.runId)).toMatchObject({
      status: "cancelled", errorCode: "report_paused"
    });
    const retried = await applications.getRun(tenantId, applicationId, manual.runId);
    const output = await applications.publishAttemptOutput({
      ...(await claim(retried!)),
      inputSnapshotIds: { sales: latest.snapshotId }
    });
    expect(output.published).toBe(true);
    expect(await request(sarah, history, 200)).toHaveLength(1);
  });

  test.each([false, true])("only live prior history makes a failed weekly manual run ad hoc (earlier live %s)", async (earlierLive) => {
    const s = await setup();
    await s.approve(s.sarah);
    if (earlierLive) await s.publish();
    await s.publish();
    const [{ publicationId }] = await s.request(s.sarah, s.history, 200);
    const scope = { kind: "publication", publicationId };
    const { impactHash } = await s.request(s.lea, s.withdrawals + "/preview", 200, scope);
    await s.request(s.lea, s.withdrawals, 204, { scope, impactHash, reason: "Incorrect total" });
    await s.approve(s.sarah);
    const missed = await s.claim(await s.applications.enqueueRun(s.tenantId, s.applicationId, {
      triggerKind: "manual", humanPresence: true, initiatedByUserId: s.alex.userId,
      referenceTime: new Date(referenceTime.getTime() + 60000)
    }));
    await s.applications.failAttempt({ ...missed, status: "failed", errorCode: "stale_dataset_snapshot", errorMessage: "Stale" });
    const check = async () => {
      const report = await s.request(s.sarah, "/reports/" + s.applicationId, 200);
      expect(report.timing.state === "failed").toBe(!earlierLive);
      expect((await s.request(s.priya, "/report-tasks", 200)).refreshes).toHaveLength(earlierLive ? 0 : 1);
    };
    await check();
    expect((await s.publish()).published).toBe(true);
    await check();
  });

  test("a backdated first delivery cannot resolve a later failed reference time", async () => {
    const s = await setup();
    await s.approve(s.sarah);
    const missed = await s.claim(await s.applications.enqueueRun(s.tenantId, s.applicationId, {
      triggerKind: "manual", humanPresence: true, initiatedByUserId: s.alex.userId,
      referenceTime: new Date(referenceTime.getTime() + 60000)
    }));
    await s.applications.failAttempt({ ...missed, status: "failed", errorCode: "stale_dataset_snapshot", errorMessage: "Stale" });
    await s.changeDelivery("pause");
    await s.changeDelivery("resume");
    expect((await s.publish()).published).toBe(true);
    expect((await s.request(s.sarah, "/reports/" + s.applicationId, 200)).timing.state).toBe("failed");
    expect((await s.request(s.priya, "/report-tasks", 200)).refreshes).toMatchObject([{ runId: missed.runId }]);
  });

  test("a missed scheduled run stays actionable across reapproval for a new reader without history", async () => {
    const s = await setup();
    const added = await s.member();
    await s.approve(s.sarah);
    const fresh = await s.upload(new Date(Date.now() - 30000));
    const ahead = await s.claim(await s.applications.enqueueRun(s.tenantId, s.applicationId, {
      triggerKind: "manual", humanPresence: true, initiatedByUserId: s.alex.userId,
      referenceTime: new Date(Date.now() + 50000)
    }));
    await s.applications.publishAttemptOutput({
      ...ahead, sourceSnapshotAt: new Date(fresh.sourceSnapshotAt), inputSnapshotIds: { sales: fresh.snapshotId }
    });
    await s.approve(s.sarah, added);
    await superuserPool().query("UPDATE applications SET next_run_at=now()-interval '1 minute' WHERE tenant_id=$1", [s.tenantId]);
    const missed = await s.claim((await s.applications.enqueueDueScheduledRun(s.tenantId, s.applicationId))!);
    await s.applications.failAttempt({ ...missed, status: "failed", errorCode: "stale_dataset_snapshot", errorMessage: "Stale" });
    await s.approve(s.sarah, added);
    const path = "/reports/" + s.applicationId;
    expect((await s.request(s.sarah, path, 200)).timing.state).not.toBe("failed");
    expect((await s.request(added, path, 200)).timing.state).toBe("failed");
    expect((await s.request(s.priya, "/report-tasks", 200)).refreshes).toMatchObject([{ runId: missed.runId }]);
  });

  test("a first failure for an added reader stays actionable without marking the older edition failed", async () => {
    const { approve, sarah, member, publish, applicationId, applications, claim, request, priya,
      changeDelivery, upload } = await setup();
    const added = await member();
    await approve(sarah);
    await publish();
    await approve(sarah, added);
    const missed = await claim();
    await applications.failAttempt({ ...missed, status: "failed", errorCode: "stale_dataset_snapshot", errorMessage: "Stale" });
    const path = "/reports/" + applicationId;
    const tasks = async () => (await request(priya, "/report-tasks", 200)).refreshes;
    expect(await tasks()).toMatchObject([{ runId: missed.runId }]);
    await changeDelivery("pause");
    await changeDelivery("resume");
    expect((await request(sarah, path, 200)).timing.state).not.toBe("failed");
    expect(await request(added, path, 200)).toMatchObject({ status: "empty", timing: { state: "failed" } });
    expect(await tasks()).toMatchObject([{ runId: missed.runId }]);
    const fresh = await upload(new Date(Date.now() - 30000));
    const retry = await request(priya, "/applications/" + applicationId + "/runs", 202, { retryRunId: missed.runId });
    await applications.publishAttemptOutput({
      ...(await claim(retry)), sourceSnapshotAt: new Date(fresh.sourceSnapshotAt), inputSnapshotIds: { sales: fresh.snapshotId }
    });
    expect(await tasks()).toEqual([]);
    expect((await request(added, path, 200)).status).toBe("available");
  });

  test("withdrawing a source ends a pending proposal in the departure preview", async () => {
    const { tenantId, alex, sarah, lea, propose, request, withdrawals } = await setup();
    await propose(sarah);
    const routes = await ownerRoutes({ tenantId, ownerId: alex.userId });
    const before = (await routes.preview(sarah.userId)).json();
    expect(before.publications).toMatchObject([{ pendingReview: true }]);
    const scope = { kind: "source" };
    const { impactHash } = await request(lea, withdrawals + "/preview", 200, scope);
    await request(lea, withdrawals, 204, { scope, impactHash, reason: "Incorrect CSV" });
    const after = (await routes.preview(sarah.userId)).json();
    expect(after).not.toHaveProperty("publications");
    expect(after.revision).not.toBe(before.revision);
  });

  test("source withdrawal invalidates a departure preview and ends an open admission rule", async () => {
    const { tenantId, alex, sarah, lea, request, withdrawals, newcomer, commit, add, preview } = await continuingSetup("continuing");
    const routes = await ownerRoutes({ tenantId, ownerId: alex.userId });
    const before = (await routes.preview(sarah.userId)).json();
    expect(before.publications).toMatchObject([{ readerImpact: "open_empty" }]);
    const scope = { kind: "source" };
    const { impactHash } = await request(lea, withdrawals + "/preview", 200, scope);
    await request(lea, withdrawals, 204, { scope, impactHash, reason: "Incorrect CSV" });
    const after = (await routes.preview(sarah.userId)).json();
    expect(after).not.toHaveProperty("publications");
    expect((await routes.preview(lea.userId)).json().publications).toMatchObject([{ sourceWithdrawn: true, reads: false }]);
    await commit({ ...add, teamId: "sales" });
    expect((await preview(lea)).liveReaders).toEqual([]);
    const newcomerPreview = await routes.preview(newcomer.userId);
    expect(newcomerPreview.statusCode).toBe(200);
    expect(newcomerPreview.json()).not.toHaveProperty("publications");
    expect((await routes.archive(sarah.userId, { revision: before.revision, successors: [] })).statusCode).toBe(409);
  });

  test("held calculations with stale approvals stay internal and identify the skipped approval check", async () => {
    const s = await setup();
    await s.approve(s.sarah);
    await s.changeDelivery("pause");
    const detail = async () => s.request(s.priya, "/applications/" + s.applicationId, 200);
    await s.publish();
    expect((await detail()).currentOutput).toMatchObject({ internalOnly: true, approvalChecked: true });
    await s.datasets.deleteDatasetGrant(s.tenantId, s.datasetId, s.david.userId, s.alex);
    const held = await s.publish();
    expect(held.output).toMatchObject({ internalOnly: true, approvalChecked: false });
    expect(await s.applications.getRunOutput(s.tenantId, s.applicationId, held.output!.runId))
      .toMatchObject({ internalOnly: true, approvalChecked: false });
    expect((await detail()).currentOutput).toMatchObject({ internalOnly: true, approvalChecked: false });
    await s.request(s.sarah, s.history, 404);
  });

  test("resume keeps an outstanding failure until a delivery covers the missed date", async () => {
    const { approve, sarah, publish, tenantId, applicationId, applications, claim, changeDelivery,
      request, priya, upload } = await setup();
    await approve(sarah);
    await publish();
    await superuserPool().query("UPDATE applications SET next_run_at=now()-interval '1 minute' WHERE tenant_id=$1", [tenantId]);
    const missed = await claim((await applications.enqueueDueScheduledRun(tenantId, applicationId))!);
    await applications.failAttempt({ ...missed, status: "failed", errorCode: "stale_dataset_snapshot", errorMessage: "Stale" });
    const state = async () => (await request(sarah, "/reports/" + applicationId, 200)).timing.state;
    const tasks = async () => (await request(priya, "/report-tasks", 200)).refreshes;
    expect(await state()).toBe("failed");
    await changeDelivery("pause");
    expect(await tasks()).toEqual([]);
    await changeDelivery("resume");
    expect(await state()).toBe("failed");
    expect(await tasks()).toMatchObject([{ runId: missed.runId }]);
    const fresh = await upload(new Date(Date.now() - 30000));
    const retry = await request(priya, "/applications/" + applicationId + "/runs", 202, { retryRunId: missed.runId });
    await applications.publishAttemptOutput({
      ...(await claim(retry)), sourceSnapshotAt: new Date(fresh.sourceSnapshotAt), inputSnapshotIds: { sales: fresh.snapshotId }
    });
    expect(await tasks()).toEqual([]);
    expect(await state()).toBe("current");
  });

  test("a run enqueued after resume can fail even if its transaction started before resume", async () => {
    const { tenantId, applicationId, applications, claim, approve, sarah, alex, priya, changeDelivery, request } = await setup();
    await approve(sarah);
    await changeDelivery("pause");
    const client = await appPool().connect();
    let run;
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.current_tenant_id',$1,true), now()", [tenantId]);
      await changeDelivery("resume");
      run = await applications.enqueueRunInTx(client, tenantId, applicationId, {
        triggerKind: "manual", humanPresence: true, initiatedByUserId: alex.userId, referenceTime
      });
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    await applications.failAttempt({ ...await claim(run), status: "failed", errorCode: "stale_dataset_snapshot", errorMessage: "Stale" });
    expect((await request(sarah, "/reports/" + applicationId, 200)).timing.state).toBe("failed");
    expect((await request(priya, "/report-tasks", 200)).refreshes).toMatchObject([{ runId: run.runId }]);
  });

  test("a held manual run checks the publication projection without delivering", async () => {
    const { approve, sarah, changeDelivery, applications, claim, request, history, tenantId, applicationId } = await setup();
    await approve(sarah);
    await changeDelivery("pause");
    const held = await claim();
    await changeDelivery("resume");
    expect(await applications.publishAttemptOutput({ ...held, previewRows: [], totalRowCount: 0 }))
      .toMatchObject({ published: false, reason: "output_contract_mismatch" });
    expect(await applications.getRun(tenantId, applicationId, held.runId)).toMatchObject({ internalOnly: true });
    await request(sarah, history, 404);
  });

  test("changing delivery invalidates offers and a new offer identifies retirement", async () => {
    const { approve, sarah, request, alex, david, applicationId, applications, tenantId, changeDelivery } = await setup();
    await approve(sarah);
    const url = "/applications/" + applicationId;
    const offer = async () => {
      const version = (await request(alex, url, 200)).application.responsibilityVersion;
      await request(alex, url + "/maintenance", 204, { action: "offer", version, userId: david.userId });
      return (await applications.reportTasks(tenantId, david)).assignments[0]!;
    };
    for (const action of ["pause", "resume", "retire"] as const) {
      const before = await offer();
      await changeDelivery(action);
      expect((await applications.reportTasks(tenantId, david)).assignments).toEqual([]);
      await request(david, url + "/maintenance", 403, { action: "accept", version: before.responsibilityVersion });
    }
    expect((await offer()).reportState).toBe("retired");
    const routes = await ownerRoutes({ tenantId, ownerId: alex.userId });
    expect((await routes.preview(david.userId)).json().publications).toMatchObject([{ pendingHandover: true }]);
    await superuserPool().query("UPDATE accounts SET security_version=security_version+1 WHERE tenant_id=$1 AND user_id=$2",
      [tenantId, david.userId]);
    expect((await routes.preview(david.userId)).json().publications).toMatchObject([{ pendingHandover: false }]);
  });

  test("departure distinguishes a remaining closed reader from the last eligible reader", async () => {
    const { commit, add, close, tenantId, alex, sarah, newcomer, publish, history, request } = await continuingSetup("continuing");
    await commit({ ...add, teamId: "sales" });
    await close();
    const routes = await ownerRoutes({ tenantId, ownerId: alex.userId });
    const plan = (await routes.preview(sarah.userId)).json();
    expect(plan.publications).toMatchObject([{ reads: true, reviews: false, readerImpact: "team_remaining" }]);
    expect((await routes.archive(sarah.userId, { revision: plan.revision, successors: [] })).statusCode).toBe(200);
    await publish();
    expect(await request(newcomer, history, 200)).toHaveLength(2);
    expect((await routes.preview(newcomer.userId)).json().publications).toMatchObject([{ readerImpact: "team_empty" }]);
  });

  test("pause stops schedules, preserves history and fences queued, running and validation runs across resume", async () => {
    const {
      tenantId,
      applicationId,
      applications,
      lea,
      david,
      sarah,
      priya,
      claim,
      enqueue,
      request,
      preview,
      approve,
      publish,
      history,
      changeDelivery,
      lifecyclePath,
      alex,
      member
    } = await setup();
    await approve(sarah);
    await publish();
    const db = superuserPool();
    const running = await claim();
    await db.query("UPDATE applications SET next_run_at=now()-interval '1 minute' WHERE tenant_id=$1", [tenantId]);
    const queued = (await applications.enqueueDueScheduledRun(tenantId, applicationId))!;
    const { lifecycle } = await preview(lea);
    const payload = { action: "pause", version: lifecycle!.version, reason: "Maintenance" };
    await request(david, lifecyclePath, 404, payload);
    await request(await member("owner", await seedTenant()), lifecyclePath, 404, payload);
    await request(lea, lifecyclePath, 400, { ...payload, reason: " " });
    await request(lea, lifecyclePath, 204, payload);
    await request(lea, lifecyclePath, 409, payload);
    expect(await applications.claimRunAttempt(tenantId, queued.runId, "worker", 60000)).toBeNull();
    expect((await request(sarah, "/reports/" + applicationId, 200)).timing).toMatchObject({
      state: "paused",
      nextUpdateAt: null
    });
    expect((await request(priya, "/report-tasks", 200)).refreshes).toEqual([]);
    expect((await preview(david)).lifecycle).toEqual({ state: "paused", successorId: null });
    await db.query("UPDATE applications SET next_run_at=now()-interval '30 days' WHERE tenant_id=$1", [tenantId]);
    expect(await applications.enqueueDueScheduledRun(tenantId, applicationId)).toBeNull();
    await applications.publishAttemptOutput(running);
    expect(await request(sarah, history, 200)).toHaveLength(1);
    expect(await applications.getRun(tenantId, applicationId, running.runId)).toMatchObject({ internalOnly: true });
    const heldEvents = await db.query(
      "SELECT event_type FROM application_run_events WHERE tenant_id=$1 AND run_id=$2 AND event_type='run.held'",
      [tenantId, running.runId]
    );
    expect(heldEvents.rowCount).toBe(1);
    const held = await enqueue();
    await changeDelivery("resume");
    expect(await applications.enqueueDueScheduledRun(tenantId, applicationId)).toBeNull();
    expect((await applications.publishAttemptOutput(await claim(held))).published).toBe(true);
    const staleValidation = await request(alex, "/applications/" + applicationId + "/runs", 202, {
      referenceTime: referenceTime.toISOString(),
      internalOnly: true
    });
    expect((await applications.publishAttemptOutput(await claim(staleValidation))).published).toBe(true);
    expect(await request(sarah, history, 200)).toHaveLength(1);
    expect((await request(sarah, "/reports/" + applicationId, 200)).timing).toMatchObject({
      state: "skipped",
      nextUpdateAt: expect.any(String)
    });
    expect((await preview(lea)).lifecycle!.events).toMatchObject([
      { action: "resume" },
      { action: "pause", reason: "Maintenance" }
    ]);
    await publish();
    expect(await request(sarah, history, 200)).toHaveLength(2);
  });

  test("resume checks live approval and preserves audience closure", async () => {
    const {
      changeDelivery,
      close,
      add,
      commit,
      read,
      newcomer,
      first,
      tenantId,
      datasetId,
      datasets,
      alex,
      david,
      lea,
      preview
    } = await continuingSetup();
    await changeDelivery("pause");
    await close();
    await changeDelivery("resume");
    await commit({ ...add, teamId: "sales" });
    await read(first.publicationId, newcomer, 404);
    await changeDelivery("pause");
    await datasets.deleteDatasetGrant(tenantId, datasetId, david.userId, alex);
    expect((await preview(lea)).lifecycle?.resumeBlocked).toMatch(/current approval/);
    await changeDelivery("resume", 409);
    expect((await preview()).lifecycle?.state).toBe("paused");
  });

  test("retirement closes admissions and pending review permanently without withdrawing existing editions", async () => {
    const {
      alex,
      lea,
      sarah,
      first,
      read,
      newcomer,
      add,
      commit,
      history,
      request,
      preview,
      propose,
      applications,
      applicationId,
      tenantId,
      changeDelivery,
      publish,
      proposal,
      priya,
      withdrawals
    } = await continuingSetup();
    const draft = await proposal(sarah.userId);
    const pending = await propose(sarah);
    await changeDelivery("retire");
    const source = (await request(lea, "/datasets", 200)).datasets[0];
    expect(source.governedReports).toMatchObject([{ applicationId, state: "retired" }]);
    expect(source).not.toHaveProperty("continuingReports");
    const archive = await ownerRoutes({ tenantId, ownerId: alex.userId });
    expect((await archive.preview(priya.userId)).json().publications).toMatchObject([
      { revision: 1, scheduled: false, pendingReview: false, retired: true }
    ]);
    expect(await preview(lea)).toMatchObject({
      status: "retired",
      current: { revision: 1 },
      abandonedRevision: 2,
      canSubmit: false,
      canDecide: null,
      audienceClosure: { closedAt: expect.any(String) }
    });
    await expect(pending()).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      applications.submitPublication(tenantId, applicationId, alex, { ...draft, expectedRevision: 2 })
    ).rejects.toMatchObject({ statusCode: 404 });
    await changeDelivery("resume", 409);
    await changeDelivery("retire", 409);
    expect(await applications.publicationTasks(tenantId, priya)).toEqual([]);
    await commit({ ...add, teamId: "sales" });
    await read(first.publicationId, newcomer, 404);
    await publish();
    expect(await request(sarah, history, 200)).toHaveLength(1);
    expect((await request(sarah, "/reports/" + applicationId, 200)).timing).toMatchObject({
      state: "retired",
      nextUpdateAt: null
    });
    const scope = { kind: "publication", publicationId: first.publicationId };
    const { impactHash } = await request(lea, withdrawals + "/preview", 200, scope);
    await request(lea, withdrawals, 204, { scope, impactHash, reason: "Incorrect" });
    expect(await request(sarah, "/reports/" + applicationId, 200)).toEqual({ status: "withdrawn" });
    await read(first.publicationId, sarah, 404);
  });

  test("owner preview batches successor evidence and approvals across reports", async () => {
    const { approve, sarah, lea, alex, david, preview, applications, tenantId, secondReport, claim } = await setup();
    await approve(sarah);
    const targets = [];
    const counts = [];
    for (const title of ["First", "Second", "Third"]) {
      const report = await secondReport();
      const id = report.applicationId;
      await report.addEvidence();
      await applications.submitPublication(tenantId, id, report.author, { ...await report.proposal(sarah.userId), title });
      const { contractId, revision } = (await report.preview()).current!;
      for (const kind of ["calculation", "audience"] as const) {
        const reviewer = kind === "calculation" ? david : lea;
        await applications.decidePublication(tenantId, id, reviewer,
          { contractId, revision, kind, outcome: "approve", reason: "Checked" }, "step_up");
      }
      const run = await applications.enqueueRun(tenantId, id, {
        triggerKind: "manual", humanPresence: true, initiatedByUserId: alex.userId, referenceTime
      });
      await applications.publishAttemptOutput(await claim(run));
      targets.push({ applicationId: id, contractId, title });
      const query = vi.spyOn(pg.Client.prototype, "query");
      try {
        expect((await preview(lea)).lifecycle!.targets).toEqual(targets);
        counts.push(query.mock.calls.length);
      } finally {
        query.mockRestore();
      }
    }
    expect(counts[0]).toBeGreaterThan(0);
    expect(new Set(counts).size).toBe(1);
  });

  test("revoking reviewer authority removes a delivered successor from the picker", async () => {
    const {
      tenantId,
      applicationId,
      applications,
      secondReport,
      approve,
      publish,
      sarah,
      lea,
      david,
      alex,
      datasets,
      datasetId
    } = await setup();
    await approve(sarah);
    await publish();
    const other = await secondReport();
    await other.addEvidence();
    await applications.submitPublication(
      tenantId,
      other.applicationId,
      other.author,
      await other.proposal(sarah.userId)
    );
    const { contractId, revision } = (await other.preview()).current!;
    for (const kind of ["calculation", "audience"] as const)
      await applications.decidePublication(
        tenantId,
        other.applicationId,
        kind === "calculation" ? david : lea,
        { contractId, revision, kind, outcome: "approve", reason: "Checked" },
        "step_up"
      );
    const before = (await other.preview(lea)).lifecycle!;
    expect(before.targets).toMatchObject([{ applicationId }]);
    await datasets.deleteDatasetGrant(tenantId, datasetId, david.userId, alex);
    expect((await other.preview(lea)).lifecycle!.targets).toEqual([]);
    await expect(
      applications.changeReportLifecycle(tenantId, other.applicationId, lea, {
        action: "replace",
        successorId: applicationId,
        successorContractId: before.targets![0]!.contractId,
        version: before.version!,
        reason: "Replace"
      })
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  test("replacement needs a live delivered successor and never transfers readers or reveals a restricted title", async () => {
    const {
      tenantId,
      applicationId,
      applications,
      secondReport,
      request,
      approve,
      publish,
      sarah,
      member,
      lea,
      david,
      alex,
      claim,
      preview,
      history,
      lifecyclePath,
      withdrawals
    } = await setup();
    const former = await member(),
      added = await member();
    await approve(sarah, former);
    await publish();
    const [old] = await request(sarah, history, 200);
    const successor = await secondReport();
    await successor.addEvidence();
    const successorId = successor.applicationId;
    await applications.submitPublication(tenantId, successorId, successor.author, {
      ...(await successor.proposal(sarah.userId)),
      title: "Successor only",
      readerIds: [sarah.userId, added.userId]
    });
    const { contractId, revision } = (await successor.preview()).current!;
    for (const kind of ["calculation", "audience"] as const)
      await applications.decidePublication(
        tenantId,
        successorId,
        kind === "calculation" ? david : lea,
        { contractId, revision, kind, reason: "Checked", outcome: "approve" },
        "step_up"
      );
    const payload = {
      action: "replace",
      successorId,
      successorContractId: contractId,
      version: (await preview(lea)).lifecycle!.version,
      reason: "Change schedule"
    };
    await request(lea, lifecyclePath, 409, payload);
    await applications.publishAttemptOutput(
      await claim(
        await applications.enqueueRun(tenantId, successorId, {
          triggerKind: "manual",
          humanPresence: true,
          initiatedByUserId: alex.userId,
          referenceTime
        })
      )
    );
    expect((await preview(lea)).lifecycle!.targets).toEqual([
      { applicationId: successorId, contractId, title: "Successor only" }
    ]);
    await request(lea, lifecyclePath, 409, { ...payload, successorId: applicationId });
    await request(lea, lifecyclePath, 409, { ...payload, successorContractId: "changed" });
    const foreign = await setup();
    await request(lea, lifecyclePath, 409, { ...payload, successorId: foreign.applicationId });
    await request(lea, lifecyclePath, 204, payload);
    expect((await preview(lea)).lifecycle?.successorTitle).toBe("Successor only");
    const empty = await secondReport();
    await empty.addEvidence();
    await applications.submitPublication(tenantId, empty.applicationId, empty.author, {
      ...(await empty.proposal(sarah.userId)), readerIds: [sarah.userId, former.userId]
    });
    const signed = (await empty.preview()).current!;
    for (const kind of ["calculation", "audience"] as const)
      await applications.decidePublication(tenantId, empty.applicationId, kind === "calculation" ? david : lea,
        { contractId: signed.contractId, revision: signed.revision, kind, reason: "Checked", outcome: "approve" }, "step_up");
    await request(lea, "/applications/" + empty.applicationId + "/publication/lifecycle", 204,
      { ...payload, version: (await empty.preview(lea)).lifecycle!.version });
    expect(await request(sarah, "/reports/" + empty.applicationId, 200)).toMatchObject({
      status: "empty", successor: { reportId: successorId, title: "Successor only" }
    });
    expect(await request(former, "/reports/" + empty.applicationId, 200)).not.toHaveProperty("successor");
    await superuserPool().query("UPDATE applications SET status='suspended' WHERE tenant_id=$1 AND application_id=$2",
      [tenantId, empty.applicationId]);
    expect(await request(sarah, "/reports/" + empty.applicationId, 200)).toEqual({
      status: "replaced", withdrawn: false, successor: { reportId: successorId, title: "Successor only" }
    });
    await request(former, "/reports/" + empty.applicationId, 404);
    const path = "/reports/" + applicationId;
    expect(await request(sarah, path + "/periods/" + old.publicationId, 200)).toMatchObject({
      timing: { state: "retired" },
      successor: { reportId: successorId, title: "Successor only" },
      selectedId: old.publicationId
    });
    expect(await request(former, path, 200)).not.toHaveProperty("successor");
    await request(former, "/reports/" + successorId, 404);
    await request(added, path, 404);
    expect((await successor.preview(lea)).lifecycle!.targets).toEqual([]);
    const nextPath = "/applications/" + successorId + "/publication/lifecycle";
    const updateNext = async (action: string, extra = {}) =>
      request(lea, nextPath, 204, {
        action,
        version: (await successor.preview(lea)).lifecycle!.version,
        reason: "Update",
        ...extra
      });
    await updateNext("pause");
    expect((await request(sarah, path, 200)).successor.reportId).toBe(successorId);
    await updateNext("retire");
    const third = await secondReport();
    await third.addEvidence();
    await applications.submitPublication(
      tenantId,
      third.applicationId,
      third.author,
      await third.proposal(sarah.userId)
    );
    const last = (await third.preview()).current!;
    for (const kind of ["calculation", "audience"] as const)
      await applications.decidePublication(
        tenantId,
        third.applicationId,
        kind === "calculation" ? david : lea,
        { contractId: last.contractId, revision: last.revision, kind, outcome: "approve", reason: "Checked" },
        "step_up"
      );
    await applications.publishAttemptOutput(
      await claim(
        await applications.enqueueRun(tenantId, third.applicationId, {
          triggerKind: "manual",
          humanPresence: true,
          initiatedByUserId: alex.userId,
          referenceTime
        })
      )
    );
    await updateNext("replace", { successorId: third.applicationId, successorContractId: last.contractId });
    await superuserPool().query(
      "UPDATE application_report_events SET changed_at=now() WHERE tenant_id=$1 AND application_id=$2",
      [tenantId, successorId]
    );
    expect((await successor.preview(lea)).lifecycle!.events!.map(e => e.action)).toEqual(["replace", "retire", "pause"]);
    expect((await request(sarah, path, 200)).successor.reportId).toBe(successorId);
    const current = await request(sarah, "/reports/" + successorId, 200);
    expect(current.successor.reportId).toBe(third.applicationId);
    const scope = { kind: "publication", publicationId: current.selectedId };
    const { impactHash } = await request(lea, withdrawals + "/preview", 200, scope);
    await request(lea, withdrawals, 204, { scope, impactHash, reason: "Withdraw successor" });
    expect(await request(sarah, path, 200)).not.toHaveProperty("successor");
    expect(await request(sarah, "/reports/" + successorId, 200)).toEqual({
      status: "replaced", withdrawn: true, successor: { reportId: third.applicationId, title: last.title }
    });
    expect(await request(sarah, "/reports/" + successorId + "/periods/" + current.selectedId, 200))
      .toEqual({ status: "withdrawn" });
  });

  test("a concurrent owner decision has one winner and an audit or notice failure rolls back the entire change", async () => {
    const { applications, tenantId, applicationId, preview, lea, approve, sarah } = await setup();
    await approve(sarah);
    const input = {
      action: "pause" as const,
      reason: "Private reason",
      version: (await preview(lea)).lifecycle!.version!
    };
    const change = (notice?: () => Promise<void>) =>
      applications.changeReportLifecycle(tenantId, applicationId, lea, input, notice);
    await expect(
      change(async () => {
        throw new Error("notice failed");
      })
    ).rejects.toThrow("notice failed");
    expect((await preview(lea)).lifecycle).toMatchObject({ state: "active", events: [] });
    const raced = await Promise.allSettled([change(), change()]);
    expect(raced.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(raced.find((r) => r.status === "rejected")).toMatchObject({ reason: { statusCode: 409 } });
    const events = await superuserPool().query(
      "SELECT payload FROM audit_events WHERE tenant_id=$1 AND event_type='application.report_lifecycle'",
      [tenantId]
    );
    expect(events.rows).toHaveLength(1);
    expect(JSON.stringify(events.rows)).not.toContain("Private reason");
  });

  test("a policy refusal stays visible to continuing readers across approvals and a backdated delivery", async () => {
    const { applications, tenantId, applicationId, priya, sarah, member, approve, claim, request, publish } =
      await setup();
    const former = await member(),
      added = await member();
    await approve(sarah, former);
    await superuserPool().query("UPDATE applications SET next_run_at=now()-interval '1 minute' WHERE tenant_id=$1", [
      tenantId
    ]);
    const missed = await claim((await applications.enqueueDueScheduledRun(tenantId, applicationId))!);
    await applications.failAttempt({
      ...missed,
      status: "refused",
      errorCode: "policy_kill_switch",
      errorMessage: "private policy detail"
    });
    const path = "/reports/" + applicationId;
    const check = async () => {
      expect((await request(sarah, path, 200)).timing.state).toBe("failed");
      expect(await request(sarah, "/reports", 200)).toMatchObject([{ timing: { state: "failed" } }]);
      const tasks = await request(priya, "/report-tasks", 200);
      expect(tasks.refreshes).toMatchObject([
        { runId: missed.runId, failureAdvice: expect.stringMatching(/administrator/) }
      ]);
      expect(JSON.stringify(tasks)).not.toContain("private policy detail");
    };
    await check();
    expect((await request(priya, "/applications/" + applicationId, 200)).recentRuns[0].errorMessage).toMatch(
      /Policy Center/
    );
    await approve(sarah, former);
    await check();
    await approve(sarah, added);
    await check();
    await request(former, path, 404);
    expect((await request(added, path, 200)).timing.state).toBe("waiting");
    expect(await request(added, "/reports", 200)).toEqual([]);
    expect((await publish()).published).toBe(true);
    await check();
    expect((await request(added, path, 200)).timing.state).not.toBe("failed");
    await request(priya, "/applications/" + applicationId + "/runs", 202, { retryRunId: missed.runId });
  });

  test("unpinned recovery takes the newest eligible source time, even if uploads arrive out of order", async () => {
    const { datasets, datasetId, tenantId, upload } = await setup();
    const first = await upload(new Date("2026-12-07T08:45:00Z"));
    await upload(new Date("2026-12-07T08:40:00Z"));
    await upload(new Date("2026-12-07T09:01:00Z"));
    expect((await datasets.getLatestSnapshot(tenantId, datasetId, true, referenceTime))?.snapshotId).toBe(
      first.snapshotId
    );
  });

  test.each(["new revision", "revoked reviewer"])(
    "an internal-only first refresh retains the original audience after %s",
    async (change) => {
      const {
        applications,
        tenantId,
        applicationId,
        approve,
        sarah,
        priya,
        request,
        claim,
        member,
        upload,
        david,
        datasets,
        datasetId,
        alex
      } = await setup();
      const old = await member(),
        added = await member();
      await approve(sarah, old);
      const fresh = await upload(new Date(Date.now() - 30000));
      await superuserPool().query("UPDATE applications SET next_run_at=now()-interval '1 minute' WHERE tenant_id=$1", [
        tenantId
      ]);
      const queued = (await applications.enqueueDueScheduledRun(tenantId, applicationId))!;
      if (change === "new revision") await approve(sarah, added);
      else await datasets.deleteDatasetGrant(tenantId, datasetId, david.userId, alex);
      const run = await claim(queued);
      if (change === "new revision")
        expect(await request(sarah, "/reports", 200)).toMatchObject([{ latest: null, timing: { state: "late" } }]);
      const result = await applications.publishAttemptOutput({
        ...run,
        sourceSnapshotAt: new Date(fresh.sourceSnapshotAt),
        inputSnapshotIds: { sales: fresh.snapshotId }
      });
      expect(result.output).toMatchObject({ internalOnly: true, isCurrent: true });
      expect(result.output).not.toHaveProperty("approvalChecked");
      const detail = await request(priya, "/applications/" + applicationId, 200);
      expect(detail.currentOutput).toMatchObject({ internalOnly: true, runId: run.runId });
      expect(detail.recentRuns[0]).toMatchObject({ internalOnly: true, status: "succeeded" });
      expect(await applications.getRunOutput(tenantId, applicationId, run.runId)).toMatchObject({ internalOnly: true });
      expect(result.published).toBe(true);
      if (change === "revoked reviewer") {
        await datasets.upsertDatasetGrant(
          tenantId,
          datasetId,
          { userId: david.userId, role: "reader", canReview: true },
          alex
        );
        await approve(sarah, added);
      }
      const path = "/reports/" + applicationId;
      expect(await request(sarah, path, 200)).toMatchObject({ status: "empty", timing: { state: "failed" } });
      expect(await request(sarah, "/reports", 200)).toMatchObject([{ latest: null, timing: { state: "failed" } }]);
      expect(await request(added, "/reports", 200)).toEqual([]);
      expect((await request(added, path, 200)).timing.state).toBe("waiting");
      await request(old, path, 404);
      expect((await request(priya, "/report-tasks", 200)).refreshes).toMatchObject([
        { runId: run.runId, cause: "failed" }
      ]);
    }
  );

  test("a first scheduled update stays visible while queued and running", async () => {
    const { tenantId, applicationId, approve, applications, sarah, priya, request, claim } = await setup();
    await approve(sarah);
    const {
      rows: [{ next_run_at: slot }]
    } = await superuserPool().query(
      "UPDATE applications SET next_run_at=now()-interval '2 minutes' WHERE tenant_id=$1 AND application_id=$2 RETURNING next_run_at",
      [tenantId, applicationId]
    );
    const queued = await applications.enqueueDueScheduledRun(tenantId, applicationId);
    expect(queued).toMatchObject({ status: "queued" });
    const check = async () => {
      expect(await request(sarah, "/reports", 200)).toMatchObject([
        { latest: null, timing: { state: "late", missedAt: slot.toISOString() } }
      ]);
      expect((await request(priya, "/report-tasks", 200)).refreshes).toMatchObject([
        { cause: "overdue", retrying: true, referenceTime: slot.toISOString() }
      ]);
    };
    await check();
    await claim(queued!);
    await check();
  });

  test("withdrawal while a manual failure waits for the run lock leaves a missed delivery", async () => {
    const s = await setup();
    await s.approve(s.sarah);
    await s.publish();
    const path = "/reports/" + s.applicationId;
    const publicationId = (await s.request(s.sarah, path, 200)).selectedId;
    const manual = await s.claim(await s.applications.enqueueRun(s.tenantId, s.applicationId, {
      triggerKind: "manual", humanPresence: true, initiatedByUserId: s.alex.userId,
      referenceTime: new Date(referenceTime.getTime() + 60000)
    }));
    const scope = { kind: "publication", publicationId };
    const { impactHash } = await s.request(s.lea, s.withdrawals + "/preview", 200, scope);
    const gate = await superuserPool().connect();
    let failure: Promise<void> | undefined;
    try {
      await gate.query("BEGIN");
      const lock = await gate.query(
        "SELECT pg_backend_pid() AS pid FROM application_runs WHERE tenant_id=$1 AND run_id=$2 FOR UPDATE",
        [s.tenantId, manual.runId]
      );
      failure = s.applications.failAttempt({
        ...manual, status: "failed", errorCode: "stale_dataset_snapshot", errorMessage: "Stale"
      });
      await vi.waitFor(async () => {
        const blocked = await superuserPool().query(
          "SELECT FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
          [lock.rows[0].pid]
        );
        expect(blocked.rowCount).toBe(1);
      }, { timeout: 5000 });
      await s.request(s.lea, s.withdrawals, 204, { scope, impactHash, reason: "Incorrect total" });
    } finally {
      await gate.query("ROLLBACK");
      gate.release();
      await failure;
    }
    expect((await s.request(s.priya, "/report-tasks", 200)).refreshes).toMatchObject([{ runId: manual.runId }]);
    expect(await s.request(s.sarah, path, 200)).toMatchObject({
      status: "empty", timing: { state: "failed", latestWithdrawn: true }
    });
  });

  test("withdrawal after an ad hoc failure cannot turn it into a missed first delivery", async () => {
    const s = await setup();
    await s.approve(s.sarah);
    await s.publish();
    const path = "/reports/" + s.applicationId;
    const publicationId = (await s.request(s.sarah, path, 200)).selectedId;
    const manual = await s.claim(await s.applications.enqueueRun(s.tenantId, s.applicationId, {
      triggerKind: "manual", humanPresence: true, initiatedByUserId: s.alex.userId,
      referenceTime: new Date(referenceTime.getTime() + 60000)
    }));
    await s.applications.failAttempt({
      ...manual, status: "failed", errorCode: "stale_dataset_snapshot", errorMessage: "Stale"
    });
    const tasks = async () => (await s.request(s.priya, "/report-tasks", 200)).refreshes;
    expect(await tasks()).toEqual([]);
    expect((await s.request(s.sarah, path, 200)).timing.state).not.toBe("failed");
    const scope = { kind: "publication", publicationId };
    const { impactHash } = await s.request(s.lea, s.withdrawals + "/preview", 200, scope);
    await s.request(s.lea, s.withdrawals, 204, { scope, impactHash, reason: "Incorrect total" });
    expect(await tasks()).toEqual([]);
    expect(await s.request(s.sarah, path, 200)).toEqual({ status: "withdrawn" });
    expect(await s.request(s.sarah, "/reports", 200)).toEqual([]);
    await s.request(s.priya, "/applications/" + s.applicationId + "/runs", 409, { retryRunId: manual.runId });
  });

  test("withdrawal keeps a resolved failure closed and a later failed refresh visible", async () => {
    const { tenantId, applicationId, applications, approve, request, sarah, priya, lea, claim, publish, withdrawals } =
      await setup();
    await approve(sarah);
    const fail = async (run?: Parameters<typeof claim>[0]) => {
      const input = await claim(run);
      await applications.failAttempt({
        ...input,
        status: "failed",
        errorCode: "stale_dataset_snapshot",
        errorMessage: "Stale"
      });
      return input.runId;
    };
    const old = await fail();
    await publish();
    const path = "/reports/" + applicationId;
    const publicationId = (await request(sarah, path, 200)).selectedId;
    const scope = { kind: "publication", publicationId };
    const { impactHash } = await request(lea, withdrawals + "/preview", 200, scope);
    await request(lea, withdrawals, 204, { scope, impactHash, reason: "Incorrect total" });
    expect((await request(priya, "/report-tasks", 200)).refreshes).toEqual([]);
    await request(priya, "/applications/" + applicationId + "/runs", 409, { retryRunId: old });
    expect(await request(sarah, path, 200)).toEqual({ status: "withdrawn" });
    await superuserPool().query("UPDATE applications SET next_run_at=now()-interval '1 minute' WHERE tenant_id=$1", [
      tenantId
    ]);
    const missed = await fail((await applications.enqueueDueScheduledRun(tenantId, applicationId))!);
    expect((await request(priya, "/report-tasks", 200)).refreshes).toMatchObject([{ runId: missed }]);
    expect(await request(sarah, path, 200)).toMatchObject({
      status: "empty",
      timing: { state: "failed", latestWithdrawn: true }
    });
    expect(await request(sarah, "/reports", 200)).toMatchObject([
      { latest: null, timing: { state: "failed", latestWithdrawn: true } }
    ]);
    expect(await request(sarah, path + "/periods/" + publicationId, 200)).toEqual({ status: "withdrawn" });

    await approve(sarah);
    const report = await request(sarah, path, 200);
    expect(report).toMatchObject({ status: "empty", timing: { state: "failed" } });
    expect(report.timing).not.toHaveProperty("latestWithdrawn");
    const home = await request(sarah, "/reports", 200);
    expect(home).toMatchObject([{ latest: null, timing: { state: "failed" } }]);
    expect(home[0].timing).not.toHaveProperty("latestWithdrawn");
    expect((await request(priya, "/report-tasks", 200)).refreshes).toMatchObject([{ runId: missed }]);
  });

  test("a suspended mandate leaves saved reader access in the archive preview until withdrawal", async () => {
    const s = await setup();
    await s.approve(s.sarah);
    const routes = await ownerRoutes({ tenantId: s.tenantId, ownerId: s.alex.userId });
    const preview = async () => (await routes.preview(s.sarah.userId)).json();
    await s.publish();
    const publicationId = (await s.request(s.sarah, "/reports/" + s.applicationId, 200)).selectedId;
    await s.applications.revokeMandate(s.tenantId, s.applicationId, s.alex);
    const saved = await preview();
    expect(saved.publications).toMatchObject([{ reads: true, historyOnly: true, scheduled: false }]);
    expect(saved.publications[0]).not.toHaveProperty("readerImpact");
    const scope = { kind: "publication", publicationId };
    const { impactHash } = await s.request(s.lea, s.withdrawals + "/preview", 200, scope);
    await s.request(s.lea, s.withdrawals, 204, { scope, impactHash, reason: "Incorrect total" });
    expect(await preview()).not.toHaveProperty("publications");
    expect((await routes.archive(s.sarah.userId, { revision: saved.revision, successors: [] })).statusCode).toBe(409);
  });

  test("a newer held validation stays current without cancelling an eligible delivery", async () => {
    const s = await setup();
    await s.approve(s.sarah);
    const fresh = await s.upload(new Date(Date.now() - 30000));
    await superuserPool().query("UPDATE applications SET next_run_at=now()-interval '1 minute' WHERE tenant_id=$1", [s.tenantId]);
    const scheduled = await s.claim((await s.applications.enqueueDueScheduledRun(s.tenantId, s.applicationId))!);
    const validation = await s.claim(await s.applications.enqueueRun(s.tenantId, s.applicationId, {
      triggerKind: "manual", humanPresence: true, initiatedByUserId: s.alex.userId, internalOnly: true
    }));
    const snapshot = { sourceSnapshotAt: new Date(fresh.sourceSnapshotAt), inputSnapshotIds: { sales: fresh.snapshotId } };
    expect((await s.applications.publishAttemptOutput({ ...validation, ...snapshot })).output)
      .toMatchObject({ internalOnly: true, isCurrent: true });
    expect((await s.applications.publishAttemptOutput({ ...scheduled, ...snapshot })).output)
      .toMatchObject({ isCurrent: false });
    expect((await s.request(s.priya, "/applications/" + s.applicationId, 200)).currentOutput.runId).toBe(validation.runId);
    expect(await s.request(s.sarah, s.history, 200)).toHaveLength(1);
    expect((await s.request(s.priya, "/report-tasks", 200)).refreshes).toEqual([]);
    expect((await s.publish()).reason).toBe("superseded_by_newer_run");
  });

  test("a budget refusal records an approval change detected at claim time", async () => {
    const { applications, tenantId, applicationId, approve, sarah, enqueue } = await setup();
    await approve(sarah);
    const { runId } = await enqueue();
    await approve(sarah);
    await superuserPool().query(
      "UPDATE applications SET max_executor_ms_per_day=1 WHERE tenant_id=$1 AND application_id=$2",
      [tenantId, applicationId]
    );
    expect(await applications.claimRunAttempt(tenantId, runId, "worker", 60000)).toBeNull();
    const events = await applications.listRunEvents(tenantId, applicationId, runId);
    expect(events?.find(e => e.eventType === "run.refused")).toMatchObject({
      errorClass: "daily_budget_exceeded",
      attributes: { internalOnly: true }
    });
  });

  test("a held validation keeps its place while an earlier blocked run saves its calculation", async () => {
    const s = await setup();
    await s.approve(s.sarah);
    const queued = await s.enqueue();
    await s.approve(s.sarah);
    const blocked = await s.claim(queued);
    const validation = await s.claim(await s.applications.enqueueRun(s.tenantId, s.applicationId, {
      triggerKind: "manual", humanPresence: true, initiatedByUserId: s.alex.userId, internalOnly: true,
      referenceTime: new Date(referenceTime.getTime() + 60000)
    }));
    expect((await s.applications.publishAttemptOutput(validation)).output).toMatchObject({ isCurrent: true });
    const saved = await s.applications.publishAttemptOutput(blocked);
    expect(saved.output).toMatchObject({ internalOnly: true, isCurrent: false });
    expect(await s.applications.getRun(s.tenantId, s.applicationId, blocked.runId)).toMatchObject({ internalOnly: true });
    const events = await s.applications.listRunEvents(s.tenantId, s.applicationId, blocked.runId);
    expect(events?.filter(e => e.attributes.internalOnly).map(e => e.eventType)).toEqual(["attempt.claimed", "run.published"]);
    const audit = await superuserPool().query(
      "SELECT payload FROM audit_events WHERE tenant_id=$1 AND event_type='application.run_published' AND payload->>'runId'=$2",
      [s.tenantId, blocked.runId]
    );
    expect(audit.rows).toMatchObject([{ payload: { internalOnly: true } }]);
    expect((await s.request(s.priya, "/applications/" + s.applicationId, 200)).currentOutput.runId).toBe(validation.runId);
    await s.request(s.sarah, s.history, 404);
  });

  test("a newer internal output does not resolve the scheduled delivery it supersedes", async () => {
    const { tenantId, applicationId, applications, approve, request, sarah, priya, alex, claim, upload } =
      await setup();
    await approve(sarah);
    const fresh = await upload(new Date(Date.now() - 30000));
    await superuserPool().query("UPDATE applications SET next_run_at=now()-interval '1 minute' WHERE tenant_id=$1", [
      tenantId
    ]);
    const scheduled = await claim((await applications.enqueueDueScheduledRun(tenantId, applicationId))!);
    const internal = await claim(
      await applications.enqueueRun(tenantId, applicationId, {
        triggerKind: "manual",
        humanPresence: true,
        initiatedByUserId: alex.userId,
        timezone: "America/Toronto"
      })
    );
    const snapshot = {
      sourceSnapshotAt: new Date(fresh.sourceSnapshotAt),
      inputSnapshotIds: { sales: fresh.snapshotId }
    };
    expect((await applications.publishAttemptOutput({ ...internal, ...snapshot })).output).toMatchObject({ internalOnly: true });
    expect(await applications.getRun(tenantId, applicationId, internal.runId)).toMatchObject({ internalOnly: true });
    const events = await applications.listRunEvents(tenantId, applicationId, internal.runId);
    expect(events?.find(e => e.eventType === "run.queued")?.attributes).toMatchObject({ internalOnly: true });
    const audit = await superuserPool().query(
      "SELECT payload FROM audit_events WHERE tenant_id=$1 AND event_type='application.run_queued' AND payload->>'runId'=$2",
      [tenantId, internal.runId]
    );
    expect(audit.rows).toMatchObject([{ payload: { internalOnly: true } }]);
    expect(await applications.publishAttemptOutput({ ...scheduled, ...snapshot })).toMatchObject({
      reason: "superseded_by_newer_run"
    });
    expect((await request(priya, "/report-tasks", 200)).refreshes).toMatchObject([
      { runId: scheduled.runId, cause: "failed" }
    ]);
    expect(await request(sarah, "/reports", 200)).toMatchObject([{ latest: null, timing: { state: "failed" } }]);
  });

  test("Home and exact links share the approved audience, including through failure, zero and withdrawal", async () => {
    const {
      applicationId,
      applications,
      tenantId,
      approve,
      request,
      sarah,
      priya,
      lea,
      member,
      claim,
      publish,
      withdrawals
    } = await setup();
    const path = "/reports/" + applicationId;
    const link = (id: string) => path + "/periods/" + id;
    expect(await request(sarah, "/reports", 200)).toEqual([]);
    await request(sarah, path, 404);
    await approve(sarah);
    expect(await request(sarah, path, 200)).toMatchObject({ status: "empty", timing: { state: "waiting" } });
    const fail = async () =>
      applications.failAttempt({
        ...(await claim()),
        status: "failed",
        errorCode: "stale_dataset_snapshot",
        errorMessage: "unreviewed source detail"
      });
    await fail();
    const empty = await request(sarah, path, 200);
    expect(empty).toMatchObject({
      status: "empty",
      timing: { state: "failed" },
      contact: { email: priya.userId + "@example.test" }
    });
    expect(JSON.stringify(empty)).not.toContain("unreviewed source detail");
    expect(await request(sarah, "/reports", 200)).toMatchObject([{ latest: null, timing: { state: "failed" } }]);
    await publish();
    const [shared] = await request(sarah, "/reports", 200);
    expect(shared).toMatchObject({
      reportId: applicationId,
      latest: { fields: [{ value: "2026-11-30" }, { value: "2026-12-06" }, { value: 120000 }] }
    });
    expect(shared).not.toHaveProperty("contact");
    const first = shared.latest.publicationId;
    const authorDetail = await request(priya, "/applications/" + applicationId, 200);
    expect(authorDetail.currentPublicationId).toBe(first);
    await request(priya, link(first), 404);
    expect(await request(priya, "/reports", 200)).toEqual([]);
    const stranger = await member("owner", await seedTenant());
    await request(stranger, link(first), 404);
    await request(sarah, link("missing"), 404);
    await request(sarah, "/reports/other/periods/" + first, 404);
    await fail();
    const failed = await request(sarah, path, 200);
    // The Wednesday Run now button is not a missed Monday publication.
    expect(failed.timing.state).not.toBe("failed");
    expect(failed).toMatchObject({ status: "available", selectedId: first });
    expect(failed.periods).toEqual([shared.latest]);
    const next = await claim();
    await applications.publishAttemptOutput({ ...next, previewRows: [{ ...next.previewRows[0], booked: 0 }] });
    const current = await request(sarah, path, 200);
    const latest = current.selectedId;
    expect(current.timing.state).not.toBe("failed");
    expect(current.periods[0].fields[2].value).toBe(0);
    expect(latest).not.toBe(first);
    expect((await request(sarah, link(first), 200)).selectedId).toBe(first);
    const withdraw = async (scope: object) => {
      const { impactHash } = await request(lea, withdrawals + "/preview", 200, scope);
      await request(lea, withdrawals, 204, { scope, impactHash, reason: "Withdraw" });
    };
    await withdraw({ kind: "publication", publicationId: latest });
    expect(await request(sarah, link(latest), 200)).toEqual({ status: "withdrawn" });
    const [remaining] = await request(sarah, "/reports", 200);
    expect(remaining).toMatchObject({ latest: shared.latest, timing: { state: "latest_withdrawn" } });
    expect((await request(sarah, path, 200)).periods).toEqual([shared.latest]);
    await withdraw({ kind: "source" });
    expect(await request(sarah, "/reports", 200)).toEqual([]);
    expect(await request(sarah, path, 200)).toEqual({ status: "withdrawn" });
    expect(await request(sarah, link(first), 200)).toEqual({ status: "withdrawn" });
    await request(priya, link(first), 404);
    expect(
      (
        await superuserPool().query(
          "SELECT count(*)::int AS n FROM audit_events WHERE tenant_id=$1 AND event_type='application.publication_read'",
          [tenantId]
        )
      ).rows[0].n
    ).toBeGreaterThan(0);
  });

  test("routine sign-out and a separate upload grant preserve review, but a revoked reviewer pauses delivery", async () => {
    const {
      approve,
      sarah,
      david,
      lea,
      author,
      alex,
      tenantId,
      datasetId,
      applicationId,
      datasets,
      preview,
      publish,
      request,
      applications
    } = await setup();
    await approve(sarah);
    await publish();
    const db = superuserPool();
    await db.query("UPDATE accounts SET security_version=security_version+1 WHERE tenant_id=$1 AND user_id=ANY($2)", [
      tenantId,
      [david.userId, lea.userId]
    ]);
    await datasets.upsertDatasetGrant(
      tenantId,
      datasetId,
      { userId: david.userId, role: "reader", canReview: true, canUpload: true },
      alex
    );
    expect((await preview()).status).toBe("ready");
    await datasets.upsertDatasetGrant(tenantId, datasetId, { userId: david.userId, role: "reader" }, alex);
    await datasets.upsertDatasetGrant(
      tenantId,
      datasetId,
      { userId: david.userId, role: "reader", canReview: true },
      alex
    );
    expect((await preview()).status).toBe("stale");
    expect((await applications.reportTasks(tenantId, author)).refreshes).toMatchObject([
      { cause: "review", needsReview: true }
    ]);
    expect((await request(sarah, "/reports", 200))[0].timing).toMatchObject({ state: "paused", nextUpdateAt: null });
    expect((await request(sarah, "/reports/" + applicationId, 200)).timing.state).toBe("paused");
  });

  test("switching releases retires old queued work and routes the missing approval before another scheduled run", async () => {
    const {
      applications,
      tenantId,
      applicationId,
      author,
      owner,
      releaseId,
      approve,
      sarah,
      enqueue,
      publish,
      request,
      claim,
      upload,
      expected,
      preview
    } = await setup();
    await approve(sarah);
    await publish();
    const testCaseId = (await preview()).candidate!.evidence[0]!.testCaseId;
    await superuserPool().query("UPDATE applications SET next_run_at=now()-interval '1 minute' WHERE tenant_id=$1", [
      tenantId
    ]);
    const missed = await claim((await applications.enqueueDueScheduledRun(tenantId, applicationId))!);
    await applications.failAttempt({
      ...missed,
      status: "failed",
      errorCode: "stale_dataset_snapshot",
      errorMessage: "Stale"
    });
    const queued = await enqueue();
    const original = (await applications.getRelease(tenantId, applicationId, releaseId))!;
    const draft = await applications.createDraftRelease(
      tenantId,
      applicationId,
      { ...original, metricDefinition: "Updated weekly total" },
      author.userId,
      author
    );
    await applications.submitReleaseForApproval(tenantId, applicationId, draft.releaseId, author.userId, author);
    await applications.approveRelease(
      tenantId,
      applicationId,
      draft.releaseId,
      { ...owner, verifyStepUp: async () => true, authorizeDatasets: true },
      { expectedRevisionHash: draft.revisionHash }
    );
    expect(
      (
        await superuserPool().query("SELECT status FROM application_runs WHERE tenant_id=$1 AND run_id=$2", [
          tenantId,
          queued.runId
        ])
      ).rows[0].status
    ).toBe("cancelled");
    expect((await applications.reportTasks(tenantId, author)).refreshes).toMatchObject([
      { cause: "review", retrying: false, runId: missed.runId }
    ]);
    expect(await applications.publicationTasks(tenantId, author)).toMatchObject([{ applicationId, kind: "resubmit" }]);
    expect((await request(sarah, "/reports", 200))[0].timing.state).toBe("paused");
    const { executionId } = await applications.reserveTestCaseExecution(tenantId, {
      applicationId,
      releaseId: draft.releaseId,
      testCaseId,
      expectedRevisionHash: draft.revisionHash,
      reserveMs: 5000
    });
    await applications.recordTestResult(tenantId, {
      executionId,
      applicationId,
      releaseId: draft.releaseId,
      testCaseId,
      revisionHash: draft.revisionHash,
      passed: true,
      actualRowCount: 1,
      actualRows: [expected],
      durationMs: 10,
      actorUserId: owner.userId,
      diffSummary: "One matching row"
    });
    await approve(sarah);
    expect((await applications.reportTasks(tenantId, author)).refreshes).toMatchObject([
      { cause: "stale", runId: missed.runId }
    ]);
    expect((await request(sarah, "/reports", 200))[0].timing.state).toBe("failed");
    const fresh = await upload(new Date(Date.now() - 30000));
    const retry = await applications.enqueueRun(tenantId, applicationId, {
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: author.userId,
      viewer: author,
      retryRunId: missed.runId
    });
    expect(retry.releaseId).toBe(draft.releaseId);
    expect(
      (
        await applications.publishAttemptOutput({
          ...(await claim(retry)),
          sourceSnapshotAt: new Date(fresh.sourceSnapshotAt),
          inputSnapshotIds: { sales: fresh.snapshotId }
        })
      ).published
    ).toBe(true);
    expect((await applications.reportTasks(tenantId, author)).refreshes).toEqual([]);
    expect((await request(sarah, "/reports", 200))[0].timing.state).toBe("current");
  });

  test("a later audience cannot see previous editions or contact a suspended maintainer", async () => {
    const { applicationId, approve, sarah, priya, member, publish, request, tenantId } = await setup();
    await approve(sarah);
    await publish();
    const path = "/reports/" + applicationId;
    const { selectedId } = await request(sarah, path, 200);
    const other = await member();
    await approve(other);
    await request(sarah, path, 404);
    expect(await request(sarah, "/reports", 200)).toEqual([]);
    await request(other, path + "/periods/" + selectedId, 404);
    await approve(sarah, other);
    await publish();
    await request(sarah, path + "/periods/" + selectedId, 404);
    await superuserPool().query("UPDATE accounts SET status='disabled' WHERE tenant_id=$1 AND user_id=$2", [
      tenantId,
      priya.userId
    ]);
    const current = await request(sarah, path, 200);
    expect(current.contact).toBeNull();
    expect(current.periods).toHaveLength(1);
  });

  test("the worker writes a separate Acme projection, while source and run routes still deny the reader", async () => {
    const {
      tenantId,
      applications,
      datasets,
      applicationId,
      datasetId,
      sarah,
      alex,
      member,
      approve,
      enqueue,
      history,
      read,
      request,
      columns,
      expected,
      snap,
      app
    } = await setup();
    await approve(sarah);
    const { runId } = await enqueue();
    const executeDuckDb = vi.fn(async () => ({
      ...metrics,
      sandboxId: null,
      columns,
      rows: [expected],
      totalRowCount: 1
    }));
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
    await worker.tick();
    expect(executeDuckDb).toHaveBeenCalledWith(
      expect.objectContaining({ executor: "e2b_duckdb", runId, referenceTime: referenceTime.toISOString() })
    );
    const [result] = await request(sarah, history, 200);
    expect(result).toEqual({
      publicationId: expect.any(String),
      title: "Weekly booked revenue",
      definition: "Booked revenue in CAD, pending excluded.",
      classification: "internal",
      use: "view_only",
      sourceVerifiedAt: sourceSnapshotAt.toISOString(),
      referenceTime: referenceTime.toISOString(),
      publishedAt: expect.any(String),
      executedAt: expect.any(String),
      fields: [
        { label: "Week start", type: "timestamp", value: "2026-11-30" },
        { label: "Week end", type: "timestamp", value: "2026-12-06" },
        { label: "CAD", type: "number", value: 120000 }
      ]
    });
    const id = result.publicationId;
    expect(await read(id)).toEqual(result);
    for (const path of [
      "/datasets/" + datasetId,
      "/applications/" + applicationId,
      "/applications/" + applicationId + "/runs/" + runId + "/output",
      "/applications/" + applicationId + "/runs/" + runId + "/events",
      "/publications/" + id + "/export"
    ]) {
      const res = await app.inject({ method: "GET", url: path });
      expect([403, 404], path).toContain(res.statusCode);
      expect(res.body).not.toContain("120000");
    }
    await read(id, alex, 404);
    await read(id, await member("owner", await seedTenant()), 404);
    await read(id, { ...sarah, securityVersion: 99 }, 403);
    const { rows } = await superuserPool().query(
      `SELECT p.snapshot_id,p.run_id,c.terms->'candidate'->>'revisionHash' AS hash
      FROM application_publications p JOIN application_publication_contracts c USING(tenant_id,contract_id)
      JOIN application_run_outputs o USING(tenant_id,output_id) WHERE p.tenant_id=$1`,
      [tenantId]
    );
    expect(rows).toEqual([
      { snapshot_id: snap.snapshotId, run_id: runId, hash: expect.stringMatching(/^[0-9a-f]{64}$/) }
    ]);
    await superuserPool().query("UPDATE dataset_snapshots SET storage_released_at=now() WHERE tenant_id=$1", [
      tenantId
    ]);
    expect(await read(id)).toEqual(result);
    const audit = await superuserPool().query(
      "SELECT event_type,payload FROM audit_events WHERE tenant_id=$1 AND event_type LIKE 'application.publication_%'",
      [tenantId]
    );
    expect(JSON.stringify(audit.rows)).not.toContain("120000");
    expect(audit.rows.map((r) => r.event_type)).toContain("application.publication_read");
  });

  test("queue binding, concurrent replay, wrong inputs, invalid row count, zero and mandate revocation", async () => {
    const { applications, approve, sarah, enqueue, claim, history, request, read, alex, tenantId, applicationId } =
      await setup();
    const internal = await enqueue();
    await approve(sarah);
    expect((await applications.publishAttemptOutput(await claim(internal))).published).toBe(true);
    await request(sarah, history, 404);
    const input = await claim();
    const replay = await Promise.all([1, 2].map(() => applications.publishAttemptOutput(input)));
    expect(replay.filter((r) => r.published)).toHaveLength(1);
    const first = await request(sarah, history, 200);
    expect(first).toHaveLength(1);
    const bad = await claim();
    expect((await applications.publishAttemptOutput({ ...bad, inputSnapshotIds: { sales: "other" } })).published).toBe(
      false
    );
    expect((await applications.publishAttemptOutput({ ...(await claim()), totalRowCount: 2 })).published).toBe(false);
    expect(await request(sarah, history, 200)).toEqual(first);
    expect(
      (
        await applications.publishAttemptOutput({
          ...(await claim()),
          previewRows: [{ ...input.previewRows[0], booked: 0 }]
        })
      ).published
    ).toBe(true);
    const [zero] = await request(sarah, history, 200);
    expect(zero.fields[2].value).toBe(0);
    const running = await claim();
    await applications.revokeMandate(tenantId, applicationId, alex);
    expect((await applications.publishAttemptOutput(running)).published).toBe(false);
    expect((await applications.publishAttemptOutput(input)).published).toBe(false);
    expect(await read(first[0].publicationId)).toEqual(first[0]);
    expect(await request(sarah, "/reports/" + applicationId, 200)).toMatchObject({
      timing: { state: "paused", nextUpdateAt: null }
    });
    expect(await request(sarah, history, 200)).toHaveLength(2);
  });

  test("a pending change preserves scope, a signed change fences active work and cannot regrant history", async () => {
    const { applications, approve, propose, sarah, member, publish, claim, read, history, request } = await setup();
    const other = await member();
    await approve(sarah);
    const sign = await propose(other);
    expect((await publish()).published).toBe(true);
    const [result] = await request(sarah, history, 200);
    await read(result.publicationId, other, 404);
    const running = await claim();
    await sign();
    await read(result.publicationId, sarah, 404);
    expect((await applications.publishAttemptOutput(running)).published).toBe(false);
    await request(other, history, 404);
    await publish();
    const [second] = await request(other, history, 200);
    await approve(other, sarah);
    await read(result.publicationId, sarah, 404);
    await read(second.publicationId, sarah, 404);
    await publish();
    expect(await request(sarah, history, 200)).toHaveLength(1);
    expect(await request(other, history, 200)).toHaveLength(2);
  });

  test("a scheduled run keeps its reviewed mandate after the author loses access", async () => {
    const {
      applications,
      approve,
      claim,
      datasets,
      datasetId,
      csvText,
      tenantId,
      applicationId,
      alex,
      priya,
      sarah,
      history,
      request
    } = await setup();
    await approve(sarah);
    await datasets.deleteDatasetGrant(tenantId, datasetId, priya.userId, alex);
    const db = superuserPool();
    await db.query("UPDATE accounts SET status='disabled' WHERE tenant_id=$1 AND user_id=$2", [tenantId, priya.userId]);
    await db.query(
      "UPDATE applications SET next_run_at=now()-interval '1 minute' WHERE tenant_id=$1 AND application_id=$2",
      [tenantId, applicationId]
    );
    const fresh = await datasets.uploadCsvSnapshot(tenantId, datasetId, Buffer.from(csvText), {
      uploadedByUserId: alex.userId
    });
    const scheduled = await applications.enqueueDueScheduledRun(tenantId, applicationId);
    expect(scheduled).toMatchObject({ triggerKind: "schedule", initiatedByUserId: null });
    const result = await applications.publishAttemptOutput({
      ...(await claim(scheduled!)),
      sourceSnapshotAt: new Date(fresh.sourceSnapshotAt),
      inputSnapshotIds: { sales: fresh.snapshotId }
    });
    expect(result.published).toBe(true);
    expect(await request(sarah, history, 200)).toHaveLength(1);
  });

  test("a release switch and a lost reviewer grant each fence a running publication", async () => {
    const {
      applications,
      approve,
      claim,
      tenantId,
      applicationId,
      releaseId,
      datasets,
      datasetId,
      alex,
      david,
      sarah,
      history,
      request,
      publish
    } = await setup();
    await approve(sarah);
    const first = await claim();
    const db = superuserPool();
    for (const active of [null, releaseId]) {
      await db.query("UPDATE applications SET active_release_id=$3 WHERE tenant_id=$1 AND application_id=$2", [
        tenantId,
        applicationId,
        active
      ]);
    }
    expect((await applications.publishAttemptOutput(first)).published).toBe(false);
    await approve(sarah);
    const second = await claim();
    await datasets.deleteDatasetGrant(tenantId, datasetId, david.userId, alex);
    expect(await applications.publishAttemptOutput(second)).toMatchObject({
      published: false,
      reason: "publication_review_required"
    });
    // An already approved release can still run internally.
    expect((await publish()).published).toBe(true);
    await request(sarah, history, 404);
  });

  test("a removed reader cannot reopen history after joining again", async () => {
    const { tenantId, approve, publish, sarah, history, request, read } = await setup();
    await approve(sarah);
    await publish();
    const [first] = await request(sarah, history, 200);
    await superuserPool().query("DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2", [
      tenantId,
      sarah.userId
    ]);
    await read(first.publicationId, sarah, 403);
    await seedMembership(tenantId, sarah.userId);
    await read(first.publicationId, sarah, 404);
  });

  test("disable and re-enable does not restore a grant, and a lease loss cannot deliver", async () => {
    const { applications, approve, sarah, tenantId, claim, publish, history, request, read } = await setup();
    await approve(sarah);
    await publish();
    const [first] = await request(sarah, history, 200);
    const running = await claim();
    await superuserPool().query(
      "UPDATE application_run_attempts SET lease_expires_at=now() WHERE tenant_id=$1 AND attempt_id=$2",
      [tenantId, running.attemptId]
    );
    expect((await applications.publishAttemptOutput(running)).reason).toBe("attempt_lease_expired");
    expect(await request(sarah, history, 200)).toHaveLength(1);
    for (const status of ["disabled", "active"]) {
      await superuserPool().query("UPDATE accounts SET status=$3 WHERE tenant_id=$1 AND user_id=$2", [
        tenantId,
        sarah.userId,
        status
      ]);
      await read(first.publicationId, sarah, status === "disabled" ? 403 : 404);
    }
  });

  test("the source owner reviews impact, withdraws one result, then stops all source history and in-flight delivery", async () => {
    const {
      applications,
      approve,
      sarah,
      lea,
      tenantId,
      publish,
      history,
      read,
      request,
      withdrawals,
      claim,
      preview,
      upload,
      applicationId
    } = await setup();
    await approve(sarah);
    await publish();
    const source = { kind: "source" };
    const path = withdrawals + "/preview";
    await request(sarah, path, 404, source);
    const stale = await request(lea, path, 200, source);
    await publish();
    const reason = "Unsafe disclosure";
    await request(lea, withdrawals, 409, { scope: source, impactHash: stale.impactHash, reason });
    const [latest, first] = await request(sarah, history, 200);
    const scope = { kind: "publication", publicationId: first.publicationId };
    const one = await request(lea, path, 200, scope);
    expect(one.publications).toMatchObject([
      { publicationId: first.publicationId, outputId: expect.any(String), readerIds: [sarah.userId] }
    ]);
    await request(lea, withdrawals, 204, { scope, impactHash: one.impactHash, reason });
    await read(first.publicationId, sarah, 404);
    expect(await request(sarah, history, 200)).toEqual([latest]);
    const running = await claim();
    const all = await request(lea, path, 200, source);
    expect(all).toMatchObject({
      throughVersion: 1,
      externalCopiesRecallable: false,
      affectedReports: [{ applicationId, latestRevision: 1, approvedRevision: 1 }]
    });
    await request(lea, withdrawals, 204, { scope: source, impactHash: all.impactHash, reason });
    expect((await applications.publishAttemptOutput(running)).published).toBe(false);
    expect((await preview()).status).toBe("stale");
    await read(latest.publicationId, sarah, 404);
    await request(sarah, history, 404);
    await approve(sarah);
    expect((await publish()).published).toBe(false);
    const currentPath = "/reports/" + applicationId;
    expect(await request(sarah, currentPath, 200)).toMatchObject({ status: "empty", timing: { state: "failed" } });
    expect(await request(sarah, "/reports", 200)).toMatchObject([{ latest: null, timing: { state: "failed" } }]);
    expect(await request(sarah, currentPath + "/periods/" + latest.publicationId, 200)).toEqual({
      status: "withdrawn"
    });
    const earlier = new Date("2026-12-07T08:00:00Z");
    const fresh = await upload(earlier);
    expect(
      (
        await applications.publishAttemptOutput({
          ...(await claim()),
          sourceSnapshotAt: earlier,
          inputSnapshotIds: { sales: fresh.snapshotId }
        })
      ).published
    ).toBe(true);
    expect(await request(sarah, history, 200)).toHaveLength(1);
    await read(latest.publicationId, sarah, 404);
    const records = await superuserPool().query(
      "SELECT impact,reason FROM application_publication_withdrawals WHERE tenant_id=$1 ORDER BY withdrawn_at",
      [tenantId]
    );
    expect(records.rows).toEqual([
      { impact: one, reason },
      { impact: all, reason }
    ]);
  });
});
