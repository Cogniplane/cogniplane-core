import { text as readText } from "node:stream/consumers";
import { Readable } from "node:stream";
import { ArtifactStore } from "./artifacts/artifact-store.js";
import { ProjectFileStore } from "./project-file-store.js";
import { SessionStore } from "./session-store.js";
import { LocalPasskeyService } from "./auth/local-passkey-service.js";
import { SoftAuthenticator } from "../test-helpers/soft-authenticator.js";
import multipart from "@fastify/multipart";
import Fastify from "fastify";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerApplicationRoutes } from "../routes/applications.js";
import { registerTeamRoutes } from "../routes/teams.js";
import { registerWorkRoutes } from "../routes/work.js";
import { LocalArtifactStorage } from "./artifacts/artifact-storage.js";
import { ApplicationStore } from "./applications/application-store.js";
import { DatasetStore } from "./applications/dataset-store.js";
import { devDataRoutes } from "../test-helpers/data-routes.js";
import { createTestConfig } from "../test-helpers/test-config.js";
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from "vitest";
import type { Pool } from "pg";
import { continuingSetup, setup } from "../integration/support/delivery.js";
import { memoryPostgres } from "../test-helpers/memory-postgres.js";
import { WorkStore } from "./work-store.js";
import { PasswordHasher } from "../lib/password-hash.js";
import { base32Decode, totpCode, totpStep } from "../lib/totp.js";
import { rotateInstallationCode } from "../scripts/installation-code.js";
import { IGNORE_SECURITY_CHANGE } from "../test-helpers/security-change.js";
import { InstallationSetup, installationOpen } from "./auth/installation-setup.js";
import { Invitations } from "./auth/invitations.js";
import { Devices } from "./auth/devices.js";
import { LocalAccountService } from "./auth/local-account-service.js";
import { LocalMfaService } from "./auth/local-mfa-service.js";
import { ProjectStore } from "./project-store.js";
import { SharingStore } from "./sharing-store.js";
import { SessionReview } from "./session-review.js";
import { TeamStore } from "./team-store.js";
import { ownerRoutes } from "../integration/support/owner-routes.js";
import { seedMembership, seedTenant, seedUser } from "../integration/support/fixtures.js";
import type { ShareChange, TeamChange } from "@cogniplane/shared-types";

let db: Pool;
vi.mock("../integration/support/database.js", () => ({
  appPool: () => db, superuserPool: () => db
}));
beforeAll(async () => { db = await memoryPostgres(); }, 60_000);
afterAll(async () => { await db?.end(); });

const origin = "https://workspace.example.test";
const secret = "workspace-setup-test-only-local-secret";
const meta = { ipAddress: null, userAgent: null };
const password = "a collection of interesting rivers";
const hasher = new PasswordHasher(2);

