import { ownerRoutes } from "./support/owner-routes.js";
import { buildPilotManifest, PILOT_STALE_TICKETS_SQL } from "../services/applications/application-sql.js";
import { ApplicationStore } from "../services/applications/application-store.js";
import { attestReturn } from "../scripts/attest-return.js";
import { applyOperatorEmail } from "../scripts/account-email.js";
import { Invitations } from "../services/auth/invitations.js";
import { InstallationSetup } from "../services/auth/installation-setup.js";
import { base32Decode,totpCode,totpStep } from "../lib/totp.js";
// A member removal lasts (services/tenant-member-removal.ts). Real Postgres,
// the production tenant routes, the account service, the refresh route on the
// maintenance pool, and ToolExecutionContextStore on the application pool.
//
// - The removal ends the account, disables the member's scheduled jobs, and
//   deletes the member's project roles. No sign-in, link or manager action
//   alone brings the account back. A return needs independent proof.
// - Each refresh family of the member is refused, also when a membership row
//   exists again.
// - Every tool context of the member stops in the commit of the removal.
//   Contexts of other members, and of the same person in another tenant, go on.
// - A role change, a turn or a job claim that overlaps the removal does not
//   outlive it.

import { randomUUID } from "node:crypto";
import cookie from "@fastify/cookie";
import Fastify from "fastify";
import type { PoolClient } from "pg";
import { describe, expect, onTestFinished, test, vi } from "vitest";

import { PasswordHasher } from "../lib/password-hash.js";
import { prepareSession, registerSessionRoutes } from "../routes/auth-session.js";
import { bootstrapLocalTenant } from "../scripts/local-auth-commands-lib.js";
import { LocalAccountError, LocalAccountService, type RequestMeta } from "../services/auth/local-account-service.js";
import { RefreshTokenRotationService } from "../services/auth/refresh-token-rotation-service.js";
import { ToolContextUnavailableError, ToolExecutionContextStore } from "../services/auth/tool-execution-context-store.js";
import { TENANT_MEMBERSHIP_LOCK_SQL } from "../services/member-authority.js";
import { ProjectMemberStore } from "../services/project-member-store.js";
import { SharingStore } from "../services/sharing-store.js";
import { ProjectStore } from "../services/project-store.js";
import { SessionExecutionStore } from "../services/session-execution-store.js";
import { PrivilegedAuthStateLookup } from "../services/tenant-member-store.js";
import { UserSettingsStore } from "../services/user-settings-store.js";
import { FakeRefreshTokenRedis } from "../test-helpers/fake-refresh-token-redis.js";
import { InMemoryAuditEventStore } from "../test-helpers/in-memory-audit-events.js";
import { IGNORE_SECURITY_CHANGE } from "../test-helpers/security-change.js";
import { createTestConfig } from "../test-helpers/test-config.js";
import { adminDatabaseUrl, appPool, maintenancePool, superuserPool } from "./support/database.js";
import { seedMembership, seedRuntimeSession, seedScheduledJob, seedSession, seedTenant, seedUser } from "./support/fixtures.js";

const CONFIG = createTestConfig({ AUTH_MODE: "jwt" });
const META: RequestMeta = { ipAddress: null, userAgent: "integration" };
const SECRET = "member-removal-integration-secret-32-chars";
const PASSWORD = "purple elephants dance quietly";
const ORIGIN = "https://app.example.test";
const tokenOf = (url: string) => url.split("#token=")[1]!;

type Tenant = { tenantId: string; ownerId: string };
type Member = { tenantId: string; userId: string };

function accounts() {
  return new LocalAccountService({
    db: appPool(), lookupDb: maintenancePool(), hasher: new PasswordHasher(4), frontendOrigin: ORIGIN,
    afterSecurityChange: IGNORE_SECURITY_CHANGE
  });
}

/** A tenant with an active owner. */
async function tenantWithOwner(): Promise<Tenant> {
  const boot = await bootstrapLocalTenant(superuserPool(), ORIGIN, {
    tenantName: "Removal Org", ownerEmail: `${randomUUID()}@example.test`, ownerName: null
  });
  await accounts().redeemLink("account_setup", tokenOf(boot.link.url), PASSWORD, META);
  return { tenantId: boot.tenantId, ownerId: boot.userId };
}

/** An active account of the tenant. */
async function activeMember(tenant: Tenant, role: "admin" | "member" = "member"): Promise<Member & { email: string }> {
  const email = `${randomUUID()}@example.test`;
  const created = await accounts().createMember({
    tenantId: tenant.tenantId, email, displayName: null, role, actorUserId: tenant.ownerId, meta: META
  });
  await accounts().redeemLink("account_setup", tokenOf(created.link!.url), PASSWORD, META);
  return { tenantId: tenant.tenantId, userId: created.userId, email };
}

