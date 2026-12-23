import { type Pool, withTenantScope } from "../../lib/db.js";
import type { TenantMembershipRole } from "../tenant-member-store.js";

/**
 * Creates the user, the account and the membership of a development person,
 * when they do not exist. Every member has an account, also in
 * `AUTH_MODE=dev-headers`, where the request headers name the user. The
 * account has no password, so nobody can sign in with it. Development only:
 * `server.ts` (dev-headers) and `scripts/seed-dev-data.ts` call it.
 */
export async function ensureDevAccount(
  db: Pool,
  person: { tenantId: string; userId: string; role: TenantMembershipRole; email?: string; displayName?: string }
): Promise<void> {
  await withTenantScope(db, person.tenantId, async (client) => {
    await client.query(
      `INSERT INTO users (user_id, email, display_name) VALUES ($1, $2, $3) ON CONFLICT (user_id) DO NOTHING`,
      [person.userId, person.email ?? null, person.displayName ?? null]
    );
    await client.query(
      `INSERT INTO local_identities (tenant_id, user_id, status) VALUES ($1, $2, 'active') ON CONFLICT (tenant_id, user_id) DO NOTHING`,
      [person.tenantId, person.userId]
    );
    await client.query(
      `INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT (tenant_id, user_id) DO NOTHING`,
      [person.tenantId, person.userId, person.role]
    );
  });
}
