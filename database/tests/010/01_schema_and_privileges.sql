-- database/tests/010/01_schema_and_privileges.sql
-- Migration 010 static schema, trigger, SECURITY DEFINER, and privilege verification.
-- Run ONLY on a disposable test database AFTER applying 010_public_approval_portal_and_qr.sql
-- and 010_public_approval_portal_permissions.sql.

\set ON_ERROR_STOP on

BEGIN;

DO $$
DECLARE
  v_bad_funcs TEXT;
BEGIN
  -- 1. Required tables exist
  IF to_regclass('public.approval_links') IS NULL
     OR to_regclass('public.customer_approval_decisions') IS NULL
     OR to_regclass('public.customer_decision_acknowledgements') IS NULL
     OR to_regclass('public.approval_link_events') IS NULL THEN
    RAISE EXCEPTION 'FAIL: One or more Migration 010 tables are missing';
  END IF;

  -- 2. Composite unique constraints on parent tables
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.design_versions'::regclass
       AND conname = 'design_versions_project_design_version_unique'
       AND contype IN ('u', 'p')
  ) THEN
    RAISE EXCEPTION 'FAIL: Missing design_versions_project_design_version_unique';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.quotations'::regclass
       AND conname = 'quotations_project_quotation_version_unique'
       AND contype IN ('u', 'p')
  ) THEN
    RAISE EXCEPTION 'FAIL: Missing quotations_project_quotation_version_unique';
  END IF;

  -- 3. Partial unique active indexes
  IF to_regclass('public.uq_approval_links_active_design') IS NULL
     OR to_regclass('public.uq_approval_links_active_quotation') IS NULL THEN
    RAISE EXCEPTION 'FAIL: Missing partial unique active link indexes';
  END IF;

  -- 4. SECURITY DEFINER owner & fixed search_path
  SELECT string_agg(p.proname, ', ')
    INTO v_bad_funcs
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.proname IN (
       'validate_customer_decision_parent',
       'validate_decision_acknowledgement',
       'create_or_rotate_approval_link',
       'revoke_approval_link',
       'submit_public_approval_decision',
       'record_approval_link_event',
       'revoke_superseded_approval_links'
     )
     AND (
       p.prosecdef IS DISTINCT FROM true
       OR pg_get_userbyid(p.proowner) IS DISTINCT FROM 'signboard_function_owner'
       OR p.proconfig IS NULL
       OR NOT ('search_path=pg_catalog, public, pg_temp' = ANY(p.proconfig))
     );

  IF v_bad_funcs IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL: SECURITY DEFINER misconfiguration on: %', v_bad_funcs;
  END IF;

  -- 5. Least-privilege grants for signboard_app
  IF has_table_privilege('signboard_app', 'public.approval_links', 'INSERT')
     OR has_table_privilege('signboard_app', 'public.approval_links', 'UPDATE')
     OR has_table_privilege('signboard_app', 'public.approval_links', 'DELETE')
     OR has_table_privilege('signboard_app', 'public.approval_links', 'TRUNCATE') THEN
    RAISE EXCEPTION 'FAIL: signboard_app has excessive write privilege on approval_links';
  END IF;

  IF has_table_privilege('signboard_app', 'public.customer_approval_decisions', 'INSERT')
     OR has_table_privilege('signboard_app', 'public.customer_approval_decisions', 'UPDATE')
     OR has_table_privilege('signboard_app', 'public.customer_approval_decisions', 'DELETE')
     OR has_table_privilege('signboard_app', 'public.customer_approval_decisions', 'TRUNCATE') THEN
    RAISE EXCEPTION 'FAIL: signboard_app has excessive write privilege on customer_approval_decisions';
  END IF;

  IF has_table_privilege('signboard_app', 'public.approval_link_events', 'INSERT')
     OR has_table_privilege('signboard_app', 'public.approval_link_events', 'UPDATE')
     OR has_table_privilege('signboard_app', 'public.approval_link_events', 'DELETE')
     OR has_table_privilege('signboard_app', 'public.approval_link_events', 'TRUNCATE') THEN
    RAISE EXCEPTION 'FAIL: signboard_app has excessive write privilege on approval_link_events';
  END IF;

  IF has_table_privilege('signboard_app', 'public.customer_decision_acknowledgements', 'UPDATE')
     OR has_table_privilege('signboard_app', 'public.customer_decision_acknowledgements', 'DELETE')
     OR has_table_privilege('signboard_app', 'public.customer_decision_acknowledgements', 'TRUNCATE') THEN
    RAISE EXCEPTION 'FAIL: signboard_app has excessive mutation privilege on customer_decision_acknowledgements';
  END IF;

  -- 6. Trigger helpers must not be directly executable by signboard_app
  IF has_function_privilege('signboard_app', 'public.validate_customer_decision_parent()', 'EXECUTE')
     OR has_function_privilege('signboard_app', 'public.validate_decision_acknowledgement()', 'EXECUTE')
     OR has_function_privilege('signboard_app', 'public.prevent_approval_record_mutation()', 'EXECUTE')
     OR has_function_privilege('signboard_app', 'public.revoke_superseded_approval_links()', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: signboard_app should not execute trigger helper functions directly';
  END IF;

  RAISE NOTICE 'PASS: Migration 010 schema, SECURITY DEFINER, and privilege checks passed';
END;
$$;

ROLLBACK;
