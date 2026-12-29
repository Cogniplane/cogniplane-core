import { registerProjectFileRoutes } from "./routes/project-files.js";
import { registerProjectRoutes } from "./routes/projects.js";
import { registerProjectMemberRoutes } from "./routes/project-members.js";
import type { FastifyInstance } from "fastify";

import type { AppConfig } from "./config.js";
import { runtimeTokenSecret } from "./lib/derived-secrets.js";
import { closeRedis } from "./lib/redis.js";
import {
  SHUTDOWN_STAGE_MS,
  type ShutdownStageMs,
  waitWithinBudget
} from "./lib/shutdown-budget.js";
import { registerSseConnections } from "./lib/sse-connections.js";
import { buildAdminRouteFeatures, registerAdminRoutes } from "./routes/admin.js";
import type { DataRouteControl } from "./services/data-route-control.js";
import { buildApprovalRouteStores, registerApprovalRoutes } from "./routes/approvals.js";
import { buildArtifactRouteStores, registerArtifactRoutes } from "./routes/artifacts.js";
import { registerHealthRoutes } from "./routes/health.js";
import { buildModelRouteStores, registerModelRoutes } from "./routes/models.js";
import { buildMessageRouteStores, registerMessageRoutes } from "./routes/messages.js";
import {
  buildMessageFeedbackRouteStores,
  registerMessageFeedbackRoutes
} from "./routes/message-feedback-routes.js";
import { buildMcpRouteStores, registerMcpRoutes } from "./routes/mcp.js";
import { buildSessionRouteStores, registerSessionRoutes } from "./routes/sessions.js";
import { registerSessionCapabilityRoutes } from "./routes/session-capabilities.js";
import { registerProjectCapabilityRoutes } from "./routes/project-capabilities.js";
import { registerPersonalCapabilityRoutes } from "./routes/personal-capabilities.js";
import { registerMemberMcpRoutes } from "./routes/member-mcp.js";
import { registerMemoryRoutes } from "./routes/memories.js";
import { registerPersonalSkillRoutes } from "./routes/personal-skills.js";
import { registerOrganizationSkillSubmissionRoutes } from "./routes/organization-skill-submissions.js";
import { registerProjectSkillRoutes } from "./routes/project-skills.js";
import { registerApplicationWebhookRoutes } from "./routes/application-webhooks.js";
import { registerApplicationRoutes } from "./routes/applications.js";
import type { ApplicationRunWorker } from "./services/applications/application-run-worker.js";
import { buildSettingsRouteStores, registerSettingsRoutes } from "./routes/settings.js";
import type { RuntimeAdapter } from "./runtime-contracts.js";
import type { AppDependencies } from "./app-dependencies.js";
import type { SessionExecutionStore } from "./services/session-execution-store.js";
import { RUNTIME_OWNER_HEARTBEAT_MS, type RuntimeSessionStore } from "./services/runtime/runtime-session-store.js";
import type { StopSignal } from "./services/turn-coordination-bus.js";
import { buildApiKeyPresenceCheckers } from "./services/runtime/api-key-presence.js";
import type { SchedulerWorker } from "./services/scheduler-worker.js";
import type { MailOutboxWorker } from "./services/mail/mail-outbox-worker.js";
import type { BoundedTasks } from "./lib/bounded-tasks.js";
import {
  sweepStaleApprovals,
  type StaleApprovalSweeperDeps
} from "./services/runtime/stale-approval-sweeper.js";
import {
  sweepStaleAssistantMessages,
  type StaleMessageSweeperDeps
} from "./services/runtime/stale-message-sweeper.js";

/**
 * Fastify options for the shutdown. By default Fastify answers 503 to every
 * request from the start of close(), before the preClose drain. Turns that
 * drain still call the MCP gateway over loopback, and users still approve and
 * stop them. POST /messages refuses new turns itself (`server_draining`), and
 * /ready reports the drain to the load balancer.
 */
export const FASTIFY_SHUTDOWN_OPTIONS = { return503OnClosing: false } as const;

