import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, test, vi } from "vitest";

import { withTenantScope } from "../lib/db.js";
import { LocalArtifactStorage } from "../services/artifacts/artifact-storage.js";
import { E2bApplicationExecutor, type ApplicationExecutor } from "../services/applications/application-executor.js";
import { applicationCapacity } from "../services/applications/execution-capacity.js";
import { ApplicationPolicyGuard } from "../services/applications/application-policy.js";
import { ApplicationRunWorker } from "../services/applications/application-run-worker.js";
import { ApplicationDomainError, ApplicationStore } from "../services/applications/application-store.js";
import {
  APPLICATION_ENGINE_VERSION,
  buildPilotManifest,
  PILOT_METRIC_DEFINITION,
  PILOT_STALE_TICKETS_SQL,
  resolveExecutorTemplateVersion
} from "../services/applications/application-sql.js";
import { DatasetAccessDeniedError, DatasetStore, parseCsvRecords, validateInputCsvContent } from "../services/applications/dataset-store.js";
import { DatasetIngestionService } from "../services/applications/dataset-ingestion.js";
import { ProxyToolMetadataCache } from "../services/mcp/proxy-tool-metadata-cache.js";
import { removeTenantMember } from "../services/tenant-member-removal.js";
import { ApplicationAuthoringService } from "../services/applications/application-authoring.js";
import { ApplicationTestRunner } from "../services/applications/application-test-runner.js";
import { MessageStore } from "../services/message-store.js";
import { SessionStore } from "../services/session-store.js";
import { PolicyDecisionStore } from "../services/policy/policy-decision-store.js";
import { PolicyRuleStore } from "../services/policy/policy-rule-store.js";
import { TenantSettingsStore } from "../services/tenant-settings-store.js";
import { withSecurityChange } from "../services/auth/security-change.js";
import { createSilentLogger } from "../test-helpers/silent-logger.js";
import { IGNORE_SECURITY_CHANGE } from "../test-helpers/security-change.js";
import { adminDatabaseUrl, appPool, maintenancePool, superuserPool } from "./support/database.js";
import { seedAccount } from "./support/fixtures.js";

const tempDirs: string[] = [];

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const PILOT_COLUMNS = [
  { name: "ticket_id", type: "text" as const },
  { name: "title", type: "text" as const },
  { name: "status", type: "text" as const },
  { name: "assignee", type: "text" as const },
  { name: "updated_at", type: "timestamp" as const },
  { name: "hours_since_update", type: "integer" as const }
];

const PILOT_ROWS = [
  {
    ticket_id: "TCK-101",
    title: "Old bug",
    status: "open",
    assignee: "alice",
    updated_at: "2026-12-01T00:00:00Z",
    hours_since_update: 462
  }
];

async function seedTenantWithTwoOwners() {
  const tenantId = `app-int-${randomUUID()}`;
  const owner1 = `owner-1-${randomUUID()}`;
  const owner2 = `owner-2-${randomUUID()}`;
  await superuserPool().query(
    `INSERT INTO tenants (tenant_id, tenant_name, slug) VALUES ($1, 'App Integration Org', $1)`,
    [tenantId]
  );
  await superuserPool().query(`INSERT INTO users (user_id, email) VALUES ($1, $2), ($3, $4)`, [
    owner1,
    `${owner1}@example.test`,
    owner2,
    `${owner2}@example.test`
  ]);
  for (const userId of [owner1, owner2]) await seedAccount(tenantId, userId);
  await superuserPool().query(
    `INSERT INTO tenant_memberships (tenant_id, user_id, role, created_at, updated_at, role_granted_at)
     VALUES ($1, $2, 'owner', NOW() - INTERVAL '7 days', NOW() - INTERVAL '7 days', NOW() - INTERVAL '7 days'),
            ($1, $3, 'admin', NOW() - INTERVAL '7 days', NOW() - INTERVAL '7 days', NOW() - INTERVAL '7 days')`,
    [tenantId, owner1, owner2]
  );
  return { tenantId, owner1, owner2 };
}

