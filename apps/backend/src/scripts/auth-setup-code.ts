import { createPrivilegedDatabase } from "../lib/db.js";
import { LocalAccountError } from "../services/auth/local-account-service.js";
import { rotateInstallationCode } from "./installation-code.js";

if (!process.stdout.isTTY) throw new Error("Use a private terminal to receive the setup code.");
const url = process.env.MIGRATION_DATABASE_URL;
if (!url) throw new Error("MIGRATION_DATABASE_URL is required for auth:setup-code.");
const db = createPrivilegedDatabase(url);
try {
  const code = await rotateInstallationCode(db);
  process.stdout.write(`Setup code (valid for 30 minutes)\n${code}\n`);
} catch (error) {
  console.error(error instanceof LocalAccountError && error.code === "setup_closed"
    ? "First setup is already closed."
    : "Could not issue a setup code. Check the operator connection and migrations.");
  process.exitCode = 1;
} finally {
  await db.end();
}
