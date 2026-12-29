import type {
  ApplicationManifest,
  ApplicationReleaseRecord,
  ApplicationTestCaseRecord,
  ApplicationTestFixtureInput,
  ApplicationTestResultRecord
} from "@cogniplane/shared-types";
import type { PoolClient } from "pg";

import { type Pool, withTenantScope } from "../../lib/db.js";
import { uuidv7 } from "../../lib/uuid.js";
import { AuditEventStore } from "../audit-event-store.js";
import { ApplicationDomainError, assertLiveManagerInTx } from "./application-errors.js";
import { recordRunEventInTx } from "./application-run-events.js";
import {
  getDailyUsedAndReservedMsInTx,
  mapApplication,
  mapErrorReport,
  mapRelease,
  mapTestCase,
  mapTestResult
} from "./application-store-mappers.js";
import { assertReadableDatasetsInTx, type DatasetViewer } from "./dataset-store.js";

async function authorizeTestCaseChangeInTx(
  client: PoolClient,
  tenantId: string,
  applicationId: string,
  actorUserId: string,
  viewer: DatasetViewer | undefined,
  action: "test_case_create" | "error_report_convert" | "test_fixture_erase"
): Promise<void> {
  await assertLiveManagerInTx(client, tenantId, { userId: actorUserId, securityVersion: viewer?.securityVersion });
  const appRes = await client.query<{ builder_dataset_id: string | null }>(
    `SELECT builder_dataset_id FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR SHARE`,
    [tenantId, applicationId]
  );
  if (appRes.rowCount === 0) {
    throw new ApplicationDomainError(404, "application_not_found", "Application not found.");
  }
  const builderSource = appRes.rows[0]!.builder_dataset_id;
  if (!viewer && !builderSource) return;
  const relRes = await client.query<{ manifest_json: ApplicationManifest | null }>(
    `SELECT manifest_json FROM application_releases
     WHERE tenant_id = $1 AND application_id = $2`,
    [tenantId, applicationId]
  );
  const datasetIds = relRes.rows.flatMap((row) =>
    Array.isArray(row.manifest_json?.inputs) ? row.manifest_json.inputs.map((i) => i.datasetId) : []
  );
  if (builderSource) datasetIds.push(builderSource);
  await assertReadableDatasetsInTx(client, tenantId, datasetIds, { userId: actorUserId }, {
    action,
    applicationId
  });
}

/**
 * Persistence for governed application test cases, fixtures, and sandboxed
 * test-execution reservations/results.
 */
export class ApplicationTestStore {
  constructor(private readonly db: Pool) {}