// How often expired in-memory rate-limit windows are removed.
const RATE_LIMIT_SWEEP_INTERVAL_MS = 60_000;

/**
 * Interrupts the local turn of an execution that the stop route fenced on
 * another replica. A scheduled turn has no request slot, only a turn in the
 * runtime. The interrupt names the stopped execution, so it cannot stop a newer
 * turn of the session.
 */
export async function stopRemoteExecution(
  deps: {
    executions: Pick<SessionExecutionStore, "ownerId" | "isStopped">;
    activeTurns: Pick<AppDependencies["activeTurns"], "requestCancelExecution">;
    runtimeAdapter: Pick<RuntimeAdapter, "hasActiveTurn" | "interruptTurn">;
  },
  signal: StopSignal
): Promise<void> {
  if (signal.ownerId !== deps.executions.ownerId) return;
  if (!await deps.executions.isStopped(signal)) return;
  const cancelled = deps.activeTurns.requestCancelExecution(signal.sessionId, signal.tenantId, signal.executionId);
  if (!cancelled && !deps.runtimeAdapter.hasActiveTurn(signal.sessionId)) return;
  await deps.runtimeAdapter.interruptTurn({
    tenantId: signal.tenantId, sessionId: signal.sessionId, userId: signal.userId, executionId: signal.executionId
  });
}

export async function registerAppRoutes(
  app: FastifyInstance,
  deps: AppDependencies,
  routeControls: { dataRoutes: DataRouteControl }
): Promise<void> {
  if (deps.turnBus) {
    const turnBus = deps.turnBus;
    // Register the cleanup first: a close during the subscribe attempt, or a
    // later failure of this function, must still close the subscription.
    app.addHook("onClose", async () => { turnBus.close(); });
    await turnBus.subscribeStop(signal => {
      void stopRemoteExecution(deps, signal).catch(err => {
        app.log.warn({ err, sessionId: signal.sessionId }, "Failed to process remote Stop");
      });
    });
  }
  await registerHealthRoutes(app, { isDraining: () => deps.activeTurns?.isDraining() ?? false });
  const { hasProviderKey, configuredProviders } = buildApiKeyPresenceCheckers({
    credentials: deps.providerCredentials
  });
  await registerModelRoutes(
    app,
    buildModelRouteStores(deps, {
      configuredProviders
    })
  );
  await registerAdminRoutes(app, buildAdminRouteFeatures(deps, { config: app.config, dataRoutes: routeControls.dataRoutes }));
  await registerSessionRoutes(app, buildSessionRouteStores(deps));
  await registerSessionCapabilityRoutes(app, deps);
  await registerProjectCapabilityRoutes(app, deps);
  await registerPersonalCapabilityRoutes(app, deps);
  await registerPersonalSkillRoutes(app, deps);
  await registerOrganizationSkillSubmissionRoutes(app, {
    organizationSkillSubmissions: deps.organizationSkillSubmissions,
    dataRoutes: routeControls.dataRoutes
  });
  await registerProjectSkillRoutes(app, { projectSkills: deps.projectSkills, dataRoutes: routeControls.dataRoutes });
  await registerMemberMcpRoutes(app, deps);
  await registerMemoryRoutes(app, deps);
  await registerProjectRoutes(app, deps);
  await registerProjectMemberRoutes(app, deps.projectMembers);
  await registerProjectFileRoutes(app, deps);
  await registerSettingsRoutes(app, buildSettingsRouteStores(deps, { config: app.config }));
  // Built-in connector routes (GitHub, Notion, Jira member routes). Their
  // OAuth callbacks register earlier, from the integration registry.
  await deps.builtinConnectors.attachRoutes(app);
  await registerArtifactRoutes(app, buildArtifactRouteStores(deps));
  await registerMessageRoutes(
    app,
    buildMessageRouteStores(deps, { hasProviderKey })
  );
  await registerMessageFeedbackRoutes(app, buildMessageFeedbackRouteStores(deps));
  await registerApprovalRoutes(app, buildApprovalRouteStores(deps));
  await registerApplicationRoutes(app, {
    availableExecutors: deps.capacity.available,
    db: deps.db,
    datasets: deps.datasets,
    datasetIngestion: deps.datasetIngestion,
    mcpServers: deps.mcpServers,
    proxyToolMetadataCache: deps.proxyToolMetadataCache,
    applications: deps.applications,
    authoring: deps.applicationAuthoring,
    reportModel: deps.applicationUtilityClient,
    limits: deps.limits,
    testRunner: deps.applicationTestRunner,
    triggers: deps.applicationTriggers,
    actions: deps.applicationActions,
    dataRoutes: routeControls.dataRoutes,
    config: app.config
  });
  await registerApplicationWebhookRoutes(app, {
    triggers: deps.applicationTriggers,
    limits: deps.limits
  });
  await registerMcpRoutes(
    app,
    buildMcpRouteStores(deps, {
      runtimeTokenSecret: runtimeTokenSecret(app.config.DATA_ENCRYPTION_SECRET),
      artifactMaxBytes: app.config.ARTIFACT_MAX_UPLOAD_BYTES,
      readRuntimeFile: async (sessionId, runtimeId, filePath) => {
        const runtime = resolveOwningFileAdapter(deps.runtimeAdapter, sessionId, runtimeId);
        if (!runtime?.readRuntimeFile) {
          throw new Error(`No active runtime for session ${sessionId}.`);
        }
        return runtime.readRuntimeFile(sessionId, filePath);
      },
      statRuntimeFile: async (sessionId, runtimeId, filePath) => {
        const runtime = resolveOwningFileAdapter(deps.runtimeAdapter, sessionId, runtimeId);
        if (!runtime?.statRuntimeFile) {
          throw new Error(`No active runtime for session ${sessionId}.`);
        }
        return runtime.statRuntimeFile(sessionId, filePath);
      },
      writeRuntimeFile: async (sessionId, runtimeId, filePath, data) => {
        const runtime = resolveOwningFileAdapter(deps.runtimeAdapter, sessionId, runtimeId);
        if (!runtime?.writeRuntimeFile) {
          throw new Error(`No active runtime for session ${sessionId}.`);
        }
        return runtime.writeRuntimeFile(sessionId, filePath, data);
      }
    })
  );

  // Overlays attach their routes last (the bundled SharePoint overlay through
  // overlays.ts), so they can add routes without changing core.
  deps.overlays.attachRoutes(app, { dataRoutes: routeControls.dataRoutes });
}

