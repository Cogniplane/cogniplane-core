import { slugFor } from "../services/auth/account-store.js";

import type { FastifyBaseLogger } from "fastify";

import type { AppConfig } from "../config.js";
import { type Pool, withTransaction } from "../lib/db.js";
import { PasswordHasher } from "../lib/password-hash.js";
import { uuidv7 } from "../lib/uuid.js";
import type { RuntimeAdapter } from "../runtime-contracts.js";
import { type IssuedLink, LocalAccountService } from "../services/auth/local-account-service.js";
import { operatorSecurityChange } from "../services/auth/security-change.js";
import type { EmailOperation } from "./account-email.js";
import type { AccountMailQueue } from "../services/mail/mail-outbox.js";
import { E2bSandboxDisposal } from "../services/runtime/e2b-sandbox-disposal.js";

// Operator commands for local login (docs/architecture/local-accounts.md).
// Only first setup uses the application role. Later organization creation
// and owner recovery use the operator database and issue private links.
export class CommandInputError extends Error {}

function parseFlags(argv: string[], allowed: readonly string[], usage: string): Map<string, string> {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    // A repeated flag must not silently replace the first one.
    if (!flag || !allowed.includes(flag) || values.has(flag) || !value || value.startsWith("--")) {
      throw new CommandInputError(usage);
    }
    values.set(flag, value);
  }
  return values;
}

export type BootstrapArguments = { tenantName: string; ownerEmail: string; ownerName: string | null };

export function parseBootstrapArguments(argv: string[], command: "auth:bootstrap" | "auth:create-organization" = "auth:bootstrap"): BootstrapArguments {
  const usage = `Usage: ${command} --tenant-name <name> --owner-email <email> [--owner-name <name>]`;
  const values = parseFlags(argv, ["--tenant-name", "--owner-email", "--owner-name"], usage);
  const tenantName = values.get("--tenant-name")?.trim();
  const ownerEmail = values.get("--owner-email")?.trim();
  if (!tenantName || !ownerEmail || tenantName.length > 200) throw new CommandInputError(usage);
  return { tenantName, ownerEmail, ownerName: values.get("--owner-name")?.trim() || null };
}

export type RecoverOwnerArguments = { tenantId: string; email: string };

const RECOVER_USAGE = "Usage: auth:recover-owner --tenant-id <id> --email <owner email>";

export function parseRecoverOwnerArguments(argv: string[]): RecoverOwnerArguments {
  const values = parseFlags(argv, ["--tenant-id", "--email"], RECOVER_USAGE);
  const tenantId = values.get("--tenant-id")?.trim();
  const email = values.get("--email")?.trim();
  if (!tenantId || !email) throw new Error(RECOVER_USAGE);
  return { tenantId, email };
}

/** The log of the operator commands: one JSON line on stderr for each event, so stdout keeps only the result. */
function stderrLog(level: "info" | "warn" | "error") {
  return (fields: Record<string, unknown>, msg?: string) => {
    const { err, ...rest } = fields;
    console.error(JSON.stringify({
      level, msg, ...rest, ...(err === undefined ? {} : { err: err instanceof Error ? err.message : String(err) })
    }));
  };
}

export const OPERATOR_LOGGER = {
  info: stderrLog("info"), warn: stderrLog("warn"), error: stderrLog("error")
} as unknown as Pick<FastifyBaseLogger, "info" | "warn" | "error">;

/**
 * The kill of the sandboxes that a security change took, with the limits that the
 * servers use (PiDurableRuntimeAdapter). Null when E2B is not configured.
 */
export function operatorSandboxes(
  config: Pick<AppConfig, "E2B_API_KEY" | "E2B_NETWORK_REQUEST_TIMEOUT_MS" | "E2B_NETWORK_CONFIRM_TIMEOUT_MS">
): Pick<RuntimeAdapter, "destroySandbox"> | null {
  if (!config.E2B_API_KEY) return null;
  const disposal = new E2bSandboxDisposal({
    apiKey: config.E2B_API_KEY,
    requestTimeoutMs: config.E2B_NETWORK_REQUEST_TIMEOUT_MS,
    deadlineMs: config.E2B_NETWORK_CONFIRM_TIMEOUT_MS,
    logger: OPERATOR_LOGGER
  });
  return { destroySandbox: (released) => disposal.destroy(released) };
}

