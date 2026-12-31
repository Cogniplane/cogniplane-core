import { type Pool, withTenantScope } from "../lib/db.js";
import { sessionReadAccessSql } from "./session-access.js";
import { AuditEventStore, type AuditEventInput } from "./audit-event-store.js";

import type { TenantMemberRecord } from "./admin-config-records.js";
import { mapTenantMember } from "./admin-config-store-mappers.js";

export type TenantMembershipRole = "owner" | "admin" | "member";

/**
 * What sign-in needs to know about one membership. `getRole` answers "is this
 * user a member"; this answers "may this user's token act in this tenant".
 * See docs/architecture/auth.md.
 */
export type LocalAccountStatus = "pending_setup" | "active" | "disabled" | "removed";

export type TenantAuthState = {
  role: TenantMembershipRole;
  accountStatus: LocalAccountStatus;
  /** Every token of a session must carry this value. */
  securityVersion: number;
};

function isLocalStatus(value: unknown): value is LocalAccountStatus {
  return value === "pending_setup" || value === "active" || value === "disabled" || value === "removed";
}

const AUTH_STATE_SQL = `
  SELECT tm.role, li.status AS account_status, li.security_version
  FROM tenant_memberships tm
  JOIN accounts li ON li.tenant_id = tm.tenant_id AND li.user_id = tm.user_id
  WHERE tm.tenant_id = $1
    AND tm.user_id = $2
  LIMIT 1
`;

type AuthStateRow = {
  role: string;
  account_status: string;
  security_version: number;
};

function mapAuthState(row: AuthStateRow | undefined): TenantAuthState | null {
  if (!row) return null;
  const { role, account_status: accountStatus, security_version: securityVersion } = row;
  if (role !== "owner" && role !== "admin" && role !== "member") return null;
  // An unknown value means a schema this code does not know. Refuse.
  if (!isLocalStatus(accountStatus) || typeof securityVersion !== "number") return null;
  return { role, accountStatus, securityVersion };
}

/**
 * The membership read of the request middleware (`lib/auth-jwt.ts`) and of
 * `/auth/refresh`. Both run before the tenant context exists, so they use the
 * maintenance pool (`privilegedDb`).
 *
 * That role bypasses RLS: `app.current_tenant_id` has no effect on it, and the
 * `tm.tenant_id = $1` and `tm.user_id = $2` predicates of `AUTH_STATE_SQL` are
 * the tenant boundary. A single statement reads one snapshot. So the read runs
 * without `withTenantScope`: one round trip per request, not four (BEGIN,
 * set_config, SELECT, COMMIT).
 *
 * Each call reads the database, with no cache. A change of membership, role,
 * local account status or security version applies to the next request.
 *
 * On the app_user pool, RLS hides every membership row from this read, so it
 * returns null and the caller refuses the token. Use
 * `TenantMemberStore.getAuthState` there.
 */
export class PrivilegedAuthStateLookup {
  constructor(private readonly privilegedDb: Pool) {}

  async getAuthState(tenantId: string, userId: string): Promise<TenantAuthState | null> {
    const result = await this.privilegedDb.query<AuthStateRow>(AUTH_STATE_SQL, [tenantId, userId]);
    return mapAuthState(result.rows[0]);
  }
}

export class TenantMemberStore {
  constructor(private readonly db: Pool) {}

