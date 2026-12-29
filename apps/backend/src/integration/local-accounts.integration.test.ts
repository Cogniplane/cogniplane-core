import { IntegrationRegistry } from "../services/integrations/integration-registry.js";
// Local accounts against a real Postgres with the production roles
// (docs/architecture/auth.md): one account
// for each user and email, the account lifecycle through LocalAccountService, the
// serialisation of concurrent changes, the maintenance role's read-only
// access, owner recovery, and tenant deletion.

import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { describe, expect, test } from "vitest";

import { PasswordHasher } from "../lib/password-hash.js";
import {
  hashActionToken,
  LocalAccountError,
  LocalAccountService,
  markLocalIdentityRemoved,
  type RequestMeta
} from "../services/auth/local-account-service.js";
import { Devices } from "../services/auth/devices.js";
import { Invitations } from "../services/auth/invitations.js";
import { LocalMfaService } from "../services/auth/local-mfa-service.js";
import { RefreshTokenRotationService } from "../services/auth/refresh-token-rotation-service.js";
import { type StepUpAction, StepUpStore } from "../services/auth/step-up-store.js";
import { TENANT_MEMBERSHIP_LOCK_SQL } from "../services/member-authority.js";
import { FakeRefreshTokenRedis } from "../test-helpers/fake-refresh-token-redis.js";
import { TenantMemberStore } from "../services/tenant-member-store.js";
import { TenantOrgSettingsStore } from "../services/tenant-org-settings-store.js";
import { TeamStore } from "../services/team-store.js";
import { registerTenantRoutes } from "../routes/tenant.js";
import { ensureDevAccount } from "../services/auth/dev-account.js";
import { registerLocalMemberRoutes } from "../routes/tenant-local-members.js";
import type { LocalAuth } from "../services/auth/local-auth.js";
import { withTenantScope } from "../lib/db.js";
import { bootstrapLocalTenant, operatorAccountService } from "../scripts/local-auth-commands-lib.js";
import { adminDatabaseUrl, appPool, maintenancePool, superuserPool } from "./support/database.js";
import { seedScheduledJob, seedTenant, seedUser } from "./support/fixtures.js";
import { IGNORE_SECURITY_CHANGE } from "../test-helpers/security-change.js";
import { withSecurityChange } from "../services/auth/security-change.js";
import { devDataRoutes } from "../test-helpers/data-routes.js";

const META: RequestMeta = { ipAddress: "203.0.113.9", userAgent: "integration" };
const ORIGIN = "https://app.test";
const PASSWORD = "purple elephants dance quietly";

function accounts() {
  return new LocalAccountService({ afterSecurityChange: IGNORE_SECURITY_CHANGE, db: appPool(), lookupDb: maintenancePool(), hasher: new PasswordHasher(4), frontendOrigin: ORIGIN });
}
const tokenOf = (url: string) => url.split("#token=")[1]!;
const email = () => `${randomUUID()}@example.test`;

async function localTenant() {
  return bootstrapLocalTenant(superuserPool(), ORIGIN, { tenantName: "Local tenant", ownerEmail: email(), ownerName: "Owner" });
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof LocalAccountError) return error.code;
    throw error;
  }
  return "ok";
}