  /**
   * Atomically checks application active status, release state/mandate/hash,
   * active test fixture availability, and unified daily executor budget before
   * starting a sandboxed test case execution (H2, H3).
   */
  async reserveTestCaseExecution(
    tenantId: string,
    input: {
      applicationId: string;
      releaseId: string;
      testCaseId: string;
      expectedRevisionHash: string;
      reserveMs: number;
    }
  ): Promise<{ executionId: string }> {
    const executionId = uuidv7();
    // Reclaim any stale abandoned test reservations in their own committed TX
    // FIRST so a subsequent daily_budget_exceeded rollback never undoes cleanup (H2).
    await withTenantScope(this.db, tenantId, async (client) => {
      const abandonedRes = await client.query<{ sandbox_id: string | null }>(
        `UPDATE application_test_executions
         SET status = 'failed',
             executor_duration_ms = COALESCE(executor_duration_ms, reserved_ms),
             reserved_ms = 0,
             finished_at = COALESCE(finished_at, now())
         WHERE tenant_id = $1
           AND application_id = $2
           AND status = 'running'
           AND started_at < now() - make_interval(secs => GREATEST(60.0, reserved_ms / 1000.0 + 120.0))
         RETURNING sandbox_id`,
        [tenantId, input.applicationId]
      );
      const abandonedSandboxes = abandonedRes.rows
        .map((r) => r.sandbox_id)
        .filter((s): s is string => typeof s === "string" && s.length > 0);
      if (abandonedSandboxes.length > 0) {
        await client.query(
          `INSERT INTO application_sandbox_cleanup (tenant_id, sandbox_id, attempts, next_attempt_at, last_error)
           SELECT $1, id, 0, now() + INTERVAL '5 seconds', 'test_execution_abandoned'
           FROM unnest($2::text[]) AS id
           ON CONFLICT DO NOTHING`,
          [tenantId, abandonedSandboxes]
        );
      }
    });

    return withTenantScope(this.db, tenantId, async (client) => {
      const appRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR UPDATE`,
        [tenantId, input.applicationId]
      );
      if (appRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "application_not_found", "Application not found.");
      }
      const app = mapApplication(appRes.rows[0]!);
      if (app.status !== "active") {
        throw new ApplicationDomainError(
          409,
          "application_not_active",
          "Cannot run tests when the application is suspended or archived."
        );
      }

      const relRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_releases
         WHERE tenant_id = $1 AND application_id = $2 AND release_id = $3`,
        [tenantId, input.applicationId, input.releaseId]
      );
      if (relRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "release_not_found", "Release not found.");
      }
      const rel = mapRelease(relRes.rows[0]!, true);
      if (rel.status !== "draft" && rel.status !== "pending_approval" && rel.status !== "approved") {
        throw new ApplicationDomainError(
          409,
          "invalid_release_state",
          `Cannot execute test suite against a release in state "${rel.status}".`
        );
      }
      if (rel.revisionHash !== input.expectedRevisionHash || rel.mandateVersion !== app.mandateVersion) {
        throw new ApplicationDomainError(
          409,
          "mandate_or_release_changed",
          "Release digest or mandate version is no longer current for this application."
        );
      }

      const tcRes = await client.query<{ status: string; fixture_id: string | null }>(
        `SELECT status, fixture_id
         FROM application_test_cases
         WHERE tenant_id = $1 AND application_id = $2 AND test_case_id = $3
         FOR UPDATE`,
        [tenantId, input.applicationId, input.testCaseId]
      );
      if (tcRes.rowCount === 0 || tcRes.rows[0]!.status !== "active" || !tcRes.rows[0]!.fixture_id) {
        throw new ApplicationDomainError(
          409,
          "test_case_unavailable",
          "Test case or fixture is no longer active."
        );
      }

      if (app.maxExecutorMsPerDay != null) {
        const usedAndReservedMs = await getDailyUsedAndReservedMsInTx(client, tenantId, input.applicationId);
        if (usedAndReservedMs + input.reserveMs > app.maxExecutorMsPerDay) {
          throw new ApplicationDomainError(
            429,
            "daily_budget_exceeded",
            "Daily executor duration budget exceeded for running this test case."
          );
        }
      }

      await client.query(
        `INSERT INTO application_test_executions (
           tenant_id, execution_id, application_id, release_id, test_case_id,
           status, reserved_ms, started_at
         )
         VALUES ($1, $2, $3, $4, $5, 'running', $6, now())`,
        [tenantId, executionId, input.applicationId, input.releaseId, input.testCaseId, input.reserveMs]
      );
      return { executionId };
    });
  }

  async attachTestSandbox(tenantId: string, executionId: string, sandboxId: string): Promise<void> {
    await withTenantScope(this.db, tenantId, async (client) => {
      const upd = await client.query<{ execution_id: string }>(
        `UPDATE application_test_executions
         SET sandbox_id = $3
         WHERE tenant_id = $1 AND execution_id = $2 AND status = 'running'
         RETURNING execution_id`,
        [tenantId, executionId, sandboxId]
      );
      if (upd.rowCount === 0) {
        throw new ApplicationDomainError(409, "mandate_revoked", "Test execution was cancelled before sandbox attachment.");
      }
    });
  }

  async completeTestExecution(
    tenantId: string,
    executionId: string,
    status: "completed" | "failed",
    durationMs: number
  ): Promise<void> {
    await withTenantScope(this.db, tenantId, async (client) => {
      await client.query(
        `UPDATE application_test_executions
         SET status = $3,
             reserved_ms = 0,
             executor_duration_ms = COALESCE(executor_duration_ms, $4),
             finished_at = COALESCE(finished_at, now())
         WHERE tenant_id = $1 AND execution_id = $2 AND status = 'running'`,
        [tenantId, executionId, status, Math.max(0, durationMs)]
      );
    });
  }

  async getRelease(
    tenantId: string,
    applicationId: string,
    releaseId: string
  ): Promise<ApplicationReleaseRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_releases
         WHERE tenant_id = $1 AND application_id = $2 AND release_id = $3`,
        [tenantId, applicationId, releaseId]
      );
      return res.rowCount ? mapRelease(res.rows[0]!, true) : null;
    });
  }

  async listTestCases(tenantId: string, applicationId: string): Promise<ApplicationTestCaseRecord[]> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT tc.*, f.inputs_json, f.erased_at
         FROM application_test_cases tc
         LEFT JOIN application_test_fixtures f
           ON f.tenant_id = tc.tenant_id AND f.application_id = tc.application_id AND f.fixture_id = tc.fixture_id
         WHERE tc.tenant_id = $1 AND tc.application_id = $2
         ORDER BY tc.created_at DESC`,
        [tenantId, applicationId]
      );
      return res.rows.map(mapTestCase);
    });
  }

  async createTestCase(
    tenantId: string,
    applicationId: string,
    input: {
      name: string;
      description?: string;
      referenceTime: Date;
      timezone?: string;
      fixtureInputs: ApplicationTestFixtureInput[];
      expectedColumns: ApplicationTestCaseRecord["expectedColumns"];
      expectedRows: Array<Record<string, unknown>>;
    },
    actorUserId: string,
    viewer?: DatasetViewer
  ): Promise<ApplicationTestCaseRecord> {
    const fixtureId = uuidv7();
    const testCaseId = uuidv7();
    return withTenantScope(this.db, tenantId, async (client) => {
      await authorizeTestCaseChangeInTx(client, tenantId, applicationId, actorUserId, viewer, "test_case_create");

      await client.query(
        `INSERT INTO application_test_fixtures (tenant_id, fixture_id, application_id, inputs_json, created_by_user_id)
         VALUES ($1, $2, $3, $4::jsonb, $5)`,
        [tenantId, fixtureId, applicationId, JSON.stringify(input.fixtureInputs), actorUserId]
      );

      const ins = await client.query<Record<string, unknown>>(
        `INSERT INTO application_test_cases (
           tenant_id, test_case_id, application_id, name, description, status,
           fixture_id, reference_time, timezone, expected_columns_json, expected_rows_json,
           created_by_user_id, reviewed_by_user_id, reviewed_at
         )
         VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $8, $9::jsonb, $10::jsonb, $11, $11, now())
         RETURNING *`,
        [
          tenantId,
          testCaseId,
          applicationId,
          input.name,
          input.description ?? "",
          fixtureId,
          input.referenceTime,
          input.timezone ?? "UTC",
          JSON.stringify(input.expectedColumns),
          JSON.stringify(input.expectedRows),
          actorUserId
        ]
      );

      await AuditEventStore.createInTransaction(client, {
        tenantId,
        sessionId: null,
        userId: actorUserId,
        type: "application.test_case_created",
        payload: { applicationId, testCaseId, fixtureId, name: input.name }
      });

      return mapTestCase({ ...ins.rows[0]!, inputs_json: input.fixtureInputs, erased_at: null });
    });
  }

  async convertErrorReportToTestCase(
    tenantId: string,
    applicationId: string,
    reportId: string,
    input: {
      name: string;
      description?: string;
      referenceTime: Date;
      timezone?: string;
      fixtureInputs: ApplicationTestFixtureInput[];
      expectedColumns: ApplicationTestCaseRecord["expectedColumns"];
      expectedRows: Array<Record<string, unknown>>;
    },
    actorUserId: string,
    viewer?: DatasetViewer
  ): Promise<ApplicationTestCaseRecord> {
    const fixtureId = uuidv7();
    const testCaseId = uuidv7();
    return withTenantScope(this.db, tenantId, async (client) => {
      await authorizeTestCaseChangeInTx(client, tenantId, applicationId, actorUserId, viewer, "error_report_convert");

      const repRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_error_reports
         WHERE tenant_id = $1 AND application_id = $2 AND report_id = $3
         FOR UPDATE`,
        [tenantId, applicationId, reportId]
      );
      if (repRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "error_report_not_found", "Error report not found.");
      }
      const rep = mapErrorReport(repRes.rows[0]!);
      if (rep.status === "resolved" || rep.status === "dismissed") {
        throw new ApplicationDomainError(
          409,
          "invalid_error_report_state",
          `Cannot convert an error report in state "${rep.status}".`
        );
      }

      const existingCaseRes = await client.query<{ test_case_id: string }>(
        `SELECT test_case_id
         FROM application_test_cases
         WHERE tenant_id = $1 AND application_id = $2 AND source_error_report_id = $3 AND status = 'active'
         LIMIT 1`,
        [tenantId, applicationId, reportId]
      );
      if (existingCaseRes.rowCount && existingCaseRes.rowCount > 0) {
        throw new ApplicationDomainError(
          409,
          "duplicate_test_case_for_report",
          "This error report already has an active regression test case."
        );
      }

      await client.query(
        `INSERT INTO application_test_fixtures (tenant_id, fixture_id, application_id, inputs_json, created_by_user_id)
         VALUES ($1, $2, $3, $4::jsonb, $5)`,
        [tenantId, fixtureId, applicationId, JSON.stringify(input.fixtureInputs), actorUserId]
      );

      const ins = await client.query<Record<string, unknown>>(
        `INSERT INTO application_test_cases (
           tenant_id, test_case_id, application_id, name, description, status,
           source_error_report_id, fixture_id, reference_time, timezone,
           expected_columns_json, expected_rows_json,
           created_by_user_id, reviewed_by_user_id, reviewed_at
         )
         VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $12, now())
         RETURNING *`,
        [
          tenantId,
          testCaseId,
          applicationId,
          input.name,
          input.description ?? "",
          reportId,
          fixtureId,
          input.referenceTime,
          input.timezone ?? "UTC",
          JSON.stringify(input.expectedColumns),
          JSON.stringify(input.expectedRows),
          actorUserId
        ]
      );

      await client.query(
        `UPDATE application_error_reports
         SET status = CASE WHEN status = 'open' THEN 'triaged' ELSE status END
         WHERE tenant_id = $1 AND application_id = $2 AND report_id = $3`,
        [tenantId, applicationId, reportId]
      );

      await recordRunEventInTx(client, {
        tenantId,
        runId: rep.runId,
        eventType: "test_case.created_from_error_report",
        attributes: { reportId, testCaseId }
      });

      await AuditEventStore.createInTransaction(client, {
        tenantId,
        sessionId: null,
        userId: actorUserId,
        type: "application.error_report_converted",
        payload: { applicationId, reportId, testCaseId, fixtureId }
      });

      return mapTestCase({ ...ins.rows[0]!, inputs_json: input.fixtureInputs, erased_at: null });
    });
  }

  async eraseTestFixture(
    tenantId: string,
    applicationId: string,
    testCaseId: string,
    actorUserId: string,
    viewer?: DatasetViewer
  ): Promise<ApplicationTestCaseRecord> {
    return withTenantScope(this.db, tenantId, async (client) => {
      await authorizeTestCaseChangeInTx(client, tenantId, applicationId, actorUserId, viewer, "test_fixture_erase");
      const tcRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_test_cases
         WHERE tenant_id = $1 AND application_id = $2 AND test_case_id = $3
         FOR UPDATE`,
        [tenantId, applicationId, testCaseId]
      );
      if (tcRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "test_case_not_found", "Test case not found.");
      }
      const existingFixtureId = tcRes.rows[0]!.fixture_id ? String(tcRes.rows[0]!.fixture_id) : null;

      // Principle 12: erasing a fixture removes all fixture-derived payloads
      // (inputs, expected rows, actual rows, diff summaries, and error messages)
      // and marks the test case 'unavailable' without modifying any release.
      const upd = await client.query<Record<string, unknown>>(
        `UPDATE application_test_cases
         SET status = 'unavailable', fixture_id = NULL, expected_rows_json = '[]'::jsonb, updated_at = now()
         WHERE tenant_id = $1 AND application_id = $2 AND test_case_id = $3
         RETURNING *`,
        [tenantId, applicationId, testCaseId]
      );

      if (existingFixtureId) {
        // Removing a new failing case must not restore an older approval.
        await client.query(
          "UPDATE applications SET publication_epoch=publication_epoch+1 WHERE tenant_id=$1 AND application_id=$2",
          [tenantId, applicationId]
        );
        await client.query(
          `UPDATE application_test_fixtures
           SET inputs_json = '[]'::jsonb, erased_at = now()
           WHERE tenant_id = $1 AND application_id = $2 AND fixture_id = $3`,
          [tenantId, applicationId, existingFixtureId]
        );
      }

      await client.query(
        `UPDATE application_test_results
         SET actual_rows_json = '[]'::jsonb,
             actual_row_count = 0,
             diff_summary = 'Fixture erased',
             error_message = NULL
         WHERE tenant_id = $1 AND application_id = $2 AND test_case_id = $3`,
        [tenantId, applicationId, testCaseId]
      );

      await AuditEventStore.createInTransaction(client, {
        tenantId,
        sessionId: null,
        userId: actorUserId,
        type: "application.test_fixture_erased",
        payload: { applicationId, testCaseId, fixtureId: existingFixtureId }
      });

      return mapTestCase({ ...upd.rows[0]!, inputs_json: [], erased_at: new Date().toISOString() });
    });
  }

  async recordTestResult(
    tenantId: string,
    input: {
      executionId: string;
      applicationId: string;
      releaseId: string;
      testCaseId: string;
      revisionHash: string;
      passed: boolean;
      actualRowCount: number;
      actualRows: Array<Record<string, unknown>>;
      diffSummary: string;
      durationMs: number;
      errorMessage?: string | null;
      actorUserId: string;
    }
  ): Promise<ApplicationTestResultRecord> {
    const resultId = uuidv7();
    return withTenantScope(this.db, tenantId, async (client) => {
      const appRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM applications WHERE tenant_id = $1 AND application_id = $2 FOR SHARE`,
        [tenantId, input.applicationId]
      );
      if (appRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "application_not_found", "Application not found.");
      }
      const app = mapApplication(appRes.rows[0]!);
      if (app.status !== "active") {
        throw new ApplicationDomainError(
          409,
          "application_not_active",
          "Cannot record test result because application is suspended or archived."
        );
      }

      const relRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM application_releases WHERE tenant_id = $1 AND application_id = $2 AND release_id = $3 FOR SHARE`,
        [tenantId, input.applicationId, input.releaseId]
      );
      if (relRes.rowCount === 0) {
        throw new ApplicationDomainError(404, "release_not_found", "Release not found.");
      }
      const rel = mapRelease(relRes.rows[0]!, true);
      if (
        (rel.status !== "draft" && rel.status !== "pending_approval" && rel.status !== "approved") ||
        rel.revisionHash !== input.revisionHash ||
        rel.mandateVersion !== app.mandateVersion
      ) {
        throw new ApplicationDomainError(
          409,
          "mandate_or_release_changed",
          "Cannot record test result because release state, digest, or mandate changed."
        );
      }

      const tcRes = await client.query<{ status: string; fixture_id: string | null }>(
        `SELECT status, fixture_id
         FROM application_test_cases
         WHERE tenant_id = $1 AND application_id = $2 AND test_case_id = $3
         FOR UPDATE`,
        [tenantId, input.applicationId, input.testCaseId]
      );
      if (tcRes.rowCount === 0 || tcRes.rows[0]!.status !== "active" || !tcRes.rows[0]!.fixture_id) {
        throw new ApplicationDomainError(
          409,
          "test_case_unavailable",
          "Cannot record result because the test case or its fixture was erased."
        );
      }

      const execRes = await client.query<{ status: string }>(
        `SELECT status FROM application_test_executions
         WHERE tenant_id = $1
           AND application_id = $2
           AND execution_id = $3
           AND release_id = $4
           AND test_case_id = $5
         FOR UPDATE`,
        [tenantId, input.applicationId, input.executionId, input.releaseId, input.testCaseId]
      );
      if (execRes.rowCount === 0 || execRes.rows[0]!.status !== "running") {
        throw new ApplicationDomainError(
          409,
          "mandate_revoked",
          "Test execution was cancelled or already settled before result persistence."
        );
      }
      await client.query(
        `UPDATE application_test_executions
         SET status = $6,
             reserved_ms = 0,
             executor_duration_ms = COALESCE(executor_duration_ms, LEAST(reserved_ms, $7)),
             finished_at = COALESCE(finished_at, now())
         WHERE tenant_id = $1
           AND application_id = $2
           AND execution_id = $3
           AND release_id = $4
           AND test_case_id = $5
           AND status = 'running'`,
        [
          tenantId,
          input.applicationId,
          input.executionId,
          input.releaseId,
          input.testCaseId,
          input.errorMessage ? "failed" : "completed",
          Math.max(0, input.durationMs)
        ]
      );

      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO application_test_results (
           tenant_id, result_id, application_id, release_id, test_case_id, revision_hash,
           passed, actual_row_count, actual_rows_json, diff_summary, duration_ms, error_message, executed_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, now())
         ON CONFLICT (tenant_id, release_id, test_case_id)
         DO UPDATE SET
           evidence_epoch = application_test_results.evidence_epoch + CASE WHEN
             (application_test_results.passed,application_test_results.actual_row_count,application_test_results.actual_rows_json)
             IS DISTINCT FROM (EXCLUDED.passed,EXCLUDED.actual_row_count,EXCLUDED.actual_rows_json) THEN 1 ELSE 0 END,
           result_id = EXCLUDED.result_id,
           revision_hash = EXCLUDED.revision_hash,
           passed = EXCLUDED.passed,
           actual_row_count = EXCLUDED.actual_row_count,
           actual_rows_json = EXCLUDED.actual_rows_json,
           diff_summary = EXCLUDED.diff_summary,
           duration_ms = EXCLUDED.duration_ms,
           error_message = EXCLUDED.error_message,
           executed_at = now()
         RETURNING *`,
        [
          tenantId,
          resultId,
          input.applicationId,
          input.releaseId,
          input.testCaseId,
          input.revisionHash,
          input.passed,
          input.actualRowCount,
          JSON.stringify(input.actualRows),
          input.diffSummary,
          input.durationMs,
          input.errorMessage ?? null
        ]
      );

      await AuditEventStore.createInTransaction(client, {
        tenantId,
        sessionId: null,
        userId: input.actorUserId,
        type: "application.test_case_executed",
        payload: {
          applicationId: input.applicationId,
          releaseId: input.releaseId,
          testCaseId: input.testCaseId,
          passed: input.passed
        }
      });

      return mapTestResult(res.rows[0]!);
    });
  }
}
