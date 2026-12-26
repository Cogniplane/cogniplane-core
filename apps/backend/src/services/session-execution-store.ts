import { z } from "zod";
import type { PoolClient } from "pg";
import { withTenantScope, type Pool } from "../lib/db.js";
import { uuidv7 } from "../lib/uuid.js";
import { requireProjectAccess } from "./project-access.js";
import { sessionUploadAccessSql } from "./session-upload-access.js";
import { AuditEventStore } from "./audit-event-store.js";
import type { ReleasedSandbox } from "./runtime/e2b-sandbox-disposal.js";

const networkFailuresSchema = z.object({
  policyHash: z.string(),
  count: z.union([z.literal(1), z.literal(2)]),
  retryAfter: z.number()
});
export type SandboxNetworkFailures = z.infer<typeof networkFailuresSchema>;
export type SessionSandboxRecord = {
  sandboxId: string | null;
  networkPolicyHash: string | null;
  networkFailures?: SandboxNetworkFailures;
};

export type ExecutionActor = { tenantId: string; sessionId: string; userId: string };
/** Who started the turn. Kept in memory only: the lease row is the same for both. */
export type ExecutionTurnContext = "interactive" | "scheduled";
export type SessionExecution = ExecutionActor & {
  executionId: string;
  projectId: string | null;
  ownerId: string;
  /** Database-issued lease expiry used by the local watchdog. */
  expiresAt: string;
  /**
   * Absent means interactive. A scheduled runtime saves no sandbox record, except
   * in a durable wake turn (buildE2bOptions and wakeDurableSession in
   * pi-durable-runtime-adapter.ts).
   */
  turnContext?: ExecutionTurnContext;
};
export type TurnOwner = { executionId: string; ownerId: string | null };

export class SessionExecutionError extends Error {
  constructor(readonly code: "session_unavailable" | "session_busy" | "execution_stopped" | "running_turn_limit", readonly statusCode: number) {
    super(code === "session_busy" ? "A turn is already running in this session."
      : code === "execution_stopped" ? "This turn stopped because its execution permission is no longer valid."
        : code === "running_turn_limit" ? "Too many turns are running."
        : "This session is unavailable for execution.");
  }
}

// Shared by admission and every dispatch check. Reference sessions hold files
// and cannot run an agent. Upload authorization has the same active editor rule.
export function sessionExecutionAccessSql(session: string, user: string): string {
  return `(${session}.purpose <> 'project_reference' AND ${sessionUploadAccessSql(session, user)})`;
}

/**
 * A turn holds the session: its lease is `active`, or `stopping` while a
 * stopped turn unwinds on its owner, and it has not expired. Every rule of the
 * form "a turn runs in this session" reads this, on any replica. The local
 * registries are only a fast path in front of it.
 */
export function sessionExecutionBusySql(tenant: string, session: string): string {
  return `EXISTS (SELECT 1 FROM session_executions busy_execution
    WHERE busy_execution.tenant_id=${tenant} AND busy_execution.session_id=${session}
      AND busy_execution.status IN ('active','stopping') AND busy_execution.expires_at>clock_timestamp())`;
}

/**
 * The session has work that a change of the session must wait for: a turn
 * holds it (sessionExecutionBusySql), or a pending approval that has not
 * expired. An approval belongs to a turn with a lease; the expiry check keeps
 * an approval that the sweep has not reached yet from blocking the session.
 */
export function sessionBusySql(tenant: string, session: string): string {
  return `(${sessionExecutionBusySql(tenant, session)} OR EXISTS (SELECT 1 FROM approvals busy_approval
    WHERE busy_approval.tenant_id=${tenant} AND busy_approval.session_id=${session}
      AND busy_approval.status='pending' AND busy_approval.expires_at>clock_timestamp()))`;
}

/** sessionBusySql for each session of a project. Uses the project index of the lease. */
export function projectBusySql(tenant: string, project: string): string {
  return `(EXISTS (SELECT 1 FROM session_executions busy_execution
    WHERE busy_execution.tenant_id=${tenant} AND busy_execution.project_id=${project}
      AND busy_execution.status IN ('active','stopping') AND busy_execution.expires_at>clock_timestamp())
    OR EXISTS (SELECT 1 FROM approvals busy_approval JOIN sessions busy_session
      ON busy_session.tenant_id=busy_approval.tenant_id AND busy_session.session_id=busy_approval.session_id
    WHERE busy_session.tenant_id=${tenant} AND busy_session.project_id=${project}
      AND busy_approval.status='pending' AND busy_approval.expires_at>clock_timestamp()))`;
}

