CREATE TABLE project_shares (
  tenant_id text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  share_id text NOT NULL,
  project_id text NOT NULL,
  user_id text,
  team_id text,
  role text NOT NULL CHECK(role IN ('viewer','editor')),
  state text NOT NULL CHECK(state IN ('pending','granted','declined','revoked','withdrawn')),
  expires_at timestamptz,
  reason text CHECK(length(reason) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, share_id),
  FOREIGN KEY (tenant_id,project_id) REFERENCES projects(tenant_id,project_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,user_id) REFERENCES tenant_memberships ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,team_id) REFERENCES teams ON DELETE CASCADE,
  CHECK(num_nonnulls(user_id,team_id)=1),
  CHECK(state <> 'pending' OR (reason IS NOT NULL AND user_id IS NOT NULL))
);
CREATE INDEX project_share_targets ON project_shares(tenant_id,project_id,state);
CREATE INDEX project_share_teams ON project_shares(tenant_id,team_id) WHERE team_id IS NOT NULL;
CREATE UNIQUE INDEX one_pending_project_request ON project_shares(tenant_id,project_id,user_id) WHERE state='pending';
ALTER TABLE project_shares ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_shares FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON project_shares
  USING (tenant_id=current_setting('app.current_tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.current_tenant_id',true));

ALTER TABLE tenant_memberships ADD COLUMN can_invite boolean NOT NULL DEFAULT false;
ALTER TABLE invitations ADD COLUMN project_id text,
  ADD FOREIGN KEY (tenant_id,project_id) REFERENCES projects(tenant_id,project_id) ON DELETE CASCADE;

-- Restoring an owner must not reactivate offers made before the handover.
CREATE FUNCTION public.retire_project_offers() RETURNS trigger
 LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF OLD.role='owner' AND (TG_OP='DELETE' OR NEW.role<>'owner') THEN
    UPDATE public.invitations SET token_hash=NULL,revoked_at=clock_timestamp(),revision=revision+1
      WHERE tenant_id=OLD.tenant_id AND project_id=OLD.project_id AND issuer_id=OLD.user_id
        AND token_hash IS NOT NULL;
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.retire_project_offers() FROM PUBLIC;
CREATE TRIGGER retire_project_offers AFTER DELETE OR UPDATE OF role ON project_memberships
 FOR EACH ROW EXECUTE FUNCTION public.retire_project_offers();