export function operatorAccountService(
  db: Pool, frontendOrigin: string, sandboxes: Pick<RuntimeAdapter, "destroySandbox"> | null = null,
  notices?: AccountMailQueue
): LocalAccountService {
  // Operator recovery can send a notice. The operator keeps the setup link.
  // The command cannot stop runtimes of the servers. After a recovery, the
  // gateway refuses the tool calls of the owner's older turns on every
  // server, and the command kills the sandboxes that the recovery took from
  // the owner's chats (services/auth/security-change.ts).
  return new LocalAccountService({
    db, lookupDb: db, hasher: new PasswordHasher(1), frontendOrigin, notices,
    afterSecurityChange: operatorSecurityChange({ sandboxes, logger: OPERATOR_LOGGER })
  });
}

/**
 * Creates a tenant and its first owner in one transaction, and returns the
 * owner's setup link.
 */
export async function bootstrapLocalTenant(
  db: Pool,
  frontendOrigin: string,
  args: BootstrapArguments,
  options?: { subsequent: true }
): Promise<{ tenantId: string; userId: string; link: IssuedLink }> {
  const accounts = operatorAccountService(db, frontendOrigin);
  return withTransaction(db, async (client) => {
    if (options?.subsequent) {
      const state = await client.query("SELECT closed_at FROM installation_setup WHERE singleton FOR SHARE");
      if (!state.rows[0]?.closed_at) throw new Error("Complete first setup before creating another organization.");
    }
    const tenantId = uuidv7();
    await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantId]);
    await client.query(
      `INSERT INTO tenants (tenant_id, tenant_name, slug) VALUES ($1, $2, $3)`,
      [tenantId, args.tenantName, slugFor(args.tenantName)]
    );
    if (options?.subsequent) {
      await client.query("UPDATE tenants SET mfa_policy = 'required_for_admins' WHERE tenant_id = $1", [tenantId]);
    }
    const created = await accounts.createMemberInTransaction(client, {
      tenantId,
      email: args.ownerEmail,
      displayName: args.ownerName,
      role: "owner",
      actorUserId: null,
      meta: { ipAddress: null, userAgent: null }
    });
    // Without a mail queue the service always returns the link.
    if (!created.link) throw new Error("The setup link was not returned.");
    return { tenantId, userId: created.userId, link: created.link };
  });
}

export function parseEmailArguments(argv: string[]): EmailOperation {
  const usage = "Usage: auth:email --tenant-id ID --user-id ID --version N --email CURRENT " +
    "(--verified-email ADDRESS --confirm identity-and-mailbox | --confirm release-removed | --verified-email ADDRESS --confirm reclaim-released)";
  const values = parseFlags(argv, ["--tenant-id", "--user-id", "--version", "--email", "--verified-email", "--confirm"], usage);
  const tenantId = values.get("--tenant-id")?.trim();
  const userId = values.get("--user-id")?.trim();
  const currentEmail = values.get("--email")?.trim();
  const version = values.get("--version") ?? "";
  if (!tenantId || !userId || !currentEmail || !/^\d+$/.test(version) || !Number.isSafeInteger(Number(version))) throw new CommandInputError(usage);
  const base = { tenantId, userId, currentEmail, expectedVersion: Number(version) };
  const verifiedEmail = values.get("--verified-email")?.trim();
  if (values.get("--confirm") === "reclaim-released" && currentEmail === "released" && verifiedEmail) {
    return { ...base, action: "reclaim", verifiedEmail };
  }
  if (values.get("--confirm") === "identity-and-mailbox" && verifiedEmail) return { ...base, action: "verify", verifiedEmail };
  if (values.get("--confirm") === "release-removed" && !values.has("--verified-email")) return { ...base, action: "release" };
  throw new CommandInputError(usage);
}
