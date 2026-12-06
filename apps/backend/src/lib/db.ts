import { Pool, type PoolClient, type PoolConfig } from "pg";

import type { AppConfig } from "../config.js";

export { Pool } from "pg";

/**
 * Roll back without masking the error that caused the rollback, and report
 * whether the rollback itself failed.
 *
 * Two things are going on:
 *
 * 1. A bare `await client.query("ROLLBACK")` inside a catch throws when the
 *    connection itself is what broke. That replaces the real error with an
 *    unhelpful "Connection terminated". So this helper captures the rollback
 *    error and never throws it.
 *
 * 2. The returned error MUST be handed to `client.release(err)`. `pg-pool` only
 *    destroys a client when release is given an error (or the client is already
 *    non-queryable); it does NOT detect an open transaction. A still-queryable
 *    client whose ROLLBACK failed would therefore go back into the shared pool
 *    with its transaction — and its `SET LOCAL app.current_tenant_id` — still
 *    live. The next borrower's `BEGIN` would be a no-op inside that transaction,
 *    so its queries would run under the PREVIOUS tenant's RLS context. That is a
 *    cross-tenant read, which is why this returns the error instead of
 *    swallowing it outright.
 */
export async function rollbackQuietly(client: PoolClient): Promise<Error | null> {
  try {
    await client.query("ROLLBACK");
    return null;
  } catch (rollbackError) {
    // Deliberately not rethrown — the caller rethrows the original error.
    return rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
  }
}

export async function withTransaction<T>(
  db: Pool,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await db.connect();
  // Set when ROLLBACK failed, so `release` destroys the client rather than
  // returning an open transaction to the pool. See rollbackQuietly.
  let rollbackError: Error | null = null;
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    rollbackError = await rollbackQuietly(client);
    throw error;
  } finally {
    client.release(rollbackError ?? undefined);
  }
}

/**
 * Limits for every pool that serves requests, workers, or agent turns. pg's
 * defaults are wrong for a multi-tenant API:
 *
 * - `max` defaults to 10 for the WHOLE process. The app pool serves every
 *   request path, so it needs more headroom.
 * - `connectionTimeoutMillis` defaults to 0 = wait forever. Under pool
 *   exhaustion that turns into unbounded request latency instead of a fast,
 *   visible failure.
 * - `statement_timeout` / `idle_in_transaction_session_timeout` default to
 *   disabled server-side, so one wedged query inside `withTenantScope` holds a
 *   connection (and its RLS transaction) indefinitely. These are the only thing
 *   that breaks such a slot loose without a process restart. The statement cap
 *   sits above the slowest legitimate query (admin analytics aggregates) and far
 *   below any turn-level timeout, so it never trips a healthy request.
 */
const POOL_MAX = 20;
const POOL_CONNECTION_TIMEOUT_MS = 10_000;
const POOL_STATEMENT_TIMEOUT_MS = 30_000;
const POOL_IDLE_IN_TRANSACTION_TIMEOUT_MS = 60_000;

/**
 * The turn control pool (`createTurnControlDatabase`). A running turn renews
 * its lease every `SESSION_EXECUTION_HEARTBEAT_MS` and loses it after
 * `SESSION_EXECUTION_LEASE_MS` (10 seconds or more). A full app pool must not
 * stop these renewals, so they have their own connections. One renewal waits
 * at most 3 seconds for a connection and runs at most 5 seconds, so a failed
 * renewal leaves time for the next one before the lease ends.
 */
const TURN_CONTROL_POOL_MAX = 4;
const TURN_CONTROL_CONNECTION_TIMEOUT_MS = 3_000;
const TURN_CONTROL_STATEMENT_TIMEOUT_MS = 5_000;
const TURN_CONTROL_IDLE_IN_TRANSACTION_TIMEOUT_MS = 10_000;

/**
 * Statement limit of an admin aggregate (`withAdminAggregateScope`). It is
 * lower than the pool limit, so a heavy report of one tenant gives its
 * connection back sooner.
 */
export const ADMIN_AGGREGATE_STATEMENT_TIMEOUT = "10s";

