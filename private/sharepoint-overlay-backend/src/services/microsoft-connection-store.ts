import {
  assertOwnerSecurityVersion,
  type AuditEventInput,
  AuditEventStore,
  isoTimestamp,
  isoTimestampOrNull,
  OAuthConnectionStoreBase,
  type OwnerConnectionRecord,
  type Pool,
  toStringArray,
  withTenantScope
} from "../../../../apps/backend/src/overlay-sdk.js";
import type {} from "../audit-event-types.js";

export type MicrosoftConnectionRecord = {
  tenantId: string;
  userId: string;
  microsoftUserId: string;
  microsoftEmail: string | null;
  microsoftDisplayName: string | null;
  tokenType: string;
  grantedScopes: string[];
  accessTokenEncrypted: string;
  accessTokenExpiresAt: string | null;
  refreshTokenEncrypted: string | null;
  refreshTokenExpiresAt: string | null;
  tokenLastRefreshedAt: string | null;
  tokenLastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

function mapMicrosoftConnection(row: Record<string, unknown>): MicrosoftConnectionRecord {
  return {
    tenantId: String(row.tenant_id),
    userId: String(row.user_id),
    microsoftUserId: String(row.microsoft_user_id),
    microsoftEmail: row.microsoft_email ? String(row.microsoft_email) : null,
    microsoftDisplayName: row.microsoft_display_name ? String(row.microsoft_display_name) : null,
    tokenType: String(row.token_type ?? "bearer"),
    grantedScopes: toStringArray(row.granted_scopes),
    accessTokenEncrypted: String(row.access_token_encrypted),
    accessTokenExpiresAt: isoTimestampOrNull(row.access_token_expires_at),
    refreshTokenEncrypted: row.refresh_token_encrypted ? String(row.refresh_token_encrypted) : null,
    refreshTokenExpiresAt: isoTimestampOrNull(row.refresh_token_expires_at),
    tokenLastRefreshedAt: isoTimestampOrNull(row.microsoft_token_last_refreshed_at),
    tokenLastUsedAt: isoTimestampOrNull(row.microsoft_token_last_used_at),
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at)
  };
}

/** A connection as its owner sees it: also when a security change suspended it. */
export type MicrosoftOwnerConnectionRecord = OwnerConnectionRecord<MicrosoftConnectionRecord>;

export class MicrosoftConnectionStore extends OAuthConnectionStoreBase<MicrosoftConnectionRecord> {
  constructor(db: Pool) {
    super(db, "user_microsoft_connections", "microsoft_token_last_used_at", mapMicrosoftConnection);
  }

