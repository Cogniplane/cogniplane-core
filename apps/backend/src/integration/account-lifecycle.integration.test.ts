import { randomUUID } from "node:crypto";
import { describe, expect, test, vi } from "vitest";
import { decrypt } from "../lib/crypto-utils.js";
import { withTenantScope } from "../lib/db.js";
import { PasswordHasher } from "../lib/password-hash.js";
import { applyOperatorEmail } from "../scripts/account-email.js";
import { bootstrapLocalTenant, operatorAccountService } from "../scripts/local-auth-commands-lib.js";
import { LocalAccountService, markLocalIdentityRemoved } from "../services/auth/local-account-service.js";
import { LocalMfaService } from "../services/auth/local-mfa-service.js";
import { withSecurityChange } from "../services/auth/security-change.js";
import { MailOutbox } from "../services/mail/mail-outbox.js";
import { PrivilegedAuthStateLookup } from "../services/tenant-member-store.js";
import { IGNORE_SECURITY_CHANGE } from "../test-helpers/security-change.js";
import { adminDatabaseUrl, appPool, maintenancePool, superuserPool } from "./support/database.js";
import { seedSession } from "./support/fixtures.js";
import { withStagedDatabase } from "./support/staged-migrations.js";

const meta = { ipAddress: null, userAgent: null };
const origin = "https://app.example.test";
const password = "several bright balloons drift away";
const secret = "integration-test-mail-secret-long-enough";
const mail = new MailOutbox({ secret });
const address = () => `${randomUUID()}@example.test`;
const token = (url: string) => url.split("#token=")[1]!;

function service(notices?: MailOutbox, hasher = new PasswordHasher(2)) {
  return new LocalAccountService({
    db: appPool(), lookupDb: maintenancePool(), frontendOrigin: origin, notices, hasher,
    afterSecurityChange: IGNORE_SECURITY_CHANGE
  });
}

async function tenant() {
  const email = address();
  const boot = await bootstrapLocalTenant(superuserPool(), origin, { tenantName: "Accounts", ownerName: null, ownerEmail: email });
  await service().redeemLink("account_setup", token(boot.link.url), password, meta);
  return { tenantId: boot.tenantId, userId: boot.userId, email };
}

function create(owner: { tenantId: string; userId: string }, email: string) {
  return service().createMember({
    tenantId: owner.tenantId, actorUserId: owner.userId, actorVersion: 1, email, role: "member", displayName: null, meta
  });
}