async function identityOf(userId: string): Promise<{ status: string; security_version: number }> {
  return (await superuserPool().query(
    "SELECT status, security_version FROM accounts WHERE user_id = $1", [userId])).rows[0];
}

async function removeAsOwner(tenant: Tenant, userId: string) {
  const response = await (await ownerRoutes(tenant)).remove(userId);
  expect(response.statusCode, response.body).toBe(200);
}

async function rowCount(sql: string, values: unknown[]): Promise<number> {
  return (await superuserPool().query(sql, values)).rowCount ?? 0;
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

/** Waits until `count` backends wait for a lock, directly or in the queue behind the backend `pid`. */
async function waitForBlocked(pid: number, count: number): Promise<void> {
  await vi.waitFor(async () => {
    const result = await superuserPool().query(
      `WITH RECURSIVE waiting(pid) AS (
         SELECT $1::int
         UNION
         SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid = ANY(pg_blocking_pids(a.pid))
       ) SELECT pid FROM waiting WHERE pid <> $1`, [pid]);
    expect(result.rows).toHaveLength(count);
  }, { timeout: 5_000 });
}

/** Holds a lock in an open transaction while `during` starts the calls that wait for it, then releases it. */
async function whileLocked(sql: string, values: unknown[], during: (pid: number) => Promise<void>): Promise<void> {
  const gate: PoolClient = await superuserPool().connect();
  try {
    await gate.query("BEGIN");
    const pid = (await gate.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
    await gate.query(sql, values);
    await during(pid);
  } finally {
    await gate.query("ROLLBACK");
    gate.release();
  }
}

describe.skipIf(!adminDatabaseUrl())("member removal lasts", () => {
  test.each(["remaining", "former"])("the last active owner can complete the %s owner's nomination", async proposer => {
    const tenant = await tenantWithOwner();
    const other = await activeMember(tenant);
    const candidate = await activeMember(tenant);
    const { tenantId, ownerId } = tenant;
    const db = superuserPool();
    await db.query("UPDATE tenant_memberships SET role='owner' WHERE user_id=$1", [other.userId]);
    await db.query(`INSERT INTO user_totp_factors (tenant_id,user_id,secret_encrypted,confirmed_at)
        VALUES ($1,$2,'test',now())`, [tenantId,candidate.userId]);
    await db.query(`INSERT INTO user_recovery_codes (tenant_id,user_id,code_hash,key_label)
        VALUES ($1,$2,'test','test')`, [tenantId,candidate.userId]);
    const nominate = await ownerRoutes({tenantId,ownerId: proposer === "remaining" ? ownerId : other.userId});
    expect((await nominate.setRole(candidate.userId,"owner")).statusCode).toBe(202);
    await db.query("UPDATE tenant_memberships SET role='member' WHERE user_id=$1", [other.userId]);
    const response = await (await ownerRoutes(tenant)).setRole(candidate.userId,"owner");
    expect(response.statusCode,response.body).toBe(200);
  });

  test.each([
    ["submit", "archive"], ["submit", "write"], ["draft", "archive"], ["draft", "write"]
  ])("release %s and archive serialize (%s first)", async (operation, first) => {
    const tenant = await tenantWithOwner();
    const { tenantId, ownerId } = tenant;
    const { userId } = await activeMember(tenant, "admin");
    const routes = await ownerRoutes(tenant);
    const db = superuserPool();
    await db.query(`INSERT INTO applications(tenant_id,application_id,slug,name,mandate_version,created_by_user_id,maintainer_user_id)
      VALUES ($1,'app','metrics','Metrics',1,$2,$2)`, [tenantId,ownerId]);
    await db.query("INSERT INTO datasets(tenant_id,dataset_id,name,source_kind) VALUES ($1,'source','Sales','csv_upload')", [tenantId]);
    if (operation === "submit") await db.query(`INSERT INTO application_releases(tenant_id,application_id,release_id,version,status,revision_hash,mandate_version,
      sql_query,manifest_json,engine_version,template_version)
      VALUES ($1,'app','draft',1,'draft','hash',1,'select 1','{"inputs":[]}','1','1')`, [tenantId]);
    const store = new ApplicationStore(appPool());
    const securityVersion = (await identityOf(userId)).security_version;
    const write = (version: number) => {
      const actor = { userId, role: "admin", securityVersion: version };
      const request = operation === "submit"
        ? store.submitReleaseForApproval(tenantId, "app", "draft", userId, actor)
        : store.createDraftRelease(tenantId, "app", {
            sqlQuery: PILOT_STALE_TICKETS_SQL, manifest: buildPilotManifest("source")
          }, userId, actor);
      return request.then(r => r.status, e => e.code);
    };
    expect(await write(securityVersion + 1)).toBe("forbidden");
    let archive!: ReturnType<typeof routes.remove>;
    let submission!: Promise<string>;
    await whileLocked(TENANT_MEMBERSHIP_LOCK_SQL, [tenantId], async pid => {
      for (const action of [first, first === "archive" ? "write" : "archive"]) {
        if (action === "archive") archive = Promise.resolve(routes.remove(userId));
        else submission = write(securityVersion);
        await waitForBlocked(pid, action === first ? 1 : 2);
      }
    });
    expect((await archive).statusCode).toBe(200);
    const written = operation === "submit" ? "pending_approval" : "draft";
    expect(await submission).toBe(first === "archive" ? "forbidden" : written);
    const releases = (await db.query("SELECT status FROM application_releases WHERE tenant_id=$1", [tenantId])).rows;
    if (operation === "draft") expect(releases).toEqual(first === "archive" ? [] : [{ status: "draft" }]);
    else expect(releases).toEqual([{ status: first === "archive" ? "draft" : "rejected" }]);
  });

  test("a project creation waiting behind archive cannot leave a grant for a later return", async () => {
    const tenant = await tenantWithOwner();
    const member = await activeMember(tenant);
    const routes = await ownerRoutes(tenant);
    const version = (await identityOf(member.userId)).security_version;
    let archive!: ReturnType<typeof routes.remove>;
    let create!: Promise<string>;
    await whileLocked(TENANT_MEMBERSHIP_LOCK_SQL, [tenant.tenantId], async pid => {
      archive = Promise.resolve(routes.remove(member.userId));
      await waitForBlocked(pid, 1);
      create = new ProjectStore(appPool()).create(tenant.tenantId, member.userId, "Late", version)
        .then(() => "created", error => `${error.status}:${error.code}`);
      await waitForBlocked(pid, 2);
    });
    expect((await archive).statusCode).toBe(200);
    expect(await create).toBe("401:session_changed");
    expect(await rowCount("SELECT FROM project_memberships WHERE user_id=$1", [member.userId])).toBe(0);
  });

  test("an active manager recovers a project left with a suspended owner", async () => {
    const tenant = await tenantWithOwner();
    const a = await activeMember(tenant);
    const b = await activeMember(tenant);
    const {tenantId,ownerId} = tenant;
    const project = await new ProjectStore(appPool()).create(tenantId,a.userId,"Recovery");
    const store = new ProjectMemberStore(appPool());
    const actor = {tenantId,userId:a.userId,projectId:project.projectId};
    await store.setMember(actor,b.userId,"owner");
    await accounts().disableMember(tenantId,b.userId,ownerId,META);
    await removeAsOwner(tenant,a.userId);
    expect(await store.listOwnerless(tenantId,ownerId)).toHaveLength(1);
    const manager = {...actor,userId:ownerId};
    await expect(store.recoverOwner(manager,b.userId)).rejects.toMatchObject({code:"organization_member_not_found"});
    await store.recoverOwner(manager,ownerId);
    expect(await store.listOwnerless(tenantId,ownerId)).toHaveLength(0);
  });

  test("archive search runs before the page limit and includes a lookahead row", async () => {
    const tenant = await tenantWithOwner();
    const routes = await ownerRoutes(tenant);
    const prefix = randomUUID();
    await superuserPool().query(`
      WITH created AS (
        INSERT INTO users (user_id, email, display_name)
        SELECT $1::text || n, $1::text || n || '@example.test', 'Old Person ' || n
        FROM generate_series(1, 27) n RETURNING user_id
      )
      INSERT INTO accounts (tenant_id, user_id, status)
      SELECT $2, user_id, 'removed' FROM created`, [prefix, tenant.tenantId]);
    const first = (await routes.archives("OLD PERSON")).json();
    expect(first).toHaveLength(26);
    expect((await routes.archives("old person", 25)).json()).toEqual([first[25], expect.anything()]);
    expect((await routes.archives(prefix + "27@")).json()).toMatchObject([{ userId: prefix + "27" }]);
    expect((await routes.archives("old", -1)).statusCode).toBe(400);
  });

  test("an expired return does not reserve a released address for the archived person", async () => {
    const tenant = await tenantWithOwner();
    const { tenantId, ownerId } = tenant;
    const { userId, email } = await activeMember(tenant);
    await removeAsOwner(tenant, userId);
    const invitations = new Invitations({ db: appPool(), lookupDb: maintenancePool(), origin: ORIGIN, mail: null });
    const input = { tenantId, actorUserId: ownerId, meta: META, role: "member" as const, email };
    const original = await invitations.issue({ ...input, returnUserId: userId });
    const db = superuserPool();
    await db.query("UPDATE invitations SET expires_at=now() WHERE tenant_id=$1", [tenantId]);
    await applyOperatorEmail(db, {
      tenantId, userId, currentEmail: email, expectedVersion: (await identityOf(userId)).security_version, action: "release"
    }, IGNORE_SECURITY_CHANGE);
    const fresh = await invitations.issue(input);
    expect(fresh.invitationId).not.toBe(original.invitationId);
    expect(await invitations.list(tenantId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "expired", returnUserId: userId }),
      expect.objectContaining({ status: "pending", returnUserId: null })
    ]));
    await expect(invitations.issue(input)).rejects.toMatchObject({ code: "invitation_exists" });
  });

  test("archive follows live project shares and detects changes even when the strongest role stays the same", async () => {
    const tenant = await tenantWithOwner();
    const { tenantId, ownerId } = tenant;
    const { userId } = await activeMember(tenant);
    const routes = await ownerRoutes(tenant);
    const { projectId } = await new ProjectStore(appPool()).create(tenantId, ownerId, "Orders");
    const store = new SharingStore(appPool());
    const actor = { tenantId, userId: ownerId, projectId };
    const grant = async (role: "viewer" | "editor") => store.change(actor, (await store.audience(actor)).version, {
      kind: "grant", target: "person", id: userId, role, history: true, until: null
    });
    const preview = async () => (await routes.preview(userId)).json();
    const before = await preview();
    const editor = await grant("editor");
    const after = await preview();
    expect(after.resources).toMatchObject([{ kind: "project", id: projectId, role: "editor", needsSuccessor: false }]);
    expect(after.revision).not.toBe(before.revision);
    await grant("viewer");
    expect((await preview()).resources).toEqual(after.resources);
    expect((await routes.archive(userId, { revision: after.revision, successors: [] })).statusCode).toBe(409);
    await superuserPool().query("UPDATE project_shares SET expires_at=now() WHERE tenant_id=$1 AND share_id=$2", [tenantId, editor.id]);
    const current = await preview();
    expect(current.resources).toMatchObject([{ id: projectId, role: "viewer", needsSuccessor: false }]);
    expect((await routes.archive(userId, { revision: current.revision, successors: [] })).statusCode).toBe(200);
  });

  test("a handover rechecks grants and successors, preserves the mandate and returns the same person without grants", async () => {
    const tenant = await tenantWithOwner();
    const member = await activeMember(tenant, "admin");
    const next = await activeMember(tenant);
    const { tenantId, ownerId } = tenant;
    const { userId, email } = member;
    const db = superuserPool();
    const routes = await ownerRoutes(tenant);
    const project = await new ProjectStore(appPool()).create(tenantId, userId, "Shared");
    await db.query(`INSERT INTO user_github_connections(tenant_id,user_id,github_user_id,github_login,access_token_encrypted)
      VALUES ($1,$2,'123','archived','fixture')`, [tenantId,userId]);
    await db.query("UPDATE users SET display_name='Previous name' WHERE user_id=$1", [userId]);
    await db.query("INSERT INTO installation_assignments VALUES ($1,'platform_admin',now())", [userId]);
    await db.query("INSERT INTO datasets(tenant_id,dataset_id,name,source_kind,sensitivity) VALUES ($1,'ds','Sales','csv_upload','restricted')", [tenantId]);
    await db.query("INSERT INTO dataset_access_grants(tenant_id,dataset_id,user_id,role) VALUES ($1,'ds',$2,'data_owner')", [tenantId,userId]);
    await db.query(`INSERT INTO applications(tenant_id,application_id,slug,name,mandate_version,created_by_user_id,maintainer_user_id)
      VALUES ($1,'app','metrics','Metrics',9,$2,$2)`, [tenantId,userId]);
    await db.query(`INSERT INTO application_releases(tenant_id,application_id,release_id,version,status,revision_hash,mandate_version,
      sql_query,manifest_json,engine_version,template_version,submitted_by_user_id)
      VALUES ($1,'app','rev',1,'pending_approval','hash',9,'select 1','{"inputs":[{"datasetId":"ds"}]}','1','1',$2)`, [tenantId,userId]);
    const actor = { tenantId,actorUserId: ownerId,meta: META };
    const invitations = new Invitations({ db: appPool(),lookupDb: maintenancePool(),origin: ORIGIN,mail: null });
    const issued = await invitations.issue({ ...actor,actorUserId: userId,role: "member",email: randomUUID()+"@example.test" });
    await accounts().disableMember(tenantId,userId,ownerId,META);
    expect((await invitations.list(tenantId)).find(i => i.invitationId === issued.invitationId)?.status).toBe("revoked");
    const preview = (await routes.preview(userId)).json();
    expect(preview).toMatchObject({ platform: true, status: "disabled", reviews: 1 });
    expect(preview.resources).toHaveLength(3);
    const successors = [{ kind: "project", id: project.projectId, userId: next.userId },
      { kind: "dataset", id: "ds", userId: next.userId }, { kind: "application", id: "app", userId: ownerId }];
    await accounts().enableMember(tenantId,userId,ownerId,META);
    expect((await routes.archive(userId,{ revision: preview.revision, successors })).statusCode).toBe(409);
    expect((await routes.remove(userId)).statusCode).toBe(409);
    const revision = (await routes.preview(userId)).json().revision;
    expect((await routes.archive(userId,{revision,successors: []})).statusCode).toBe(409);
    expect((await routes.archive(userId,{revision,successors: successors.map(s => ({...s,userId: next.userId}))})).statusCode).toBe(409);
    // An owner with no grant cannot maintain an app on a restricted input.
    expect((await routes.archive(userId,{revision,successors})).statusCode).toBe(409);
    await db.query("INSERT INTO dataset_access_grants(tenant_id,dataset_id,user_id,role) VALUES ($1,'ds',$2,'reader')", [tenantId,ownerId]);
    expect((await routes.archive(userId,{revision,successors})).statusCode).toBe(409);
    const result = await routes.archive(userId,{revision: (await routes.preview(userId)).json().revision,successors});
    expect(result.statusCode,result.body).toBe(200);
    expect((await db.query("SELECT maintainer_user_id,created_by_user_id,mandate_version FROM applications WHERE tenant_id=$1",[tenantId])).rows)
      .toEqual([{maintainer_user_id: ownerId,created_by_user_id: userId,mandate_version:9}]);
    expect((await db.query("SELECT status FROM application_releases WHERE tenant_id=$1",[tenantId])).rows[0].status).toBe("rejected");
    expect((await db.query("SELECT user_id,role FROM dataset_access_grants WHERE tenant_id=$1 AND role='data_owner'",[tenantId])).rows)
      .toEqual([{user_id:next.userId,role:"data_owner"}]);
    expect((await db.query("SELECT user_id,role FROM project_memberships WHERE project_id=$1",[project.projectId])).rows)
      .toEqual([{user_id:next.userId,role:"owner"}]);
    await expect(invitations.issue({...actor,email,role:"member"})).rejects.toMatchObject({code:"email_in_use"});
    expect(await rowCount("SELECT FROM user_github_connections WHERE user_id=$1",[userId])).toBe(0);
    expect(await rowCount("SELECT FROM audit_events WHERE user_id=$1 AND event_type='user.github.disconnected'",[userId])).toBe(1);
    const request = await invitations.issue({...actor,returnUserId:userId,email,role:"member"});
    expect(request).toMatchObject({ operatorRequired:true,link:null,email:null });
    const expectedVersion = (await identityOf(userId)).security_version;
    await expect(applyOperatorEmail(db,{tenantId,userId,currentEmail:email,expectedVersion,action:"release"},
      IGNORE_SECURITY_CHANGE)).rejects.toMatchObject({code:"account_state_conflict"});
    const proof = {tenantId,userId,email,invitationId:request.invitationId,revision:request.revision,origin:ORIGIN};
    await expect(attestReturn(appPool(),proof)).rejects.toThrow();
    const link = await attestReturn(db,proof);
    await expect(attestReturn(db,proof)).rejects.toMatchObject({code:"concurrent_change"});
    const setup = new InstallationSetup({ db: appPool(),hasher:new PasswordHasher(4),invitations,secret:SECRET });
    const challenge = await setup.startInvitation({setupSecret:tokenOf(link!),email,ownerName:null,method:"totp",password:PASSWORD+" new"});
    if (challenge.method !== "totp") throw new Error("Expected TOTP");
    const ready = await setup.enroll({method:"totp",enrollmentToken:challenge.enrollmentToken,
      code:totpCode(base32Decode(challenge.secret),totpStep(Date.now()))});
    const returned = await setup.claim(ready.claimToken,"browser",META);
    expect(returned.identity).toMatchObject({userId,role:"member",displayName:"Previous name",securityVersion:expectedVersion});
    expect(expectedVersion).toBeGreaterThan(0);
    await expect(setup.claim(ready.claimToken,"browser",META)).rejects.toMatchObject({code:"link_invalid"});
    expect((await db.query("SELECT FROM installation_assignments WHERE account_id=$1",[userId])).rowCount).toBe(0);
    await expect(accounts().signInWithPassword(email,PASSWORD,META)).rejects.toThrow();
  });

  test("archives the account and refuses ordinary sign-in, setup, and manager resets", async () => {
    const tenant = await tenantWithOwner();
    const admin = await activeMember(tenant, "admin");
    const { security_version: versionBefore } = await identityOf(admin.userId);

    // The admin owns a private project and edits one of the owner's projects.
    const projects = new ProjectStore(appPool());
    const own = await projects.create(tenant.tenantId, admin.userId, "Admin's project");
    const shared = await projects.create(tenant.tenantId, tenant.ownerId, "Owner's project");
    await new ProjectMemberStore(appPool()).setMember(
      { tenantId: tenant.tenantId, userId: tenant.ownerId, projectId: shared.projectId }, admin.userId, "editor");
    const jobId = await seedScheduledJob({ tenantId: tenant.tenantId, userId: admin.userId });
    // A link that the owner made before the removal.
    const { link } = await accounts().resetMemberPassword(tenant.tenantId, admin.userId, tenant.ownerId, META);

    await removeAsOwner(tenant, admin.userId);

    // The member's scheduled job cannot run again without a review.
    expect((await superuserPool().query(
      "SELECT enabled, next_run_at, paused_reason FROM scheduled_jobs WHERE tenant_id = $1 AND job_id = $2", [tenant.tenantId, jobId]
    )).rows).toEqual([{ enabled: false, next_run_at: null, paused_reason: "security_change" }]);
    const roles = async () => ({
      tenant: await rowCount("SELECT 1 FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2", [tenant.tenantId, admin.userId]),
      project: await rowCount("SELECT 1 FROM project_memberships WHERE tenant_id = $1 AND user_id = $2", [tenant.tenantId, admin.userId])
    });
    expect(await roles()).toEqual({ tenant: 0, project: 0 });
    const audit = await superuserPool().query(
      `SELECT user_id, payload FROM audit_events WHERE tenant_id = $1 AND event_type = 'tenant.member.removed'`, [tenant.tenantId]);
    expect(audit.rows).toEqual([{
      user_id: tenant.ownerId, payload: { targetUserId: admin.userId, previousRole: "admin", projectRolesRemoved: 2, revision: expect.any(String), platformAssignmentEnded: false, cancelledReviews: 0, handover: { orphanedProjects: [own.projectId] } }
    }]);
    // The project lost its only owner; an owner or admin can give it a new one.
    expect(await new ProjectMemberStore(appPool()).listOwnerless(tenant.tenantId, tenant.ownerId))
      .toEqual([{ projectId: own.projectId, name: "Admin's project" }]);

    // The identity stays for audit references, without its password and links.
    const removed = await identityOf(admin.userId);
    expect(removed.status).toBe("removed");
    expect(removed.security_version).toBeGreaterThan(versionBefore);
    expect(await rowCount("SELECT 1 FROM local_passwords WHERE user_id = $1", [admin.userId])).toBe(0);
    expect(await rowCount("SELECT 1 FROM auth_action_tokens WHERE user_id = $1", [admin.userId])).toBe(0);

    const service = accounts();
    expect({
      signIn: await codeOf(service.signInWithPassword(admin.email, PASSWORD, META)),
      link: await codeOf(service.redeemLink("password_reset", tokenOf(link!.url), "a different long passphrase", META)),
      reset: await codeOf(service.resetMemberPassword(tenant.tenantId, admin.userId, tenant.ownerId, META)),
      enable: await codeOf(service.enableMember(tenant.tenantId, admin.userId, tenant.ownerId, META)),
      sameEmail: await codeOf(service.createMember({
        tenantId: tenant.tenantId, email: admin.email, displayName: null, role: "member", actorUserId: tenant.ownerId, meta: META
      }))
    }).toEqual({
      signIn: "invalid_credentials", link: "link_invalid", reset: "member_not_found", enable: "member_not_found", sameEmail: "email_in_use"
    });
    expect(await identityOf(admin.userId)).toEqual(removed);
    expect(await roles()).toEqual({ tenant: 0, project: 0 });
  });

  test("refuses each refresh family of the member, also when a membership exists again", async () => {
    const tenant = await tenantWithOwner();
    const member = await activeMember(tenant);
    const refreshTokens = new RefreshTokenRotationService(new FakeRefreshTokenRedis(), 60);
    const app = Fastify();
    onTestFinished(() => app.close());
    await app.register(cookie);
    await registerSessionRoutes(app, {
      db: maintenancePool(), authStates: new PrivilegedAuthStateLookup(maintenancePool()),
      config: CONFIG, auditEvents: new InMemoryAuditEventStore() as never, refreshTokens
    });
    const refresh = (refreshToken: string) => app.inject({
      method: "POST", url: "/auth/refresh", headers: { origin: CONFIG.API_ORIGIN }, cookies: { cogniplane_refresh: refreshToken }
    });
    const session = async (userId: string) => prepareSession(CONFIG, refreshTokens, {
      userId, tenantId: tenant.tenantId, role: "member", email: "m@example.test", amr: ["pwd"],
      securityVersion: (await identityOf(userId)).security_version
    });
    const familyOf = (refreshToken: string) => JSON.parse(Buffer.from(refreshToken.split(".")[1]!, "base64url").toString()).fid as string;

    const used = await session(member.userId);
    const unused = await session(member.userId);
    const kept = await session(member.userId);
    const owners = await session(tenant.ownerId);
    expect((await refresh(used.refreshToken)).statusCode).toBe(200);

    await removeAsOwner(tenant, member.userId);

    // No membership: the refresh is refused and its family revoked.
    const refused = await refresh(unused.refreshToken);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toEqual({ error: "not_a_member" });
    expect(await refreshTokens.isActive(familyOf(unused.refreshToken))).toBe(false);

    // Re-admission is not a feature; this row stands for one. The account has
    // ended, so a family from before the removal and a session at the
    // account's version now are both refused.
    await superuserPool().query(
      `INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES ($1, $2, 'member')`, [member.tenantId, member.userId]);
    for (const { refreshToken } of [kept, await session(member.userId)]) {
      const response = await refresh(refreshToken);
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ error: "session_revoked" });
      expect(await refreshTokens.isActive(familyOf(refreshToken))).toBe(false);
    }
    // Another member's session goes on.
    expect((await refresh(owners.refreshToken)).statusCode).toBe(200);
  });

  // Scheduled contexts: a normal chat with no execution, so no lease ends them.
  test("stops every tool context of the removed member, and only in that tenant", async () => {
    const tenant = await tenantWithOwner();
    const colleague = await activeMember(tenant);
    const member = await activeMember(tenant);
    const elsewhere = { tenantId: await seedTenant(), userId: await seedUser() };
    await seedMembership(elsewhere.tenantId, elsewhere.userId);

    const contexts = new ToolExecutionContextStore(appPool());
    const scheduledContext = async (owner: Member) => {
      const sessionId = await seedSession(owner.tenantId, owner.userId);
      const runtimeId = await seedRuntimeSession(owner.tenantId, owner.userId, sessionId);
      const context = await contexts.create({
        tenantId: owner.tenantId, sessionId, userId: owner.userId, runtimeId, runtimePolicyId: "removal-test",
        messageId: null, metadata: { turnContext: "scheduled" }, ttlMs: 300_000,
        ownerSecurityVersion: await contexts.currentOwnerSecurityVersion(owner.tenantId, owner.userId)
      });
      return { tenantId: owner.tenantId, userId: owner.userId, sessionId, toolContextId: context.toolContextId };
    };
    const targets = [await scheduledContext(member), await scheduledContext(await activeMember(tenant))];
    const others = [await scheduledContext(colleague), await scheduledContext(elsewhere)];

    const state = async (c: (typeof targets)[number]) => ({
      get: (await contexts.get(c.tenantId, c.toolContextId))?.toolContextId ?? null,
      liveness: await contexts.liveness(c.tenantId, c.toolContextId),
      extended: (await contexts.extend(c.tenantId, c.toolContextId, 300_000)) !== null,
      latest: (await contexts.findLatestActiveBySession(c.tenantId, c.sessionId))?.toolContextId ?? null
    });
    const live = (c: { toolContextId: string }) => ({ get: c.toolContextId, liveness: "live", extended: true, latest: c.toolContextId });

    for (const c of [...targets, ...others]) expect(await state(c)).toEqual(live(c));

    for (const target of targets) await removeAsOwner(tenant, target.userId);

    for (const target of targets) {
      expect(await state(target)).toEqual({ get: null, liveness: "security_change", extended: false, latest: null });
      await expect(contexts.requireOwned(target.tenantId, target.toolContextId, target.userId))
        .rejects.toBeInstanceOf(ToolContextUnavailableError);
      // A context is read only in its own tenant.
      expect(await contexts.get(elsewhere.tenantId, target.toolContextId)).toBeNull();
    }
    for (const other of others) expect(await state(other)).toEqual(live(other));
    expect(await contexts.liveness(tenant.tenantId, others[1]!.toolContextId)).toBe("ended");
  });
});