// A context of a project session, an interactive context, and each context
// that names an execution (interactive and scheduled turns write
// `executionId`) is live only while that exact execution holds an active
// lease, with the same runtime and user. After a stop, a release, an expiry or
// a newer execution, the gateway refuses it.
//
// The one exception is a personal context with no `executionId` that is not
// interactive: a scheduled context written by a version before scheduled turns
// took a lease. It stays live until its TTL (SCHEDULER_JOB_TIMEOUT_MS plus one
// minute), so the scheduled turns of a replica that still runs that version
// keep their tools during a rolling upgrade.
export function toolContextExecutionSql(context: string): string {
  return `EXISTS (SELECT 1 FROM sessions execution_session
    WHERE execution_session.tenant_id=${context}.tenant_id AND execution_session.session_id=${context}.session_id
      AND ((execution_session.project_id IS NULL AND
        ${context}.metadata->>'turnContext' IS DISTINCT FROM 'interactive' AND
        ${context}.metadata->>'executionId' IS NULL) OR EXISTS (
        SELECT 1 FROM session_executions execution
        WHERE execution.tenant_id=${context}.tenant_id AND execution.session_id=${context}.session_id
          AND execution.user_id=${context}.user_id AND execution.runtime_id=${context}.runtime_id
          AND execution.execution_id=${context}.metadata->>'executionId'
          AND execution.status='active' AND execution.expires_at>clock_timestamp()
          AND ${sessionExecutionAccessSql("execution_session", `${context}.user_id`)}
      )))`;
}

/**
 * Call before an `UPDATE sessions ... FROM session_executions` that checks the lease.
 * After a wait on the session row lock, that UPDATE checks again only the session row,
 * not the joined execution row, so it can pass the lease of the old owner. The next
 * statement after this lock takes a new snapshot (READ COMMITTED) and sees the current lease.
 */
async function lockSessionRow(db: Pick<PoolClient, "query">, execution: ExecutionActor): Promise<void> {
  await db.query("SELECT session_id FROM sessions WHERE tenant_id=$1 AND session_id=$2 FOR UPDATE",
    [execution.tenantId, execution.sessionId]);
}

/**
 * The execution that a checkpoint write belongs to. The turn copies it when it
 * starts, so a write keeps the identity of its own turn after the runtime has
 * moved on to a newer execution.
 */
export type CheckpointWriteFence = Pick<SessionExecution, "tenantId" | "sessionId" | "userId" | "executionId" | "ownerId"> & {
  runtimeId: string;
};

/**
 * Call inside `withTenantScope` for `fence.tenantId` after locking the tenant
 * and session rows.
 * The write may continue only while its execution holds the active lease of the
 * session, with the same owner, user and runtime.
 *
 * `FOR SHARE` keeps the lease row locked until the write commits or rolls back.
 * Every change of the lease (stop, release, expiry, the replacement in
 * `acquire`, a security change, the revocation triggers) updates that row, so it
 * waits for the write. A write that comes after such a change waits for it, then
 * reads the new row and fails. So no write of an old execution commits after a
 * new execution holds the session.
 */
export async function lockExecutionForCheckpointWrite(db: Pick<PoolClient, "query">, fence: CheckpointWriteFence): Promise<void> {
  const result = await db.query(`SELECT 1 FROM session_executions
    WHERE tenant_id=$1 AND session_id=$2 AND execution_id=$3 AND owner_id=$4 AND user_id=$5
      AND runtime_id=$6 AND status='active' AND expires_at>clock_timestamp()
    FOR SHARE`,
  [fence.tenantId, fence.sessionId, fence.executionId, fence.ownerId, fence.userId, fence.runtimeId]);
  if (!result.rows[0]) throw new SessionExecutionError("execution_stopped", 403);
}

/** A sandbox that a security change took from a chat of the account. The account is for the log. */
export type ReleasedAccountSandbox = ReleasedSandbox & { userId: string };

