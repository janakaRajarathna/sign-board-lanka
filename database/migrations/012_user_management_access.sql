-- 012_user_management_access.sql
-- Owner-only Staff User Registration & Access Control (PROJECT_MANAGER & ACCOUNTS)
-- Apply as DBA ONLY. DO NOT run as signboard_app.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.users') IS NULL OR to_regclass('public.roles') IS NULL THEN
    RAISE EXCEPTION 'Migration 012 precondition failed: users or roles table is missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_app') THEN
    RAISE EXCEPTION 'Migration 012 precondition failed: role signboard_app is missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_function_owner') THEN
    RAISE EXCEPTION 'Migration 012 precondition failed: role signboard_function_owner is missing';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.create_erp_user(
  p_full_name     VARCHAR(150),
  p_email         VARCHAR(255),
  p_password_hash TEXT,
  p_role_name     VARCHAR(50)
)
RETURNS TABLE (
  user_id    BIGINT,
  full_name  VARCHAR,
  email      VARCHAR,
  role_name  VARCHAR,
  is_active  BOOLEAN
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
  v_clean_name    VARCHAR(150);
  v_clean_email   VARCHAR(255);
  v_clean_role    VARCHAR(50);
  v_role_id       BIGINT;
  v_new_user_id   BIGINT;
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
    RAISE EXCEPTION 'Only an active OWNER may register ERP users'
      USING ERRCODE = '42501';
  END IF;

  v_clean_name := NULLIF(btrim(COALESCE(p_full_name, '')), '');
  v_clean_email := NULLIF(lower(btrim(COALESCE(p_email, ''))), '');
  v_clean_role := upper(btrim(COALESCE(p_role_name, '')));

  IF v_clean_name IS NULL OR length(v_clean_name) < 2 THEN
    RAISE EXCEPTION 'Full name must be at least 2 characters'
      USING ERRCODE = '22023';
  END IF;

  IF v_clean_email IS NULL OR v_clean_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' THEN
    RAISE EXCEPTION 'A valid email address is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_password_hash IS NULL OR p_password_hash !~ '^\$argon2id\$' THEN
    RAISE EXCEPTION 'A valid Argon2id password hash is required'
      USING ERRCODE = '22023';
  END IF;

  IF v_clean_role NOT IN ('PROJECT_MANAGER', 'ACCOUNTS') THEN
    RAISE EXCEPTION 'Only PROJECT_MANAGER or ACCOUNTS accounts may be registered here'
      USING ERRCODE = '22023';
  END IF;

  SELECT r.role_id
    INTO v_role_id
    FROM public.roles r
   WHERE r.role_name = v_clean_role;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Role (%) not found', v_clean_role
      USING ERRCODE = 'P0002';
  END IF;

  IF EXISTS (SELECT 1 FROM public.users u WHERE lower(u.email) = v_clean_email) THEN
    RAISE EXCEPTION 'A user with email (%) already exists', v_clean_email
      USING ERRCODE = '23505';
  END IF;

  INSERT INTO public.users (role_id, full_name, email, password_hash, is_active)
  VALUES (v_role_id, v_clean_name, v_clean_email, p_password_hash, TRUE)
  RETURNING users.user_id INTO v_new_user_id;

  RETURN QUERY
  SELECT u.user_id, u.full_name, u.email, r.role_name, u.is_active
    FROM public.users u
    JOIN public.roles r ON r.role_id = u.role_id
   WHERE u.user_id = v_new_user_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.set_erp_user_active(
  p_target_user_id BIGINT,
  p_is_active      BOOLEAN
)
RETURNS TABLE (
  user_id   BIGINT,
  is_active BOOLEAN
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
  v_target_role   VARCHAR(50);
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
    RAISE EXCEPTION 'Only an active OWNER may update user access'
      USING ERRCODE = '42501';
  END IF;

  IF p_target_user_id IS NULL OR p_target_user_id <= 0 THEN
    RAISE EXCEPTION 'Valid target user_id is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_target_user_id = v_actor_id THEN
    RAISE EXCEPTION 'You cannot change your own active status'
      USING ERRCODE = '22023';
  END IF;

  SELECT r.role_name
    INTO v_target_role
    FROM public.users u
    JOIN public.roles r ON r.role_id = u.role_id
   WHERE u.user_id = p_target_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target user (%) not found', p_target_user_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_target_role NOT IN ('PROJECT_MANAGER', 'ACCOUNTS') THEN
    RAISE EXCEPTION 'Only PROJECT_MANAGER or ACCOUNTS access may be modified here'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.users
     SET is_active = COALESCE(p_is_active, FALSE)
   WHERE users.user_id = p_target_user_id;

  RETURN QUERY
  SELECT u.user_id, u.is_active
    FROM public.users u
   WHERE u.user_id = p_target_user_id;
END;
$$;

GRANT CREATE ON SCHEMA public TO signboard_function_owner;
ALTER FUNCTION public.create_erp_user(VARCHAR, VARCHAR, TEXT, VARCHAR) OWNER TO signboard_function_owner;
ALTER FUNCTION public.set_erp_user_active(BIGINT, BOOLEAN) OWNER TO signboard_function_owner;
REVOKE CREATE ON SCHEMA public FROM signboard_function_owner;

REVOKE ALL ON FUNCTION public.create_erp_user(VARCHAR, VARCHAR, TEXT, VARCHAR) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.set_erp_user_active(BIGINT, BOOLEAN) FROM PUBLIC;

COMMIT;