test("installation, invitation replacement, acceptance and device revocation work without mail", async () => {
  const invitations = new Invitations({ db, lookupDb: db, mail: null, origin });
  const installer = new InstallationSetup({ db, hasher, secret, invitations });
  const accounts = new LocalAccountService({
    db, lookupDb: db, hasher, frontendOrigin: origin, afterSecurityChange: IGNORE_SECURITY_CHANGE
  });
  const mfa = new LocalMfaService({ db, secret, issuer: "Workspace", afterSecurityChange: IGNORE_SECURITY_CHANGE });
  const enroll = async (challenge: Awaited<ReturnType<InstallationSetup["start"]>>) => {
    if (challenge.method !== "totp") throw new Error("Expected an authenticator challenge");
    return installer.enroll({ method: "totp", enrollmentToken: challenge.enrollmentToken,
      code: totpCode(base32Decode(challenge.secret), totpStep(Date.now())) });
  };
  expect(await installationOpen(db)).toBe(true);
  const setupSecret = await rotateInstallationCode(db);
  await installer.verify(setupSecret);
  const ownerEmail = "alex@example.org";
  const start = await installer.start({
    setupSecret, ownerEmail, password, ownerName: "Alex", mode: "organization", tenantName: "Orders", method: "totp"
  });
  const initial = await enroll(start);
  await installer.claim(initial.claimToken, "browser", meta);
  expect(await installationOpen(db)).toBe(false);
  await expect(installer.verify(setupSecret)).rejects.toMatchObject({ code: "setup_closed" });
  const owner = await accounts.signInWithPassword(ownerEmail, password, meta);
  const { tenantId } = owner;
  expect(owner.role).toBe("owner");
  expect(await mfa.factorState(tenantId, owner.userId)).toMatchObject({ totpEnabled: true });
  const actor = { tenantId, actorUserId: owner.userId, actorVersion: owner.securityVersion, meta };
  const email = "lee@example.org";
  const offer = { ...actor, email, role: "member" as const, destination: "/teams" };
  const first = await invitations.issue(offer);
  await expect(invitations.issue(offer)).rejects.toMatchObject({ code: "invitation_exists" });
  const next = await invitations.issue({ ...offer, replace: first });
  expect(next.revision).toBe(first.revision + 1);
  await expect(invitations.revoke(actor, first)).rejects.toMatchObject({ code: "concurrent_change" });
  const token = (url: string) => new URLSearchParams(new URL(url).hash.slice(1)).get("token")!;
  await expect(invitations.inspect(token(first.link!.url), email)).rejects.toMatchObject({ code: "link_invalid" });
  const pending = await installer.startInvitation({
    setupSecret: token(next.link!.url), email, ownerName: "Lee", password, method: "totp"
  });
  const { claimToken } = await enroll(pending);
  await installer.claim(claimToken, "browser", meta);
  await expect(installer.claim(claimToken, "browser", meta)).rejects.toMatchObject({ code: "link_invalid" });
  const member = await accounts.signInWithPassword(email, password, meta);
  expect(member).toMatchObject({ tenantId, role: "member" });
  const { userId, securityVersion } = member;
  await accounts.updateDisplayName(tenantId, userId, securityVersion, "Lee S.", meta);
  expect(await accounts.profile(tenantId, userId, securityVersion)).toMatchObject({ displayName: "Lee S.", mailboxVerified: false });
  await expect(accounts.profile(tenantId, userId, securityVersion + 1)).rejects.toMatchObject({ code: "session_changed" });
  await expect(invitations.issue({ ...offer, actorUserId: userId, actorVersion: securityVersion }))
    .rejects.toMatchObject({ code: "not_a_manager" });
  const another = await invitations.issue({ ...offer, email: "another@example.org" });
  const pendingPage = { history: false, offset: 0, search: "" };
  expect(await invitations.list(tenantId, pendingPage)).toMatchObject([{ invitationId: another.invitationId }]);
  await invitations.revoke(actor, another);
  expect(await invitations.list(tenantId, pendingPage)).toEqual([]);
  expect(await invitations.list(tenantId, { ...pendingPage, history: true })).toMatchObject([
    { status: "revoked" }, { status: "accepted" }
  ]);
  const families = { isActive: vi.fn().mockResolvedValue(true), revoke: vi.fn() };
  const devices = new Devices(db, families, null, secret);
  const here = { ...member, familyId: "active" };
  const current = await devices.remember(member, here.familyId, "Firefox/100 Linux");
  const other = await devices.remember(member, "previous", "");
  expect(await devices.list(here)).toMatchObject({ available: false, devices: expect.arrayContaining([
    expect.objectContaining({ id: current, current: true, browser: "Firefox/100 · Linux" }),
    expect.objectContaining({ id: other, current: false, browser: "Browser" })
  ]) });
  await expect(devices.change(here, { revoke: current })).rejects.toMatchObject({ code: "session_changed" });
  await expect(devices.change(here, { enabled: true })).rejects.toMatchObject({ code: "session_changed" });
  await devices.change(here, { revoke: other });
  expect(families.revoke).toHaveBeenCalledExactlyOnceWith("previous");
  expect(await devices.challenge(member)).toBeNull();

  // Simulate completed mailbox verification and capture delivery in memory.
  await db.query("UPDATE account_email_claims SET proof='mailbox_verified', proved_at=now() WHERE user_id=$1", [userId]);
  const queueLoginCode = vi.fn();
  const mailed = new Devices(db, families, { queueLoginCode }, secret);
  await mailed.change(here, { enabled: true });
  const flow = { ...member, ...await mailed.challenge(member), purpose: "email" as const, amr: [], createdAtMs: Date.now() };
  const sent = queueLoginCode.mock.calls[0]![4];
  await expect(mailed.verify(flow, "invalid")).rejects.toMatchObject({ code: "invalid_code" });
  expect(await mailed.verify(flow, sent)).toMatchObject({ userId });
  await mailed.change(here, { enabled: false });
  await expect(mailed.verify(flow, sent)).rejects.toMatchObject({ code: "session_changed" });
  const codes = await mfa.regenerateRecoveryCodes(tenantId, userId, securityVersion, meta);
  expect(await mfa.checkRecoveryCode(tenantId, userId, codes[0]!, securityVersion)).toMatchObject({ identity: { userId } });
  const nextPassword = "a collection of beautiful forests";
  const changed = await accounts.changeOwnPassword(tenantId, userId, password, nextPassword, securityVersion, meta);
  expect(changed.securityVersion).toBeGreaterThan(securityVersion);
  await expect(devices.list(here)).rejects.toMatchObject({ code: "session_changed" });
  await expect(accounts.signInWithPassword(email, password, meta)).rejects.toThrow();
  await accounts.disableMember(tenantId, userId, owner, meta);
  await expect(accounts.signInWithPassword(email, nextPassword, meta)).rejects.toThrow();
  expect(await accounts.enableMember(tenantId, userId, owner, meta)).toBe("active");
  expect(await accounts.signInWithPassword(email, nextPassword, meta)).toMatchObject({ userId });
}, 30_000);