  /**
   * Returns the role of `userId` in `tenantId`, or null if no membership row
   * exists. Person access (`person-access-service.ts`) uses it to ask "is
   * this user a member". Request admission uses `PrivilegedAuthStateLookup`.
   */
  async getRole(tenantId: string, userId: string): Promise<TenantMembershipRole | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const result = await client.query<{ role: string }>(
        `
          SELECT role
          FROM tenant_memberships
          WHERE tenant_id = $1
            AND user_id = $2
          LIMIT 1
        `,
        [tenantId, userId]
      );
      const row = result.rows[0];
      if (!row) return null;
      const role = row.role;
      if (role === "owner" || role === "admin" || role === "member") return role;
      return null;
    });
  }

  /**
   * Membership role plus the state of the account, in one query, or null if
   * no membership row exists. It runs in the tenant scope, so on the app_user
   * pool RLS also limits it to `tenantId`. The request middleware and refresh
   * use `PrivilegedAuthStateLookup`, which runs the same SQL and mapping
   * without the transaction.
   */
  async getAuthState(tenantId: string, userId: string): Promise<TenantAuthState | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const result = await client.query<AuthStateRow>(AUTH_STATE_SQL, [tenantId, userId]);
      return mapAuthState(result.rows[0]);
    });
  }

  /**
   * The role of a member whose account is active, or null. Runtime admission uses it: work for a disabled or not yet set up
   * local account is refused, also on a replica that did not see the change.
   * `getRole` keeps answering "is this user a member" for admin screens.
   */
  async getActiveRole(tenantId: string, userId: string): Promise<TenantMembershipRole | null> {
    const state = await this.getAuthState(tenantId, userId);
    return state?.accountStatus === "active" ? state.role : null;
  }

  /** Read the caller's active membership and session access in the same snapshot.
   * Each runtime guard checks again, including after a tool or approval wait. */
  async getRuntimeSessionAccess(tenantId: string, sessionId: string, userId: string) {
    return withTenantScope(this.db, tenantId, async (client) => {
      const result = await client.query<AuthStateRow & { project_id: string | null }>(
        `SELECT member.*, s.project_id
         FROM sessions s CROSS JOIN (${AUTH_STATE_SQL}) member
         WHERE s.tenant_id = $1 AND s.session_id = $3
           AND s.status = 'active' AND s.purpose <> 'project_reference'
           AND ${sessionReadAccessSql("s", "$2")}`,
        [tenantId, userId, sessionId]
      );
      const row = result.rows[0];
      return row && mapAuthState(row)?.accountStatus === "active" ? { projectId: row.project_id } : null;
    });
  }

  async listTenantMembers(tenantId: string): Promise<TenantMemberRecord[]> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const result = await client.query(
        `
          SELECT
            tm.tenant_id,
            tm.user_id,
            tm.role,
            tm.is_beta_tester,
            tm.created_at,
            tm.updated_at,
            u.email,
            u.display_name,
            li.status AS account_status,
            (SELECT proposer.user_id FROM tenant_memberships proposer JOIN accounts source USING (tenant_id,user_id)
              WHERE proposer.tenant_id=tm.tenant_id AND proposer.user_id=tm.ownership_request_by
                AND proposer.role='owner' AND source.status='active' AND source.security_version=tm.ownership_request_version
                AND li.status='active' AND li.security_version=tm.ownership_target_version
                AND tm.ownership_request_at>now()-interval '24 hours') AS ownership_requested_by,
            EXISTS (
              SELECT 1 FROM user_totp_factors f
              WHERE f.tenant_id = tm.tenant_id AND f.user_id = tm.user_id AND f.confirmed_at IS NOT NULL
            ) OR EXISTS (
              SELECT 1 FROM user_passkeys p WHERE p.tenant_id = tm.tenant_id AND p.user_id = tm.user_id
            ) AS mfa_enabled,
            (SELECT count(*) FROM user_passkeys p WHERE p.tenant_id = tm.tenant_id AND p.user_id = tm.user_id)::int AS passkey_count,
            le.kind AS link_email_kind,
            le.status AS link_email_status,
            le.updated_at AS link_email_updated_at,
            le.last_error AS link_email_error
          FROM tenant_memberships tm
          JOIN users u ON u.user_id = tm.user_id
          JOIN accounts li ON li.tenant_id = tm.tenant_id AND li.user_id = tm.user_id
          -- The latest email that carried a link to this account (email on only).
          LEFT JOIN LATERAL (
            SELECT o.kind, o.status, o.updated_at, o.last_error
            FROM email_outbox o
            WHERE o.tenant_id = tm.tenant_id AND o.user_id = tm.user_id
              AND o.kind IN ('account_setup_link', 'password_reset_link')
            ORDER BY o.created_at DESC, o.email_id DESC
            LIMIT 1
          ) le ON true
          WHERE tm.tenant_id = $1
          ORDER BY u.display_name ASC NULLS LAST, u.email ASC
        `,
        [tenantId]
      );

      return result.rows.map((row) => mapTenantMember(row));
    });
  }

  async setUserBetaTester(
    tenantId: string,
    userId: string,
    isBetaTester: boolean,
    // The change's audit event; it commits in the change's transaction.
    audit?: (member: TenantMemberRecord) => AuditEventInput
  ): Promise<TenantMemberRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const result = await client.query(
        `
          UPDATE tenant_memberships
          SET is_beta_tester = $3, updated_at = NOW()
          WHERE tenant_id = $1
            AND user_id = $2
          RETURNING tenant_id, user_id, role, is_beta_tester, created_at, updated_at
        `,
        [tenantId, userId, isBetaTester]
      );

      if (!result.rows[0]) {
        return null;
      }

      const membershipRow = result.rows[0] as Record<string, unknown>;

      const userResult = await client.query(
        `SELECT email, display_name FROM users WHERE user_id = $1 LIMIT 1`,
        [userId]
      );

      const userRow = userResult.rows[0] as Record<string, unknown> | undefined;

      const member = mapTenantMember({
        ...membershipRow,
        email: userRow?.email ?? null,
        display_name: userRow?.display_name ?? null
      });
      if (audit) await AuditEventStore.createInTransaction(client, audit(member));
      return member;
    });
  }

  async isUserBetaTester(tenantId: string, userId: string): Promise<boolean> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const result = await client.query(
        `
          SELECT is_beta_tester
          FROM tenant_memberships
          WHERE tenant_id = $1
            AND user_id = $2
          LIMIT 1
        `,
        [tenantId, userId]
      );

      return result.rows[0] ? Boolean(result.rows[0].is_beta_tester) : false;
    });
  }
}
