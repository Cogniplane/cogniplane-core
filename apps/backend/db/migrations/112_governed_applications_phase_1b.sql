-- Governed applications (Phase 1B): separate test fixtures, reproducible
-- test cases (Principle 12), and per-release test execution results for D-3
-- review.

ALTER TABLE application_releases
  ADD CONSTRAINT application_releases_tenant_app_rel_uq UNIQUE (tenant_id, application_id, release_id);

ALTER TABLE application_error_reports
  ADD CONSTRAINT application_error_reports_tenant_app_rep_uq UNIQUE (tenant_id, application_id, report_id);

CREATE TABLE application_test_fixtures (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  fixture_id text NOT NULL,
  application_id text NOT NULL,
  inputs_json jsonb NOT NULL,
  erased_at timestamptz,
  created_by_user_id text REFERENCES users(user_id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, fixture_id),
  UNIQUE (tenant_id, application_id, fixture_id),
  FOREIGN KEY (tenant_id, application_id) REFERENCES applications(tenant_id, application_id) ON DELETE CASCADE
);

CREATE TABLE application_test_cases (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  test_case_id text NOT NULL,
  application_id text NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'unavailable')),
  source_error_report_id text,
  fixture_id text,
  reference_time timestamptz NOT NULL,
  timezone text NOT NULL DEFAULT 'UTC',
  expected_columns_json jsonb NOT NULL,
  expected_rows_json jsonb NOT NULL,
  created_by_user_id text REFERENCES users(user_id) ON DELETE SET NULL,
  reviewed_by_user_id text REFERENCES users(user_id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, test_case_id),
  UNIQUE (tenant_id, application_id, test_case_id),
  FOREIGN KEY (tenant_id, application_id) REFERENCES applications(tenant_id, application_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_id, source_error_report_id)
    REFERENCES application_error_reports(tenant_id, application_id, report_id)
    ON DELETE SET NULL (source_error_report_id),
  FOREIGN KEY (tenant_id, application_id, fixture_id)
    REFERENCES application_test_fixtures(tenant_id, application_id, fixture_id)
    ON DELETE SET NULL (fixture_id)
);

CREATE INDEX application_test_cases_app_idx
  ON application_test_cases(tenant_id, application_id, created_at DESC);

CREATE UNIQUE INDEX application_test_cases_active_report_uq
  ON application_test_cases(tenant_id, application_id, source_error_report_id)
  WHERE status = 'active' AND source_error_report_id IS NOT NULL;

CREATE TABLE application_test_results (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  result_id text NOT NULL,
  application_id text NOT NULL,
  release_id text NOT NULL,
  test_case_id text NOT NULL,
  revision_hash text NOT NULL,
  passed boolean NOT NULL,
  actual_row_count integer NOT NULL CHECK (actual_row_count >= 0),
  actual_rows_json jsonb NOT NULL,
  diff_summary text NOT NULL DEFAULT '',
  duration_ms integer NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  error_message text,
  executed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, result_id),
  UNIQUE (tenant_id, release_id, test_case_id),
  FOREIGN KEY (tenant_id, application_id) REFERENCES applications(tenant_id, application_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_id, release_id)
    REFERENCES application_releases(tenant_id, application_id, release_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_id, test_case_id)
    REFERENCES application_test_cases(tenant_id, application_id, test_case_id) ON DELETE CASCADE
);

CREATE INDEX application_test_results_release_idx
  ON application_test_results(tenant_id, release_id, executed_at DESC);

CREATE TABLE application_test_executions (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  execution_id text NOT NULL,
  application_id text NOT NULL,
  release_id text NOT NULL,
  test_case_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled')),
  reserved_ms integer NOT NULL DEFAULT 0 CHECK (reserved_ms >= 0),
  executor_duration_ms integer CHECK (executor_duration_ms IS NULL OR executor_duration_ms >= 0),
  sandbox_id text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (tenant_id, execution_id),
  FOREIGN KEY (tenant_id, application_id) REFERENCES applications(tenant_id, application_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_id, release_id)
    REFERENCES application_releases(tenant_id, application_id, release_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_id, test_case_id)
    REFERENCES application_test_cases(tenant_id, application_id, test_case_id) ON DELETE CASCADE
);

CREATE INDEX application_test_executions_app_day_idx
  ON application_test_executions(tenant_id, application_id, started_at DESC);

DO $$ DECLARE name text; BEGIN
  FOREACH name IN ARRAY ARRAY[
    'application_test_fixtures',
    'application_test_cases',
    'application_test_results',
    'application_test_executions'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', name);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_setting(''app.current_tenant_id'', true)) WITH CHECK (tenant_id = current_setting(''app.current_tenant_id'', true))', name);
  END LOOP;
END $$;
