import { Buffer } from "node:buffer";
import { type DatasetPiiSummary, PII_ENTITY_TYPES } from "@cogniplane/shared-types";

import { buildCsvPreview, type PiiDecision, type PiiProtectionService } from "../pii/pii-protection-service.js";
import { buildMultiPatternAutomaton, containsAnyPattern } from "../pii/multi-pattern.js";
import { RuleBasedPiiDetector } from "../pii/rule-based-pii-detector.js";
import { parseCsvRecords } from "./dataset-store.js";

const DEFAULT_RULE_DETECTOR = new RuleBasedPiiDetector();
const BOUNDED_FALLBACK_PREVIEW_BYTES = 4096;

function inferFlaggedColumns(
  csvText: string,
  findingValues: readonly string[],
  hintedColumns: ReadonlySet<string>
): string[] {
  // A finding from a column name flags that column. Its value is the column
  // name, which must not be searched for in the cells.
  const uniqueValues = [...new Set(findingValues.filter((v) => v.length > 0 && !hintedColumns.has(v.trim())))];
  if (uniqueValues.length === 0 && hintedColumns.size === 0) return [];
  let parsed: { headers: string[]; rows: string[][] };
  try {
    parsed = parseCsvRecords(csvText, { allowEmpty: true });
  } catch {
    return [];
  }
  const automaton = buildMultiPatternAutomaton(uniqueValues);
  const flagged: string[] = [];
  for (let colIdx = 0; colIdx < parsed.headers.length; colIdx += 1) {
    const colName = parsed.headers[colIdx]!;
    if (hintedColumns.has(colName)) {
      flagged.push(colName);
      continue;
    }
    const uniqueCells = new Set<string>();
    for (const row of parsed.rows) {
      const cell = row[colIdx] ?? "";
      if (cell) uniqueCells.add(cell);
    }
    let matched = false;
    for (const cell of uniqueCells) {
      if (containsAnyPattern(automaton, cell)) {
        matched = true;
        break;
      }
    }
    if (matched) flagged.push(colName);
  }
  return flagged;
}

function assertCsvStructureAndIdPreserved(
  originalCsv: string,
  transformedCsv: string,
  protectedIdColumn: string | undefined,
  summary: DatasetPiiSummary
): void {
  let before: { headers: string[]; rows: string[][] };
  let after: { headers: string[]; rows: string[][] };
  try {
    before = parseCsvRecords(originalCsv, { allowEmpty: true });
    after = parseCsvRecords(transformedCsv, { allowEmpty: true });
  } catch {
    throw new DatasetPiiBlockedError("pii_transform_corrupted_csv", summary);
  }
  if (
    before.headers.length !== after.headers.length ||
    before.headers.some((h, idx) => h !== after.headers[idx]) ||
    before.rows.length !== after.rows.length
  ) {
    throw new DatasetPiiBlockedError("pii_transform_corrupted_csv", summary);
  }
  if (!protectedIdColumn) return;
  const idIdx = before.headers.indexOf(protectedIdColumn);
  if (idIdx < 0) return;
  for (let i = 0; i < before.rows.length; i += 1) {
    const beforeId = (before.rows[i]![idIdx] ?? "").trim();
    const afterId = (after.rows[i]![idIdx] ?? "").trim();
    if (!beforeId || afterId !== beforeId) {
      throw new DatasetPiiBlockedError("id_column_pii_conflict", summary);
    }
  }
}

export class DatasetPiiBlockedError extends Error {
  readonly code = "pii_upload_blocked" as const;
  constructor(
    readonly blockReason: string,
    readonly piiSummary: DatasetPiiSummary
  ) {
    super(`Dataset ingestion blocked by PII policy (${blockReason}).`);
    this.name = "DatasetPiiBlockedError";
  }
}

export type DatasetPiiProtectionDep = Pick<PiiProtectionService, "evaluateText"> &
  Partial<Pick<PiiProtectionService, "evaluateArtifact" | "evaluateDatasetCsv">>;

/**
 * Classifies a Bronze CSV snapshot into Silver metadata (`DatasetPiiSummary`),
 * running full-file local rule scanning alongside bounded multi-window preview
 * sampling (`fact 12` / H7 / M6), and validating `protectedIdColumn` preservation
 * across PII transformations (H8).
 */
