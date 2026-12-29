-- This reference contains no reader grant, report content or private question.
CREATE TABLE project_report_links (
  tenant_id text NOT NULL REFERENCES tenants(tenant_id) ON DELETE CASCADE,
  project_id text NOT NULL,
  publication_id text NOT NULL,
  linked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,project_id,publication_id),
  FOREIGN KEY (tenant_id,project_id) REFERENCES projects(tenant_id,project_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,publication_id) REFERENCES application_publications(tenant_id,publication_id) ON DELETE CASCADE
);
ALTER TABLE project_report_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_report_links FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON project_report_links
  USING (tenant_id=current_setting('app.current_tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.current_tenant_id',true));