/** The properties that keep one pool apart from the others. */
export type PoolIdentity = {
  connectionString: string;
  /** Shows the pool's connections in `pg_stat_activity`. */
  applicationName: string;
  max: number;
};

type PoolLimits = {
  connectionTimeoutMs: number;
  statementTimeoutMs: number;
  idleInTransactionTimeoutMs: number;
};

const OPERATIONAL_LIMITS: PoolLimits = {
  connectionTimeoutMs: POOL_CONNECTION_TIMEOUT_MS,
  statementTimeoutMs: POOL_STATEMENT_TIMEOUT_MS,
  idleInTransactionTimeoutMs: POOL_IDLE_IN_TRANSACTION_TIMEOUT_MS
};

/**
 * Pool options for a request, worker, or agent-turn pool. `createOperationalPool`
 * applies them, so that no such pool gets pg's unbounded defaults.
 */
export function operationalPoolOptions(identity: PoolIdentity, limits: PoolLimits = OPERATIONAL_LIMITS): PoolConfig {
  return {
    connectionString: identity.connectionString,
    max: identity.max,
    connectionTimeoutMillis: limits.connectionTimeoutMs,
    statement_timeout: limits.statementTimeoutMs,
    idle_in_transaction_session_timeout: limits.idleInTransactionTimeoutMs,
    application_name: identity.applicationName
  };
}

/** Receives the errors of idle pool connections. The Fastify logger fits. */
export type PoolErrorLogger = {
  error(meta: object, msg: string): void;
};

// For operator scripts, which have no Fastify logger. Same line format as
// lib/redis.ts.
const defaultPoolErrorLogger: PoolErrorLogger = {
  error(meta, msg) {
    console.error(JSON.stringify({ level: "error", msg, ...meta }));
  }
};

/**
 * Build a request, worker, or agent-turn pool: the operational limits and an
 * `error` listener. Use this for every such pool.
 *
 * When an idle client loses its connection, pg-pool removes the client and
 * emits `error` on the pool. A Postgres restart or failover, a dropped NAT
 * entry or pg_terminate_backend causes this. With no listener, the event
 * throws, and server.ts stops the process on the uncaught exception. Every
 * in-flight turn on the replica then stops, although the pool opens a new
 * connection on the next checkout.
 *
 * The log line holds the pool name, the error code and the message. It never
 * holds the error object. pg-pool puts the client in `err.client`, and the
 * client holds the connection parameters: user, host, password and TLS key
 * material.
 */
export function createOperationalPool(
  identity: PoolIdentity,
  logger: PoolErrorLogger = defaultPoolErrorLogger,
  limits: PoolLimits = OPERATIONAL_LIMITS
): Pool {
  return logIdleConnectionErrors(new Pool(operationalPoolOptions(identity, limits)), identity.applicationName, logger);
}

/** The `error` listener of `createOperationalPool`, for any pool. */
function logIdleConnectionErrors(pool: Pool, applicationName: string, logger: PoolErrorLogger): Pool {
  pool.on("error", (error) => {
    const code = (error as { code?: unknown }).code;
    logger.error(
      {
        pool: applicationName,
        ...(typeof code === "string" ? { code } : {}),
        err: error.message
      },
      "idle database connection failed"
    );
  });
  return pool;
}

/**
 * The pool of the migration command (`scripts/migrate.ts`). It is not a
 * serving pool, so it does not get `POOL_STATEMENT_TIMEOUT_MS`: a constraint
 * validation or a backfill on a large table can run for minutes, and a cap
 * would roll the migration back on every run. `applyMigrations` sets the
 * limits of the migration session itself: no statement timeout and a
 * 10-second lock timeout. A pool option cannot do this, because pg does not
 * send a `statement_timeout` of 0, so a default of the server, database or
 * role would stay.
 *
 * - `max: 1`: `applyMigrations` runs every statement on one pinned client. A
 *   second connection would not have the session limits or the advisory lock.
 * - The connection and idle-in-transaction limits stay.
 * - `application_name` lets an operator find the migration in
 *   `pg_stat_activity` and cancel it.
 */