describe.skipIf(!adminDatabaseUrl())("local accounts (migration 071)", () => {
  describe("one account, in one tenant", () => {
    test("two concurrent accounts for one user in other tenants are both refused", async () => {
      const boot = await localTenant();
      const others = [await seedTenant(), await seedTenant()];
      const results = await Promise.allSettled(others.map((tenantId) => superuserPool().query(
        `INSERT INTO accounts (tenant_id, user_id, status) VALUES ($1, $2, 'active')`,
        [tenantId, boot.userId]
      )));
      for (const result of results) {
        expect(result).toMatchObject({
          status: "rejected", reason: { code: "23505", constraint: "accounts_user_id_key" }
        });
      }
    });

    test("a membership needs an account of the same tenant (migration 117)", async () => {
      const boot = await localTenant();
      const other = await seedTenant();
      // An account in another tenant, and a user without an account.
      for (const userId of [boot.userId, await seedUser()]) {
        await expect(superuserPool().query(
          `INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES ($1, $2, 'member')`, [other, userId]
        )).rejects.toMatchObject({ code: "23503", constraint: "tenant_memberships_account_fkey" });
      }
      await expect(superuserPool().query(
        `DELETE FROM accounts WHERE tenant_id = $1 AND user_id = $2`, [boot.tenantId, boot.userId]
      )).rejects.toMatchObject({ code: "23503", constraint: "tenant_memberships_account_fkey" });
    });

    test("the development account has a membership and an active account, and a second start changes nothing", async () => {
      const dev = { tenantId: await seedTenant(), userId: `dev-${randomUUID()}` };
      await ensureDevAccount(appPool(), { ...dev, role: "owner" });
      await ensureDevAccount(appPool(), { ...dev, role: "member" });
      expect(await new TenantMemberStore(appPool()).getAuthState(dev.tenantId, dev.userId))
        .toEqual({ role: "owner", accountStatus: "active", securityVersion: 0 });
      // No password: this account cannot sign in.
      expect((await superuserPool().query(`SELECT 1 FROM local_passwords WHERE user_id = $1`, [dev.userId])).rowCount).toBe(0);
    });

    test("emails that differ only in case or spaces are one identity", async () => {
      const address = email();
      await superuserPool().query(`INSERT INTO users (user_id, email) VALUES ($1, $2)`, [randomUUID(), address]);
      await expect(superuserPool().query(
        `INSERT INTO users (user_id, email) VALUES ($1, $2)`, [randomUUID(), ` ${address.toUpperCase()} `]
      )).rejects.toMatchObject({ code: "23505", constraint: "users_email_key_key" });
    });
  });

  describe("lifecycle through LocalAccountService", () => {
    test("bootstrap, setup, sign-in, password change, manager reset, disable, enable", async () => {
      const service = accounts();
      const members = new TenantMemberStore(maintenancePool());
      const boot = await localTenant();

      // An owner who never set a password cannot sign in or act.
      expect(await members.getActiveRole(boot.tenantId, boot.userId)).toBeNull();
      const ownerEmail = (await superuserPool().query(`SELECT email FROM users WHERE user_id = $1`, [boot.userId])).rows[0].email as string;
      expect(await codeOf(service.signInWithPassword(ownerEmail, PASSWORD, META))).toBe("invalid_credentials");

      // Setup: the link works once, sets the password, activates the account.
      const setup = await service.redeemLink("account_setup", tokenOf(boot.link.url), PASSWORD, META);
      expect(setup).toMatchObject({ tenantId: boot.tenantId, userId: boot.userId, role: "owner", securityVersion: 1 });
      expect(await codeOf(service.redeemLink("account_setup", tokenOf(boot.link.url), PASSWORD, META))).toBe("link_invalid");
      expect(await members.getActiveRole(boot.tenantId, boot.userId)).toBe("owner");

      // Sign-in: email case does not matter; a wrong password is the generic error.
      const signedIn = await service.signInWithPassword(ownerEmail.toUpperCase(), PASSWORD, META);
      expect(signedIn.securityVersion).toBe(1);
      expect(await codeOf(service.signInWithPassword(ownerEmail, "wrong passphrase entirely", META))).toBe("invalid_credentials");

      // Password change: new version; the old password stops working.
      const changed = await service.changeOwnPassword(boot.tenantId, boot.userId, PASSWORD, "a different long passphrase", 1, META);
      expect(changed.securityVersion).toBe(2);
      expect(await codeOf(service.signInWithPassword(ownerEmail, PASSWORD, META))).toBe("invalid_credentials");

      // A member, created by the owner, then reset by the owner.
      const created = await service.createMember({ tenantId: boot.tenantId, email: email(), displayName: "Member", role: "member", actorUserId: boot.userId, meta: META });
      await service.redeemLink("account_setup", tokenOf(created.link!.url), PASSWORD, META);
      const reset = await service.resetMemberPassword(boot.tenantId, created.userId, boot.userId, META);
      expect(reset.link!.purpose).toBe("password_reset");
      // A reset link changes the password only; the old one stays until then.
      const afterReset = await service.redeemLink("password_reset", tokenOf(reset.link!.url), "the brand new passphrase", META);
      expect(afterReset.securityVersion).toBe(3);

      // Disable: no sign-in, no runtime admission, jobs suspended.
      await seedScheduledJob({ tenantId: boot.tenantId, userId: created.userId });
      expect((await superuserPool().query(
        `SELECT 1 FROM scheduled_jobs WHERE tenant_id = $1 AND user_id = $2 AND enabled`, [boot.tenantId, created.userId]
      )).rowCount).toBe(1);
      await service.disableMember(boot.tenantId, created.userId, boot.userId, META);
      expect(await members.getActiveRole(boot.tenantId, created.userId)).toBeNull();
      const memberEmail = (await superuserPool().query(`SELECT email FROM users WHERE user_id = $1`, [created.userId])).rows[0].email as string;
      expect(await codeOf(service.signInWithPassword(memberEmail, "the brand new passphrase", META))).toBe("invalid_credentials");
      const enabledJobs = await superuserPool().query(
        `SELECT 1 FROM scheduled_jobs WHERE tenant_id = $1 AND user_id = $2 AND enabled`,
        [boot.tenantId, created.userId]
      );
      expect(enabledJobs.rowCount).toBe(0);

      // Enable: active again, with the same password.
      expect(await service.enableMember(boot.tenantId, created.userId, boot.userId, META)).toBe("active");
      expect((await service.signInWithPassword(memberEmail, "the brand new passphrase", META)).userId).toBe(created.userId);

      // The audit trail names every step, with no secret in a payload.
      const audit = await superuserPool().query(
        `SELECT event_type, payload::text AS payload FROM audit_events WHERE tenant_id = $1 ORDER BY id`,
        [boot.tenantId]
      );
      const types = audit.rows.map((row) => row.event_type);
      for (const type of [
        "tenant.member.created", "auth.account_setup_completed", "auth.login_succeeded", "auth.login_failed",
        "auth.password_changed", "tenant.member.password_reset", "auth.password_reset_completed",
        "tenant.member.disabled", "tenant.member.enabled"
      ]) {
        expect(types).toContain(type);
      }
      for (const row of audit.rows) {
        expect(row.payload).not.toMatch(/passphrase|argon2|token/i);
      }
    });

    test("an email that any user holds is refused, also for a user without an account", async () => {
      const service = accounts();
      const boot = await localTenant();
      await service.redeemLink("account_setup", tokenOf(boot.link.url), PASSWORD, META);
      const existingUser = await seedUser();
      const taken = (await superuserPool().query(`SELECT email FROM users WHERE user_id = $1`, [existingUser])).rows[0].email as string;
      expect(await codeOf(service.createMember({ tenantId: boot.tenantId, email: taken.toUpperCase(), displayName: null, role: "member", actorUserId: boot.userId, meta: META })))
        .toBe("email_in_use");
    });
  });

  describe("serialisation of concurrent changes", () => {
    test("two links for one account: only one redemption succeeds", async () => {
      const service = accounts();
      const boot = await localTenant();
      await service.redeemLink("account_setup", tokenOf(boot.link.url), PASSWORD, META);
      const created = await service.createMember({ tenantId: boot.tenantId, email: email(), displayName: null, role: "member", actorUserId: boot.userId, meta: META });
      await service.redeemLink("account_setup", tokenOf(created.link!.url), PASSWORD, META);

      // Two reset links at the same version, as if two managers clicked at once
      // and both inserts landed before either bump (seeded directly).
      const version = (await superuserPool().query(
        `SELECT security_version FROM accounts WHERE user_id = $1`, [created.userId]
      )).rows[0].security_version as number;
      const raw = [randomUUID().replace(/-/g, "") + "abcdefghijk", randomUUID().replace(/-/g, "") + "lmnopqrstuv"];
      for (const token of raw) {
        await superuserPool().query(
          `INSERT INTO auth_action_tokens (token_hash, tenant_id, user_id, purpose, security_version, expires_at)
           VALUES ($1, $2, $3, 'password_reset', $4, now() + interval '1 hour')`,
          [hashActionToken(token), boot.tenantId, created.userId, version]
        );
      }
      const outcomes = await Promise.all(raw.map((token) => codeOf(service.redeemLink("password_reset", token, `${token} passphrase`, META))));
      expect(outcomes.sort()).toEqual(["link_invalid", "ok"]);
    });

    // Disable and redemption run at the same time. Whatever order the
    // identity lock gives them, the account must end disabled: a redemption
    // that completes first is followed by the disable, and one that waits
    // finds a newer version and fails.
    test("a reset racing a disable never leaves the account active", async () => {
      const service = accounts();
      const boot = await localTenant();
      await service.redeemLink("account_setup", tokenOf(boot.link.url), PASSWORD, META);
      for (let round = 0; round < 5; round += 1) {
        const created = await service.createMember({ tenantId: boot.tenantId, email: email(), displayName: null, role: "member", actorUserId: boot.userId, meta: META });
        await service.redeemLink("account_setup", tokenOf(created.link!.url), PASSWORD, META);
        const reset = await service.resetMemberPassword(boot.tenantId, created.userId, boot.userId, META);

        const [redeemed] = await Promise.all([
          codeOf(service.redeemLink("password_reset", tokenOf(reset.link!.url), "another long passphrase", META)),
          service.disableMember(boot.tenantId, created.userId, boot.userId, META)
        ]);

        expect(["ok", "link_invalid"]).toContain(redeemed);
        const status = (await superuserPool().query(`SELECT status FROM accounts WHERE user_id = $1`, [created.userId])).rows[0].status;
        expect(status).toBe("disabled");
      }
    });
  });

  describe("manager rights under the identity lock", () => {
    async function ownerAndAdmin() {
      const service = accounts();
      const boot = await localTenant();
      await service.redeemLink("account_setup", tokenOf(boot.link.url), PASSWORD, META);
      const admin = await service.createMember({ tenantId: boot.tenantId, email: email(), displayName: null, role: "admin", actorUserId: boot.userId, meta: META });
      await service.redeemLink("account_setup", tokenOf(admin.link!.url), PASSWORD, META);
      const member = await service.createMember({ tenantId: boot.tenantId, email: email(), displayName: null, role: "member", actorUserId: boot.userId, meta: META });
      await service.redeemLink("account_setup", tokenOf(member.link!.url), PASSWORD, META);
      return { service, boot, adminId: admin.userId, memberId: member.userId };
    }

    type Actor = { userId: string; tenantId: string; role: "owner" | "admin" };

    /**
     * A live session of the actor, at the actor's current security
     * version. The step-up store and the refresh families are the real
     * classes on a fake Redis; `stepUp` makes a token for one action, as
     * POST /auth/step-up does after the proof.
     */
    async function localSession(actor: Actor) {
      const securityVersion = (await superuserPool().query(
        `SELECT security_version FROM accounts WHERE user_id = $1`, [actor.userId]
      )).rows[0].security_version as number;
      const redis = new FakeRefreshTokenRedis();
      const refreshTokens = new RefreshTokenRotationService(redis, 60);
      await refreshTokens.issue({ jti: "jti-1", familyId: "family-1" });
      const store = new StepUpStore(redis);
      const mfa = new LocalMfaService({ afterSecurityChange: IGNORE_SECURITY_CHANGE, db: appPool(), secret: "local-accounts-integration-secret-32-chars", issuer: "Cogniplane" });
      const stepUp = async (action: StepUpAction) => ({
        "x-step-up": (await store.create(
          { userId: actor.userId, tenantId: actor.tenantId, familyId: "family-1", securityVersion, action }, ["otp"]
        )).token
      });
      const app = Fastify();
      app.addHook("preHandler", async (request) => {
        request.auth = {
          userId: actor.userId, tenantId: actor.tenantId, role: actor.role, isAdmin: true,
          session: { familyId: "family-1", securityVersion }
        };
      });
      return { app, stepUp, stepUpServices: { stepUp: store, refreshTokens, mfa } };
    }

    async function roleRouteAs(actor: Actor) {
      const { app, stepUp, stepUpServices } = await localSession(actor);
      await registerTenantRoutes(app, { integrationDescriptors: new IntegrationRegistry(), dataRoutes: devDataRoutes(), afterSecurityChange: IGNORE_SECURITY_CHANGE,
        db: appPool(),
        teams: new TeamStore(appPool()),
        tenantOrgSettings: new TenantOrgSettingsStore(appPool(), "local-accounts-integration-secret-32-chars"),
        localAuth: { accounts: accounts(), ...stepUpServices } as unknown as LocalAuth
      });
      await app.ready();
      return { app, stepUp };
    }

    async function memberRouteAs(service: LocalAccountService, actor: Actor) {
      const { app, stepUp, stepUpServices } = await localSession(actor);
      const invitations = new Invitations({ db: appPool(), lookupDb: maintenancePool(), origin: "https://app.example.test", mail: null });
      await registerLocalMemberRoutes(app, { localAuth: { accounts: service, invitations, ...stepUpServices } as unknown as LocalAuth });
      await app.ready();
      return { app, stepUp };
    }

    async function roleOf(userId: string): Promise<string> {
      return (await superuserPool().query(`SELECT role FROM tenant_memberships WHERE user_id = $1`, [userId])).rows[0].role;
    }

    async function userCount(address: string): Promise<number> {
      const result = await superuserPool().query(`SELECT count(*)::int AS n FROM users WHERE email_key = lower($1)`, [address]);
      return result.rows[0].n as number;
    }

    // Nobody in the tenant can reset an owner that is not set up, resend a link
    // to it, enable it, demote it, or remove it. When its setup link expires,
    // only the operator can recover it.
    test("the service refuses to create an owner for a manager, and writes nothing", async () => {
      const { service, boot, adminId } = await ownerAndAdmin();
      const address = email();
      expect(await codeOf(service.createMember({ tenantId: boot.tenantId, email: address, displayName: null, role: "owner", actorUserId: boot.userId, meta: META })))
        .toBe("account_not_active");
      // The rights check comes first: an admin gets the rights refusal.
      expect(await codeOf(service.createMember({ tenantId: boot.tenantId, email: address, displayName: null, role: "owner", actorUserId: adminId, meta: META })))
        .toBe("only_owner_can_assign_owner");
      expect(await userCount(address)).toBe(0);
    });

    test("bulk invitations deduplicate addresses and keep existing accounts intact",async()=>{
      const {service,boot}=await ownerAndAdmin();
      const {app,stepUp}=await memberRouteAs(service,{userId:boot.userId,tenantId:boot.tenantId,role:"owner"});
      try{
        const address=email();
        const payload={emails:[address,address.toUpperCase(),email()]};
        const response=await app.inject({method:"POST",url:"/tenant/members/bulk",payload,headers:await stepUp("member.bulk_invite")});
        expect(response.json()).toHaveLength(2);
        expect(response.json()[0]).toMatchObject({status:"manual",email:address});
        expect(await userCount(address)).toBe(0);
      }finally{await app.close()}
    });
    test("optional codes require a verified address and bind to the account version",async()=>{
      const {boot,memberId}=await ownerAndAdmin();
      const tenantId=boot.tenantId;
      const row=(await superuserPool().query("SELECT email,security_version FROM accounts JOIN users USING(user_id) WHERE user_id=$1",[memberId])).rows[0];
      const actor={tenantId,userId:memberId,email:row.email,role:"member" as const,displayName:null,familyId:"current",securityVersion:row.security_version};
      let code="";
      const service=new Devices(appPool(),{isActive:async()=>true,revoke:async()=>{}},{queueLoginCode:async(_db,_t,_u,_to,c)=>{code=c}},"test");
      await expect(service.change(actor,{enabled:true})).rejects.toThrow();
      await superuserPool().query("UPDATE account_email_claims SET proof='mailbox_verified',proved_at=now() WHERE user_id=$1",[memberId]);
      await service.change(actor,{enabled:true});
      const proof=await service.challenge(actor);
      expect(code).toMatch(/^[0-9]{6}$/);
      const flow={...actor,...proof,purpose:"email" as const,createdAtMs:Date.now(),amr:[]};
      await expect(service.verify(flow,"000000")).rejects.toMatchObject({code:"invalid_code"});
      await expect(service.verify({...flow,securityVersion:-1},code)).rejects.toThrow();
      expect((await service.verify(flow,code)).userId).toBe(memberId);
    });
    test("device history reconciles live families, rejects cross-account revocation and ends a single family",async()=>{
      const {boot,memberId}=await ownerAndAdmin();
      const tenantId=boot.tenantId;
      const redis=new FakeRefreshTokenRedis();
      const families=new RefreshTokenRotationService(redis,3600);
      const service=new Devices(appPool(),families,null,"unused");
      const identity=async(userId:string)=>({tenantId,userId,familyId:"current",securityVersion:(await superuserPool().query("SELECT security_version FROM accounts WHERE user_id=$1",[userId])).rows[0].security_version});
      const owner=await identity(boot.userId);
      for(const familyId of ["current","remote"])await families.issue({familyId,jti:randomUUID()});
      const id=await service.remember(owner,"remote","Firefox/130");
      expect((await service.list(owner)).devices[0]).toMatchObject({id,active:true,current:false});
      await expect(service.change(await identity(memberId),{revoke:id})).rejects.toThrow();
      expect(await families.isActive("remote")).toBe(true);
      await service.change(owner,{revoke:id});
      expect((await service.list(owner)).devices[0]?.active).toBe(false);
      expect(await families.isActive("current")).toBe(true);
      await expect(service.change(owner,{enabled:true})).rejects.toThrow();
    });

    test("POST /tenant/members refuses a new owner with 409 and writes nothing", async () => {
      const { service, boot } = await ownerAndAdmin();
      const { app, stepUp } = await memberRouteAs(service, { userId: boot.userId, tenantId: boot.tenantId, role: "owner" });
      const address = email();
      try {
        const res = await app.inject({
          method: "POST", url: "/tenant/members", payload: { email: address, role: "owner" }, headers: await stepUp("member.create")
        });
        expect(res.statusCode).toBe(409);
        expect(res.json()).toEqual({ error: "account_not_active" });
        // Control: the same request for an admin succeeds.
        const admin = await app.inject({
          method: "POST", url: "/tenant/members", payload: { email: email(), role: "admin" }, headers: await stepUp("member.create")
        });
        expect(admin.statusCode).toBe(201);
      } finally {
        await app.close();
      }
      expect(await userCount(address)).toBe(0);
    });

    // With only an access token, an owner's session must not
    // create an account (its setup link would be the token holder's).
    test("POST /tenant/members without a step-up token creates no account", async () => {
      const { service, boot } = await ownerAndAdmin();
      const { app } = await memberRouteAs(service, { userId: boot.userId, tenantId: boot.tenantId, role: "owner" });
      const address = email();
      try {
        const res = await app.inject({ method: "POST", url: "/tenant/members", payload: { email: address, role: "admin" } });
        expect(res.statusCode).toBe(403);
        expect(res.json()).toMatchObject({ error: "step_up_required" });
      } finally {
        await app.close();
      }
      expect(await userCount(address)).toBe(0);
    });

    test("a team change consumes proof for this action once and checks the current membership", async () => {
      const { boot, memberId, service } = await ownerAndAdmin();
      const { app, stepUp } = await roleRouteAs({ tenantId: boot.tenantId, userId: boot.userId, role: "owner" });
      try {
        const change = { kind: "personal", userId: memberId, action: "add", preset: "builder" };
        const preview = await app.inject({ method: "POST", url: "/teams/preview", payload: change });
        expect(preview.statusCode).toBe(200);
        const commit = (headers: Record<string, string>) => app.inject({
          method: "POST", url: "/teams/changes", headers, payload: { change, version: preview.json().version }
        });
        expect((await commit(await stepUp("member.role_change"))).statusCode).toBe(403);
        const headers = await stepUp("team.change");
        expect((await commit(headers)).statusCode).toBe(200);
        expect((await commit(headers)).statusCode).toBe(403);
        const next = { ...change, preset: "contributor" };
        const proposed = await app.inject({ method: "POST", url: "/teams/preview", payload: next });
        expect(proposed.statusCode).toBe(200);
        await service.disableMember(boot.tenantId, memberId, boot.userId, META);
        const refused = await app.inject({
          method: "POST", url: "/teams/changes", headers: await stepUp("team.change"),
          payload: { change: next, version: proposed.json().version }
        });
        expect(refused.statusCode).toBe(403);
        const people = (await app.inject({ method: "GET", url: "/teams" })).json().people;
        expect(people.find((p: { userId: string }) => p.userId === memberId)).toMatchObject({
          active: false, presets: ["builder"]
        });
      } finally {
        await app.close();
      }
    });

    test("PUT role without a step-up token leaves a local member's role as it was", async () => {
      const { boot, adminId } = await ownerAndAdmin();
      const { app } = await roleRouteAs({ userId: boot.userId, tenantId: boot.tenantId, role: "owner" });
      try {
        const res = await app.inject({ method: "PUT", url: `/tenant/members/${adminId}/role`, payload: { role: "owner" } });
        expect(res.statusCode).toBe(403);
        expect(res.json()).toMatchObject({ error: "step_up_required" });
      } finally {
        await app.close();
      }
      expect(await roleOf(adminId)).toBe("admin");
    });

    test("the operator's bootstrap still creates an owner that is not set up", async () => {
      const boot = await localTenant();
      const row = (await superuserPool().query(
        `
          SELECT tm.role, li.status FROM tenant_memberships tm
          JOIN accounts li ON li.tenant_id = tm.tenant_id AND li.user_id = tm.user_id
          WHERE tm.tenant_id = $1 AND tm.user_id = $2
        `,
        [boot.tenantId, boot.userId]
      )).rows[0];
      expect(row).toEqual({ role: "owner", status: "pending_setup" });
      expect(boot.link.purpose).toBe("account_setup");
    });

    async function readyForOwnership(userId: string) {
      await superuserPool().query(`INSERT INTO user_totp_factors (tenant_id,user_id,secret_encrypted,confirmed_at)
        SELECT tenant_id,user_id,'fixture',now() FROM accounts WHERE user_id=$1`, [userId]);
      await superuserPool().query(`INSERT INTO user_recovery_codes (tenant_id,user_id,code_hash,key_label)
        SELECT tenant_id,user_id,'fixture','test' FROM accounts WHERE user_id=$1`, [userId]);
    }

    test("ownership needs a recoverable successor and independent approval when another owner is available", async () => {
      const { boot, adminId, memberId } = await ownerAndAdmin();
      const { tenantId, userId } = boot;
      const change = async (actor: string, target: string, stepDown = false) => {
        const { app, stepUp } = await roleRouteAs({ userId: actor, tenantId, role: "owner" });
        try {
          return (await app.inject({ method:"PUT",url:`/tenant/members/${target}/role`,
            payload: stepDown ? { role:"member", stepDown } : { role:"owner" }, headers:await stepUp("member.role_change") })).statusCode;
        } finally { await app.close(); }
      };
      await readyForOwnership(userId);
      expect(await change(userId,userId,true)).toBe(409);
      expect(await change(userId,adminId)).toBe(409);
      await readyForOwnership(adminId);
      await readyForOwnership(memberId);
      expect(await change(userId,adminId)).toBe(200);
      expect(await change(userId,memberId)).toBe(202);
      expect(await change(userId,memberId)).toBe(202);
      expect((await new TenantMemberStore(appPool()).listTenantMembers(tenantId)).find(m => m.userId === memberId))
        .toMatchObject({ownershipRequestedBy:userId});
      expect(await roleOf(memberId)).toBe("member");
      expect(await change(adminId,memberId)).toBe(200);
      expect(await change(adminId,userId,true)).toBe(409);
      expect(await change(userId,userId,true)).toBe(202);
      expect(await change(adminId,userId,true)).toBe(200);
      expect(await roleOf(userId)).toBe("member");
    });

    test("an admin who finished setup can become an owner", async () => {
      const { service, boot } = await ownerAndAdmin();
      const created = await service.createMember({ tenantId: boot.tenantId, email: email(), displayName: null, role: "admin", actorUserId: boot.userId, meta: META });
      await service.redeemLink("account_setup", tokenOf(created.link!.url), PASSWORD, META);
      await readyForOwnership(created.userId);
      const { app, stepUp } = await roleRouteAs({ userId: boot.userId, tenantId: boot.tenantId, role: "owner" });
      try {
        const res = await app.inject({
          method: "PUT", url: `/tenant/members/${created.userId}/role`, payload: { role: "owner" }, headers: await stepUp("member.role_change")
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ user_id: created.userId, role: "owner" });
      } finally {
        await app.close();
      }
      const members = new TenantMemberStore(maintenancePool());
      expect(await members.getActiveRole(boot.tenantId, created.userId)).toBe("owner");
    });

    // An admin's reset link for a member must not
    // become a way into an owner account after a promotion.
    test("a reset link issued before a promotion to owner is dead after it", async () => {
      const { service, boot, adminId, memberId } = await ownerAndAdmin();
      await readyForOwnership(memberId);
      const link = await service.resetMemberPassword(boot.tenantId, memberId, adminId, META);

      const { app, stepUp } = await roleRouteAs({ userId: boot.userId, tenantId: boot.tenantId, role: "owner" });
      try {
        const promoted = await app.inject({
          method: "PUT", url: `/tenant/members/${memberId}/role`, payload: { role: "owner" }, headers: await stepUp("member.role_change")
        });
        expect(promoted.statusCode).toBe(200);
      } finally {
        await app.close();
      }

      expect(await codeOf(service.redeemLink("password_reset", tokenOf(link.link!.url), "the admin's chosen passphrase", META))).toBe("link_invalid");
    });

    test("rights are checked against the roles at the time of the change", async () => {
      const { service, boot, adminId, memberId } = await ownerAndAdmin();
      // Promoted after any check a route could have made.
      await superuserPool().query(`UPDATE tenant_memberships SET role = 'owner' WHERE user_id = $1`, [memberId]);
      for (const action of [
        () => service.resetMemberPassword(boot.tenantId, memberId, adminId, META),
        () => service.disableMember(boot.tenantId, memberId, adminId, META),
        () => service.revokeSessions(boot.tenantId, memberId, adminId, META)
      ]) {
        expect(await codeOf(action())).toBe("cannot_manage_owner");
      }
      // A manager demoted in the meantime has no rights left.
      const other = await service.createMember({ tenantId: boot.tenantId, email: email(), displayName: null, role: "member", actorUserId: boot.userId, meta: META });
      await superuserPool().query(`UPDATE tenant_memberships SET role = 'member' WHERE user_id = $1`, [adminId]);
      expect(await codeOf(service.disableMember(boot.tenantId, other.userId, adminId, META))).toBe("not_a_manager");
    });

    test("creation reads the creator's committed role", async () => {
      const { service, boot, adminId } = await ownerAndAdmin();
      expect(await codeOf(service.createMember({ tenantId: boot.tenantId, email: email(), displayName: null, role: "admin", actorUserId: adminId, meta: META })))
        .toBe("only_owner_can_assign_admin");
      await superuserPool().query(`UPDATE tenant_memberships SET role = 'member' WHERE user_id = $1`, [adminId]);
      expect(await codeOf(service.createMember({ tenantId: boot.tenantId, email: email(), displayName: null, role: "member", actorUserId: adminId, meta: META })))
        .toBe("not_a_manager");
    });

    test("an account that has not finished setup cannot become an owner", async () => {
      const { service, boot } = await ownerAndAdmin();
      const pending = await service.createMember({ tenantId: boot.tenantId, email: email(), displayName: null, role: "member", actorUserId: boot.userId, meta: META });
      const { app, stepUp } = await roleRouteAs({ userId: boot.userId, tenantId: boot.tenantId, role: "owner" });
      try {
        const res = await app.inject({
          method: "PUT", url: `/tenant/members/${pending.userId}/role`, payload: { role: "owner" }, headers: await stepUp("member.role_change")
        });
        expect(res.statusCode).toBe(409);
        expect(res.json()).toEqual({ error: "account_not_active" });
      } finally {
        await app.close();
      }
      // The setup link still works.
      expect((await service.redeemLink("account_setup", tokenOf(pending.link!.url), PASSWORD, META)).role).toBe("member");
    });

    // A change reads the caller's role, then a
    // demotion commits, then the change finishes with the old role. The tenant
    // membership lock, taken first by every manager change, forbids it. The
    // test holds that lock in a demotion that has not committed, starts the
    // admin's changes, waits until Postgres shows them blocked on the lock,
    // then commits the demotion.
    test("a demotion that holds the tenant lock wins over the admin's pending changes", async () => {
      const { service, boot, adminId, memberId } = await ownerAndAdmin();
      const demotion = await superuserPool().connect();
      try {
        await demotion.query("BEGIN");
        await demotion.query(TENANT_MEMBERSHIP_LOCK_SQL, [boot.tenantId]);
        await demotion.query(`UPDATE tenant_memberships SET role = 'member' WHERE tenant_id = $1 AND user_id = $2`, [boot.tenantId, adminId]);

        const pending = [
          codeOf(service.createMember({ tenantId: boot.tenantId, email: email(), displayName: null, role: "member", actorUserId: adminId, meta: META })),
          codeOf(service.resetMemberPassword(boot.tenantId, memberId, adminId, META)),
          codeOf(service.disableMember(boot.tenantId, memberId, adminId, META))
        ];
        for (let waited = 0; ; waited += 25) {
          const blocked = await superuserPool().query(
            `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`
          );
          if (blocked.rows[0].n >= pending.length) break;
          if (waited > 5000) throw new Error("the admin's changes never waited for the tenant lock");
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        await demotion.query("COMMIT");

        expect(await Promise.all(pending)).toEqual(["not_a_manager", "not_a_manager", "not_a_manager"]);
      } finally {
        await demotion.query("ROLLBACK").catch(() => undefined);
        demotion.release();
      }
      const status = (await superuserPool().query(`SELECT status FROM accounts WHERE user_id = $1`, [memberId])).rows[0].status;
      expect(status).toBe("active");
    });

    // The email locks are single-key `hashtext(...)` locks. The tenant lock is
    // a two-integer lock; Postgres keeps the two key spaces apart, so no hash
    // collision can make an email lock and a tenant lock the same lock.
    test("the tenant lock does not share keys with single-key locks", async () => {
      const tenantId = `tenant-${randomUUID()}`;
      const keys = (await superuserPool().query<{ ns: number; h: number }>(
        `SELECT hashtext('tenant_membership_changes') AS ns, hashtext($1) AS h`, [tenantId]
      )).rows[0]!;
      const holder = await superuserPool().connect();
      try {
        await holder.query("BEGIN");
        // The single-key locks an email key could map to: the tenant hash, and
        // the 64-bit value with the same bits as the two-integer pair.
        await holder.query("SELECT pg_advisory_xact_lock($1::bigint)", [keys.h]);
        await holder.query(
          "SELECT pg_advisory_xact_lock(($1::bigint << 32) | ($2::bigint & 4294967295))", [keys.ns, keys.h]
        );
        // The single key that a one-integer tenant lock would use.
        await holder.query("SELECT pg_advisory_xact_lock(hashtext('tenant_membership_changes:' || $1))", [tenantId]);
        const other = await superuserPool().connect();
        try {
          await other.query("BEGIN");
          const got = await other.query(
            `SELECT ${TENANT_MEMBERSHIP_LOCK_SQL.replace("SELECT pg_advisory_xact_lock", "pg_try_advisory_xact_lock")} AS got`,
            [tenantId]
          );
          expect(got.rows[0].got).toBe(true);
        } finally {
          await other.query("ROLLBACK");
          other.release();
        }
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
      }
    });

    test("a promotion racing a reset: never a live link for an owner held by the admin", async () => {
      for (let round = 0; round < 5; round += 1) {
        const { service, boot, adminId, memberId } = await ownerAndAdmin();
        await readyForOwnership(memberId);
        const { app, stepUp } = await roleRouteAs({ userId: boot.userId, tenantId: boot.tenantId, role: "owner" });
        const headers = await stepUp("member.role_change");
        try {
          const [reset, promotion] = await Promise.allSettled([
            service.resetMemberPassword(boot.tenantId, memberId, adminId, META),
            app.inject({ method: "PUT", url: `/tenant/members/${memberId}/role`, payload: { role: "owner" }, headers })
          ]);
          expect(promotion.status === "fulfilled" ? [promotion.value.statusCode, promotion.value.body] : promotion).toEqual([200, expect.any(String)]);
          if (reset.status === "fulfilled") {
            expect(await codeOf(service.redeemLink("password_reset", tokenOf(reset.value.link!.url), "the admin's chosen passphrase", META)))
              .toBe("link_invalid");
          } else {
            expect(reset.reason).toMatchObject({ code: "cannot_manage_owner" });
          }
        } finally {
          await app.close();
        }
      }
    });
  });

  describe("roles and access", () => {
    test("the maintenance role reads the lookup tables but cannot write them", async () => {
      const boot = await localTenant();
      expect((await maintenancePool().query(`SELECT 1 FROM accounts WHERE user_id = $1`, [boot.userId])).rowCount).toBe(1);
      expect((await maintenancePool().query(`SELECT 1 FROM auth_action_tokens WHERE user_id = $1`, [boot.userId])).rowCount).toBe(1);
      for (const statement of [
        `UPDATE accounts SET status = 'active' WHERE user_id = $1`,
        `DELETE FROM auth_action_tokens WHERE user_id = $1`,
        `SELECT 1 FROM local_passwords WHERE user_id = $1`
      ]) {
        await expect(maintenancePool().query(statement, [boot.userId])).rejects.toMatchObject({ code: "42501" });
      }
    });

    test("the app role sees local rows only in their tenant's scope", async () => {
      const boot = await localTenant();
      const peer = await seedTenant();
      const count = (tenantId: string) => withTenantScope(appPool(), tenantId, async (client) =>
        (await client.query(`SELECT 1 FROM accounts WHERE user_id = $1`, [boot.userId])).rowCount);
      expect(await count(boot.tenantId)).toBe(1);
      expect(await count(peer)).toBe(0);
    });
  });

  test("owner recovery: back to setup, no password, older sessions and links end", async () => {
    const service = accounts();
    const boot = await localTenant();
    await service.redeemLink("account_setup", tokenOf(boot.link.url), PASSWORD, META);
    const ownerEmail = (await superuserPool().query(`SELECT email FROM users WHERE user_id = $1`, [boot.userId])).rows[0].email as string;

    const recovered = await operatorAccountService(superuserPool(), ORIGIN).recoverOwner(boot.tenantId, ownerEmail.toUpperCase());

    expect(await codeOf(service.signInWithPassword(ownerEmail, PASSWORD, META))).toBe("invalid_credentials");
    const after = await service.redeemLink("account_setup", tokenOf(recovered.link.url), "a recovered long passphrase", META);
    expect(after.securityVersion).toBe(3);
    const audit = await superuserPool().query(
      `SELECT payload FROM audit_events WHERE tenant_id = $1 AND event_type = 'auth.owner_recovered'`,
      [boot.tenantId]
    );
    expect(audit.rows[0]?.payload).toMatchObject({ targetUserId: boot.userId, actor: "operator" });
  });

  test("member removal keeps the identity, marked removed, with no credentials", async () => {
    const service = accounts();
    const boot = await localTenant();
    const member = { tenantId: boot.tenantId, email: email(), displayName: null, role: "member" as const, actorUserId: boot.userId, meta: META };
    expect(await codeOf(service.createMember(member))).toBe("not_a_manager");
    await service.redeemLink("account_setup", tokenOf(boot.link.url), PASSWORD, META);
    const created = await service.createMember(member);
    await service.redeemLink("account_setup", tokenOf(created.link!.url), PASSWORD, META);

    await withSecurityChange(appPool(), boot.tenantId, IGNORE_SECURITY_CHANGE, async (client, change) => {
      await markLocalIdentityRemoved(change, created.userId);
      await client.query(`DELETE FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2`, [boot.tenantId, created.userId]);
    });

    const rows = await superuserPool().query(
      `SELECT li.status,
              (SELECT count(*) FROM local_passwords lp WHERE lp.user_id = li.user_id)::int AS passwords,
              (SELECT count(*) FROM auth_action_tokens t WHERE t.user_id = li.user_id)::int AS links
       FROM accounts li WHERE li.user_id = $1`,
      [created.userId]
    );
    expect(rows.rows[0]).toEqual({ status: "removed", passwords: 0, links: 0 });
  });
});
