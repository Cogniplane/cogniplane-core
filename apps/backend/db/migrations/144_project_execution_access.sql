-- Reads and turn revocation use one role calculation. All relations use
-- the caller's privileges and tenant scope, including maintenance lookups.
CREATE FUNCTION public.effective_project_role(
  org text, project text, person text, visibility text, organization_role text
) RETURNS text LANGUAGE sql SECURITY INVOKER SET search_path = pg_catalog AS $$
  SELECT CASE
    WHEN pm.role='owner' THEN 'owner'
    WHEN pm.role='editor' OR extra.editor OR (visibility='organization' AND organization_role='editor') THEN 'editor'
    WHEN pm.role='viewer' OR extra.viewer OR visibility='organization' THEN 'viewer'
  END
  FROM public.tenant_memberships tm
  LEFT JOIN public.project_memberships pm ON pm.tenant_id=org AND pm.project_id=project AND pm.user_id=person
  CROSS JOIN LATERAL (
    SELECT bool_or(ps.role='editor') AS editor, bool_or(true) AS viewer
    FROM public.project_shares ps
    WHERE ps.tenant_id=org AND ps.project_id=project AND ps.state='granted'
      AND (ps.expires_at IS NULL OR ps.expires_at>clock_timestamp())
      AND (ps.user_id=person OR EXISTS (
        SELECT FROM public.team_assignments seat
        WHERE seat.tenant_id=org AND seat.user_id=person AND seat.duty='member' AND NOT seat.pending
          AND seat.team_id IN (
            WITH RECURSIVE branch(id) AS (
              SELECT ps.team_id UNION
              SELECT t.team_id FROM public.teams t JOIN branch ON t.parent_id=branch.id
              WHERE t.tenant_id=org AND ps.include_children
            ) SELECT id FROM branch
          )
      ))
  ) extra
  WHERE tm.tenant_id=org AND tm.user_id=person
$$;

CREATE OR REPLACE FUNCTION public.fence_project_executions(target_tenant text, target_project text)
RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
  UPDATE public.session_executions e
    SET status='stopped', stop_reason='permission_changed', updated_at=now()
  WHERE e.tenant_id=target_tenant AND e.project_id=target_project AND e.status='active'
    AND NOT EXISTS (
      SELECT FROM public.projects p
      WHERE p.tenant_id=e.tenant_id AND p.project_id=e.project_id AND p.archived_at IS NULL
        AND public.effective_project_role(p.tenant_id,p.project_id,e.user_id,p.visibility,p.organization_role)
          IN ('owner','editor')
    )
$$;

-- The existing stopped_execution_approvals trigger expires pending actions.
CREATE TRIGGER project_share_execution_revocation AFTER UPDATE OR DELETE ON project_shares
  FOR EACH ROW WHEN (OLD.state='granted') EXECUTE FUNCTION fence_changed_project_executions();

-- An expired grant may be replaced before a worker next polls. Check the
-- old state before adding access, as well as the final state on removal.
CREATE FUNCTION public.fence_before_project_grant() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  PERFORM public.fence_project_executions(NEW.tenant_id, NEW.project_id);
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.fence_before_project_grant() FROM PUBLIC;
CREATE TRIGGER project_share_before_grant BEFORE INSERT OR UPDATE ON project_shares
  FOR EACH ROW WHEN (NEW.state='granted') EXECUTE FUNCTION public.fence_before_project_grant();
CREATE TRIGGER project_membership_before_grant BEFORE INSERT OR UPDATE ON project_memberships
  FOR EACH ROW EXECUTE FUNCTION public.fence_before_project_grant();
CREATE TRIGGER project_visibility_before_grant BEFORE UPDATE OF visibility, organization_role ON projects
  FOR EACH ROW EXECUTE FUNCTION public.fence_before_project_grant();
