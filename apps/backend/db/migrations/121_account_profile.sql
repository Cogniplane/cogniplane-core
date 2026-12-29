-- Profiles are global. Keep direct UPDATE on users out of both runtime roles.
-- The caller locks the account before changing its name and writing the audit.
CREATE FUNCTION public.set_account_display_name(person text, version integer, new_name text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  UPDATE public.users u SET display_name = new_name
   FROM public.accounts a JOIN public.tenant_memberships m USING (tenant_id, user_id)
   WHERE a.tenant_id = current_setting('app.current_tenant_id', true)
     AND a.user_id = person AND u.user_id = a.user_id
     AND a.status = 'active' AND a.security_version = version
     AND length(btrim(new_name)) BETWEEN 1 AND 200;
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION public.set_account_display_name(text,integer,text) FROM PUBLIC;
