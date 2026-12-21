import type { PiiMode, PiiProtectionSettings } from "@cogniplane/shared-types";
import type { PiiFindingEncryptor } from "./pii-finding-encryption.js";
import { isPiiSubjectInScope, PiiImportScopeRegistry } from "./pii-import-scopes.js";
import {
  logPiiPolicyHealth,
  PII_POLICY_INVALID_CODE,
  PII_POLICY_INVALID_MESSAGE,
  resolvePiiPolicy,
  type ResolvedPiiPolicy
} from "./pii-policy.js";
import type {
  PiiFinding,
  PiiProvider,
  PiiScanArtifactInput
} from "./pii-provider.js";
import type { RuleBasedPiiDetector } from "./rule-based-pii-detector.js";
import {
  buildMultiPatternAutomaton,
  containsAnyPattern,
  hasOverlappingPatternMatches,
  replacePatternsLinear
} from "./multi-pattern.js";
import { isPdfContentType } from "./pdf-ocr.js";

export interface PiiPolicyReader {
  /**
   * One read of the PII settings of a tenant. `stored` is the stored
   * `piiProtection` value, not checked, or `null` when the tenant has none.
   * The service resolves it with `resolvePiiPolicy`. `revision` is the
   * settings revision of the same row: 0 when the tenant never saved PII
   * settings.
   */
  readPiiProtection(tenantId: string): Promise<{ stored: unknown; revision: number }>;
}

export type PiiSubject =
  | { kind: "chat_prompt" }
  | { kind: "upload" }
  /**
   * A file from an import source. `subjectKind` is the value the source
   * registered in `PiiImportScopeRegistry`; its scope toggle decides the scan.
   */
  | { kind: "import"; subjectKind: string }
  /**
   * Aggregated skill-improvement corpus (many sessions' prompts AND tool
   * outputs). Not tied to any tenant scope toggle: disabling the chatPrompts
   * scope must not silently disable the corpus gate.
   */
  | { kind: "skill_corpus" };

export type PiiDecision =
  | { action: "allow"; reason: "disabled" | "scope_excluded" | "no_findings" }
  | {
      action: "report";
      findings: PiiFinding[];
      providerType: string | null;
      providerModel: string | null;
    }
  | {
      action: "block";
      findings: PiiFinding[];
      blockReason: string;
      providerType: string | null;
      providerModel: string | null;
    }
  | {
      action: "transform";
      transformedText: string;
      findings: PiiFinding[];
      providerType: string | null;
      providerModel: string | null;
    };

/** The mode and the settings revision that one evaluation applied. */
export type PiiAppliedPolicy = {
  /**
   * The mode that the evaluation applied. `off` when it scanned nothing:
   * protection is off, or the subject is out of scope.
   */
  mode: PiiMode;
  /** The revision of the tenant PII settings that the evaluation read. */
  revision: number;
};

/** A decision and the policy that made it, both from one read of the settings. */
export type PiiEvaluation = {
  decision: PiiDecision;
  appliedPolicy: PiiAppliedPolicy;
};

export interface PiiServiceEvaluateTextInput {
  tenantId: string;
  text: string;
  subject: PiiSubject;
}

export interface PiiServiceEvaluateArtifactInput {
  tenantId: string;
  artifact: PiiScanArtifactInput;
  subject: PiiSubject;
}

export interface PiiProtectionServiceOptions {
  policyReader: PiiPolicyReader;
  ruleDetector: RuleBasedPiiDetector;
  /**
   * Optional provider. When absent, the service still honors `off` and `detect`
   * (via rule detection only) and fails closed on `block`/`transform` because
   * no provider is available to complete the decision.
   */
  provider?: PiiProvider;
  timeoutMs: number;
  /**
   * Hard cap on artifact bytes read into memory for a scan. Reading beyond
   * this throws `file_too_large` (permanent failure).
   */
  artifactMaxBytes?: number;
  /**
   * Set when PDF OCR is on: the OCR budget. A PDF evaluation gets
   * `timeoutMs` plus this budget. Other evaluations keep `timeoutMs`.
   */
  pdfOcrBudgetMs?: number;
  /**
   * CSV preview budget — header + first N data rows or this many bytes,
   * whichever is smaller.
   */
  csvPreviewRows?: number;
  csvPreviewMaxBytes?: number;
  /**
   * Required when any tenant uses `rawRetention='reversible_encrypted'`. When
   * absent, that retention mode throws `pii_kek_missing` rather than silently
   * persisting plaintext or stripping to empty string.
   */
  findingEncryptor?: PiiFindingEncryptor;
  /** Import sources and their scope toggles. Without it, every import is in scope. */
  importScopes?: Pick<PiiImportScopeRegistry, "list" | "findBySubjectKind">;
  /** Gets one line for each evaluation of a stored policy that is not valid. */
  logger?: { warn(payload: unknown, message: string): void; error(payload: unknown, message: string): void };
}

