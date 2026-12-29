ALTER TABLE teams ADD COLUMN parent_id text,
  ADD FOREIGN KEY (tenant_id,parent_id) REFERENCES teams(tenant_id,team_id),
  ADD CHECK(parent_id<>team_id);
CREATE INDEX team_children ON teams(tenant_id,parent_id);
ALTER TABLE project_shares ADD COLUMN include_children boolean NOT NULL DEFAULT false,
  ADD CHECK (NOT include_children OR team_id IS NOT NULL);
ALTER TABLE admin_mcp_servers ADD COLUMN managing_team_id text,
  ADD FOREIGN KEY (tenant_id,managing_team_id) REFERENCES teams(tenant_id,team_id);
