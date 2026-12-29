-- Creation is historical. Operational responsibility can move independently.
ALTER TABLE applications ADD COLUMN maintainer_user_id text REFERENCES users(user_id);
UPDATE applications SET maintainer_user_id = created_by_user_id
 WHERE EXISTS (SELECT FROM tenant_memberships m WHERE m.tenant_id=applications.tenant_id
               AND m.user_id=applications.created_by_user_id);
ALTER TABLE applications ADD CONSTRAINT current_maintainer
 FOREIGN KEY (tenant_id,maintainer_user_id) REFERENCES tenant_memberships(tenant_id,user_id)
 DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE invitations
 ADD COLUMN return_user_id text REFERENCES users(user_id),
 ADD COLUMN return_version integer,
 ADD COLUMN attested_at timestamptz,
 ADD FOREIGN KEY (tenant_id,return_user_id) REFERENCES accounts(tenant_id,user_id),
 ADD CHECK ((return_user_id IS NULL) = (return_version IS NULL)),
 ADD CHECK (return_user_id IS NULL OR role='member');

-- Changing the issuer's authority invalidates old offers permanently, even
-- if the original role is granted again. Suspension retains assignments.
CREATE FUNCTION public.retire_account_authority() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF TG_TABLE_NAME='accounts' THEN
    IF NEW.status='removed' THEN
      DELETE FROM public.installation_assignments WHERE account_id=NEW.user_id;
    END IF;
  END IF;
  UPDATE public.invitations SET token_hash=NULL,revoked_at=clock_timestamp(),revision=revision+1
    WHERE tenant_id=NEW.tenant_id AND issuer_id=NEW.user_id AND token_hash IS NOT NULL;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.retire_account_authority() FROM PUBLIC;
CREATE TRIGGER retire_account_authority AFTER UPDATE OF status,security_version ON accounts
 FOR EACH ROW WHEN (OLD.status<>NEW.status OR OLD.security_version<>NEW.security_version)
 EXECUTE FUNCTION public.retire_account_authority();
CREATE TRIGGER retire_role_authority AFTER UPDATE OF role ON tenant_memberships
 FOR EACH ROW WHEN (OLD.role<>NEW.role) EXECUTE FUNCTION public.retire_account_authority();

-- Expose only the presence of a separate assignment for this tenant's account.
CREATE FUNCTION public.has_platform_assignment(person text) RETURNS boolean
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS (SELECT FROM public.accounts a JOIN public.installation_assignments i ON i.account_id=a.user_id
   WHERE a.tenant_id=current_setting('app.current_tenant_id',true) AND a.user_id=person)
$$;
REVOKE ALL ON FUNCTION public.has_platform_assignment(text) FROM PUBLIC;

-- An owner nomination or a voluntary step-down lasts at most one day.
-- Both approvals must still refer to the same two account versions.
ALTER TABLE tenant_memberships
  ADD COLUMN ownership_request_by text REFERENCES users(user_id),
  ADD COLUMN ownership_request_at timestamptz,
  ADD COLUMN ownership_request_version integer,
  ADD COLUMN ownership_target_version integer;