export class PiiProtectionServiceError extends Error {
  readonly code: string;
  /** The settings revision that the evaluation read, when the error comes from the policy. */
  readonly policyRevision?: number;
  constructor(code: string, message: string, options: { policyRevision?: number } = {}) {
    super(message);
    this.name = "PiiProtectionServiceError";
    this.code = code;
    if (options.policyRevision !== undefined) this.policyRevision = options.policyRevision;
  }
}

/**
 * Object storage did not give the file of a scan in time, or failed in a way
 * that a retry can fix. It is not a verdict on the file: a queued scan runs
 * again later and this failure does not use its scan budget
 * (`PiiScanJobStore.recordFailure` with `transient`).
 */
export const PII_STORAGE_UNAVAILABLE_CODE = "pii_storage_unavailable";

export function piiStorageUnavailableError(): PiiProtectionServiceError {
  return new PiiProtectionServiceError(
    PII_STORAGE_UNAVAILABLE_CODE,
    "File storage did not return the file for the PII scan in time."
  );
}

/** One read of the stored policy: the tenant, the resolved policy, and the revision of its row. */
export type PiiPolicyRead = { tenantId: string; policy: ResolvedPiiPolicy; revision: number };

export class PiiProtectionService {
  private readonly importScopes: Pick<PiiImportScopeRegistry, "list" | "findBySubjectKind">;

  constructor(private readonly options: PiiProtectionServiceOptions) {
    this.importScopes = options.importScopes ?? new PiiImportScopeRegistry();
  }

  async getPolicy(tenantId: string): Promise<ResolvedPiiPolicy> {
    return (await this.readPolicy(tenantId)).policy;
  }

  /**
   * One read of the stored policy and its revision. A caller that routes on
   * the policy before an evaluation passes this read to the evaluation. Then
   * the routing, the decision, and the record use the same policy: a second
   * read could see a save that the decision did not apply.
   */
  async readPolicy(tenantId: string): Promise<PiiPolicyRead> {
    const { stored, revision } = await this.options.policyReader.readPiiProtection(tenantId);
    const policy = resolvePiiPolicy(stored, this.importScopes);
    logPiiPolicyHealth(this.options.logger, tenantId, policy);
    return { tenantId, policy, revision };
  }

  isSubjectInScope(policy: ResolvedPiiPolicy, subject: PiiSubject): boolean {
    return isPiiSubjectInScope(policy.settings, subject, this.importScopes);
  }

  // Decides before any provider call. Null means: scan in `settings.mode`.
  private gate({ policy, revision }: PiiPolicyRead, subject: PiiSubject): PiiDecision | null {
    if (policy.activation === "off") return { action: "allow", reason: "disabled" };
    if (!this.isSubjectInScope(policy, subject)) return { action: "allow", reason: "scope_excluded" };
    if (policy.activation === "invalid") {
      throw new PiiProtectionServiceError(PII_POLICY_INVALID_CODE, PII_POLICY_INVALID_MESSAGE, {
        policyRevision: revision
      });
    }
    return null;
  }