test("a team grant, direct exception and ownership transfer stay distinct in a project", async () => {
  const tenantId = await seedTenant();
  async function person(role: "owner" | "member" | "admin") {
    const userId = await seedUser();
    await seedMembership(tenantId, userId, role);
    return { tenantId, userId, securityVersion: 0 };
  }
  const owner = await person("owner"), manager = await person("admin"), member = await person("member");
  const projects = new ProjectStore(db);
  const { projectId } = await projects.create(tenantId, owner.userId, "Orders");
  const teams = new TeamStore(db);
  async function apply(change: TeamChange, actor = owner) {
    const preview = await teams.preview(tenantId, actor, change);
    await teams.commit(tenantId, actor, change, preview.version);
  }
  await apply({ kind: "create", name: "Sales", preset: "builder" });
  await apply({ kind: "create", name: "East", preset: "consumer" });
  const directory = (await teams.directory(tenantId, owner)).teams;
  const sales = directory.find(t => t.name === "Sales")!.teamId;
  const east = directory.find(t => t.name === "East")!.teamId;
  await apply({ kind: "parent", teamId: east, parentId: sales });
  await expect(teams.preview(tenantId, owner, { kind: "parent", teamId: sales, parentId: east })).rejects.toThrow();
  const seat = { kind: "roster", teamId: east, userId: member.userId, duty: "member" } as const;
  await apply({ ...seat, action: "add" });
  const shares = new SharingStore(db);
  const actor = { ...owner, projectId };
  const access = () => shares.audience(actor);
  const save = async (change: ShareChange) => shares.change(actor, (await access()).version, change);
  const grant = { kind: "grant", role: "viewer", history: true, until: null } as const;
  const stale = (await access()).version;
  await save({ ...grant, target: "team", id: sales, recursive: true });
  await expect(shares.change(actor, stale, { ...grant, target: "person", id: member.userId })).rejects.toThrow();
  const effective = async () => (await access()).people.find(p => p.id === member.userId)?.effective;
  expect(await effective()).toBe("viewer");
  const requests = new WorkStore(db);
  const request = { projectId, role: "editor" as const, until: null, reason: "Monthly close" };
  const applicant = { ...member, projectId };
  const { id } = await shares.request(applicant, request);
  await expect(shares.request(applicant, request)).rejects.toMatchObject({ code: "request_pending" });
  expect(await requests.inbox(tenantId, member)).toContainEqual(expect.objectContaining({ kind: "pending", id }));
  await shares.request(applicant, { withdraw: id, projectId });
  const another = await shares.request(applicant, request);
  await save({ kind: "decline", id: another.id });
  const final = await shares.request(applicant, request);
  await save({ kind: "approve", id: final.id, until: null, role: "editor", history: true });
  await apply({ ...seat, action: "remove" });
  expect(await effective()).toBe("editor");
  const direct = (await access()).shares.find(s => s.userId === member.userId && s.state === "granted")!;
  await save({ kind: "revoke", id: direct.id });
  expect(await effective()).toBeFalsy();
  for (const action of ["add", "remove"] as const) {
    await apply({ kind: "personal", action, userId: member.userId, preset: "contributor" });
    await apply({ kind: "invite", action, userId: member.userId });
    const memberRow = (await teams.directory(tenantId, owner)).people.find(p => p.userId === member.userId);
    expect(!!memberRow?.canInvite).toBe(action === "add");
  }
  const sessionId = await projects.createSession(tenantId, owner.userId, projectId, "Monthly close");
  const reviews = new SessionReview(db);
  const review = await reviews.change(tenantId, manager, { purpose: "incident", sessionId: sessionId! });
  await reviews.change(tenantId, owner, { id: review.id, decision: "approve" });
  expect(await reviews.list(tenantId, manager)).toMatchObject([{ state: "approved", mine: true }]);
  const admin = await ownerRoutes({ tenantId, ownerId: owner.userId });
  expect((await admin.setRole(manager.userId, "member")).statusCode).toBe(200);
  expect(await reviews.list(tenantId, owner)).toEqual([]);
  expect((await admin.preview(member.userId)).statusCode).toBe(200);
  await save({ kind: "transfer", id: member.userId, history: true });
  expect((await shares.audience(applicant)).people.find(p => p.id === owner.userId)?.effective).toBe("editor");
}, 30_000);

