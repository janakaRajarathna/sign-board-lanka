-- ============================================================================
-- 02_budget_security_behavior.sql
-- Rollback-only behavioral verification for Migration 009.
-- TARGET: Disposable database ONLY: sign_board_lanka_erp_test_007
-- ROLE:   signboard_app (requires pre-created fixtures from
--         database/tests/009/00_setup_disposable_fixtures.sql run by DBA).
-- DO NOT run against the live database sign_board_lanka_erp.
-- All test mutations inside this script are rolled back at the end.
-- Note: ROLLBACK does NOT remove separately committed setup fixtures.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_owner_id         BIGINT;
  v_inactive_owner_id BIGINT;
  v_accounts_id      BIGINT;
  v_accounts2_id     BIGINT;
  v_pm_id            BIGINT;
  v_customer_id       BIGINT;
  v_proj_id           BIGINT;
  v_proj_dup_id       BIGINT;
  v_design_ok_id      BIGINT;
  v_design_pending_id BIGINT;
  v_budget_id         BIGINT;
  v_legacy_pend_id   BIGINT;
  v_legacy_appr_id   BIGINT;
  v_fixture_count    INTEGER;
  v_failed           BOOLEAN;
  v_constraint_name  TEXT;
BEGIN
  -- Safety guard: refuse to execute against any database other than the disposable test DB
  IF current_database() IS DISTINCT FROM 'sign_board_lanka_erp_test_007' THEN
    RAISE EXCEPTION 'SAFETY ABORT: 02_budget_security_behavior.sql may only run on disposable database sign_board_lanka_erp_test_007 (current: %). Never run against live database sign_board_lanka_erp.',
      current_database();
  END IF;

  IF current_user IS DISTINCT FROM 'signboard_app' THEN
    RAISE EXCEPTION 'SAFETY ABORT: Run 02_budget_security_behavior.sql as signboard_app (current role: %).',
      current_user;
  END IF;

  -- Resolve existing active role users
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
    RAISE EXCEPTION 'Fixture precondition failed: requires active OWNER, ACCOUNTS, and PROJECT_MANAGER users.';
  END IF;

  -- Optional read-only lookup for a second active ACCOUNTS user (Test 4)
  SELECT u.user_id INTO v_accounts2_id
  FROM public.users u
  JOIN public.roles r ON r.role_id = u.role_id
  WHERE r.role_name = 'ACCOUNTS'
    AND u.is_active IS TRUE
    AND u.user_id <> v_accounts_id
  ORDER BY u.user_id
  LIMIT 1;

  -- Optional read-only lookup for an existing inactive OWNER user (Test 9b)
  SELECT u.user_id INTO v_inactive_owner_id
  FROM public.users u
  JOIN public.roles r ON r.role_id = u.role_id
  WHERE r.role_name = 'OWNER'
    AND u.is_active IS FALSE
  ORDER BY u.user_id
  LIMIT 1;

  -- Locate pre-created Migration 009 fixtures (created by DBA via
  -- 00_setup_disposable_fixtures.sql). Fail clearly if missing, duplicated,
  -- or invalid. Do not INSERT into public.projects as signboard_app.
  SELECT COUNT(*) INTO v_fixture_count
  FROM public.customers
  WHERE email = 'm009-customer@test.local'
    AND is_active IS TRUE;

  IF v_fixture_count <> 1 THEN
    RAISE EXCEPTION 'Fixture precondition failed: expected exactly 1 active customer m009-customer@test.local (found %). Run 00_setup_disposable_fixtures.sql as DBA first.',
      v_fixture_count;
  END IF;

  SELECT customer_id INTO v_customer_id
  FROM public.customers
  WHERE email = 'm009-customer@test.local'
    AND is_active IS TRUE;

  SELECT COUNT(*) INTO v_fixture_count
  FROM public.projects
  WHERE project_code = 'SBL-M009-001'
    AND customer_id = v_customer_id
    AND project_status = 'ACTIVE'
    AND current_stage_id = 3;

  IF v_fixture_count <> 1 THEN
    RAISE EXCEPTION 'Fixture precondition failed: expected exactly 1 ACTIVE Stage 3 project SBL-M009-001 (found %). Run 00_setup_disposable_fixtures.sql as DBA first.',
      v_fixture_count;
  END IF;

  SELECT project_id INTO v_proj_id
  FROM public.projects
  WHERE project_code = 'SBL-M009-001'
    AND customer_id = v_customer_id
    AND project_status = 'ACTIVE'
    AND current_stage_id = 3;

  SELECT COUNT(*) INTO v_fixture_count
  FROM public.projects
  WHERE project_code = 'SBL-M009-002'
    AND customer_id = v_customer_id
    AND project_status = 'ACTIVE'
    AND current_stage_id = 3;

  IF v_fixture_count <> 1 THEN
    RAISE EXCEPTION 'Fixture precondition failed: expected exactly 1 ACTIVE Stage 3 project SBL-M009-002 (found %). Run 00_setup_disposable_fixtures.sql as DBA first.',
      v_fixture_count;
  END IF;

  SELECT project_id INTO v_proj_dup_id
  FROM public.projects
  WHERE project_code = 'SBL-M009-002'
    AND customer_id = v_customer_id
    AND project_status = 'ACTIVE'
    AND current_stage_id = 3;

  -- Require active PM assignment (ended_at IS NULL) on both fixture projects
  SELECT COUNT(DISTINCT project_id) INTO v_fixture_count
  FROM public.project_assignments
  WHERE project_id IN (v_proj_id, v_proj_dup_id)
    AND user_id = v_pm_id
    AND ended_at IS NULL;

  IF v_fixture_count <> 2 THEN
    RAISE EXCEPTION 'Fixture precondition failed: active PROJECT_MANAGER (%) assignment (ended_at IS NULL) missing on one or both fixture projects (found %).',
      v_pm_id, v_fixture_count;
  END IF;

  -- Locate exact APPROVED design on SBL-M009-001
  SELECT COUNT(*) INTO v_fixture_count
  FROM public.design_versions
  WHERE project_id = v_proj_id
    AND design_file_path = 'storage/designs/m009-ok.pdf'
    AND approval_status = 'APPROVED';

  IF v_fixture_count <> 1 THEN
    RAISE EXCEPTION 'Fixture precondition failed: expected exactly 1 APPROVED design storage/designs/m009-ok.pdf on SBL-M009-001 (found %).',
      v_fixture_count;
  END IF;

  SELECT design_id INTO v_design_ok_id
  FROM public.design_versions
  WHERE project_id = v_proj_id
    AND design_file_path = 'storage/designs/m009-ok.pdf'
    AND approval_status = 'APPROVED';

  -- Locate exact PENDING design on SBL-M009-002
  SELECT COUNT(*) INTO v_fixture_count
  FROM public.design_versions
  WHERE project_id = v_proj_dup_id
    AND design_file_path = 'storage/designs/m009-pending.pdf'
    AND approval_status = 'PENDING';

  IF v_fixture_count <> 1 THEN
    RAISE EXCEPTION 'Fixture precondition failed: expected exactly 1 PENDING design storage/designs/m009-pending.pdf on SBL-M009-002 (found %).',
      v_fixture_count;
  END IF;

  SELECT design_id INTO v_design_pending_id
  FROM public.design_versions
  WHERE project_id = v_proj_dup_id
    AND design_file_path = 'storage/designs/m009-pending.pdf'
    AND approval_status = 'PENDING';

  -- Ensure no pre-existing budgets exist on either fixture project
  SELECT COUNT(*) INTO v_fixture_count
  FROM public.budgets
  WHERE project_id IN (v_proj_id, v_proj_dup_id);

  IF v_fixture_count > 0 THEN
    RAISE EXCEPTION 'Fixture precondition failed: expected 0 pre-existing budgets on SBL-M009-001/002 (found %).',
      v_fixture_count;
  END IF;

  -- Create temp spoof tables (pg_temp first in caller search_path)
  CREATE TEMP TABLE design_versions (
    design_id BIGINT,
    project_id BIGINT,
    approval_status VARCHAR(20)
  ) ON COMMIT DROP;
  INSERT INTO pg_temp.design_versions VALUES (v_design_pending_id, v_proj_dup_id, 'APPROVED');

  CREATE TEMP TABLE users (
    user_id BIGINT,
    role_id BIGINT,
    is_active BOOLEAN
  ) ON COMMIT DROP;
  INSERT INTO pg_temp.users VALUES (v_accounts_id, 999999, TRUE);

  CREATE TEMP TABLE roles (
    role_id BIGINT,
    role_name VARCHAR(50)
  ) ON COMMIT DROP;
  INSERT INTO pg_temp.roles VALUES (999999, 'OWNER');

  PERFORM set_config('search_path', 'pg_temp, public', true);
  PERFORM set_config('app.current_user_id', v_accounts_id::TEXT, true);

  -- --------------------------------------------------------------------------
  -- Test 1 (B-01): pg_temp.design_versions spoof must NOT bypass design check
  -- --------------------------------------------------------------------------
  v_failed := FALSE;
  BEGIN
    INSERT INTO public.budgets (project_id, design_id, version_number, approval_status, prepared_by)
    VALUES (v_proj_dup_id, v_design_pending_id, 1, 'DRAFT', v_accounts_id);
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Cannot create budget: Design must be APPROVED first.' THEN
      v_failed := TRUE;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL (B-01): pg_temp.design_versions spoof bypassed check_design_approval()';
  END IF;
  RAISE NOTICE 'PASS (B-01): pg_temp.design_versions spoof rejected';

  -- --------------------------------------------------------------------------
  -- Test 1b (D-01): INSERT with explicit NULL approval_status must fail
  -- --------------------------------------------------------------------------
  v_failed := FALSE;
  BEGIN
    INSERT INTO public.budgets (project_id, design_id, version_number, approval_status, prepared_by)
    VALUES (v_proj_id, v_design_ok_id, 99, NULL, v_accounts_id);
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Budget approval_status cannot be NULL' THEN
      v_failed := TRUE;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL (D-01): INSERT with NULL approval_status succeeded';
  END IF;
  RAISE NOTICE 'PASS (D-01): INSERT with NULL approval_status rejected';

  -- Reset search_path to public for remaining tests where needed
  -- Create valid DRAFT budget as ACCOUNTS user 1
  INSERT INTO public.budgets (project_id, design_id, version_number, approval_status, prepared_by, budget_notes)
  VALUES (v_proj_id, v_design_ok_id, 1, 'DRAFT', v_accounts_id, 'Initial notes')
  RETURNING budget_id INTO v_budget_id;

  -- --------------------------------------------------------------------------
  -- Test 1c (D-01): UPDATE setting approval_status to NULL must fail
  -- --------------------------------------------------------------------------
  v_failed := FALSE;
  BEGIN
    UPDATE public.budgets SET approval_status = NULL WHERE budget_id = v_budget_id;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Budget approval_status cannot be NULL' THEN
      v_failed := TRUE;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL (D-01): UPDATE setting approval_status to NULL succeeded';
  END IF;
  RAISE NOTICE 'PASS (D-01): UPDATE setting approval_status to NULL rejected';

  -- --------------------------------------------------------------------------
  -- Test 2 (A-01): Duplicate active budget for same project must fail (23505)
  -- --------------------------------------------------------------------------
  v_failed := FALSE;
  v_constraint_name := NULL;
  BEGIN
    INSERT INTO public.budgets (project_id, design_id, version_number, approval_status, prepared_by)
    VALUES (v_proj_id, v_design_ok_id, 2, 'DRAFT', v_accounts_id);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_constraint_name = CONSTRAINT_NAME;
    v_failed := (v_constraint_name = 'uq_budgets_one_active_per_project');
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL (A-01): Duplicate active budget was not rejected by expected index (constraint=%).',
      v_constraint_name;
  END IF;
  RAISE NOTICE 'PASS (A-01): Duplicate active budget rejected with 23505';

  -- --------------------------------------------------------------------------
  -- Test 3 (D-01): DRAFT -> DRAFT without app.current_user_id must fail
  -- --------------------------------------------------------------------------
  PERFORM set_config('app.current_user_id', '', true);
  v_failed := FALSE;
  BEGIN
    UPDATE public.budgets SET budget_notes = 'Unauthorized edit' WHERE budget_id = v_budget_id;
  EXCEPTION WHEN OTHERS THEN
    v_failed := (SQLERRM = 'Trusted session actor (app.current_user_id) must be set to a valid user ID in the transaction.');
    IF NOT v_failed THEN
      RAISE;
    END IF;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL (D-01): DRAFT -> DRAFT without app.current_user_id succeeded';
  END IF;
  RAISE NOTICE 'PASS (D-01): DRAFT -> DRAFT without actor rejected';

  -- --------------------------------------------------------------------------
  -- Test 4 (D-01): Non-preparer ACCOUNTS user 2 cannot edit or submit DRAFT
  -- --------------------------------------------------------------------------
  IF v_accounts2_id IS NOT NULL THEN
    PERFORM set_config('app.current_user_id', v_accounts2_id::TEXT, true);
    v_failed := FALSE;
    BEGIN
      UPDATE public.budgets SET budget_notes = 'Other accounts edit' WHERE budget_id = v_budget_id;
    EXCEPTION WHEN OTHERS THEN
      v_failed := (SQLERRM = 'Only the budget preparer or an active OWNER can modify or submit this DRAFT budget.');
      IF NOT v_failed THEN
        RAISE;
      END IF;
    END;
    IF NOT v_failed THEN
      RAISE EXCEPTION 'FAIL (D-01): Non-preparer ACCOUNTS edited another DRAFT';
    END IF;
    RAISE NOTICE 'PASS (D-01): Non-preparer ACCOUNTS edit on another DRAFT rejected';
  ELSE
    RAISE NOTICE 'SKIP (D-01): No second active ACCOUNTS user found for cross-preparer DRAFT test';
  END IF;

  -- --------------------------------------------------------------------------
  -- Test 5 (D-01): Empty DRAFT -> PENDING must fail
  -- --------------------------------------------------------------------------
  PERFORM set_config('app.current_user_id', v_accounts_id::TEXT, true);
  v_failed := FALSE;
  BEGIN
    UPDATE public.budgets
    SET approval_status = 'PENDING', submitted_by = v_accounts_id, submitted_at = CURRENT_TIMESTAMP
    WHERE budget_id = v_budget_id;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Cannot submit an empty budget. Add at least one line item first.' THEN
      v_failed := TRUE;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL (D-01): Empty DRAFT -> PENDING succeeded';
  END IF;
  RAISE NOTICE 'PASS (D-01): Empty DRAFT -> PENDING rejected';

  -- --------------------------------------------------------------------------
  -- Test 6 (D-01): Cross-state metadata contamination on DRAFT must fail
  -- --------------------------------------------------------------------------
  v_failed := FALSE;
  BEGIN
    UPDATE public.budgets
    SET rejected_by = v_owner_id, rejected_at = CURRENT_TIMESTAMP, revision_reason = 'Spoof'
    WHERE budget_id = v_budget_id;
  EXCEPTION WHEN OTHERS THEN
    v_failed := (SQLERRM = 'A DRAFT or PENDING budget cannot have rejection metadata.');
    IF NOT v_failed THEN
      RAISE;
    END IF;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL (D-01): Rejection metadata allowed on DRAFT';
  END IF;
  RAISE NOTICE 'PASS (D-01): Cross-state metadata on DRAFT rejected';

  -- --------------------------------------------------------------------------
  -- Test 7 (D-01): Immutable fields cannot be modified (independent checks)
  --   budget_id, created_at, project_id, design_id, version_number, prepared_by
  -- --------------------------------------------------------------------------
  v_failed := FALSE;
  BEGIN
    UPDATE public.budgets SET budget_id = v_budget_id + 1000000 WHERE budget_id = v_budget_id;
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE = '428C9' THEN
      v_failed := TRUE;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL (D-01): budget_id modification succeeded';
  END IF;
  RAISE NOTICE 'PASS (D-01): immutable budget_id rejected by PostgreSQL identity protection (SQLSTATE 428C9)';

  v_failed := FALSE;
  BEGIN
    UPDATE public.budgets SET created_at = created_at - INTERVAL '1 day' WHERE budget_id = v_budget_id;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Budget identity, project, design, version_number, prepared_by, and created_at cannot be modified.' THEN
      v_failed := TRUE;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL (D-01): created_at modification succeeded';
  END IF;
  RAISE NOTICE 'PASS (D-01): immutable created_at rejected';

  v_failed := FALSE;
  BEGIN
    UPDATE public.budgets SET project_id = v_proj_dup_id WHERE budget_id = v_budget_id;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Budget identity, project, design, version_number, prepared_by, and created_at cannot be modified.'
       OR SQLERRM = 'Cannot create budget: Design must be APPROVED first.' THEN
      v_failed := TRUE;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL (D-01): project_id modification succeeded';
  END IF;
  RAISE NOTICE 'PASS (D-01): immutable project_id rejected';

  v_failed := FALSE;
  BEGIN
    UPDATE public.budgets SET design_id = v_design_pending_id WHERE budget_id = v_budget_id;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Budget identity, project, design, version_number, prepared_by, and created_at cannot be modified.'
       OR SQLERRM = 'Cannot create budget: Design must be APPROVED first.' THEN
      v_failed := TRUE;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL (D-01): design_id modification succeeded';
  END IF;
  RAISE NOTICE 'PASS (D-01): immutable design_id rejected';

  v_failed := FALSE;
  BEGIN
    UPDATE public.budgets SET version_number = 99 WHERE budget_id = v_budget_id;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Budget identity, project, design, version_number, prepared_by, and created_at cannot be modified.' THEN
      v_failed := TRUE;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL (D-01): version_number modification succeeded';
  END IF;
  RAISE NOTICE 'PASS (D-01): immutable version_number rejected';

  v_failed := FALSE;
  BEGIN
    UPDATE public.budgets SET prepared_by = v_owner_id WHERE budget_id = v_budget_id;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Budget identity, project, design, version_number, prepared_by, and created_at cannot be modified.' THEN
      v_failed := TRUE;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL (D-01): prepared_by modification succeeded';
  END IF;
  RAISE NOTICE 'PASS (D-01): immutable prepared_by rejected';

  -- --------------------------------------------------------------------------
  -- Test 8: Add line item and perform valid DRAFT -> PENDING submission
  -- --------------------------------------------------------------------------
  INSERT INTO public.budget_items (budget_id, item_name, category, quantity, unit_cost, total_cost)
  VALUES (v_budget_id, 'Acrylic Sheet', 'Materials', 2, 1000.00, 2000.00);

  UPDATE public.budgets
  SET approval_status = 'PENDING', submitted_by = v_accounts_id, submitted_at = CURRENT_TIMESTAMP
  WHERE budget_id = v_budget_id;
  RAISE NOTICE 'PASS: Valid DRAFT -> PENDING succeeded';

  -- --------------------------------------------------------------------------
  -- Test 9 (B-02): ACCOUNTS cannot approve even with pg_temp.users/roles spoof
  --   budget_owner_approval_trigger fires before budget_workflow_transition_trigger
  --   (alphabetical), so either OWNER rejection message is expected.
  -- --------------------------------------------------------------------------
  PERFORM set_config('search_path', 'pg_temp, public', true);
  PERFORM set_config('app.current_user_id', v_accounts_id::TEXT, true);
  v_failed := FALSE;
  BEGIN
    UPDATE public.budgets
    SET approval_status = 'APPROVED', approved_by = v_accounts_id, approved_at = CURRENT_TIMESTAMP
    WHERE budget_id = v_budget_id;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Only OWNER can approve budgets.' THEN
      v_failed := TRUE;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL (B-02): ACCOUNTS approval succeeded under pg_temp spoof';
  END IF;
  RAISE NOTICE 'PASS (B-02): ACCOUNTS approval rejected by OWNER authorization rule under pg_temp.users/roles spoof';

  -- --------------------------------------------------------------------------
  -- Test 9b (D-01): Inactive OWNER cannot approve a PENDING budget
  -- --------------------------------------------------------------------------
  IF v_inactive_owner_id IS NOT NULL THEN
    PERFORM set_config('app.current_user_id', v_inactive_owner_id::TEXT, true);
    v_failed := FALSE;
    BEGIN
      UPDATE public.budgets
      SET approval_status = 'APPROVED', approved_by = v_inactive_owner_id, approved_at = CURRENT_TIMESTAMP
      WHERE budget_id = v_budget_id;
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM = 'Only an active OWNER can approve a budget.' THEN
        v_failed := TRUE;
      ELSE
        RAISE;
      END IF;
    END;
    IF NOT v_failed THEN
      RAISE EXCEPTION 'FAIL (D-01): Inactive OWNER approval succeeded';
    END IF;
    RAISE NOTICE 'PASS (D-01): Inactive OWNER approval rejected';
  ELSE
    RAISE NOTICE 'SKIP (D-01): No existing inactive OWNER user found for inactive-approver test';
  END IF;

  -- --------------------------------------------------------------------------
  -- Test 10 (D-01): PENDING budget_notes and submission metadata tampering
  -- --------------------------------------------------------------------------
  PERFORM set_config('app.current_user_id', v_owner_id::TEXT, true);
  v_failed := FALSE;
  BEGIN
    UPDATE public.budgets
    SET approval_status = 'APPROVED',
        approved_by = v_owner_id,
        approved_at = CURRENT_TIMESTAMP,
        budget_notes = 'Tampered after submit'
    WHERE budget_id = v_budget_id;
  EXCEPTION WHEN OTHERS THEN
    v_failed := (SQLERRM = 'Budget notes cannot be modified after submission.');
    IF NOT v_failed THEN
      RAISE;
    END IF;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL (D-01): PENDING budget_notes tampering succeeded';
  END IF;

  v_failed := FALSE;
  BEGIN
    UPDATE public.budgets
    SET approval_status = 'APPROVED',
        approved_by = v_owner_id,
        approved_at = CURRENT_TIMESTAMP,
        rejected_by = v_owner_id
    WHERE budget_id = v_budget_id;
  EXCEPTION WHEN OTHERS THEN
    v_failed := (SQLERRM = 'An approved budget cannot have rejection metadata.');
    IF NOT v_failed THEN
      RAISE;
    END IF;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL (D-01): Cross-state rejected_by allowed during APPROVED transition';
  END IF;
  RAISE NOTICE 'PASS (D-01): PENDING tampering and cross-state metadata rejected';

  -- --------------------------------------------------------------------------
  -- Test 11: Valid OWNER revision request (PENDING -> REJECTED)
  -- --------------------------------------------------------------------------
  UPDATE public.budgets
  SET approval_status = 'REJECTED',
      rejected_by = v_owner_id,
      rejected_at = CURRENT_TIMESTAMP,
      revision_reason = 'Revise material quantities'
  WHERE budget_id = v_budget_id;
  RAISE NOTICE 'PASS: Valid OWNER PENDING -> REJECTED succeeded';

  -- --------------------------------------------------------------------------
  -- Test 12: After REJECTED, a new DRAFT v2 can be created & approved by OWNER
  -- --------------------------------------------------------------------------
  PERFORM set_config('app.current_user_id', v_accounts_id::TEXT, true);
  INSERT INTO public.budgets (project_id, design_id, version_number, approval_status, prepared_by)
  VALUES (v_proj_id, v_design_ok_id, 2, 'DRAFT', v_accounts_id)
  RETURNING budget_id INTO v_budget_id;

  INSERT INTO public.budget_items (budget_id, item_name, category, quantity, unit_cost, total_cost)
  VALUES (v_budget_id, 'LED Modules', 'Materials', 5, 500.00, 2500.00);

  UPDATE public.budgets
  SET approval_status = 'PENDING', submitted_by = v_accounts_id, submitted_at = CURRENT_TIMESTAMP
  WHERE budget_id = v_budget_id;

  PERFORM set_config('app.current_user_id', v_owner_id::TEXT, true);
  UPDATE public.budgets
  SET approval_status = 'APPROVED', approved_by = v_owner_id, approved_at = CURRENT_TIMESTAMP
  WHERE budget_id = v_budget_id;
  RAISE NOTICE 'PASS: Superseding REJECTED budget with v2 and OWNER approval succeeded';

  -- --------------------------------------------------------------------------
  -- Test 12b: Approved budget cannot be deleted (baseline DELETE guard)
  -- --------------------------------------------------------------------------
    -- --------------------------------------------------------------------------
  -- Test 12b: Application role cannot DELETE an approved budget (ACL guard)
  -- --------------------------------------------------------------------------
  v_failed := FALSE;
  BEGIN
    DELETE FROM public.budgets WHERE budget_id = v_budget_id;
  EXCEPTION WHEN OTHERS THEN
    v_failed := (SQLSTATE = '42501');
    IF NOT v_failed THEN
      RAISE;
    END IF;
  END;

  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL: Application role unexpectedly had DELETE permission on budgets';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.budgets WHERE budget_id = v_budget_id) THEN
    RAISE EXCEPTION 'FAIL: Approved budget row disappeared after denied DELETE';
  END IF;

  RAISE NOTICE 'PASS: Application role DELETE denied by table privileges; approved budget preserved';

  -- --------------------------------------------------------------------------
  -- Test 13: Legacy APPROVED row remains immutable (if present)
  -- --------------------------------------------------------------------------
   SELECT b.budget_id INTO v_legacy_appr_id
  FROM public.budgets b
  WHERE b.approval_status = 'APPROVED'
    AND b.submitted_by IS NULL
  LIMIT 1;

  IF v_legacy_appr_id IS NOT NULL THEN
    v_failed := FALSE;
    BEGIN
      UPDATE public.budgets
      SET budget_notes = 'Should fail'
      WHERE budget_id = v_legacy_appr_id;
    EXCEPTION WHEN OTHERS THEN
      v_failed := (SQLSTATE = 'P0001');
      IF NOT v_failed THEN
        RAISE;
      END IF;
    END;

    IF NOT v_failed THEN
      RAISE EXCEPTION 'FAIL: Legacy APPROVED budget (%) was mutable', v_legacy_appr_id;
    END IF;

    RAISE NOTICE 'PASS: Legacy APPROVED budget (%) remains read-only', v_legacy_appr_id;
  ELSE
    RAISE NOTICE 'SKIP: No legacy APPROVED budget with submitted_by IS NULL found';
  END IF;

  -- --------------------------------------------------------------------------
  -- Test 14 (Conditional Legacy): Empty PENDING row with existing submission
  --   metadata (submitted_by IS NOT NULL AND submitted_at IS NOT NULL) can
  --   still be REJECTED by OWNER. Never repairs or updates legacy metadata.
  -- --------------------------------------------------------------------------
  SELECT b.budget_id INTO v_legacy_pend_id
  FROM public.budgets b
  WHERE b.approval_status = 'PENDING'
    AND b.submitted_by IS NOT NULL
    AND b.submitted_at IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.budget_items bi WHERE bi.budget_id = b.budget_id)
  LIMIT 1;

  IF v_legacy_pend_id IS NOT NULL THEN
    UPDATE public.budgets
    SET approval_status = 'REJECTED',
        rejected_by = v_owner_id,
        rejected_at = CURRENT_TIMESTAMP,
        revision_reason = 'Legacy empty pending budget rejected'
    WHERE budget_id = v_legacy_pend_id;
    RAISE NOTICE 'PASS: Legacy empty PENDING budget (%) can still be REJECTED by OWNER', v_legacy_pend_id;
  ELSE
    RAISE NOTICE 'SKIP: No legacy empty PENDING budget with non-NULL submitted_by and submitted_at found in disposable DB';
  END IF;
END;
$$;

ROLLBACK;
