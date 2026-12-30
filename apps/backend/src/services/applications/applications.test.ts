import { Buffer } from "node:buffer";
import { readFile, writeFile } from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import { ApplicationManifestSchema, type PolicyRule } from "@cogniplane/shared-types";

import { ApplicationPolicyGuard } from "./application-policy.js";
import {
  ApplicationExecutorError,
  CompositeApplicationExecutor,
  E2bApplicationExecutor,
  LocalDuckDbApplicationExecutor
} from "./application-executor.js";
import {
  APPLICATION_DUCKDB_VERSION,
  analyzeApplicationSqlAst,
  ApplicationOutputContractError,
  ApplicationSqlValidationError,
  buildPilotManifest,
  computeReleaseHash,
  isReleaseWider,
  PILOT_METRIC_DEFINITION,
  PILOT_STALE_TICKETS_SQL,
  resolveExecutorTemplateVersion,
  validateExecutionOutputAgainstManifest,
  validateSqlForApplication
} from "./application-sql.js";
import { PolicyRuleStore } from "../policy/policy-rule-store.js";
import {
  CsvValidationError,
  DatasetAccessDeniedError,
  DatasetStore,
  DatasetValidationError,
  inspectCsvBuffer,
  parseCsvRecords,
  validateInputCsvContent
} from "./dataset-store.js";
import { FakePool } from "../../test-helpers/fake-pool.js";
import type { E2bSandboxClassLike, E2bSandboxLike } from "../runtime/e2b-sandbox.js";

describe("CSV snapshot parser", () => {
  test("keeps the original column names in a snapshot schema", () => {
    const csv = Buffer.from('Account_Description,"Région, numéro"\r\nOpening balance,42');
    expect(inspectCsvBuffer(csv)).toEqual({
      rowCount: 1,
      schema: [{ name: "Account_Description", type: "text" }, { name: "Région, numéro", type: "integer" }]
    });
  });

  test("preserves long fields, quoted newlines, escaped quotes and trailing empty cells", () => {
    const note = "Résumé, ".repeat(2000);
    const csv = `id,note,extra\r\n1,"${note}""OK""\r\nnext",\r2,plain,\n3,"",`;
    expect(parseCsvRecords(csv).rows).toEqual([
      ["1", `${note}"OK"\r\nnext`, ""],
      ["2", "plain", ""],
      ["3", "", ""]
    ]);
    expect(() => parseCsvRecords(`id,note\n1,"${note}""`)).toThrow("Unterminated quoted field");
  });

  test("parses quoted CSV fields and infers column types", () => {
    const csv = [
      'ticket_id,title,open_flag,priority,updated_at',
      'TCK-1,"Comma, inside title",true,1,2026-12-01T10:00:00Z',
      'TCK-2,"Escaped ""quote""",false,2,2026-12-02T12:30:00Z'
    ].join("\n");
    const parsed = parseCsvRecords(csv);
    expect(parsed.headers).toEqual(["ticket_id", "title", "open_flag", "priority", "updated_at"]);
    expect(parsed.rows[0]).toEqual(["TCK-1", "Comma, inside title", "true", "1", "2026-12-01T10:00:00Z"]);
    expect(parsed.rows[1]).toEqual(["TCK-2", 'Escaped "quote"', "false", "2", "2026-12-02T12:30:00Z"]);

    const info = inspectCsvBuffer(Buffer.from(csv, "utf8"));
    expect(info.rowCount).toBe(2);
    expect(info.schema).toEqual([
      { name: "ticket_id", type: "text" },
      { name: "title", type: "text" },
      { name: "open_flag", type: "boolean" },
      { name: "priority", type: "integer" },
      { name: "updated_at", type: "timestamp" }
    ]);
  });

  test("rejects mismatched column counts, empty files, and header-only CSVs; keeps leading zeros as text and enforces input value contracts", () => {
    expect(() => parseCsvRecords("")).toThrow(CsvValidationError);
    expect(() => parseCsvRecords("a,b\n1\n")).toThrow(CsvValidationError);
    expect(() => parseCsvRecords("ticket_id,title\n")).toThrow(CsvValidationError);

    const zeroInfo = inspectCsvBuffer(Buffer.from("code,count\n001,1\n002,2\n", "utf8"));
    expect(zeroInfo.schema).toEqual([
      { name: "code", type: "text" },
      { name: "count", type: "integer" }
    ]);

    expect(() =>
      validateInputCsvContent(Buffer.from("ticket_id,updated_at\nTCK-1,\n", "utf8"), {
        requiredNonNullColumns: ["ticket_id", "updated_at"],
        columnTypes: { updated_at: "timestamp" }
      })
    ).toThrow(/blank required value/i);

    expect(() =>
      validateInputCsvContent(Buffer.from("ticket_id,updated_at\nTCK-1,not-a-timestamp\n", "utf8"), {
        requiredNonNullColumns: ["ticket_id"],
        columnTypes: { updated_at: "timestamp" }
      })
    ).toThrow(/not a valid timestamp/i);
  });
});