/**
 * Locks, in session order, the chats of the accounts that releaseAccountSandboxes changes:
 * each chat that names a sandbox, and each normal chat with a lease, whose turn can save
 * its first sandbox. A record write (bindSandboxId, releaseSandboxId) locks the same row
 * first, so it either commits before the security change reads the row, or it waits
 * until the change commits and then finds its lease stopped.
 *
 * Turn admission (SessionExecutionStore.acquire) locks the session row, then the
 * membership row of the user. So a transaction that locks a membership row of the account
 * (the role and removal routes) must call this first, or the two can deadlock.
 */
export async function lockAccountChats(db: Pick<PoolClient, "query">, tenantId: string, userIds: string[]): Promise<void> {
  await db.query(`SELECT s.session_id FROM sessions s
    WHERE s.tenant_id=$1 AND s.user_id = ANY($2::text[])
      AND (s.sandbox_id IS NOT NULL OR (s.project_id IS NULL AND (
        EXISTS (
          SELECT 1 FROM session_executions e
          WHERE e.tenant_id=s.tenant_id AND e.session_id=s.session_id AND e.status='active'
        ) OR EXISTS (
          SELECT 1 FROM pi_durable_sessions ps
          WHERE ps.tenant_id=s.tenant_id AND ps.session_id=s.session_id
            AND (ps.wake_active=true OR ps.wake_at IS NOT NULL OR ps.publication ? 'openMessageId')
        )
      )))
    ORDER BY s.session_id FOR UPDATE OF s`, [tenantId, userIds]);
}

/**
 * Part of a security change (services/auth/security-change.ts), in its transaction. For
 * each account:
 *
 * - stops the lease of each normal chat, so an older turn on any replica can no longer
 *   load, save or release a sandbox record (stop_reason `security_change`);
 * - takes the sandbox id that each chat names, and clears the record. Only a normal chat
 *   saves a sandbox, for its owner. A chat that moved into a project keeps the id of the
 *   sandbox it had as a normal chat, and no project turn loads it, so it is the
 *   account's own sandbox, not one that the project shares.
 *
 * After the commit no turn can adopt a taken sandbox, so the caller kills it by id with
 * no lease check. A turn that starts after the commit finds no record and starts a new
 * sandbox, which this transaction did not take. Project turns save no sandbox, so their
 * leases go on here; the other layers of the security change stop them.
 */
export async function releaseAccountSandboxes(
  db: Pick<PoolClient, "query">, tenantId: string, userIds: string[]
): Promise<ReleasedAccountSandbox[]> {
  if (userIds.length === 0) return [];
  await lockAccountChats(db, tenantId, userIds);
  await db.query(`UPDATE session_executions e SET status='stopped', stop_reason='security_change', updated_at=NOW()
    FROM sessions s WHERE s.tenant_id=e.tenant_id AND s.session_id=e.session_id
      AND e.tenant_id=$1 AND e.status='active' AND s.user_id = ANY($2::text[]) AND s.project_id IS NULL`,
  [tenantId, userIds]);
  // Invalidate any pending Pi Durable wakeups in the same transaction so the wake
  // worker cannot resume work that was stopped by a security change. Lock order
  // stays tenants -> sessions -> session_executions -> pi_durable_sessions.
  await db.query(`UPDATE pi_durable_sessions ps
    SET wake_active=false, wake_at=NULL, wake_execution_id=NULL, wake_retry_after=NULL,
        publication=CASE WHEN publication ? 'openMessageId'
          THEN publication || '{"suppressReply":true}'::jsonb ELSE publication END, updated_at=NOW()
    FROM sessions s WHERE s.tenant_id=ps.tenant_id AND s.session_id=ps.session_id
      AND ps.tenant_id=$1 AND s.user_id = ANY($2::text[]) AND s.project_id IS NULL
      AND (ps.wake_active=true OR ps.wake_at IS NOT NULL OR ps.publication ? 'openMessageId')`,
  [tenantId, userIds]);
  const taken = await db.query<{ user_id: string; session_id: string; sandbox_id: string }>(
    `WITH taken AS (
       SELECT session_id, user_id, sandbox_id FROM sessions
       WHERE tenant_id=$1 AND user_id = ANY($2::text[]) AND sandbox_id IS NOT NULL
     )
     UPDATE sessions s SET sandbox_id=NULL, sandbox_network_policy=NULL
     FROM taken WHERE s.tenant_id=$1 AND s.session_id=taken.session_id
     RETURNING taken.user_id, taken.session_id, taken.sandbox_id`,
    [tenantId, userIds]);
  return taken.rows.map((row) => ({ tenantId, userId: row.user_id, sessionId: row.session_id, sandboxId: row.sandbox_id }));
}

