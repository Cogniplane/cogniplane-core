// Hardened E2B sandbox workspace (zero deepagents/LangChain dependency).
// Preserves every security control:
// - Lazy creation on first shell/file op
// - Fixed network policy confirmed via Sandbox.getInfo before ANY command runs
// - Turn-scoped TurnToken (no AsyncLocalStorage) ensuring cancelled/ended turns run nothing
// - Single-flight acquisition per turn + lease-fenced retirement + 2-failure circuit breaker
// - Streaming readCapped cap (ARTIFACT_MAX_UPLOAD_BYTES) & capCommandOutput byte caps
// - Lexical path confinement + symlink-safe confinedDeleteCommand

import path from "node:path";

import type { FastifyBaseLogger } from "fastify";

import {
  loadE2bSandboxClass,
  toE2bCreateOptions,
  type E2bSandboxClassLike,
  type E2bSandboxInfoLike,
  type E2bSandboxLike
} from "../../runtime/e2b-sandbox.js";
import {
  checkReportedNetwork,
  SandboxNetworkPolicyError,
  SandboxNetworkPolicyUnconfirmedError,
  SandboxTurnEndedError,
  toE2bCreateNetwork,
  type SandboxNetworkPolicy
} from "../../runtime/sandbox-network-policy.js";
import { resolveInsideSandbox } from "../../runtime/sandbox-path.js";
import { createStageTimer } from "../../runtime/startup-timing.js";
import {
  SessionExecutionError,
  type SandboxNetworkFailures,
  type SessionSandboxRecord
} from "../../session-execution-store.js";
import {
  formatLineRange,
  matchGlob,
  type DeleteResult,
  type EditResult,
  type ExecuteResult,
  type GlobResult,
  type GrepMatch,
  type GrepResult,
  type LsEntry,
  type LsResult,
  type ReadResult,
  type Workspace,
  type WriteResult
} from "./types.js";

const MAX_EXECUTE_OUTPUT_CHARS = 64_000;
const MAX_EXECUTE_OUTPUT_BYTES = MAX_EXECUTE_OUTPUT_CHARS * 4;
const DEFAULT_MAX_FILE_READ_BYTES = 25 * 1024 * 1024;
const OUTSIDE_WORKSPACE_ERROR = "Path is outside the session workspace";
const DEFAULT_NETWORK_RETRY_BACKOFF_MS: readonly number[] = [250, 500, 1000];
const DELETE_NOT_FOUND_EXIT = 3;
const DELETE_OUTSIDE_WORKSPACE_EXIT = 4;

type TurnToken = { live: boolean; signal?: AbortSignal };
type Deadline = { readonly expiresAt: number };
type AcquiredSandbox = { bound: Promise<E2bSandboxLike>; sandbox: E2bSandboxLike };
type NetworkMismatch = { policyHash: string; reason: string };

export type SandboxReplacementReason = "expired" | "network_policy";

export type E2bSandboxBinding = {
  load: () => Promise<SessionSandboxRecord | null>;
  save: (
    previousId: string | null,
    sandboxId: string,
    networkPolicyHash: string,
    failures?: SandboxNetworkFailures
  ) => Promise<void>;
  release: (sandboxId: string | null, failures?: SandboxNetworkFailures) => Promise<void>;
};

export type E2bWorkspaceOptions = {
  apiKey: string;
  templateId: string;
  sandboxTimeoutMs: number;
  executeTimeoutMs: number;
  workspacePath: string;
  sessionId: string;
  runtimeId: string;
  logger: FastifyBaseLogger;
  resolveNetworkPolicy: () => Promise<SandboxNetworkPolicy>;
  networkConfirmTimeoutMs: number;
  networkRequestTimeoutMs: number;
  maxFileReadBytes?: number;
  requireOwnership?: () => Promise<void>;
  onSandboxRecreated?: (info: { previousSandboxId: string | null; reason?: SandboxReplacementReason }) => void;
  sandboxBinding?: E2bSandboxBinding;
  loadSandboxClass?: typeof loadE2bSandboxClass;
  networkRetryBackoffMs?: readonly number[];
};

const BINARY_EXTS = new Map<string, string>([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".pdf", "application/pdf"],
  [".zip", "application/zip"],
  [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  [".pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"]
]);

function isFatalSandboxError(err: unknown): boolean {
  return (
    err instanceof SandboxNetworkPolicyError ||
    err instanceof SandboxNetworkPolicyUnconfirmedError ||
    err instanceof SandboxTurnEndedError ||
    err instanceof SandboxFileTooLargeError ||
    err instanceof SessionExecutionError ||
    (err instanceof Error && err.message === "Agent sandbox has been terminated.")
  );
}

export class E2bWorkspace implements Workspace {
  readonly supportsExecute = true;

  private sandboxPromise: Promise<E2bSandboxLike> | null = null;
  private sandboxId: string | null = null;
  private failedSandboxId: string | null = null;
  private killed = false;
  private networkFailures: SandboxNetworkFailures | undefined;
  private turn: TurnToken | null = null;
  private confirmed: { sandbox: E2bSandboxLike; turn: TurnToken } | null = null;
  private acquiring: { turn: TurnToken; promise: Promise<AcquiredSandbox> } | null = null;
  private readonly pathLocks = new Map<string, Promise<void>>();

  constructor(private readonly options: E2bWorkspaceOptions) {}

