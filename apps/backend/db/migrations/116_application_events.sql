-- Governed applications (Phase 3): events that start runs, and external
-- actions that can wait for an approval. See docs/architecture/applications.md.

CREATE TABLE application_triggers (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  trigger_id text NOT NULL,
  application_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('dataset_refresh', 'webhook')),
  name text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  dataset_id text,
  -- Webhook signing secrets, encrypted with DATA_ENCRYPTION_SECRET. The
  -- previous one works until its expiry, so a sender can change over.
  secret_encrypted text,
  previous_secret_encrypted text,
  previous_secret_expires_at timestamptz,
  created_by_user_id text REFERENCES users(user_id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, trigger_id),
  FOREIGN KEY (tenant_id, application_id) REFERENCES applications(tenant_id, application_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, dataset_id) REFERENCES datasets(tenant_id, dataset_id) ON DELETE CASCADE,
  CONSTRAINT application_triggers_source_check CHECK (
    (kind = 'dataset_refresh' AND dataset_id IS NOT NULL AND secret_encrypted IS NULL)
    OR (kind = 'webhook' AND dataset_id IS NULL AND secret_encrypted IS NOT NULL)
  ),
  CONSTRAINT application_triggers_previous_secret_check CHECK (
    (previous_secret_encrypted IS NULL) = (previous_secret_expires_at IS NULL)
  )
);

CREATE INDEX application_triggers_application_idx ON application_triggers(tenant_id, application_id);
CREATE UNIQUE INDEX application_triggers_dataset_idx
  ON application_triggers(tenant_id, dataset_id, application_id)
  WHERE dataset_id IS NOT NULL;
CREATE INDEX application_triggers_created_by_idx ON application_triggers(created_by_user_id);

-- One row for each event. The unique key makes a second delivery of an event
-- a no-op. The foreign key goes only to the trigger: the transaction that
-- writes a dataset refresh holds the dataset lock, and a lock on the
-- application row after it could deadlock with a run that is being queued.
CREATE TABLE application_events (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  event_id text NOT NULL,
  trigger_id text NOT NULL,
  application_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('dataset_refresh', 'webhook')),
  dedup_key text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'run_created', 'superseded', 'discarded')),
  payload_text text,
  payload_bytes integer CHECK (payload_bytes IS NULL OR payload_bytes >= 0),
  pii_action text CHECK (pii_action IS NULL OR pii_action IN ('allow', 'report', 'transform')),
  run_id text,
  error_code text,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  processed_at timestamptz,
  PRIMARY KEY (tenant_id, event_id),
  UNIQUE (tenant_id, trigger_id, dedup_key),
  FOREIGN KEY (tenant_id, trigger_id) REFERENCES application_triggers(tenant_id, trigger_id) ON DELETE CASCADE,
  CONSTRAINT application_events_run_check CHECK ((status = 'run_created') = (run_id IS NOT NULL))
);

CREATE INDEX application_events_due_idx ON application_events(next_attempt_at) WHERE status = 'pending';
CREATE INDEX application_events_pending_trigger_idx
  ON application_events(tenant_id, trigger_id, received_at) WHERE status = 'pending';
CREATE INDEX application_events_refresh_idx
  ON application_events(tenant_id, trigger_id, received_at) WHERE kind = 'dataset_refresh';
CREATE INDEX application_events_application_idx ON application_events(tenant_id, application_id, received_at DESC);
CREATE INDEX application_events_payload_idx ON application_events(received_at) WHERE payload_text IS NOT NULL;

ALTER TABLE application_runs
  ADD COLUMN trigger_event_id text,
  DROP CONSTRAINT application_runs_status_check,
  ADD CONSTRAINT application_runs_status_check CHECK (
    status IN ('queued', 'running', 'awaiting_approval', 'succeeded', 'failed', 'refused', 'cancelled')
  );

-- One run for each event, also if two workers process it at the same time.
CREATE UNIQUE INDEX application_runs_trigger_event_idx
  ON application_runs(tenant_id, trigger_event_id)
  WHERE trigger_event_id IS NOT NULL;

-- One row for each external action of a run. The row is the approval request
-- too. The text of the action stays in the immutable release.
CREATE TABLE application_run_actions (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  action_id text NOT NULL,
  application_id text NOT NULL,
  release_id text NOT NULL,
  run_id text NOT NULL,
  action_key text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('email')),
  status text NOT NULL CHECK (status IN ('pending_approval', 'dispatched', 'rejected', 'expired', 'cancelled', 'failed')),
  row_count integer NOT NULL CHECK (row_count >= 0),
  expires_at timestamptz,
  decided_by_user_id text REFERENCES users(user_id) ON DELETE SET NULL,
  decided_at timestamptz,
  decision_note text,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, action_id),
  UNIQUE (tenant_id, run_id, action_key),
  FOREIGN KEY (tenant_id, application_id) REFERENCES applications(tenant_id, application_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, release_id) REFERENCES application_releases(tenant_id, release_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, run_id) REFERENCES application_runs(tenant_id, run_id) ON DELETE CASCADE,
  CONSTRAINT application_run_actions_expiry_check CHECK (status <> 'pending_approval' OR expires_at IS NOT NULL)
);

CREATE INDEX application_run_actions_application_idx
  ON application_run_actions(tenant_id, application_id, created_at DESC);
CREATE INDEX application_run_actions_release_idx ON application_run_actions(tenant_id, release_id);
CREATE INDEX application_run_actions_decided_by_idx ON application_run_actions(decided_by_user_id);
CREATE INDEX application_run_actions_expiry_idx
  ON application_run_actions(expires_at) WHERE status = 'pending_approval';

-- The emails of an action. `idempotency_key` is one action and one recipient:
-- a repeated dispatch cannot queue a second email.
ALTER TABLE email_outbox
  ADD COLUMN application_action_id text,
  ADD COLUMN idempotency_key text,
  DROP CONSTRAINT email_outbox_kind_check,
  ADD CONSTRAINT email_outbox_kind_check CHECK (kind IN (
    'password_changed', 'factor_added', 'factor_removed',
    'admin_password_reset', 'admin_factors_reset',
    'tenant_setting_changed',
    'password_reset_link', 'account_setup_link',
    'application_action', 'application_approval_requested'
  ));

CREATE UNIQUE INDEX email_outbox_idempotency_idx
  ON email_outbox(tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX email_outbox_application_action_idx
  ON email_outbox(tenant_id, application_action_id) WHERE application_action_id IS NOT NULL;

DO $$ DECLARE name text; BEGIN
  FOREACH name IN ARRAY ARRAY['application_triggers', 'application_events', 'application_run_actions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', name);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_setting(''app.current_tenant_id'', true)) WITH CHECK (tenant_id = current_setting(''app.current_tenant_id'', true))', name);
  END LOOP;
END $$;