export class SessionExecutionStore {
  /**
   * `pool` serves admission (`acquire`), the stop route, `currentOwner` and the
   * cross-tenant sweeps. `controlPool` serves the checks of a running turn:
   * lease renewal, dispatch checks, the sandbox record, release, and the stop
   * reason. In the app it is the turn control pool (`createTurnControlDatabase`),
   * so a full app pool cannot stop running turns. Both pools are `app_user`
   * pools, except for the sweep instance, which gets only the privileged pool.
   */
  constructor(private readonly pool: Pool, readonly ownerId = uuidv7(), private readonly controlPool: Pool = pool) {}

  /**
   * The sandbox saved for the session, with the hash of the network policy
   * that it was created under. The record of the policy names its sandbox, so
   * it counts only while `sandbox_id` is still that sandbox. An older replica
   * that replaces the sandbox without writing the record leaves one that no
   * longer matches, and the hash then reads as unknown. The hash is for audits.
   * It is never proof of the live network: the runtime reads that from the
   * provider at the start of every turn. A released sandbox can leave a failure
   * count for its replacement, including while the session has no sandbox.
   */
  async sandboxBinding(execution: SessionExecution): Promise<SessionSandboxRecord | null> {
    return withTenantScope(this.controlPool, execution.tenantId, async db => {
      const result = await db.query(`SELECT s.sandbox_id, s.sandbox_network_policy FROM sessions s
        JOIN session_executions e ON e.tenant_id=s.tenant_id AND e.session_id=s.session_id
        WHERE s.tenant_id=$1 AND s.session_id=$2 AND e.execution_id=$3
          AND e.owner_id=$4 AND e.user_id=$5 AND e.status='active'
          AND e.expires_at>clock_timestamp() AND s.project_id IS NULL
          AND s.status='active' AND ${sessionExecutionAccessSql("s", "e.user_id")}`,
      [execution.tenantId, execution.sessionId, execution.executionId, execution.ownerId, execution.userId]);
      const row = result.rows[0];
      if (!row) throw new SessionExecutionError("execution_stopped", 403);
      const policy = row.sandbox_network_policy as { sandboxId?: unknown; hash?: unknown; networkFailures?: unknown } | null;
      const matches = policy?.sandboxId === row.sandbox_id;
      const failures = matches && policy?.networkFailures
        ? networkFailuresSchema.safeParse(policy.networkFailures).data : undefined;
      if (!row.sandbox_id && !failures) return null;
      return {
        sandboxId: row.sandbox_id,
        networkPolicyHash: matches && typeof policy?.hash === "string" ? policy.hash : null,
        ...(failures && { networkFailures: failures })
      };
    });
  }

  async bindSandboxId(
    execution: SessionExecution, previousId: string | null, sandboxId: string, networkPolicyHash: string, networkFailures?: SandboxNetworkFailures
  ): Promise<void> {
    await withTenantScope(this.controlPool, execution.tenantId, async db => {
      await lockSessionRow(db, execution);
      const result = await db.query(`UPDATE sessions s SET sandbox_id=$6, sandbox_network_policy=$8::jsonb
        FROM session_executions e WHERE e.tenant_id=s.tenant_id AND e.session_id=s.session_id
          AND s.tenant_id=$1 AND s.session_id=$2 AND e.execution_id=$3
          AND e.owner_id=$4 AND e.user_id=$5 AND e.status='active'
          AND e.expires_at>clock_timestamp() AND s.project_id IS NULL
          AND s.status='active' AND s.sandbox_id IS NOT DISTINCT FROM $7
          AND ${sessionExecutionAccessSql("s", "e.user_id")}
        RETURNING s.session_id`,
      [execution.tenantId, execution.sessionId, execution.executionId, execution.ownerId,
        execution.userId, sandboxId, previousId, JSON.stringify({ sandboxId, hash: networkPolicyHash, networkFailures })]);
      if (!result.rows[0]) throw new SessionExecutionError("execution_stopped", 403);
    });
  }

