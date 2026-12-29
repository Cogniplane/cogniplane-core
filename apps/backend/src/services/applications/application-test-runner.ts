import { Buffer } from "node:buffer";
import type {
  ApplicationReleaseRecord,
  ApplicationTestCaseRecord,
  ApplicationTestResultRecord
} from "@cogniplane/shared-types";

import { type applicationCapacity, requireExecutor } from "./execution-capacity.js";
import { ApplicationExecutorError, type ApplicationExecutor } from "./application-executor.js";
import type { ApplicationPolicyGuard } from "./application-policy.js";
import {
  ApplicationOutputContractError,
  validateExecutionOutputAgainstManifest,
  verifyReleaseRuntimeAndHash
} from "./application-sql.js";
import { ApplicationDomainError, type ApplicationStore } from "./application-store.js";
import { hasRequiredColumns, inputTypes, validTimestamp } from "./input-contract.js";
import { inspectCsvBuffer, CsvValidationError, type DatasetViewer, validateInputCsvContent } from "./dataset-store.js";

const MAX_TEST_SUITE_CASES = 20;

function normalizeCellForCompare(value: unknown, colType: ApplicationTestCaseRecord["expectedColumns"][number]["type"]): unknown {
  // DOUBLE has 15 reliable decimal digits. Compare number cells at the
  // same precision as the report. Preserve integer values exactly.
  if (colType === "number" && typeof value === "number" && !Number.isInteger(value)) {
    return Number(value.toPrecision(15));
  }
  if (colType === "timestamp" && typeof value === "string") {
    if (!validTimestamp(value)) throw new ApplicationOutputContractError("Invalid timestamp in the synthetic test.");
    return Date.parse(value);
  }
  return value;
}

function deepValueEquals(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, idx) => deepValueEquals(item, b[idx]));
  }
  if (typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const aKeys = Object.keys(a as Record<string, unknown>).sort();
    const bKeys = Object.keys(b as Record<string, unknown>).sort();
    if (aKeys.length !== bKeys.length || !aKeys.every((k, idx) => k === bKeys[idx])) {
      return false;
    }
    return aKeys.every((k) =>
      deepValueEquals((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])
    );
  }
  return false;
}

function compareExpectedRows(
  actualRows: Array<Record<string, unknown>>,
  totalRowCount: number,
  expectedRows: Array<Record<string, unknown>>,
  expectedColumns: ApplicationTestCaseRecord["expectedColumns"],
  manifestOutputColumns: ApplicationReleaseRecord["manifest"]["outputColumns"]
): { passed: boolean; diffSummary: string } {
  if (expectedColumns.length !== manifestOutputColumns.length) {
    return {
      passed: false,
      diffSummary: `Expected column count (${expectedColumns.length}) does not match candidate manifest outputColumns (${manifestOutputColumns.length}).`
    };
  }
  for (let i = 0; i < manifestOutputColumns.length; i += 1) {
    const cand = manifestOutputColumns[i]!;
    const exp = expectedColumns[i]!;
    if (cand.name !== exp.name || cand.type !== exp.type) {
      return {
        passed: false,
        diffSummary: `Expected column ${i + 1} (${exp.name}: ${exp.type}) does not match candidate output (${cand.name}: ${cand.type}).`
      };
    }
  }

  if (totalRowCount !== actualRows.length) {
    return {
      passed: false,
      diffSummary: `Output exceeded inspection buffer (${totalRowCount} total rows vs ${actualRows.length} materialized rows); cannot confirm regression equality.`
    };
  }
  if (actualRows.length !== expectedRows.length) {
    return {
      passed: false,
      diffSummary: `Expected ${expectedRows.length} row(s), got ${totalRowCount} row(s).`
    };
  }
  for (let i = 0; i < expectedRows.length; i += 1) {
    const expRow = expectedRows[i]!;
    const actRow = actualRows[i]!;
    const expKeys = Object.keys(expRow);
    const expColSet = new Set(expectedColumns.map((c) => c.name));
    const extraExpKey = expKeys.find((k) => !expColSet.has(k));
    if (extraExpKey !== undefined) {
      return {
        passed: false,
        diffSummary: `Expected row ${i + 1} declares undeclared column "${extraExpKey}" outside expectedColumns.`
      };
    }
    for (const col of expectedColumns) {
      if (!Object.prototype.hasOwnProperty.call(expRow, col.name)) {
        return {
          passed: false,
          diffSummary: `Expected row ${i + 1} is missing declared column "${col.name}".`
        };
      }
      if (!Object.prototype.hasOwnProperty.call(actRow, col.name)) {
        return {
          passed: false,
          diffSummary: `Actual row ${i + 1} is missing declared column "${col.name}".`
        };
      }
      const expVal = normalizeCellForCompare(expRow[col.name], col.type);
      const actVal = normalizeCellForCompare(actRow[col.name], col.type);
      if (!deepValueEquals(actVal, expVal)) {
        return {
          passed: false,
          diffSummary: `Row ${i + 1} column "${col.name}" mismatch: expected ${JSON.stringify(expRow[col.name])}, got ${JSON.stringify(actRow[col.name])}.`
        };
      }
    }
  }
  return {
    passed: true,
    diffSummary: `Matched ${expectedRows.length} expected row(s).`
  };
}

