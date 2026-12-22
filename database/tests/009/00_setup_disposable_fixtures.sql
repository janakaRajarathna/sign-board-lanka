-- ============================================================================
-- 00_setup_disposable_fixtures.sql
-- Privileged fixture setup for Migration 009 Behavior Test 02.
-- TARGET: Disposable database ONLY: sign_board_lanka_erp_test_007
-- ROLE:   Authorized DBA / schema owner (e.g., postgres). DO NOT run as signboard_app.
--
-- Creates uniquely identifiable, reusable Migration 009 fixtures:
--   - Customer: m009-customer@test.local
--   - Projects: SBL-M009-001 (APPROVED design v1) & SBL-M009-002 (PENDING design v1)
--   - Active PM assignments (ended_at IS NULL) on both projects
--   - Valid Migration 003 design_versions + automatic design_history rows
--
-- Does NOT insert/modify users or roles, disable triggers, weaken constraints,
-- grant privileges, or create any budget rows.
-- Fails safely if any Migration 009 fixture already exists (no duplicates).
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_owner_id          BIGINT;
  v_accounts_id       BIGINT;
  v_pm_id             BIGINT;
  v_stage3_id         BIGINT;
  v_customer_id       BIGINT;
  v_proj_id           BIGINT;
  v_proj_pending_id   BIGINT;
  v_design_ok_id      BIGINT;
  v_design_pending_id BIGINT;
  v_existing_cust     INTEGER;
  v_existing_proj     INTEGER;
  v_existing_designs  INTEGER;