  /** See E2bSandboxBinding.release (pi-durable/workspace/e2b-workspace.ts). */
  async releaseSandboxId(execution: SessionExecution, sandboxId: string | null, networkFailures?: SandboxNetworkFailures): Promise<void> {
    await withTenantScope(this.controlPool, execution.tenantId, async db => {
      await lockSessionRow(db, execution);
      const result = await db.query(`UPDATE sessions s SET sandbox_id=NULL, sandbox_network_policy=$7::jsonb
        FROM session_executions e WHERE e.tenant_id=s.tenant_id AND e.session_id=s.session_id
          AND s.tenant_id=$1 AND s.session_id=$2 AND e.execution_id=$3
          AND e.owner_id=$4 AND e.user_id=$5 AND e.status='active'
          AND e.expires_at>clock_timestamp() AND s.project_id IS NULL
          AND s.status='active' AND s.sandbox_id IS NOT DISTINCT FROM $6
          AND ${sessionExecutionAccessSql("s", "e.user_id")}
        RETURNING s.session_id`,
      [execution.tenantId, execution.sessionId, execution.executionId, execution.ownerId,
        execution.userId, sandboxId,
        networkFailures ? JSON.stringify({ sandboxId: null, networkFailures }) : null]);
      if (!result.rows[0]) throw new SessionExecutionError("execution_stopped", 403);
    });
  }

  /**
   * Run only with the privileged pool. Expired leases cannot belong to a live
   * turn. A `stopping` lease keeps its stop reason; an `active` one ends with
   * `lease_expired`.
   */
  async sweepExpired(limit = 500): Promise<number> {
    const result = await this.pool.query(`WITH expired AS (
      UPDATE session_executions SET status='stopped', updated_at=NOW(),
        stop_reason=CASE WHEN status='stopping' THEN stop_reason ELSE 'lease_expired' END
      WHERE (tenant_id, session_id) IN (
        SELECT tenant_id, session_id FROM session_executions
        WHERE status IN ('active','stopping') AND expires_at<=clock_timestamp()
        LIMIT $1 FOR UPDATE SKIP LOCKED
      ) AND status IN ('active','stopping') AND expires_at<=clock_timestamp()
      RETURNING tenant_id, session_id, expires_at
    ), interrupted AS (
      UPDATE messages m SET status='interrupted', updated_at=NOW(),
        detail_json=COALESCE(detail_json, '{}'::jsonb) || '{"interruptedBySweep":true}'::jsonb
      FROM expired e WHERE m.tenant_id=e.tenant_id AND m.session_id=e.session_id
        AND m.role='assistant' AND m.status IN ('pending','streaming')
        AND m.created_at<=e.expires_at
      RETURNING m.tenant_id, m.message_id
    ) SELECT count(*)::integer AS count FROM expired`, [limit]);
    return result.rows[0]?.count ?? 0;
  }

  /**
   * Run only with the privileged pool. Closes assistant replies that stay
   * `pending` or `streaming` in a session with no work (sessionBusySql) and
   * had no write for `olderThanMs`. A turn finalizes its reply before it
   * releases its lease, so such a reply has no live turn. A late write of its
   * turn cannot make it active again: `updateContent` saves an active status
   * only on an active row, and a final status replaces `interrupted`.
   * Independent of the turn watchdog (stale-message-sweeper.ts), which can be off.
   */
  async sweepOrphanedReplies(olderThanMs: number, limit = 500): Promise<number> {
    const result = await this.pool.query(`WITH orphaned AS (
      UPDATE messages SET status='interrupted', updated_at=NOW(),
        detail_json=COALESCE(detail_json, '{}'::jsonb) || '{"interruptedBySweep":true}'::jsonb
      WHERE message_id IN (
        SELECT m.message_id FROM messages m
        WHERE m.role='assistant' AND m.status IN ('pending','streaming')
          AND m.updated_at < NOW() - ($1::bigint * INTERVAL '1 millisecond')
          AND NOT ${sessionBusySql("m.tenant_id", "m.session_id")}
        ORDER BY m.updated_at LIMIT $2 FOR UPDATE OF m SKIP LOCKED
      ) AND status IN ('pending','streaming')
      RETURNING message_id
    ) SELECT count(*)::integer AS count FROM orphaned`, [Math.max(0, Math.floor(olderThanMs)), limit]);
    return result.rows[0]?.count ?? 0;
  }

