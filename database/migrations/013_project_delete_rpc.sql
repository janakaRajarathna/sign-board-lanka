-- 013_project_delete_rpc.sql
-- Owner-only safe project deletion RPC for projects without financial/operational records.
-- Apply as DBA ONLY. DO NOT run as signboard_app.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.projects') IS NULL
     OR to_regclass('public.project_assignments') IS NULL
     OR to_regclass('public.project_status_history') IS NULL THEN
    RAISE EXCEPTION 'Migration 013 precondition failed: core project tables are missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_app') THEN
    RAISE EXCEPTION 'Migration 013 precondition failed: role signboard_app is missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_function_owner') THEN
    RAISE EXCEPTION 'Migration 013 precondition failed: role signboard_function_owner is missing';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.delete_project(
  p_project_id BIGINT
)
RETURNS TABLE (
  project_id   BIGINT,
  project_code VARCHAR
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_actor_raw     TEXT;
  v_actor_id      BIGINT;
  v_actor_active  BOOLEAN;
  v_actor_role    VARCHAR(50);
  v_project_code  VARCHAR(50);
BEGIN
  v_actor_raw := NULLIF(btrim(current_setting('app.current_user_id', true)), '');
  IF v_actor_raw IS NULL OR v_actor_raw !~ '^\d+$' THEN
    RAISE EXCEPTION 'Trusted session actor (app.current_user_id) is required'
      USING ERRCODE = '42501';
  END IF;
  v_actor_id := v_actor_raw::BIGINT;

  SELECT u.is_active, r.role_name
    INTO v_actor_active, v_actor_role
    FROM public.users u
    JOIN public.roles r ON r.role_id = u.role_id
   WHERE u.user_id = v_actor_id;

  IF NOT FOUND OR v_actor_active IS NOT TRUE OR v_actor_role <> 'OWNER' THEN
    RAISE EXCEPTION 'Only an active OWNER may delete projects'
      USING ERRCODE = '42501';
  END IF;

  IF p_project_id IS NULL OR p_project_id <= 0 THEN
    RAISE EXCEPTION 'Valid positive project_id is required'
      USING ERRCODE = '22023';
  END IF;

  SELECT p.project_code
    INTO v_project_code
    FROM public.projects p
   WHERE p.project_id = p_project_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project (%) not found', p_project_id
      USING ERRCODE = 'P0002';
  END IF;

  -- Block deletion if any operational, approval, or financial records exist
  IF EXISTS (SELECT 1 FROM public.site_visits sv WHERE sv.project_id = p_project_id)
     OR EXISTS (SELECT 1 FROM public.design_versions dv WHERE dv.project_id = p_project_id)
     OR EXISTS (SELECT 1 FROM public.budgets b WHERE b.project_id = p_project_id)
     OR EXISTS (SELECT 1 FROM public.quotations q WHERE q.project_id = p_project_id)
     OR EXISTS (SELECT 1 FROM public.invoices i WHERE i.project_id = p_project_id)
     OR EXISTS (SELECT 1 FROM public.payments pay WHERE pay.project_id = p_project_id)
     OR EXISTS (SELECT 1 FROM public.installations inst WHERE inst.project_id = p_project_id)
     OR EXISTS (SELECT 1 FROM public.quality_checks qc WHERE qc.project_id = p_project_id)
     OR EXISTS (SELECT 1 FROM public.feedback fb WHERE fb.project_id = p_project_id)
     OR EXISTS (SELECT 1 FROM public.project_documents pd WHERE pd.project_id = p_project_id)
     OR EXISTS (SELECT 1 FROM public.project_production_approvals ppa WHERE ppa.project_id = p_project_id)
     OR EXISTS (SELECT 1 FROM public.approval_links al WHERE al.project_id = p_project_id) THEN
    RAISE EXCEPTION 'Cannot delete project (%) because it has operational or financial records. Cancel it instead.', v_project_code
      USING ERRCODE = '23503';
  END IF;

  DELETE FROM public.project_assignments pa WHERE pa.project_id = p_project_id;
  DELETE FROM public.project_status_history psh WHERE psh.project_id = p_project_id;
  DELETE FROM public.projects p WHERE p.project_id = p_project_id;

  RETURN QUERY SELECT p_project_id, v_project_code;
END;
$$;

GRANT CREATE ON SCHEMA public TO signboard_function_owner;
ALTER FUNCTION public.delete_project(BIGINT) OWNER TO signboard_function_owner;
REVOKE CREATE ON SCHEMA public FROM signboard_function_owner;
REVOKE ALL ON FUNCTION public.delete_project(BIGINT) FROM PUBLIC;

COMMIT;