  resolveMutationKey(filePath: string): string | null {
    return this.tryRemap(filePath);
  }

  private async withPathLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.pathLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next);
    this.pathLocks.set(key, tail);
    try {
      await prev;
      return await fn();
    } finally {
      release();
      if (this.pathLocks.get(key) === tail) {
        this.pathLocks.delete(key);
      }
    }
  }

  get id(): string {
    return this.sandboxId ?? this.options.runtimeId;
  }

  get isCreated(): boolean {
    return this.sandboxPromise !== null;
  }

  beginTurn(signal?: AbortSignal): () => void {
    const turn: TurnToken = { live: true, signal };
    if (this.turn) this.turn.live = false;
    this.turn = turn;
    const end = () => {
      turn.live = false;
      signal?.removeEventListener("abort", end);
    };
    if (signal?.aborted) end();
    else signal?.addEventListener("abort", end, { once: true });
    return end;
  }

  private currentTurn(): TurnToken {
    if (!this.turn) throw new SandboxNetworkPolicyUnconfirmedError("no turn has begun in this runtime");
    this.requireLive(this.turn);
    return this.turn;
  }

  private requireLive(turn: TurnToken): void {
    if (this.killed) throw new Error("Agent sandbox has been terminated.");
    if (!turn.live) throw new SandboxTurnEndedError();
  }

  private toSandboxPath(filePath: string): string {
    if (filePath.startsWith("/")) {
      const normalized = path.posix.normalize(filePath);
      const inside =
        normalized === this.options.workspacePath ||
        normalized.startsWith(`${this.options.workspacePath}/`);
      return resolveInsideSandbox(this.options.workspacePath, inside ? normalized : `.${filePath}`);
    }
    return resolveInsideSandbox(this.options.workspacePath, filePath);
  }

  private tryRemap(targetPath: string): string | null {
    try {
      return this.toSandboxPath(targetPath);
    } catch {
      return null;
    }
  }

  private toWorkspaceRelative(sandboxPath: string): string {
    const ws = path.posix.resolve(this.options.workspacePath);
    if (sandboxPath === ws) return "/";
    if (sandboxPath.startsWith(`${ws}/`)) return `/${sandboxPath.slice(ws.length + 1)}`;
    return sandboxPath;
  }

  private async withSandbox<T>(
    turn: TurnToken,
    op: (sandbox: E2bSandboxLike, live: () => void) => Promise<T>,
    retryOnSandboxGone = true
  ): Promise<T> {
    this.requireLive(turn);
    await this.reconcileSandbox(turn);
    this.requireLive(turn);
    const { bound: boundPromise, sandbox } = await this.acquireSandbox(turn);
    this.requireLive(turn);
    const live = () => this.requireLive(turn);
    try {
      return await op(sandbox, live);
    } catch (err: unknown) {
      if (!this.killed && isSandboxGoneError(err)) {
        this.options.logger.warn(
          { err, sessionId: this.options.sessionId, sandboxId: this.sandboxId, retried: retryOnSandboxGone },
          retryOnSandboxGone
            ? "E2B sandbox gone; recreating and retrying"
            : "E2B sandbox gone mid-execute; not replaying the command"
        );
        if (this.sandboxPromise === boundPromise) {
          const previousSandboxId = this.sandboxId;
          this.sandboxPromise = null;
          this.sandboxId = null;
          this.failedSandboxId = previousSandboxId;
          this.notifyRecreated(previousSandboxId, "expired");
        }
        if (retryOnSandboxGone) {
          const { sandbox: fresh } = await this.acquireSandbox(turn);
          this.requireLive(turn);
          return op(fresh, live);
        }
      }
      throw err;
    }
  }

  private async reconcileSandbox(turn: TurnToken): Promise<void> {
    if (!this.options.sandboxBinding || !this.sandboxId) return;
    const saved = await this.options.sandboxBinding.load();
    this.requireLive(turn);
    if (saved?.sandboxId === this.sandboxId) {
      this.networkFailures = saved.networkFailures;
      return;
    }
    this.sandboxPromise = null;
    this.sandboxId = null;
    this.failedSandboxId = null;
  }

  private memoize(pending: Promise<E2bSandboxLike>): Promise<E2bSandboxLike> {
    this.sandboxPromise = pending;
    void pending.catch(() => {
      if (this.sandboxPromise === pending) {
        this.sandboxPromise = null;
        this.sandboxId = null;
      }
    });
    return pending;
  }

  private getSandbox(turn: TurnToken): Promise<E2bSandboxLike> {
    if (this.killed) return Promise.reject(new Error("Agent sandbox has been terminated."));
    return this.sandboxPromise ?? this.memoize(this.connectOrCreate(turn));
  }

  private loadSandboxClass(): Promise<E2bSandboxClassLike> {
    return (this.options.loadSandboxClass ?? loadE2bSandboxClass)();
  }

  private async connectOrCreate(turn: TurnToken): Promise<E2bSandboxLike> {
    const timer = createStageTimer();
    const Sandbox = await this.loadSandboxClass();
    const saved = (await this.options.sandboxBinding?.load()) ?? null;
    const previousId = saved?.sandboxId ?? null;
    if (this.options.sandboxBinding) {
      this.networkFailures = previousId && previousId === this.failedSandboxId ? undefined : saved?.networkFailures;
    }
    if (saved?.sandboxId && saved.sandboxId !== this.failedSandboxId) {
      try {
        const existing = await Sandbox.connect(saved.sandboxId, {
          apiKey: this.options.apiKey,
          timeoutMs: this.options.sandboxTimeoutMs
        });
        this.sandboxId = existing.sandboxId;
        this.failedSandboxId = null;
        return existing;
      } catch (error) {
        if (!isSandboxGoneError(error)) throw error;
        this.notifyRecreated(saved.sandboxId, "expired");
      }
    }
    return this.createSandbox(Sandbox, previousId, timer, turn);
  }

  private async createSandbox(
    Sandbox: E2bSandboxClassLike,
    previousId: string | null,
    timer: ReturnType<typeof createStageTimer>,
    turn: TurnToken
  ): Promise<E2bSandboxLike> {
    this.requireLive(turn);
    const policy = await this.resolvePolicy(this.confirmationDeadline());
    this.requireLive(turn);
    if (this.networkFailures?.policyHash !== policy.hash) this.networkFailures = undefined;
    if (this.networkFailures?.count === 2) {
      if (Date.now() < this.networkFailures.retryAfter) throw this.repeatedNetworkFailure();
      this.networkFailures = undefined;
    }
    const sandbox = await timer.time("sandboxCreateMs", () =>
      Sandbox.create(
        this.options.templateId,
        toE2bCreateOptions({
          apiKey: this.options.apiKey,
          timeoutMs: this.options.sandboxTimeoutMs,
          metadata: {
            provider: "deep-agents",
            sessionId: this.options.sessionId,
            runtimeId: this.options.runtimeId
          },
          network: toE2bCreateNetwork(policy)
        })
      )
    );
    try {
      const reported = await this.readReportedNetwork(Sandbox, sandbox.sandboxId, this.confirmationDeadline(), turn);
      const check = checkReportedNetwork(reported, policy);
      if (!check.ok) {
        this.requireLive(turn);
        const failures = this.nextNetworkFailures(policy.hash);
        if (this.options.sandboxBinding) {
          await this.releaseRecord(this.options.sandboxBinding, previousId, this.confirmationDeadline(), failures);
        }
        throw this.recordNetworkFailure(failures, sandbox.sandboxId, check.reason) ?? new SandboxNetworkPolicyError(check.reason);
      }
      this.requireLive(turn);
      await sandbox.commands.run(`mkdir -p ${shellQuote(this.options.workspacePath)}`, { timeoutMs: 30_000 });
      this.requireLive(turn);
      await this.options.sandboxBinding?.save(previousId, sandbox.sandboxId, policy.hash, this.networkFailures);
      this.sandboxId = sandbox.sandboxId;
      this.failedSandboxId = null;
      this.confirmed = { sandbox, turn };
    } catch (err) {
      this.sandboxId = null;
      await this.killWithRetries(sandbox, this.confirmationDeadline(), "unusable");
      throw err;
    }
    this.options.logger.info(
      {
        sessionId: this.options.sessionId,
        runtimeId: this.options.runtimeId,
        sandboxId: sandbox.sandboxId,
        templateId: this.options.templateId,
        sandboxCreateMs: timer.timings.sandboxCreateMs,
        networkMode: policy.mode,
        networkPolicyHash: policy.hash,
        allowedDomainCount: policy.allowedDomains.length
      },
      "E2B sandbox lazily created"
    );
    return sandbox;
  }

  private acquireSandbox(turn: TurnToken): Promise<AcquiredSandbox> {
    try {
      this.requireLive(turn);
    } catch (error) {
      return Promise.reject(error);
    }
    if (this.acquiring && this.acquiring.turn === turn) return this.acquiring.promise;
    const entry: { turn: TurnToken; promise: Promise<AcquiredSandbox> } = {
      turn,
      promise: this.acquireConfirmedSandbox(turn).finally(() => {
        if (this.acquiring === entry) this.acquiring = null;
      })
    };
    this.acquiring = entry;
    return entry.promise;
  }

  private async acquireConfirmedSandbox(turn: TurnToken): Promise<AcquiredSandbox> {
    for (;;) {
      this.requireLive(turn);
      const bound = this.getSandbox(turn);
      let sandbox: E2bSandboxLike;
      try {
        sandbox = await bound;
      } catch (error) {
        this.requireLive(turn);
        if (error instanceof SandboxTurnEndedError) continue;
        throw error;
      }
      this.requireLive(turn);
      if (this.confirmed?.sandbox === sandbox && this.confirmed.turn === turn) return { bound, sandbox };
      const verdict = await this.checkAtTurnStart(sandbox, turn);
      this.requireLive(turn);
      if (verdict === "match") {
        this.confirmed = { sandbox, turn };
        return { bound, sandbox };
      }
      await this.retireSandbox(bound, sandbox, verdict, turn);
    }
  }

  private async checkAtTurnStart(sandbox: E2bSandboxLike, turn: TurnToken): Promise<"match" | "gone" | NetworkMismatch> {
    const deadline = this.confirmationDeadline();
    const Sandbox = await this.loadSandboxClass();
    let reported: E2bSandboxInfoLike;
    try {
      reported = await this.readReportedNetwork(Sandbox, sandbox.sandboxId, deadline, turn);
    } catch (error) {
      if (isSandboxGoneError(error)) return "gone";
      throw error;
    }
    const policy = await this.resolvePolicy(deadline);
    const check = checkReportedNetwork(reported, policy);
    this.requireLive(turn);
    if (check.ok) {
      if (this.networkFailures) {
        const binding = this.options.sandboxBinding;
        try {
          if (binding) await this.bounded(deadline, () => binding.save(sandbox.sandboxId, sandbox.sandboxId, policy.hash));
        } catch (error) {
          this.requireLive(turn);
          if (error instanceof SandboxNetworkPolicyUnconfirmedError) throw error;
          throw new SandboxNetworkPolicyUnconfirmedError("ownership of the session could not be confirmed", { cause: error });
        }
        this.requireLive(turn);
        this.networkFailures = undefined;
      }
      return "match";
    }
    this.options.logger.warn(
      { sessionId: this.options.sessionId, sandboxId: sandbox.sandboxId, networkPolicyHash: policy.hash, reason: check.reason },
      "E2B sandbox does not match network policy; replacing it"
    );
    return { policyHash: policy.hash, reason: check.reason };
  }

  private async readReportedNetwork(
    Sandbox: E2bSandboxClassLike,
    sandboxId: string,
    deadline: Deadline,
    turn: TurnToken
  ): Promise<E2bSandboxInfoLike> {
    const backoffMs = this.options.networkRetryBackoffMs ?? DEFAULT_NETWORK_RETRY_BACKOFF_MS;
    let lastError: unknown;
    for (let attempt = 0; attempt <= backoffMs.length; attempt++) {
      if (attempt > 0) await this.pause(deadline, backoffMs[attempt - 1]!);
      this.requireLive(turn);
      try {
        return await this.bounded(deadline, (limits) =>
          Sandbox.getInfo(sandboxId, { apiKey: this.options.apiKey, ...limits })
        );
      } catch (error) {
        if (error instanceof SandboxNetworkPolicyUnconfirmedError || isSandboxGoneError(error)) throw error;
        lastError = error;
      }
    }
    throw new SandboxNetworkPolicyUnconfirmedError("the provider did not report the sandbox network", { cause: lastError });
  }

  private async resolvePolicy(deadline: Deadline): Promise<SandboxNetworkPolicy> {
    try {
      return await this.bounded(deadline, () => this.options.resolveNetworkPolicy());
    } catch (error) {
      if (error instanceof SandboxNetworkPolicyUnconfirmedError) throw error;
      throw new SandboxNetworkPolicyUnconfirmedError("the network policy of the tenant could not be read", { cause: error });
    }
  }

  private confirmationDeadline(): Deadline {
    return { expiresAt: Date.now() + this.options.networkConfirmTimeoutMs };
  }

  private timeLeft(deadline: Deadline): number {
    return deadline.expiresAt - Date.now();
  }

  private requireTimeLeft(deadline: Deadline): number {
    const left = this.timeLeft(deadline);
    if (left <= 0) {
      this.options.logger.warn(
        { sessionId: this.options.sessionId, networkConfirmTimeoutMs: this.options.networkConfirmTimeoutMs },
        "E2B sandbox network policy was not confirmed in time; keeping sandbox and failing call"
      );
      throw new SandboxNetworkPolicyUnconfirmedError("the provider did not answer in time");
    }
    return left;
  }

  private async pause(deadline: Deadline, ms: number): Promise<void> {
    const wait = Math.min(ms, this.requireTimeLeft(deadline));
    if (wait > 0) await new Promise<void>((resolve) => setTimeout(resolve, wait));
    this.requireTimeLeft(deadline);
  }

  private async bounded<T>(
    deadline: Deadline,
    send: (limits: { requestTimeoutMs: number; signal: AbortSignal }) => Promise<T>
  ): Promise<T> {
    const timeoutMs = Math.min(this.options.networkRequestTimeoutMs, this.requireTimeLeft(deadline));
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`the provider did not answer a request within ${timeoutMs} ms`));
      }, timeoutMs);
      timer.unref?.();
    });
    try {
      const pending = Promise.resolve(send({ requestTimeoutMs: timeoutMs, signal: controller.signal }));
      pending.catch(() => {});
      return await Promise.race([pending, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async fence(deadline: Deadline): Promise<void> {
    if (!this.options.requireOwnership) return;
    try {
      await this.bounded(deadline, () => this.options.requireOwnership!());
    } catch (error) {
      if (error instanceof SandboxNetworkPolicyUnconfirmedError) throw error;
      throw new SandboxNetworkPolicyUnconfirmedError("ownership of the session could not be confirmed", { cause: error });
    }
  }

  private async releaseRecord(
    binding: E2bSandboxBinding,
    sandboxId: string | null,
    deadline: Deadline,
    failures: SandboxNetworkFailures
  ): Promise<void> {
    try {
      await this.bounded(deadline, () => binding.release(sandboxId, failures));
    } catch (error) {
      if (error instanceof SandboxNetworkPolicyUnconfirmedError) throw error;
      throw new SandboxNetworkPolicyUnconfirmedError("ownership of the session could not be confirmed", { cause: error });
    }
  }

  private async retireSandbox(
    bound: Promise<E2bSandboxLike>,
    sandbox: E2bSandboxLike,
    verdict: "gone" | NetworkMismatch,
    turn: TurnToken
  ): Promise<void> {
    let failure: SandboxNetworkPolicyError | null = null;
    if (verdict !== "gone") {
      const deadline = this.confirmationDeadline();
      const binding = this.options.sandboxBinding;
      const failures = this.nextNetworkFailures(verdict.policyHash);
      if (binding) {
        await this.fence(deadline);
        this.requireLive(turn);
        await this.releaseRecord(binding, sandbox.sandboxId, deadline, failures);
        failure = this.recordNetworkFailure(failures, sandbox.sandboxId, verdict.reason);
        await this.killWithRetries(sandbox, deadline, "replaced");
      } else {
        await this.killWithRetries(sandbox, deadline, "replaced", async () => {
          await this.fence(deadline);
          this.requireLive(turn);
        });
        if (this.sandboxPromise === bound) {
          failure = this.recordNetworkFailure(failures, sandbox.sandboxId, verdict.reason);
        }
      }
    }
    if (this.sandboxPromise === bound) {
      this.sandboxPromise = null;
      this.sandboxId = null;
      this.failedSandboxId = sandbox.sandboxId;
    }
    this.requireLive(turn);
    this.notifyRecreated(sandbox.sandboxId, verdict === "gone" ? "expired" : "network_policy");
    if (failure) throw failure;
  }

  private async killWithRetries(
    sandbox: E2bSandboxLike,
    deadline: Deadline,
    kind: "replaced" | "unusable",
    beforeEach?: () => Promise<void>
  ): Promise<boolean> {
    const backoffMs = this.options.networkRetryBackoffMs ?? DEFAULT_NETWORK_RETRY_BACKOFF_MS;
    let lastError: unknown;
    let tries = 0;
    for (let attempt = 0; attempt <= backoffMs.length; attempt++) {
      if (attempt > 0) {
        const wait = Math.min(backoffMs[attempt - 1]!, this.timeLeft(deadline));
        if (wait > 0) await new Promise<void>((resolve) => setTimeout(resolve, wait));
      }
      if (this.timeLeft(deadline) <= 0) break;
      await beforeEach?.();
      tries += 1;
      try {
        await this.bounded(deadline, (limits) => sandbox.kill(limits));
        return true;
      } catch (error) {
        if (isSandboxGoneError(error)) return true;
        lastError = error;
      }
    }
    this.options.logger.error(
      { err: lastError, sessionId: this.options.sessionId, sandboxId: sandbox.sandboxId, tries, kind },
      "Failed to kill E2B sandbox after retries; it will run until provider expiry"
    );
    return false;
  }

  private repeatedNetworkFailure(): SandboxNetworkPolicyError {
    return new SandboxNetworkPolicyError(
      "two consecutive sandboxes failed the same network policy. Automatic creation can retry after one sandbox lifetime"
    );
  }

  private nextNetworkFailures(policyHash: string): SandboxNetworkFailures {
    const count = this.networkFailures?.policyHash === policyHash ? 2 : 1;
    return { policyHash, count, retryAfter: count === 2 ? Date.now() + this.options.sandboxTimeoutMs : 0 };
  }

  private recordNetworkFailure(
    failures: SandboxNetworkFailures,
    sandboxId: string,
    reason: string
  ): SandboxNetworkPolicyError | null {
    this.networkFailures = failures;
    if (failures.count === 1) return null;
    const err = this.repeatedNetworkFailure();
    this.options.logger.error(
      { err, sessionId: this.options.sessionId, sandboxId, ...failures, reason },
      "Stopped automatic E2B sandbox replacement. Check the E2B network report"
    );
    return err;
  }

  private notifyRecreated(previousSandboxId: string | null, reason: SandboxReplacementReason): void {
    if (reason === "expired") this.networkFailures = undefined;
    try {
      this.options.onSandboxRecreated?.({ previousSandboxId, reason });
    } catch (err: unknown) {
      this.options.logger.warn({ err, sessionId: this.options.sessionId }, "sandbox-recreated notice failed");
    }
  }

  // ── Core shell & file operations ──────────────────────────────────────────

  async execute(command: string): Promise<ExecuteResult> {
    return this.executeIn(this.currentTurn(), command, false);
  }

  private async executeIn(turn: TurnToken, command: string, retryOnSandboxGone: boolean): Promise<ExecuteResult> {
    try {
      return await this.withSandbox(
        turn,
        async (sandbox) => {
          try {
            const result = await sandbox.commands.run(capCommandOutput(command, MAX_EXECUTE_OUTPUT_BYTES), {
              cwd: this.options.workspacePath,
              timeoutMs: this.options.executeTimeoutMs
            });
            return toExecuteResult(result as { stdout?: string; stderr?: string; exitCode?: number });
          } catch (err: unknown) {
            if (isCommandResultError(err)) return toExecuteResult(err);
            const msg = err instanceof Error ? err.message : String(err);
            if (/timeout/i.test(msg)) {
              return {
                output: `[Command timed out after ${this.options.executeTimeoutMs}ms]`,
                exitCode: 124,
                truncated: false
              };
            }
            throw err;
          }
        },
        retryOnSandboxGone
      );
    } catch (err: unknown) {
      if (!retryOnSandboxGone && isSandboxGoneError(err)) {
        return {
          output:
            "[Command could not be completed: the sandbox was lost mid-execution and the " +
            "command was NOT re-run to avoid a double-execution. Re-run it if it did not take effect.]",
          exitCode: 1,
          truncated: false
        };
      }
      throw err;
    }
  }

  async ls(dirPath: string): Promise<LsResult> {
    const turn = this.currentTurn();
    const remapped = this.tryRemap(dirPath || "/");
    if (remapped === null) return { error: OUTSIDE_WORKSPACE_ERROR };
    const cmd = `if [ ! -d ${shellQuote(remapped)} ]; then echo "__NOT_FOUND__"; exit 2; fi; find ${shellQuote(remapped)} -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%p\\n' 2>/dev/null | LC_ALL=C sort`;
    const res = await this.executeIn(turn, cmd, true);
    if (res.exitCode !== 0 && res.output.includes("__NOT_FOUND__")) {
      return { error: `Error: Directory '${dirPath}' not found` };
    }
    const entries: LsEntry[] = [];
    for (const line of res.output.split("\n")) {
      if (!line.trim()) continue;
      const [type, sizeStr, fullPath] = line.split("\t");
      if (!fullPath) continue;
      const isDir = type === "d";
      const rel = this.toWorkspaceRelative(fullPath);
      entries.push({
        path: isDir && !rel.endsWith("/") ? `${rel}/` : rel,
        isDir,
        ...(isDir ? {} : { size: Number(sizeStr) || 0 })
      });
    }
    return { entries };
  }

  async read(filePath: string, offset = 0, limit = 100): Promise<ReadResult> {
    const turn = this.currentTurn();
    const remapped = this.tryRemap(filePath);
    if (remapped === null) return { error: OUTSIDE_WORKSPACE_ERROR };
    const ext = path.posix.extname(remapped).toLowerCase();
    const binaryMime = BINARY_EXTS.get(ext);
    return this.withSandbox(turn, async (sandbox) => {
      let bytes: Uint8Array;
      try {
        bytes = await this.readCapped(sandbox, remapped);
      } catch (err: unknown) {
        if (isSandboxGoneError(err) || isFatalSandboxError(err)) throw err;
        if (isDirectoryError(err)) return { error: `Error: '${filePath}' is a directory` };
        return { error: `Error: File '${filePath}' not found` };
      }
      if (binaryMime) {
        return { content: bytes, mimeType: binaryMime };
      }
      const text = new TextDecoder().decode(bytes);
      const totalLines = text === "" ? 0 : text.split("\n").length;
      return { content: formatLineRange(text, offset, limit), mimeType: "text/plain", totalLines };
    });
  }

  async write(filePath: string, content: string): Promise<WriteResult> {
    const turn = this.currentTurn();
    const remapped = this.tryRemap(filePath);
    if (remapped === null) return { error: OUTSIDE_WORKSPACE_ERROR };
    return this.withPathLock(remapped, async () => {
      const bytes = new TextEncoder().encode(content);
      return this.withSandbox(turn, async (sandbox, live) => {
        try {
          live();
          const dir = path.posix.dirname(remapped);
          if (dir !== this.options.workspacePath) {
            await sandbox.commands.run(`mkdir -p ${shellQuote(dir)}`, { timeoutMs: 15_000 });
            live();
          }
          await sandbox.files.write([{ path: remapped, data: toExactArrayBuffer(bytes) }]);
          return { path: filePath };
        } catch (err: unknown) {
          if (isSandboxGoneError(err) || isFatalSandboxError(err)) throw err;
          if (isDirectoryError(err)) return { error: `Error: '${filePath}' is a directory` };
          return { error: `Error writing '${filePath}': ${toUploadErrorCode(err)}` };
        }
      });
    });
  }

  async edit(filePath: string, oldString: string, newString: string, replaceAll = false): Promise<EditResult> {
    const turn = this.currentTurn();
    const remapped = this.tryRemap(filePath);
    if (remapped === null) return { error: OUTSIDE_WORKSPACE_ERROR };
    if (!oldString) return { error: "Error: old_string must not be empty" };
    return this.withPathLock(remapped, async () => {
      const readRes: { bytes: Uint8Array } | { error: string } = await this.withSandbox(turn, async (sandbox) => {
        try {
          return { bytes: await this.readCapped(sandbox, remapped) };
        } catch (err: unknown) {
          if (isSandboxGoneError(err) || isFatalSandboxError(err)) throw err;
          return { error: `Error: File '${filePath}' not found` };
        }
      });
      if ("error" in readRes) return { error: readRes.error };
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readRes.bytes);
      } catch {
        return { error: `Error: File '${filePath}' is not valid UTF-8 text and cannot be edited` };
      }
      const count = text.split(oldString).length - 1;
      if (count === 0) return { error: `Error: String not found in '${filePath}'` };
      if (!replaceAll && count > 1) {
        return {
          error: `Error: String appears ${count} times in '${filePath}'. Pass replace_all=true or provide more context.`
        };
      }
      const updated = replaceAll ? text.replaceAll(oldString, newString) : text.replace(oldString, newString);
      const updatedBytes = new TextEncoder().encode(updated);
      return this.withSandbox(turn, async (sandbox, live) => {
        try {
          live();
          await sandbox.files.write([{ path: remapped, data: toExactArrayBuffer(updatedBytes) }]);
          return { path: filePath, occurrences: replaceAll ? count : 1 };
        } catch (err: unknown) {
          if (isSandboxGoneError(err) || isFatalSandboxError(err)) throw err;
          return { error: `Error writing '${filePath}': ${toUploadErrorCode(err)}` };
        }
      });
    });
  }

  async delete(filePath: string): Promise<DeleteResult> {
    const turn = this.currentTurn();
    const remapped = this.tryRemap(filePath);
    if (remapped === null) return { error: OUTSIDE_WORKSPACE_ERROR };
    if (remapped === path.posix.resolve(this.options.workspacePath)) {
      return { error: "The session workspace root cannot be deleted" };
    }
    return this.withPathLock(remapped, async () => {
      const result = await this.executeIn(turn, confinedDeleteCommand(this.options.workspacePath, remapped), false);
      if (result.exitCode === 0) return { path: filePath };
      if (result.exitCode === DELETE_NOT_FOUND_EXIT) return { error: `Error: '${filePath}' not found` };
      if (result.exitCode === DELETE_OUTSIDE_WORKSPACE_EXIT) return { error: OUTSIDE_WORKSPACE_ERROR };
      return { error: `Error deleting file '${filePath}': ${result.output.trim() || "unknown error"}` };
    });
  }

  async glob(pattern: string, dirPath?: string): Promise<GlobResult> {
    const turn = this.currentTurn();
    const base = dirPath === undefined ? this.options.workspacePath : this.tryRemap(dirPath);
    if (base === null) return { error: OUTSIDE_WORKSPACE_ERROR };
    const normalizedPattern = pattern.startsWith("/") ? pattern.slice(1) : pattern;
    // Strip only a literal `**/` prefix for the `-name` fast path; bare `**` or
    // `**.ts` must go through `matchGlob`.
    const cleanPattern = normalizedPattern.startsWith("**/") ? normalizedPattern.slice(3) : normalizedPattern;
    const useFindName = cleanPattern.length > 0 && !cleanPattern.includes("/") && !cleanPattern.includes("**");
    // Scope `find` to any literal leading directory segments (e.g. `src` for
    // `src/**/*.ts`) and prune `node_modules` / `.git` so large workspaces do
    // not hit the 64 KB command output cap before reaching matching files.
    const segments = normalizedPattern.split("/");
    const literalPrefixSegments: string[] = [];
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i]!;
      if (!seg || seg === "." || seg === ".." || /[*?[\]]/.test(seg)) break;
      literalPrefixSegments.push(seg);
    }
    const searchRoot = literalPrefixSegments.length > 0
      ? path.posix.join(base, ...literalPrefixSegments)
      : base;
    const pruneClause = `-mindepth 1 \\( -name node_modules -o -name .git \\) -prune -o`;
    const cmd = useFindName
      ? `find ${shellQuote(searchRoot)} ${pruneClause} -type f -name ${shellQuote(cleanPattern)} -print 2>/dev/null | LC_ALL=C sort`
      : `find ${shellQuote(searchRoot)} ${pruneClause} -type f -print 2>/dev/null | LC_ALL=C sort`;
    const res = await this.executeIn(turn, cmd, true);
    if (res.truncated) {
      return {
        error: "Glob search output was truncated before listing all files. Narrow the directory or pattern."
      };
    }
    const rawPaths = res.output
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const matched = useFindName
      ? rawPaths
      : rawPaths.filter((p) => {
          const rel = path.posix.relative(base, p);
          return matchGlob(normalizedPattern, rel);
        });
    const paths = matched.map((p) => this.toWorkspaceRelative(p));
    return { paths };
  }

  async grep(
    pattern: string,
    dirPath?: string | null,
    globFilter?: string | null,
    maxCount?: number | null
  ): Promise<GrepResult> {
    const turn = this.currentTurn();
    const base = dirPath == null ? this.options.workspacePath : this.tryRemap(dirPath);
    if (base === null) return { error: OUTSIDE_WORKSPACE_ERROR };
    const limit = typeof maxCount === "number" && maxCount > 0 ? maxCount : 500;
    const includeFlag = globFilter ? `--include=${shellQuote(globFilter)} ` : "";
    const cmd = `grep -rnF ${includeFlag}-m ${limit} -- ${shellQuote(pattern)} ${shellQuote(base)} 2>/dev/null || true`;
    const res = await this.executeIn(turn, cmd, true);
    const matches: GrepMatch[] = [];
    for (const line of res.output.split("\n")) {
      if (!line) continue;
      const firstColon = line.indexOf(":");
      if (firstColon === -1) continue;
      const secondColon = line.indexOf(":", firstColon + 1);
      if (secondColon === -1) continue;
      const filePart = line.slice(0, firstColon);
      const lineNum = Number(line.slice(firstColon + 1, secondColon));
      const text = line.slice(secondColon + 1);
      if (!Number.isFinite(lineNum)) continue;
      matches.push({ path: this.toWorkspaceRelative(filePart), line: lineNum, text });
      if (matches.length >= limit) break;
    }
    return { matches };
  }

  async readFileBytes(filePath: string): Promise<Uint8Array> {
    return this.withSandbox(this.currentTurn(), (sandbox) => this.readCapped(sandbox, this.toSandboxPath(filePath)));
  }

  async statFile(filePath: string): Promise<{ sizeBytes: number }> {
    return this.withSandbox(this.currentTurn(), async (sandbox) => {
      const info = await sandbox.files.getInfo(this.toSandboxPath(filePath));
      return { sizeBytes: info.size };
    });
  }

  async writeFileBytes(filePath: string, data: Uint8Array | ArrayBuffer | string): Promise<string> {
    return this.withSandbox(this.currentTurn(), async (sandbox) => {
      const sandboxPath = this.toSandboxPath(filePath);
      const payload: string | ArrayBuffer =
        typeof data === "string" || data instanceof ArrayBuffer ? data : toExactArrayBuffer(data);
      await sandbox.files.write([{ path: sandboxPath, data: payload }]);
      return sandboxPath;
    });
  }

  private async readCapped(sandbox: E2bSandboxLike, sandboxPath: string): Promise<Uint8Array> {
    const limit = this.options.maxFileReadBytes ?? DEFAULT_MAX_FILE_READ_BYTES;
    const reader = (await sandbox.files.read(sandboxPath, { format: "stream" })).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > limit) {
          await reader.cancel().catch(() => {});
          throw new SandboxFileTooLargeError(limit);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const content = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      content.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return content;
  }

  async extendTimeout(): Promise<void> {
    if (this.killed) return;
    try {
      const turn = this.currentTurn();
      await this.reconcileSandbox(turn);
      this.requireLive(turn);
      const bound = this.sandboxPromise;
      if (!bound) return;
      const sandbox = await bound;
      this.requireLive(turn);
      if (this.confirmed?.sandbox !== sandbox || this.confirmed.turn !== turn) {
        const verdict = await this.checkAtTurnStart(sandbox, turn);
        this.requireLive(turn);
        if (verdict !== "match") {
          await this.retireSandbox(bound, sandbox, verdict, turn);
          return;
        }
        this.confirmed = { sandbox, turn };
      }
      await this.bounded(this.confirmationDeadline(), ({ requestTimeoutMs, signal }) =>
        sandbox.setTimeout(this.options.sandboxTimeoutMs, {
          requestTimeoutMs,
          signal: turn.signal ? AbortSignal.any([turn.signal, signal]) : signal
        })
      );
    } catch (err: unknown) {
      this.options.logger.warn(
        { err, sessionId: this.options.sessionId, sandboxId: this.sandboxId },
        "Failed to extend E2B sandbox lifetime; it may expire mid-turn"
      );
    }
  }

  async kill(): Promise<void> {
    this.killed = true;
    const pending = this.sandboxPromise;
    this.sandboxPromise = null;
    if (!pending || this.options.sandboxBinding) return;
    try {
      const sandbox = await pending;
      await sandbox.kill();
    } catch (err: unknown) {
      this.options.logger.warn(
        { err, sessionId: this.options.sessionId, sandboxId: this.sandboxId },
        "Failed to kill E2B sandbox"
      );
    }
  }
}