  /**
   * Interactive and scheduled turns take the same lease, so one session runs one
   * turn on all replicas, and both count toward the same caps.
   */
  async acquire(
    actor: ExecutionActor, leaseMs: number, caps?: { perUser: number; perTenant: number },
    turnContext: ExecutionTurnContext = "interactive"
  ): Promise<SessionExecution> {
    return withTenantScope(this.pool, actor.tenantId, async (db) => {
      // Serialize admissions for this tenant so the two caps are global.
      if (caps) await db.query("SELECT pg_advisory_xact_lock(hashtextextended('turn_admission:' || $1, 0))", [actor.tenantId]);
      const initial = await db.query("SELECT project_id FROM sessions WHERE tenant_id=$1 AND session_id=$2",
        [actor.tenantId, actor.sessionId]);
      if (!initial.rows[0]) throw new SessionExecutionError("session_unavailable", 404);
      const projectId = initial.rows[0].project_id as string | null;
      if (projectId) await requireProjectAccess(db, { ...actor, projectId }, "editor", { lock: true, active: true });
      // Project-before-session matches assignment and project mutations.
      const session = await db.query("SELECT project_id FROM sessions WHERE tenant_id=$1 AND session_id=$2 FOR UPDATE",
        [actor.tenantId, actor.sessionId]);
      if (!session.rows[0] || session.rows[0].project_id !== projectId)
        throw new SessionExecutionError("session_unavailable", 409);
      // Departure must wait until the new execution is visible to its trigger.
      const member = await db.query("SELECT user_id FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2 FOR SHARE",
        [actor.tenantId, actor.userId]);
      if (!member.rows[0]) throw new SessionExecutionError("session_unavailable", 404);
      const allowed = await db.query(`SELECT session_id FROM sessions s WHERE tenant_id=$1 AND session_id=$2
        AND ${sessionExecutionAccessSql("s", "$3")}`, [actor.tenantId, actor.sessionId, actor.userId]);
      if (!allowed.rows[0]) throw new SessionExecutionError("session_unavailable", 404);
      // A `stopping` lease is busy too: its turn still unwinds on its owner.
      const current = await db.query(`SELECT 1 WHERE ${sessionExecutionBusySql("$1", "$2")}`,
        [actor.tenantId, actor.sessionId]);
      if (current.rows[0]) throw new SessionExecutionError("session_busy", 409);
      if (caps) {
        const counts = await db.query(`SELECT count(*)::integer AS tenant_count,
          count(*) FILTER (WHERE user_id=$2)::integer AS user_count
          FROM session_executions WHERE tenant_id=$1 AND status IN ('active','stopping')
            AND expires_at>clock_timestamp()`,
        [actor.tenantId, actor.userId]);
        if (counts.rows[0].tenant_count >= caps.perTenant || counts.rows[0].user_count >= caps.perUser)
          throw new SessionExecutionError("running_turn_limit", 429);
      }
      // Finish the old generation before its only execution row is replaced.
      // The status update also fires approval expiry.
      await db.query(`WITH expired AS (
        UPDATE session_executions SET status='stopped', updated_at=NOW(),
          stop_reason=CASE WHEN status='stopping' THEN stop_reason ELSE 'lease_expired' END
        WHERE tenant_id=$1 AND session_id=$2 AND status IN ('active','stopping')
          AND expires_at<=clock_timestamp()
        RETURNING expires_at
      ), interrupted AS (
        UPDATE messages m SET status='interrupted', updated_at=NOW(),
        detail_json=COALESCE(detail_json, '{}'::jsonb) || '{"interruptedBySweep":true}'::jsonb
        FROM expired e WHERE m.tenant_id=$1 AND m.session_id=$2
          AND m.role='assistant' AND m.status IN ('pending','streaming')
          AND m.created_at<=e.expires_at
        RETURNING m.tenant_id, m.message_id
      ) SELECT (SELECT count(*) FROM expired), (SELECT count(*) FROM interrupted)`,
      [actor.tenantId, actor.sessionId]);
      const executionId = uuidv7();
      const inserted = await db.query(`INSERT INTO session_executions
        (tenant_id,session_id,execution_id,user_id,project_id,status,expires_at,owner_id,heartbeat_at)
        VALUES ($1,$2,$3,$4,$5,'active',clock_timestamp()+$6*INTERVAL '1 millisecond',$7,clock_timestamp())
        ON CONFLICT (tenant_id,session_id) DO UPDATE SET execution_id=EXCLUDED.execution_id,
          user_id=EXCLUDED.user_id, project_id=EXCLUDED.project_id, runtime_id=NULL, status='active',
          stop_reason=NULL, expires_at=EXCLUDED.expires_at, owner_id=EXCLUDED.owner_id,
          heartbeat_at=EXCLUDED.heartbeat_at, started_at=NOW(), updated_at=NOW()
        RETURNING expires_at`,
      [actor.tenantId, actor.sessionId, executionId, actor.userId, projectId, leaseMs, this.ownerId]);
      return { ...actor, executionId, projectId, ownerId: this.ownerId,
        expiresAt: new Date(inserted.rows[0].expires_at).toISOString(), turnContext };
    });
  }

