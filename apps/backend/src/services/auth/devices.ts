import { randomUUID, randomInt, createHmac, timingSafeEqual } from "node:crypto";
import type { PoolClient } from "pg";
import { withTenantScope, type Pool } from "../../lib/db.js";
import { AuditEventStore } from "../audit-event-store.js";
import type { RefreshTokenRotationService } from "./refresh-token-rotation-service.js";
import type { MailOutbox } from "../mail/mail-outbox.js";
import { LocalAccountError, type LocalSessionIdentity } from "./local-account-service.js";
import { assertUsable, lockIdentityForMfa, sessionIdentity } from "./local-mfa-service.js";
import type { LoginFlow } from "./login-flow-store.js";

type Identity = Pick<LocalSessionIdentity, "tenantId" | "userId" | "securityVersion">;
type Actor = Identity & { familyId: string };
function digest(secret: string, nonce: string, code: string) {
  return createHmac("sha256", secret)
    .update("mail-login:" + nonce + ":" + code)
    .digest();
}

export class Devices {
  constructor(
    private readonly db: Pool,
    private readonly families: Pick<RefreshTokenRotationService, "isActive" | "revoke">,
    private readonly mail: Pick<MailOutbox, "queueLoginCode"> | null,
    private readonly secret: string
  ) {}
  async remember(who: Identity, familyId: string, agent: string, tx?: PoolClient) {
    const id = randomUUID();
    const browser = agent.match(/(?:Edg|Firefox|Chrome|Version|Safari)\/[0-9]+/)?.[0] ?? "Browser";
    const platform = agent.match(/Windows|Android|iPhone|iPad|Macintosh|Linux/)?.[0] ?? "";
    const save = (db: PoolClient) =>
      db.query(
        `INSERT INTO device_sessions(tenant_id,user_id,device_id,family_id,security_version,browser)
    VALUES($1,$2,$3,$4,$5,$6)`,
        [who.tenantId, who.userId, id, familyId, who.securityVersion, [browser, platform].filter(Boolean).join(" · ")]
      );
    if (tx) await save(tx);
    else await withTenantScope(this.db, who.tenantId, save);
    return id;
  }
  private async settings(db: PoolClient, actor: Identity) {
    const row = (
      await db.query(
        `SELECT a.email_login_code AS enabled, EXISTS(SELECT FROM account_email_claims c
    WHERE c.tenant_id=a.tenant_id AND c.user_id=a.user_id AND c.proof='mailbox_verified') AS verified
    FROM accounts a WHERE a.tenant_id=$1 AND a.user_id=$2 AND a.security_version=$3 AND a.status='active' FOR SHARE`,
        [actor.tenantId, actor.userId, actor.securityVersion]
      )
    ).rows[0];
    if (!row) throw new LocalAccountError("session_changed");
    return { enabled: Boolean(row.enabled), available: Boolean(this.mail && row.verified) };
  }
  async list(actor: Actor) {
    const { tenantId, userId, securityVersion } = actor;
    const { settings, rows } = await withTenantScope(this.db, tenantId, async (db) => ({
      settings: await this.settings(db, actor),
      rows: (
        await db.query("SELECT * FROM device_sessions WHERE tenant_id=$1 AND user_id=$2 ORDER BY started_at DESC", [
          tenantId,
          userId
        ])
      ).rows
    }));
    const devices = [];
    let ended = 0;
    for (let n = 0; n < rows.length; n += 32) {
      const batch = await Promise.all(
        rows.slice(n, n + 32).map(async (row) => ({
          id: row.device_id,
          browser: row.browser,
          startedAt: row.started_at.toISOString(),
          current: row.family_id === actor.familyId,
          active: row.security_version === securityVersion && (await this.families.isActive(row.family_id))
        }))
      );
      for (const device of batch) if (device.active || ended++ < 25) devices.push(device);
    }
    return { ...settings, devices };
  }
  async change(actor: Actor, input: { revoke: string } | { enabled: boolean }) {
    const { tenantId, userId } = actor;
    await withTenantScope(this.db, tenantId, async (db) => {
      const identity = await lockIdentityForMfa(db, tenantId, userId);
      assertUsable(identity, actor.securityVersion);
      const settings = await this.settings(db, actor);
      if ("revoke" in input) {
        const row = (
          await db.query("SELECT family_id FROM device_sessions WHERE tenant_id=$1 AND user_id=$2 AND device_id=$3", [
            tenantId,
            userId,
            input.revoke
          ])
        ).rows[0];
        if (!row || row.family_id === actor.familyId) throw new LocalAccountError("session_changed");
        await this.families.revoke(row.family_id);
      } else {
        if (input.enabled && !settings.available) throw new LocalAccountError("session_changed");
        await db.query("UPDATE accounts SET email_login_code=$3 WHERE tenant_id=$1 AND user_id=$2", [
          tenantId,
          userId,
          input.enabled
        ]);
      }
      await AuditEventStore.createInTransaction(db, {
        tenantId,
        userId,
        sessionId: null,
        type: "revoke" in input ? "auth.sessions_revoked" : "auth.email_code_changed",
        payload: { ...input }
      });
    });
  }
  async challenge(identity: LocalSessionIdentity) {
    const { tenantId, userId, email } = identity;
    return withTenantScope(this.db, tenantId, async (db) => {
      const settings = await this.settings(db, identity);
      if (!settings.enabled) return null;
      if (!this.mail || !settings.available) throw new LocalAccountError("session_changed");
      const code = randomInt(100000, 1000000).toString();
      const emailNonce = randomUUID();
      await this.mail.queueLoginCode(db, tenantId, userId, email, code);
      return { emailNonce, emailDigest: digest(this.secret, emailNonce, code).toString("hex") };
    });
  }
  async verify(flow: LoginFlow, code: string) {
    if (
      !flow.emailNonce ||
      !flow.emailDigest ||
      !timingSafeEqual(digest(this.secret, flow.emailNonce, code), Buffer.from(flow.emailDigest, "hex"))
    )
      throw new LocalAccountError("invalid_code");
    return withTenantScope(this.db, flow.tenantId, async (db) => {
      const account = await lockIdentityForMfa(db, flow.tenantId, flow.userId);
      assertUsable(account, flow.securityVersion);
      if (account.email !== flow.email || !(await this.settings(db, flow)).enabled)
        throw new LocalAccountError("session_changed");
      return sessionIdentity(flow.tenantId, flow.userId, account, flow.securityVersion);
    });
  }
}