export class SandboxFileTooLargeError extends Error {
  constructor(readonly limitBytes: number) {
    super(`The file is larger than the ${limitBytes} byte limit for a read from the sandbox.`);
    this.name = "SandboxFileTooLargeError";
  }
}

export function capCommandOutput(command: string, maxBytes: number): string {
  const drain = `{ head -c ${maxBytes}; cat >/dev/null; }`;
  return (
    `{ { ${command}\n} 2>&1 1>&3 3>&- | ${drain}; exit "\${PIPESTATUS[0]}"; } ` +
    `3>&1 1>&2 | ${drain}; exit "\${PIPESTATUS[0]}"`
  );
}

export function confinedDeleteCommand(workspacePath: string, target: string): string {
  const parent = path.posix.dirname(target);
  const name = path.posix.basename(target);
  return [
    `cd -P -- ${shellQuote(workspacePath)} 2>/dev/null || exit ${DELETE_NOT_FOUND_EXIT}`,
    `root=$PWD`,
    `cd -P -- ${shellQuote(parent)} 2>/dev/null || exit ${DELETE_NOT_FOUND_EXIT}`,
    `here=$PWD`,
    `case "$here/" in "$root/"*) ;; *) exit ${DELETE_OUTSIDE_WORKSPACE_EXIT} ;; esac`,
    `[ -e ${shellQuote(name)} ] || [ -L ${shellQuote(name)} ] || exit ${DELETE_NOT_FOUND_EXIT}`,
    `rm -rf -- ${shellQuote(name)}`
  ].join("\n");
}