describe.skipIf(!adminDatabaseUrl())("account lifecycle", () => {
  test("118 upgrades in place with the old password, version, recovery state and membership", async () => {
    await withStagedDatabase(async ({ db, migrate }) => {
      await migrate((name) => parseInt(name, 10) <= 118);
      const hasher = new PasswordHasher(1);
      await db.query("INSERT INTO tenants (tenant_id, tenant_name, slug) VALUES ('t', 'Before', 'before')");
      await db.query("INSERT INTO users (user_id, email) VALUES ('u', 'Old@Example.test'), ('r', 'removed@example.test')");
      await db.query(`INSERT INTO local_identities (tenant_id, user_id, status, security_version, mfa_enrollment_required)
        VALUES ('t','u','active',19,true), ('t','r','removed',7,false)`);
      await db.query("INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES ('t','u','owner')");
      await db.query("INSERT INTO local_passwords (tenant_id,user_id,password_hash) VALUES ('t','u',$1)", [await hasher.hash(password)]);
      await db.query(`INSERT INTO auth_action_tokens (token_hash,tenant_id,user_id,purpose,security_version,expires_at)
        VALUES ('mailed','t','u','password_reset',19,now() + interval '1 hour'),
               ('manual','t','u','password_reset',19,now() + interval '1 hour')`);
      await db.query(`INSERT INTO email_outbox (tenant_id,email_id,user_id,kind,status,token_hash,expires_at)
        VALUES ('t','e','u','password_reset_link','sent','mailed',now() + interval '1 hour')`);
      await migrate((name) => parseInt(name, 10) === 119);
      expect((await db.query("SELECT token_hash FROM auth_action_tokens WHERE used_at IS NULL")).rows).toEqual([{ token_hash: "manual" }]);
      // Exercise the current sign-in service against the fully upgraded schema.
      await migrate((name) => parseInt(name, 10) > 119);
      const accounts = new LocalAccountService({ db, lookupDb: db, hasher, frontendOrigin: origin, afterSecurityChange: IGNORE_SECURITY_CHANGE });
      expect(await accounts.signInWithPassword(" old@example.test ", password, meta)).toMatchObject({
        userId: "u", role: "owner", tenantId: "t", securityVersion: 19
      });
      expect((await db.query("SELECT mfa_enrollment_required FROM accounts WHERE user_id = 'u'")).rows[0].mfa_enrollment_required).toBe(true);
      expect((await db.query("SELECT email_key, proof FROM account_email_claims ORDER BY user_id")).rows).toEqual([
        { email_key: "removed@example.test", proof: "unverified" }, { email_key: "old@example.test", proof: "unverified" }
      ]);
      expect((await db.query("SELECT * FROM installation_assignments")).rows).toEqual([]);
    });
  });

  test("only an active account can edit its own profile in its home tenant", async () => {
    const { tenantId, userId, email } = await tenant();
    const other = await tenant();
    const accounts = service();
    expect(await accounts.profile(tenantId, userId, 1)).toEqual({ displayName: null, email, mailboxVerified: false });
    await expect(accounts.profile(other.tenantId, userId, 1)).rejects.toMatchObject({ code: "session_changed" });
    await expect(accounts.updateDisplayName(other.tenantId, userId, 1, "Wrong", meta)).rejects.toMatchObject({ code: "session_changed" });
    await expect(accounts.updateDisplayName(tenantId, userId, 0, "Stale", meta)).rejects.toMatchObject({ code: "session_changed" });
    await expect(appPool().query("UPDATE users SET display_name = 'Wrong' WHERE user_id = $1", [userId]))
      .rejects.toMatchObject({ code: "42501" });
    await expect(maintenancePool().query("SELECT public.set_account_display_name($1,1,'Wrong')", [userId]))
      .rejects.toMatchObject({ code: "42501" });
    await withTenantScope(appPool(), other.tenantId, async client => {
      expect((await client.query("SELECT public.set_account_display_name($1,1,'Wrong') AS ok", [userId])).rows[0].ok).toBe(false);
    });
    const updated = await accounts.updateDisplayName(tenantId, userId, 1, "Renée", meta);
    expect(updated).toEqual({ displayName: "Renée", email, mailboxVerified: false });
    expect(await accounts.profile(tenantId, userId, 1)).toEqual(updated);
    expect(await accounts.signInWithPassword(email, password, meta)).toMatchObject({ displayName: "Renée", securityVersion: 1 });
    const db = superuserPool();
    const audit = await db.query("SELECT payload FROM audit_events WHERE user_id = $1 AND event_type = 'auth.profile_updated'", [userId]);
    expect(audit.rows).toEqual([{ payload: {} }]);
    await db.query("UPDATE accounts SET status = 'disabled' WHERE user_id = $1", [userId]);
    await expect(accounts.updateDisplayName(tenantId, userId, 1, "Disabled", meta)).rejects.toMatchObject({ code: "session_changed" });
  });

  test("two organizations compete for one normalized address without adopting the losing account", async () => {
    const a = await tenant();
    const b = await tenant();
    const email = `é-${address()}`;
    const results = await Promise.allSettled([create(a, email), create(b, `  ${email.toUpperCase().normalize("NFD")}  `)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find(r => r.status === "rejected")).toMatchObject({ reason: { code: "email_in_use" } });
    const rows = await superuserPool().query(
      `SELECT c.user_id, c.tenant_id, c.proof, m.role FROM account_email_claims c
       JOIN tenant_memberships m USING (tenant_id,user_id) WHERE c.email_key = $1`, [email]
    );
    expect(rows.rowCount).toBe(1);
    expect(rows.rows[0]).toMatchObject({ proof: "unverified", role: "member" });
    const other = rows.rows[0].tenant_id === a.tenantId ? b : a;
    expect(await new PrivilegedAuthStateLookup(maintenancePool()).getAuthState(other.tenantId, rows.rows[0].user_id)).toBeNull();
  });

  test("manual delivery cannot verify a mailbox. A verified change revokes old links and preserves attribution", async () => {
    const db = superuserPool();
    const owner = await tenant();
    const email = address();
    const member = await create(owner, email);
    const { tenantId } = owner;
    const { userId } = member;
    await service().redeemLink("account_setup", token(member.link!.url), password, meta);
    expect(await service(mail).requestPasswordReset(email, meta)).toBe("no_address");
    await expect(service(mail).resetMemberPassword(tenantId, userId, owner.userId, meta)).rejects.toMatchObject({ code: "email_unverified" });
    expect((await db.query("SELECT 1 FROM email_outbox WHERE user_id = $1", [userId])).rowCount).toBe(0);
    const verify = { tenantId, userId, action: "verify" as const, currentEmail: email, expectedVersion: 1, verifiedEmail: email };
    await expect(applyOperatorEmail(appPool(), verify, IGNORE_SECURITY_CHANGE)).rejects.toMatchObject({ code: "42501" });
    expect(await applyOperatorEmail(db, verify, IGNORE_SECURITY_CHANGE)).toBe(2);
    await expect(applyOperatorEmail(db, verify, IGNORE_SECURITY_CHANGE)).rejects.toMatchObject({ code: "concurrent_change" });
    const reset = await service().resetMemberPassword(tenantId, userId, owner.userId, meta);
    const next = address();
    const change = { ...verify, expectedVersion: 3, verifiedEmail: next };
    await expect(applyOperatorEmail(db, { ...change, verifiedEmail: owner.email }, IGNORE_SECURITY_CHANGE, mail))
      .rejects.toMatchObject({ code: "email_in_use" });
    expect(await applyOperatorEmail(db, change, IGNORE_SECURITY_CHANGE, mail)).toBe(4);
    await expect(service().redeemLink("password_reset", token(reset.link!.url), password, meta)).rejects.toMatchObject({ code: "link_invalid" });
    await expect(service().signInWithPassword(email, password, meta)).rejects.toMatchObject({ code: "invalid_credentials" });
    expect(await service().signInWithPassword(next, password, meta)).toMatchObject({ userId, tenantId, securityVersion: 4 });
    const notice = (await db.query("SELECT message_encrypted FROM email_outbox WHERE user_id = $1 AND kind = 'email_changed'", [userId])).rows[0];
    const message = decrypt(notice.message_encrypted, secret);
    expect(JSON.parse(message).to).toBe(email);
    expect(message).not.toContain(next);
    const audit = await db.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND event_type = 'auth.email_changed'", [tenantId]);
    expect(audit.rows).toHaveLength(1);
    expect(JSON.stringify(audit.rows)).not.toContain("@");
    expect(await service(mail).requestPasswordReset(next, meta)).toBe("sent");
  });

  test("removal retains the address until release. A new holder gets a fresh id and no previous sessions", async () => {
    const db = superuserPool();
    const owner = await tenant();
    const other = await tenant();
    const email = address();
    const { tenantId } = owner;
    const { userId, link } = await create(owner, email);
    await service().redeemLink("account_setup", token(link!.url), password, meta);
    const session = await seedSession(tenantId, userId);
    const release = { tenantId, userId, action: "release" as const, currentEmail: email, expectedVersion: 1 };
    await expect(applyOperatorEmail(db, release, IGNORE_SECURITY_CHANGE)).rejects.toMatchObject({ code: "account_state_conflict" });
    await withSecurityChange(appPool(), tenantId, IGNORE_SECURITY_CHANGE, async (client, change) => {
      await markLocalIdentityRemoved(change, userId);
      await client.query("DELETE FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2", [tenantId, userId]);
    });
    await expect(create(other, email)).rejects.toMatchObject({ code: "email_in_use" });
    await applyOperatorEmail(db, { ...release, expectedVersion: 2 }, IGNORE_SECURITY_CHANGE);
    const replacement = await create(other, email);
    expect(replacement.userId).not.toBe(userId);
    expect((await db.query("SELECT user_id FROM sessions WHERE session_id = $1", [session])).rows).toEqual([{ user_id: userId }]);
    expect((await db.query("SELECT email FROM users WHERE user_id = $1", [userId])).rows).toEqual([{ email: null }]);
    expect(await withTenantScope(appPool(), other.tenantId, async client =>
      (await client.query("SELECT 1 FROM sessions WHERE session_id = $1", [session])).rowCount)).toBe(0);
    const verifiedEmail = address();
    expect(await applyOperatorEmail(db, { action: "reclaim", tenantId, userId, expectedVersion: 3,
      currentEmail: "released", verifiedEmail }, IGNORE_SECURITY_CHANGE)).toBe(4);
    expect((await db.query("SELECT email_key, proof FROM account_email_claims WHERE user_id=$1", [userId])).rows)
      .toEqual([{ email_key: verifiedEmail, proof: "mailbox_verified" }]);
    expect((await db.query("SELECT status FROM accounts WHERE user_id=$1", [userId])).rows[0].status).toBe("removed");
  });

  test("platform assignment grants no tenant access. Runtime roles cannot provision or read it", async () => {
    const owner = await tenant();
    const other = await tenant();
    const db = superuserPool();
    await db.query("INSERT INTO installation_assignments (account_id,role) VALUES ($1,'platform_admin')", [owner.userId]);
    for (const pool of [appPool(), maintenancePool()]) {
      await expect(pool.query("SELECT * FROM installation_assignments")).rejects.toMatchObject({ code: "42501" });
      await expect(pool.query("INSERT INTO installation_assignments (account_id,role) VALUES ($1,'platform_admin')", [other.userId]))
        .rejects.toMatchObject({ code: "42501" });
    }
    for (const organization of [owner, other]) {
      const visible = await withTenantScope(appPool(), organization.tenantId, async client =>
        (await client.query("SELECT public.has_platform_assignment($1) AS present", [owner.userId])).rows[0].present);
      expect(visible).toBe(organization === owner);
    }
    const lookup = new PrivilegedAuthStateLookup(maintenancePool());
    expect(await lookup.getAuthState(other.tenantId, owner.userId)).toBeNull();
    await db.query("DELETE FROM tenant_memberships WHERE user_id = $1", [owner.userId]);
    expect(await lookup.getAuthState(owner.tenantId, owner.userId)).toBeNull();
  });

  test("operator recovery requires new enrollment and sends a notice only to a verified mailbox", async () => {
    const db = superuserPool();
    const { tenantId, userId, email } = await tenant();
    await applyOperatorEmail(db, { tenantId, userId, currentEmail: email, expectedVersion: 1, action: "verify", verifiedEmail: email }, IGNORE_SECURITY_CHANGE);
    expect(await service(mail).requestPasswordReset(email, meta)).toBe("no_address");
    const recovered = await operatorAccountService(db, origin, null, mail).recoverOwner(tenantId, email);
    await service().redeemLink("account_setup", token(recovered.link.url), password, meta);
    const mfa = new LocalMfaService({ afterSecurityChange: IGNORE_SECURITY_CHANGE, db: appPool(), secret, issuer: "Test" });
    expect(await mfa.factorState(tenantId, userId)).toMatchObject({ mfaRequired: true });
    expect((await db.query("SELECT kind FROM email_outbox WHERE user_id = $1", [userId])).rows).toEqual([{ kind: "owner_recovered" }]);
  });

  test("a security change during password verification refuses the stale login", async () => {
    const { tenantId, userId, email } = await tenant();
    const hasher = new PasswordHasher(1);
    const verify = hasher.verify.bind(hasher);
    vi.spyOn(hasher, "verify").mockImplementation(async (hash, input) => {
      const result = await verify(hash, input);
      await service().revokeSessions(tenantId, userId, userId, meta);
      return result;
    });
    await expect(service(undefined, hasher).signInWithPassword(email, password, meta)).rejects.toMatchObject({ code: "invalid_credentials" });
  });
});
