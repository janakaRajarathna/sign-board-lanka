-- Migration 019: Allow ACCOUNTS to complete a project when full final payment is recorded
--
-- Previously, public.change_project_status() only permitted OWNER to transition
-- a project from ACTIVE to COMPLETED. When ACCOUNTS recorded the final payment
-- that settled the invoice in full, automatic project completion would be rejected.
--
-- This migration allows ACCOUNTS to transition ACTIVE -> COMPLETED while keeping
-- CANCELLED and REACTIVATED strictly OWNER-only. The check_project_completion_trigger
-- on public.projects still enforces that an invoice exists, all applicable
-- installations are COMPLETED and OWNER-verified, and effective paid total equals
-- the invoice total.

BEGIN;

CREATE OR REPLACE FUNCTION public.change_project_status(
  p_project_id bigint,
  p_user_id bigint,
  p_new_status character varying,
  p_reason text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_session_actor_raw TEXT;
  v_session_actor_id BIGINT;
  v_old_status VARCHAR(20);
  v_role_name VARCHAR(50);
  v_is_active BOOLEAN;
  v_change_type VARCHAR(20);
  v_history_id BIGINT;
BEGIN
  v_session_actor_raw := NULLIF(btrim(current_setting('app.current_user_id', true)), '');
  IF v_session_actor_raw IS NULL
     OR v_session_actor_raw !~ '^[1-9][0-9]*$'
     OR length(v_session_actor_raw) > 19
     OR v_session_actor_raw::NUMERIC > 9223372036854775807 THEN
    RAISE EXCEPTION 'Trusted session actor (app.current_user_id) is required and must be a valid positive BIGINT'
      USING ERRCODE = '42501';
  END IF;

  v_session_actor_id := v_session_actor_raw::BIGINT;
  IF v_session_actor_id IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'Trusted session actor (app.current_user_id) must match p_user_id'
      USING ERRCODE = '42501';
  END IF;

  SELECT project_status
    INTO v_old_status
    FROM public.projects
   WHERE project_id = p_project_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project not found.';
  END IF;

  SELECT u.is_active, r.role_name
    INTO v_is_active, v_role_name
    FROM public.users u
    JOIN public.roles r ON r.role_id = u.role_id
   WHERE u.user_id = p_user_id;

  IF NOT FOUND OR v_is_active = FALSE THEN
    RAISE EXCEPTION 'Invalid or inactive user.'
      USING ERRCODE = '42501';
  END IF;

  IF v_old_status = 'ACTIVE'
     AND p_new_status = 'CANCELLED' THEN
    v_change_type := 'PROJECT_CANCELLED';
  ELSIF v_old_status = 'CANCELLED'
     AND p_new_status = 'ACTIVE' THEN
    v_change_type := 'PROJECT_REACTIVATED';
  ELSIF v_old_status = 'ACTIVE'
     AND p_new_status = 'COMPLETED' THEN
    v_change_type := 'PROJECT_COMPLETED';
  ELSE
    RAISE EXCEPTION 'This project status transition is not allowed.';
  END IF;

  IF v_change_type IN ('PROJECT_CANCELLED', 'PROJECT_REACTIVATED') THEN
    IF v_role_name <> 'OWNER' THEN
      RAISE EXCEPTION 'Only an OWNER can change this project status.';
    END IF;
  ELSIF v_change_type = 'PROJECT_COMPLETED' THEN
    IF v_role_name NOT IN ('OWNER', 'ACCOUNTS') THEN
      RAISE EXCEPTION 'Only an OWNER or ACCOUNTS can complete this project.';
    END IF;
  END IF;

  IF v_change_type IN ('PROJECT_CANCELLED', 'PROJECT_REACTIVATED') THEN
    IF p_reason IS NULL OR TRIM(p_reason) = '' THEN
      RAISE EXCEPTION 'A reason is required.';
    END IF;
  END IF;

  INSERT INTO public.project_status_history (
    project_id,
    old_stage_id,
    new_stage_id,
    old_project_status,
    new_project_status,
    change_type,
    changed_by,
    is_manual_change,
    change_reason
  )
  VALUES (
    p_project_id,
    NULL,
    NULL,
    v_old_status,
    p_new_status,
    v_change_type,
    p_user_id,
    FALSE,
    p_reason
  )
  RETURNING history_id INTO v_history_id;

  PERFORM set_config('app.status_history_id', v_history_id::TEXT, TRUE);

  UPDATE public.projects
     SET project_status = p_new_status,
         updated_at = CURRENT_TIMESTAMP,
         completed_at = CASE
           WHEN p_new_status = 'COMPLETED'
           THEN CURRENT_TIMESTAMP
           ELSE completed_at
         END
   WHERE project_id = p_project_id;
END;
$$;

ALTER FUNCTION public.change_project_status(BIGINT, BIGINT, VARCHAR, TEXT) OWNER TO signboard_function_owner;
REVOKE ALL ON FUNCTION public.change_project_status(BIGINT, BIGINT, VARCHAR, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.change_project_status(BIGINT, BIGINT, VARCHAR, TEXT) TO signboard_app;

COMMIT;