export function createMigrationDatabase(
  connectionString: string,
  logger: PoolErrorLogger = defaultPoolErrorLogger
): Pool {
  const applicationName = "cogniplane-migrate";
  const pool = new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: POOL_CONNECTION_TIMEOUT_MS,
    idle_in_transaction_session_timeout: POOL_IDLE_IN_TRANSACTION_TIMEOUT_MS,
    application_name: applicationName
  });
  return logIdleConnectionErrors(pool, applicationName, logger);
}

/** The pool every route shares. */
export function createDatabase(config: AppConfig, logger?: PoolErrorLogger): Pool {
  return createOperationalPool({
    connectionString: config.DATABASE_URL,
    applicationName: "cogniplane-backend",
    max: POOL_MAX
  }, logger);
}

/**
 * The `app_user` pool of a running turn: lease renewal and the other lease
 * checks of `SessionExecutionStore`, and tool contexts. It is separate from
 * the app pool, so slow tenant queries that hold all app connections do not
 * stop the turns of every tenant. It uses the same role and RLS as the app
 * pool. Turn admission (`acquire`) and the stop route stay on the app pool.
 */
export function createTurnControlDatabase(config: Pick<AppConfig, "DATABASE_URL">, logger?: PoolErrorLogger): Pool {
  return createOperationalPool(
    { connectionString: config.DATABASE_URL, applicationName: "cogniplane-turn-control", max: TURN_CONTROL_POOL_MAX },
    logger,
    {
      connectionTimeoutMs: TURN_CONTROL_CONNECTION_TIMEOUT_MS,
      statementTimeoutMs: TURN_CONTROL_STATEMENT_TIMEOUT_MS,
      idleInTransactionTimeoutMs: TURN_CONTROL_IDLE_IN_TRANSACTION_TIMEOUT_MS
    }
  );
}

/**
 * The RLS-bypassing pool. It gets the same caps as the app pool for the same
 * reasons: it serves the WorkOS auth hook on every request and both background
 * workers, so pg's defaults (max 10, wait forever, no statement timeout) would
 * put an unbounded wait on the hottest path in the process. It is built here
 * rather than inline so the two pools cannot drift apart.
 *
 * `application_name` differs, so `pg_stat_activity` shows the two pools apart.
 */
export function createMaintenanceDatabase(connectionString: string, logger?: PoolErrorLogger): Pool {
  return createOperationalPool(
    { connectionString, applicationName: "cogniplane-backend-maintenance", max: POOL_MAX },
    logger
  );
}

// Reserved for explicit operator commands such as tenant offboarding.
export function createPrivilegedDatabase(connectionString: string, logger?: PoolErrorLogger): Pool {
  return createOperationalPool({ connectionString, applicationName: "cogniplane-operator", max: POOL_MAX }, logger);
}

export async function withTenantScope<T>(
  db: Pool,
  tenantId: string,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await db.connect();
  // Critical here specifically: this transaction carries `SET LOCAL
  // app.current_tenant_id`. A client released back into the pool with that
  // transaction still open would serve the NEXT borrower under this tenant's RLS
  // context. See rollbackQuietly.
  let rollbackError: Error | null = null;
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    rollbackError = await rollbackQuietly(client);
    throw error;
  } finally {
    client.release(rollbackError ?? undefined);
  }
}

/**
 * `withTenantScope` for a heavy admin report (aggregates over all messages,
 * findings or events of a tenant). `SET LOCAL` lowers the statement limit
 * for this transaction only; the connection keeps the pool limit after the
 * commit or rollback.
 */
export async function withAdminAggregateScope<T>(
  db: Pool,
  tenantId: string,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  return withTenantScope(db, tenantId, async (client) => {
    await client.query("SELECT set_config('statement_timeout', $1, true)", [ADMIN_AGGREGATE_STATEMENT_TIMEOUT]);
    return fn(client);
  });
}

// Escape LIKE/ILIKE wildcards (%, _, \) so a user-supplied query is always
// matched literally when interpolated into a bound `%...%` pattern.
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export async function ensureUser(db: Pool, userId: string): Promise<void> {
  await db.query(
    `
      INSERT INTO users (user_id)
      VALUES ($1)
      ON CONFLICT (user_id) DO NOTHING
    `,
    [userId]
  );
}