describe("Application SQL validation and release helpers", () => {
  const manifest = buildPilotManifest("ds-1");

  test("accepts deterministic pilot query and rejects non-deterministic or mutating SQL", () => {
    expect(() => validateSqlForApplication(PILOT_STALE_TICKETS_SQL, manifest)).not.toThrow();

    expect(() => validateSqlForApplication("DROP TABLE tickets", manifest)).toThrow(ApplicationSqlValidationError);
    expect(() => validateSqlForApplication("SELECT * FROM tickets WHERE updated_at < now() ORDER BY ticket_id", manifest)).toThrow(ApplicationSqlValidationError);
    expect(() => validateSqlForApplication("SELECT * FROM tickets", manifest)).toThrow(ApplicationSqlValidationError);
    expect(() => validateSqlForApplication("SELECT * FROM read_csv('a.csv') ORDER BY 1", manifest)).toThrow(ApplicationSqlValidationError);
    expect(() => validateSqlForApplication("SELECT * FROM other_table ORDER BY 1", manifest)).toThrow(ApplicationSqlValidationError);
    // Subquery ORDER BY does not satisfy the top-level ORDER BY requirement (M2).
    expect(() => validateSqlForApplication("SELECT * FROM (SELECT ticket_id FROM tickets ORDER BY ticket_id) sub", manifest)).toThrow(
      ApplicationSqlValidationError
    );
    expect(() => validateSqlForApplication("SELECT * FROM tickets WHERE current_setting('x') = 'y' ORDER BY ticket_id", manifest)).toThrow(
      ApplicationSqlValidationError
    );
    expect(() => validateSqlForApplication("SELECT ticket_id FROM tickets WHERE updated_at < CURRENT_TIMESTAMP ORDER BY ticket_id", manifest)).toThrow(
      ApplicationSqlValidationError
    );
    expect(() => validateSqlForApplication("SELECT ticket_id FROM tickets WHERE updated_at < CURRENT_DATE ORDER BY ticket_id", manifest)).toThrow(
      ApplicationSqlValidationError
    );
    expect(() => validateSqlForApplication('SELECT ticket_id, 1 AS "order by" FROM tickets', manifest)).toThrow(
      ApplicationSqlValidationError
    );
    expect(() => validateSqlForApplication("SELECT secret_col FROM tickets ORDER BY ticket_id", manifest)).toThrow(
      ApplicationSqlValidationError
    );
    expect(() => validateSqlForApplication("SELECT tickets.* FROM tickets ORDER BY ticket_id", manifest)).toThrow(
      ApplicationSqlValidationError
    );
    expect(() => validateSqlForApplication('SELECT "t".* FROM tickets AS "t" ORDER BY ticket_id', manifest)).toThrow(
      ApplicationSqlValidationError
    );
    expect(() =>
      validateSqlForApplication(
        "WITH c AS (SELECT secret_col FROM tickets) SELECT ticket_id FROM c ORDER BY ticket_id",
        manifest
      )
    ).toThrow(ApplicationSqlValidationError);
    expect(() =>
      validateSqlForApplication(
        "WITH c AS (SELECT ticket_id FROM tickets) SELECT ticket_id FROM c ORDER BY ticket_id",
        { ...manifest, outputColumns: [{ name: "ticket_id", type: "text" }] }
      )
    ).not.toThrow();
    expect(() =>
      validateSqlForApplication(
        "WITH c AS (SELECT ticket_id FROM tickets) SELECT ticket_id FROM c ORDER BY ticket_id",
        manifest
      )
    ).toThrow(ApplicationSqlValidationError);
  });

  test("AST analyzer traces column lineage across CTEs, joins, subqueries, and COUNT(*) while rejecting leaks", () => {
    const joinedManifest = {
      ...manifest,
      inputs: [
        manifest.inputs[0]!,
        {
          alias: "owners",
          datasetId: "ds-2",
          requiredColumns: ["email", "team"],
          requiredNonNullColumns: ["email"],
          columnTypes: { email: "text" as const, team: "text" as const },
          maxAgeSeconds: 86400
        }
      ],
      outputColumns: [
        { name: "team", type: "text" as const },
        { name: "ticket_count", type: "integer" as const }
      ]
    };

    const ast = analyzeApplicationSqlAst(
      `WITH open_t AS (
         SELECT t.ticket_id, t.assignee
         FROM tickets t
         WHERE t.status = 'open'
       )
       SELECT o.team, COUNT(*) AS ticket_count
       FROM open_t ot
       JOIN owners o ON ot.assignee = o.email
       GROUP BY o.team
       ORDER BY ticket_count DESC, o.team ASC`,
      joinedManifest
    );
    expect(ast.readOnly).toBe(true);
    expect(ast.ordered).toBe(true);
    expect(ast.deterministic).toBe(true);
    expect(ast.hasCtes).toBe(true);
    expect(ast.hasJoins).toBe(true);
    expect(ast.inputsUsed).toEqual(["owners", "tickets"]);
    expect(ast.columnsByInput.tickets).toEqual(["assignee", "status", "ticket_id"]);
    expect(ast.columnsByInput.owners).toEqual(["email", "team"]);
    expect(ast.cteNames).toEqual(["open_t"]);

    // Correlated / FROM subquery lineage works for declared columns
    const singleColManifest = { ...manifest, outputColumns: [{ name: "ticket_id", type: "text" as const }] };
    const subAst = analyzeApplicationSqlAst(
      `SELECT sub.ticket_id
       FROM (SELECT ticket_id, status FROM tickets) sub
       WHERE sub.status = 'open'
       ORDER BY sub.ticket_id`,
      singleColManifest
    );
    expect(subAst.hasSubqueries).toBe(true);
    expect(subAst.columnsByInput.tickets).toEqual(["status", "ticket_id"]);

    // Rejects undeclared column through join, ambient keywords/functions (today, today()), unknown UDFs, recursive CTEs, duplicate aliases, ambiguous columns, bad JOIN USING, FOR UPDATE, and unbound params
    expect(() =>
      analyzeApplicationSqlAst(
        "SELECT o.secret_note FROM tickets t JOIN owners o ON t.assignee = o.email ORDER BY t.ticket_id",
        joinedManifest
      )
    ).toThrow(ApplicationSqlValidationError);
    expect(() =>
      analyzeApplicationSqlAst("SELECT ticket_id FROM tickets WHERE updated_at < LOCALTIMESTAMP ORDER BY ticket_id", singleColManifest)
    ).toThrow(ApplicationSqlValidationError);
    expect(() =>
      analyzeApplicationSqlAst("SELECT ticket_id FROM tickets WHERE status = today ORDER BY ticket_id", singleColManifest)
    ).toThrow(ApplicationSqlValidationError);
    expect(() =>
      analyzeApplicationSqlAst("SELECT ticket_id FROM tickets WHERE updated_at < today() ORDER BY ticket_id", singleColManifest)
    ).toThrow(ApplicationSqlValidationError);
    expect(() =>
      analyzeApplicationSqlAst("SELECT ticket_id FROM tickets WHERE custom_non_det(status) = 'open' ORDER BY ticket_id", singleColManifest)
    ).toThrow(ApplicationSqlValidationError);
    expect(() =>
      analyzeApplicationSqlAst(
        "WITH RECURSIVE r AS (SELECT ticket_id FROM tickets UNION ALL SELECT r.ticket_id FROM r) SELECT ticket_id FROM r ORDER BY ticket_id",
        singleColManifest
      )
    ).toThrow(ApplicationSqlValidationError);
    expect(() =>
      analyzeApplicationSqlAst(
        "SELECT t1.ticket_id FROM tickets t1 JOIN tickets t1 ON t1.ticket_id = t1.ticket_id ORDER BY t1.ticket_id",
        singleColManifest
      )
    ).toThrow(ApplicationSqlValidationError);
    expect(() =>
      analyzeApplicationSqlAst(
        "SELECT ticket_id FROM tickets t1 JOIN tickets t2 ON t1.ticket_id = t2.ticket_id ORDER BY t1.ticket_id",
        singleColManifest
      )
    ).toThrow(ApplicationSqlValidationError);
    expect(() =>
      analyzeApplicationSqlAst(
        "SELECT t.ticket_id FROM tickets t JOIN owners o USING (ticket_id) ORDER BY t.ticket_id",
        {
          ...joinedManifest,
          outputColumns: [{ name: "ticket_id", type: "text" }]
        }
      )
    ).toThrow(ApplicationSqlValidationError);
    expect(() =>
      analyzeApplicationSqlAst("SELECT ticket_id FROM public.tickets ORDER BY ticket_id", singleColManifest)
    ).toThrow(ApplicationSqlValidationError);
    expect(() =>
      analyzeApplicationSqlAst("SELECT ticket_id FROM tickets ORDER BY ticket_id FOR UPDATE", singleColManifest)
    ).toThrow(ApplicationSqlValidationError);
    expect(() =>
      analyzeApplicationSqlAst("SELECT ticket_id FROM tickets WHERE ticket_id = $1 ORDER BY ticket_id", singleColManifest)
    ).toThrow(ApplicationSqlValidationError);
    expect(() =>
      analyzeApplicationSqlAst("SELECT ticket_id FROM tickets ORDER BY ticket_id; SELECT 1", singleColManifest)
    ).toThrow(ApplicationSqlValidationError);
    // Reject unordered window function, unordered string_agg, out-of-order JOIN reference, and case mismatch on output column
    expect(() =>
      analyzeApplicationSqlAst(
        "SELECT ticket_id, row_number() OVER () AS rn FROM tickets ORDER BY ticket_id",
        { ...singleColManifest, outputColumns: [{ name: "ticket_id", type: "text" }, { name: "rn", type: "integer" }] }
      )
    ).toThrow(ApplicationSqlValidationError);
    expect(() =>
      analyzeApplicationSqlAst(
        "SELECT status, string_agg(ticket_id, ',') AS ids FROM tickets GROUP BY status ORDER BY status",
        { ...singleColManifest, outputColumns: [{ name: "status", type: "text" }, { name: "ids", type: "text" }] }
      )
    ).toThrow(ApplicationSqlValidationError);
    expect(() =>
      analyzeApplicationSqlAst(
        "SELECT t.ticket_id FROM tickets t JOIN tickets t2 ON t2.ticket_id = o.email JOIN owners o ON o.email = t.assignee ORDER BY t.ticket_id",
        { ...joinedManifest, outputColumns: [{ name: "ticket_id", type: "text" }] }
      )
    ).toThrow(ApplicationSqlValidationError);
    expect(() =>
      analyzeApplicationSqlAst(
        'SELECT ticket_id AS "Ticket_Id" FROM tickets ORDER BY ticket_id',
        singleColManifest
      )
    ).toThrow(ApplicationSqlValidationError);
    // Mixed-case quoted CTE columns resolve in intermediate bindings while keeping exact outer output name
    const mixedCteAst = analyzeApplicationSqlAst(
      'WITH c AS (SELECT ticket_id AS "TicketId" FROM tickets) SELECT c."TicketId" AS "TicketId" FROM c ORDER BY c."TicketId"',
      { ...singleColManifest, outputColumns: [{ name: "TicketId", type: "text" }] }
    );
    expect(mixedCteAst.projectedColumns).toEqual(["TicketId"]);
  });

  test("computes canonical hash across key reorderings and detects wider rollbacks across all dimensions", () => {
    const h1 = computeReleaseHash({
      sqlQuery: PILOT_STALE_TICKETS_SQL,
      manifest,
      metricDefinition: PILOT_METRIC_DEFINITION,
      mandateVersion: 1,
      engineVersion: "duckdb-e2b-v1",
      templateVersion: "tpl-v1"
    });
    const reorderedManifest = {
      executor: manifest.executor,
      limits: { threads: 2, memoryMb: 512, timeoutMs: 60_000 },
      maxOutputRows: manifest.maxOutputRows,
      declaredActions: [...manifest.declaredActions],
      outputColumns: [...manifest.outputColumns],
      inputs: [...manifest.inputs]
    };
    const hReordered = computeReleaseHash({
      sqlQuery: PILOT_STALE_TICKETS_SQL,
      manifest: reorderedManifest,
      metricDefinition: PILOT_METRIC_DEFINITION,
      mandateVersion: 1,
      engineVersion: "duckdb-e2b-v1",
      templateVersion: "tpl-v1"
    });
    expect(h1).toBe(hReordered);

    const h2 = computeReleaseHash({
      sqlQuery: PILOT_STALE_TICKETS_SQL,
      manifest,
      metricDefinition: PILOT_METRIC_DEFINITION,
      mandateVersion: 1,
      engineVersion: "duckdb-e2b-v1",
      templateVersion: "tpl-v2"
    });
    expect(h1).not.toBe(h2);

    const narrower = { sqlQuery: PILOT_STALE_TICKETS_SQL, manifest, mandateVersion: 1, engineVersion: "duckdb-e2b-v1", templateVersion: "tpl-v1" };
    expect(isReleaseWider({ ...narrower, manifest: { ...manifest, declaredActions: ["slack_post"] } }, narrower)).toBe(true);
    expect(isReleaseWider({ ...narrower, manifest: { ...manifest, limits: { ...manifest.limits, threads: 4 } } }, narrower)).toBe(true);
    expect(isReleaseWider({ ...narrower, manifest: { ...manifest, outputColumns: [...manifest.outputColumns, { name: "extra", type: "text" }] } }, narrower)).toBe(true);
    expect(isReleaseWider({ ...narrower, manifest: { ...manifest, inputs: [{ ...manifest.inputs[0]!, maxAgeSeconds: null }] } }, narrower)).toBe(true);
    expect(isReleaseWider({ ...narrower, manifest: { ...manifest, inputs: [{ ...manifest.inputs[0]!, requiredNonNullColumns: ["ticket_id"] }] } }, narrower)).toBe(true);
    expect(isReleaseWider({ ...narrower, manifest: { ...manifest, inputs: [{ ...manifest.inputs[0]!, columnTypes: { ticket_id: "integer" } }] } }, narrower)).toBe(true);
    expect(isReleaseWider({ ...narrower, engineVersion: "duckdb-e2b-v2" }, narrower)).toBe(true);
    expect(isReleaseWider({ ...narrower, sqlQuery: "SELECT ticket_id FROM tickets ORDER BY ticket_id" }, narrower)).toBe(true);
    expect(isReleaseWider(narrower, { ...narrower, manifest: { ...manifest, declaredActions: ["slack_post"] } })).toBe(false);
  });

  test("an event condition is one read-only query over the inputs that returns should_run", () => {
    const withCondition = (sqlQuery: string) => ({ ...manifest, eventCondition: { sqlQuery } });
    const check = (sqlQuery: string) => () => validateSqlForApplication(PILOT_STALE_TICKETS_SQL, withCondition(sqlQuery));
    expect(check("SELECT COUNT(*) > 5 AS should_run FROM tickets")).not.toThrow();
    expect(check("SELECT status = 'open' AS should_run FROM tickets ORDER BY ticket_id LIMIT 1")).not.toThrow();
    for (const sql of [
      "SELECT COUNT(*) > 5 AS other_name FROM tickets",
      "SELECT COUNT(*) > 5 AS should_run, 1 AS extra FROM tickets",
      "SELECT secret_col = 'x' AS should_run FROM tickets",
      "SELECT COUNT(*) > 5 AS should_run FROM other_table",
      "DELETE FROM tickets",
      "SELECT MAX(updated_at) < now() AS should_run FROM tickets",
      // Which row these read is up to the engine.
      "SELECT status = 'open' AS should_run FROM tickets LIMIT 1",
      "SELECT status = 'open' AS should_run FROM tickets OFFSET 3",
      "SELECT (SELECT status FROM tickets LIMIT 1) = 'open' AS should_run",
      "WITH one AS (SELECT status FROM tickets LIMIT 1) SELECT COUNT(status) > 0 AS should_run FROM one"
    ]) {
      expect(check(sql), sql).toThrow(/^Event condition: /);
    }
  });

  test("a new or changed action and a changed condition make a release wider; the hash of an old manifest does not change", () => {
    const base = { sqlQuery: PILOT_STALE_TICKETS_SQL, manifest, mandateVersion: 1, engineVersion: "duckdb-e2b-v1", templateVersion: "tpl-v1" };
    const action = {
      key: "notify", kind: "email" as const, recipientUserIds: ["u-1"], subject: "Hello", message: "", onlyWhenRows: true,
      requiresApproval: true, approvalTtlMinutes: 60
    };
    const withAction = { ...base, manifest: { ...manifest, actions: [action] } };
    const condition = (sqlQuery: string) => ({ ...base, manifest: { ...manifest, eventCondition: { sqlQuery } } });
    expect(isReleaseWider(withAction, base)).toBe(true);
    expect(isReleaseWider(base, withAction)).toBe(false);
    expect(isReleaseWider(withAction, withAction)).toBe(false);
    for (const change of [{ requiresApproval: false }, { recipientUserIds: ["u-1", "u-2"] }, { subject: "Other" }]) {
      expect(isReleaseWider({ ...base, manifest: { ...manifest, actions: [{ ...action, ...change }] } }, withAction)).toBe(true);
    }
    expect(isReleaseWider(condition("SELECT TRUE AS should_run"), base)).toBe(false);
    expect(isReleaseWider(base, condition("SELECT TRUE AS should_run"))).toBe(true);
    expect(isReleaseWider(condition("SELECT 1 = 1 AS should_run"), condition("SELECT TRUE AS should_run"))).toBe(true);

    const hash = (release: typeof base) => computeReleaseHash({ ...release, metricDefinition: PILOT_METRIC_DEFINITION });
    const parsed = ApplicationManifestSchema.parse(manifest);
    expect(hash({ ...base, manifest: parsed })).toBe(hash(base));
    expect(new Set([hash(base), hash(withAction), hash(condition("SELECT TRUE AS should_run"))]).size).toBe(3);
  });

  test("validates output schema and row caps strictly against manifest (C1)", () => {
    expect(() =>
      validateExecutionOutputAgainstManifest(
        [
          { name: "ticket_id", type: "text" },
          { name: "title", type: "text" },
          { name: "status", type: "text" },
          { name: "assignee", type: "text" },
          { name: "updated_at", type: "timestamp" },
          { name: "hours_since_update", type: "integer" }
        ],
        [
          {
            ticket_id: "TCK-1",
            title: "Stale",
            status: "open",
            assignee: "a@b.c",
            updated_at: "2026-12-01T00:00:00Z",
            hours_since_update: 200
          }
        ],
        manifest
      )
    ).not.toThrow();

    expect(() =>
      validateExecutionOutputAgainstManifest([{ name: "ticket_id", type: "text" }], [{ ticket_id: "TCK-1" }], manifest)
    ).toThrow(ApplicationOutputContractError);
    expect(() =>
      validateExecutionOutputAgainstManifest(
        manifest.outputColumns,
        [{ ticket_id: "TCK-1", title: "x", status: "open", assignee: "a", updated_at: "2026-12-01T00:00:00Z", hours_since_update: 1, leaked: "secret" }],
        manifest
      )
    ).toThrow(ApplicationOutputContractError);

    const cappedManifest = { ...manifest, maxOutputRows: 1 };
    const twoValidRows = [
      { ticket_id: "TCK-1", title: "a", status: "open", assignee: "u", updated_at: "2026-12-01T00:00:00Z", hours_since_update: 1 },
      { ticket_id: "TCK-2", title: "b", status: "open", assignee: "u", updated_at: "2026-12-01T00:00:00Z", hours_since_update: 2 }
    ];
    expect(() => validateExecutionOutputAgainstManifest(manifest.outputColumns, twoValidRows, cappedManifest)).toThrow(
      ApplicationOutputContractError
    );
    expect(() =>
      validateExecutionOutputAgainstManifest(manifest.outputColumns, twoValidRows, cappedManifest, { maxRowsOverride: 25_000 })
    ).not.toThrow();
  });
});