  /**
   * Enforce the configured `timeoutMs` budget across the WHOLE evaluation —
   * policy lookup, rule detection, the provider round-trip, and redaction — not
   * just an individual HTTP call. `evaluateText`/`evaluateArtifact` run on the
   * critical `POST /messages` path (block/transform are synchronous there), so a
   * hung policy lookup or a provider that ignores its own per-request timeout
   * must never block the turn indefinitely. On timeout we REJECT (fail-closed):
   * the caller treats a thrown PII error as "do not forward the text", which is
   * the safe outcome for block/transform and a hard stop for sync detect.
   *
   * The timeout also ABORTS the in-flight work via the AbortSignal passed to
   * `run` (threaded down to the provider's HTTP call) — losing the race must
   * not leave a dangling LLM request holding a connection until the provider's
   * own timeout fires.
   */
  private async withTimeout<T>(
    op: string,
    run: (signal: AbortSignal | undefined) => Promise<T>,
    extraMs = 0,
    // Called when the budget ends. An error it returns replaces `pii_timeout`.
    // It reads the state before the abort, so the abort cannot hide it.
    timeoutError?: () => PiiProtectionServiceError | undefined
  ): Promise<T> {
    const budget = this.options.timeoutMs > 0 ? this.options.timeoutMs + extraMs : this.options.timeoutMs;
    if (!budget || budget <= 0) {
      return run(undefined);
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = timeoutError?.() ?? new PiiProtectionServiceError(
          "pii_timeout",
          `PII ${op} exceeded the ${budget}ms timeout budget`
        );
        controller.abort(new DOMException(`PII ${op} timeout`, "AbortError"));
        reject(error);
      }, budget);
    });
    try {
      return await Promise.race([run(controller.signal), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async evaluateText(input: PiiServiceEvaluateTextInput): Promise<PiiDecision> {
    return (await this.evaluateTextWithPolicy(input)).decision;
  }

  /**
   * Same as `evaluateText`. Also gives the mode and the settings revision that
   * the decision applied. With `read`, the evaluation uses that read and does
   * not read the policy again.
   */
  async evaluateTextWithPolicy(input: PiiServiceEvaluateTextInput, read?: PiiPolicyRead): Promise<PiiEvaluation> {
    return this.withTimeout("text evaluation", async (signal) => {
      const policyRead = read ?? (await this.readPolicy(input.tenantId));
      assertReadForTenant(policyRead, input.tenantId);
      return evaluation(policyRead, await this.decideText(policyRead, input, signal));
    });
  }

  private async decideText(
    read: PiiPolicyRead,
    input: PiiServiceEvaluateTextInput,
    signal: AbortSignal | undefined
  ): Promise<PiiDecision> {
    const gated = this.gate(read, input.subject);
    if (gated) return gated;
    const policy = read.policy;
    const settings = policy.settings;
    const mode: PiiMode = settings.mode;

    const ruleResult = this.options.ruleDetector.detect(input.text, {
      entityTypes: settings.detectors.entityTypes
    });

    if (mode === "detect") {
      const combined = await this.runDetectWithOptionalProvider({
        settings,
        text: input.text,
        ruleFindings: ruleResult.findings,
        providerUsable: policy.providerUsable,
        signal
      });
      return this.decideFromCombined(combined, settings, input.tenantId, (sealed) => ({
        action: "report",
        findings: sealed,
        providerType: combined.providerType,
        providerModel: combined.providerModel
      }));
    }

    if (mode === "block") {
      const combined = await this.runDetectWithOptionalProvider({
        settings,
        text: input.text,
        ruleFindings: ruleResult.findings,
        failClosed: true,
        providerUsable: policy.providerUsable,
        signal
      });
      return this.decideFromCombined(combined, settings, input.tenantId, (sealed) => ({
        action: "block",
        findings: sealed,
        blockReason: combined.findings[0]?.entityType ?? "unknown",
        providerType: combined.providerType,
        providerModel: combined.providerModel
      }));
    }

    if (!this.options.provider) {
      throw new PiiProtectionServiceError(
        "pii_provider_unavailable",
        "transform mode requires a configured PII provider"
      );
    }

    const transformResult = await this.callProvider(() =>
      this.options.provider!.transformText(
        {
          text: input.text,
          entityTypes: settings.detectors.entityTypes,
          model: resolveProviderModel(settings)
        },
        signal
      )
    );

    const mergedFindings = mergeFindings(ruleResult.findings, transformResult.findings);
    if (mergedFindings.length === 0) {
      return { action: "allow", reason: "no_findings" };
    }

    // Belt-and-suspenders: never trust the model to have redacted the spans it
    // (or the rule detector) flagged. Scrub against the FULL merged finding set
    // — rule hits AND LLM-only types (person_name/address) — so a model that
    // returns its findings but leaves the values in `transformedText` can't
    // leak PII downstream.
    const scrubbedText = enforceRedactions(transformResult.transformedText, mergedFindings);

    // Fail closed: if any flagged value still appears verbatim in the output
    // (e.g. overlapping spans the scrub couldn't fully resolve), refuse to
    // return a "transformed" decision rather than persist/forward raw PII.
    const leaked = mergedFindings.find(
      (finding) => finding.value && scrubbedText.includes(finding.value)
    );
    if (leaked) {
      throw new PiiProtectionServiceError(
        "pii_transform_incomplete",
        `transform output still contains a '${leaked.entityType}' value after redaction`
      );
    }

    return {
      action: "transform",
      transformedText: scrubbedText,
      findings: this.applyRetentionPolicy(mergedFindings, settings.rawRetention, input.tenantId),
      providerType: transformResult.providerType,
      providerModel: transformResult.providerModel
    };
  }

  async evaluateArtifact(input: PiiServiceEvaluateArtifactInput): Promise<PiiDecision> {
    return (await this.evaluateArtifactWithPolicy(input)).decision;
  }

  /**
   * Same as `evaluateArtifact`. Also gives the mode and the settings revision
   * that the decision applied. With `read`, the evaluation uses that read and
   * does not read the policy again.
   */
  async evaluateArtifactWithPolicy(
    input: PiiServiceEvaluateArtifactInput,
    read?: PiiPolicyRead
  ): Promise<PiiEvaluation> {
    const ocrBudgetMs = isPdfContentType(input.artifact.contentType) ? this.options.pdfOcrBudgetMs ?? 0 : 0;
    return this.withTimeout("artifact evaluation", async (signal) => {
      const policyRead = read ?? (await this.readPolicy(input.tenantId));
      assertReadForTenant(policyRead, input.tenantId);
      return evaluation(policyRead, await this.decideArtifact(policyRead, input, signal));
    }, ocrBudgetMs, () => (input.artifact.storageReadInProgress?.() ? piiStorageUnavailableError() : undefined));
  }

  /**
   * Evaluates a dataset CSV snapshot (Phase 2 H7 / M6):
   * runs full-file deterministic rule detection locally and sends AT MOST ONE
   * bounded multi-window `sampled` preview to the provider (never the full CSV).
   */
  async evaluateDatasetCsv(input: {
    tenantId: string;
    csvText: string;
    signal?: AbortSignal;
  }): Promise<PiiDecision> {
    return this.withTimeout("dataset csv evaluation", async (signal) => {
      const policyRead = await this.readPolicy(input.tenantId);
      assertReadForTenant(policyRead, input.tenantId);
      const gated = this.gate(policyRead, { kind: "upload" });
      if (gated) return gated;

      const settings = policyRead.policy.settings;
      const mode = settings.mode;
      const maxBytes = this.options.artifactMaxBytes ?? 5 * 1024 * 1024;
      if (Buffer.byteLength(input.csvText, "utf8") > maxBytes) {
        throw new PiiProtectionServiceError(
          "file_too_large",
          `Artifact exceeds the ${maxBytes}-byte PII scan cap`
        );
      }

      const ruleFindings = this.options.ruleDetector.detectCsv(input.csvText, {
        entityTypes: settings.detectors.entityTypes
      }).findings;
      // Separate literal content detections from header-level hints so transform
      // mode never scrubs column header names (e.g. "email", "name") (M6/L12).
      const valueRuleFindings =
        mode === "transform"
          ? this.options.ruleDetector.detect(input.csvText, {
              entityTypes: settings.detectors.entityTypes
            }).findings
          : ruleFindings;
      const valueRuleKeys = new Set(valueRuleFindings.map((rf) => `${rf.entityType}\0${rf.value}`));

      const previewMaxRows = this.options.csvPreviewRows ?? 10;
      const previewMaxBytes = this.options.csvPreviewMaxBytes ?? 4096;
      const rawCsvRecords = splitCsvPhysicalRecords(input.csvText);
      const dataLines = rawCsvRecords.slice(1).filter((line) => line.length > 0);
      const withinSample =
        Buffer.byteLength(input.csvText, "utf8") <= previewMaxBytes &&
        dataLines.length <= previewMaxRows;
      const sampledPreview = buildCsvPreview(input.csvText, {
        maxRows: previewMaxRows,
        maxBytes: previewMaxBytes,
        strategy: "sampled"
      });

      let combinedFindings = mode === "transform" ? valueRuleFindings : ruleFindings;
      let providerType: string | null = null;
      let providerModel: string | null = null;
      let preTransformedText: string | null = null;

      if (this.options.provider && policyRead.policy.providerUsable) {
        try {
          if (mode === "transform" && withinSample) {
            // Single bounded transform call when the entire CSV fits inside both row & byte budgets (H7).
            const tr = await this.callProvider(() =>
              this.options.provider!.transformText(
                {
                  text: input.csvText,
                  entityTypes: settings.detectors.entityTypes,
                  model: resolveProviderModel(settings)
                },
                signal ?? input.signal
              )
            );
            combinedFindings = mergeFindings(valueRuleFindings, tr.findings);
            providerType = tr.providerType;
            providerModel = tr.providerModel;
            preTransformedText = tr.transformedText;
          } else {
            const scan = await this.callProvider(async () => {
              if (this.options.provider!.scanCsvPreview) {
                return this.options.provider!.scanCsvPreview(
                  {
                    artifactId: `dataset-${Date.now()}`,
                    preview: sampledPreview,
                    entityTypes: settings.detectors.entityTypes,
                    model: resolveProviderModel(settings)
                  },
                  signal ?? input.signal
                );
              }
              return this.options.provider!.detectText(
                {
                  text: sampledPreview,
                  entityTypes: settings.detectors.entityTypes,
                  model: resolveProviderModel(settings)
                },
                signal ?? input.signal
              );
            });
            combinedFindings = mergeFindings(combinedFindings, scan.findings);
            providerType = scan.providerType;
            providerModel = scan.providerModel;
          }
        } catch (error) {
          if (mode !== "detect" || !isBreakerOpenError(error)) {
            throw error;
          }
        }
      } else if (mode === "block" || mode === "transform") {
        throw new PiiProtectionServiceError(
          "pii_provider_unavailable",
          `${mode} mode requires a configured PII provider`
        );
      }

      if (combinedFindings.length === 0) {
        return { action: "allow", reason: "no_findings" };
      }

      if (mode === "block") {
        return {
          action: "block",
          findings: this.applyRetentionPolicy(combinedFindings, settings.rawRetention, input.tenantId),
          blockReason: combinedFindings[0]?.entityType ?? "unknown",
          providerType,
          providerModel
        };
      }

      if (mode === "transform") {
        // Fail closed when any finding lacks a literal value (e.g. empty preview finding)
        // or was only identified by the provider outside bounded sample rules (H7/M6).
        const unresolvedEmptyOrUnsampled = combinedFindings.some(
          (f) => !f.value || (!withinSample && !valueRuleKeys.has(`${f.entityType}\0${f.value}`))
        );
        if (unresolvedEmptyOrUnsampled) {
          throw new PiiProtectionServiceError(
            "pii_transform_incomplete",
            "CSV contains PII that cannot be completely redacted within bounded preview transform limits."
          );
        }

        const findingValues = combinedFindings.map((f) => f.value).filter((v) => v.length > 0);
        const combinedAutomaton = buildMultiPatternAutomaton(findingValues);
        const origHeaderLine = rawCsvRecords[0] ?? "";
        const origDataText = rawCsvRecords.slice(1).join("\n");

        // Reject literal PII in the CSV header row rather than silently preserving it (H7).
        const headerRuleHits = this.options.ruleDetector.detect(origHeaderLine, {
          entityTypes: settings.detectors.entityTypes
        }).findings;
        if (headerRuleHits.length > 0 || containsAnyPattern(combinedAutomaton, origHeaderLine)) {
          throw new PiiProtectionServiceError(
            "pii_transform_incomplete",
            "CSV header row contains literal PII that cannot be redacted safely."
          );
        }

        const rawLines = preTransformedText ? splitCsvPhysicalRecords(preTransformedText) : rawCsvRecords;
        const headerLine = rawLines[0] ?? "";
        const candidateDataText = rawLines.slice(1).join("\n");
        let scrubbedBody = enforceRedactions(candidateDataText, combinedFindings);

        // If the provider left an overlapping tail or literal PII unredacted, re-scrub
        // deterministically from original data spans so overlapping findings merge cleanly.
        const needsDeterministicOverlapScrub =
          preTransformedText !== null &&
          (hasOverlappingPatternMatches(origDataText, findingValues) ||
            this.options.ruleDetector.detect(scrubbedBody, { entityTypes: settings.detectors.entityTypes }).findings.length > 0);
        if (needsDeterministicOverlapScrub) {
          scrubbedBody = enforceRedactions(origDataText, combinedFindings);
        }
        const transformedText = rawCsvRecords.length > 1 ? `${origHeaderLine}\n${scrubbedBody}` : headerLine;

        const residualRuleHits = this.options.ruleDetector.detect(scrubbedBody, {
          entityTypes: settings.detectors.entityTypes
        }).findings;
        const leaked = containsAnyPattern(combinedAutomaton, scrubbedBody) || residualRuleHits.length > 0;
        if (leaked) {
          throw new PiiProtectionServiceError(
            "pii_transform_incomplete",
            "CSV contains PII that cannot be completely redacted within bounded preview transform limits."
          );
        }

        return {
          action: "transform",
          transformedText,
          findings: this.applyRetentionPolicy(combinedFindings, settings.rawRetention, input.tenantId),
          providerType,
          providerModel
        };
      }

      return {
        action: "report",
        findings: this.applyRetentionPolicy(combinedFindings, settings.rawRetention, input.tenantId),
        providerType,
        providerModel
      };
    });
  }

  private async decideArtifact(
    read: PiiPolicyRead,
    input: PiiServiceEvaluateArtifactInput,
    signal: AbortSignal | undefined
  ): Promise<PiiDecision> {
    const gated = this.gate(read, input.subject);
    if (gated) return gated;
    const policy = read.policy;
    const settings = policy.settings;

    // Reject binary content types up front — the rule detector and the LLM both
    // produce noise on binary bytes decoded as UTF-8, and we'd waste tokens.
    if (!isScannableContentType(input.artifact.contentType)) {
      throw unsupportedPiiContentTypeError(input.artifact.contentType);
    }

    // Always run rule-based detection first — it catches obvious PII deterministically
    // and keeps the detect/block policies working even when the provider is disabled.
    const content = await input.artifact.readContent(signal);
    // Block mode allows a file only when the scan read all of it. With OCR
    // on, a PDF whose pages OCR did not all read could hide PII in an image.
    assertCompleteImageScanForBlock(settings.mode, input.artifact);
    const maxBytes = this.options.artifactMaxBytes ?? 5 * 1024 * 1024;
    if (Buffer.byteLength(content, "utf8") > maxBytes) {
      throw new PiiProtectionServiceError(
        "file_too_large",
        `Artifact exceeds the ${maxBytes}-byte PII scan cap`
      );
    }
    const ruleFindings = isCsvContentType(input.artifact.contentType)
      ? this.options.ruleDetector.detectCsv(content, { entityTypes: settings.detectors.entityTypes }).findings
      : this.options.ruleDetector.detect(content, { entityTypes: settings.detectors.entityTypes }).findings;

    let combinedFindings = ruleFindings;
    let providerType: string | null = null;
    let providerModel: string | null = null;

    if (this.options.provider && policy.providerUsable) {
      try {
        const scan = await this.callProvider(() => this.scanWithProvider(input.artifact, content, settings, signal));
        combinedFindings = mergeFindings(ruleFindings, scan.findings);
        providerType = scan.providerType;
        providerModel = scan.providerModel;
      } catch (error) {
        // detect mode keeps working off rule findings during a provider
        // outage; block stays fail-closed.
        if (settings.mode !== "detect" || !isBreakerOpenError(error)) {
          throw error;
        }
      }
    }

    if (combinedFindings.length === 0) {
      return { action: "allow", reason: "no_findings" };
    }

    if (settings.mode === "block") {
      const blockReason = combinedFindings[0]?.entityType ?? "unknown";
      return {
        action: "block",
        findings: this.applyRetentionPolicy(combinedFindings, settings.rawRetention, input.tenantId),
        blockReason,
        providerType,
        providerModel
      };
    }

    // detect and transform both surface as report. The service does not transform artifacts.
    return {
      action: "report",
      findings: this.applyRetentionPolicy(combinedFindings, settings.rawRetention, input.tenantId),
      providerType,
      providerModel
    };
  }

  private async runDetectWithOptionalProvider(args: {
    settings: PiiProtectionSettings;
    text: string;
    ruleFindings: PiiFinding[];
    failClosed?: boolean;
    // False when the stored provider fields are invalid: rules only.
    providerUsable: boolean;
    signal?: AbortSignal;
  }): Promise<{
    findings: PiiFinding[];
    providerType: string | null;
    providerModel: string | null;
  }> {
    if (!this.options.provider || !args.providerUsable) {
      if (args.failClosed && args.settings.mode === "block") {
        throw new PiiProtectionServiceError(
          "pii_provider_unavailable",
          "block mode requires a configured PII provider"
        );
      }
      return { findings: args.ruleFindings, providerType: null, providerModel: null };
    }

    let providerResult;
    try {
      providerResult = await this.callProvider(() =>
        this.options.provider!.detectText(
          {
            text: args.text,
            entityTypes: args.settings.detectors.entityTypes,
            model: resolveProviderModel(args.settings)
          },
          args.signal
        )
      );
    } catch (error) {
      // In detect mode (failClosed=false), a breaker-open error means the
      // provider is currently unhealthy. Degrade to rules-only findings so
      // detect keeps reporting deterministic PII during outages instead of
      // 503-ing the user. Block / transform stay fail-closed.
      if (!args.failClosed && isBreakerOpenError(error)) {
        return { findings: args.ruleFindings, providerType: null, providerModel: null };
      }
      throw error;
    }

    return {
      findings: mergeFindings(args.ruleFindings, providerResult.findings),
      providerType: providerResult.providerType,
      providerModel: providerResult.providerModel
    };
  }

  /**
   * Picks the right provider call for the artifact. CSV uses the column-aware
   * `scanCsvPreview` (header + first N rows, byte-capped) when the provider
   * supports it — falls back to `scanArtifact` if not. Non-CSV always uses
   * `scanArtifact` over the full content.
   */
  private async scanWithProvider(
    artifact: PiiScanArtifactInput,
    content: string,
    settings: PiiProtectionSettings,
    signal: AbortSignal | undefined
  ): Promise<{
    findings: PiiFinding[];
    providerType: string | null;
    providerModel: string | null;
  }> {
    if (isCsvContentType(artifact.contentType) && this.options.provider!.scanCsvPreview) {
      const preview = buildCsvPreview(content, {
        maxRows: this.options.csvPreviewRows ?? 10,
        maxBytes: this.options.csvPreviewMaxBytes ?? 4096
      });
      const result = await this.options.provider!.scanCsvPreview(
        {
          artifactId: artifact.artifactId,
          preview,
          entityTypes: settings.detectors.entityTypes,
          model: resolveProviderModel(settings)
        },
        signal
      );
      return {
        findings: result.findings,
        providerType: result.providerType,
        providerModel: result.providerModel
      };
    }
    const result = await this.options.provider!.scanArtifact(
      {
        artifactId: artifact.artifactId,
        contentType: artifact.contentType,
        readContent: async () => content,
        entityTypes: settings.detectors.entityTypes,
        model: resolveProviderModel(settings)
      },
      signal
    );
    return {
      findings: result.findings,
      providerType: result.providerType,
      providerModel: result.providerModel
    };
  }

  private async callProvider<TResult>(run: () => Promise<TResult>): Promise<TResult> {
    try {
      return await run();
    } catch (error) {
      // Surface breaker-open as its own code so callers can distinguish it
      // from a one-off provider blip (and decide whether to degrade or 503).
      const code =
        error instanceof Error && /breaker_open/.test((error as { code?: string }).code ?? "")
          ? "pii_provider_breaker_open"
          : "pii_provider_unavailable";
      throw new PiiProtectionServiceError(
        code,
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  // Applies the tenant's `rawRetention` policy to a finding list before the
  // findings cross the service boundary. Decisions returned from the service
  // are what gets persisted to `pii_scan_runs.findings_json`, surfaced in
  // admin reads, and serialized into audit payloads — so transforming `value`
  // here keeps raw PII out of every downstream sink.
  //
  // - `never`: strip `value` entirely.
  // - `admin_only`: keep `value`; admin-only access is enforced by the admin
  //   route which already requires admin role.
  // - `reversible_encrypted`: encrypt `value` with the tenant-scoped DEK.
  //   Throws `pii_kek_missing` if no encryptor is configured — we refuse to
  //   silently downgrade to plaintext or empty under a setting that promises
  //   encryption.
  //
  // Shared finalize step for the detect/block branches in evaluateText:
  // short-circuit on zero findings, otherwise seal the findings under the
  // retention policy and let the caller assemble the final decision.
  // Transform mode doesn't fit this shape (its findings come from a merge
  // step, not directly from `combined`), so it stays inline in evaluateText.
  private decideFromCombined(
    combined: { findings: PiiFinding[] },
    settings: PiiProtectionSettings,
    tenantId: string,
    build: (sealed: PiiFinding[]) => PiiDecision
  ): PiiDecision {
    if (combined.findings.length === 0) {
      return { action: "allow", reason: "no_findings" };
    }
    const sealed = this.applyRetentionPolicy(combined.findings, settings.rawRetention, tenantId);
    return build(sealed);
  }

  private applyRetentionPolicy(
    findings: PiiFinding[],
    retention: PiiProtectionSettings["rawRetention"],
    tenantId: string
  ): PiiFinding[] {
    if (retention === "admin_only") return findings;
    if (retention === "reversible_encrypted") {
      if (!this.options.findingEncryptor) {
        throw new PiiProtectionServiceError(
          "pii_kek_missing",
          "rawRetention='reversible_encrypted' requires PII_RETENTION_KEK to be configured"
        );
      }
      const encryptor = this.options.findingEncryptor;
      return findings.map((finding) => ({
        ...finding,
        value: encryptor.encryptValue(finding.value, tenantId)
      }));
    }
    return findings.map((finding) => ({ ...finding, value: "" }));
  }
}

/**
 * True when the evaluation scanned the subject. A policy that is off, or a
 * subject out of scope, scans nothing. A new allow reason gives a type error
 * here until it is classified.
 */
export function piiDecisionScanned(decision: PiiDecision): boolean {
  if (decision.action !== "allow") return true;
  switch (decision.reason) {
    case "no_findings":
      return true;
    case "disabled":
    case "scope_excluded":
      return false;
    default: {
      const reason: never = decision.reason;
      throw new Error(`Unknown PII allow reason: ${String(reason)}`);
    }
  }
}

// A decision that scanned nothing applied mode `off`.
// A read that a caller passes in must be for the same tenant. Another
// tenant's policy must never decide this tenant's content.
function assertReadForTenant(read: PiiPolicyRead, tenantId: string): void {
  if (read.tenantId !== tenantId) {
    throw new Error("PII policy read is for a different tenant");
  }
}

function evaluation({ policy, revision }: PiiPolicyRead, decision: PiiDecision): PiiEvaluation {
  return { decision, appliedPolicy: { mode: piiDecisionScanned(decision) ? policy.settings.mode : "off", revision } };
}

function isBreakerOpenError(error: unknown): boolean {
  return (
    error instanceof PiiProtectionServiceError &&
    error.code === "pii_provider_breaker_open"
  );
}

/**
 * Build a CSV preview = header row + up to `maxRows` data rows, truncated
 * once cumulative size exceeds `maxBytes`. The header is always included
 * even if it alone exceeds the byte budget — column structure is more
 * valuable to the LLM than any single data row.
 *
 * Splits on \n only (handling \r\n by trimming), so we don't worry about
 * embedded newlines inside quoted CSV cells. The cost of misidentifying
 * a "row" inside a quoted multi-line value is bounded — at worst the
 * preview has slightly different content than expected, never more bytes
 * than the budget.
 */
function splitCsvPhysicalRecords(csvText: string): string[] {
  const input = csvText.replace(/^\uFEFF/, "");
  const records: string[] = [];
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          i += 1;
        } else {
          inQuotes = false;
        }
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === "\r" || ch === "\n") {
      records.push(input.slice(start, i));
      if (ch === "\r" && input[i + 1] === "\n") i += 1;
      start = i + 1;
    }
  }
  if (start < input.length || records.length === 0) {
    records.push(input.slice(start));
  }
  return records;
}

export function buildCsvPreview(
  content: string,
  options: { maxRows: number; maxBytes: number; strategy?: "head" | "sampled" }
): string {
  const lines = splitCsvPhysicalRecords(content);
  if (lines.length === 0) return "";
  const out: string[] = [];
  // The budget is UTF-8 bytes, so non-ASCII text cannot exceed it.
  let bytes = 0;
  // Always include the header. If even the header is over budget, truncate it.
  const header = truncateUtf8(lines[0] ?? "", options.maxBytes);
  out.push(header);
  bytes += Buffer.byteLength(header, "utf8") + 1; // +1 for the newline join
  const dataLines = lines.slice(1).filter((line) => line.length > 0);
  if (options.strategy === "sampled" && options.maxRows > 0 && dataLines.length > 0) {
    const indices: number[] = [];
    if (dataLines.length <= options.maxRows) {
      for (let i = 0; i < dataLines.length; i += 1) indices.push(i);
    } else if (options.maxRows === 1) {
      indices.push(0);
    } else {
      for (let slot = 0; slot < options.maxRows; slot += 1) {
        const idx = Math.round((slot * (dataLines.length - 1)) / (options.maxRows - 1));
        if (indices[indices.length - 1] !== idx) indices.push(idx);
      }
    }
    const selectedRows = indices.map((idx) => dataLines[idx] ?? "");
    const fullSelected = [header, ...selectedRows].join("\n");
    if (Buffer.byteLength(fullSelected, "utf8") <= options.maxBytes) {
      return fullSelected;
    }
    for (let pos = 0; pos < selectedRows.length; pos += 1) {
      const rawRow = selectedRows[pos]!;
      const remainingSlots = selectedRows.length - pos;
      const remainingBudget = options.maxBytes - bytes;
      if (remainingBudget <= 1) break;
      const perSlotBudget = Math.max(16, Math.floor(remainingBudget / remainingSlots));
      const row = Buffer.byteLength(rawRow, "utf8") + 1 <= perSlotBudget
        ? rawRow
        : truncateUtf8(rawRow, Math.max(1, perSlotBudget - 1));
      const rowBytes = Buffer.byteLength(row, "utf8");
      if (row.length === 0 || bytes + rowBytes + 1 > options.maxBytes) continue;
      out.push(row);
      bytes += rowBytes + 1;
    }
    return out.join("\n");
  }
  for (let i = 0; i < dataLines.length && out.length <= options.maxRows; i += 1) {
    const row = dataLines[i] ?? "";
    const rowBytes = Buffer.byteLength(row, "utf8");
    if (bytes + rowBytes + 1 > options.maxBytes) break;
    out.push(row);
    bytes += rowBytes + 1;
  }
  return out.join("\n");
}

// The longest prefix of `text` that fits in `maxBytes` UTF-8 bytes, cut at a
// character boundary.
function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let used = 0;
  let end = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character, "utf8");
    if (used + size > maxBytes) break;
    used += size;
    end += character.length;
  }
  return text.slice(0, end);
}

