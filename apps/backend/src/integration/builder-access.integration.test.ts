import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import multipart from "@fastify/multipart";
import Fastify from "fastify";
import { permits, type ApplicationRecord, type DatasetRecord, type TeamChange } from "@cogniplane/shared-types";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { withTenantScope } from "../lib/db.js";
import { ApplicationTriggerStore } from "../services/applications/application-trigger-store.js";
import { departure } from "../services/departure.js";
import { TeamError, TeamStore } from "../services/team-store.js";
import { registerTeamRoutes } from "../routes/teams.js";
import { registerApplicationRoutes } from "../routes/applications.js";
import { LocalArtifactStorage } from "../services/artifacts/artifact-storage.js";
import { ApplicationStore } from "../services/applications/application-store.js";
import { DatasetStore } from "../services/applications/dataset-store.js";
import { devDataRoutes } from "../test-helpers/data-routes.js";
import { createTestConfig } from "../test-helpers/test-config.js";
import { adminDatabaseUrl, appPool, superuserPool } from "./support/database.js";
import { seedMembership, seedTenant, seedUser } from "./support/fixtures.js";

async function setup() {
  const tenantId = await seedTenant();
  const member = async (role: "owner" | "admin" | "member" = "member") => {
    const userId = await seedUser();
    await seedMembership(tenantId, userId, role);
    return { userId, role, tenantId, session: { familyId: "test", securityVersion: 0 } };
  };
  const alex = await member("owner");
  const priya = await member();
  const sarah = await member();
  const noor = await member();
  const dir = await mkdtemp(path.join(os.tmpdir(), "builder-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const storage = new LocalArtifactStorage(dir);
  const datasets = new DatasetStore(appPool(), storage);
  const applications = new ApplicationStore(appPool());
  const app = Fastify();
  await app.register(multipart);
  let actor = alex;
  app.addHook("onRequest", async (request) => {
    request.auth = actor as never;
  });
  registerTeamRoutes(app, new TeamStore(appPool()), async () => true);
  await registerApplicationRoutes(app, {
    db: appPool(),
    datasets,
    applications,
    dataRoutes: devDataRoutes(),
    config: createTestConfig()
  });
  onTestFinished(() => app.close());
  const request = async (who: typeof alex, url: string, status: number, payload?: object) => {
    actor = who;
    const response = await app.inject({ method: payload ? "POST" : "GET", url, payload });
    expect(response.statusCode, response.body).toBe(status);
    return response.body ? response.json() : null;
  };
  const { datasetId } = await request(alex, "/datasets", 201, { name: "Finance", sensitivity: "restricted" });
  const source = "/datasets/" + datasetId;
  const csv = {
    csvText:
      "transaction_id,state,amount\nAC-01,Booked,60000\nAC-02,Booked,45000\nAC-03,Booked,15000\nAC-04,Pending,9000\n"
  };
  const grant = (who: typeof alex, flags = {}) =>
    request(alex, source + "/grants", 200, { userId: who.userId, role: "reader", ...flags });
  const create = {
    slug: "weekly-booked-revenue",
    name: "Weekly booked revenue",
    builderDatasetId: datasetId,
    scheduleCron: "0 9 * * 1"
  };
  return {
    alex,
    priya,
    sarah,
    noor,
    tenantId,
    storage,
    datasets,
    applications,
    request,
    source,
    csv,
    datasetId,
    grant,
    create,
    member
  };
}

describe.skipIf(!adminDatabaseUrl())("scoped CSV authoring and maintenance", () => {
  test("team managers can request an addition without inheriting access or changing a named audience", async () => {
    const { alex, priya, sarah, noor, request, grant, source, create, csv, tenantId } = await setup();
    const apply = async (actor: typeof alex, change: object) => {
      const preview = await request(actor, "/teams/preview", 200, change);
      return request(actor, "/teams/changes", 200, { change, version: preview.version });
    };
    await grant(priya, { allowPresets: true });
    await apply(alex, { kind: "create", name: "Finance", preset: "builder" });
    const teamId = (await request(alex, "/teams", 200)).teams[0].teamId;
    const add = { kind: "roster", duty: "member", action: "add", teamId, userId: priya.userId };
    await request(sarah, "/teams/preview", 403, add);
    await apply(alex, { ...add, duty: "manager", userId: noor.userId });
    await apply(alex, { ...add, duty: "manager", userId: sarah.userId });
    expect((await request(noor, "/teams", 200)).mine).toEqual([]);
    expect((await request(noor, "/datasets", 200)).datasets).toEqual([]);
    await request(noor, "/teams/preview", 403, { ...add, duty: "manager" });
    const proposed = await apply(noor, add);
    expect(proposed.pending).toBe(true);
    expect(JSON.stringify(proposed)).not.toContain(create.builderDatasetId);
    expect(proposed.resources[0].name).toBeNull();
    expect((await request(priya, "/teams", 200)).mine[0].pending).toBe(true);
    expect((await request(priya, "/teams", 200)).people).toEqual([]);
    await request(priya, "/applications", 403, create);
    const approve = { ...add, action: "approve" };
    await request(sarah, "/teams/preview", 403, approve);
    const before = await request(alex, "/teams/preview", 200, approve);
    expect(before.resources[0]).toMatchObject({ name: "Finance", gained: ["create_application"] });
    await grant(priya);
    await request(alex, "/teams/changes", 409, { change: approve, version: before.version });
    await apply(alex, approve);
    await request(priya, "/applications", 403, create);
    await grant(priya, { allowPresets: true });
    const ds = (await request(priya, "/datasets", 200)).datasets[0];
    expect(ds.access.decisions).toContainEqual({ action: "create_application", via: "preset" });
    await request(priya, source + "/snapshots/csv", 403, csv);
    const app = await request(priya, "/applications", 201, create);
    const url = "/applications/" + app.applicationId;
    const access = async () => (await request(priya, url, 200)).application.access;
    expect(permits(await access(), "draft")).toBe(true);
    expect(permits(await access(), "submit")).toBe(false);
    const remove = { ...add, action: "remove" };
    const preview = await request(noor, "/teams/preview", 200, remove);
    expect(preview.resources[1].lost).toEqual(["draft"]);
    expect(preview.resources[1].retained).toContain("run");
    await apply(alex, { ...remove, duty: "manager", userId: noor.userId });
    await request(noor, "/teams/changes", 403, { change: remove, version: preview.version });
    await apply(sarah, remove);
    expect(permits(await access(), "draft")).toBe(false);
    await request(priya, "/applications", 403, create);
    const events = await superuserPool().query(
      "SELECT payload FROM audit_events WHERE tenant_id=$1 AND event_type='tenant.team_changed'",
      [tenantId]
    );
    expect(events.rows).toHaveLength(7);
    expect(JSON.stringify(events.rows)).not.toContain("Finance");
  });

  test("overlapping teams and personal presets add to direct CSV exceptions and leave together on archive", async () => {
    const { alex, priya, request, grant, source, csv, tenantId } = await setup();
    const apply = async (change: object) => {
      const { version } = await request(alex, "/teams/preview", 200, change);
      return request(alex, "/teams/changes", 200, { change, version });
    };
    const personal = { kind: "personal", preset: "contributor", action: "add", userId: priya.userId };
    await apply(personal);
    await grant(priya, { canBuild: true });
    await request(priya, source + "/snapshots/csv", 403, csv);
    await grant(priya, { allowPresets: true, canBuild: true });
    await request(priya, source + "/snapshots/csv", 201, csv);
    for (const name of ["Sales", "Europe"]) await apply({ kind: "create", name, preset: "contributor" });
    const { teams } = await request(alex, "/teams", 200);
    const add: TeamChange = {
      kind: "roster",
      action: "add",
      duty: "member",
      userId: priya.userId,
      teamId: teams[0].teamId
    };
    const store = new TeamStore(appPool());
    const { version } = await store.preview(tenantId, alex, add);
    const competing = await Promise.all(
      [1, 2].map(async () => {
        try {
          await store.commit(tenantId, alex, add, version);
          return 200;
        } catch (error) {
          if (error instanceof TeamError) return error.status;
          throw error;
        }
      })
    );
    expect(competing.sort()).toEqual([200, 409]);
    await apply({ ...add, teamId: teams[1].teamId });
    expect((await apply({ ...personal, action: "remove" })).retainedBy.sort()).toEqual(["Europe", "Sales"]);
    const removal = await apply({ ...add, action: "remove" });
    expect(removal.resources[0].retained).toEqual(["upload_csv", "create_application"]);
    expect(removal.resources[0].lost).toEqual([]);
    await request(priya, source + "/snapshots/csv", 201, csv);
    const last = await apply({ ...add, action: "remove", teamId: teams[1].teamId });
    expect(last.resources[0].lost).toEqual(["upload_csv"]);
    await request(priya, source + "/snapshots/csv", 403, csv);
    const archive = () => withTenantScope(appPool(), tenantId, (client) => departure(client, tenantId, priya.userId));
    const original = await archive();
    await apply(add);
    expect((await archive())?.revision).not.toBe(original?.revision);
    await apply(personal);
    expect((await archive())?.teamAssignments).toEqual(["Europe · member", "Personal · contributor"]);
    await superuserPool().query("DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2", [
      tenantId,
      priya.userId
    ]);
    await seedMembership(tenantId, priya.userId);
    expect((await request(priya, "/teams", 200)).mine).toEqual([]);
    await request(priya, source + "/snapshots/csv", 403, csv);
  });

  test("before a draft, manager operations require the Builder source grant", async () => {
    const { tenantId, alex, priya, grant, request, create, applications, datasetId, member } = await setup();
    await grant(priya, { canBuild: true });
    const { applicationId } = await request(priya, "/applications", 201, create);
    const admin = await member("admin");
    const { userId } = admin;
    const input = {
      name: "Total",
      referenceTime: "2026-12-07T09:00:00Z",
      timezone: "UTC",
      expectedColumns: [{ name: "total", type: "number" as const }],
      expectedRows: [{ total: 1 }],
      fixtureInputs: [{ alias: "sales", format: "csv" as const, csvText: "amount\n1\n" }]
    };
    await request(admin, "/applications/" + applicationId + "/test-cases", 403, input);
    await expect(
      applications.createTestCase(
        tenantId,
        applicationId,
        { ...input, referenceTime: new Date(input.referenceTime) },
        userId,
        admin
      )
    ).rejects.toMatchObject({ statusCode: 403 });
    const triggers = new ApplicationTriggerStore(appPool(), { applications, secret: "test".repeat(10) });
    await expect(
      triggers.createTrigger(tenantId, applicationId, { kind: "webhook", name: "Orders" }, admin)
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      triggers.createTrigger(tenantId, applicationId, { kind: "dataset_refresh", name: "Orders", datasetId }, alex)
    ).rejects.toMatchObject({ code: "dataset_not_an_input" });
    await grant(admin);
    await request(admin, "/applications/" + applicationId, 200);
    const audit = await withTenantScope(appPool(), tenantId, (client) =>
      client.query(
        `SELECT payload FROM audit_events
         WHERE tenant_id = $1 AND user_id = $2 AND event_type = 'application.restricted_dataset_accessed'
           AND payload->>'action' = 'application_detail'`,
        [tenantId, userId]
      )
    );
    expect(audit.rows).toEqual([{ payload: { action: "application_detail", applicationId, datasetIds: [datasetId] } }]);
    await request(admin, "/applications/" + applicationId + "/test-cases", 201, input);
  });

  test("the same source decisions protect HTTP authoring, drafts, submission and manual execution", async () => {
    const { request, alex, priya, sarah, noor, source, grant, datasetId, csv, create } = await setup();
    await grant(priya, { canBuild: true });
    await grant(sarah);
    await request(sarah, source + "/snapshots/csv", 403, csv);
    await request(priya, source + "/snapshots/csv", 403, csv);
    await request(sarah, "/applications", 403, create);
    await request(priya, "/applications", 403, { slug: "unscoped", name: "Unscoped" });
    await request(priya, "/applications/from-session", 403, {});
    await request(priya, "/applications/pilot-seed", 403, {});
    await request(priya, source + "/grants", 403, { userId: noor.userId, role: "data_owner" });
    await request(priya, source + "/grant-candidates", 403);
    expect((await request(alex, source + "/grant-candidates", 200)).members).toHaveLength(4);
    await grant(priya, { canBuild: true, canUpload: true });
    const ds: DatasetRecord = (await request(priya, "/datasets", 200)).datasets[0];
    expect(permits(ds.access, "create_application")).toBe(true);
    expect(permits(ds.access, "upload_csv")).toBe(true);
    expect(permits(ds.access, "manage_grants")).toBe(false);
    await request(priya, source + "/snapshots/csv", 201, csv);
    const app: ApplicationRecord = await request(priya, "/applications", 201, create);
    expect(app.maintainerUserId).toBe(priya.userId);
    const url = "/applications/" + app.applicationId;
    const other = await request(alex, "/datasets", 201, { name: "Other" });
    const draft = {
      sqlQuery: "SELECT SUM(amount) AS booked FROM sales WHERE state = 'Booked' ORDER BY booked",
      manifest: {
        inputs: [{ alias: "sales", datasetId, requiredColumns: ["amount", "state"] }],
        outputColumns: [{ name: "booked", type: "number" }],
        limits: {},
        executor: "e2b_duckdb"
      }
    };
    await request(priya, url + "/releases", 403, {
      ...draft,
      manifest: { ...draft.manifest, executor: "local_duckdb" }
    });
    await request(priya, url + "/releases", 403, {
      ...draft,
      manifest: { ...draft.manifest, inputs: [{ ...draft.manifest.inputs[0], datasetId: other.datasetId }] }
    });
    await request(priya, "/applications", 403, { ...create, builderDatasetId: other.datasetId });
    await request(sarah, url + "/releases", 403, draft);
    const release = await request(priya, url + "/releases", 201, draft);
    const submit = url + "/releases/" + release.releaseId + "/submit";
    await request(priya, submit, 403, {});
    await grant(priya, { canBuild: true, canSubmit: true });
    const detail = await request(priya, url, 200);
    expect(detail.releases[0].sqlQuery).toBe(draft.sqlQuery);
    expect(permits(detail.application.access, "submit")).toBe(true);
    await request(priya, submit, 200, {});
    await request(priya, url + "/releases/" + release.releaseId + "/approve", 403, {
      expectedRevisionHash: release.revisionHash
    });
    expect((await request(sarah, "/applications", 200)).applications).toEqual([]);
    await request(sarah, url, 404);
    await request(sarah, url + "/runs", 403, {});
    await grant(priya);
    await request(priya, url + "/releases", 403, draft);
    expect((await request(priya, url, 200)).releases).toEqual([]);
  });

  test("only the named successor can accept current responsibility and retry without acquiring upload rights", async () => {
    const { request, alex, priya, sarah, noor, source, grant, csv, create, datasetId, tenantId, applications } =
      await setup();
    await grant(priya, { canBuild: true });
    const app = await request(priya, "/applications", 201, create);
    const url = "/applications/" + app.applicationId;
    const maintenance = url + "/maintenance";
    const version = async () => (await request(alex, url, 200)).application.responsibilityVersion;
    const offer = async () => ({ action: "offer", userId: noor.userId, version: await version() });
    await request(priya, maintenance, 403, await offer());
    await request(alex, maintenance, 409, await offer());
    await grant(noor);
    const initial = await offer();
    await request(alex, maintenance, 204, initial);
    await request(alex, maintenance, 409, initial);
    const accept = { action: "accept", version: await version() };
    await request(sarah, maintenance, 403, accept);
    await request(noor, url, 404);
    expect(permits((await request(noor, "/applications", 200)).applications[0].access, "accept")).toBe(true);
    await superuserPool().query("UPDATE applications SET schedule_cron='0 8 * * 1' WHERE tenant_id=$1", [tenantId]);
    await request(alex, maintenance, 204, await offer());
    await request(noor, maintenance, 409, accept);
    await request(alex, maintenance, 204, { action: "cancel", version: await version() });
    await request(alex, maintenance, 204, await offer());
    const current = { action: "accept", version: await version() };
    await superuserPool().query("DELETE FROM dataset_access_grants WHERE tenant_id=$1 AND user_id=$2", [
      tenantId,
      noor.userId
    ]);
    await request(noor, maintenance, 409, current);
    expect((await request(alex, "/applications", 200)).applications[0]).toMatchObject({
      offeredTo: noor.userId, offerBlocked: true
    });
    expect((await request(noor, "/applications", 200)).applications).toEqual([]);
    await request(alex, maintenance, 204, { action: "cancel", version: current.version });
    await grant(noor);
    await request(noor, maintenance, 403, current);
    await request(alex, maintenance, 204, await offer());
    current.version = await version();
    await request(noor, maintenance, 204, current);
    await request(noor, maintenance, 403, current);
    const updated = (await request(noor, url, 200)).application;
    expect(updated).toMatchObject({
      maintainerUserId: noor.userId,
      createdByUserId: priya.userId,
      mandateVersion: app.mandateVersion
    });
    expect(permits(updated.access, "draft")).toBe(false);
    await request(noor, source + "/snapshots/csv", 403, csv);
    await grant(noor, { canUpload: true });
    await request(noor, source + "/snapshots/csv", 201, csv);
    await superuserPool().query(
      `INSERT INTO application_releases(tenant_id,application_id,release_id,version,status,revision_hash,
      mandate_version,sql_query,manifest_json,engine_version,template_version)
      VALUES ($1,$2,'approved',1,'approved','hash',1,'select 1',$3,'1','1')`,
      [tenantId, app.applicationId, { inputs: [{ datasetId, alias: "sales" }], executor: "e2b_duckdb" }]
    );
    await superuserPool().query("UPDATE applications SET active_release_id='approved' WHERE tenant_id=$1", [tenantId]);
    await request(priya, url + "/runs", 403, {});
    await request(noor, url + "/runs", 403, { timezone: "UTC" });
    const run = await request(noor, url + "/runs", 202, {});
    await grant(sarah);
    await request(sarah, url + "/runs/" + run.runId + "/events", 404);
    await request(noor, url + "/runs/" + run.runId + "/events", 200);
    const audit = await superuserPool().query(
      "SELECT event_type, user_id FROM audit_events WHERE tenant_id=$1 AND event_type LIKE 'application.maintenance_%'",
      [tenantId]
    );
    expect(audit.rows).toEqual(
      expect.arrayContaining([
        { event_type: "application.maintenance_offered", user_id: alex.userId },
        { event_type: "application.maintenance_cancelled", user_id: alex.userId },
        { event_type: "application.maintenance_accepted", user_id: noor.userId }
      ])
    );
    await expect(
      applications.enqueueRun(tenantId, app.applicationId, {
        triggerKind: "manual",
        humanPresence: true,
        initiatedByUserId: sarah.userId,
        viewer: sarah
      })
    ).rejects.toMatchObject({ code: "forbidden" });
    await superuserPool().query("DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2", [
      tenantId,
      priya.userId
    ]);
    await seedMembership(tenantId, priya.userId);
    await grant(priya, { canBuild: true });
    await request(priya, url, 404);
  });

  test("a new application requires source access at archive and current accounts at handover", async () => {
    const { alex, priya, noor, sarah, grant, tenantId, request, create } = await setup();
    await grant(priya, { canBuild: true });
    await request({ ...priya, session: { ...priya.session, securityVersion: 42 } }, "/applications", 403, create);
    const app = await request(priya, "/applications", 201, create);
    const url = "/applications/" + app.applicationId;
    const db = superuserPool();
    await db.query("UPDATE tenant_memberships SET role='admin' WHERE tenant_id=$1 AND user_id=$2", [
      tenantId,
      sarah.userId
    ]);
    const preview = await withTenantScope(appPool(), tenantId, (client) => departure(client, tenantId, priya.userId));
    expect(preview?.resources.find((r) => r.id === app.applicationId)?.maintainers).toEqual([
      { userId: alex.userId, requiredTransfers: [] }
    ]);
    await grant(noor);
    await request(alex, url + "/maintenance", 204, {
      action: "offer",
      version: app.responsibilityVersion,
      userId: noor.userId
    });
    const version = (await request(alex, url, 200)).application.responsibilityVersion;
    await db.query("UPDATE accounts SET security_version=security_version+1 WHERE tenant_id=$1 AND user_id=$2", [
      tenantId,
      alex.userId
    ]);
    await request(noor, url + "/maintenance", 409, { action: "accept", version });
    expect((await request(priya, url, 200)).application.maintainerUserId).toBe(priya.userId);
  });

  test("loss of a grant during storage prevents publication and a different tenant cannot use it", async () => {
    const { tenantId, datasets, storage, grant, priya, alex, request, source, csv, datasetId, create } = await setup();
    await grant(priya, { canUpload: true, canBuild: true });
    const other = await seedTenant();
    const userId = await seedUser();
    await seedMembership(other, userId, "owner");
    await request({ ...alex, tenantId: other, userId }, "/applications", 403, create);
    const put = storage.put.bind(storage);
    vi.spyOn(storage, "put").mockImplementationOnce(async (input) => {
      const result = await put(input);
      await datasets.deleteDatasetGrant(tenantId, datasetId, priya.userId, alex.userId);
      return result;
    });
    await request(priya, source + "/snapshots/csv", 403, csv);
    expect((await datasets.getDataset(tenantId, datasetId))?.latestSnapshot).toBeNull();
  });
});