  /**
   * The owner confirms the connection from a current session: store that
   * session's security version. `expectedMicrosoftUserId` is the account that
   * the owner saw, so a reconnect meanwhile is not confirmed. Returns null
   * when that account is not connected. The result stays suspended when the
   * session's version is not current. A confirm that restores the connection
   * writes `user.microsoft.confirmed` in the same transaction. Only a
   * connection with the email that Microsoft Graph returned can be confirmed:
   * a display name proves nothing to the owner.
   */
  async confirm(
    tenantId: string,
    userId: string,
    expectedMicrosoftUserId: string,
    ownerSecurityVersion: number | null
  ): Promise<MicrosoftOwnerConnectionRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const result = await client.query(
        `UPDATE user_microsoft_connections SET owner_security_version = $4
         WHERE tenant_id = $1 AND user_id = $2 AND microsoft_user_id = $3
           AND microsoft_email IS NOT NULL
         RETURNING *, ${this.suspendedSql} AS suspended`,
        [tenantId, userId, expectedMicrosoftUserId, ownerSecurityVersion]
      );
      const confirmed = this.mapOwnerRow(result.rows[0]);
      if (confirmed && !confirmed.suspended) {
        await AuditEventStore.createInTransaction(client, {
          tenantId, userId, sessionId: null, type: "user.microsoft.confirmed",
          payload: { microsoftUserId: confirmed.microsoftUserId, ownerSecurityVersion }
        });
      }
      return confirmed;
    });
  }

  async upsert(input: {
    tenantId: string;
    userId: string;
    microsoftUserId: string;
    microsoftEmail: string | null;
    microsoftDisplayName: string | null;
    tokenType: string;
    grantedScopes: string[];
    accessTokenEncrypted: string;
    accessTokenExpiresAt: string | null;
    refreshTokenEncrypted: string | null;
    refreshTokenExpiresAt: string | null;
    tokenLastRefreshedAt: string | null;
    // The security version of the session that started the authorization.
    // The callback has no session, so the write is bound to this version:
    // OwnerSecurityVersionChangedError when it is not the owner's current one.
    // Only the callback calls upsert; a token refresh uses updateRefreshedToken.
    ownerSecurityVersion: number | null;
  },
  // The connect's audit event; it commits in the connect's transaction.
  audit?: (connection: MicrosoftConnectionRecord) => AuditEventInput): Promise<MicrosoftConnectionRecord> {
    return withTenantScope(this.db, input.tenantId, async (client) => {
      await assertOwnerSecurityVersion(client, input.tenantId, input.userId, input.ownerSecurityVersion);
      const result = await client.query(
        `INSERT INTO user_microsoft_connections (
            tenant_id, user_id, microsoft_user_id, microsoft_email, microsoft_display_name,
            token_type, granted_scopes, access_token_encrypted,
            access_token_expires_at, refresh_token_encrypted, refresh_token_expires_at,
            microsoft_token_last_refreshed_at, owner_security_version
          ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13)
          ON CONFLICT (tenant_id, user_id)
          DO UPDATE SET
            microsoft_user_id = EXCLUDED.microsoft_user_id,
            microsoft_email = EXCLUDED.microsoft_email,
            microsoft_display_name = EXCLUDED.microsoft_display_name,
            token_type = EXCLUDED.token_type,
            granted_scopes = EXCLUDED.granted_scopes,
            access_token_encrypted = EXCLUDED.access_token_encrypted,
            access_token_expires_at = EXCLUDED.access_token_expires_at,
            refresh_token_encrypted = EXCLUDED.refresh_token_encrypted,
            refresh_token_expires_at = EXCLUDED.refresh_token_expires_at,
            microsoft_token_last_refreshed_at = EXCLUDED.microsoft_token_last_refreshed_at,
            owner_security_version = EXCLUDED.owner_security_version,
            updated_at = NOW()
          RETURNING *`,
        [
          input.tenantId, input.userId, input.microsoftUserId, input.microsoftEmail,
          input.microsoftDisplayName, input.tokenType,
          JSON.stringify(input.grantedScopes), input.accessTokenEncrypted,
          input.accessTokenExpiresAt, input.refreshTokenEncrypted,
          input.refreshTokenExpiresAt, input.tokenLastRefreshedAt, input.ownerSecurityVersion
        ]
      );
      const connection = mapMicrosoftConnection(result.rows[0]);
      if (audit) await AuditEventStore.createInTransaction(client, audit(connection));
      return connection;
    });
  }

  /**
   * Stores refreshed tokens only on the connection that the refresh started
   * from: the same Microsoft account and the same refresh token. Returns null
   * when a disconnect, a reconnect or another refresh happened meanwhile, so a
   * slow refresh cannot create the row again or overwrite another connection.
   * Also null when a security change suspended the connection meanwhile. The
   * stored security version does not change.
   */
  async updateRefreshedToken(input: {
    tenantId: string;
    userId: string;
    expectedMicrosoftUserId: string;
    expectedRefreshTokenEncrypted: string;
    tokenType: string;
    grantedScopes: string[];
    accessTokenEncrypted: string;
    accessTokenExpiresAt: string | null;
    refreshTokenEncrypted: string;
  }): Promise<MicrosoftConnectionRecord | null> {
    return withTenantScope(this.db, input.tenantId, async (client) => {
      const result = await client.query(
        `UPDATE user_microsoft_connections
         SET token_type = $5,
             granted_scopes = $6::jsonb,
             access_token_encrypted = $7,
             access_token_expires_at = $8,
             refresh_token_encrypted = $9,
             microsoft_token_last_refreshed_at = NOW(),
             updated_at = NOW()
         WHERE tenant_id = $1 AND user_id = $2
           AND microsoft_user_id = $3 AND refresh_token_encrypted = $4
           AND ${this.currentVersionSql}
         RETURNING *`,
        [
          input.tenantId, input.userId, input.expectedMicrosoftUserId, input.expectedRefreshTokenEncrypted,
          input.tokenType, JSON.stringify(input.grantedScopes), input.accessTokenEncrypted,
          input.accessTokenExpiresAt, input.refreshTokenEncrypted
        ]
      );
      return result.rows[0] ? mapMicrosoftConnection(result.rows[0]) : null;
    });
  }
}
