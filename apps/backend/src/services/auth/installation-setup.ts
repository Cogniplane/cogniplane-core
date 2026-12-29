import type { Invitations } from "./invitations.js";
import type { InvitationStart, InstallationStart, InstallationChallenge, InstallationEnroll, InstallationRecovery } from "@cogniplane/shared-types";
import { generateRegistrationOptions, type RegistrationResponseJSON } from "@simplewebauthn/server";

import { decrypt, encrypt } from "../../lib/crypto-utils.js";
import { type Pool, withTenantScope } from "../../lib/db.js";
import { DERIVED_SECRET_LABELS, deriveSecret } from "../../lib/derived-secrets.js";
import { parseEmail } from "../../lib/email-address.js";
import type { PasswordHasher } from "../../lib/password-hash.js";
import { checkPasswordPolicy, normalizePassword } from "../../lib/password-policy.js";
import { generateRecoveryCodes, RECOVERY_CODE_KEY_LABEL } from "../../lib/recovery-codes.js";
import { generateTotpSecret, matchTotp, otpauthUri } from "../../lib/totp.js";
import { uuidv7 } from "../../lib/uuid.js";
import { AuditEventStore } from "../audit-event-store.js";
import { createAccount, reserveEmail, slugFor } from "./account-store.js";
import { auditInput, hashActionToken, LocalAccountError, type LocalSessionIdentity, type RequestMeta } from "./local-account-service.js";
import { insertPasskey, userHandleOf, verifyNewPasskey, type NewPasskey } from "./local-passkey-service.js";

type Owner = {
  invitation?: boolean; proof: string; expires: number; tenantId: string; userId: string; tenantName: string;
  mode: InstallationStart["mode"]; email: string; displayName: string | null; passwordHash: string;
};
type Pending = { stage: "enroll"; owner: Owner; method: "totp" | "passkey"; challenge: string };
type Ready = {
  stage: "claim"; owner: Owner; hashes: string[];
  factor: { method: "totp"; secret: string; step: number } | { method: "passkey"; passkey: NewPasskey };
};
type Site = { origin: string; rpId: string; rpName: string };

export async function installationOpen(db: Pool, proof: string | null = null): Promise<boolean> {
  // Installation state has no tenant. The function exposes only a boolean.
  return (await db.query("SELECT public.installation_open($1) AS open", [proof])).rows[0].open;
}

// The short-lived tokens contain only server-generated enrollment state.
// They are authenticated, purpose-specific and stay in browser memory. No
// organization, login flow or recoverable credential exists before claim.
export class InstallationSetup {
  private readonly tokenKey: string;

  constructor(private readonly deps: { db: Pool; hasher: PasswordHasher; secret: string; site?: Site; invitations?: Invitations }) {
    this.tokenKey = deriveSecret(deps.secret, DERIVED_SECRET_LABELS.installation);
  }

  private seal(state: Pending | Ready): string {
    return encrypt(JSON.stringify(state), this.tokenKey);
  }

  private read(token: string): Pending | Ready {
    try {
      const state = JSON.parse(decrypt(token, this.tokenKey)) as Pending | Ready;
      if (state.owner.expires > Date.now()) return state;
    } catch {
      // Invalid, expired and rotated proofs all require starting again.
    }
    throw new LocalAccountError("setup_invalid");
  }

  private async check(proof: string) {
    if (!await installationOpen(this.deps.db, proof)) {
      throw new LocalAccountError(await installationOpen(this.deps.db) ? "setup_invalid" : "setup_closed");
    }
  }

  async verify(setupSecret: string): Promise<void> {
    await this.check(hashActionToken(setupSecret));
  }

  async start(input: InstallationStart): Promise<InstallationChallenge> {
    const proof = hashActionToken(input.setupSecret);
    await this.check(proof);
    return this.prepare(input, proof);
  }

