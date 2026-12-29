import { loadConfig } from "../config.js";
import { createPrivilegedDatabase } from "../lib/db.js";
import { bootstrapLocalTenant, parseBootstrapArguments } from "./local-auth-commands-lib.js";

// Creates a subsequent tenant and its first owner, and prints the setup link.
// pnpm --filter @cogniplane/backend auth:create-organization --tenant-name "Acme" --owner-email ceo@acme.test

async function run(): Promise<void> {
  const args = parseBootstrapArguments(process.argv.slice(2), "auth:create-organization");
  const databaseUrl = process.env.MIGRATION_DATABASE_URL;
  if (!databaseUrl) throw new Error("MIGRATION_DATABASE_URL is required; auth:create-organization cannot run as app_user.");
  const config = loadConfig(process.env, undefined, { skipRuntimeChecks: true });
  if (config.AUTH_MODE !== "jwt") {
    throw new Error("Sign-in is not enabled: set AUTH_MODE=jwt.");
  }

  const db = createPrivilegedDatabase(databaseUrl);
  try {
    if (!process.stdout.isTTY) throw new Error("Use a private terminal to receive the owner setup link.");
    const result = await bootstrapLocalTenant(db, config.API_ORIGIN, args, { subsequent: true });
    console.log(JSON.stringify({
      tenantId: result.tenantId,
      ownerUserId: result.userId,
      setupLink: result.link.url,
      expiresAt: result.link.expiresAt
    }, null, 2));
  } finally {
    await db.end();
  }
}

await run();