export function registerAppLifecycle(input: {
  app: FastifyInstance;
  config: AppConfig;
  limits: AppDependencies["limits"];
  policyService: AppDependencies["policyService"];
  runtimeAdapter: AppDependencies["runtimeAdapter"];
  activeTurns?: AppDependencies["activeTurns"];
  messages?: Pick<AppDependencies["messages"], "markInterruptedIfActive">;
  /** Shorter stage limits for lifecycle tests. Production uses SHUTDOWN_STAGE_MS. */
  shutdownStageMs?: Partial<ShutdownStageMs>;
  privilegedDb?: { end: () => Promise<void> } | null;
  /** The turn control pool; closed with the other pools. */
  turnControlDb?: { end: () => Promise<void> } | null;
  schedulerWorker: SchedulerWorker | null;
  /** Polls application_runs and scheduled applications. */
  applicationRunWorker?: ApplicationRunWorker | null;
  /** Polls pi_durable_sessions for due background/sleeping wakes. */
  piDurableWakeWorker?: { start: (intervalMs: number) => void; stop: () => Promise<void> } | null;
  /** Sends and cleans email_outbox; null in dev-headers mode. */
  mailWorker?: MailOutboxWorker | null;
  /** Answered forgot-password requests (registerAuthRoutes); null without email. */
  passwordResets?: Pick<BoundedTasks, "close" | "drain"> | null;
  /**
   * Cross-tenant stale-approval recovery. Backed by the privileged store so the
   * sweep spans all tenants. Optional only so tests can omit it; production
   * always wires it.
   */
  staleApprovalSweeper?: StaleApprovalSweeperDeps | null;
  /**
   * Cross-tenant recovery for assistant rows a killed process left streaming.
   * Backed by the privileged store for the same reason. Optional only so tests
   * can omit it; production always wires it.
   */
  staleMessageSweeper?: StaleMessageSweeperDeps | null;
  /**
   * Cross-tenant lease recovery on the privileged pool: expired leases, and
   * replies left active in a session with no work.
   */
  expiredExecutions?: Pick<SessionExecutionStore, "sweepExpired" | "sweepOrphanedReplies">;
  /**
   * Runtime rows on the privileged pool, with the owner id of this process:
   * renews this process's stamp and terminates the rows of a gone process.
   */
  runtimeOwners?: Pick<RuntimeSessionStore, "heartbeatOwner" | "sweepOrphaned"> | null;
}) {
  const {
    app,
    config,
    limits,
    policyService,
    runtimeAdapter,
    activeTurns,
    messages,
    privilegedDb,
    turnControlDb,
    schedulerWorker,
    applicationRunWorker,
    piDurableWakeWorker,
    mailWorker,
    passwordResets,
    staleApprovalSweeper,
    staleMessageSweeper,
    expiredExecutions,
    runtimeOwners
  } = input;
  const stageMs: ShutdownStageMs = { ...SHUTDOWN_STAGE_MS, ...input.shutdownStageMs };
  const sseConnections = registerSseConnections(app);

  schedulerWorker?.start(config.SCHEDULER_POLL_INTERVAL_MS);
  applicationRunWorker?.start();
  piDurableWakeWorker?.start(config.PI_DURABLE_WAKE_POLL_INTERVAL_MS);
  mailWorker?.start();

  const sweepInterval = setInterval(() => limits.sweepExpired(), RATE_LIMIT_SWEEP_INTERVAL_MS);
  sweepInterval.unref();
  const sweepExecutions = () => {
    if (!expiredExecutions) return;
    // Then a reply of a turn that ended without closing it, also with the turn watchdog off.
    void expiredExecutions.sweepExpired()
      .then(() => expiredExecutions.sweepOrphanedReplies(config.SESSION_EXECUTION_LEASE_MS))
      .catch(err => app.log.error({ err }, "Expired execution sweep failed"));
  };
  sweepExecutions();
  const executionSweepInterval = setInterval(sweepExecutions, config.SESSION_EXECUTION_HEARTBEAT_MS);
  executionSweepInterval.unref();
  const sweepRuntimeOwners = () => {
    if (!runtimeOwners) return;
    void runtimeOwners.heartbeatOwner()
      .then(() => runtimeOwners.sweepOrphaned())
      .catch(err => app.log.error({ err }, "Runtime owner sweep failed"));
  };
  sweepRuntimeOwners();
  const runtimeOwnerInterval = setInterval(sweepRuntimeOwners, RUNTIME_OWNER_HEARTBEAT_MS);
  runtimeOwnerInterval.unref();

  // Recover approvals orphaned by a prior crash/restart immediately at boot,
  // then keep sweeping for ones whose in-process TTL timer dies mid-run. The
  // startup sweep is fire-and-forget so a slow DB can't delay readiness.
  let approvalSweepInterval: ReturnType<typeof setInterval> | null = null;
  if (staleApprovalSweeper) {
    void sweepStaleApprovals(staleApprovalSweeper).catch((err) => {
      app.log.error({ err }, "Startup stale-approval sweep failed");
    });
    approvalSweepInterval = setInterval(() => {
      void sweepStaleApprovals(staleApprovalSweeper).catch((err) => {
        app.log.error({ err }, "Periodic stale-approval sweep failed");
      });
    }, config.APPROVAL_REQUEST_TTL_MS);
    approvalSweepInterval.unref();
  }

  // Same shape for assistant rows a prior process left mid-turn: recover the
  // crash backlog at boot, then keep sweeping so a kill during THIS process's
  // lifetime is picked up by the next instance (or by this one, if the row was
  // orphaned by a worker that died without taking the process with it).
  let messageSweepInterval: ReturnType<typeof setInterval> | null = null;
  if (staleMessageSweeper) {
    void sweepStaleAssistantMessages(staleMessageSweeper).catch((err) => {
      app.log.error({ err }, "Startup stale-message sweep failed");
    });
    messageSweepInterval = setInterval(() => {
      void sweepStaleAssistantMessages(staleMessageSweeper).catch((err) => {
        app.log.error({ err }, "Periodic stale-message sweep failed");
      });
    }, staleMessageSweeper.staleAfterMs);
    messageSweepInterval.unref();
  }

  // The shutdown runs in stages, each with a limit from SHUTDOWN_STAGE_MS.
  // The hard deadline of server.ts (SHUTDOWN_DEADLINE_MS) is their sum plus a
  // margin, so every await below has a limit. Fastify runs preClose
  // while the server still listens, and buildApp turns off its 503 for
  // requests during the close (return503OnClosing). So the MCP gateway,
  // approvals and Stop keep working while turns drain; POST /messages refuses
  // new turns through activeTurns.
  //
  // Every shutdown wait of the app is in this one hook, so the drain starts
  // before any wait and every wait has a stage in SHUTDOWN_STAGE_MS. Fastify
  // runs root preClose hooks in registration order, and the routes register
  // before this function. So a route module must not add its own preClose
  // hook: it gives its pending work to this function (as passwordResets).
  let httpCloseTimer: ReturnType<typeof setTimeout> | undefined;
  app.addHook("preClose", async () => {
    activeTurns?.beginDrain();
    schedulerWorker?.stop();
    // Begin draining background workers immediately so they finish in parallel
    // with interactive turns, then enforce the shared schedulerDrain budget below.
    const appWorkerClose = applicationRunWorker?.close();
    const wakeWorkerStop = piDurableWakeWorker?.stop();
    mailWorker?.stop();
    passwordResets?.close();
    clearInterval(sweepInterval);
    clearInterval(executionSweepInterval);
    clearInterval(runtimeOwnerInterval);
    if (approvalSweepInterval) clearInterval(approvalSweepInterval);
    if (messageSweepInterval) clearInterval(messageSweepInterval);
    const waitForTurns = async (deadline: number) => {
      while (activeTurns?.snapshot().size && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
      }
    };
    await waitForTurns(Date.now() + stageMs.turnWait);
    const running = activeTurns?.runningOwners() ?? [];
    if (running.length) {
      const deadline = Date.now() + stageMs.turnInterrupt;
      for (const owner of running) activeTurns?.requestCancel(owner.sessionId, owner.tenantId);
      const interrupts = Promise.all(running.map((owner) => runtimeAdapter.interruptTurn(owner).catch((err) => {
        app.log.warn({ err, sessionId: owner.sessionId }, "Failed to interrupt turn during shutdown");
      })));
      if (!(await waitWithinBudget(interrupts, stageMs.turnInterrupt))) {
        app.log.warn("Turn interrupts did not return within the shutdown limit");
      }
      await waitForTurns(deadline);
    }
    const unfinished = (activeTurns?.runningOwners() ?? []).flatMap((owner) => {
      const turn = activeTurns?.identity(owner.sessionId);
      return turn ? [{ owner, messageId: turn.messageId }] : [];
    });
    if (messages && unfinished.length) {
      const marks = Promise.all(unfinished.map(({ owner, messageId }) =>
        messages.markInterruptedIfActive(owner.tenantId, messageId, owner.userId).catch((err) => {
          app.log.error({ err, sessionId: owner.sessionId }, "Failed to mark draining turn interrupted");
        })));
      if (!(await waitWithinBudget(marks, stageMs.markInterrupted))) {
        app.log.error("Interrupted turns were not all saved within the shutdown limit");
      }
    }
    // An open SSE response keeps server.close() waiting, and a viewer of a
    // turn on another replica stays open as long as that turn runs. The turns
    // of this process have ended or are interrupted now, so end every stream.
    // A stream opened after this point closes at once.
    await sseConnections.close(stageMs.streamClose);
    // Scheduled turns and background workers are not in activeTurns. Let them
    // finish within the shared schedulerDrain budget, then abort the rest with
    // the runtimes so outcome writes finish before onClose closes the DB pools.
    const backgroundDrains: Array<Promise<unknown>> = [];
    if (appWorkerClose) backgroundDrains.push(appWorkerClose);
    if (wakeWorkerStop) backgroundDrains.push(wakeWorkerStop);
    const schedulerDrainPromise = schedulerWorker
      ? schedulerWorker.drain(stageMs.schedulerDrain).then((settled) => {
          if (!settled) {
            app.log.warn("Scheduled jobs still running at shutdown; aborting them with the runtimes");
          }
        })
      : null;
    if (schedulerDrainPromise) backgroundDrains.push(schedulerDrainPromise);
    if (backgroundDrains.length > 0 && !(await waitWithinBudget(Promise.all(backgroundDrains), stageMs.schedulerDrain))) {
      app.log.warn("Background workers still running at shutdown; continuing teardown");
    }
    schedulerWorker?.refuseNewTurns();
    if (!(await waitWithinBudget(runtimeAdapter.close(), stageMs.runtimeClose))) {
      app.log.error("Runtimes did not close within the shutdown limit");
    }
    // An aborted job still flushes usage (up to USAGE_FLUSH_DEADLINE_MS) and then
    // writes its transcript and outcome, so this wait has its own, longer limit.
    if (schedulerWorker && !(await schedulerWorker.drain(stageMs.schedulerSettle))) {
      app.log.error("Scheduled jobs did not settle after their runtimes closed; the next start marks their runs orphaned");
    }
    // A forgot-password request was answered before its work ran. The work
    // reads accounts and puts the email in the outbox, so it needs the pools.
    if (passwordResets && !(await passwordResets.drain(stageMs.passwordResets))) {
      app.log.warn("Password reset requests still running at shutdown");
    }
    // A message still sending keeps its claim; the claim expires and another
    // process sends it again (at least once).
    if (mailWorker && !(await mailWorker.drain(stageMs.mailDrain))) {
      app.log.warn("Mail outbox pass still running at shutdown; its claims expire and are sent again later");
    }
    mailWorker?.close();
    // Fastify calls server.close() after this hook. It waits for the requests
    // in progress; at the limit, close their connections so onClose runs.
    httpCloseTimer = setTimeout(() => {
      app.log.warn("HTTP requests still open at the shutdown limit; closing their connections");
      app.server.closeAllConnections();
    }, stageMs.httpClose);
    httpCloseTimer.unref();
  });

  app.addHook("onClose", async () => {
    clearTimeout(httpCloseTimer);
    const cleanup = (async () => {
      await policyService.close();
      await closeRedis();
      await app.db.end();
      if (privilegedDb && privilegedDb !== app.db) {
        await privilegedDb.end();
      }
      if (turnControlDb && turnControlDb !== app.db) {
        await turnControlDb.end();
      }
    })();
    if (!(await waitWithinBudget(cleanup, stageMs.cleanup))) {
      app.log.error("Redis and database connections did not close within the shutdown limit");
    }
  });
}

// Route managed tool file ops (write_artifact, read_text_artifact, …) only to
// a runtime that actually holds live in-memory state for this session, so a
// managed tool can't silently succeed against a stale workspace invisible to
// the active turn.
function resolveOwningFileAdapter(
  runtimeAdapter: RuntimeAdapter,
  sessionId: string,
  runtimeId?: string
): RuntimeAdapter | null {
  if (runtimeId && runtimeAdapter.hasRuntime(sessionId, runtimeId)) {
    return runtimeAdapter;
  }
  return runtimeAdapter.hasSession(sessionId) ? runtimeAdapter : null;
}