function assertCompleteImageScanForBlock(mode: PiiMode, artifact: PiiScanArtifactInput): void {
  if (mode !== "block") return;
  const coverage = artifact.imageCoverage?.();
  if (coverage?.imageScan !== "partial" && coverage?.imageScan !== "failed") return;
  if (coverage.reason === "busy") {
    throw new PiiProtectionServiceError(
      "pdf_ocr_busy",
      "PII protection is busy reading other PDFs. Try again later."
    );
  }
  throw new PiiProtectionServiceError(
    "pdf_ocr_incomplete",
    "PII protection could not read every page of this PDF, so the file was not accepted."
  );
}

function isCsvContentType(contentType: string): boolean {
  const normalized = contentType.toLowerCase().split(";")[0]?.trim() ?? "";
  return normalized === "text/csv" || normalized === "application/csv";
}

// Content types we scan. Callers pass a PDF as its extracted text (see
// scannable-text.ts). Other binary formats (Office, images, archives) are
// rejected with `unsupported_mime` instead of producing nonsense findings on
// garbled UTF-8.
const SCANNABLE_NON_TEXT_TYPES = new Set<string>([
  "application/csv",
  "application/json",
  "application/pdf",
  "application/xml",
  "application/x-sh",
  "application/x-yaml",
  "application/yaml"
]);