test("a closed team keeps history through a delivery pause and cannot admit new readers", async () => {
  const { applicationId, tenantId, sarah, alex, store, lea, request, history, newcomer, add, commit, close,
    changeDelivery, first, read, publish, preview } = await continuingSetup();
  expect((await store.directory(tenantId, alex)).teams).toHaveLength(2);
  expect((await new WorkStore(db).list(tenantId, lea)).some(row => row.name === "Finance")).toBe(true);
  await close();
  await changeDelivery("pause");
  await commit({ ...add, teamId: "sales" });
  await read(first.publicationId, newcomer, 404);
  await changeDelivery("resume");
  await publish();
  expect(await request(sarah, history, 200)).toHaveLength(2);
  await request(newcomer, "/reports/" + applicationId, 404);
  await changeDelivery("retire");
  expect((await preview(lea)).status).toBe("retired");
  expect(await request(sarah, history, 200)).toHaveLength(2);
}, 30_000);

test("withdrawal removes a corrected edition from project links, inbox and export", async () => {
  const model = vi.fn().mockResolvedValue({ text: "2" });
  const { tenantId, sarah, lea, distribute, publish, request, history, withdrawals, applicationId } =
    await setup({ completeText: model });
  const { projectId } = await new ProjectStore(db).create(tenantId, sarah.userId, "Weekly results");
  await distribute({ permissions: ["export", "inbox", "project", "questions"] });
  await publish();
  await publish();
  const [latest, previous] = await request(sarah, history, 200);
  const edition = "/publications/" + latest.publicationId;
  const inbox = () => new WorkStore(db).inbox(tenantId, sarah);
  expect(await inbox()).toContainEqual(expect.objectContaining({ id: latest.publicationId, kind: "report" }));
  expect(await request(sarah, edition + "/export", 200)).toContain("120000");
  expect(await request(sarah, edition + "/questions", 200, { question: "How much was booked?" }))
    .toEqual({ kind: "field", index: 2 });
  const [{ version }] = await request(sarah, edition + "/projects", 200);
  await request(sarah, edition + "/projects", 200, { projectId, version });
  const links = "/projects/" + projectId + "/reports";
  expect(await request(sarah, links, 200)).toMatchObject([{ publicationId: latest.publicationId, reportId: applicationId }]);
  const scope = { kind: "publication", publicationId: latest.publicationId };
  const { impactHash } = await request(lea, withdrawals + "/preview", 200, scope);
  await request(lea, withdrawals, 204, { scope, impactHash, reason: "Correction cancelled" });
  expect(await request(sarah, links, 200)).toEqual([]);
  await request(sarah, edition + "/export", 404);
  expect(await inbox()).toContainEqual(expect.objectContaining({ id: previous.publicationId, kind: "report" }));
  expect(await inbox()).not.toContainEqual(expect.objectContaining({ id: latest.publicationId }));
}, 30_000);

