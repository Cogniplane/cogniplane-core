import { withTenantScope } from "../lib/db.js";
import { isoTimestamp } from "../lib/db-mappers.js";
import { AuditEventStore, type AuditEventInput } from "./audit-event-store.js";
import { ScheduledJobStore, toSettingsRecord } from "./scheduled-job-store.js";

export {
  SCHEDULED_JOB_LIST_DEFAULT_LIMIT,
  SCHEDULED_JOB_LIST_MAX_LIMIT,
  SKIPPED_RUN_MESSAGE,
  ScheduledJobStore,
  decodeScheduledJobListCursor,
  encodeScheduledJobListCursor,
  type ClaimJobResult,
  type ClaimedScheduledJob,
  type CreateScheduledJobResult,
  type DueScheduledJob,
  type FinishJobRunResult,
  type OrphanedJobRunRecord,
  type ProjectJobStop,
  type ScheduledJobAdmission,
  type ScheduledJobListCursor,
  type ScheduledJobOwnerSession,
  type ScheduledJobPausedReason,
  type ScheduledJobRecord,
  type ScheduledJobRunRecord,
  type UpdateScheduledJobResult
} from "./scheduled-job-store.js";

export const userSettingsSectionKeys = ["scheduled_jobs", "github", "skills", "mcp", "model"] as const;

export type UserSettingsSectionKey = (typeof userSettingsSectionKeys)[number];

export type UserSettingsSectionRecord = {
  userId: string;
  sectionKey: UserSettingsSectionKey;
  version: number;
  config: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

function mapSection(row: Record<string, unknown>): UserSettingsSectionRecord {
  return {
    userId: String(row.user_id),
    sectionKey: String(row.section_key) as UserSettingsSectionKey,
    version: Number(row.version),
    config: toSettingsRecord(row.config_json),
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at)
  };
}

export class UserSettingsStore extends ScheduledJobStore {
  async listSections(tenantId: string, userId: string): Promise<UserSettingsSectionRecord[]> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const result = await client.query(
        `
          SELECT *
          FROM user_settings_sections
          WHERE tenant_id = $1 AND user_id = $2
          ORDER BY section_key ASC
        `,
        [tenantId, userId]
      );

      return result.rows.map((row) => mapSection(row));
    });
  }

  /** `audit` builds the save's audit event, which commits in the save's transaction. */
  async upsertSection(input: {
    tenantId: string;
    userId: string;
    sectionKey: UserSettingsSectionKey;
    config: Record<string, unknown>;
  }, audit?: (section: UserSettingsSectionRecord) => AuditEventInput): Promise<UserSettingsSectionRecord> {
    return withTenantScope(this.db, input.tenantId, async (client) => {
      const result = await client.query(
        `
          INSERT INTO user_settings_sections (tenant_id, user_id, section_key, version, config_json)
          VALUES ($1, $2, $3, 1, $4::jsonb)
          ON CONFLICT (tenant_id, user_id, section_key)
          DO UPDATE SET
            config_json = EXCLUDED.config_json,
            version = user_settings_sections.version + 1,
            updated_at = NOW()
          RETURNING *
        `,
        [input.tenantId, input.userId, input.sectionKey, JSON.stringify(input.config)]
      );

      const section = mapSection(result.rows[0]);
      if (audit) await AuditEventStore.createInTransaction(client, audit(section));
      return section;
    });
  }
}
