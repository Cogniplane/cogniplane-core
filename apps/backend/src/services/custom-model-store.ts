import type { ModelProvider } from "@cogniplane/shared-types";

import type { PoolClient } from "pg";

import { type Pool, withTenantScope } from "../lib/db.js";
import { isoTimestamp } from "../lib/db-mappers.js";
import { AuditEventStore, type AuditEventInput } from "./audit-event-store.js";
import type { AvailableModel } from "../domain/models.js";

/**
 * Admin-added models that extend the built-in catalog for each tenant
 * (tenant_custom_models). The catalog id is "<provider>/<vendorModelId>". The
 * provider is the namespace, so the Deep Agents graph can resolve construction
 * facts for a custom id without a DB lookup (see resolveModelConstruction).
 */
export type CustomModelRecord = {
  modelId: string;
  provider: ModelProvider;
  vendorModelId: string;
  displayName: string;
  description: string;
  contextWindow: number;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CustomModelInput = {
  provider: ModelProvider;
  vendorModelId: string;
  displayName: string;
  description: string;
  contextWindow: number;
  createdBy: string | null;
};

export function customModelId(provider: ModelProvider, vendorModelId: string): string {
  return `${provider}/${vendorModelId}`;
}

/**
 * Custom models never advertise reasoning efforts (no per-provider wiring).
 * They get no image input: the row does not record that capability.
 */
export function toAvailableModel(record: CustomModelRecord): AvailableModel {
  return {
    id: record.modelId,
    displayName: record.displayName,
    description: record.description,
    isDefault: false,
    provider: record.provider,
    supportedEfforts: [],
    defaultEffort: null,
    contextWindow: record.contextWindow,
    supportsImageInput: false
  };
}

function mapRow(row: Record<string, unknown>): CustomModelRecord {
  return {
    modelId: String(row.model_id),
    provider: String(row.provider) as ModelProvider,
    vendorModelId: String(row.vendor_model_id),
    displayName: String(row.display_name),
    description: row.description ? String(row.description) : "",
    contextWindow: Number(row.context_window),
    createdBy: row.created_by ? String(row.created_by) : null,
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at)
  };
}

export class CustomModelStore {
  constructor(private readonly db: Pool) {}

  async list(tenantId: string, transactionClient?: PoolClient): Promise<CustomModelRecord[]> {
    const read = async (client: PoolClient) => {
      const result = await client.query(
        `SELECT * FROM tenant_custom_models WHERE tenant_id = $1 ORDER BY model_id ASC`,
        [tenantId]
      );
      return result.rows.map(mapRow);
    };
    return transactionClient ? read(transactionClient) : withTenantScope(this.db, tenantId, read);
  }

  /** Returns null when the model id already exists for the tenant. */
  /** `audit` builds the create's audit event, which commits in the create's transaction. */
  async create(tenantId: string, input: CustomModelInput,
    audit?: (record: CustomModelRecord) => AuditEventInput): Promise<CustomModelRecord | null> {
    const modelId = customModelId(input.provider, input.vendorModelId);
    return withTenantScope(this.db, tenantId, async (client) => {
      const result = await client.query(
        `INSERT INTO tenant_custom_models (
           tenant_id, model_id, provider, vendor_model_id,
           display_name, description, context_window, created_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (tenant_id, model_id) DO NOTHING
         RETURNING *`,
        [
          tenantId,
          modelId,
          input.provider,
          input.vendorModelId,
          input.displayName,
          input.description,
          input.contextWindow,
          input.createdBy
        ]
      );
      if (!result.rows[0]) return null;
      const record = mapRow(result.rows[0]);
      if (audit) await AuditEventStore.createInTransaction(client, audit(record));
      return record;
    });
  }

  // `inTransaction` runs after a successful delete, before the commit.
  // If it throws, the delete rolls back.
  async delete(
    tenantId: string,
    modelId: string,
    inTransaction?: (client: PoolClient) => Promise<void>
  ): Promise<boolean> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const result = await client.query(
        `DELETE FROM tenant_custom_models WHERE tenant_id = $1 AND model_id = $2`,
        [tenantId, modelId]
      );
      const deleted = (result.rowCount ?? 0) > 0;
      if (deleted && inTransaction) await inTransaction(client);
      return deleted;
    });
  }
}