export class ApplicationTestRunner {
  constructor(
    private readonly deps: {
      applications: Pick<
        ApplicationStore,
        "getRelease" | "listTestCases" | "reserveTestCaseExecution" | "recordTestResult"
      > &
        Partial<
          Pick<
            ApplicationStore,
            "getApplication" | "getApplicationDetail" | "attachTestSandbox" | "completeTestExecution" | "queueSandboxCleanup"
          >
        >;
      capacity?: Pick<ReturnType<typeof applicationCapacity>, "configured" | "requireHealthy">;
      executor: ApplicationExecutor;
      policyGuard?: Pick<ApplicationPolicyGuard, "checkRunKillSwitch">;
      assertReadableDatasets?: (
        tenantId: string,
        datasetIds: readonly string[],
        viewer: DatasetViewer,
        auditContext?: { action: string; applicationId?: string; releaseId?: string; runId?: string }
      ) => Promise<void>;
    }
  ) {}

  async runReleaseTests(
    tenantId: string,
    applicationId: string,
    releaseId: string,
    actorUserId: string,
    viewer?: DatasetViewer
  ): Promise<{ release: ApplicationReleaseRecord; results: ApplicationTestResultRecord[] }> {
    const app = this.deps.applications.getApplication
      ? await this.deps.applications.getApplication(tenantId, applicationId)
      : null;
    if (this.deps.applications.getApplication && !app) {
      throw new ApplicationDomainError(404, "application_not_found", "Application not found.");
    }
    if (app && app.status !== "active") {
      throw new ApplicationDomainError(
        409,
        "application_not_active",
        "Cannot run tests when the application is suspended or archived."
      );
    }

    const release = await this.deps.applications.getRelease(tenantId, applicationId, releaseId);
    if (!release) {
      throw new ApplicationDomainError(404, "release_not_found", "Release not found.");
    }
    if (release.status !== "draft" && release.status !== "pending_approval" && release.status !== "approved") {
      throw new ApplicationDomainError(
        409,
        "invalid_release_state",
        `Cannot execute test suite against a release in state "${release.status}".`
      );
    }
    if (app && release.mandateVersion !== app.mandateVersion) {
      throw new ApplicationDomainError(
        409,
        "mandate_or_release_changed",
        "Release mandate version is no longer current for this application."
      );
    }

    if (this.deps.capacity) requireExecutor(this.deps.capacity.configured, release.manifest.executor);
    const integrity = verifyReleaseRuntimeAndHash(release, this.deps.executor);
    if (!integrity.ok) {
      throw new ApplicationDomainError(409, "runtime_version_mismatch", integrity.reason);
    }

    const allCases = await this.deps.applications.listTestCases(tenantId, applicationId);
    const runnableCases = allCases.filter(
      (tc) => tc.status === "active" && tc.fixtureStatus === "present" && tc.fixtureInputs.length > 0
    );
    if (viewer && this.deps.assertReadableDatasets) {
      const appDetail =
        runnableCases.length > 0 && this.deps.applications.getApplicationDetail
          ? await this.deps.applications.getApplicationDetail(tenantId, applicationId)
          : null;
      const referencedDatasetIds = [
        ...release.manifest.inputs.map((inp) => inp.datasetId),
        ...(appDetail ? appDetail.releases.flatMap((r) => r.manifest.inputs.map((inp) => inp.datasetId)) : [])
      ];
      await this.deps.assertReadableDatasets(tenantId, referencedDatasetIds, viewer, {
        action: "test_run",
        applicationId,
        releaseId
      });
    }
    if (runnableCases.length > MAX_TEST_SUITE_CASES) {
      throw new ApplicationDomainError(
        400,
        "test_suite_too_large",
        `Test suite has ${runnableCases.length} active cases, exceeding the cap of ${MAX_TEST_SUITE_CASES}.`
      );
    }

    const results: ApplicationTestResultRecord[] = [];
    for (const tc of runnableCases) {
      // Check before reserving budget so a known provider outage cannot
      // replace passing calculation evidence with a failed test.
      await this.deps.capacity?.requireHealthy(release.manifest.executor);
      // Re-check policy kill-switch and atomically reserve mandate + active status
      // + daily budget right before each test case executes (H2, H3).
      if (this.deps.policyGuard && app) {
        const policy = await this.deps.policyGuard.checkRunKillSwitch({
          tenantId,
          applicationId: app.applicationId,
          slug: app.slug,
          runId: `test-${releaseId}-${tc.testCaseId}`
        });
        if (!policy.allowed) {
          throw new ApplicationDomainError(
            403,
            "policy_kill_switch",
            "Blocked by Policy Center kill-switch rule."
          );
        }
      }

      const reservation = await this.deps.applications.reserveTestCaseExecution(tenantId, {
        applicationId,
        releaseId,
        testCaseId: tc.testCaseId,
        expectedRevisionHash: release.revisionHash,
        reserveMs: release.manifest.limits.timeoutMs
      });

      const startMs = Date.now();
      let execStatus: "completed" | "failed" = "failed";
      let settledInRecord = false;
      let startupFailed = false;
      try {
        const inputsByAlias = new Map(tc.fixtureInputs.map((f) => [f.alias, f]));
        const executorInputs = release.manifest.inputs.map((spec) => {
          const fixture = inputsByAlias.get(spec.alias);
          if (!fixture) {
            throw new CsvValidationError(`Test case is missing fixture input for alias "${spec.alias}".`);
          }
          const bytes = Buffer.from(fixture.csvText, "utf8");
          const inspected = inspectCsvBuffer(bytes);
          if (!hasRequiredColumns(spec, inspected.schema)) {
            throw new CsvValidationError(`Test input "${spec.alias}" is missing required columns. Check header spelling and case.`);
          }
          validateInputCsvContent(bytes, {
            requiredNonNullColumns: spec.requiredNonNullColumns,
            columnTypes: spec.columnTypes
          });
          return {
            alias: spec.alias,
            format: fixture.format,
            expectedRowCount: inspected.rowCount,
            bytes,
            requiredColumns: spec.requiredColumns,
            requiredNonNullColumns: spec.requiredNonNullColumns,
            columnTypes: inputTypes(spec, inspected.schema)
          };
        });

        const execResult = await this.deps.executor.executeDuckDb({
          tenantId,
          applicationId,
          runId: `test-${releaseId}-${tc.testCaseId}`,
          attemptId: reservation.executionId,
          executor: release.manifest.executor,
          sqlQuery: release.sqlQuery,
          referenceTime: tc.referenceTime,
          timezone: tc.timezone,
          limits: release.manifest.limits,
          maxOutputRows: release.manifest.maxOutputRows,
          fullExportRowLimit: release.manifest.maxOutputRows + 1,
          inputs: executorInputs,
          onSandboxCreated: this.deps.applications.attachTestSandbox
            ? async (sandboxId) => {
                await this.deps.applications.attachTestSandbox?.(tenantId, reservation.executionId, sandboxId);
              }
            : undefined,
          onSandboxKillFailed: this.deps.applications.queueSandboxCleanup
            ? async (sandboxId, reason) => {
                await this.deps.applications.queueSandboxCleanup?.(tenantId, sandboxId, reason);
              }
            : undefined
        });

        const actualRows = execResult.fullRows ?? execResult.rows;
        validateExecutionOutputAgainstManifest(execResult.columns, actualRows, release.manifest);
        const comparison = compareExpectedRows(
          actualRows,
          execResult.totalRowCount,
          tc.expectedRows,
          tc.expectedColumns,
          release.manifest.outputColumns
        );
        const saved = await this.deps.applications.recordTestResult(tenantId, {
          executionId: reservation.executionId,
          applicationId,
          releaseId,
          testCaseId: tc.testCaseId,
          revisionHash: release.revisionHash,
          passed: comparison.passed,
          actualRowCount: execResult.totalRowCount,
          actualRows: actualRows.slice(0, 50),
          diffSummary: comparison.diffSummary,
          durationMs: Math.max(0, Date.now() - startMs),
          errorMessage: null,
          actorUserId
        });
        execStatus = "completed";
        settledInRecord = true;
        results.push(saved);
      } catch (error) {
        if (error instanceof ApplicationExecutorError && error.code === "executor_unavailable") {
          startupFailed = true;
          throw new ApplicationDomainError(503, error.code, "The report executor is unavailable. Try again later.");
        }
        if (error instanceof ApplicationExecutorError && error.code === "executor_not_configured") {
          throw new ApplicationDomainError(
            503,
            "executor_not_configured",
            error.message || "DuckDB executor is not configured in this environment."
          );
        }
        if (error instanceof ApplicationDomainError) {
          throw error;
        }
        // Only a definitive fixture, calculation or output failure can
        // invalidate passing evidence. A failed read, write or sandbox
        // check gives no verdict. Settle elapsed time for a started test.
        if (!(error instanceof ApplicationOutputContractError ||
              error instanceof CsvValidationError ||
              (error instanceof ApplicationExecutorError &&
                (error.code === "duckdb_execution_failed" || error.code === "output_too_large")))) {
          throw new ApplicationDomainError(503, "executor_unavailable", "Could not verify the test result. Try again later.");
        }
        const safeMessage = error.message;
        const saved = await this.deps.applications.recordTestResult(tenantId, {
          executionId: reservation.executionId,
          applicationId,
          releaseId,
          testCaseId: tc.testCaseId,
          revisionHash: release.revisionHash,
          passed: false,
          actualRowCount: 0,
          actualRows: [],
          diffSummary: safeMessage,
          durationMs: Math.max(0, Date.now() - startMs),
          errorMessage: safeMessage,
          actorUserId
        });
        settledInRecord = true;
        results.push(saved);
      } finally {
        if (!settledInRecord && this.deps.applications.completeTestExecution) {
          await this.deps.applications.completeTestExecution(
            tenantId,
            reservation.executionId,
            execStatus,
            startupFailed ? 0 : Math.max(0, Date.now() - startMs)
          );
        }
      }
    }

    return { release, results };
  }
}
