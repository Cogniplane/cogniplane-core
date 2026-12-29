import pg from "pg";
import { describe, expect, test } from "vitest";
import { InstallationClaimSchema, InstallationEnrollSchema } from "@cogniplane/shared-types";
import { withTenantScope } from "../lib/db.js";
import { PasswordHasher } from "../lib/password-hash.js";
import { hashRecoveryCode } from "../lib/recovery-codes.js";
import { base32Decode, totpCode, totpStep } from "../lib/totp.js";
import { rotateInstallationCode } from "../scripts/installation-code.js";
import { bootstrapLocalTenant } from "../scripts/local-auth-commands-lib.js";
import { ensureAppUserRole } from "../scripts/migrate-lib.js";
import { installationOpen, InstallationSetup } from "../services/auth/installation-setup.js";
import { hashActionToken, LocalAccountService } from "../services/auth/local-account-service.js";
import { LocalMfaService } from "../services/auth/local-mfa-service.js";
import { LocalPasskeyService } from "../services/auth/local-passkey-service.js";
import { IGNORE_SECURITY_CHANGE } from "../test-helpers/security-change.js";
import { SoftAuthenticator } from "../test-helpers/soft-authenticator.js";
import { APP_USER_PASSWORD, adminDatabaseUrl } from "./support/database.js";
import { withStagedDatabase } from "./support/staged-migrations.js";

const secret = "test-secret-for-installation-setup-only";
const site = { origin: "https://app.example.test", rpId: "app.example.test", rpName: "Test" };
const account = {
  mode: "organization", tenantName: "Acme", ownerName: "Alex", ownerEmail: "alex@example.test",
  password: "a distant field of wildflowers", method: "totp"
} as const;
const meta = { ipAddress: null, userAgent: null };
const hasher = new PasswordHasher(2);

function fresh(check: (db: pg.Pool, app: pg.Pool, setup: InstallationSetup) => Promise<void>) {
  return withStagedDatabase(async ({ db, migrate }) => {
    await migrate(() => true);
    const database = (await db.query("SELECT current_database() AS name")).rows[0].name;
    const role = database.replace("cogniplane_it_", "cogniplane_it_role_");
    const client = await db.connect();
    try {
      await ensureAppUserRole(client, APP_USER_PASSWORD, role);
    } finally {
      client.release();
    }
    const url = new URL(adminDatabaseUrl()!);
    url.username = role;
    url.password = APP_USER_PASSWORD;
    url.pathname = "/" + database;
    const app = new pg.Pool({ connectionString: url.toString() });
    try {
      await check(db, app, new InstallationSetup({ db: app, secret, hasher, site }));
    } finally {
      await app.end();
    }
  });
}

async function enroll(setup: InstallationSetup, setupSecret: string, ownerEmail: string) {
  const pending = await setup.start({ ...account, ownerEmail, setupSecret });
  if (pending.method !== "totp") throw new Error("Expected TOTP");
  const code = totpCode(base32Decode(pending.secret), totpStep(Date.now()));
  return setup.enroll({ method: "totp", enrollmentToken: pending.enrollmentToken, code });
}