describe("ApplicationPolicyGuard (D21)", () => {
  const scheduledBlock: PolicyRule = {
    ruleId: "rule-sched",
    tenantId: "t-1",
    name: "Block scheduled",
    description: null,
    priority: 1,
    enabled: true,
    effect: "block",
    conditions: { turnContexts: ["scheduled"] },
    reason: "No scheduled chat tools",
    createdBy: "u-1",
    revision: 1,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z"
  };

  const appKillSwitch: PolicyRule = {
    ...scheduledBlock,
    ruleId: "rule-app-kill",
    name: "Kill pilot app",
    priority: 2,
    conditions: { categories: ["applications"], toolNames: ["stale-open-tickets-168h"], turnContexts: ["application"] },
    reason: "Emergency stop"
  };

  function makeGuard(rules: PolicyRule[], mode: "monitor" | "enforce") {
    const record = vi.fn().mockResolvedValue(undefined);
    const guard = new ApplicationPolicyGuard({
      rules: { list: vi.fn().mockResolvedValue(rules) } as never,
      decisions: { record } as never,
      tenantSettings: { get: vi.fn().mockResolvedValue({ policyEnforcementMode: mode }) } as never
    });
    return { guard, record };
  }

  test("does NOT inherit chat scheduled rules for approved application runs", async () => {
    const { guard } = makeGuard([scheduledBlock], "enforce");
    const result = await guard.checkRunKillSwitch({
      tenantId: "t-1",
      applicationId: "app-1",
      slug: "stale-open-tickets-168h",
      runId: "run-1"
    });
    expect(result).toEqual({ allowed: true, matchedRuleId: null, mode: "enforce" });
  });

  test("enforces explicit application kill-switch block rule even when preceded by catch-all allow or require_approval rule (H7)", async () => {
    const catchAllApproval: PolicyRule = {
      ...scheduledBlock,
      ruleId: "rule-catchall-approval",
      name: "Catch-all chat approval",
      priority: 0,
      effect: "require_approval",
      conditions: {}
    };
    const catchAllAllow: PolicyRule = {
      ...catchAllApproval,
      ruleId: "rule-catchall-allow",
      effect: "allow"
    };

    const { guard, record } = makeGuard([catchAllApproval, catchAllAllow, scheduledBlock, appKillSwitch], "enforce");
    const result = await guard.checkRunKillSwitch({
      tenantId: "t-1",
      applicationId: "app-1",
      slug: "stale-open-tickets-168h",
      runId: "run-1"
    });
    expect(result).toEqual({ allowed: false, matchedRuleId: "rule-app-kill", reason: "Emergency stop", mode: "enforce" });
    expect(record).toHaveBeenCalledTimes(1);
  });

  test("PolicyRuleStore reads stored application-context rules without marking them invalid (H6)", async () => {
    const fakeClient = {
      query: vi.fn().mockImplementation(async (sql: string) => {
        if (sql.includes("set_config")) return { rows: [] };
        return {
          rows: [
            {
              rule_id: "pol_app_1",
              tenant_id: "t-1",
              name: "App kill rule",
              description: null,
              priority: 10,
              enabled: true,
              effect: "block",
              conditions_json: { categories: ["applications"], turnContexts: ["application"] },
              reason: "Pause all apps",
              created_by: null,
              revision: 1,
              created_at: new Date("2026-12-01T00:00:00Z"),
              updated_at: new Date("2026-12-01T00:00:00Z")
            }
          ]
        };
      }),
      release: vi.fn()
    };
    const store = new PolicyRuleStore({ connect: vi.fn().mockResolvedValue(fakeClient) } as never);
    const listed = await store.list("t-1");
    expect(listed).toHaveLength(1);
    expect(listed[0]?.conditionsInvalid).toBeUndefined();
    expect(listed[0]?.conditions.turnContexts).toEqual(["application"]);

    const lintable = await store.listForLint("t-1");
    expect(lintable[0]?.conditionsInvalid).toBeUndefined();
  });
});