BEGIN
  -- Strict safety guards: disposable DB and non-app privileged role only
  IF current_database() IS DISTINCT FROM 'sign_board_lanka_erp_test_007' THEN
    RAISE EXCEPTION 'SAFETY ABORT: 00_setup_disposable_fixtures.sql may only run on sign_board_lanka_erp_test_007 (current: %).',
      current_database();
  END IF;

  IF current_user = 'signboard_app' THEN
    RAISE EXCEPTION 'SAFETY ABORT: Run 00_setup_disposable_fixtures.sql as an authorized DBA role (e.g., postgres), not signboard_app.';
  END IF;

  -- Fail safely if any previous Migration 009 fixture set already exists
  SELECT COUNT(*) INTO v_existing_cust
  FROM public.customers
  WHERE email = 'm009-customer@test.local';

  SELECT COUNT(*) INTO v_existing_proj
  FROM public.projects
  WHERE project_code IN ('SBL-M009-001', 'SBL-M009-002');

  SELECT COUNT(*) INTO v_existing_designs
  FROM public.design_versions
  WHERE design_file_path IN ('storage/designs/m009-ok.pdf', 'storage/designs/m009-pending.pdf');

  IF v_existing_cust > 0 OR v_existing_proj > 0 OR v_existing_designs > 0 THEN
    RAISE EXCEPTION
      'Fixture setup aborted: existing Migration 009 fixture rows detected (customers=%, projects=%, designs=%). Run cleanup or restore disposable DB before re-running setup.',
      v_existing_cust, v_existing_proj, v_existing_designs;
  END IF;

  -- Resolve existing active OWNER, ACCOUNTS, and PROJECT_MANAGER users (do not create users)
  SELECT u.user_id INTO v_owner_id
  FROM public.users u
  JOIN public.roles r ON r.role_id = u.role_id
  WHERE r.role_name = 'OWNER' AND u.is_active IS TRUE
  ORDER BY u.user_id
  LIMIT 1;

  SELECT u.user_id INTO v_accounts_id
  FROM public.users u
  JOIN public.roles r ON r.role_id = u.role_id
  WHERE r.role_name = 'ACCOUNTS' AND u.is_active IS TRUE
  ORDER BY u.user_id
  LIMIT 1;

  SELECT u.user_id INTO v_pm_id
  FROM public.users u
  JOIN public.roles r ON r.role_id = u.role_id
  WHERE r.role_name = 'PROJECT_MANAGER' AND u.is_active IS TRUE
  ORDER BY u.user_id
  LIMIT 1;

  IF v_owner_id IS NULL OR v_accounts_id IS NULL OR v_pm_id IS NULL THEN
    RAISE EXCEPTION 'Fixture setup precondition failed: requires existing active OWNER, ACCOUNTS, and PROJECT_MANAGER users.';
  END IF;

  -- Require Stage 3 (DESIGN, stage_id = 3, stage_order = 3)
  SELECT stage_id INTO v_stage3_id
  FROM public.project_stages
  WHERE stage_id = 3 AND stage_order = 3
  LIMIT 1;

  IF v_stage3_id IS NULL THEN
    RAISE EXCEPTION 'Fixture setup precondition failed: Stage 3 (DESIGN, stage_id=3, stage_order=3) not found.';
  END IF;

  -- 1. Customer fixture
  INSERT INTO public.customers (full_name, email, phone, address, is_active)
  VALUES ('M009 Test Customer', 'm009-customer@test.local', '0770000999', 'Colombo', TRUE)
  RETURNING customer_id INTO v_customer_id;

  -- 2. Two ACTIVE Stage 3 (DESIGN) project fixtures
  INSERT INTO public.projects (project_code, project_name, customer_id, current_stage_id, project_status, created_by)
  VALUES ('SBL-M009-001', 'M009 Test Project 1', v_customer_id, v_stage3_id, 'ACTIVE', v_owner_id)
  RETURNING project_id INTO v_proj_id;

  INSERT INTO public.projects (project_code, project_name, customer_id, current_stage_id, project_status, created_by)
  VALUES ('SBL-M009-002', 'M009 Test Project 2', v_customer_id, v_stage3_id, 'ACTIVE', v_owner_id)
  RETURNING project_id INTO v_proj_pending_id;

  -- 3. Active PM assignments (ended_at IS NULL)
  INSERT INTO public.project_assignments (project_id, user_id, assigned_by)
  VALUES
    (v_proj_id, v_pm_id, v_owner_id),
    (v_proj_pending_id, v_pm_id, v_owner_id);

  -- 4. Valid PENDING v1 design submissions under active PROJECT_MANAGER
  --    (Migration 003 trigger automatically records design_history 'SUBMITTED')
  PERFORM set_config('app.current_user_id', v_pm_id::TEXT, true);

  INSERT INTO public.design_versions (
    project_id, version_number, design_file_path, original_filename,
    stored_filename, mime_type, file_size, design_notes, approval_status, created_by
  )
  VALUES (
    v_proj_id, 1, 'storage/designs/m009-ok.pdf', 'm009-ok.pdf',
    'm009-ok.pdf', 'application/pdf', 1024, 'M009 approved design fixture', 'PENDING', v_pm_id
  )
  RETURNING design_id INTO v_design_ok_id;

  INSERT INTO public.design_versions (
    project_id, version_number, design_file_path, original_filename,
    stored_filename, mime_type, file_size, design_notes, approval_status, created_by
  )
  VALUES (
    v_proj_pending_id, 1, 'storage/designs/m009-pending.pdf', 'm009-pending.pdf',
    'm009-pending.pdf', 'application/pdf', 1024, 'M009 pending design fixture', 'PENDING', v_pm_id
  )
  RETURNING design_id INTO v_design_pending_id;

  -- 5. Approve SBL-M009-001 design under active OWNER
  --    (Migration 003 trigger automatically records design_history 'APPROVED')
  PERFORM set_config('app.current_user_id', v_owner_id::TEXT, true);

  UPDATE public.design_versions
  SET approval_status = 'APPROVED',
      approved_by = v_owner_id,
      approved_at = CURRENT_TIMESTAMP
  WHERE design_id = v_design_ok_id;

  RAISE NOTICE 'PASS: Migration 009 disposable fixtures created (customer=%, proj_ok=%, proj_pending=%, design_ok=%, design_pending=%).',
    v_customer_id, v_proj_id, v_proj_pending_id, v_design_ok_id, v_design_pending_id;
END;
$$;

COMMIT;