  async bindRuntime(execution: SessionExecution, runtimeId: string): Promise<void> {
    const updated = await withTenantScope(this.controlPool, execution.tenantId, (db) => db.query(
      `UPDATE session_executions SET runtime_id=$4, updated_at=NOW()
       WHERE tenant_id=$1 AND execution_id=$2 AND user_id=$3 AND status='active'
         AND expires_at>clock_timestamp() AND (runtime_id IS NULL OR runtime_id=$4) RETURNING execution_id`,
      [execution.tenantId, execution.executionId, execution.userId, runtimeId]));
    if (!updated.rows[0]) throw new SessionExecutionError("execution_stopped", 403);
  }

  async isCurrent(execution: SessionExecution, runtimeId?: string): Promise<boolean> {
    return withTenantScope(this.controlPool, execution.tenantId, async (db) => {
      const result = await db.query(`SELECT e.execution_id FROM session_executions e JOIN sessions s
        ON s.tenant_id=e.tenant_id AND s.session_id=e.session_id
        WHERE e.tenant_id=$1 AND e.session_id=$2 AND e.user_id=$3 AND e.execution_id=$4
          AND e.status='active' AND e.expires_at>clock_timestamp()
          AND ($5::text IS NULL OR e.runtime_id=$5) AND s.project_id IS NOT DISTINCT FROM e.project_id
          AND ${sessionExecutionAccessSql("s", "e.user_id")}
          AND EXISTS (SELECT 1 FROM tenant_memberships tm WHERE tm.tenant_id=e.tenant_id AND tm.user_id=e.user_id)`,
      [execution.tenantId, execution.sessionId, execution.userId, execution.executionId, runtimeId ?? null]);
      return Boolean(result.rows[0]);
    });
  }

  async heartbeat(execution: SessionExecution, leaseMs: number): Promise<boolean> {
    return withTenantScope(this.controlPool, execution.tenantId, async (db) => {
      const result = await db.query(`UPDATE session_executions e
        SET expires_at=clock_timestamp()+$5*INTERVAL '1 millisecond', heartbeat_at=clock_timestamp(), updated_at=NOW()
        FROM sessions s WHERE s.tenant_id=e.tenant_id AND s.session_id=e.session_id
          AND e.tenant_id=$1 AND e.session_id=$2 AND e.user_id=$3 AND e.execution_id=$4
          AND e.status='active' AND e.owner_id=$6 AND e.expires_at>clock_timestamp()
          AND s.project_id IS NOT DISTINCT FROM e.project_id
          AND ${sessionExecutionAccessSql("s", "e.user_id")}
          AND EXISTS (SELECT 1 FROM tenant_memberships tm WHERE tm.tenant_id=e.tenant_id AND tm.user_id=e.user_id)
        RETURNING e.execution_id`,
      [execution.tenantId, execution.sessionId, execution.userId, execution.executionId, leaseMs, execution.ownerId]);
      return Boolean(result.rows[0]);
    });
  }

  /**
   * The owner ends its lease when its turn has settled: `active` becomes
   * `finished`, and a `stopping` lease (a stop that this turn has now obeyed)
   * becomes `stopped`. The session is free for a new turn after this.
   */
  async release(execution: SessionExecution): Promise<void> {
    await withTenantScope(this.controlPool, execution.tenantId, (db) => db.query(
      `UPDATE session_executions
        SET status=CASE WHEN status='stopping' THEN 'stopped' ELSE 'finished' END, updated_at=NOW()
        WHERE tenant_id=$1 AND execution_id=$2 AND user_id=$3 AND owner_id=$4
          AND status IN ('active','stopping')`,
      [execution.tenantId, execution.executionId, execution.userId, execution.ownerId]));
  }

