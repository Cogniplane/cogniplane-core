import { parseArgs } from "node:util";
import { isMailEnabled, loadConfig } from "../config.js";
import { createPrivilegedDatabase } from "../lib/db.js";
import { MailOutbox } from "../services/mail/mail-outbox.js";
import { attestReturn } from "./attest-return.js";

const { values } = parseArgs({ options: {
  "tenant-id": { type: "string" }, "user-id": { type: "string" }, email: { type: "string" },
  invitation: { type: "string" }, revision: { type: "string" }, confirm: { type: "string" }
} });
const { "tenant-id": tenantId, "user-id": userId, email, invitation: invitationId, confirm } = values;
const revision = Number(values.revision);
if (!tenantId || !userId || !email || !invitationId || !Number.isSafeInteger(revision) || revision < 1 ||
    confirm !== "same-person") {
  throw new Error("Usage: auth:return --tenant-id ID --user-id ID --email ADDRESS --invitation ID --revision N --confirm same-person");
}
const url = process.env.MIGRATION_DATABASE_URL;
if (!url || !process.stdout.isTTY) throw new Error("Use a private terminal with MIGRATION_DATABASE_URL.");
const config = loadConfig(process.env, undefined, { skipRuntimeChecks: true });
if (config.AUTH_MODE !== "jwt") throw new Error("Sign-in is not enabled.");
const db = createPrivilegedDatabase(url);
try {
  const link = await attestReturn(db, { tenantId,userId,email,invitationId,revision,origin: config.API_ORIGIN },
    isMailEnabled(config) ? new MailOutbox({ secret: config.DATA_ENCRYPTION_SECRET }) : undefined);
  console.log(link ?? "Return invitation queued.");
} catch {
  console.error("Could not issue the link. Check the account, invitation revision and operator connection.");
  process.exitCode = 1;
} finally {
  await db.end();
}
