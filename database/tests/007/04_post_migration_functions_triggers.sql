-- 04_post_migration_functions_triggers.sql
-- Read-only verification of Migration 007 functions, ownership, SECURITY DEFINER,
-- search_path, EXECUTE privileges, and trigger attachments.

SELECT current_database() AS target_database;

-- Verify functions, owner, volatility, SECURITY DEFINER, search_path, and EXECUTE ACLs
SELECT
  p.proname AS function_name,
  pg_get_userbyid(p.proowner) AS owner_name,
  p.prosecdef AS is_security_definer,
  p.provolatile AS volatility,
  p.proconfig AS config_settings,
 EXISTS (
  SELECT 1
  FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS x
  WHERE x.grantee = 0
    AND x.privilege_type = 'EXECUTE'
) AS public_can_execute,
  has_function_privilege('signboard_app', p.oid, 'EXECUTE') AS app_can_execute
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'get_project_effective_advance_total',
    'get_project_effective_paid_total',
    'reconcile_invoice_payment_totals',
    'guard_installation_write',
    'guard_invoice_insert',
    'guard_invoice_update',
    'check_invoice_payment_limit',
    'guard_payment_insert',
    'prevent_payment_mutation',
    'check_payment_limit',
    'sync_invoice_payment_totals',
    'guard_payment_reversal_write',
    'sync_invoice_totals_on_reversal',
    'audit_payment_reversal_event',
    'guard_production_approval_write',
    'audit_production_approval_event',
    'change_project_stage',
    'check_project_completion'
  )
ORDER BY p.proname;

-- Verify trigger attachments and execution order on target tables
SELECT
  c.relname AS table_name,
  t.tgname AS trigger_name,
  pg_get_triggerdef(t.oid) AS trigger_definition
FROM pg_trigger t
JOIN pg_class c ON c.oid = t.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND NOT t.tgisinternal
  AND c.relname IN (
    'invoices',
    'payments',
    'payment_reversals',
    'installations',
    'project_production_approvals',
    'projects'
  )
ORDER BY c.relname, t.tgname;

-- Mandatory assertion: verify check_project_completion_trigger on public.projects
DO $$
DECLARE
  v_tg RECORD;
  v_proj_status_attnum SMALLINT;
BEGIN
  SELECT a.attnum
    INTO v_proj_status_attnum
    FROM pg_attribute a
   WHERE a.attrelid = 'public.projects'::regclass
     AND a.attname = 'project_status'
     AND NOT a.attisdropped;

  IF v_proj_status_attnum IS NULL THEN
    RAISE EXCEPTION 'Assertion failed: public.projects.project_status column not found';
  END IF;

  SELECT
    t.tgname,
    t.tgtype,
    t.tgattr::smallint[] AS tgattr_arr,
    t.tgenabled,
    pn.nspname AS func_schema,
    p.proname AS func_name,
    pg_get_triggerdef(t.oid) AS trigger_def
  INTO v_tg
  FROM pg_trigger t
  JOIN pg_proc p ON p.oid = t.tgfoid
  JOIN pg_namespace pn ON pn.oid = p.pronamespace
  WHERE t.tgrelid = 'public.projects'::regclass
    AND NOT t.tgisinternal
    AND t.tgname = 'check_project_completion_trigger';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Assertion failed: trigger check_project_completion_trigger is missing on public.projects';
  END IF;

  IF v_tg.tgenabled = 'D' THEN
    RAISE EXCEPTION 'Assertion failed: check_project_completion_trigger is disabled (%)', v_tg.trigger_def;
  END IF;

  IF v_tg.func_schema <> 'public' OR v_tg.func_name <> 'check_project_completion' THEN
    RAISE EXCEPTION 'Assertion failed: check_project_completion_trigger invokes %.%() instead of public.check_project_completion() (%)',
      v_tg.func_schema, v_tg.func_name, v_tg.trigger_def;
  END IF;

  -- pg_trigger.tgtype bitmask: 1 = ROW, 2 = BEFORE, 16 = UPDATE
  IF (v_tg.tgtype & 2) = 0 THEN
    RAISE EXCEPTION 'Assertion failed: check_project_completion_trigger must be a BEFORE trigger (%)', v_tg.trigger_def;
  END IF;

  IF (v_tg.tgtype & 1) = 0 THEN
    RAISE EXCEPTION 'Assertion failed: check_project_completion_trigger must be FOR EACH ROW (%)', v_tg.trigger_def;
  END IF;

  IF (v_tg.tgtype & 16) = 0 THEN
    RAISE EXCEPTION 'Assertion failed: check_project_completion_trigger must fire on UPDATE (%)', v_tg.trigger_def;
  END IF;

  IF v_tg.tgattr_arr IS NULL
     OR array_lower(v_tg.tgattr_arr, 1) IS NULL
     OR array_upper(v_tg.tgattr_arr, 1) <> array_lower(v_tg.tgattr_arr, 1)
     OR array_length(v_tg.tgattr_arr, 1) <> 1
     OR v_tg.tgattr_arr[array_lower(v_tg.tgattr_arr, 1)] <> v_proj_status_attnum THEN
    RAISE EXCEPTION 'Assertion failed: check_project_completion_trigger must fire specifically on UPDATE OF project_status (%)', v_tg.trigger_def;
  END IF;
END;
$$;