export function unsupportedPiiContentTypeError(contentType: string): PiiProtectionServiceError {
  return new PiiProtectionServiceError(
    "unsupported_mime",
    `PII protection is on for this organization and cannot scan ${contentType || "this type of"} files. Upload a text or PDF version instead.`
  );
}

export function isScannableContentType(contentType: string): boolean {
  const normalized = contentType.toLowerCase().split(";")[0]?.trim() ?? "";
  if (!normalized) return false;
  if (normalized.startsWith("text/")) return true;
  return SCANNABLE_NON_TEXT_TYPES.has(normalized);
}

function resolveProviderModel(settings: PiiProtectionSettings): string | undefined {
  const model = settings.provider.model.trim();
  if (!model) return undefined;
  return model;
}

function enforceRedactions(transformedText: string, findings: PiiFinding[]): string {
  return replacePatternsLinear(transformedText, findings);
}

function mergeFindings(a: PiiFinding[], b: PiiFinding[]): PiiFinding[] {
  const seen = new Set<string>();
  const merged: PiiFinding[] = [];
  for (const finding of [...a, ...b]) {
    const key = `${finding.entityType}:${finding.start}:${finding.end}:${finding.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(finding);
  }
  return merged;
}

export type { PiiScanArtifactInput } from "./pii-provider.js";
