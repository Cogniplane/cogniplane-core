import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { InstallationStartSchema } from "@cogniplane/shared-types";

import { loadConfig } from "../config.js";
import { createDatabase } from "../lib/db.js";
import { PasswordHasher } from "../lib/password-hash.js";
import { InstallationSetup, installationOpen } from "../services/auth/installation-setup.js";
import { LocalAccountError } from "../services/auth/local-account-service.js";
import { CommandInputError, parseBootstrapArguments } from "./local-auth-commands-lib.js";

// The same proof and commit as the browser, using only the app role.
// Read credentials without echo. Never pass secrets as command arguments.
async function run() {
  const args = parseBootstrapArguments(process.argv.slice(2));
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new CommandInputError("Use a private terminal for first setup.");
  const config = loadConfig(process.env, undefined, { skipRuntimeChecks: true });
  if (config.AUTH_MODE !== "jwt") throw new CommandInputError("Set AUTH_MODE=jwt before first setup.");
  const db = createDatabase(config);
  const setup = new InstallationSetup({ db, hasher: new PasswordHasher(1), secret: config.DATA_ENCRYPTION_SECRET });
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const reader = createInterface({ input: process.stdin, output: muted, terminal: true, historySize: 0 });
  const ask = async (message: string) => {
    process.stdout.write(message + " ");
    const answer = await reader.question("");
    process.stdout.write("\n");
    return answer;
  };
  try {
    if (!await installationOpen(db)) throw new LocalAccountError("setup_closed");
    const setupSecret = (await ask("Setup code")).trim();
    await setup.verify(setupSecret);
    const mode = (await ask("Workspace type (personal or organization)")).trim();
    const password = await ask("New password (15 to 128 characters)");
    if (password !== await ask("Repeat password")) throw new CommandInputError("The passwords did not match.");
    const input = InstallationStartSchema.safeParse({ ...args, mode, setupSecret, password, method: "totp" });
    if (!input.success) throw new CommandInputError("Check the workspace type and owner details.");
    const challenge = await setup.start(input.data);
    if (challenge.method !== "totp") throw new CommandInputError("Authenticator setup unavailable.");
    process.stdout.write(`Enter this key in your authenticator app\n${challenge.secret}\n`);
    const code = (await ask("Six-digit code")).trim();
    const recovery = await setup.enroll({ method: "totp", enrollmentToken: challenge.enrollmentToken, code });
    process.stdout.write(`Save these recovery codes in a safe place\n${recovery.recoveryCodes.join("\n")}\n`);
    if (await ask("Type SAVED to create the workspace") !== "SAVED") throw new CommandInputError("Setup cancelled.");
    const { identity } = await setup.claim(recovery.claimToken, "cli", { ipAddress: null, userAgent: null });
    process.stdout.write(JSON.stringify({ tenantId: identity.tenantId, ownerUserId: identity.userId }) + "\n");
  } finally {
    reader.close();
    await db.end();
  }
}

await run().catch(error => {
  if (error instanceof CommandInputError) console.error(error.message);
  else if (error instanceof LocalAccountError) console.error(error.code);
  else console.error("Setup stopped. Check your installation settings and retry in a private terminal.");
  process.exitCode = 1;
});
