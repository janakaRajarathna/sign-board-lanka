-- ============================================================================
-- 01_budget_triggers_security.sql
-- Read-only catalog verification of Migration 009 security properties.
-- TARGET: Disposable database ONLY (e.g., sign_board_lanka_erp_test_007).
-- DO NOT run against the live database sign_board_lanka_erp.
-- ============================================================================

DO $$
DECLARE
  v_fn          RECORD;
  v_trig        RECORD;
  v_expected    TEXT[] := ARRAY[
    'check_design_approval',
    'check_budget_owner',
    'check_budget_workflow_transition'
  ];
  v_fn_name         TEXT;
  v_expected_owner  TEXT;
  v_expected_fn_oid OID;
  v_relkind         CHAR;
  v_table_ns    TEXT;
  v_table_name  TEXT;
  v_amname      TEXT;
  v_is_unique   BOOLEAN;
  v_is_valid    BOOLEAN;
  v_is_ready    BOOLEAN;
  v_is_live     BOOLEAN;
  v_is_immediate BOOLEAN;
  v_is_exclusion BOOLEAN;
  v_nkeyatts    SMALLINT;
  v_natts       SMALLINT;
  v_key_cols    TEXT[];
  v_pred_raw    TEXT;
  v_pred_norm   TEXT;
  v_pred_ok     BOOLEAN;
  v_null_status_count BIGINT;
  v_invalid_status_count BIGINT;
  v_fn_definition TEXT;
