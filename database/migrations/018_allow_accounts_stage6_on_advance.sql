-- Migration 018: Allow ACCOUNTS to advance Stage 5 -> Stage 6 when the 30% advance gate is satisfied
--
-- Previously, public.change_project_stage() only permitted ACCOUNTS to transition
-- into stages 4, 5, and 8. When ACCOUNTS recorded an ADVANCE payment that met
-- the 30% threshold, the application could not advance the project from Stage 5
-- (ADVANCE_PAYMENT) to Stage 6 (PRODUCTION_AND_QUALITY).
--
-- This migration updates the role authorization check for normal stage changes
-- so ACCOUNTS may also transition Stage 5 -> Stage 6 (still strictly enforced by
-- the 30% effective advance / OWNER special production approval gate below).

BEGIN;

CREATE OR REPLACE FUNCTION public.change_project_stage(
  p_project_id bigint,
  p_user_id bigint,
  p_new_stage_id bigint,
  p_is_manual_change boolean,
  p_reason text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_old_stage_id BIGINT;
  v_old_stage_order INTEGER;
  v_new_stage_order INTEGER;
  v_role_name VARCHAR(50);
  v_is_active BOOLEAN;
  v_session_actor_raw TEXT;
  v_history_id BIGINT;
  v_change_type VARCHAR(20);
  v_quotation_id BIGINT;
  v_quotation_total NUMERIC(14,2);
  v_required_advance NUMERIC(14,2);
  v_effective_advance NUMERIC(14,2);
  v_has_special_approval BOOLEAN;
BEGIN
  v_session_actor_raw := NULLIF(btrim(current_setting('app.current_user_id', true)), '');
  IF v_session_actor_raw IS NULL
     OR v_session_actor_raw !~ '^\d+$'
     OR v_session_actor_raw::BIGINT IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'Trusted session actor (app.current_user_id) is required and must match p_user_id'
      USING ERRCODE = '42501';
  END IF;

  SELECT current_stage_id
    INTO v_old_stage_id
    FROM public.projects
   WHERE project_id = p_project_id
     AND project_status = 'ACTIVE'
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Active project not found.';
  END IF;

  SELECT u.is_active, r.role_name
    INTO v_is_active, v_role_name
    FROM public.users u
    JOIN public.roles r ON r.role_id = u.role_id
   WHERE u.user_id = p_user_id;

  IF NOT FOUND OR v_is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'Invalid or inactive user.'
      USING ERRCODE = '42501';
  END IF;

  SELECT stage_order
    INTO v_old_stage_order
    FROM public.project_stages
   WHERE stage_id = v_old_stage_id
     AND is_active = TRUE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Current project stage is invalid.';
  END IF;

  SELECT stage_order
    INTO v_new_stage_order
    FROM public.project_stages
   WHERE stage_id = p_new_stage_id
     AND is_active = TRUE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'New project stage is invalid.';
  END IF;

  IF v_old_stage_id = p_new_stage_id THEN
    RAISE EXCEPTION 'Project is already in this stage.';
  END IF;

  IF p_is_manual_change THEN
    IF v_role_name <> 'OWNER' THEN
      RAISE EXCEPTION 'Only an OWNER can perform manual stage changes.';
    END IF;

    IF p_reason IS NULL OR TRIM(p_reason) = '' THEN
      RAISE EXCEPTION 'A reason is required.';
    END IF;

    v_change_type := 'MANUAL_STAGE_CHANGE';
  ELSE
    IF v_new_stage_order <> v_old_stage_order + 1 THEN
      RAISE EXCEPTION 'Normal stage changes must move to the next stage.';
    END IF;

    IF v_role_name = 'PROJECT_MANAGER'
       AND p_new_stage_id NOT IN (2, 3, 6, 7) THEN
      RAISE EXCEPTION 'PROJECT_MANAGER is not authorized for this stage.';
    ELSIF v_role_name = 'ACCOUNTS'
       AND p_new_stage_id NOT IN (4, 5, 6, 8) THEN
      RAISE EXCEPTION 'ACCOUNTS is not authorized for this stage.';
    ELSIF v_role_name NOT IN ('OWNER', 'PROJECT_MANAGER', 'ACCOUNTS') THEN
      RAISE EXCEPTION 'Unauthorized user role.';
    END IF;

    v_change_type := 'STAGE_CHANGE';
  END IF;

  -- Enforce 30% effective advance gate (or OWNER special production approval)
  -- when transitioning into Stage 6 (Production) or beyond from before Stage 6.
  IF v_old_stage_order < 6 AND v_new_stage_order >= 6 THEN
    SELECT q.quotation_id, q.total_amount
      INTO v_quotation_id, v_quotation_total
      FROM public.quotations q
     WHERE q.project_id = p_project_id
       AND q.quotation_status = 'ACCEPTED'
     FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Cannot advance to production: project has no ACCEPTED quotation.';
    END IF;

    v_required_advance := ROUND(v_quotation_total * 0.30, 2);
    v_effective_advance := public.get_project_effective_advance_total(p_project_id);

    IF v_effective_advance < v_required_advance THEN
      SELECT EXISTS (
        SELECT 1
          FROM public.project_production_approvals ppa
         WHERE ppa.project_id = p_project_id
           AND ppa.quotation_id = v_quotation_id
      )
      INTO v_has_special_approval;

      IF NOT v_has_special_approval THEN
        RAISE EXCEPTION 'Cannot advance to Stage 6 (Production): effective advance payments (%) are below 30%% (%) of the accepted quotation total, and no OWNER special production approval exists.',
          v_effective_advance, v_required_advance;
      END IF;
    END IF;
  END IF;

  INSERT INTO public.project_status_history (
    project_id,
    old_stage_id,
    new_stage_id,
    change_type,
    changed_by,
    is_manual_change,
    change_reason
  )
  VALUES (
    p_project_id,
    v_old_stage_id,
    p_new_stage_id,
    v_change_type,
    p_user_id,
    p_is_manual_change,
    p_reason
  )
  RETURNING history_id INTO v_history_id;

  PERFORM set_config('app.stage_history_id', v_history_id::TEXT, TRUE);

  UPDATE public.projects
     SET current_stage_id = p_new_stage_id,
         updated_at = CURRENT_TIMESTAMP
   WHERE project_id = p_project_id;
END;
$$;

ALTER FUNCTION public.change_project_stage(BIGINT, BIGINT, BIGINT, BOOLEAN, TEXT) OWNER TO signboard_function_owner;
REVOKE ALL ON FUNCTION public.change_project_stage(BIGINT, BIGINT, BIGINT, BOOLEAN, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.change_project_stage(BIGINT, BIGINT, BIGINT, BOOLEAN, TEXT) TO signboard_app;

COMMIT;