  async startInvitation(input: InvitationStart) {
    if (!this.deps.invitations) throw new LocalAccountError("link_invalid");
    const { tenantId, proof, offer } = await this.deps.invitations.inspect(input.setupSecret, input.email);
    return this.prepare({ ...input, ownerEmail: offer.email, tenantName: offer.tenant_name, mode: "organization" }, proof, tenantId, offer.return_user_id);
  }

  private async prepare(input: InstallationStart, proof: string, invitedTenant?: string, returning?: string | null): Promise<InstallationChallenge> {
    const email = parseEmail(input.ownerEmail);
    if (!email) throw new LocalAccountError("email_invalid");
    const violation = checkPasswordPolicy(input.password, { email });
    if (violation) throw new LocalAccountError(violation);
    const owner: Owner = {
      proof, expires: Date.now() + 10 * 60_000, invitation: !!invitedTenant, tenantId: invitedTenant ?? uuidv7(), userId: returning ?? uuidv7(),
      tenantName: input.tenantName, mode: input.mode, email, displayName: input.ownerName,
      passwordHash: await this.deps.hasher.hash(normalizePassword(input.password))
    };
    const { method } = input;
    if (method === "passkey") {
      const { site } = this.deps;
      if (!site) throw new LocalAccountError("passkey_not_accepted");
      const options = await generateRegistrationOptions({
        rpName: site.rpName, rpID: site.rpId, userName: email, userID: userHandleOf(owner.userId),
        userDisplayName: owner.displayName ?? email, attestationType: "none",
        authenticatorSelection: { residentKey: "required", userVerification: "required" }
      });
      return { method, options: { ...options }, enrollmentToken: this.seal({ stage: "enroll", owner, method, challenge: options.challenge }) };
    }
    const secret = generateTotpSecret();
    return {
      method, secret, otpauthUri: otpauthUri({ issuer: "Cogniplane", account: email, secret }),
      enrollmentToken: this.seal({ stage: "enroll", owner, method, challenge: secret })
    };
  }

  async enroll(input: InstallationEnroll): Promise<InstallationRecovery> {
    const state = this.read(input.enrollmentToken);
    if (state.stage !== "enroll" || state.method !== input.method) throw new LocalAccountError("setup_invalid");
    const { owner, challenge } = state;
    if (owner.invitation) {
      const invitations = this.deps.invitations;
      if (!invitations) throw new LocalAccountError("link_invalid");
      await withTenantScope(this.deps.db, owner.tenantId, client =>
        invitations.lock(client, owner.tenantId, owner.proof, owner.email));
    } else await this.check(owner.proof);
    let factor: Ready["factor"];
    if (input.method === "totp") {
      const step = matchTotp(challenge, input.code, Date.now());
      if (step === null) throw new LocalAccountError("invalid_code");
      factor = { method: "totp", step, secret: challenge };
    } else {
      if (!this.deps.site) throw new LocalAccountError("passkey_not_accepted");
      const passkey = await verifyNewPasskey(this.deps.site, {
        credential: input.credential as RegistrationResponseJSON, expectedChallenge: challenge
      });
      factor = { method: "passkey", passkey };
    }
    const codes = generateRecoveryCodes(this.deps.secret);
    return {
      claimToken: this.seal({ stage: "claim", owner, factor, hashes: codes.map(c => c.hash) }),
      recoveryCodes: codes.map(c => c.code)
    };
  }