describe.skipIf(!adminDatabaseUrl())("member removal and concurrent work", () => {
  test.each([
    { first: "removal", roleStatus: 404 },
    { first: "role change", roleStatus: 200 }
  ])("a removal and a role change that wait for the same lock end with the member removed ($first first)", async ({ first, roleStatus }) => {
    const tenant = await tenantWithOwner();
    const member = await activeMember(tenant);
    const routes = await ownerRoutes(tenant);
    const calls = [() => routes.remove(member.userId), () => routes.setRole(member.userId, "admin")];
    if (first === "role change") calls.reverse();
    const started: Array<ReturnType<typeof routes.remove>> = [];

    await whileLocked(TENANT_MEMBERSHIP_LOCK_SQL, [tenant.tenantId], async (pid) => {
      for (const call of calls) {
        started.push(Promise.resolve(call()));
        await waitForBlocked(pid, started.length);
      }
    });
    const responses = await Promise.all(started);
    if (first === "role change") responses.reverse();

    const [removal, roleChange] = responses;
    expect(removal!.statusCode, removal!.body).toBe(200);
    expect(roleChange!.statusCode, roleChange!.body).toBe(roleStatus);
    expect(await rowCount("SELECT 1 FROM tenant_memberships WHERE user_id = $1", [member.userId])).toBe(0);
    expect((await identityOf(member.userId)).status).toBe("removed");
  });

  test("a turn and a job claim that wait for an open removal are refused", async () => {
    const tenant = await tenantWithOwner();
    const member = await activeMember(tenant);
    const sessionId = await seedSession(tenant.tenantId, member.userId);
    // The gate holds this role, so the removal waits after it took the
    // member's chats, membership and jobs.
    await new ProjectStore(appPool()).create(tenant.tenantId, member.userId, "Member's project");
    const settings = new UserSettingsStore(appPool(), maintenancePool());
    const saveJob = async () => {
      const jobId = randomUUID();
      await settings.createScheduledJob({
        tenantId: tenant.tenantId, jobId, userId: member.userId, jobName: "Digest", description: null,
        cronExpression: "* * * * *", timeZone: "UTC", targetType: "prompt", targetRef: null, input: { prompt: "Summarize." },
        settingsSnapshot: {}, enabled: true, nextRunAt: new Date(Date.now() - 60_000).toISOString(),
        ownerSecurityVersion: (await identityOf(member.userId)).security_version
      }, { maxActive: 0 });
      return jobId;
    };
    // The same job, without a removal, is claimed.
    expect((await settings.claimJob(tenant.tenantId, await saveJob(), randomUUID())).status).toBe("claimed");
    const jobId = await saveJob();

    const routes = await ownerRoutes(tenant);
    let removal: ReturnType<typeof routes.remove> | undefined;
    let turn: Promise<unknown> | undefined;
    let claim: ReturnType<UserSettingsStore["claimJob"]> | undefined;
    await whileLocked("SELECT 1 FROM project_memberships WHERE tenant_id = $1 AND user_id = $2 FOR UPDATE",
      [tenant.tenantId, member.userId], async (pid) => {
        removal = routes.remove(member.userId);
        void removal.then(() => undefined, () => undefined);
        await waitForBlocked(pid, 1);
        turn = new SessionExecutionStore(appPool(), "replica-b")
          .acquire({ tenantId: tenant.tenantId, sessionId, userId: member.userId }, 30_000)
          .then(() => "started", (error: { code?: string }) => error.code);
        await waitForBlocked(pid, 2);
        claim = settings.claimJob(tenant.tenantId, jobId, randomUUID());
        await waitForBlocked(pid, 3);
      });

    expect((await removal!).statusCode).toBe(200);
    expect(await turn).toBe("session_unavailable");
    expect(await claim).toEqual({ status: "not_claimed" });
    expect(await rowCount("SELECT 1 FROM session_executions WHERE session_id = $1", [sessionId])).toBe(0);
    expect(await rowCount("SELECT 1 FROM scheduled_job_runs WHERE job_id = $1", [jobId])).toBe(0);
  });
});