  async stop(actor: ExecutionActor): Promise<boolean> {
    return Boolean(await this.stopAndGetOwner(actor));
  }

  /** The turn that holds the session, also while a stopped turn unwinds and sends its last events. */
  async currentOwner(tenantId: string, sessionId: string): Promise<TurnOwner | null> {
    return withTenantScope(this.pool, tenantId, async db => {
      const result = await db.query(`SELECT execution_id, owner_id FROM session_executions
        WHERE tenant_id=$1 AND session_id=$2 AND status IN ('active','stopping') AND expires_at>clock_timestamp()`,
      [tenantId, sessionId]);
      const row = result.rows[0];
      return row ? { executionId: row.execution_id, ownerId: row.owner_id } : null;
    });
  }

  /**
   * True when a security change of the owner's account stopped this lease
   * (releaseAccountSandboxes). The turn then reports the reason `security_change`,
   * as the tool context check does, and not the error of a lease that ended.
   */
  async stoppedBySecurityChange(execution: Pick<SessionExecution, "tenantId" | "sessionId" | "executionId">): Promise<boolean> {
    return withTenantScope(this.controlPool, execution.tenantId, async db => {
      const result = await db.query(`SELECT 1 FROM session_executions
        WHERE tenant_id=$1 AND session_id=$2 AND execution_id=$3 AND status='stopped' AND stop_reason='security_change'`,
      [execution.tenantId, execution.sessionId, execution.executionId]);
      return Boolean(result.rows[0]);
    });
  }

  /**
   * True when this execution was stopped. A stop keeps the row and its
   * execution id (`stopping`) until the owner releases it, so the owner always
   * finds its own stop here and acts on the stop signal at once.
   */
  async isStopped(turn: { tenantId: string; sessionId: string; executionId: string; ownerId: string }): Promise<boolean> {
    return withTenantScope(this.controlPool, turn.tenantId, async db => {
      const result = await db.query(`SELECT 1 FROM session_executions
        WHERE tenant_id=$1 AND session_id=$2 AND execution_id=$3 AND owner_id=$4 AND status IN ('stopping','stopped')`,
      [turn.tenantId, turn.sessionId, turn.executionId, turn.ownerId]);
      return Boolean(result.rows[0]);
    });
  }

  /**
   * Stops the turn: the lease becomes `stopping`. It loses its authority at
   * once (every check requires `active`), but the session stays busy until
   * the owner releases the lease after its turn settled, or until the lease
   * expires. So a new turn cannot start on another replica while the old one
   * still writes to the same checkpoint thread and sandbox.
   */
  async stopAndGetOwner(actor: ExecutionActor): Promise<TurnOwner | null> {
    return withTenantScope(this.pool, actor.tenantId, async (db) => {
      const result = await db.query(`UPDATE session_executions e
        SET status='stopping', stop_reason='cancelled', updated_at=NOW()
        FROM sessions s WHERE s.tenant_id=e.tenant_id AND s.session_id=e.session_id
          AND e.tenant_id=$1 AND e.session_id=$2 AND e.status='active'
          AND e.expires_at>clock_timestamp()
          AND ${sessionExecutionAccessSql("s", "$3")}
        RETURNING e.execution_id, e.owner_id, e.user_id, e.runtime_id`, [actor.tenantId, actor.sessionId, actor.userId]);
      const stopped = result.rows[0];
      if (!stopped) return null;
      // Clear pending Pi Durable wakeups for this explicitly cancelled session
      // inside the same transaction so recovery cannot restart cancelled work.
      await db.query(`UPDATE pi_durable_sessions
        SET wake_active=false, wake_at=NULL, wake_execution_id=NULL, wake_retry_after=NULL,
        publication=CASE WHEN publication ? 'openMessageId'
          THEN publication || '{"suppressReply":true}'::jsonb ELSE publication END, updated_at=NOW()
        WHERE tenant_id=$1 AND session_id=$2
          AND (wake_active=true OR wake_at IS NOT NULL OR publication ? 'openMessageId')`,
      [actor.tenantId, actor.sessionId]);
      await AuditEventStore.createInTransaction(db, {
        ...actor, type: "turn.interrupted",
        payload: { executionId: stopped.execution_id, initiatorUserId: stopped.user_id, runtimeId: stopped.runtime_id }
      });
      return { executionId: stopped.execution_id, ownerId: stopped.owner_id };
    });
  }
}