describe("E2bApplicationExecutor", () => {
  test("confirms deny-all network, runs DuckDB, and always kills sandbox", async () => {
    const kill = vi.fn().mockResolvedValue(undefined);
    const write = vi.fn().mockResolvedValue(undefined);
    const run = vi.fn().mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    const outputJson = JSON.stringify({
      columns: [{ name: "ticket_id", type: "text" }],
      rows: [{ ticket_id: "TCK-101" }],
      totalRowCount: 1
    });

    const sandbox: E2bSandboxLike = {
      sandboxId: "sbx-app-1",
      files: {
        write,
        getInfo: vi.fn().mockResolvedValue({ size: Buffer.byteLength(outputJson) }),
        read: vi.fn().mockResolvedValue(
          new ReadableStream({
            start(controller) {
              controller.enqueue(Buffer.from(outputJson));
              controller.close();
            }
          })
        )
      },
      commands: { run },
      setTimeout: vi.fn().mockResolvedValue(undefined),
      kill
    };

    const create = vi.fn().mockResolvedValue(sandbox);
    const getInfo = vi.fn().mockResolvedValue({
      network: { denyOut: ["0.0.0.0/0"], allowPublicTraffic: false }
    });

    const executor = new E2bApplicationExecutor({
      apiKey: "test-key",
      templateId: "tpl-1",
      sandboxTimeoutMs: 60_000,
      networkConfirmTimeoutMs: 5_000,
      networkRequestTimeoutMs: 5_000,
      maxReadBytes: 1024 * 1024,
      sandboxClass: {
        create,
        connect: vi.fn(),
        getInfo,
        kill: vi.fn().mockResolvedValue(true)
      } satisfies E2bSandboxClassLike
    });

    const onSandboxCreated = vi.fn().mockResolvedValue(undefined);
    const onSandboxKillFailed = vi.fn().mockResolvedValue(undefined);
    expect(executor.templateVersion).toBe(resolveExecutorTemplateVersion("tpl-1"));
    const res = await executor.executeDuckDb({
      tenantId: "t-1",
      applicationId: "app-1",
      runId: "run-1",
      attemptId: "att-1",
      sqlQuery: PILOT_STALE_TICKETS_SQL,
      referenceTime: "2026-12-20T06:00:00Z",
      timezone: "UTC",
      limits: { timeoutMs: 60_000, memoryMb: 512, threads: 2 },
      maxOutputRows: 1000,
      inputs: [{ alias: "tickets", format: "csv", bytes: Buffer.from("ticket_id\nTCK-101\n"), requiredColumns: ["ticket_id"] }],
      onSandboxCreated,
      onSandboxKillFailed
    });

    const writtenScript = write.mock.calls[0]?.[0]?.find((f: { path: string }) => f.path.endsWith("/run_duckdb.py"))?.data as string;
    expect(writtenScript).toContain("SET autoinstall_known_extensions = false");
    expect(writtenScript).toContain("SET autoload_known_extensions = false");
    expect(writtenScript).toContain("CAST(NULLIF(CAST(");
    expect(writtenScript).not.toContain("TRY_CAST(");
    expect(writtenScript).not.toContain("except Exception:\n    con.execute(\"SET TimeZone = 'UTC'\")");
    expect(create).toHaveBeenCalledWith(
      "tpl-1",
      expect.objectContaining({
        network: { denyOut: ["0.0.0.0/0"], allowPublicTraffic: false }
      })
    );
    expect(onSandboxCreated).toHaveBeenCalledWith("sbx-app-1");
    expect(onSandboxKillFailed).not.toHaveBeenCalled();
    expect(res.rows).toEqual([{ ticket_id: "TCK-101" }]);
    expect(res.fullRows).toEqual([{ ticket_id: "TCK-101" }]);
    expect(kill).toHaveBeenCalledTimes(1);
  });

  test("queues sandbox cleanup callback when sandbox kill fails", async () => {
    const kill = vi.fn().mockRejectedValue(new Error("e2b kill timeout"));
    const onSandboxKillFailed = vi.fn().mockResolvedValue(undefined);
    const sandbox: E2bSandboxLike = {
      sandboxId: "sbx-stuck",
      files: { write: vi.fn().mockResolvedValue(undefined), getInfo: vi.fn(), read: vi.fn() },
      commands: { run: vi.fn().mockResolvedValue({ exitCode: 1, stdout: "", stderr: "boom" }) },
      setTimeout: vi.fn(),
      kill
    };
    const executor = new E2bApplicationExecutor({
      apiKey: "test-key",
      templateId: "tpl-1",
      sandboxTimeoutMs: 60_000,
      networkConfirmTimeoutMs: 5_000,
      networkRequestTimeoutMs: 5_000,
      maxReadBytes: 1024 * 1024,
      sandboxClass: {
        create: vi.fn().mockResolvedValue(sandbox),
        connect: vi.fn(),
        getInfo: vi.fn().mockResolvedValue({ network: { denyOut: ["0.0.0.0/0"], allowPublicTraffic: false } }),
        kill: vi.fn().mockResolvedValue(true)
      }
    });

    await expect(
      executor.executeDuckDb({
        tenantId: "t-1",
        applicationId: "app-1",
        runId: "run-1",
        attemptId: "att-1",
        sqlQuery: PILOT_STALE_TICKETS_SQL,
        referenceTime: "2026-12-20T06:00:00Z",
        timezone: "UTC",
        limits: { timeoutMs: 60_000, memoryMb: 512, threads: 2 },
        maxOutputRows: 1000,
        inputs: [{ alias: "tickets", format: "csv", bytes: Buffer.from("ticket_id\n") }],
        onSandboxKillFailed
      })
    ).rejects.toThrow(ApplicationExecutorError);
    expect(onSandboxKillFailed).toHaveBeenCalledWith("sbx-stuck", "e2b kill timeout");
  });

  test("refuses and kills sandbox when network policy is not deny-all", async () => {
    const kill = vi.fn().mockResolvedValue(undefined);
    const sandbox: E2bSandboxLike = {
      sandboxId: "sbx-bad",
      files: { write: vi.fn(), getInfo: vi.fn(), read: vi.fn() },
      commands: { run: vi.fn() },
      setTimeout: vi.fn(),
      kill
    };
    const executor = new E2bApplicationExecutor({
      apiKey: "test-key",
      templateId: "tpl-1",
      sandboxTimeoutMs: 60_000,
      networkConfirmTimeoutMs: 5_000,
      networkRequestTimeoutMs: 5_000,
      maxReadBytes: 1024 * 1024,
      sandboxClass: {
        create: vi.fn().mockResolvedValue(sandbox),
        connect: vi.fn(),
        getInfo: vi.fn().mockResolvedValue({ network: { allowOut: ["evil.test"], denyOut: ["0.0.0.0/0"], allowPublicTraffic: false } }),
        kill: vi.fn().mockResolvedValue(true)
      }
    });

    await expect(
      executor.executeDuckDb({
        tenantId: "t-1",
        applicationId: "app-1",
        runId: "run-1",
        attemptId: "att-1",
        sqlQuery: PILOT_STALE_TICKETS_SQL,
        referenceTime: "2026-12-20T06:00:00Z",
        timezone: "UTC",
        limits: { timeoutMs: 60_000, memoryMb: 512, threads: 2 },
        maxOutputRows: 1000,
        inputs: [{ alias: "tickets", format: "csv", bytes: Buffer.from("ticket_id\n") }]
      })
    ).rejects.toThrow(ApplicationExecutorError);
    expect(kill).toHaveBeenCalledTimes(1);
  });
});

