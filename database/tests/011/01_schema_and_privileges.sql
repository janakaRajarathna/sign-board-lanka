-- database/tests/011/01_schema_and_privileges.sql
-- Migration 011 static schema, trigger, SECURITY DEFINER, and privilege verification.
-- Run ONLY on a disposable test database AFTER applying 011_company_branding_settings.sql
-- and 011_company_branding_permissions.sql.

\set ON_ERROR_STOP on

BEGIN;

DO $$
DECLARE
  v_missing_cols TEXT[];
  v_bad_funcs    TEXT;
BEGIN
  -- 1. Required table exists and settings_history_id is NOT NULL
  IF to_regclass('public.document_branding_snapshots') IS NULL THEN
    RAISE EXCEPTION 'FAIL: public.document_branding_snapshots is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM information_schema.columns c
     WHERE c.table_schema = 'public'
       AND c.table_name = 'document_branding_snapshots'
       AND c.column_name = 'settings_history_id'
       AND c.is_nullable = 'NO'
  ) THEN
    RAISE EXCEPTION 'FAIL: document_branding_snapshots.settings_history_id must be NOT NULL';
  END IF;

  -- 2. Branding columns exist on finance_settings and finance_setting_history
  SELECT ARRAY_AGG(req.tbl || '.' || req.col)
    INTO v_missing_cols
    FROM (
      VALUES
        ('finance_settings', 'company_name'),
        ('finance_settings', 'company_address'),
        ('finance_settings', 'company_phone'),
        ('finance_settings', 'company_email'),
        ('finance_settings', 'company_website'),
        ('finance_settings', 'company_tax_id'),
        ('finance_settings', 'company_logo_filename'),
        ('finance_settings', 'company_logo_mime_type'),
        ('finance_settings', 'company_logo_sha256'),
        ('finance_setting_history', 'company_name'),
        ('finance_setting_history', 'company_logo_filename'),
        ('finance_setting_history', 'company_logo_sha256')
    ) AS req(tbl, col)
   WHERE NOT EXISTS (
     SELECT 1
       FROM information_schema.columns c
      WHERE c.table_schema = 'public'
        AND c.table_name = req.tbl
        AND c.column_name = req.col
   );

  IF v_missing_cols IS NOT NULL THEN
  RAISE EXCEPTION
    'FAIL: Missing required branding columns: %',
    array_to_string(v_missing_cols, ', ');
END IF;

  -- 3. SECURITY DEFINER ownership & search_path on record_finance_setting_history and capture_document_branding_snapshot
  SELECT string_agg(p.proname, ', ')
    INTO v_bad_funcs
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.proname IN ('record_finance_setting_history', 'capture_document_branding_snapshot')
     AND (
       p.prosecdef IS DISTINCT FROM true
       OR pg_get_userbyid(p.proowner) IS DISTINCT FROM 'signboard_function_owner'
       OR p.proconfig IS NULL
       OR NOT ('search_path=pg_catalog, public, pg_temp' = ANY(p.proconfig))
     );

  IF v_bad_funcs IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL: SECURITY DEFINER misconfigured on: %', v_bad_funcs;
  END IF;

  -- 4. Least-privilege grants for signboard_app on document_branding_snapshots (SELECT only; no direct INSERT)
  IF NOT has_table_privilege('signboard_app', 'public.document_branding_snapshots', 'SELECT') THEN
    RAISE EXCEPTION 'FAIL: signboard_app missing SELECT on document_branding_snapshots';
  END IF;

  IF has_table_privilege('signboard_app', 'public.document_branding_snapshots', 'INSERT')
     OR has_table_privilege('signboard_app', 'public.document_branding_snapshots', 'UPDATE')
     OR has_table_privilege('signboard_app', 'public.document_branding_snapshots', 'DELETE')
     OR has_table_privilege('signboard_app', 'public.document_branding_snapshots', 'TRUNCATE') THEN
    RAISE EXCEPTION 'FAIL: signboard_app has excessive write privilege on document_branding_snapshots';
  END IF;

  -- 5. RPC execute grant for signboard_app & trigger helper revocation
  IF NOT has_function_privilege('signboard_app', 'public.capture_document_branding_snapshot(character varying, bigint)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: signboard_app missing EXECUTE on capture_document_branding_snapshot';
  END IF;

  IF has_function_privilege('signboard_app', 'public.prevent_branding_snapshot_mutation()', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: signboard_app should not execute prevent_branding_snapshot_mutation()';
  END IF;

  RAISE NOTICE 'PASS: Migration 011 schema, SECURITY DEFINER, and privilege checks passed';
END;
$$;

ROLLBACK;
