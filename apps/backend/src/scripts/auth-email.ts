import { isMailEnabled, loadConfig } from "../config.js";
import { createPrivilegedDatabase } from "../lib/db.js";
import { operatorSecurityChange } from "../services/auth/security-change.js";
import { MailOutbox } from "../services/mail/mail-outbox.js";
import { applyOperatorEmail } from "./account-email.js";
import { operatorSandboxes, OPERATOR_LOGGER, parseEmailArguments } from "./local-auth-commands-lib.js";

const args = parseEmailArguments(process.argv.slice(2));
const databaseUrl = process.env.MIGRATION_DATABASE_URL;
if (!databaseUrl) throw new Error("MIGRATION_DATABASE_URL is required for auth:email.");
const config = loadConfig(process.env, undefined, { skipRuntimeChecks: true });
if (config.AUTH_MODE !== "jwt") throw new Error("Sign-in is not enabled. Set AUTH_MODE=jwt.");
const db = createPrivilegedDatabase(databaseUrl);
try {
  const version = await applyOperatorEmail(db, args,
    operatorSecurityChange({ sandboxes: operatorSandboxes(config), logger: OPERATOR_LOGGER }),
    isMailEnabled(config) ? new MailOutbox({ secret: config.DATA_ENCRYPTION_SECRET }) : undefined
  );
  console.log(JSON.stringify({ userId: args.userId, securityVersion: version }));
} finally {
  await db.end();
}