describe.skipIf(!adminDatabaseUrl())("governed applications end-to-end PostgreSQL lifecycle", () => {
  test("a suspended data owner retains the grant but cannot block recovery or replace the last active owner", async () => {
    const { tenantId, owner1, owner2 } = await seedTenantWithTwoOwners();
    const dir = await mkdtemp(path.join(os.tmpdir(), "cogniplane-app-int-"));
    tempDirs.push(dir);
    const datasets = new DatasetStore(appPool(), new LocalArtifactStorage(dir));
    const { datasetId } = await datasets.createDataset(tenantId, { name: "Restricted", sensitivity: "restricted" }, owner2);
    await superuserPool().query("UPDATE accounts SET status='disabled' WHERE user_id=$1", [owner2]);
    const grant = (userId: string, role: "data_owner" | "reader") =>
      datasets.upsertDatasetGrant(tenantId, datasetId, { userId, role }, owner1);
    await expect(grant(owner2, "data_owner")).rejects.toThrow(/active member/);
    await expect(grant(owner1, "data_owner")).resolves.toMatchObject({role:"data_owner"});
    expect(await datasets.listDatasetGrants(tenantId, datasetId)).toHaveLength(2);
    await expect(grant(owner1, "reader")).rejects.toThrow(/last data_owner/);
    await expect(datasets.deleteDatasetGrant(tenantId, datasetId, owner1, owner1)).rejects.toThrow(/last data_owner/);
    await expect(datasets.deleteDatasetGrant(tenantId, datasetId, owner1, owner2)).rejects.toThrow(/active member/);
  });

  test("D-3 two-person approval, worker execution, fencing, and mandate revocation", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cogniplane-app-int-"));
    tempDirs.push(dir);
    const storage = new LocalArtifactStorage(dir);
    const datasets = new DatasetStore(appPool(), storage);
    const templateVersion = resolveExecutorTemplateVersion("tpl-v1");
    const applications = new ApplicationStore(appPool(), {
      engineVersion: APPLICATION_ENGINE_VERSION,
      templateVersion
    });
    const policyGuard = new ApplicationPolicyGuard({
      rules: new PolicyRuleStore(appPool()),
      decisions: new PolicyDecisionStore(appPool()),
      tenantSettings: new TenantSettingsStore(appPool())
    });

    const { tenantId, owner1, owner2 } = await seedTenantWithTwoOwners();

    const ds = await datasets.createDataset(tenantId, { name: "Pilot Tickets" }, owner1);
    await datasets.uploadCsvSnapshot(
      tenantId,
      ds.datasetId,
      Buffer.from("ticket_id,title,status,assignee,updated_at\nTCK-101,Old bug,open,alice,2026-12-01T00:00:00Z\n"),
      { sourceSnapshotAt: new Date("2026-12-20T06:00:00Z"), uploadedByUserId: owner1 }
    );

    const app = await applications.createApplication(
      tenantId,
      { slug: "stale-open-tickets-168h", name: "Stale Open Tickets (168h)" },
      owner1
    );
    const draft = await applications.createDraftRelease(
      tenantId,
      app.applicationId,
      {
        sqlQuery: PILOT_STALE_TICKETS_SQL,
        manifest: buildPilotManifest(ds.datasetId),
        metricDefinition: PILOT_METRIC_DEFINITION
      },
      owner1
    );
    await applications.submitReleaseForApproval(tenantId, app.applicationId, draft.releaseId, owner1);

    // A change of the membership row that keeps the role does not restart the cooling-off time (H3).
    await superuserPool().query(
      `UPDATE tenant_memberships SET updated_at = NOW() WHERE tenant_id = $1 AND user_id = $2`,
      [tenantId, owner2]
    );

    // Wrong expected digest is rejected (H4).
    await expect(
      applications.approveRelease(
        tenantId,
        app.applicationId,
        draft.releaseId,
        {
          userId: owner2,
          role: "admin",
          coolingOffMs: 86_400_000,
          verifyStepUp: async () => false
        },
        { expectedRevisionHash: "0".repeat(64) }
      )
    ).rejects.toMatchObject({ code: "revision_hash_mismatch" });

    // Self-approval by author is rejected when another manager exists.
    await expect(
      applications.approveRelease(
        tenantId,
        app.applicationId,
        draft.releaseId,
        {
          userId: owner1,
          role: "owner",
          coolingOffMs: 86_400_000,
          verifyStepUp: async () => false
        },
        { expectedRevisionHash: draft.revisionHash }
      )
    ).rejects.toMatchObject({ code: "self_approval_forbidden" });

    // The second eligible admin approves with the pinned revisionHash. Two managers need no step-up.
    const approved = await applications.approveRelease(
      tenantId,
      app.applicationId,
      draft.releaseId,
      {
        userId: owner2,
        role: "admin",
        coolingOffMs: 86_400_000,
        verifyStepUp: async () => false
      },
      { expectedRevisionHash: draft.revisionHash }
    );
    expect(approved.status).toBe("approved");

    const fakeExecutor: ApplicationExecutor = {
      engineVersion: APPLICATION_ENGINE_VERSION,
      templateVersion,
      executeDuckDb: vi.fn().mockImplementation(async (input) => {
        await input.onSandboxCreated?.("sbx-int-1");
        return {
          sandboxId: "sbx-int-1",
          columns: PILOT_COLUMNS,
          rows: PILOT_ROWS,
          totalRowCount: 1,
          executorStartMs: 120,
          executorDurationMs: 45,
          inputBytes: input.inputs[0]?.bytes.byteLength ?? 0,
          outputBytes: 128,
          estimatedCostMicrousd: 3
        };
      })
    };

    let healthy = false;
    const worker = new ApplicationRunWorker({
      executors: ["e2b_duckdb"],
      healthyExecutors: async () => healthy ? ["e2b_duckdb"] : [],
      db: appPool(),
      maintenanceDb: maintenancePool(),
      applications,
      datasets,
      executor: fakeExecutor,
      policyGuard,
      logger: createSilentLogger()
    });

    const olderRun = await applications.enqueueRun(tenantId, app.applicationId, {
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: owner1,
      referenceTime: new Date("2026-12-20T06:00:00Z")
    });
    const newerRun = await applications.enqueueRun(tenantId, app.applicationId, {
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: owner1,
      referenceTime: new Date("2026-12-20T07:00:00Z")
    });

    const otherTemplate = new ApplicationRunWorker({
      db: appPool(), maintenanceDb: maintenancePool(), applications, datasets, executors: ["e2b_duckdb"],
      executor: { ...fakeExecutor, templateVersion: "other" }, policyGuard, logger: createSilentLogger()
    });
    expect((await otherTemplate.tick()).processed).toBe(0);
    const incompatible = new ApplicationStore(appPool(), {
      templateVersion: "other", capacity: { configured: ["e2b_duckdb"], available: async () => ["e2b_duckdb"] }
    });
    await expect(incompatible.enqueueRun(tenantId, app.applicationId, {
      triggerKind: "manual", humanPresence: true, initiatedByUserId: owner1
    })).rejects.toMatchObject({ code: "executor_not_configured" });

    // A local-only worker cannot take a queued E2B release or spend its budget.
    const localWorker = new ApplicationRunWorker({
      db: appPool(), maintenanceDb: maintenancePool(), applications, datasets,
      executor: fakeExecutor, executors: ["local_duckdb"], policyGuard, logger: createSilentLogger()
    });
    expect((await localWorker.tick()).processed).toBe(0);
    expect(fakeExecutor.executeDuckDb).not.toHaveBeenCalled();

    // A provider outage must not claim queued work or consume a retry.
    expect((await worker.tick()).processed).toBe(0);
    expect(await applications.getRun(tenantId, app.applicationId, newerRun.runId))
      .toMatchObject({ status: "queued", attemptCount: 0 });
    healthy = true;

    // The template is readable but the provider refuses the first sandbox.
    const capacity = applicationCapacity({
      E2B_API_KEY: "fixture-key", E2B_TEMPLATE_ID: "tpl-v1",
      APPLICATION_LOCAL_EXECUTOR_ENABLED: false, APPLICATION_WORKER_ENABLED: true
    }, null, { probe: async () => true });
    const create = vi.fn().mockRejectedValue(new Error("private provider failure"));
    const outageWorker = new ApplicationRunWorker({
      db: appPool(), maintenanceDb: maintenancePool(), applications, datasets, policyGuard,
      executors: capacity.configured, healthyExecutors: capacity.healthy, logger: createSilentLogger(),
      executor: new E2bApplicationExecutor({
        apiKey: "fixture-key", templateId: "tpl-v1", onUnavailable: capacity.markE2bUnavailable,
        sandboxTimeoutMs: 60_000, networkConfirmTimeoutMs: 5000, networkRequestTimeoutMs: 5000, maxReadBytes: 1024,
        sandboxClass: { create, connect: vi.fn(), getInfo: vi.fn(), kill: vi.fn() }
      })
    });
    expect((await outageWorker.tick()).processed).toBe(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(await capacity.available()).toEqual([]);
    for (const run of [olderRun, newerRun]) {
      expect(await applications.getRun(tenantId, app.applicationId, run.runId))
        .toMatchObject({ status: "queued", currentAttemptId: null, attemptCount: 0 });
    }
    const failed = await superuserPool().query(
      "SELECT error_code, reserved_ms, executor_duration_ms FROM application_run_attempts WHERE tenant_id=$1",
      [tenantId]
    );
    expect(failed.rows).toEqual([{ error_code: "executor_unavailable", reserved_ms: 0, executor_duration_ms: 0 }]);

    // Claim olderRun first, then let newerRun run & publish via worker before olderRun tries to publish.
    const olderClaim = await applications.claimRunAttempt(tenantId, olderRun.runId, "worker-stale", 60_000);
    expect(olderClaim).not.toBeNull();
    expect(olderClaim!.attempt.fencingToken).toBe(2);

    const tickRes = await worker.tick();
    expect(tickRes.processed).toBe(1);

    // Now olderClaim tries to publish late: it MUST be fenced and leave newerRun as current!
    const latePublish = await applications.publishAttemptOutput({
      tenantId,
      runId: olderRun.runId,
      attemptId: olderClaim!.attempt.attemptId,
      fencingToken: olderClaim!.attempt.fencingToken,
      inputSnapshotIds: { tickets: "snap-old" },
      sourceSnapshotAt: new Date("2026-12-20T06:00:00Z"),
      columns: PILOT_COLUMNS,
      previewRows: [{ ...PILOT_ROWS[0]!, ticket_id: "STALE-OVERWRITE" }],
      totalRowCount: 1,
      executorStartMs: 10,
      executorDurationMs: 10,
      inputBytes: 10,
      outputBytes: 10,
      estimatedCostMicrousd: 1
    });
    expect(latePublish.published).toBe(false);
    expect(latePublish.reason).toBe("superseded_by_newer_run");

    const detail = await applications.getApplicationDetail(tenantId, app.applicationId);
    expect(detail?.currentOutput?.runId).toBe(newerRun.runId);
    expect(detail?.currentOutput?.previewRows).toEqual(PILOT_ROWS);
    expect(detail?.currentOutput?.outputStorageKey).toBeTruthy();

    // Losing capacity cannot publish or queue another run. Readers keep the last output.
    for (const configured of [[], ["e2b_duckdb"] as const]) {
      const unavailable = new ApplicationStore(appPool(), {
        templateVersion, capacity: { configured: [...configured], available: async () => [] }
      });
      await expect(unavailable.enqueueRun(tenantId, app.applicationId, {
        triggerKind: "manual", humanPresence: true, initiatedByUserId: owner1
      })).rejects.toMatchObject({
        statusCode: 503, code: configured.length ? "application_worker_unavailable" : "executor_not_configured"
      });
      const saved = await unavailable.getApplicationDetail(tenantId, app.applicationId);
      expect(saved?.currentOutput).toEqual(detail?.currentOutput);
      expect(saved?.recentRuns).toEqual(detail?.recentRuns);
    }

    const events = await applications.listRunEvents(tenantId, app.applicationId, newerRun.runId);
    expect(events?.map((e) => e.eventType)).toEqual([
      "run.queued",
      "attempt.claimed",
      "policy.checked",
      "sandbox.attached",
      "policy.checked",
      "run.published"
    ]);

    // Queue a fresh in-flight run with an attached sandbox, then revoke mandate (H2).
    const activeRun = await applications.enqueueRun(tenantId, app.applicationId, {
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: owner1,
      referenceTime: new Date("2026-12-20T08:00:00Z")
    });
    const activeClaim = await applications.claimRunAttempt(tenantId, activeRun.runId, "worker-live", 60_000);
    expect(await applications.attachAttemptSandbox(tenantId, activeClaim!.attempt.attemptId, "sbx-active-1", activeClaim!.attempt.fencingToken)).toBe(true);

    const revoked = await applications.revokeMandate(tenantId, app.applicationId, {
      userId: owner1,
      role: "owner",
      suspend: true
    });
    expect(revoked.application.mandateVersion).toBe(2);
    expect(revoked.application.status).toBe("suspended");
    expect(revoked.releasedSandboxes).toContain("sbx-active-1");
    expect(
      await applications.attachAttemptSandbox(tenantId, activeClaim!.attempt.attemptId, "sbx-late", activeClaim!.attempt.fencingToken)
    ).toBe(false);

    await expect(
      applications.enqueueRun(tenantId, app.applicationId, {
        triggerKind: "manual",
        humanPresence: true,
        initiatedByUserId: owner1
      })
    ).rejects.toBeInstanceOf(ApplicationDomainError);
  });

  test("a manager without an active account does not count for the two-person rule", async () => {
    const { tenantId, owner1, owner2 } = await seedTenantWithTwoOwners();
    const applications = new ApplicationStore(appPool(), {
      engineVersion: APPLICATION_ENGINE_VERSION, templateVersion: resolveExecutorTemplateVersion("tpl-v1")
    });
    const dir = await mkdtemp(path.join(os.tmpdir(), "cogniplane-app-approver-"));
    tempDirs.push(dir);
    const ds = await new DatasetStore(appPool(), new LocalArtifactStorage(dir)).createDataset(tenantId, { name: "Tickets" }, owner1);
    const app = await applications.createApplication(tenantId, { slug: "approver-app", name: "Approver App" }, owner1);
    const draft = await applications.createDraftRelease(tenantId, app.applicationId, {
      sqlQuery: PILOT_STALE_TICKETS_SQL, manifest: buildPilotManifest(ds.datasetId), metricDefinition: PILOT_METRIC_DEFINITION
    }, owner1);
    await applications.submitReleaseForApproval(tenantId, app.applicationId, draft.releaseId, owner1);
    const approve = (userId: string, stepUp: boolean) => applications.approveRelease(
      tenantId, app.applicationId, draft.releaseId,
      { userId, role: "owner", coolingOffMs: 86_400_000, verifyStepUp: async () => stepUp },
      { expectedRevisionHash: draft.revisionHash }
    );
    await expect(approve(owner1, true)).rejects.toMatchObject({ code: "self_approval_forbidden" });

    await superuserPool().query(
      "UPDATE accounts SET status = 'disabled' WHERE tenant_id = $1 AND user_id = $2", [tenantId, owner2]);
    await expect(approve(owner2, true)).rejects.toMatchObject({ code: "forbidden" });
    // The author is now the only manager who can approve, with step-up.
    await expect(approve(owner1, false)).rejects.toMatchObject({ code: "step_up_required" });
    expect((await approve(owner1, true)).status).toBe("approved");
  });

  test("enforces C1 output contract, C2 publish-time policy stop, H1 lease recovery + H8 pinned snapshot, H3 cooling-off, H5 rollback, H9 budget, and M4/M6 isolation", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cogniplane-app-hardening-"));
    tempDirs.push(dir);
    const storage = new LocalArtifactStorage(dir);
    const datasets = new DatasetStore(appPool(), storage);
    const templateVersion = resolveExecutorTemplateVersion("tpl-v1");
    const applications = new ApplicationStore(appPool(), {
      engineVersion: APPLICATION_ENGINE_VERSION,
      templateVersion
    });
    const policyRules = new PolicyRuleStore(appPool());
    const policyDecisions = new PolicyDecisionStore(appPool());
    const tenantSettings = new TenantSettingsStore(appPool());
    const policyGuard = new ApplicationPolicyGuard({ rules: policyRules, decisions: policyDecisions, tenantSettings });

    const { tenantId, owner1, owner2 } = await seedTenantWithTwoOwners();
    const freshAdmin = `admin-fresh-${randomUUID()}`;
    const memberUser = `member-${randomUUID()}`;
    await superuserPool().query(
      `INSERT INTO users (user_id, email) VALUES ($1, $2), ($3, $4)`,
      [freshAdmin, `${freshAdmin}@example.test`, memberUser, `${memberUser}@example.test`]
    );
    for (const userId of [freshAdmin, memberUser]) await seedAccount(tenantId, userId);
    await superuserPool().query(
      `INSERT INTO tenant_memberships (tenant_id, user_id, role, created_at, updated_at, role_granted_at)
       VALUES ($1, $2, 'admin', NOW(), NOW(), NOW()),
              ($1, $3, 'member', NOW() - INTERVAL '7 days', NOW() - INTERVAL '7 days', NOW() - INTERVAL '7 days')`,
      [tenantId, freshAdmin, memberUser]
    );

    const ds = await datasets.createDataset(tenantId, { name: "Tickets" }, owner1);
    const snap1 = await datasets.uploadCsvSnapshot(
      tenantId,
      ds.datasetId,
      Buffer.from("ticket_id,title,status,assignee,updated_at\nTCK-1,Old,open,alice,2026-12-01T00:00:00Z\n"),
      { sourceSnapshotAt: new Date("2026-12-20T06:00:00Z"), uploadedByUserId: owner1 }
    );

    const app = await applications.createApplication(
      tenantId,
      { slug: "hardening-app", name: "Hardening App", maxExecutorMsPerDay: 1_750 },
      owner1
    );
    const app2 = await applications.createApplication(
      tenantId,
      { slug: "other-app", name: "Other App" },
      owner1
    );

    const baseManifest = buildPilotManifest(ds.datasetId);
    baseManifest.limits.timeoutMs = 1_000;
    const rel1 = await applications.createDraftRelease(
      tenantId,
      app.applicationId,
      {
        sqlQuery: PILOT_STALE_TICKETS_SQL,
        manifest: baseManifest,
        metricDefinition: PILOT_METRIC_DEFINITION
      },
      owner1
    );
    await applications.submitReleaseForApproval(tenantId, app.applicationId, rel1.releaseId, owner1);

    // H3: freshly promoted admin within cooling-off cannot approve.
    await expect(
      applications.approveRelease(
        tenantId,
        app.applicationId,
        rel1.releaseId,
        {
          userId: freshAdmin,
          role: "admin",
          coolingOffMs: 86_400_000,
          verifyStepUp: async () => false
        },
        { expectedRevisionHash: rel1.revisionHash }
      )
    ).rejects.toMatchObject({ code: "approver_in_cooling_off" });

    await applications.approveRelease(
      tenantId,
      app.applicationId,
      rel1.releaseId,
      {
        userId: owner2,
        role: "admin",
        coolingOffMs: 86_400_000,
        verifyStepUp: async () => false
      },
      { expectedRevisionHash: rel1.revisionHash }
    );

    // H5: approve narrower rel2, then ensure rollback to wider rel1 (higher threads) is refused without approval.
    const narrowerManifest = buildPilotManifest(ds.datasetId);
    narrowerManifest.limits.timeoutMs = 1_000;
    narrowerManifest.limits.threads = 1;
    const rel2 = await applications.createDraftRelease(
      tenantId,
      app.applicationId,
      { sqlQuery: PILOT_STALE_TICKETS_SQL, manifest: narrowerManifest, metricDefinition: PILOT_METRIC_DEFINITION },
      owner1
    );
    await applications.submitReleaseForApproval(tenantId, app.applicationId, rel2.releaseId, owner1);
    await applications.approveRelease(
      tenantId,
      app.applicationId,
      rel2.releaseId,
      {
        userId: owner2,
        role: "admin",
        coolingOffMs: 86_400_000,
        verifyStepUp: async () => false
      },
      { expectedRevisionHash: rel2.revisionHash }
    );
    await expect(
      applications.rollbackRelease(tenantId, app.applicationId, rel1.releaseId, {
        userId: owner2,
        role: "admin",
        coolingOffMs: 86_400_000,
        verifyStepUp: async () => false
      })
    ).rejects.toMatchObject({ code: "rollback_requires_approval" });

    // Create a draft rel3 for member redaction check (M4).
    await applications.createDraftRelease(
      tenantId,
      app.applicationId,
      { sqlQuery: `${PILOT_STALE_TICKETS_SQL} LIMIT 5`, manifest: narrowerManifest, metricDefinition: "Draft v3" },
      owner1
    );

    // Baseline successful publish so we can verify previous output is preserved across C1/C2 failures.
    const baseRun = await applications.enqueueRun(tenantId, app.applicationId, {
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: owner1,
      referenceTime: new Date("2026-12-20T06:00:00Z")
    });
    const baseClaim = await applications.claimRunAttempt(tenantId, baseRun.runId, "w-base", 60_000);
    const basePub = await applications.publishAttemptOutput({
      tenantId,
      runId: baseRun.runId,
      attemptId: baseClaim!.attempt.attemptId,
      fencingToken: baseClaim!.attempt.fencingToken,
      inputSnapshotIds: { tickets: snap1.snapshotId },
      sourceSnapshotAt: new Date(snap1.sourceSnapshotAt),
      columns: PILOT_COLUMNS,
      previewRows: PILOT_ROWS,
      totalRowCount: 1,
      executorStartMs: 20,
      executorDurationMs: 100,
      inputBytes: 100,
      outputBytes: 100,
      estimatedCostMicrousd: 1
    });
    expect(basePub.published).toBe(true);

    // C1: mismatched output column schema must fail publication and preserve base output.
    const badSchemaRun = await applications.enqueueRun(tenantId, app.applicationId, {
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: owner1,
      referenceTime: new Date("2026-12-20T06:00:00Z")
    });
    const badSchemaClaim = await applications.claimRunAttempt(tenantId, badSchemaRun.runId, "w-bad-schema", 60_000);
    const badSchemaPub = await applications.publishAttemptOutput({
      tenantId,
      runId: badSchemaRun.runId,
      attemptId: badSchemaClaim!.attempt.attemptId,
      fencingToken: badSchemaClaim!.attempt.fencingToken,
      inputSnapshotIds: { tickets: snap1.snapshotId },
      sourceSnapshotAt: new Date(snap1.sourceSnapshotAt),
      columns: [{ name: "ticket_id", type: "text" }],
      previewRows: [{ ticket_id: "TCK-BAD" }],
      totalRowCount: 1,
      executorStartMs: 10,
      executorDurationMs: 50,
      inputBytes: 10,
      outputBytes: 10,
      estimatedCostMicrousd: 1
    });
    expect(badSchemaPub.published).toBe(false);
    expect(badSchemaPub.reason).toBe("output_contract_mismatch");
    await applications.failAttempt({
      tenantId,
      runId: badSchemaRun.runId,
      attemptId: badSchemaClaim!.attempt.attemptId,
      fencingToken: badSchemaClaim!.attempt.fencingToken,
      status: "failed",
      errorCode: "output_contract_mismatch",
      errorMessage: "Schema mismatch",
      executorDurationMs: 50
    });

    // Backdated run cannot overwrite newer currentOutput even when claimed separately.
    const backdatedRun = await applications.enqueueRun(tenantId, app.applicationId, {
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: owner1,
      referenceTime: new Date("2026-12-19T00:00:00Z")
    });
    const backdatedClaim = await applications.claimRunAttempt(tenantId, backdatedRun.runId, "w-backdated", 60_000);
    const backdatedPub = await applications.publishAttemptOutput({
      tenantId,
      runId: backdatedRun.runId,
      attemptId: backdatedClaim!.attempt.attemptId,
      fencingToken: backdatedClaim!.attempt.fencingToken,
      inputSnapshotIds: { tickets: snap1.snapshotId },
      sourceSnapshotAt: new Date(snap1.sourceSnapshotAt),
      columns: PILOT_COLUMNS,
      previewRows: [{ ...PILOT_ROWS[0]!, ticket_id: "BACKDATED-OVERWRITE" }],
      totalRowCount: 1,
      executorStartMs: 10,
      executorDurationMs: 10,
      inputBytes: 10,
      outputBytes: 10,
      estimatedCostMicrousd: 1
    });
    expect(backdatedPub.published).toBe(false);
    expect(backdatedPub.reason).toBe("superseded_by_newer_run");

    // H1 + H8: expired lease cannot publish; worker reclaims and retries using pinned snapshot even after newer upload!
    const leaseRun = await applications.enqueueRun(tenantId, app.applicationId, {
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: owner1,
      referenceTime: new Date("2026-12-20T06:00:00Z")
    });
    const expiredClaim = await applications.claimRunAttempt(tenantId, leaseRun.runId, "w-crashed", 60_000);
    await applications.savePinnedInputs(
      tenantId,
      leaseRun.runId,
      expiredClaim!.attempt.attemptId,
      expiredClaim!.attempt.fencingToken,
      {
        tickets: {
          snapshotId: snap1.snapshotId,
          datasetId: snap1.datasetId,
          version: snap1.version,
          checksumSha256: snap1.checksumSha256,
          sourceFormat: snap1.sourceFormat,
          sourceSnapshotAt: snap1.sourceSnapshotAt,
          schema: snap1.schema
        }
      }
    );
    // Force lease expiry in DB and upload a newer snapshot while recovery is pending.
    await superuserPool().query(
      `UPDATE application_run_attempts SET lease_expires_at = NOW() - INTERVAL '1 minute' WHERE attempt_id = $1`,
      [expiredClaim!.attempt.attemptId]
    );
    expect(
      await applications.renewRunLease(
        tenantId,
        leaseRun.runId,
        expiredClaim!.attempt.attemptId,
        expiredClaim!.attempt.fencingToken,
        60_000
      )
    ).toBe(false);
    await datasets.uploadCsvSnapshot(
      tenantId,
      ds.datasetId,
      Buffer.from("ticket_id,title,status,assignee,updated_at\nTCK-999,Newer,open,bob,2026-12-02T00:00:00Z\n"),
      { sourceSnapshotAt: new Date("2026-12-20T06:30:00Z"), uploadedByUserId: owner1 }
    );
    const expiredPub = await applications.publishAttemptOutput({
      tenantId,
      runId: leaseRun.runId,
      attemptId: expiredClaim!.attempt.attemptId,
      fencingToken: expiredClaim!.attempt.fencingToken,
      inputSnapshotIds: { tickets: snap1.snapshotId },
      sourceSnapshotAt: new Date(snap1.sourceSnapshotAt),
      columns: PILOT_COLUMNS,
      previewRows: PILOT_ROWS,
      totalRowCount: 1,
      executorStartMs: 10,
      executorDurationMs: 10,
      inputBytes: 10,
      outputBytes: 10,
      estimatedCostMicrousd: 1
    });
    expect(expiredPub.published).toBe(false);
    expect(expiredPub.reason).toBe("attempt_lease_expired");

    let seenSnapshotBytes: string | null = null;
    const recoveryExecutor: ApplicationExecutor = {
      engineVersion: APPLICATION_ENGINE_VERSION,
      templateVersion,
      executeDuckDb: vi.fn().mockImplementation(async (input) => {
        seenSnapshotBytes = input.inputs[0]!.bytes.toString("utf8");
        return {
          sandboxId: "sbx-rec",
          columns: PILOT_COLUMNS,
          rows: PILOT_ROWS,
          totalRowCount: 1,
          executorStartMs: 10,
          executorDurationMs: 100,
          inputBytes: 100,
          outputBytes: 100,
          estimatedCostMicrousd: 1
        };
      })
    };
    const worker2 = new ApplicationRunWorker({
      executors: ["e2b_duckdb"],
      db: appPool(),
      maintenanceDb: maintenancePool(),
      applications,
      datasets,
      executor: recoveryExecutor,
      policyGuard,
      logger: createSilentLogger()
    });
    const recoveryTick = await worker2.tick();
    expect(recoveryTick.reclaimed).toBe(1);
    expect(recoveryTick.processed).toBe(1);
    // Retried attempt pinned to snap1 (TCK-1), NOT the newer upload (TCK-999) (H8)!
    expect(seenSnapshotBytes).toContain("TCK-1");
    expect(seenSnapshotBytes).not.toContain("TCK-999");

    // C2 + H7: in-flight run blocked when enforced policy rule commits BEFORE publishAttemptOutput,
    // even behind a priority-1 catch-all require_approval rule!
    const policyRun = await applications.enqueueRun(tenantId, app.applicationId, {
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: owner1,
      referenceTime: new Date("2026-12-20T06:00:00Z")
    });
    const policyClaim = await applications.claimRunAttempt(tenantId, policyRun.runId, "w-policy", 60_000);
    await policyRules.create(
      tenantId,
      { name: "Catch-all approval", priority: 1, effect: "require_approval", conditions: {} },
      owner1,
      { allowWeaker: true }
    );
    await superuserPool().query(
      `INSERT INTO policy_rule (rule_id, tenant_id, name, priority, enabled, effect, conditions_json, reason, created_by)
       VALUES ($1, $2, 'Kill app rule', 2, true, 'block', '{"categories":["applications"],"turnContexts":["application"]}'::jsonb, 'Emergency stop', $3)`,
      [`pol-${randomUUID()}`, tenantId, owner1]
    );
    await tenantSettings.upsert(tenantId, { policyEnforcementMode: "enforce" });
    const policyPub = await applications.publishAttemptOutput({
      tenantId,
      runId: policyRun.runId,
      attemptId: policyClaim!.attempt.attemptId,
      fencingToken: policyClaim!.attempt.fencingToken,
      inputSnapshotIds: { tickets: snap1.snapshotId },
      sourceSnapshotAt: new Date(snap1.sourceSnapshotAt),
      columns: PILOT_COLUMNS,
      previewRows: [{ ...PILOT_ROWS[0]!, ticket_id: "SHOULD-NOT-PUBLISH" }],
      totalRowCount: 1,
      executorStartMs: 10,
      executorDurationMs: 500,
      inputBytes: 10,
      outputBytes: 10,
      estimatedCostMicrousd: 1
    });
    expect(policyPub.published).toBe(false);
    expect(policyPub.reason).toBe("policy_kill_switch");

    // H9: concurrent daily budget reservation blocks a second claim while policyClaim reserves 1,000ms under 1,750ms limit.
    const budgetRun = await applications.enqueueRun(tenantId, app.applicationId, {
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: owner1,
      referenceTime: new Date("2026-12-20T06:00:00Z")
    });
    expect(await applications.claimRunAttempt(tenantId, budgetRun.runId, "w-budget", 60_000)).toBeNull();

    // M4 + M6: member detail hides draft SQL & other users' reports; mismatched applicationId fails lookup.
    await applications.reportOutputError(
      tenantId,
      app.applicationId,
      { runId: baseRun.runId, outputId: basePub.output!.outputId, summary: "Owner internal note" },
      owner1
    );
    await applications.reportOutputError(
      tenantId,
      app.applicationId,
      { runId: baseRun.runId, outputId: basePub.output!.outputId, summary: "Member own note" },
      memberUser
    );
    const memberDetail = await applications.getApplicationDetail(tenantId, app.applicationId, {
      userId: memberUser,
      role: "member"
    });
    expect(memberDetail?.releases.every((r) => r.sqlQuery === "" && r.status !== "draft")).toBe(true);
    expect(memberDetail?.errorReports.map((r) => r.summary)).toEqual(["Member own note"]);
    expect(await applications.listRunEvents(tenantId, app2.applicationId, baseRun.runId)).toBeNull();
    expect(await applications.getRunOutput(tenantId, app2.applicationId, baseRun.runId)).toBeNull();
    await expect(
      applications.reportOutputError(
        tenantId,
        app2.applicationId,
        { runId: baseRun.runId, outputId: basePub.output!.outputId, summary: "Cross-app mismatch" },
        memberUser
      )
    ).rejects.toMatchObject({ code: "run_not_found" });
  });

  test("worker rejects blank required CSV values without dropping prior output, and cancels running run on mandate change", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cogniplane-app-csv-mandate-"));
    tempDirs.push(dir);
    const storage = new LocalArtifactStorage(dir);
    const datasets = new DatasetStore(appPool(), storage);
    const templateVersion = resolveExecutorTemplateVersion("tpl-v1");
    const applications = new ApplicationStore(appPool(), {
      engineVersion: APPLICATION_ENGINE_VERSION,
      templateVersion
    });
    const policyGuard = new ApplicationPolicyGuard({
      rules: new PolicyRuleStore(appPool()),
      decisions: new PolicyDecisionStore(appPool()),
      tenantSettings: new TenantSettingsStore(appPool())
    });
    const { tenantId, owner1, owner2 } = await seedTenantWithTwoOwners();
    const ds = await datasets.createDataset(tenantId, { name: "Pilot CSV" }, owner1);
    await datasets.uploadCsvSnapshot(
      tenantId,
      ds.datasetId,
      Buffer.from("ticket_id,title,status,assignee,updated_at\nTCK-1,Valid,open,alice,2026-12-01T00:00:00Z\n"),
      { sourceSnapshotAt: new Date("2026-12-20T06:00:00Z"), uploadedByUserId: owner1 }
    );
    const app = await applications.createApplication(tenantId, { slug: "csv-contract-app", name: "CSV Contract" }, owner1);
    const rel = await applications.createDraftRelease(
      tenantId,
      app.applicationId,
      { sqlQuery: PILOT_STALE_TICKETS_SQL, manifest: buildPilotManifest(ds.datasetId), metricDefinition: PILOT_METRIC_DEFINITION },
      owner1
    );
    await applications.submitReleaseForApproval(tenantId, app.applicationId, rel.releaseId, owner1);
    await applications.approveRelease(
      tenantId,
      app.applicationId,
      rel.releaseId,
      { userId: owner2, role: "admin", coolingOffMs: 86_400_000, verifyStepUp: async () => false },
      { expectedRevisionHash: rel.revisionHash }
    );

    const fakeExecutor: ApplicationExecutor = {
      engineVersion: APPLICATION_ENGINE_VERSION,
      templateVersion,
      executeDuckDb: vi.fn().mockResolvedValue({
        sandboxId: "sbx-valid",
        columns: PILOT_COLUMNS,
        rows: PILOT_ROWS,
        fullRows: PILOT_ROWS,
        totalRowCount: 1,
        executorStartMs: 20,
        executorDurationMs: 20,
        inputBytes: 10,
        outputBytes: 10,
        estimatedCostMicrousd: 1
      })
    };
    const worker = new ApplicationRunWorker({
      executors: ["e2b_duckdb"],
      db: appPool(),
      maintenanceDb: maintenancePool(),
      applications,
      datasets,
      executor: fakeExecutor,
      policyGuard,
      logger: createSilentLogger()
    });

    const validRun = await applications.enqueueRun(tenantId, app.applicationId, {
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: owner1,
      referenceTime: new Date("2026-12-20T06:00:00Z")
    });
    await worker.tick();
    const afterValid = await applications.getApplicationDetail(tenantId, app.applicationId);
    expect(afterValid?.currentOutput?.runId).toBe(validRun.runId);

    // Upload CSV with missing required updated_at value: worker must reject before DuckDB and keep previous output.
    await datasets.uploadCsvSnapshot(
      tenantId,
      ds.datasetId,
      Buffer.from("ticket_id,title,status,assignee,updated_at\nTCK-2,Blank date,open,alice,\n"),
      { sourceSnapshotAt: new Date("2026-12-20T06:05:00Z"), uploadedByUserId: owner1 }
    );
    const invalidRun = await applications.enqueueRun(tenantId, app.applicationId, {
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: owner1,
      referenceTime: new Date("2026-12-20T06:05:00Z")
    });
    await worker.tick();
    expect(fakeExecutor.executeDuckDb).toHaveBeenCalledTimes(1);
    const afterInvalid = await applications.getApplicationDetail(tenantId, app.applicationId);
    expect(afterInvalid?.currentOutput?.runId).toBe(validRun.runId);
    expect(afterInvalid?.recentRuns.find((r) => r.runId === invalidRun.runId)?.errorCode).toBe("invalid_dataset_values");

    // Publishing after mandate revocation cancels the run cleanly instead of leaving it stranded in running.
    const inflightRun = await applications.enqueueRun(tenantId, app.applicationId, {
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: owner1,
      referenceTime: new Date("2026-12-20T06:10:00Z")
    });
    const inflightClaim = await applications.claimRunAttempt(tenantId, inflightRun.runId, "w-revoke", 60_000);
    await applications.revokeMandate(tenantId, app.applicationId, { userId: owner1, role: "owner", suspend: false });
    const pubAfterRevoke = await applications.publishAttemptOutput({
      tenantId,
      runId: inflightRun.runId,
      attemptId: inflightClaim!.attempt.attemptId,
      fencingToken: inflightClaim!.attempt.fencingToken,
      inputSnapshotIds: { tickets: afterValid!.currentOutput!.inputSnapshotIds.tickets! },
      sourceSnapshotAt: new Date("2026-12-20T06:00:00Z"),
      columns: PILOT_COLUMNS,
      previewRows: PILOT_ROWS,
      totalRowCount: 1,
      executorStartMs: 10,
      executorDurationMs: 10,
      inputBytes: 10,
      outputBytes: 10,
      estimatedCostMicrousd: 1
    });
    expect(pubAfterRevoke.published).toBe(false);
    expect(pubAfterRevoke.reason).toBe("mandate_or_release_changed");
    const cancelledCheck = await superuserPool().query<{ status: string }>(
      `SELECT status FROM application_runs WHERE run_id = $1`,
      [inflightRun.runId]
    );
    expect(cancelledCheck.rows[0]?.status).toBe("cancelled");
  });

  test("enforces cooling-off eligibility count, competing concurrent budget claims, full export caps, and manifest columnTypes override", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cogniplane-app-round4-"));
    tempDirs.push(dir);
    const storage = new LocalArtifactStorage(dir);
    const datasets = new DatasetStore(appPool(), storage);
    const templateVersion = resolveExecutorTemplateVersion("tpl-v1");
    const applications = new ApplicationStore(appPool(), {
      engineVersion: APPLICATION_ENGINE_VERSION,
      templateVersion
    });
    const policyGuard = new ApplicationPolicyGuard({
      rules: new PolicyRuleStore(appPool()),
      decisions: new PolicyDecisionStore(appPool()),
      tenantSettings: new TenantSettingsStore(appPool())
    });

    const { tenantId, owner1, owner2 } = await seedTenantWithTwoOwners();
    // owner2 is in cooling-off, so owner1 is the only eligible manager and approves only with step-up.
    await superuserPool().query(
      `UPDATE tenant_memberships SET role_granted_at = NOW() WHERE tenant_id = $1 AND user_id = $2`,
      [tenantId, owner2]
    );
    const ds = await datasets.createDataset(tenantId, { name: "Pilot Numeric IDs" }, owner1);
    // Use non-leading-zero numeric ticket IDs ("101", "102") so CSV snapshot infers "integer", proving approved manifest "text" overrides snapshot inference!
    await datasets.uploadCsvSnapshot(
      tenantId,
      ds.datasetId,
      Buffer.from(
        "ticket_id,title,status,assignee,updated_at\n101,First,open,alice,2026-12-01T00:00:00Z\n102,Second,open,bob,2026-12-02T00:00:00Z\n"
      ),
      { sourceSnapshotAt: new Date("2026-12-20T06:00:00Z"), uploadedByUserId: owner1 }
    );

    const manifest = buildPilotManifest(ds.datasetId);
    manifest.maxOutputRows = 1;
    manifest.limits.timeoutMs = 1_000;
    const app = await applications.createApplication(
      tenantId,
      { slug: "concurrent-budget-app", name: "Concurrent Budget App", maxExecutorMsPerDay: 1_500 },
      owner1
    );
    const rel = await applications.createDraftRelease(
      tenantId,
      app.applicationId,
      { sqlQuery: PILOT_STALE_TICKETS_SQL, manifest, metricDefinition: PILOT_METRIC_DEFINITION },
      owner2
    );
    await applications.submitReleaseForApproval(tenantId, app.applicationId, rel.releaseId, owner2);
    await expect(
      applications.approveRelease(
        tenantId,
        app.applicationId,
        rel.releaseId,
        { userId: owner1, role: "owner", coolingOffMs: 86_400_000, verifyStepUp: async () => false },
        { expectedRevisionHash: rel.revisionHash }
      )
    ).rejects.toMatchObject({ code: "step_up_required" });

    // Move owner2 past cooling-off so two eligible managers now exist and owner1 approves.
    await superuserPool().query(
      `UPDATE tenant_memberships SET role_granted_at = NOW() - INTERVAL '7 days' WHERE tenant_id = $1 AND user_id = $2`,
      [tenantId, owner2]
    );
    await applications.approveRelease(
      tenantId,
      app.applicationId,
      rel.releaseId,
      { userId: owner1, role: "owner", coolingOffMs: 86_400_000, verifyStepUp: async () => false },
      { expectedRevisionHash: rel.revisionHash }
    );

    // Future manual referenceTime is rejected before queuing.
    await expect(
      applications.enqueueRun(tenantId, app.applicationId, {
        triggerKind: "manual",
        humanPresence: true,
        initiatedByUserId: owner1,
        referenceTime: new Date("2099-01-01T00:00:00Z")
      })
    ).rejects.toMatchObject({ code: "invalid_reference_time" });

    // Competing concurrent budget claims on zero settled spending: only ONE of [runA, runB] can reserve 1,000ms under 1,500ms budget!
    const runA = await applications.enqueueRun(tenantId, app.applicationId, {
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: owner1,
      referenceTime: new Date("2026-12-20T06:00:00Z")
    });
    const runB = await applications.enqueueRun(tenantId, app.applicationId, {
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: owner1,
      referenceTime: new Date("2026-12-20T06:01:00Z")
    });
    const [claimA, claimB] = await Promise.all([
      applications.claimRunAttempt(tenantId, runA.runId, "w-a", 60_000),
      applications.claimRunAttempt(tenantId, runB.runId, "w-b", 60_000)
    ]);
    const wonClaim = claimA ?? claimB;
    const lostClaim = claimA ? claimB : claimA;
    expect(wonClaim).not.toBeNull();
    expect(lostClaim).toBeNull();

    // Release wonClaim's reservation before testing worker execution & export completeness.
    await applications.failAttempt({
      tenantId,
      runId: wonClaim!.run.runId,
      attemptId: wonClaim!.attempt.attemptId,
      fencingToken: wonClaim!.attempt.fencingToken,
      status: "failed",
      errorCode: "test_reset",
      errorMessage: "Reset reservation for export test",
      executorDurationMs: 10
    });

    // Oversized export (totalRowCount=30000 > fullRows.length=2) must fail cleanly instead of truncating silently.
    const twoRows = [
      { ...PILOT_ROWS[0]!, ticket_id: "101" },
      { ...PILOT_ROWS[0]!, ticket_id: "102", title: "Second" }
    ];
    let seenColumnTypes: Record<string, string> | undefined;
    let simulateTruncatedTotal = true;
    const exportExecutor: ApplicationExecutor = {
      engineVersion: APPLICATION_ENGINE_VERSION,
      templateVersion,
      executeDuckDb: vi.fn().mockImplementation(async (input) => {
        seenColumnTypes = input.inputs[0]?.columnTypes;
        return {
          sandboxId: "sbx-export",
          columns: PILOT_COLUMNS,
          rows: twoRows.slice(0, 1),
          fullRows: twoRows,
          totalRowCount: simulateTruncatedTotal ? 30_000 : 2,
          executorStartMs: 10,
          executorDurationMs: 25,
          inputBytes: 100,
          outputBytes: 250,
          estimatedCostMicrousd: 2
        };
      })
    };
    const worker = new ApplicationRunWorker({
      executors: ["e2b_duckdb"],
      db: appPool(),
      maintenanceDb: maintenancePool(),
      applications,
      datasets,
      executor: exportExecutor,
      policyGuard,
      logger: createSilentLogger()
    });
    const truncatedRun = await applications.enqueueRun(tenantId, app.applicationId, {
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: owner1,
      referenceTime: new Date("2026-12-20T06:02:00Z")
    });
    await worker.tick();
    expect(seenColumnTypes?.ticket_id).toBe("text");
    const afterTruncated = await applications.getApplicationDetail(tenantId, app.applicationId);
    expect(afterTruncated?.currentOutput).toBeNull();
    expect(afterTruncated?.recentRuns.find((r) => r.runId === truncatedRun.runId)?.errorCode).toBe("output_contract_mismatch");

    // Complete full export (2 rows) succeeds cleanly even when preview maxOutputRows = 1!
    simulateTruncatedTotal = false;
    const exportRun = await applications.enqueueRun(tenantId, app.applicationId, {
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: owner1,
      referenceTime: new Date("2026-12-20T06:03:00Z")
    });
    await worker.tick();
    const exportDetail = await applications.getApplicationDetail(tenantId, app.applicationId);
    expect(exportDetail?.currentOutput?.runId).toBe(exportRun.runId);
    expect(exportDetail?.currentOutput?.previewRows).toHaveLength(1);
    expect(exportDetail?.currentOutput?.rowCount).toBe(2);
    expect(exportDetail?.currentOutput?.outputStorageKey).toBeTruthy();
    const handle = await storage.openReadStream(exportDetail!.currentOutput!.outputStorageKey!);
    const archivedChunks: Buffer[] = [];
    for await (const chunk of handle.stream) {
      archivedChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const archivedJson = JSON.parse(Buffer.concat(archivedChunks).toString("utf8")) as { rows: unknown[]; totalRowCount: number };
    expect(archivedJson.rows).toHaveLength(2);
    expect(archivedJson.totalRowCount).toBe(2);
  });

  test("Phase 1B: authors pilot app from chat, reproduces error report as failing test, passes on fix release, and erases fixture cleanly", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cogniplane-app-1b-"));
    tempDirs.push(dir);
    const storage = new LocalArtifactStorage(dir);
    const { tenantId, owner1, owner2 } = await seedTenantWithTwoOwners();

    const sessions = new SessionStore(appPool());
    const messages = new MessageStore(appPool());
    const session = await sessions.create(tenantId, owner1, "Stale open tickets 168h analysis");
    await messages.create({
      tenantId,
      sessionId: session.sessionId,
      userId: owner1,
      role: "user",
      status: "completed",
      content: "Find open tickets with no update for 168 hours."
    });

    const datasets = new DatasetStore(appPool(), storage);
    const applications = new ApplicationStore(appPool());
    const authoring = new ApplicationAuthoringService({
      sessions,
      messages,
      artifacts: { listBySession: async () => [] },
      artifactStorage: storage,
      datasets,
      applications
    });

    const authored = await authoring.authorFromSession(tenantId, owner1, {
      sessionId: session.sessionId,
      slug: `chat-pilot-${randomUUID().slice(0, 8)}`,
      scheduleTimezone: "UTC",
      submitForApproval: true,
      previewOnly: false
    });
    expect(authored.previewOnly).toBe(false);
    if (authored.previewOnly) throw new Error("unreachable");
    expect(authored.astAnalysis.readOnly).toBe(true);
    expect(authored.astAnalysis.columnsByInput.tickets).toContain("ticket_id");
    expect(authored.testCases).toHaveLength(3);

    // Approve v1 under D-3 two-person governance
    const v1Approved = await applications.approveRelease(
      tenantId,
      authored.application.applicationId,
      authored.release.releaseId,
      { userId: owner2, role: "owner", coolingOffMs: 0, verifyStepUp: async () => true },
      { expectedRevisionHash: authored.release.revisionHash }
    );

    // Seed a failing buggy v2 draft (e.g. filters out status = 'open' by mistake) to test Principle 12 loop
    const buggyDraft = await applications.createDraftRelease(
      tenantId,
      authored.application.applicationId,
      {
        sqlQuery: PILOT_STALE_TICKETS_SQL.replace("LOWER(TRIM(status)) = 'open'", "LOWER(TRIM(status)) = 'never_match'"),
        manifest: v1Approved.manifest,
        metricDefinition: PILOT_METRIC_DEFINITION
      },
      owner1
    );
    await applications.submitReleaseForApproval(tenantId, authored.application.applicationId, buggyDraft.releaseId, owner1);
    await applications.approveRelease(
      tenantId,
      authored.application.applicationId,
      buggyDraft.releaseId,
      { userId: owner2, role: "owner", coolingOffMs: 0, verifyStepUp: async () => true },
      { expectedRevisionHash: buggyDraft.revisionHash }
    );

    // Run buggy v2 so there is a run + error report
    const run = await applications.enqueueRun(tenantId, authored.application.applicationId, {
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: owner1,
      referenceTime: new Date("2026-12-20T12:00:00Z")
    });
    const report = await applications.reportOutputError(
      tenantId,
      authored.application.applicationId,
      { runId: run.runId, summary: "Missing stale open ticket TCK-500", expectedBehavior: "Include TCK-500" },
      owner1
    );

    const convertedTc = await applications.convertErrorReportToTestCase(
      tenantId,
      authored.application.applicationId,
      report.reportId,
      {
        name: "Regression TCK-500",
        referenceTime: new Date("2026-12-20T12:00:00Z"),
        fixtureInputs: [
          {
            alias: "tickets",
            format: "csv",
            csvText: "ticket_id,title,status,assignee,updated_at\nTCK-500,Buggy exclusion,open,a@b.c,2026-12-10T12:00:00Z\n"
          }
        ],
        expectedColumns: PILOT_COLUMNS,
        expectedRows: [
          {
            ticket_id: "TCK-500",
            title: "Buggy exclusion",
            status: "open",
            assignee: "a@b.c",
            updated_at: "2026-12-10T12:00:00.000Z",
            hours_since_update: 240
          }
        ]
      },
      owner2
    );
    expect(convertedTc.sourceErrorReportId).toBe(report.reportId);

    // Duplicate conversion on same triaged report is rejected (M1)
    await expect(
      applications.convertErrorReportToTestCase(
        tenantId,
        authored.application.applicationId,
        report.reportId,
        {
          name: "Duplicate",
          referenceTime: new Date("2026-12-20T12:00:00Z"),
          fixtureInputs: [{ alias: "tickets", format: "csv", csvText: "ticket_id\nTCK-500\n" }],
          expectedColumns: PILOT_COLUMNS,
          expectedRows: []
        },
        owner2
      )
    ).rejects.toMatchObject({ statusCode: 409, code: "duplicate_test_case_for_report" });

    // Simulated deterministic executor: returns empty rows on buggy SQL, expected row on PILOT_STALE_TICKETS_SQL
    const testExecutor: ApplicationExecutor = {
      engineVersion: APPLICATION_ENGINE_VERSION,
      templateVersion: v1Approved.templateVersion,
      executeDuckDb: async (req) => {
        const isFixed = req.sqlQuery.includes("LOWER(TRIM(status)) = 'open'");
        const parsed = parseCsvRecords(req.inputs[0]!.bytes.toString("utf8"));
        const rows = isFixed
          ? parsed.rows
              .filter((r) => r[2] === "open" && (new Date(req.referenceTime).getTime() - new Date(r[4]!).getTime()) / 3_600_000 >= 168)
              .map((r) => ({
                ticket_id: r[0]!,
                title: r[1]!,
                status: r[2]!,
                assignee: r[3]!,
                updated_at: r[4]!,
                hours_since_update: Math.floor((new Date(req.referenceTime).getTime() - new Date(r[4]!).getTime()) / 3_600_000)
              }))
          : [];
        return {
          sandboxId: null,
          columns: PILOT_COLUMNS,
          rows,
          fullRows: rows,
          totalRowCount: rows.length,
          executorStartMs: 5,
          executorDurationMs: 10,
          inputBytes: 100,
          outputBytes: 100,
          estimatedCostMicrousd: 1
        };
      }
    };

    const runner = new ApplicationTestRunner({ applications, executor: testExecutor });

    // 1. Fails against buggy release
    const buggyRun = await runner.runReleaseTests(tenantId, authored.application.applicationId, buggyDraft.releaseId, owner2);
    const buggyRegResult = buggyRun.results.find((r) => r.testCaseId === convertedTc.testCaseId);
    expect(buggyRegResult?.passed).toBe(false);

    // 2. Passes against fixed v3 release and auto-resolves triaged error report on D-3 approval
    const fixDraft = await applications.createDraftRelease(
      tenantId,
      authored.application.applicationId,
      { sqlQuery: PILOT_STALE_TICKETS_SQL, manifest: v1Approved.manifest, metricDefinition: PILOT_METRIC_DEFINITION },
      owner1
    );
    await applications.submitReleaseForApproval(tenantId, authored.application.applicationId, fixDraft.releaseId, owner1);
    const fixRun = await runner.runReleaseTests(tenantId, authored.application.applicationId, fixDraft.releaseId, owner2);
    expect(fixRun.results.every((r) => r.passed)).toBe(true);

    await applications.approveRelease(
      tenantId,
      authored.application.applicationId,
      fixDraft.releaseId,
      { userId: owner2, role: "owner", coolingOffMs: 0, verifyStepUp: async () => true },
      { expectedRevisionHash: fixDraft.revisionHash }
    );

    const afterApprove = await applications.getApplicationDetail(tenantId, authored.application.applicationId);
    expect(afterApprove?.errorReports.find((r) => r.reportId === report.reportId)?.status).toBe("resolved");

    // 3. Principle 12 + H3: Erasing a fixture redacts all fixture-derived rows/diffs and marks test 'unavailable' without changing release revision
    const erased = await applications.eraseTestFixture(tenantId, authored.application.applicationId, convertedTc.testCaseId, owner2);
    expect(erased.status).toBe("unavailable");
    expect(erased.fixtureStatus).toBe("erased");
    expect(erased.expectedRows).toEqual([]);
    const afterErase = await applications.getApplicationDetail(tenantId, authored.application.applicationId);
    expect(afterErase?.activeRelease?.revisionHash).toBe(fixDraft.revisionHash);
    const erasedResultRow = afterErase?.testResults.find((tr) => tr.testCaseId === convertedTc.testCaseId);
    expect(erasedResultRow?.actualRows).toEqual([]);
    expect(erasedResultRow?.diffSummary).toBe("Fixture erased");

    // In-flight runner cannot write back rows after fixture erasure (H3)
    await expect(
      applications.recordTestResult(tenantId, {
        executionId: "exec-erased",
        applicationId: authored.application.applicationId,
        releaseId: fixDraft.releaseId,
        testCaseId: convertedTc.testCaseId,
        revisionHash: fixDraft.revisionHash,
        passed: true,
        actualRowCount: 1,
        actualRows: [{ ticket_id: "TCK-500" }],
        diffSummary: "Should fail",
        durationMs: 5,
        actorUserId: owner2
      })
    ).rejects.toMatchObject({ statusCode: 409, code: "test_case_unavailable" });
  });

  test("Phase 2: a no-change sync keeps data fresh, a revoked schedule resumes, and lost leases back off", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cogniplane-app-p2-sync-"));
    tempDirs.push(dir);
    const datasets = new DatasetStore(appPool(), new LocalArtifactStorage(dir));
    const templateVersion = resolveExecutorTemplateVersion("tpl-v1");
    const applications = new ApplicationStore(appPool(), { engineVersion: APPLICATION_ENGINE_VERSION, templateVersion });
    const { tenantId, owner1, owner2 } = await seedTenantWithTwoOwners();
    const viewer = { userId: owner1, role: "owner" };
    const dataset = await datasets.createDataset(
      tenantId,
      {
        name: "Quiet source", sourceKind: "proxy_mcp", syncEnabled: true, maxFreshnessSeconds: 3600,
        sourceConfig: {
          serverId: "mcp-1", toolName: "tickets.list", cursorParam: "cursor", limitParam: "limit", pageSize: 2,
          idColumn: "ticket_id", staticArguments: {}, syncIntervalSeconds: 60
        }
      },
      owner1
    );
    const { datasetId } = dataset;
    const start = async (onlyIfDue = false) => {
      const started = await datasets.startSyncRun(tenantId, datasetId, { onlyIfDue });
      return started && "syncRun" in started ? started.syncRun : null;
    };
    const current = async () => (await datasets.getDataset(tenantId, datasetId))!;

    const first = (await start())!;
    const snapshot = await datasets.uploadCsvSnapshot(tenantId, datasetId, Buffer.from("ticket_id\nA\n", "utf8"), {
      sourceSnapshotAt: new Date(Date.now() - 2 * 3_600_000),
      uploadedByUserId: null, syncRunId: first.syncRunId, fencingToken: first.fencingToken
    });

    const app = await applications.createApplication(
      tenantId, { slug: "quiet-source-app", name: "Quiet", scheduleCron: null, scheduleTimezone: "UTC" }, owner1
    );
    const draft = await applications.createDraftRelease(
      tenantId, app.applicationId,
      {
        sqlQuery: "SELECT ticket_id FROM tickets ORDER BY ticket_id", metricDefinition: "Tickets",
        manifest: {
          inputs: [{ alias: "tickets", datasetId, requiredColumns: ["ticket_id"] }],
          outputColumns: [{ name: "ticket_id", type: "text" }], maxOutputRows: 10, declaredActions: [],
          limits: { timeoutMs: 30_000, memoryMb: 256, threads: 1 }, executor: "e2b_duckdb"
        }
      },
      owner1, viewer
    );
    await applications.submitReleaseForApproval(tenantId, app.applicationId, draft.releaseId, owner1, viewer);
    await applications.approveRelease(
      tenantId, app.applicationId, draft.releaseId,
      { userId: owner2, role: "owner", coolingOffMs: 0, verifyStepUp: async () => true },
      { expectedRevisionHash: draft.revisionHash }
    );
    const warn = vi.fn();
    const worker = new ApplicationRunWorker({
      executors: ["e2b_duckdb"],
      db: appPool(), maintenanceDb: maintenancePool(), applications, datasets,
      executor: {
        engineVersion: APPLICATION_ENGINE_VERSION, templateVersion,
        executeDuckDb: vi.fn().mockResolvedValue({
          sandboxId: null, columns: [{ name: "ticket_id", type: "text" }], rows: [{ ticket_id: "A" }], fullRows: [{ ticket_id: "A" }],
          totalRowCount: 1, executorStartMs: 1, executorDurationMs: 5, inputBytes: 2, outputBytes: 2, estimatedCostMicrousd: 1
        })
      },
      policyGuard: new ApplicationPolicyGuard({
        rules: new PolicyRuleStore(appPool()), decisions: new PolicyDecisionStore(appPool()),
        tenantSettings: new TenantSettingsStore(appPool())
      }),
      logger: { ...createSilentLogger(), warn } as never
    });
    const runOnce = async () => {
      const run = await applications.enqueueRun(tenantId, app.applicationId, {
        triggerKind: "manual", humanPresence: true, initiatedByUserId: owner1, timezone: "UTC", viewer
      });
      await worker.tick();
      const detail = await applications.getApplicationDetail(tenantId, app.applicationId, viewer);
      return detail?.recentRuns.find((r) => r.runId === run.runId);
    };

    // The two-hour-old snapshot is stale until a sync finds it unchanged.
    expect(await runOnce()).toMatchObject({ status: "failed", errorCode: "stale_dataset_snapshot" });
    const quiet = (await start())!;
    await datasets.finishSyncNoChanges(tenantId, datasetId, quiet.syncRunId, "c-1", 60, null, quiet.fencingToken!, {
      snapshotId: snapshot.snapshotId, sourceVerifiedAt: new Date()
    });
    expect(await current()).toMatchObject({ lastSyncStatus: "succeeded", verifiedSnapshotId: snapshot.snapshotId });
    expect(await runOnce()).toMatchObject({ status: "succeeded" });

    // A revoked source turns the schedule off. A manager turns it on again.
    const revoked = (await start())!;
    await datasets.failSyncRun(tenantId, datasetId, revoked.syncRunId, {
      status: "revoked", fencingToken: revoked.fencingToken, errorCode: "source_revoked", errorMessage: "Revoked."
    });
    expect(await current()).toMatchObject({ syncEnabled: false, nextSyncAt: null, lastSyncStatus: "revoked" });
    const notice = vi.fn().mockResolvedValue(undefined);
    const resumed = await datasets.setSyncEnabled(tenantId, datasetId, true, viewer, { alsoInTransaction: notice });
    expect(resumed).toMatchObject({ syncEnabled: true, lastSyncStatus: "idle", lastSyncError: null, syncConsecutiveFailures: 0 });
    expect(resumed.nextSyncAt).not.toBeNull();
    await datasets.setSyncEnabled(tenantId, datasetId, true, viewer, { alsoInTransaction: notice });
    expect(notice).toHaveBeenCalledTimes(1);

    // A first lost lease retries at once. A second one waits.
    const expireLease = (syncRunId: string) => withTenantScope(appPool(), tenantId, (client) =>
      client.query(
        `UPDATE dataset_sync_runs SET lease_expires_at = NOW() - INTERVAL '1 minute' WHERE tenant_id = $1 AND sync_run_id = $2`,
        [tenantId, syncRunId]
      ));
    await expireLease((await start(true))!.syncRunId);
    const retry = await start(true);
    expect(retry).not.toBeNull();
    await expireLease(retry!.syncRunId);
    expect(await start(true)).toBeNull();
    expect(await current()).toMatchObject({ lastSyncStatus: "failed", syncConsecutiveFailures: 2 });

    // A worker shutdown is not a failure: the sync is due again at once.
    const stopped = (await start())!;
    await datasets.failSyncRun(tenantId, datasetId, stopped.syncRunId, {
      status: "failed", fencingToken: stopped.fencingToken, errorCode: "sync_aborted", errorMessage: "Aborted.", syncIntervalSeconds: 60
    });
    expect((await current()).syncConsecutiveFailures).toBe(2);
    expect(await start(true)).not.toBeNull();

    // The maintenance role can close a test execution that a crashed runner left open.
    const client = await superuserPool().connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica"); // The row needs no test case here.
      await client.query(
        `INSERT INTO application_test_executions
           (tenant_id, execution_id, application_id, release_id, test_case_id, status, reserved_ms, sandbox_id, started_at)
         VALUES ($1, 'exec-crashed', $2, $3, 'tc-none', 'running', 1000, 'sbx-crashed', NOW() - INTERVAL '1 hour')`,
        [tenantId, app.applicationId, draft.releaseId]
      );
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    await worker.tick();
    const execution = await superuserPool().query(
      `SELECT status, reserved_ms FROM application_test_executions WHERE tenant_id = $1 AND execution_id = 'exec-crashed'`, [tenantId]
    );
    expect(execution.rows).toEqual([{ status: "failed", reserved_ms: 0 }]);
    expect(warn).not.toHaveBeenCalledWith(expect.anything(), "failed to reclaim abandoned application test executions");
  });

  test("Phase 2: restricted dataset grants + audit log + proxy MCP incremental worker sync", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cogniplane-app-p2-"));
    tempDirs.push(dir);
    const storage = new LocalArtifactStorage(dir);
    const datasets = new DatasetStore(appPool(), storage);
    const templateVersion = resolveExecutorTemplateVersion("tpl-v1");
    const applications = new ApplicationStore(appPool(), {
      engineVersion: APPLICATION_ENGINE_VERSION,
      templateVersion
    });
    const policyGuard = new ApplicationPolicyGuard({
      rules: new PolicyRuleStore(appPool()),
      decisions: new PolicyDecisionStore(appPool()),
      tenantSettings: new TenantSettingsStore(appPool())
    });

    const { tenantId, owner1, owner2 } = await seedTenantWithTwoOwners();

    const restrictedDs = await datasets.createDataset(
      tenantId,
      {
        name: "Restricted CRM Tickets",
        sourceKind: "proxy_mcp",
        sensitivity: "restricted",
        syncEnabled: true,
        sourceConfig: {
          serverId: "mcp-org-1",
          toolName: "tickets.list",
          cursorParam: "cursor",
          limitParam: "limit",
          pageSize: 2,
          idColumn: "ticket_id",
          deletedColumn: "deleted",
          staticArguments: {},
          syncIntervalSeconds: 60
        }
      },
      owner1
    );

    // Fact 22: ungranted admin/owner (owner2) is hidden from listDatasets and blocked from assertReadableDatasets.
    const visibleToOwner1 = await datasets.listDatasets(tenantId, { userId: owner1, role: "owner" });
    const visibleToOwner2Before = await datasets.listDatasets(tenantId, { userId: owner2, role: "admin" });
    expect(visibleToOwner1.some((d) => d.datasetId === restrictedDs.datasetId)).toBe(true);
    expect(visibleToOwner2Before.some((d) => d.datasetId === restrictedDs.datasetId)).toBe(false);
    await expect(
      datasets.assertReadableDatasets(tenantId, [restrictedDs.datasetId], { userId: owner2, role: "admin" })
    ).rejects.toBeInstanceOf(DatasetAccessDeniedError);

    // Grant owner2 reader access -> readable + audit event written; delete grant -> blocked again.
    await datasets.upsertDatasetGrant(tenantId, restrictedDs.datasetId, { userId: owner2, role: "reader" }, owner1);
    await datasets.assertReadableDatasets(
      tenantId,
      [restrictedDs.datasetId],
      { userId: owner2, role: "admin" },
      { action: "dataset_detail" }
    );
    const auditCheck = await withTenantScope(appPool(), tenantId, async (client) =>
      client.query<{ event_type: string }>(
        `SELECT event_type FROM audit_events
         WHERE tenant_id = $1 AND user_id = $2 AND event_type = 'application.restricted_dataset_accessed'`,
        [tenantId, owner2]
      )
    );
    expect(auditCheck.rowCount).toBeGreaterThanOrEqual(1);

    await datasets.deleteDatasetGrant(tenantId, restrictedDs.datasetId, owner2, owner1);
    await expect(
      datasets.assertReadableDatasets(tenantId, [restrictedDs.datasetId], { userId: owner2, role: "admin" })
    ).rejects.toBeInstanceOf(DatasetAccessDeniedError);

    // Incremental proxy MCP sync driven through ApplicationRunWorker.syncTick()
    let callNum = 0;
    let tombstoningLastRecord = false;
    const dispatchRpc = vi.fn().mockImplementation(async (req: { rpc: { id: string; method: string } }) => {
      if (req.rpc.method === "tools/list") {
        return {
          jsonrpc: "2.0",
          id: req.rpc.id,
          result: {
            tools: [{ name: "tickets.list", annotations: { readOnlyHint: true } }]
          }
        };
      }
      if (tombstoningLastRecord) {
        return {
          jsonrpc: "2.0",
          id: req.rpc.id,
          result: {
            structuredContent: {
              records: [{ ticket_id: "TCK-1", deleted: true }],
              nextCursor: "cursor-3",
              hasMore: false
            }
          }
        };
      }
      callNum += 1;
      if (callNum === 1) {
        return {
          jsonrpc: "2.0",
          id: "1",
          result: {
            structuredContent: {
              records: [
                { ticket_id: "TCK-1", status: "open", assignee: "alice@acme.test", priority: 1 },
                { ticket_id: "TCK-2", status: "open", assignee: "bob-handle", priority: 2 }
              ],
              nextCursor: "cursor-1",
              hasMore: true
            }
          }
        };
      }
      return {
        jsonrpc: "2.0",
        id: "2",
        result: {
          structuredContent: {
            records: [{ ticket_id: "TCK-2", deleted: true }],
            nextCursor: "cursor-2",
            hasMore: false
          }
        }
      };
    });

    const metadataCache = new ProxyToolMetadataCache();
    const ingestion = new DatasetIngestionService({
      datasets,
      mcpServers: {
        getMcpServer: vi.fn().mockResolvedValue({
          serverId: "mcp-org-1",
          tenantId,
          name: "Org CRM",
          transport: "streamable_http",
          mode: "proxy",
          credentialScope: "organization",
          enabled: true,
          isPublished: true,
          version: 1,
          configHash: "cfg-int-1",
          upstreamUrl: "https://crm.example.test/mcp",
          upstreamAuth: null,
          toolCount: 1,
          tools: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        })
      },
      proxyToolMetadataCache: metadataCache,
      checkSyncAllowed: ({ tenantId: tId, datasetId: dsId, serverId, toolName }) =>
        policyGuard.checkDatasetSyncPolicy({ tenantId: tId, datasetId: dsId, serverId, toolName }),
      signingSecret: "b".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc
    });

    const executor: ApplicationExecutor = {
      engineVersion: APPLICATION_ENGINE_VERSION,
      templateVersion,
      executeDuckDb: vi.fn().mockResolvedValue({
        sandboxId: null,
        columns: [{ name: "ticket_id", type: "text" }],
        rows: [],
        fullRows: [],
        totalRowCount: 0,
        executorStartMs: 1,
        executorDurationMs: 5,
        outputBytes: 2,
        estimatedCostMicrousd: 1
      })
    };

    const worker = new ApplicationRunWorker({
      executors: ["e2b_duckdb"],
      db: appPool(),
      maintenanceDb: maintenancePool(),
      applications,
      datasets,
      ingestion,
      executor,
      policyGuard,
      logger: createSilentLogger()
    });
    await worker.syncTick();

    const detail = await datasets.getDatasetDetail(tenantId, restrictedDs.datasetId, { userId: owner1, role: "owner" });
    expect(detail?.dataset.lastCursor).toBe("cursor-2");
    expect(detail?.dataset.lastSyncStatus).toBe("succeeded");
    expect(detail?.syncRuns[0]?.rowsUpserted).toBe(2);
    expect(detail?.syncRuns[0]?.rowsDeleted).toBe(1);
    expect(detail?.dataset.latestSnapshot?.qualityTier).toBe("silver");

    const bytes = await datasets.readSnapshotBytes(detail!.snapshots[0]!);
    const parsed = parseCsvRecords(bytes.toString("utf8"));
    expect(parsed.rows.map((r) => r[0])).toEqual(["TCK-1"]);

    // Verify dataset_list restricted audit (M1) and last data_owner protection (M2)
    await datasets.upsertDatasetGrant(tenantId, restrictedDs.datasetId, { userId: owner2, role: "reader" }, owner1);
    await datasets.listDatasets(tenantId, { userId: owner2, role: "admin" });
    const listAudit = await withTenantScope(appPool(), tenantId, async (client) =>
      client.query<{ event_type: string }>(
        `SELECT event_type FROM audit_events
         WHERE tenant_id = $1 AND user_id = $2 AND event_type = 'application.restricted_dataset_accessed'
           AND payload->>'action' = 'dataset_list'`,
        [tenantId, owner2]
      )
    );
    expect(listAudit.rowCount).toBeGreaterThanOrEqual(1);
    await expect(
      datasets.upsertDatasetGrant(tenantId, restrictedDs.datasetId, { userId: owner1, role: "reader" }, owner1)
    ).rejects.toThrow(/last data_owner/i);
    await expect(datasets.deleteDatasetGrant(tenantId, restrictedDs.datasetId, owner1, owner1)).rejects.toThrow(
      /last data_owner/i
    );

    // Verify sync lease reclamation & fencing token enforcement (H6)
    const syncRun1 = detail!.syncRuns[0]!;
    const secondStart = await datasets.startSyncRun(tenantId, restrictedDs.datasetId, {
      onlyIfDue: false,
      leaseOwner: "worker-a",
      leaseDurationMs: 60_000
    });
    expect(secondStart && "syncRun" in secondStart && secondStart.syncRun.fencingToken).toBe(2);
    // Simulate expired lease so worker-b can reclaim it with fencing_token = 3
    await withTenantScope(appPool(), tenantId, async (client) =>
      client.query(
        `UPDATE dataset_sync_runs SET lease_expires_at = NOW() - INTERVAL '1 minute'
         WHERE tenant_id = $1 AND sync_run_id = $2`,
        [tenantId, (secondStart as { syncRun: { syncRunId: string } }).syncRun.syncRunId]
      )
    );
    const reclaimed = await datasets.startSyncRun(tenantId, restrictedDs.datasetId, {
      onlyIfDue: false,
      leaseOwner: "worker-b",
      leaseDurationMs: 60_000
    });
    expect(reclaimed && "syncRun" in reclaimed && reclaimed.syncRun.fencingToken).toBe(3);
    // Stale worker finishing run with fencing_token 1 cannot mutate the reclaimed run
    await expect(
      datasets.finishSyncNoChanges(
        tenantId,
        restrictedDs.datasetId,
        (reclaimed as { syncRun: { syncRunId: string } }).syncRun.syncRunId,
        "cursor-stale",
        60,
        owner1,
        1,
        { snapshotId: detail!.snapshots[0]!.snapshotId, sourceVerifiedAt: new Date() }
      )
    ).rejects.toThrow(/fencing|lease/i);
    expect(syncRun1.syncRunId).toBeTruthy();

    // Production scheduler (worker.syncTick()) reclaims an expired 'running' lease AND reconciles deleting the last remaining row (H6 + tombstone regression)
    await withTenantScope(appPool(), tenantId, async (client) => {
      await client.query(
        `UPDATE dataset_sync_runs SET lease_expires_at = NOW() - INTERVAL '1 minute'
         WHERE tenant_id = $1 AND sync_run_id = $2`,
        [tenantId, (reclaimed as { syncRun: { syncRunId: string } }).syncRun.syncRunId]
      );
      await client.query(
        `UPDATE datasets
         SET last_sync_status = 'running', next_sync_at = NOW() - INTERVAL '1 minute',
             sync_consecutive_failures = 0 -- A first lost lease retries at once.
         WHERE tenant_id = $1 AND dataset_id = $2`,
        [tenantId, restrictedDs.datasetId]
      );
    });
    tombstoningLastRecord = true;
    await worker.syncTick();
    const afterWorkerReclaim = await datasets.getDatasetDetail(tenantId, restrictedDs.datasetId, { userId: owner1, role: "owner" });
    expect(afterWorkerReclaim?.dataset.lastSyncStatus).toBe("succeeded");
    expect(afterWorkerReclaim?.dataset.lastCursor).toBe("cursor-3");
    expect(afterWorkerReclaim?.dataset.latestSnapshot?.rowCount).toBe(0);
    expect(
      afterWorkerReclaim?.dataset.latestSnapshot?.schema.find((c) => c.name === "priority")?.type
    ).toBe("integer");
    expect(afterWorkerReclaim?.syncRuns[0]?.rowsDeleted).toBe(1);

    // An approved application can consume the empty 0-row proxy_mcp snapshot without failing invalid_dataset_values
    const emptySnapshotBytes = await datasets.readSnapshotBytes(afterWorkerReclaim!.snapshots[0]!);
    expect(() =>
      validateInputCsvContent(emptySnapshotBytes, { requiredNonNullColumns: ["ticket_id"] })
    ).toThrow(/at least one data row/i);
    expect(() =>
      validateInputCsvContent(emptySnapshotBytes, { requiredNonNullColumns: ["ticket_id"], allowEmpty: true })
    ).not.toThrow();

    const proxyApp = await applications.createApplication(
      tenantId,
      { slug: "proxy-consumer-app", name: "Proxy Consumer", scheduleCron: "0 8 * * *", scheduleTimezone: "UTC" },
      owner1
    );
    const proxyManifest = {
      inputs: [{ alias: "tickets", datasetId: restrictedDs.datasetId, requiredColumns: ["ticket_id"], requiredNonNullColumns: ["ticket_id"] }],
      outputColumns: [{ name: "ticket_id", type: "text" as const }],
      maxOutputRows: 100,
      declaredActions: [],
      limits: { timeoutMs: 30_000, memoryMb: 256, threads: 1 },
      executor: "e2b_duckdb" as const
    };
    const proxyDraft = await applications.createDraftRelease(
      tenantId,
      proxyApp.applicationId,
      { sqlQuery: "SELECT ticket_id FROM tickets ORDER BY ticket_id", manifest: proxyManifest, metricDefinition: "Proxy tickets" },
      owner1,
      { userId: owner1, role: "owner" }
    );
    await applications.submitReleaseForApproval(tenantId, proxyApp.applicationId, proxyDraft.releaseId, owner1, {
      userId: owner1,
      role: "owner"
    });
    await applications.approveRelease(
      tenantId,
      proxyApp.applicationId,
      proxyDraft.releaseId,
      { userId: owner2, role: "owner", coolingOffMs: 0, verifyStepUp: async () => true, authorizeDatasets: true },
      { expectedRevisionHash: proxyDraft.revisionHash }
    );
    const proxyRun = await applications.enqueueRun(tenantId, proxyApp.applicationId, {
      triggerKind: "manual",
      humanPresence: true,
      initiatedByUserId: owner1,
      timezone: "UTC",
      viewer: { userId: owner1, role: "owner" }
    });
    await worker.tick();
    const afterEmptyConsumer = await applications.getApplicationDetail(tenantId, proxyApp.applicationId, {
      userId: owner1,
      role: "owner"
    });
    expect(afterEmptyConsumer?.recentRuns.find((r) => r.runId === proxyRun.runId)?.status).toBe("succeeded");
    expect(afterEmptyConsumer?.currentOutput?.rowCount).toBe(0);

    // Verify local_duckdb executor runtime descriptor selects independent localTemplateVersion (M9)
    const localApps = new ApplicationStore(appPool(), {
      engineVersion: APPLICATION_ENGINE_VERSION,
      templateVersion,
      localTemplateVersion: "local-tpl-v2"
    });
    const localDs = await datasets.createDataset(tenantId, { name: "Local CSV", sourceKind: "csv_upload" }, owner1);
    const localSnap = await datasets.uploadCsvSnapshot(
      tenantId,
      localDs.datasetId,
      Buffer.from("ticket_id,hours_since_update\nTCK-L1,200\n", "utf8"),
      { uploadedByUserId: owner1, sourceSnapshotAt: new Date("2026-12-20T00:00:00Z") }
    );
    const localManifest = {
      inputs: [{ alias: "tickets", datasetId: localDs.datasetId, requiredColumns: ["ticket_id", "hours_since_update"] }],
      outputColumns: [
        { name: "ticket_id", type: "text" as const },
        { name: "hours_since_update", type: "integer" as const }
      ],
      maxOutputRows: 100,
      declaredActions: [],
      limits: { timeoutMs: 30_000, memoryMb: 256, threads: 1 },
      executor: "local_duckdb" as const
    };
    const localCreatedApp = await localApps.createApplication(
      tenantId,
      {
        slug: "local-executor-app",
        name: "Local Executor App",
        scheduleCron: "0 8 * * *",
        scheduleTimezone: "UTC",
        maxExecutorMsPerDay: 60_000
      },
      owner1
    );
    const localDraft = await localApps.createDraftRelease(
      tenantId,
      localCreatedApp.applicationId,
      {
        sqlQuery: "SELECT ticket_id, hours_since_update FROM tickets ORDER BY ticket_id",
        manifest: localManifest,
        metricDefinition: "Local tickets"
      },
      owner1
    );
    expect(localDraft.templateVersion).toBe("local-tpl-v2");
    expect(localSnap.version).toBe(1);

    // Verify TestRunner authorizes fixture datasets referenced across the application even when executing a standard release (H3)
    await localApps.createDraftRelease(
      tenantId,
      localCreatedApp.applicationId,
      {
        sqlQuery: "SELECT ticket_id FROM tickets ORDER BY ticket_id",
        manifest: {
          ...localManifest,
          inputs: [{ alias: "tickets", datasetId: restrictedDs.datasetId, requiredColumns: ["ticket_id"] }],
          outputColumns: [{ name: "ticket_id", type: "text" as const }]
        },
        metricDefinition: "Restricted sibling release"
      },
      owner1
    );
    await applications.createTestCase(
      tenantId,
      localCreatedApp.applicationId,
      {
        name: "Restricted fixture case",
        referenceTime: new Date("2026-12-20T08:00:00Z"),
        timezone: "UTC",
        fixtureInputs: [
          {
            alias: "tickets",
            format: "csv",
            csvText: "ticket_id,hours_since_update\nTCK-R1,200\n"
          }
        ],
        expectedColumns: localManifest.outputColumns,
        expectedRows: [{ ticket_id: "TCK-R1", hours_since_update: 200 }]
      },
      owner1
    );
    await datasets.deleteDatasetGrant(tenantId, restrictedDs.datasetId, owner2, owner1);
    const restrictedRunner = new ApplicationTestRunner({
      applications: localApps,
      executor: {
        ...executor,
        getRuntimeDescriptor: (kind) => ({
          engineVersion: APPLICATION_ENGINE_VERSION,
          templateVersion: kind === "local_duckdb" ? "local-tpl-v2" : templateVersion
        })
      },
      assertReadableDatasets: (tId, ids, viewer, ctx) => datasets.assertReadableDatasets(tId, ids, viewer, ctx)
    });
    await expect(
      restrictedRunner.runReleaseTests(tenantId, localCreatedApp.applicationId, localDraft.releaseId, owner2, {
        userId: owner2,
        role: "admin"
      })
    ).rejects.toBeInstanceOf(DatasetAccessDeniedError);

    // Verify member removal + controlled ownerless restricted dataset recovery (M2)
    await superuserPool().query(
      `UPDATE tenant_memberships SET role = 'owner' WHERE tenant_id = $1 AND user_id = $2`,
      [tenantId, owner2]
    );
    // Keep applications assigned while exercising the separate orphaned
    // dataset recovery path directly at the store boundary.
    await withSecurityChange(appPool(), tenantId, IGNORE_SECURITY_CHANGE, async (client, change) => {
      await client.query("UPDATE applications SET maintainer_user_id=$3 WHERE tenant_id=$1 AND maintainer_user_id=$2",
        [tenantId,owner1,owner2]);
      return removeTenantMember(change, owner1);
    });
    const recoveredGrant = await datasets.upsertDatasetGrant(
      tenantId,
      restrictedDs.datasetId,
      { userId: owner2, role: "data_owner" },
      { userId: owner2, role: "owner" }
    );
    expect(recoveredGrant.role).toBe("data_owner");

    // Verify DEFERRABLE INITIALLY DEFERRED bidirectional FKs allow clean tenant cascade delete (M7)
    await expect(superuserPool().query(`DELETE FROM tenants WHERE tenant_id = $1`, [tenantId])).resolves.toBeDefined();
  });
});
