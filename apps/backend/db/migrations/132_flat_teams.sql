-- A manager may manage a roster without being a member. A pending
-- membership never counts when resolving an operation.
CREATE TABLE teams (
  tenant_id text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  team_id text NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  preset text NOT NULL CHECK (preset IN ('consumer','contributor','builder')),
  PRIMARY KEY (tenant_id,team_id)
);
CREATE UNIQUE INDEX team_names ON teams(tenant_id,lower(name));

CREATE TABLE team_assignments (
  tenant_id text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  team_id text NOT NULL,
  user_id text NOT NULL,
  duty text NOT NULL CHECK (duty IN ('member','manager')),
  pending boolean NOT NULL DEFAULT false CHECK (NOT pending OR duty='member'),
  PRIMARY KEY (tenant_id,team_id,user_id,duty),
  FOREIGN KEY (tenant_id,team_id) REFERENCES teams ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,user_id) REFERENCES tenant_memberships ON DELETE CASCADE
);
CREATE INDEX teams_by_member ON team_assignments(tenant_id,user_id,duty);

ALTER TABLE teams ENABLE ROW LEVEL SECURITY;
ALTER TABLE teams FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON teams
  USING (tenant_id=current_setting('app.current_tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.current_tenant_id',true));
ALTER TABLE team_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_assignments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON team_assignments
  USING (tenant_id=current_setting('app.current_tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.current_tenant_id',true));

ALTER TABLE tenant_memberships ADD COLUMN work_presets text[] NOT NULL DEFAULT '{}'
  CHECK (work_presets <@ ARRAY['consumer','contributor','builder']::text[]);
-- An existing source grant must never change meaning on upgrade.
ALTER TABLE dataset_access_grants ADD COLUMN allow_presets boolean NOT NULL DEFAULT false;