export async function classifyAndNormalizeDatasetCsv(input: {
  tenantId: string;
  csvText: string;
  piiProtection?: DatasetPiiProtectionDep;
  enforcePolicy?: boolean;
  protectedIdColumn?: string;
  signal?: AbortSignal;
}): Promise<{
  silverCsvText: string;
  piiSummary: DatasetPiiSummary;
}> {
  const { tenantId, csvText, piiProtection, enforcePolicy = true, protectedIdColumn } = input;
  const ruleScan = DEFAULT_RULE_DETECTOR.detectCsv(csvText, {
    entityTypes: [...PII_ENTITY_TYPES]
  });
  const hintedColumns = new Set(ruleScan.headerHints.map((f) => f.value.trim()));
  const ruleValues = ruleScan.findings.map((f) => f.value);
  const ruleTypes = [...new Set(ruleScan.findings.map((f) => f.entityType))];

  if (!piiProtection) {
    return {
      silverCsvText: csvText,
      piiSummary: {
        piiDetected: ruleScan.findings.length > 0,
        entityTypes: ruleTypes,
        action: "allow",
        flaggedColumns: inferFlaggedColumns(csvText, ruleValues, hintedColumns),
        findingCount: ruleScan.findings.length,
        previewStrategy: "rules_only"
      }
    };
  }

  let decision: PiiDecision;
  if (piiProtection.evaluateDatasetCsv) {
    decision = await piiProtection.evaluateDatasetCsv({ tenantId, csvText, signal: input.signal });
  } else {
    // Fallback for lightweight unit mocks lacking evaluateDatasetCsv:
    // bound text sent to evaluateText to at most a sampled preview when large.
    const sampled = buildCsvPreview(csvText, {
      maxRows: 10,
      maxBytes: BOUNDED_FALLBACK_PREVIEW_BYTES,
      strategy: "sampled"
    });
    const textInput =
      Buffer.byteLength(csvText, "utf8") <= BOUNDED_FALLBACK_PREVIEW_BYTES ? csvText : sampled;
    decision = await piiProtection.evaluateText({
      tenantId,
      text: textInput,
      subject: { kind: "upload" }
    });
    if (piiProtection.evaluateArtifact && sampled.length > 0 && decision.action !== "block" && decision.action !== "transform") {
      const artifactDecision = await piiProtection.evaluateArtifact({
        tenantId,
        artifact: {
          artifactId: `dataset-sampled-${Date.now()}`,
          contentType: "text/csv",
          readContent: async () => sampled,
          entityTypes: []
        },
        subject: { kind: "upload" }
      });
      if (artifactDecision.action === "block") {
        decision = artifactDecision;
      } else if ("findings" in artifactDecision && artifactDecision.findings.length > 0 && decision.action === "allow") {
        decision = artifactDecision;
      }
    }
  }

  const decisionTypes = "findings" in decision ? decision.findings.map((f) => f.entityType) : [];
  const decisionValues =
    "findings" in decision
      ? decision.findings.map((f) => f.value).filter((v): v is string => typeof v === "string")
      : [];
  const combinedTypes = [...new Set([...ruleTypes, ...decisionTypes])];
  const combinedValues = [...ruleValues, ...decisionValues];
  const findingCount = Math.max(
    ruleScan.findings.length,
    "findings" in decision ? decision.findings.length : 0
  );

  if (decision.action === "block") {
    const piiSummary: DatasetPiiSummary = {
      piiDetected: true,
      entityTypes: [...new Set([...combinedTypes, decision.blockReason])],
      action: "block",
      flaggedColumns: inferFlaggedColumns(csvText, combinedValues, hintedColumns),
      findingCount: Math.max(1, findingCount),
      previewStrategy: "head_tail_sampled"
    };
    if (enforcePolicy) {
      throw new DatasetPiiBlockedError(decision.blockReason, piiSummary);
    }
    return { silverCsvText: csvText, piiSummary };
  }

  if (decision.action === "transform") {
    const summary: DatasetPiiSummary = {
      piiDetected: true,
      entityTypes: combinedTypes,
      action: "transform",
      flaggedColumns: inferFlaggedColumns(csvText, combinedValues, hintedColumns),
      findingCount: Math.max(1, findingCount),
      previewStrategy: "head_tail_sampled"
    };
    assertCsvStructureAndIdPreserved(csvText, decision.transformedText, protectedIdColumn, summary);
    return { silverCsvText: decision.transformedText, piiSummary: summary };
  }

  // With the policy off or out of scope, only the local rules read the file.
  const providerSkipped =
    decision.action === "allow" && (decision.reason === "disabled" || decision.reason === "scope_excluded");
  return {
    silverCsvText: csvText,
    piiSummary: {
      piiDetected: decision.action === "report" || findingCount > 0,
      entityTypes: combinedTypes,
      action: "allow",
      flaggedColumns: inferFlaggedColumns(csvText, combinedValues, hintedColumns),
      findingCount,
      previewStrategy: providerSkipped ? "rules_only" : "head_tail_sampled"
    }
  };
}