describe("LocalDuckDbApplicationExecutor & CompositeApplicationExecutor", () => {
  test("LocalDuckDbApplicationExecutor rejects when disabled by default", async () => {
    const local = new LocalDuckDbApplicationExecutor({ enabled: false, maxReadBytes: 1024 * 1024 });
    await expect(
      local.executeDuckDb({
        tenantId: "t-1",
        applicationId: "app-1",
        runId: "run-1",
        attemptId: "att-1",
        executor: "local_duckdb",
        sqlQuery: PILOT_STALE_TICKETS_SQL,
        referenceTime: "2026-12-20T06:00:00Z",
        timezone: "UTC",
        limits: { timeoutMs: 30_000, memoryMb: 512, threads: 2 },
        maxOutputRows: 100,
        inputs: [{ alias: "tickets", format: "csv", bytes: Buffer.from("ticket_id\n") }]
      })
    ).rejects.toMatchObject({ code: "executor_not_configured" });
  });

  test("LocalDuckDbApplicationExecutor runs isolated python3 -I with empty secret env and enforces timeout/size checks", async () => {
    let observedArgs: string[] = [];
    let observedEnv: NodeJS.ProcessEnv = {};
    let runnerScript = "";
    const local = new LocalDuckDbApplicationExecutor({
      enabled: true,
      maxReadBytes: 1024 * 1024,
      processRunner: async ({ args, env }) => {
        observedArgs = args;
        observedEnv = env;
        runnerScript = await readFile(args[1]!, "utf8");
        const outputPath = args[3]!;
        await writeFile(
          outputPath,
          JSON.stringify({
            duckdbVersion: APPLICATION_DUCKDB_VERSION,
            columns: [{ name: "ticket_id", type: "text" }],
            rows: [{ ticket_id: "TCK-1" }],
            fullRows: [{ ticket_id: "TCK-1" }],
            totalRowCount: 1
          }),
          "utf8"
        );
        return { exitCode: 0, timedOut: false };
      }
    });

    const out = await local.executeDuckDb({
      tenantId: "t-1",
      applicationId: "app-1",
      runId: "run-1",
      attemptId: "att-1",
      executor: "local_duckdb",
      sqlQuery: "SELECT ticket_id FROM tickets ORDER BY ticket_id",
      referenceTime: "2026-12-20T06:00:00Z",
      timezone: "UTC",
      limits: { timeoutMs: 30_000, memoryMb: 512, threads: 2 },
      maxOutputRows: 100,
      inputs: [{ alias: "tickets", format: "csv", bytes: Buffer.from("ticket_id\nTCK-1\n") }]
    });
    expect(observedArgs[0]).toBe("-I");
    // The DuckDB cursor reports INTEGER, BIGINT and DOUBLE all as NUMBER, so the runner must ask DESCRIBE.
    expect(runnerScript).toContain('con.execute("DESCRIBE " + spec["sqlQuery"])');
    expect(runnerScript).not.toContain("map_col_type(col[1])");
    expect(runnerScript).toContain("isinstance(v, Decimal)");
    expect(observedEnv.E2B_API_KEY).toBeUndefined();
    expect(observedEnv.DATABASE_URL).toBeUndefined();
    expect(out.sandboxId).toBeNull();
    expect(out.rows).toEqual([{ ticket_id: "TCK-1" }]);

    const timedOutLocal = new LocalDuckDbApplicationExecutor({
      enabled: true,
      maxReadBytes: 1024 * 1024,
      processRunner: async () => ({ exitCode: null, timedOut: true })
    });
    await expect(
      timedOutLocal.executeDuckDb({
        tenantId: "t-1",
        applicationId: "app-1",
        runId: "run-1",
        attemptId: "att-2",
        executor: "local_duckdb",
        sqlQuery: "SELECT ticket_id FROM tickets ORDER BY ticket_id",
        referenceTime: "2026-12-20T06:00:00Z",
        timezone: "UTC",
        limits: { timeoutMs: 5_000, memoryMb: 512, threads: 2 },
        maxOutputRows: 100,
        inputs: [{ alias: "tickets", format: "csv", bytes: Buffer.from("ticket_id\nTCK-1\n") }]
      })
    ).rejects.toMatchObject({ code: "duckdb_execution_failed" });
  });

  test("CompositeApplicationExecutor routes local_duckdb vs e2b_duckdb", async () => {
    const e2b = {
      engineVersion: "duckdb-e2b-v1",
      templateVersion: "tpl",
      executeDuckDb: vi.fn().mockResolvedValue({
        sandboxId: "sbx-1",
        columns: [],
        rows: [],
        totalRowCount: 0,
        executorStartMs: 1,
        executorDurationMs: 1,
        inputBytes: 0,
        outputBytes: 0,
        estimatedCostMicrousd: 1
      }),
      killSandbox: vi.fn()
    };
    const local = {
      engineVersion: "duckdb-e2b-v1",
      templateVersion: "local-duckdb",
      executeDuckDb: vi.fn().mockResolvedValue({
        sandboxId: null,
        columns: [],
        rows: [],
        totalRowCount: 0,
        executorStartMs: 1,
        executorDurationMs: 1,
        inputBytes: 0,
        outputBytes: 0,
        estimatedCostMicrousd: 0
      })
    };
    const composite = new CompositeApplicationExecutor({ e2b, local });
    const baseInput = {
      tenantId: "t-1",
      applicationId: "app-1",
      runId: "run-1",
      attemptId: "att-1",
      sqlQuery: "SELECT ticket_id FROM tickets ORDER BY ticket_id",
      referenceTime: "2026-12-20T06:00:00Z",
      timezone: "UTC",
      limits: { timeoutMs: 10_000, memoryMb: 256, threads: 1 },
      maxOutputRows: 10,
      inputs: []
    };
    await composite.executeDuckDb({ ...baseInput, executor: "local_duckdb" });
    expect(local.executeDuckDb).toHaveBeenCalledTimes(1);
    expect(e2b.executeDuckDb).not.toHaveBeenCalled();

    await composite.executeDuckDb({ ...baseInput, executor: "e2b_duckdb" });
    expect(e2b.executeDuckDb).toHaveBeenCalledTimes(1);
    expect(composite.getRuntimeDescriptor("local_duckdb").templateVersion).toBe("local-duckdb");
    expect(composite.getRuntimeDescriptor("e2b_duckdb").templateVersion).toBe("tpl");
  });
});