test("team membership grants scoped drafting and a handover keeps the maintainer independent of the team", async () => {
  const tenantId = await seedTenant();
  const member = async (role: "owner" | "member" = "member") => {
    const userId = await seedUser();
    await seedMembership(tenantId, userId, role);
    return { tenantId, userId, role, session: { securityVersion: 0 } };
  };
  const owner = await member("owner"), manager = await member(), author = await member(), successor = await member();
  const root = await mkdtemp(join(tmpdir(), "workspace-test-"));
  const app = Fastify();
  await app.register(multipart);
  onTestFinished(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  let actor = owner;
  app.addHook("onRequest", async request => { request.auth = actor as never; });
  registerTeamRoutes(app, new TeamStore(db), async () => true);
  registerWorkRoutes(app, new WorkStore(db), new SharingStore(db), null, new SessionReview(db));
  await registerApplicationRoutes(app, {
    db, datasets: new DatasetStore(db, new LocalArtifactStorage(root)), applications: new ApplicationStore(db),
    dataRoutes: devDataRoutes(), config: createTestConfig()
  });
  async function send(who: typeof owner, url: string, status: number, payload?: object, remove = false) {
    actor = who;
    const res = await app.inject({ method: remove ? "DELETE" : payload ? "POST" : "GET", url, payload });
    expect(res.statusCode, url + " " + res.body).toBe(status);
    return res.body ? res.json() : null;
  }
  const { datasetId } = await send(owner, "/datasets", 201, { name: "Orders", sensitivity: "restricted" });
  const ds = "/datasets/" + datasetId;
  const csv = { csvText: "amount,state\n55,Booked\n30,Booked\n" };
  await send(owner, ds + "/snapshots/csv", 201, csv);
  expect((await send(owner, ds + "/grant-candidates", 200)).members).toHaveLength(4);
  await send(author, ds + "/grant-candidates", 403);
  await send(owner, ds + "/grants", 200, { userId: author.userId, role: "reader", allowPresets: true });
  await send(owner, ds + "/grants", 200, { userId: successor.userId, role: "reader" });
  const team = async (who: typeof actor, change: object) => {
    const { version } = await send(who, "/teams/preview", 200, change);
    return send(who, "/teams/changes", 200, { change, version });
  };
  await team(owner, { kind: "create", name: "Builders", preset: "builder" });
  const [{ teamId }] = (await send(owner, "/teams", 200)).teams;
  const seat = { kind: "roster", action: "add", duty: "member", teamId, userId: author.userId };
  await team(owner, { ...seat, duty: "manager", userId: manager.userId });
  expect((await team(manager, seat)).pending).toBe(true);
  expect((await send(author, "/teams", 200)).mine[0].pending).toBe(true);
  const create = { name: "Booked", slug: "booked", builderDatasetId: datasetId };
  await send(author, "/applications", 403, create);
  await send(manager, "/teams/preview", 403, { ...seat, action: "approve" });
  await team(owner, { ...seat, action: "approve" });
  expect((await send(author, "/work", 200)).some((row: { name: string }) => row.name === "Orders")).toBe(true);
  await send(author, ds + "/snapshots/csv", 403, csv);
  const { applicationId } = await send(author, "/applications", 201, create);
  const url = "/applications/" + applicationId;
  const draft = {
    sqlQuery: "SELECT SUM(amount) AS booked FROM sales WHERE state = 'Booked' ORDER BY booked",
    manifest: {
      inputs: [{ alias: "sales", datasetId, requiredColumns: ["amount", "state"] }],
      outputColumns: [{ name: "booked", type: "number" }], executor: "e2b_duckdb", limits: {}
    }
  };
  await send(author, url + "/releases", 403, { ...draft, manifest: { ...draft.manifest, executor: "local_duckdb" } });
  const { releaseId } = await send(author, url + "/releases", 201, draft);
  const submit = url + "/releases/" + releaseId + "/submit";
  await send(author, submit, 403, {});
  await send(owner, ds + "/grants", 200, { userId: author.userId, role: "reader", canBuild: true, canSubmit: true });
  await send(author, submit, 200, {});
  await send(successor, url, 404);
  await send(successor, url + "/runs", 403, {});
  const version = async () => (await send(owner, url, 200)).application.responsibilityVersion;
  const path = url + "/maintenance";
  const offer = { action: "offer", userId: successor.userId, version: await version() };
  await send(owner, path, 204, offer);
  await send(owner, path, 409, offer);
  await send(owner, path, 204, { action: "cancel", version: await version() });
  await send(owner, path, 204, { ...offer, version: await version() });
  expect((await send(successor, "/report-tasks", 200)).assignments).toHaveLength(1);
  await send(successor, path, 204, { action: "accept", version: await version() });
  await team(owner, { ...seat, action: "remove" });
  expect(await send(owner, ds + "/grants/" + author.userId, 200, undefined, true)).toEqual({ deleted: true });
  expect((await send(successor, url, 200)).application.maintainerUserId).toBe(successor.userId);
  await send(successor, ds + "/snapshots/csv", 403, csv);
  await send(owner, "/work/inbox", 200);
  await send(owner, "/work/reviews", 200);
  await send(author, "/work/reviews", 403);
  await send(owner, "/work/audience", 400);
  await send(owner, "/work/requests", 400, {});
  await send(owner, "/work/changes", 400, {});
  await send(owner, "/work/credentials", 400, {});
  await send(owner, "/work/reviews", 400, {});
}, 30_000);

test("replacement setup and password links preserve the second factor until a manager resets it", async () => {
  const tenantId = await seedTenant(), owner = await seedUser();
  await seedMembership(tenantId, owner, "owner");
  const common = { db, afterSecurityChange: IGNORE_SECURITY_CHANGE };
  const accounts = new LocalAccountService({ ...common, lookupDb: db, hasher, frontendOrigin: origin });
  const mfa = new LocalMfaService({ ...common, secret, issuer: "Workspace" });
  const site = { origin, rpId: new URL(origin).hostname };
  const keys = new LocalPasskeyService({ ...common, ...site, secret, lookupDb: db, rpName: "Workspace" });
  const email = "recovery@example.org";
  const input = { tenantId, email, displayName: null, role: "member" as const, actorUserId: owner, meta };
  const { userId, link } = await accounts.createMember(input);
  await expect(accounts.createMember(input)).rejects.toMatchObject({ code: "email_in_use" });
  expect(await accounts.getMemberState(tenantId, userId)).toMatchObject({ status: "pending_setup" });
  const reset = async () => (await accounts.resetMemberPassword(tenantId, userId, owner, meta)).link!.url.split("#token=")[1]!;
  const replacement = await reset();
  await expect(accounts.redeemLink("account_setup", link!.url.split("#token=")[1]!, password, meta))
    .rejects.toMatchObject({ code: "link_invalid" });
  await expect(accounts.redeemLink("password_reset", replacement, password, meta)).rejects.toMatchObject({ code: "link_invalid" });
  const { securityVersion } = await accounts.redeemLink("account_setup", replacement, password, meta);
  const device = new SoftAuthenticator(site);
  const options = await keys.registrationOptions(tenantId, userId, securityVersion);
  const { identity } = await keys.register({
    tenantId, userId, credential: device.register(options), expectedChallenge: options.challenge,
    expectedVersion: securityVersion, name: "Laptop", meta
  });
  expect(identity.securityVersion).toBeGreaterThan(securityVersion);
  await keys.rename(tenantId, userId, device.id, "Work laptop");
  expect(await keys.list(tenantId, userId)).toMatchObject([{ name: "Work laptop" }]);
  const changePolicy = (verified: boolean) => mfa.setPolicy(tenantId, owner, "optional", meta, { stepUpVerified: verified });
  await mfa.setPolicy(tenantId, owner, "required_for_all", meta, { stepUpVerified: false });
  expect(await mfa.getPolicy(tenantId)).toBe("required_for_all");
  await expect(changePolicy(false)).rejects.toMatchObject({ code: "policy_changed" });
  await expect(keys.remove(tenantId, userId, device.id, identity.securityVersion, meta)).rejects.toMatchObject({ code: "mfa_required" });
  const token = await reset();
  const changed = await accounts.redeemLink("password_reset", token, "a fresh collection of rivers", meta);
  await expect(accounts.redeemLink("password_reset", token, password, meta)).rejects.toMatchObject({ code: "link_invalid" });
  const signIn = async () => {
    const { challenge } = await keys.authenticationOptions();
    return keys.verifyAssertion({ credential: device.assert(challenge), expectedChallenge: challenge, meta });
  };
  expect(await signIn()).toMatchObject({ userId, securityVersion: changed.securityVersion });
  const enrollment = await mfa.startTotpEnrollment(tenantId, userId, changed.securityVersion, { familyId: "phone" });
  const code = totpCode(base32Decode(enrollment.secret), totpStep(Date.now()));
  const confirm = (familyId: string) => mfa.confirmTotpEnrollment(tenantId, userId, code, changed.securityVersion, meta, { familyId });
  await expect(confirm("other")).rejects.toMatchObject({ code: "enrollment_not_started" });
  const enrolled = await confirm("phone");
  await expect(mfa.verifyTotp(tenantId, userId, code, enrolled.identity.securityVersion)).rejects.toMatchObject({ code: "invalid_code" });
  const removed = await keys.remove(tenantId, userId, device.id, enrolled.identity.securityVersion, meta);
  expect(removed.factorsLeft).toBe(true);
  await expect(signIn()).rejects.toThrow();
  await mfa.resetMemberFactors(tenantId, userId, owner, meta);
  expect(await mfa.hasSecondFactor(tenantId, userId)).toBe(false);
  expect(await changePolicy(true)).toEqual({ previous: "required_for_all" });
  await accounts.revokeSessions(tenantId, userId, userId, meta);
  expect(await accounts.getMemberState(tenantId, userId)).toMatchObject({ status: "active" });
}, 30_000);

test("departure requires a current plan and transfers the shared project before archiving the member", async () => {
  const tenantId = await seedTenant(), ownerId = await seedUser(), userId = await seedUser();
  await seedMembership(tenantId, ownerId, "owner");
  await seedMembership(tenantId, userId, "member");
  const admin = await ownerRoutes({ tenantId, ownerId });
  const revision = async () => (await admin.preview(userId)).json().revision;
  const original = await revision();
  const projects = new ProjectStore(db);
  const { projectId } = await projects.create(tenantId, userId, "Handover");
  const archive = (revision: string, successors: object[]) => admin.archive(userId, { revision, successors });
  const transfer = { kind: "project", id: projectId, userId: ownerId };
  expect((await archive(original, [])).statusCode).toBe(409);
  const current = await revision();
  expect((await archive(current, [])).statusCode).toBe(409);
  expect((await archive(current, [{ ...transfer, userId }])).statusCode).toBe(409);
  const result = await archive(current, [transfer]);
  expect(result.statusCode, result.body).toBe(200);
  expect((await admin.archives("")).body).toContain(userId);
  expect(await projects.createSession(tenantId, ownerId, projectId, "After transfer")).toBeTruthy();
  await expect(projects.createSession(tenantId, userId, projectId, "No access")).rejects.toMatchObject({ code: "project_not_found" });
}, 30_000);

test("a shared folder keeps version history and rechecks viewer access to a pinned file", async () => {
  const tenantId = await seedTenant(), userId = await seedUser(), readerId = await seedUser();
  await seedMembership(tenantId, userId, "owner");
  await seedMembership(tenantId, readerId, "member");
  const project = await new ProjectStore(db).create(tenantId, userId, "Library");
  const actor = { tenantId, userId, projectId: project.projectId, securityVersion: 0 };
  const reader = { ...actor, userId: readerId };
  const shares = new SharingStore(db);
  await shares.change(actor, (await shares.audience(actor)).version, {
    kind: "grant", role: "viewer", history: true, until: null, target: "person", id: readerId
  });
  const files = new ProjectFileStore(db, { warn: vi.fn() });
  const root = await mkdtemp(join(tmpdir(), "shared-library-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const storage = new LocalArtifactStorage(root);
  const artifacts = new ArtifactStore(db);
  const parent = await files.createFolder(actor, "Results", null);
  const { folderId } = await files.createFolder(actor, "Weekly", parent.folderId);
  await files.renameFolder(actor, folderId, "Monthly");
  expect((await files.getFolder(reader, folderId)).ancestors).toMatchObject([{ name: "Results" }]);
  expect((await files.listFolders(reader, { q: "Month", limit: 5 })).items).toHaveLength(1);
  await expect(files.removeFolder(reader, folderId)).rejects.toMatchObject({ status: 403 });
  const add = async (name: string, content: string, target?: { fileId: string; version: { versionId: string } }) => {
    const stored = await storage.put({ storageKey: "uploads/" + content, stream: Readable.from([content]) });
    const { artifactId } = await artifacts.create({
      tenantId, userId, sessionId: project.referenceSessionId, artifactType: "upload", artifactName: name,
      mimeType: "text/plain", status: "ready", createdByType: "user", ...stored
    });
    return files.createFromArtifact(actor, {
      artifactId, kind: target ? "draft" : "published", name, folderId,
      targetFileId: target?.fileId ?? null, baseVersionId: target?.version.versionId ?? null
    }, storage, 10000);
  };
  const initial = await add("A.txt", "first");
  const { fileId } = initial;
  const other = await add("B.txt", "second");
  const page = { section: "published", folderId, q: undefined, limit: 1, sort: "name" } as const;
  const first = await files.listFilesPage(reader, page);
  expect(first.items).toMatchObject([{ fileId }]);
  expect((await files.listFilesPage(reader, { ...page, cursor: first.nextCursor! })).items).toMatchObject([{ fileId: other.fileId }]);
  await expect(files.listFilesPage(reader, { ...page, sort: "updated", cursor: first.nextCursor! })).rejects.toThrow();
  const snapshot = await files.captureRuntimeSnapshot(reader, [fileId]);
  const pinned = () => files.readRuntimeSnapshotFile({
    actor: reader, snapshot, fileId, sessionId: project.referenceSessionId, messageId: null, storage
  });
  const draft = await add("A.txt", "revision", initial);
  expect((await files.pickerPage(reader, { kind: "published", limit: 5, q: "Monthly" })).items).toHaveLength(2);
  expect((await files.pickerSelection(reader, [fileId, draft.fileId]))).toHaveLength(2);
  await expect(files.promote(reader, draft.fileId)).rejects.toMatchObject({ status: 403 });
  await files.promote(actor, draft.fileId);
  const { versions } = await files.history(reader, fileId);
  expect(versions).toHaveLength(2);
  expect(await readText((await pinned()).stream.stream)).toBe("first");
  const original = initial.version.versionId;
  await expect(files.restoreVersion(actor, fileId, original, original)).rejects.toMatchObject({ status: 409 });
  await files.restoreVersion(actor, fileId, original, versions[0]!.versionId);
  expect((await files.history(reader, fileId)).versions).toHaveLength(3);
  await files.relocate(actor, fileId, "Revised.txt", null);
  await files.trash(actor, fileId);
  expect(await files.listPublished(reader)).toHaveLength(1);
  expect(await readText((await pinned()).stream.stream)).toBe("first");
  await files.restoreTrash(actor, fileId, "Restored.txt", null);
  expect((await files.list(reader)).files).toHaveLength(2);
  await files.trash(actor, other.fileId);
  await files.permanentlyDelete(actor, other.fileId);
  await files.removeFolder(actor, folderId);
  const audience = await shares.audience(actor);
  await shares.change(actor, audience.version, { kind: "revoke", id: audience.shares.find(s => s.userId === readerId)!.id });
  await expect(pinned()).rejects.toMatchObject({ status: 404 });
  await expect(files.content(reader, fileId, original)).rejects.toMatchObject({ status: 404 });
}, 30_000);

test("personal history stays separate from shared sessions across archive and restore", async () => {
  const tenantId = await seedTenant(), userId = await seedUser(), other = await seedUser();
  await seedMembership(tenantId, userId, "owner");
  await seedMembership(tenantId, other, "member");
  const projects = new ProjectStore(db), sessions = new SessionStore(db);
  const { projectId } = await projects.create(tenantId, userId, "Orders");
  await projects.createSession(tenantId, userId, projectId, "Monthly order review");
  const { sessionId } = await sessions.create(tenantId, userId, "Personal");
  const args = [tenantId, sessionId, userId] as const;
  expect(await sessions.getReadable(tenantId, sessionId, other)).toBeNull();
  expect(await sessions.getOwned(...args)).toMatchObject({ sessionId });
  expect(await sessions.renameIfCurrent(...args, "Personal", "Order review")).toBeTruthy();
  expect(await sessions.renameIfCurrent(...args, "Personal", "Stale title")).toBeNull();
  expect(await sessions.rename(tenantId, sessionId, other, "Other")).toBeNull();
  const page = { limit: 1, search: "order" };
  const first = await sessions.listPage(tenantId, userId, page);
  const cursor = JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString());
  const next = await sessions.listPage(tenantId, userId, { ...page, cursor });
  expect(next.sessions).toHaveLength(1);
  expect(next.sessions[0]!.sessionId).not.toBe(first.sessions[0]!.sessionId);
  expect((await sessions.listPage(tenantId, userId, { personalOnly: true })).sessions).toMatchObject([{ sessionId }]);
  expect((await sessions.listPage(tenantId, userId, { projectId, purposes: ["normal"] })).sessions).toHaveLength(1);
  await sessions.setArchived(...args, true);
  expect(await sessions.setArchived(...args, true)).toMatchObject({ session: { status: "archived" } });
  await sessions.remove(...args);
  expect((await sessions.listPage(tenantId, userId, { ids: [sessionId], status: "deleted" })).sessions).toHaveLength(1);
  expect(await sessions.restoreDeleted(tenantId, sessionId, other)).toBeNull();
  expect(await sessions.restoreDeleted(...args)).toMatchObject({ status: "archived" });
  expect(await sessions.setArchived(...args, false)).toMatchObject({ session: { status: "active" } });
}, 30_000);
