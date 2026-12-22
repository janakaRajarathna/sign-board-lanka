-- ============================================================================
-- 03_cleanup_disposable_fixtures.sql
-- Privileged cleanup script for Migration 009 disposable fixtures.
-- TARGET: Disposable database ONLY: sign_board_lanka_erp_test_007
-- ROLE:   Authorized DBA / schema owner (e.g., postgres). DO NOT run as signboard_app.
--
-- Targets ONLY exact Migration 009 fixture identifiers:
--   - Customer email:    m009-customer@test.local
--   - Project codes:     SBL-M009-001, SBL-M009-002
--   - Design file paths: storage/designs/m009-ok.pdf, storage/designs/m009-pending.pdf
--
-- IMPORTANT (Migration 003 Immutability Triggers):
--   public.design_history (prevent_design_history_delete_trigger) and
--   APPROVED/REJECTED or budget-linked public.design_versions
--   (prevent_approved_design_changes_trigger) block DELETE operations by design.
--   This script NEVER disables or weakens triggers. If immutable history or
--   approved design rows exist for the fixtures, it aborts safely and directs
--   the DBA to restore/recreate the disposable database from backup instead.
--
-- Intended FK-safe deletion order (when no immutable rows block deletion):
--   1. public.project_assignments (fixture projects)
--   2. public.design_history      (fixture designs - blocked if rows exist)
--   3. public.design_versions     (fixture designs - blocked if APPROVED/REJECTED)
--   4. public.projects            (SBL-M009-001, SBL-M009-002)
--   5. public.customers           (m009-customer@test.local)
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_cust_count        INTEGER;
  v_customer_id       BIGINT;
  v_proj_count        INTEGER;
  v_unrelated_projs   INTEGER;
  v_proj_ids          BIGINT[];
  v_design_count      INTEGER;
  v_design_ids        BIGINT[];
  v_budget_count      INTEGER;
  v_design_hist_count INTEGER;
  v_locked_designs    INTEGER;
BEGIN
  -- Strict safety guards: disposable DB and non-app privileged role only
  IF current_database() IS DISTINCT FROM 'sign_board_lanka_erp_test_007' THEN
    RAISE EXCEPTION 'SAFETY ABORT: 03_cleanup_disposable_fixtures.sql may only run on sign_board_lanka_erp_test_007 (current: %).',
      current_database();
  END IF;

  IF current_user = 'signboard_app' THEN
    RAISE EXCEPTION 'SAFETY ABORT: Run 03_cleanup_disposable_fixtures.sql as an authorized DBA role (e.g., postgres), not signboard_app.';
  END IF;

  -- Locate exact customer fixture (fail safely if ambiguous)
  SELECT COUNT(*) INTO v_cust_count
  FROM public.customers
  WHERE email = 'm009-customer@test.local';

  IF v_cust_count > 1 THEN
    RAISE EXCEPTION 'Cleanup aborted: ambiguous customer fixture (found % rows for m009-customer@test.local).',
      v_cust_count;
  END IF;

  IF v_cust_count = 1 THEN
    SELECT customer_id INTO v_customer_id
    FROM public.customers
    WHERE email = 'm009-customer@test.local';
  END IF;

  -- Locate exact project fixtures (fail safely if ambiguous)
  SELECT COUNT(*), COALESCE(ARRAY_AGG(project_id ORDER BY project_id), ARRAY[]::BIGINT[])
  INTO v_proj_count, v_proj_ids
  FROM public.projects
  WHERE project_code IN ('SBL-M009-001', 'SBL-M009-002');

  IF v_proj_count > 2 THEN
    RAISE EXCEPTION 'Cleanup aborted: ambiguous project fixtures (found % rows for SBL-M009-001/002).',
      v_proj_count;
  END IF;

  -- Ensure no unrelated projects reference the fixture customer
  IF v_customer_id IS NOT NULL THEN
    SELECT COUNT(*) INTO v_unrelated_projs
    FROM public.projects
    WHERE customer_id = v_customer_id
      AND project_code NOT IN ('SBL-M009-001', 'SBL-M009-002');

    IF v_unrelated_projs > 0 THEN
      RAISE EXCEPTION 'Cleanup aborted: % unrelated project(s) reference fixture customer m009-customer@test.local.',
        v_unrelated_projs;
    END IF;
  END IF;

  IF v_proj_count = 0 AND v_cust_count = 0 THEN
    RAISE NOTICE 'SKIP: No Migration 009 fixtures found to clean up.';
    RETURN;
  END IF;

  -- Locate exact design fixtures scoped strictly to the fixture projects & file paths
  SELECT COUNT(*), COALESCE(ARRAY_AGG(design_id ORDER BY design_id), ARRAY[]::BIGINT[])
  INTO v_design_count, v_design_ids
  FROM public.design_versions
  WHERE project_id = ANY(v_proj_ids)
    AND design_file_path IN ('storage/designs/m009-ok.pdf', 'storage/designs/m009-pending.pdf');

  IF EXISTS (
    SELECT 1
    FROM public.design_versions
    WHERE project_id = ANY(v_proj_ids)
      AND design_file_path NOT IN ('storage/designs/m009-ok.pdf', 'storage/designs/m009-pending.pdf')
  ) THEN
    RAISE EXCEPTION 'Cleanup aborted: unexpected non-fixture design_versions row(s) exist on SBL-M009-001/002.';
  END IF;

  -- Abort if any budgets remain committed on fixture projects
  SELECT COUNT(*) INTO v_budget_count
  FROM public.budgets
  WHERE project_id = ANY(v_proj_ids);

  IF v_budget_count > 0 THEN
    RAISE EXCEPTION 'Cleanup aborted: % committed budget row(s) exist on fixture projects SBL-M009-001/002. Restore disposable DB from backup instead.',
      v_budget_count;
  END IF;

  -- Check Migration 003 immutability guards before attempting DELETEs
  SELECT COUNT(*) INTO v_design_hist_count
  FROM public.design_history
  WHERE design_id = ANY(v_design_ids)
     OR project_id = ANY(v_proj_ids);

  SELECT COUNT(*) INTO v_locked_designs
  FROM public.design_versions
  WHERE design_id = ANY(v_design_ids)
    AND approval_status IN ('APPROVED', 'REJECTED');

  IF v_design_hist_count > 0 OR v_locked_designs > 0 THEN
    RAISE EXCEPTION
      'Cleanup aborted (immutability triggers preserved): % design_history row(s) and % APPROVED/REJECTED design_versions row(s) exist for Migration 009 fixtures. Do NOT disable triggers; restore or recreate sign_board_lanka_erp_test_007 from your pre-setup backup to remove immutable fixture history.',
      v_design_hist_count, v_locked_designs;
  END IF;

  -- FK-safe deletion order (reached only when no immutable rows block deletion)
  DELETE FROM public.project_assignments
  WHERE project_id = ANY(v_proj_ids);

  DELETE FROM public.design_versions
  WHERE design_id = ANY(v_design_ids);

  DELETE FROM public.projects
  WHERE project_id = ANY(v_proj_ids);

  IF v_customer_id IS NOT NULL THEN
    DELETE FROM public.customers
    WHERE customer_id = v_customer_id;
  END IF;

  RAISE NOTICE 'PASS: Removed Migration 009 disposable fixtures (projects=%, designs=%, customer=%).',
    v_proj_count, v_design_count, v_cust_count;
END;
$$;

COMMIT;