describe("DatasetStore Phase 2 unit coverage", () => {
  const sampleDsRow = (overrides: Record<string, unknown> = {}) => ({
    tenant_id: "t-1",
    dataset_id: "ds-1",
    name: "CRM Tickets",
    description: "",
    source_kind: "proxy_mcp",
    sensitivity: "restricted",
    source_config_json: {
      serverId: "mcp-1",
      toolName: "tickets.list",
      cursorParam: "cursor",
      limitParam: "limit",
      pageSize: 50,
      idColumn: "id",
      deletedColumn: null,
      staticArguments: {},
      syncIntervalSeconds: 300
    },
    sync_enabled: true,
    sync_interval_seconds: 300,
    next_sync_at: "2026-12-20T00:00:00.000Z",
    last_cursor: "c-0",
    last_synced_at: null,
    last_sync_status: "idle",
    last_sync_error: null,
    sync_consecutive_failures: 0,
    max_freshness_seconds: null,
    created_by_user_id: "u-1",
    created_at: "2026-12-20T00:00:00.000Z",
    updated_at: "2026-12-20T00:00:00.000Z",
    ...overrides
  });

  const sampleSyncRow = (overrides: Record<string, unknown> = {}) => ({
    tenant_id: "t-1",
    sync_run_id: "sr-1",
    dataset_id: "ds-1",
    source_kind: "proxy_mcp",
    status: "running",
    fencing_token: 1,
    lease_expires_at: "2099-01-01T00:00:00.000Z",
    cursor_before: "c-0",
    cursor_after: null,
    rows_upserted: 0,
    rows_deleted: 0,
    snapshot_id: null,
    error_code: null,
    error_message: null,
    started_at: "2026-12-20T00:00:00.000Z",
    finished_at: null,
    ...overrides
  });

  test("validates createDataset inputs, restricted grants, sync runs, and access audits", async () => {
    const fakeStorage = {
      put: vi.fn(),
      openReadStream: vi.fn(),
      delete: vi.fn()
    } as never;

    const pool = new FakePool();
    pool
      .onQuery("INSERT INTO datasets", () => ({ rows: [sampleDsRow()], rowCount: 1 }))
      .onQuery("INSERT INTO dataset_access_grants", () => ({
        rows: [
          {
            tenant_id: "t-1",
            dataset_id: "ds-1",
            user_id: "u-1",
            role: "data_owner",
            granted_by_user_id: "u-1",
            created_at: "2026-12-20T00:00:00.000Z",
            updated_at: "2026-12-20T00:00:00.000Z"
          }
        ],
        rowCount: 1
      }))
      .onQuery("INSERT INTO audit_events", () => ({ rows: [], rowCount: 1 }))
      .onQuery("FROM datasets d", () => ({ rows: [sampleDsRow()], rowCount: 1 }))
      .onQuery("SELECT dataset_id, sensitivity", () => ({
        rows: [{ dataset_id: "ds-1", sensitivity: "restricted" }],
        rowCount: 1
      }))
      .onQuery("SELECT g.dataset_id", (_s, v) => ({
        rows: v[1] === "u-1" ? [{ dataset_id: "ds-1" }] : [],
        rowCount: v[1] === "u-1" ? 1 : 0
      }))
      .onQuery("SELECT * FROM dataset_snapshots", () => ({ rows: [], rowCount: 0 }))
      .onQuery("SELECT g.user_id", () => ({
        rows: [{ user_id: "u-1" }],
        rowCount: 1
      }))
      .onQuery("SELECT g.*", () => ({
        rows: [
          {
            tenant_id: "t-1",
            dataset_id: "ds-1",
            user_id: "u-1",
            role: "data_owner",
            granted_by_user_id: "u-1",
            created_at: "2026-12-20T00:00:00.000Z",
            updated_at: "2026-12-20T00:00:00.000Z"
          }
        ],
        rowCount: 1
      }))
      .onQuery("SELECT g.role", (_s, v) => ({
        rows: v[2] === "u-1" ? [{ role: "data_owner" }] : [],
        rowCount: v[2] === "u-1" ? 1 : 0
      }))
      .onQuery("SELECT * FROM dataset_sync_runs", () => ({ rows: [sampleSyncRow()], rowCount: 1 }))
      .onQuery("SELECT dataset_id, source_kind FROM datasets", () => ({
        rows: [{ dataset_id: "ds-1", source_kind: "proxy_mcp" }],
        rowCount: 1
      }))
      .onQuery("SELECT dataset_id FROM datasets", () => ({ rows: [{ dataset_id: "ds-1" }], rowCount: 1 }))
      .onQuery("role AS actor_role", (_s, v) => ({
        rows: v[1] === "non-member" ? [] : [{ actor_role: v[1] === "u-1" ? "owner" : "member" }],
        rowCount: v[1] === "non-member" ? 0 : 1
      }))
      .onQuery("DELETE FROM dataset_access_grants", (_s, v) => ({
        rows: [],
        rowCount: v[2] === "u-2" ? 1 : 0
      }))
      .onQuery("WHERE tenant_id = $1 AND dataset_id = $2 AND source_kind = 'proxy_mcp'", () => ({
        rows: [sampleDsRow()],
        rowCount: 1
      }))
      .onQuery("WHERE tenant_id = $1 AND dataset_id = $2 AND status = 'running'", () => ({
        rows: [{ sync_run_id: "sr-expired" }],
        rowCount: 1
      }))
      .onQuery("AS is_expired", () => ({
        rows: [{ is_expired: true }],
        rowCount: 1
      }))
      .onQuery("AS is_due", () => ({
        rows: [{ is_due: true }],
        rowCount: 1
      }))
      .onQuery("SELECT status, fencing_token", () => ({
        rows: [{ status: "running", fencing_token: 2 }],
        rowCount: 1
      }))
      .onQuery("AS lease_valid", () => ({
        rows: [{ lease_valid: true }],
        rowCount: 1
      }))
      .onQuery("SELECT (COALESCE(MAX(fencing_token), 0) + 1)", () => ({
        rows: [{ next_token: "2" }],
        rowCount: 1
      }))
      .onQuery("UPDATE datasets", () => ({ rows: [], rowCount: 1 }))
      .onQuery("INSERT INTO dataset_sync_runs", () => ({ rows: [sampleSyncRow({ fencing_token: 2 })], rowCount: 1 }))
      .onQuery("UPDATE dataset_sync_runs", (_s, v) => ({
        rows: [sampleSyncRow({ status: String(v[3] ?? "succeeded") === "failed" || String(v[3] ?? "") === "revoked" ? v[3] : "succeeded" })],
        rowCount: 1
      }));

    const store = new DatasetStore(pool.asPool(), fakeStorage);

    await expect(
      store.createDataset("t-1", { name: "Bad", sourceKind: "proxy_mcp" }, "u-1")
    ).rejects.toThrow(DatasetValidationError);
    await expect(
      store.createDataset(
        "t-1",
        {
          name: "Bad",
          sourceKind: "csv_upload",
          sourceConfig: {
            serverId: "mcp-1",
            toolName: "t",
            cursorParam: "c",
            limitParam: "l",
            pageSize: 10,
            idColumn: "id",
            deletedColumn: null,
            staticArguments: {},
            syncIntervalSeconds: 60
          }
        },
        "u-1"
      )
    ).rejects.toThrow(DatasetValidationError);

    const created = await store.createDataset(
      "t-1",
      {
        name: "CRM Tickets",
        sourceKind: "proxy_mcp",
        sensitivity: "restricted",
        syncEnabled: true,
        sourceConfig: {
          serverId: "mcp-1",
          toolName: "tickets.list",
          cursorParam: "cursor",
          limitParam: "limit",
          pageSize: 50,
          idColumn: "id",
          deletedColumn: null,
          staticArguments: {},
          syncIntervalSeconds: 300
        }
      },
      "u-1"
    );
    expect(created.sensitivity).toBe("restricted");

    // H4: manual CSV upload rejected on proxy_mcp datasets
    await expect(
      store.uploadCsvSnapshot("t-1", "ds-1", Buffer.from("id\n1\n", "utf8"), { uploadedByUserId: "u-1" })
    ).rejects.toThrow("Manual CSV uploads are not allowed on proxy_mcp datasets.");

    await expect(
      store.assertReadableDatasets("t-1", ["ds-1"], { userId: "u-denied", role: "admin" })
    ).rejects.toThrow(DatasetAccessDeniedError);
    await store.assertReadableDatasets("t-1", ["ds-1"], { userId: "u-1", role: "owner" }, { action: "read" });

    const detail = await store.getDatasetDetail("t-1", "ds-1", { userId: "u-1", role: "owner" });
    expect(detail?.grants).toHaveLength(1);
    expect(await store.listDatasetGrants("t-1", "ds-1")).toHaveLength(1);
    expect(await store.isDatasetOwner("t-1", "ds-1", "u-1")).toBe(true);
    expect(await store.isDatasetOwner("t-1", "ds-1", "u-2")).toBe(false);

    // M2: cannot demote or remove the last data_owner of a restricted dataset
    await expect(
      store.upsertDatasetGrant("t-1", "ds-1", { userId: "u-1", role: "reader" }, { userId: "u-1", role: "owner" })
    ).rejects.toThrow("Cannot demote the last data_owner");
    await expect(
      store.deleteDatasetGrant("t-1", "ds-1", "u-1", { userId: "u-1", role: "owner" })
    ).rejects.toThrow("Cannot remove the last data_owner");

    await expect(
      store.upsertDatasetGrant("t-1", "ds-1", { userId: "non-member", role: "reader" }, "u-1")
    ).rejects.toThrow(DatasetValidationError);
    const grant = await store.upsertDatasetGrant("t-1", "ds-1", { userId: "u-2", role: "reader" }, "u-1");
    expect(grant.userId).toBe("u-1");
    expect(await store.deleteDatasetGrant("t-1", "ds-1", "u-2", "u-1")).toBe(true);
    expect(await store.deleteDatasetGrant("t-1", "ds-1", "u-other", "u-1")).toBe(false);

    // H6: expired lease is reclaimed cleanly and issues fencingToken=2
    const started = await store.startSyncRun("t-1", "ds-1", { onlyIfDue: true });
    expect(started && !("skipped" in started) && started.syncRun.fencingToken).toBe(2);
    const noChange = await store.finishSyncNoChanges("t-1", "ds-1", "sr-1", "c-1", 300, "u-1", 2, {
      snapshotId: "snap-1",
      sourceVerifiedAt: new Date()
    });
    expect(noChange.status).toBe("succeeded");
    const failed = await store.failSyncRun("t-1", "ds-1", "sr-1", {
      status: "revoked",
      fencingToken: 2,
      errorCode: "source_revoked",
      errorMessage: "Revoked",
      actorUserId: "u-1"
    });
    expect(failed.status).toBe("revoked");
    expect(await store.getSyncRun("t-1", "ds-1", "sr-1")).not.toBeNull();
  });

  test("ApplicationPolicyGuard checkDatasetSyncPolicy enforces serverId category, mcp category, and require_approval fail-closed (H1)", async () => {
    const policyRule = (effect: "block" | "require_approval", categories: string[]) => ({
      ruleId: `rule-${effect}-${categories.join("_")}`,
      tenantId: "t-1",
      name: `Rule ${effect}`,
      enabled: true,
      priority: 1,
      effect,
      reason: "Blocked by policy",
      conditions: { categories },
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z"
    });
    const recorded: Array<Record<string, unknown>> = [];
    const makeGuard = (rules: unknown[]) =>
      new ApplicationPolicyGuard({
        rules: { list: vi.fn().mockResolvedValue(rules) } as never,
        decisions: {
          record: vi.fn().mockImplementation(async (_t, d) => {
            recorded.push(d);
          })
        } as never,
        tenantSettings: {
          get: vi.fn().mockResolvedValue({ policyEnforcementMode: "enforce" })
        } as never
      });

    // ServerId category block matches proxy policy-gate convention
    const serverBlocked = await makeGuard([policyRule("block", ["mcp-org-1"])]).checkDatasetSyncPolicy({
      tenantId: "t-1",
      datasetId: "ds-1",
      serverId: "mcp-org-1",
      toolName: "tickets.list"
    });
    expect(serverBlocked.allowed).toBe(false);
    expect(recorded[0]?.toolCategory).toBe("mcp-org-1");

    // require_approval fails closed for background dataset syncs (unlike D21 approved releases)
    const approvalBlocked = await makeGuard([policyRule("require_approval", ["mcp"])]).checkDatasetSyncPolicy({
      tenantId: "t-1",
      datasetId: "ds-1",
      serverId: "mcp-org-1",
      toolName: "tickets.list"
    });
    expect(approvalBlocked.allowed).toBe(false);
    if (!approvalBlocked.allowed) {
      expect(approvalBlocked.reason).toContain("require_approval");
    }
  });
});