export function isSandboxGoneError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === "SandboxNotFoundError") return true;
  if (err.name === "FileNotFoundError") return false;
  return /sandbox.*(not\s*found|no longer running|does not exist|was not found)/i.test(err.message);
}

function toExecuteResult(result: { stdout?: string; stderr?: string; exitCode?: number }): ExecuteResult {
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  const combined = stderr ? (stdout ? `${stdout}\n${stderr}` : stderr) : stdout;
  const truncated = combined.length > MAX_EXECUTE_OUTPUT_CHARS;
  return {
    output: truncated ? combined.slice(0, MAX_EXECUTE_OUTPUT_CHARS) : combined,
    exitCode: typeof result.exitCode === "number" ? result.exitCode : null,
    truncated
  };
}

function isCommandResultError(err: unknown): err is { stdout?: string; stderr?: string; exitCode?: number } {
  return (
    typeof err === "object" &&
    err !== null &&
    "exitCode" in err &&
    typeof (err as { exitCode?: unknown }).exitCode === "number"
  );
}

function toExactArrayBuffer(view: Uint8Array): ArrayBuffer {
  return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
}

function isDirectoryError(err: unknown): boolean {
  return err instanceof Error && /EISDIR|is a directory/i.test(err.message);
}

function toUploadErrorCode(err: unknown): "invalid_path" | "is_directory" | "permission_denied" {
  if (err instanceof Error && err.message.includes("inside the session workspace")) return "invalid_path";
  if (isDirectoryError(err)) return "is_directory";
  return "permission_denied";
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