describe.skipIf(!adminDatabaseUrl())("first installation", () => {
  test("the CLI and browser race. Only the winner can sign in or use its codes", () => fresh(async (db, app, setup) => {
    expect(await installationOpen(app)).toBe(true);
    await expect(rotateInstallationCode(app)).rejects.toMatchObject({ code: "42501" });
    await expect(app.query("SELECT * FROM installation_setup")).rejects.toMatchObject({ code: "42501" });
    await expect(bootstrapLocalTenant(db, site.origin, account, { subsequent: true })).rejects.toThrow("Complete first setup");
    const code = await rotateInstallationCode(db);
    const cli = new InstallationSetup({ db: app, hasher, secret });
    const first = await enroll(setup, code, account.ownerEmail);
    const second = await enroll(cli, code, "other@example.test");
    expect((await db.query("SELECT * FROM accounts")).rowCount).toBe(0);
    expect(InstallationClaimSchema.safeParse({ claimToken: first.claimToken, codesSaved: false }).success).toBe(false);
    const results = await Promise.allSettled([
      setup.claim(first.claimToken, "browser", meta), cli.claim(second.claimToken, "cli", meta)
    ]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find(r => r.status === "rejected")).toMatchObject({ reason: { code: "setup_closed" } });
    const row = (await db.query(`SELECT u.user_id, u.email, m.role, a.setup_mode, a.status, t.mfa_policy,
      i.role AS assignment, c.proof FROM users u JOIN accounts a USING (user_id)
      JOIN tenants t USING (tenant_id) JOIN tenant_memberships m USING (tenant_id,user_id)
      JOIN installation_assignments i ON i.account_id = u.user_id JOIN account_email_claims c USING (tenant_id,user_id)`)).rows;
    expect(row).toHaveLength(1);
    expect(row[0]).toMatchObject({ role: "owner", status: "active", mfa_policy: "required_for_admins",
      setup_mode: "organization", assignment: "platform_admin", proof: "operator_attested" });
    const winner = results[0].status === "fulfilled" ? first : second;
    expect((await db.query("SELECT code_hash FROM user_recovery_codes")).rows.map(r => r.code_hash).sort())
      .toEqual(winner.recoveryCodes.map(c => hashRecoveryCode(c, secret)).sort());
    const accounts = new LocalAccountService({ db: app, lookupDb: db, hasher, frontendOrigin: site.origin, afterSecurityChange: IGNORE_SECURITY_CHANGE });
    const identity = await accounts.signInWithPassword(row[0].email, account.password, meta);
    expect(identity.userId).toBe(row[0].user_id);
    await db.query("UPDATE tenants SET mfa_policy = 'optional' WHERE tenant_id = $1", [identity.tenantId]);
    const mfa = new LocalMfaService({ db: app, issuer: "Test", secret, afterSecurityChange: IGNORE_SECURITY_CHANGE });
    expect(await mfa.factorState(identity.tenantId, identity.userId)).toMatchObject({ mfaRequired: true, totpEnabled: true });
    const loser = winner === first ? second : first;
    const checkCode = (code: string) => mfa.checkRecoveryCode(identity.tenantId, identity.userId, code, identity.securityVersion);
    await expect(checkCode(loser.recoveryCodes[0]!)).rejects.toMatchObject({ code: "invalid_code" });
    await expect(checkCode(winner.recoveryCodes[0]!)).resolves.toMatchObject({ identity });
    await expect(mfa.removeOwnTotp(identity.tenantId, identity.userId, identity.securityVersion, meta))
      .rejects.toMatchObject({ code: "mfa_required" });
    const audit = (await db.query("SELECT payload FROM audit_events WHERE event_type = 'auth.installation_claimed'")).rows;
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain(code);
    expect(await installationOpen(app)).toBe(false);
    await expect(setup.claim(winner.claimToken, "browser", meta)).rejects.toMatchObject({ code: "setup_closed" });
    await expect(rotateInstallationCode(db)).rejects.toMatchObject({ code: "setup_closed" });
    await bootstrapLocalTenant(db, site.origin, { ...account, ownerEmail: "later@example.test" }, { subsequent: true });
    expect((await db.query("SELECT * FROM installation_assignments")).rowCount).toBe(1);
  }));

  test("abandonment, invalid proofs, rotation, expiry and a failed commit leave setup recoverable", () => fresh(async (db, app, setup) => {
    const code = await rotateInstallationCode(db);
    await expect(setup.verify("X".repeat(43))).rejects.toMatchObject({ code: "setup_invalid" });
    const pending = await setup.start({ ...account, setupSecret: code });
    await expect(setup.claim(pending.enrollmentToken, "browser", meta)).rejects.toMatchObject({ code: "setup_invalid" });
    await expect(setup.enroll({ method: "totp", enrollmentToken: pending.enrollmentToken, code: "wrong" })).rejects.toMatchObject({ code: "invalid_code" });
    const abandoned = await enroll(setup, code, account.ownerEmail);
    const next = await rotateInstallationCode(db);
    await expect(setup.claim(abandoned.claimToken, "cli", meta)).rejects.toMatchObject({ code: "setup_invalid" });
    await expect(withTenantScope(app, "incomplete", async client => {
      await client.query("SELECT claim_installation($1,'incomplete','owner','Invalid','invalid')", [hashActionToken(next)]);
    })).rejects.toThrow("Incomplete first account");
    await db.query("UPDATE installation_setup SET expires_at = now() - interval '1 minute'");
    await expect(setup.verify(next)).rejects.toMatchObject({ code: "setup_invalid" });
    expect((await db.query("SELECT FROM tenants WHERE tenant_id NOT IN ('system','local-dev-tenant')")).rowCount).toBe(0);
    const final = await enroll(setup, await rotateInstallationCode(db), account.ownerEmail);
    await expect(setup.claim(final.claimToken, "cli", meta)).resolves.toMatchObject({ method: "totp" });
  }));

  test("a user-verified passkey works on the first account and a personal workspace can grow", () => fresh(async (db, app, setup) => {
    const pending = await setup.start({ ...account, mode: "personal", setupSecret: await rotateInstallationCode(db), method: "passkey" });
    if (pending.method !== "passkey") throw new Error("Expected passkey");
    const auth = new SoftAuthenticator(site);
    const options = pending.options as { challenge: string; user: { id: string } };
    const input = (userVerified: boolean) => InstallationEnrollSchema.parse({
      method: "passkey", enrollmentToken: pending.enrollmentToken, credential: auth.register(options, { userVerified })
    });
    await expect(setup.enroll(input(false))).rejects.toMatchObject({ code: "passkey_not_accepted" });
    const proof = await setup.enroll(input(true));
    const { identity } = await setup.claim(proof.claimToken, "browser", meta);
    const passkeys = new LocalPasskeyService({ db: app, lookupDb: db, secret, ...site, afterSecurityChange: IGNORE_SECURITY_CHANGE });
    const { challenge } = await passkeys.authenticationOptions();
    expect(await passkeys.verifyAssertion({ credential: auth.assert(challenge), expectedChallenge: challenge, meta })).toMatchObject(identity);
    expect((await db.query("SELECT setup_mode FROM accounts")).rows).toEqual([{ setup_mode: "personal" }]);
    expect((await db.query("SELECT FROM tenant_memberships")).rowCount).toBe(1);
  }));

  test("upgrading an existing organization closes setup without assigning platform access", async () => {
    await withStagedDatabase(async ({ db, migrate }) => {
      await migrate(file => parseInt(file, 10) < 120);
      await db.query("INSERT INTO tenants (tenant_id,slug,tenant_name) VALUES ('old','old','Existing')");
      await migrate(file => parseInt(file, 10) === 120);
      expect(await installationOpen(db)).toBe(false);
      await expect(rotateInstallationCode(db)).rejects.toMatchObject({ code: "setup_closed" });
      expect((await db.query("SELECT FROM installation_assignments")).rowCount).toBe(0);
    });
  });
});