  async claim(token: string, channel: "browser" | "cli", meta: RequestMeta) {
    const state = this.read(token);
    if (state.stage !== "claim") throw new LocalAccountError("setup_invalid");
    const { owner, factor, hashes } = state;
    const { tenantId, userId, email, displayName } = owner;
    if (factor.method === "passkey" && !this.deps.site) throw new LocalAccountError("passkey_not_accepted");
    return withTenantScope(this.deps.db, tenantId, async client => {
      const invitations = this.deps.invitations;
      if (owner.invitation && (!invitations || channel !== "browser")) throw new LocalAccountError("link_invalid");
      const offer = owner.invitation ? await invitations!.lock(client, tenantId, owner.proof, email) : null;
      if (!offer) {
        const result = await client.query("SELECT public.claim_installation($1,$2,$3,$4,$5) AS claimed",
          [owner.proof, tenantId, userId, owner.tenantName, slugFor(owner.tenantName)]);
        if (!result.rows[0].claimed) {
          const open = (await client.query("SELECT public.installation_open(NULL) AS open")).rows[0].open;
          throw new LocalAccountError(open ? "setup_invalid" : "setup_closed");
        }
      }
      let securityVersion = 0;
      if (offer?.return_user_id) {
        if (offer.return_user_id !== userId || offer.return_version === null) throw new LocalAccountError("link_invalid");
        securityVersion = offer.return_version;
        // Never revive pre-archive sessions or a connection left behind by
        // a failed post-commit provider cleanup.
        const restored = await client.query(`UPDATE accounts SET status='active',mfa_enrollment_required=false,updated_at=now()
          WHERE tenant_id=$1 AND user_id=$2 AND status='removed' AND security_version=$3
          AND NOT EXISTS (SELECT FROM user_github_connections WHERE tenant_id=$1 AND user_id=$2)
          AND NOT EXISTS (SELECT FROM user_microsoft_connections WHERE tenant_id=$1 AND user_id=$2)
          AND NOT EXISTS (SELECT FROM user_notion_connections WHERE tenant_id=$1 AND user_id=$2)
          AND NOT EXISTS (SELECT FROM user_jira_connections WHERE tenant_id=$1 AND user_id=$2)
          AND NOT EXISTS (SELECT FROM user_jira_cleanups WHERE tenant_id=$1 AND user_id=$2)
          AND NOT public.has_platform_assignment($2)`, [tenantId,userId,securityVersion]);
        if (!restored.rowCount) throw new LocalAccountError("account_state_conflict");
      } else {
        if (!await reserveEmail(client, email)) throw new LocalAccountError(offer ? "link_invalid" : "email_in_use");
        await client.query("INSERT INTO users (user_id, email, display_name) VALUES ($1,$2,$3)", [userId, email, displayName]);
        await createAccount(client, tenantId, userId, offer ? "invitation" : "installation");
      }
      if (!offer) await client.query("UPDATE accounts SET setup_mode = $3 WHERE tenant_id = $1 AND user_id = $2", [tenantId, userId, owner.mode]);
      const role = offer?.role ?? "owner";
      await client.query("INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES ($1,$2,$3)", [tenantId, userId, role]);
      if (offer?.return_user_id && displayName) {
        await client.query("SELECT public.set_account_display_name($1,$2,$3)", [userId,securityVersion,displayName]);
      }
      await client.query("INSERT INTO local_passwords (tenant_id,user_id,password_hash) VALUES ($1,$2,$3)", [tenantId, userId, owner.passwordHash]);
      if (factor.method === "totp") {
        await client.query(
          `INSERT INTO user_totp_factors (tenant_id,user_id,secret_encrypted,confirmed_at,last_used_step)
           VALUES ($1,$2,$3,now(),$4)`, [tenantId, userId, encrypt(factor.secret, this.deps.secret), factor.step]);
      } else {
        await insertPasskey(client, tenantId, userId, factor.passkey, "Passkey 1");
      }
      await client.query(
        `INSERT INTO user_recovery_codes (tenant_id,user_id,code_hash,key_label)
         SELECT $1,$2,unnest($3::text[]),$4`, [tenantId, userId, hashes, RECOVERY_CODE_KEY_LABEL]);
      if (offer) await invitations!.consume(client, tenantId, offer, userId, meta);
      else await AuditEventStore.createInTransaction(client, auditInput(tenantId, userId, "auth.installation_claimed", {
        channel, mode: owner.mode, method: factor.method, assignment: "platform_admin"
      }, meta));
      const currentName = offer?.return_user_id && !displayName
        ? (await client.query("SELECT display_name FROM users WHERE user_id=$1", [userId])).rows[0].display_name
        : displayName;
      const identity: LocalSessionIdentity = { tenantId, userId, email, displayName: currentName, role, securityVersion };
      return { identity, method: factor.method };
    });
  }
}
