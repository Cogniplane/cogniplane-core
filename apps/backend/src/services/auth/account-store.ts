import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";

// The owner eligibility check and the account insert use the same status.
export const NEW_ACCOUNT_STATUS = "pending_setup";

// The same reservation lock protects registration and operator address
// changes. The unique key on users also covers profiles without an account.
export async function reserveEmail(client: PoolClient, email: string): Promise<boolean> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('users:email_key:' || lower(btrim($1))))`, [email]);
  const taken = await client.query(`SELECT 1 FROM users WHERE email_key = lower(btrim($1)) LIMIT 1`, [email]);
  return !taken.rowCount;
}

/** A method belongs to the account, never directly to a membership. */
export async function hasSignInMethod(client: PoolClient, tenantId: string, userId: string): Promise<boolean> {
  const result = await client.query(
    `SELECT 1 FROM local_passwords WHERE tenant_id = $1 AND user_id = $2
     UNION ALL SELECT 1 FROM user_passkeys WHERE tenant_id = $1 AND user_id = $2 LIMIT 1`,
    [tenantId, userId]
  );
  return Boolean(result.rowCount);
}

export async function createAccount(
  client: PoolClient, tenantId: string, userId: string, source: "operator" | "manager" | "development" | "installation" | "invitation"
): Promise<void> {
  const created = await client.query(
    `INSERT INTO accounts (tenant_id, user_id, status) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, user_id) DO NOTHING`,
    [tenantId, userId, source === "development" || source === "installation" || source === "invitation" ? "active" : NEW_ACCOUNT_STATUS]
  );
  if (!created.rowCount) {
    if (source === "development") return;
    throw new Error("Account already exists.");
  }
  await client.query(
    `INSERT INTO account_email_claims (tenant_id, user_id, email_key, proof, proved_at)
     SELECT $1, user_id, email_key, $3, CASE WHEN $3 = 'operator_attested' THEN now() END
     FROM users WHERE user_id = $2 AND email_key IS NOT NULL`,
    [tenantId, userId, source === "operator" || source === "installation" ? "operator_attested" : "unverified"]
  );
}

/**
 * SQL condition: the identity `li` has a second factor. Used where many
 * identities are checked at once (policy changes, the members list).
 */
export const HAS_SECOND_FACTOR_SQL = `(
  EXISTS (SELECT 1 FROM user_totp_factors f WHERE f.tenant_id = li.tenant_id AND f.user_id = li.user_id AND f.confirmed_at IS NOT NULL)
  OR EXISTS (SELECT 1 FROM user_passkeys p WHERE p.tenant_id = li.tenant_id AND p.user_id = li.user_id)
)`;

export function slugFor(name: string): string {
  const base = name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  // A random suffix keeps slugs unique without a lookup race.
  return `${base || "tenant"}-${randomBytes(3).toString("hex")}`;
}
