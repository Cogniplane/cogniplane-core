import { MailOutbox } from "../services/mail/mail-outbox.js";
import { isMailEnabled, loadConfig } from "../config.js";
import { createPrivilegedDatabase } from "../lib/db.js";
import { operatorAccountService, operatorSandboxes, parseRecoverOwnerArguments } from "./local-auth-commands-lib.js";

// Gives a local owner who lost the password a new setup link. Every session
// and older link of that account ends; the action is audited. The sandboxes of
// the owner's chats are killed when E2B_API_KEY is set; the log on stderr
// names each one.
// pnpm --filter @cogniplane/backend auth:recover-owner --tenant-id <id> --email <owner email>

async function run(): Promise<void> {
  const args = parseRecoverOwnerArguments(process.argv.slice(2));
  if (!process.stdout.isTTY) throw new Error("Use a private terminal to receive the recovery link.");
  const databaseUrl = process.env.MIGRATION_DATABASE_URL;
  if (!databaseUrl) throw new Error("MIGRATION_DATABASE_URL is required; auth:recover-owner cannot run as app_user.");
  const config = loadConfig(process.env, undefined, { skipRuntimeChecks: true });

  const db = createPrivilegedDatabase(databaseUrl);
  try {
    const notices = isMailEnabled(config) ? new MailOutbox({ secret: config.DATA_ENCRYPTION_SECRET }) : undefined;
    const result = await operatorAccountService(db, config.API_ORIGIN, operatorSandboxes(config), notices)
      .recoverOwner(args.tenantId, args.email);
    console.log(JSON.stringify({ ownerUserId: result.userId, setupLink: result.link.url, expiresAt: result.link.expiresAt }, null, 2));
  } finally {
    await db.end();
  }
}

await run();
