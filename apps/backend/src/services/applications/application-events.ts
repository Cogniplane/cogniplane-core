import type { PoolClient } from "pg";

import { uuidv7 } from "../../lib/uuid.js";

// Changes of `application_events` inside the transactions of other stores.
// ApplicationTriggerStore owns everything else about events.

/**
 * Records one event for each enabled refresh trigger of a dataset, in the
 * transaction that publishes the snapshot. So the event exists if and only if
 * the snapshot does.
 */
export async function recordDatasetRefreshEventsInTx(
  client: PoolClient,
  input: { tenantId: string; datasetId: string; snapshotId: string }
): Promise<void> {
  const triggers = await client.query<{ trigger_id: string; application_id: string }>(
    `SELECT t.trigger_id, t.application_id
     FROM application_triggers t
     JOIN applications a ON a.tenant_id = t.tenant_id AND a.application_id = t.application_id
     WHERE t.tenant_id = $1 AND t.dataset_id = $2 AND t.kind = 'dataset_refresh' AND t.enabled
       AND a.status = 'active' AND a.report_state = 'active' AND a.active_release_id IS NOT NULL
     ORDER BY t.trigger_id`,
    [input.tenantId, input.datasetId]
  );
  for (const trigger of triggers.rows) {
    await client.query(
      `INSERT INTO application_events (tenant_id, event_id, trigger_id, application_id, kind, dedup_key)
       VALUES ($1, $2, $3, $4, 'dataset_refresh', $5)
       ON CONFLICT (tenant_id, trigger_id, dedup_key) DO NOTHING`,
      [input.tenantId, uuidv7(), trigger.trigger_id, trigger.application_id, input.snapshotId]
    );
  }
}

/** Discard events that have no run when the mandate or delivery stops. The caller holds the application lock. */
export async function discardPendingEventsInTx(
  client: PoolClient,
  tenantId: string,
  applicationId: string,
  errorCode: string
): Promise<void> {
  await client.query(
    `UPDATE application_events
     SET status = 'discarded', error_code = $3, processed_at = now()
     WHERE tenant_id = $1 AND application_id = $2 AND status = 'pending'`,
    [tenantId, applicationId, errorCode]
  );
}
