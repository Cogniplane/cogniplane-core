-- A permanent singleton. Removing an organization must never reopen setup.
-- Only the two seed tenants from 002 are present on an empty installation.
CREATE TABLE installation_setup (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  code_hash text,
  expires_at timestamptz,
  closed_at timestamptz,
  first_organization text,
  first_owner text,
  CHECK ((code_hash IS NULL) = (expires_at IS NULL)),
  CHECK (closed_at IS NULL OR code_hash IS NULL)
);
INSERT INTO installation_setup (closed_at)
SELECT CASE WHEN EXISTS (SELECT FROM tenants WHERE tenant_id NOT IN ('system','local-dev-tenant'))
              OR EXISTS (SELECT FROM accounts)
              OR EXISTS (SELECT FROM tenant_deletion_receipts)
            THEN now() END;
ALTER TABLE installation_setup ENABLE ROW LEVEL SECURITY;
ALTER TABLE installation_setup FORCE ROW LEVEL SECURITY;

ALTER TABLE accounts ADD COLUMN setup_mode text CHECK (setup_mode IN ('personal','organization')),
  ADD COLUMN checklist_dismissed_at timestamptz;

-- No runtime role can read the stored digest or set a new one. A null
-- argument asks only whether this installation still needs its first owner.
CREATE FUNCTION public.installation_open(proof text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT FROM public.installation_setup
    WHERE closed_at IS NULL AND (proof IS NULL OR (code_hash = proof AND expires_at > statement_timestamp())))
$$;
REVOKE ALL ON FUNCTION public.installation_open(text) FROM PUBLIC;

-- The conditional update serializes the CLI, browser and operator rotation.
-- This is the only way app_user can insert a new tenant.
CREATE FUNCTION public.claim_installation(proof text, org text, person text, org_name text, org_slug text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  UPDATE public.installation_setup
    SET closed_at = clock_timestamp(), code_hash = NULL, expires_at = NULL,
        first_organization = org, first_owner = person
    WHERE closed_at IS NULL AND code_hash = proof AND expires_at > clock_timestamp();
  IF NOT FOUND THEN RETURN false; END IF;
  IF org IS DISTINCT FROM current_setting('app.current_tenant_id', true)
      OR EXISTS (SELECT FROM public.users WHERE user_id = person) THEN
    RAISE EXCEPTION 'Invalid first account';
  END IF;
  INSERT INTO public.tenants (tenant_id, tenant_name, slug, mfa_policy)
    VALUES (org, org_name, org_slug, 'required_for_admins');
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION public.claim_installation(text,text,text,text,text) FROM PUBLIC;

-- The application writes the owner through ordinary tenant RLS. Check the
-- final state at commit before granting the one installation assignment.
CREATE FUNCTION public.grant_initial_platform_role() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM public.accounts a
      JOIN public.tenant_memberships m USING (tenant_id, user_id)
      JOIN public.account_email_claims c USING (tenant_id, user_id)
      JOIN public.local_passwords p USING (tenant_id, user_id)
    WHERE a.tenant_id = NEW.first_organization AND a.user_id = NEW.first_owner
      AND a.status = 'active' AND m.role = 'owner'
      AND (EXISTS (SELECT FROM public.user_totp_factors f
                    WHERE f.tenant_id = a.tenant_id AND f.user_id = a.user_id AND f.confirmed_at IS NOT NULL)
        OR EXISTS (SELECT FROM public.user_passkeys k
                    WHERE k.tenant_id = a.tenant_id AND k.user_id = a.user_id))
      AND EXISTS (SELECT FROM public.user_recovery_codes r
                  WHERE r.tenant_id = a.tenant_id AND r.user_id = a.user_id AND r.used_at IS NULL)
  ) THEN RAISE EXCEPTION 'Incomplete first account'; END IF;
  INSERT INTO public.installation_assignments (account_id, role) VALUES (NEW.first_owner, 'platform_admin');
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.grant_initial_platform_role() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER complete_installation AFTER UPDATE ON installation_setup
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL)
  EXECUTE FUNCTION public.grant_initial_platform_role();