BEGIN
  IF current_database() IS DISTINCT FROM 'sign_board_lanka_erp_test_007' THEN
    RAISE EXCEPTION 'SAFETY ABORT: 01_budget_triggers_security.sql may only run on sign_board_lanka_erp_test_007 (current: %).',
      current_database();
  END IF;

  -- 1. Verify hardened trigger functions: owner, SECURITY INVOKER, search_path, ACLs
  FOREACH v_fn_name IN ARRAY v_expected LOOP
    SELECT
      p.oid,
      p.prosecdef,
      p.proconfig,
      p.proacl,
      p.proowner,
      pg_get_userbyid(p.proowner) AS owner_name
    INTO v_fn
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = v_fn_name
      AND p.pronargs = 0;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Assertion failed: public.%() missing', v_fn_name;
    END IF;

    v_expected_owner := NULLIF(TRIM(current_setting('test.owner_' || v_fn_name, true)), '');
    IF v_expected_owner IS NULL THEN
      RAISE EXCEPTION 'Assertion failed: mandatory baseline setting test.owner_% is not set. Capture pre-migration owners and set it before running this script.',
        v_fn_name;
    END IF;

    IF v_fn.owner_name = 'signboard_app' THEN
      RAISE EXCEPTION 'Assertion failed: public.%() must not be owned by application role signboard_app',
        v_fn_name;
    END IF;

    IF v_fn.owner_name IS DISTINCT FROM v_expected_owner THEN
      RAISE EXCEPTION 'Assertion failed: public.%() owner (%) does not match baseline owner (%)',
        v_fn_name, v_fn.owner_name, v_expected_owner;
    END IF;

    IF v_fn.prosecdef IS TRUE THEN
      RAISE EXCEPTION 'Assertion failed: public.%() must remain SECURITY INVOKER', v_fn_name;
    END IF;

    IF NOT (
      COALESCE(v_fn.proconfig, ARRAY[]::TEXT[])
      @> ARRAY['search_path=pg_catalog, public, pg_temp']::TEXT[]
    ) THEN
      RAISE EXCEPTION 'Assertion failed: public.%() missing fixed search_path. Actual: %',
        v_fn_name, v_fn.proconfig;
    END IF;

    IF v_fn_name = 'check_budget_workflow_transition' THEN
      SELECT pg_get_functiondef(v_fn.oid)
      INTO v_fn_definition;

      IF position('OLD.approval_status IS NULL' IN v_fn_definition) = 0 THEN
        RAISE EXCEPTION 'Assertion failed: public.check_budget_workflow_transition() is missing the defensive OLD.approval_status NULL guard';
      END IF;

      IF position('v_role_name IS NULL' IN v_fn_definition) = 0 THEN
        RAISE EXCEPTION 'Assertion failed: workflow role authorization is not NULL-safe';
      END IF;

      IF position('v_role_name IS DISTINCT FROM ''OWNER''' IN v_fn_definition) = 0 THEN
        RAISE EXCEPTION 'Assertion failed: workflow OWNER comparisons are not NULL-safe';
      END IF;

      IF position('Unsupported legacy budget approval_status' IN v_fn_definition) = 0 THEN
        RAISE EXCEPTION 'Assertion failed: workflow function does not reject unsupported legacy approval_status values';
      END IF;
    ELSIF v_fn_name = 'check_budget_owner' THEN
      SELECT pg_get_functiondef(v_fn.oid)
      INTO v_fn_definition;

      IF position('IS DISTINCT FROM ''OWNER''' IN v_fn_definition) = 0 THEN
        RAISE EXCEPTION 'Assertion failed: check_budget_owner() OWNER comparison is not NULL-safe';
      END IF;
    END IF;

    IF has_function_privilege('signboard_app', v_fn.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'Assertion failed: signboard_app must not have EXECUTE on public.%()', v_fn_name;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM aclexplode(COALESCE(v_fn.proacl, acldefault('f', v_fn.proowner))) a
      WHERE a.grantee = 0
        AND a.privilege_type = 'EXECUTE'
    ) THEN
      RAISE EXCEPTION 'Assertion failed: PUBLIC must not have EXECUTE on public.%()', v_fn_name;
    END IF;
  END LOOP;

  -- 1b. Verify the migration precondition left no legacy NULL workflow states.
  SELECT COUNT(*)
  INTO v_null_status_count
  FROM public.budgets
  WHERE approval_status IS NULL;

  IF v_null_status_count > 0 THEN
    RAISE EXCEPTION 'Assertion failed: % budget row(s) have NULL approval_status after Migration 009',
      v_null_status_count;
  END IF;

  SELECT COUNT(*)
  INTO v_invalid_status_count
  FROM public.budgets
  WHERE approval_status NOT IN ('DRAFT', 'PENDING', 'APPROVED', 'REJECTED');

  IF v_invalid_status_count > 0 THEN
    RAISE EXCEPTION 'Assertion failed: % budget row(s) have unsupported approval_status values after Migration 009',
      v_invalid_status_count;
  END IF;

  -- 2. Verify trigger linkage (schema, table, exact function OID/name), enabled
  --    state, timing/event configuration, and expected UPDATE OF columns on public.budgets
  FOR v_trig IN
    SELECT *
    FROM (
      VALUES
        ('budget_design_approval_trigger', 'check_design_approval', 23, ARRAY['design_id', 'project_id']::TEXT[]),
        ('budget_owner_approval_trigger', 'check_budget_owner', 23, ARRAY['approval_status', 'approved_by']::TEXT[]),
        ('budget_workflow_transition_trigger', 'check_budget_workflow_transition', 23, ARRAY[]::TEXT[])
    ) AS req(tgname, fnname, expected_tgtype_mask, expected_update_cols)
  LOOP
    SELECT p.oid
    INTO v_expected_fn_oid
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = v_trig.fnname
      AND p.pronargs = 0;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Assertion failed: expected function public.%() missing for trigger %',
        v_trig.fnname, v_trig.tgname;
    END IF;

    SELECT
      tn.nspname AS table_schema,
      tbl.relname AS table_name,
      t.tgname,
      t.tgenabled,
      t.tgtype,
      t.tgfoid,
      fn_ns.nspname AS actual_fnschema,
      p.proname AS actual_fnname,
      COALESCE(
        (
          SELECT ARRAY_AGG(a.attname::TEXT ORDER BY a.attname::TEXT COLLATE "C")
          FROM unnest(t.tgattr::SMALLINT[]) AS u(attnum)
          JOIN pg_attribute a
            ON a.attrelid = t.tgrelid
           AND a.attnum = u.attnum
           AND NOT a.attisdropped
        ),
        ARRAY[]::TEXT[]
      ) AS update_cols,
      COALESCE(array_length(t.tgattr::SMALLINT[], 1), 0) AS update_col_count,
      pg_get_triggerdef(t.oid) AS trigger_def
    INTO v_fn
    FROM pg_trigger t
    JOIN pg_class tbl ON tbl.oid = t.tgrelid
    JOIN pg_namespace tn ON tn.oid = tbl.relnamespace
    JOIN pg_proc p ON p.oid = t.tgfoid
    JOIN pg_namespace fn_ns ON fn_ns.oid = p.pronamespace
    WHERE tn.nspname = 'public'
      AND tbl.relname = 'budgets'
      AND NOT t.tgisinternal
      AND t.tgname = v_trig.tgname;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Assertion failed: trigger % missing on public.budgets', v_trig.tgname;
    END IF;

    IF v_fn.tgfoid IS DISTINCT FROM v_expected_fn_oid
       OR v_fn.actual_fnschema IS DISTINCT FROM 'public'
       OR v_fn.actual_fnname IS DISTINCT FROM v_trig.fnname THEN
      RAISE EXCEPTION 'Assertion failed: trigger % invokes %.%() (oid=%), expected public.%() (oid=%)',
        v_trig.tgname, v_fn.actual_fnschema, v_fn.actual_fnname, v_fn.tgfoid, v_trig.fnname, v_expected_fn_oid;
    END IF;

    IF v_fn.tgenabled <> 'O' THEN
      RAISE EXCEPTION 'Assertion failed: trigger % is not enabled (tgenabled=%)',
        v_trig.tgname, v_fn.tgenabled;
    END IF;

    -- Require the exact BEFORE ROW INSERT OR UPDATE event mask (23).
    -- This rejects both missing required bits and any unexpected additional event bits.
    IF v_fn.tgtype IS DISTINCT FROM v_trig.expected_tgtype_mask THEN
      RAISE EXCEPTION 'Assertion failed: trigger % has event mask %, expected exact mask % (BEFORE ROW INSERT OR UPDATE)',
        v_trig.tgname, v_fn.trigger_def, v_trig.expected_tgtype_mask;
    END IF;

    -- Exact UPDATE OF column set check via pg_trigger.tgattr and pg_attribute.attnum
    -- (rejects missing, additional, duplicate, or dropped columns; the workflow
    -- trigger is required to have an empty UPDATE OF column set).
    IF v_fn.update_col_count <> COALESCE(array_length(v_trig.expected_update_cols, 1), 0)
       OR v_fn.update_cols IS DISTINCT FROM v_trig.expected_update_cols THEN
      RAISE EXCEPTION 'Assertion failed: trigger % has UPDATE OF columns % (raw_count=%), expected exact set % (%)',
        v_trig.tgname,
        v_fn.update_cols,
        v_fn.update_col_count,
        v_trig.expected_update_cols,
        v_fn.trigger_def;
    END IF;
  END LOOP;

  -- 2b. Verify the existing approved-budget DELETE guard. The workflow
  -- transition trigger itself is INSERT/UPDATE-only and cannot protect DELETE.
  SELECT
    t.tgenabled,
    t.tgtype,
    COALESCE(array_length(t.tgattr::SMALLINT[], 1), 0) AS update_col_count,
    fn_ns.nspname AS actual_fnschema,
    p.proname AS actual_fnname
  INTO v_fn
  FROM pg_trigger t
  JOIN pg_class tbl ON tbl.oid = t.tgrelid
  JOIN pg_namespace tn ON tn.oid = tbl.relnamespace
  JOIN pg_proc p ON p.oid = t.tgfoid
  JOIN pg_namespace fn_ns ON fn_ns.oid = p.pronamespace
  WHERE tn.nspname = 'public'
    AND tbl.relname = 'budgets'
    AND NOT t.tgisinternal
    AND t.tgname = 'prevent_approved_budget_changes_trigger';

  IF NOT FOUND
     OR v_fn.tgenabled IS DISTINCT FROM 'O'
     OR v_fn.tgtype IS DISTINCT FROM 27
     OR v_fn.update_col_count <> 0
     OR v_fn.actual_fnschema IS DISTINCT FROM 'public'
     OR v_fn.actual_fnname IS DISTINCT FROM 'prevent_approved_budget_changes' THEN
    RAISE EXCEPTION 'Assertion failed: prevent_approved_budget_changes_trigger must be enabled BEFORE ROW UPDATE OR DELETE (without UPDATE OF columns) and invoke public.prevent_approved_budget_changes()';
  END IF;

  -- 3. Verify partial unique index public.uq_budgets_one_active_per_project
  SELECT c.relkind
  INTO v_relkind
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'uq_budgets_one_active_per_project';

  IF NOT FOUND OR v_relkind <> 'i' THEN
    RAISE EXCEPTION 'Assertion failed: index public.uq_budgets_one_active_per_project missing or not an index';
  END IF;

  SELECT
    tn.nspname,
    tbl.relname,
    am.amname,
    i.indisunique,
    i.indisvalid,
    i.indisready,
    i.indislive,
    i.indimmediate,
    i.indisexclusion,
    i.indnkeyatts,
    i.indnatts,
    (
      SELECT ARRAY_AGG(a.attname::TEXT ORDER BY u.ord)
      FROM unnest(i.indkey::SMALLINT[]) WITH ORDINALITY AS u(attnum, ord)
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.attnum
    ),
    pg_get_expr(i.indpred, i.indrelid)
  INTO
    v_table_ns,
    v_table_name,
    v_amname,
    v_is_unique,
    v_is_valid,
    v_is_ready,
    v_is_live,
    v_is_immediate,
    v_is_exclusion,
    v_nkeyatts,
    v_natts,
    v_key_cols,
    v_pred_raw
  FROM pg_class idx
  JOIN pg_namespace n ON n.oid = idx.relnamespace
  JOIN pg_index i ON i.indexrelid = idx.oid
  JOIN pg_class tbl ON tbl.oid = i.indrelid
  JOIN pg_namespace tn ON tn.oid = tbl.relnamespace
  JOIN pg_am am ON am.oid = idx.relam
  WHERE n.nspname = 'public'
    AND idx.relname = 'uq_budgets_one_active_per_project';

  -- Normalize PostgreSQL-emitted casts (array casts before scalar casts so no
  -- stray '[]' remains) and whitespace for exact structural predicate check
  v_pred_norm := COALESCE(v_pred_raw, '');
  v_pred_norm := replace(v_pred_norm, '::character varying[]', '');
  v_pred_norm := replace(v_pred_norm, '::character varying', '');
  v_pred_norm := replace(v_pred_norm, '::text[]', '');
  v_pred_norm := replace(v_pred_norm, '::text', '');
  v_pred_norm := replace(v_pred_norm, ' ', '');
  v_pred_norm := regexp_replace(v_pred_norm, '\((''[^'']+'')\)', '\1', 'g');
  v_pred_norm := replace(v_pred_norm, '(approval_status)', 'approval_status');

  v_pred_ok := v_pred_norm IN (
    '(approval_status=ANY(ARRAY[''DRAFT'',''PENDING'',''APPROVED'']))',
    '(approval_status=ANY((ARRAY[''DRAFT'',''PENDING'',''APPROVED''])))'
  );

  IF v_table_ns IS DISTINCT FROM 'public'
     OR v_table_name IS DISTINCT FROM 'budgets'
     OR v_amname IS DISTINCT FROM 'btree'
     OR v_is_unique IS NOT TRUE
     OR v_is_valid IS NOT TRUE
     OR v_is_ready IS NOT TRUE
     OR v_is_live IS NOT TRUE
     OR v_is_immediate IS NOT TRUE
     OR v_is_exclusion IS TRUE
     OR v_nkeyatts IS DISTINCT FROM 1
     OR v_natts IS DISTINCT FROM 1
     OR v_key_cols IS DISTINCT FROM ARRAY['project_id']
     OR v_pred_ok IS NOT TRUE THEN
    RAISE EXCEPTION
      'Assertion failed: public.uq_budgets_one_active_per_project definition mismatch (table=%.%, am=%, unique=%, valid=%, ready=%, live=%, immediate=%, exclusion=%, key_cols=%, pred=%).',
      v_table_ns, v_table_name, v_amname, v_is_unique, v_is_valid, v_is_ready,
      v_is_live, v_is_immediate, v_is_exclusion, v_key_cols, v_pred_raw;
  END IF;

  RAISE NOTICE 'PASS: Migration 009 function owners, SECURITY INVOKER, search_path, ACLs, triggers, and unique index verified';
END;
$$;
