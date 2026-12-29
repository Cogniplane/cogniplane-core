import { type Pool, withTenantScope } from "../../lib/db.js";
import { AuditEventStore, type AuditEventInput } from "../audit-event-store.js";
import { ownerSecurityVersionSql } from "../auth/security-change.js";

const SQL_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

export type OwnerConnectionRecord<TRecord> = TRecord & { suspended: boolean };

/**
 * Shared RLS-scoped persistence primitives for per-provider user OAuth
 * connection tables (`user_github_connections`, `user_notion_connections`,
 * `user_microsoft_connections`). Tables stay separated for clean schema
 * isolation while sharing `get`, `getForOwner`, `delete`, and `markTokenUsed`.
 */
export class OAuthConnectionStoreBase<TRecord> {
  protected readonly currentVersionSql: string;
  protected readonly suspendedSql: string;

  constructor(
    protected readonly db: Pool,
    private readonly tableName: string,
    private readonly lastUsedColumn: string,
    private readonly mapRow: (row: Record<string, unknown>) => TRecord
  ) {
    if (!SQL_IDENTIFIER.test(tableName) || !SQL_IDENTIFIER.test(lastUsedColumn)) {
      throw new Error("Invalid SQL identifier in OAuthConnectionStoreBase.");
    }
    this.currentVersionSql = ownerSecurityVersionSql(tableName);
    this.suspendedSql = `NOT (${this.currentVersionSql})`;
  }

  protected mapOwnerRow(row: Record<string, unknown> | undefined): OwnerConnectionRecord<TRecord> | null {
    return row ? { ...this.mapRow(row), suspended: row.suspended === true } : null;
  }

  /**
   * The connection for runtime use (tools, files, session start). A connection
   * suspended by a security change of its owner is not returned.
   */
  async get(tenantId: string, userId: string): Promise<TRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const result = await client.query(
        `SELECT * FROM ${this.tableName}
         WHERE tenant_id = $1 AND user_id = $2 AND ${this.currentVersionSql}
         LIMIT 1`,
        [tenantId, userId]
      );
      return result.rows[0] ? this.mapRow(result.rows[0]) : null;
    });
  }

  /** The connection for its owner's settings page and disconnect, suspended or not. Not for runtime use. */
  async getForOwner(tenantId: string, userId: string): Promise<OwnerConnectionRecord<TRecord> | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const result = await client.query(
        `SELECT *, ${this.suspendedSql} AS suspended FROM ${this.tableName}
         WHERE tenant_id = $1 AND user_id = $2`,
        [tenantId, userId]
      );
      return this.mapOwnerRow(result.rows[0]);
    });
  }

  /** `audit` builds the disconnect's audit event from the removed row. It commits in the delete's transaction. */
  async delete(
    tenantId: string,
    userId: string,
    audit?: (removed: TRecord) => AuditEventInput
  ): Promise<boolean> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const result = await client.query(
        `DELETE FROM ${this.tableName} WHERE tenant_id = $1 AND user_id = $2 RETURNING *`,
        [tenantId, userId]
      );
      if (!result.rows[0]) return false;
      if (audit) await AuditEventStore.createInTransaction(client, audit(this.mapRow(result.rows[0])));
      return true;
    });
  }

  async markTokenUsed(tenantId: string, userId: string): Promise<void> {
    await withTenantScope(this.db, tenantId, async (client) => {
      await client.query(
        `UPDATE ${this.tableName}
         SET ${this.lastUsedColumn} = NOW(), updated_at = NOW()
         WHERE tenant_id = $1 AND user_id = $2`,
        [tenantId, userId]
      );
    });
  }
}
