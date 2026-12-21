-- 01_budget_approval_function_security.sql
-- Read-only verification of Migration 008 security properties.

DO $$
DECLARE
    v_function RECORD;
    v_trigger RECORD;
BEGIN
    SELECT
        p.oid,
        p.prosecdef,
        p.proconfig,
        p.proacl,
        p.proowner,
        pg_get_userbyid(p.proowner) AS owner_name
    INTO v_function
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'check_budget_approval'
      AND p.pronargs = 0;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Assertion failed: public.check_budget_approval() missing';
    END IF;

    IF v_function.owner_name <> 'postgres' THEN
        RAISE EXCEPTION 'Assertion failed: function owner changed to %',
            v_function.owner_name;
    END IF;

    IF v_function.prosecdef IS TRUE THEN
        RAISE EXCEPTION 'Assertion failed: function must remain SECURITY INVOKER';
    END IF;

    IF NOT (
        COALESCE(v_function.proconfig, ARRAY[]::text[])
        @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[]
    ) THEN
        RAISE EXCEPTION 'Assertion failed: fixed search_path missing. Actual: %',
            v_function.proconfig;
    END IF;

    IF has_function_privilege(
        'signboard_app',
        v_function.oid,
        'EXECUTE'
    ) THEN
        RAISE EXCEPTION
            'Assertion failed: signboard_app must not have direct EXECUTE privilege';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM aclexplode(
            COALESCE(
                v_function.proacl,
                acldefault('f', v_function.proowner)
            )
        ) a
        WHERE a.grantee = 0
          AND a.privilege_type = 'EXECUTE'
    ) THEN
        RAISE EXCEPTION
            'Assertion failed: PUBLIC must not have EXECUTE privilege';
    END IF;

    SELECT
        t.tgname,
        t.tgenabled,
        t.tgtype,
        p.oid AS function_oid,
        pg_get_triggerdef(t.oid) AS trigger_definition
    INTO v_trigger
    FROM pg_trigger t
    JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE t.tgrelid = 'public.quotations'::regclass
      AND NOT t.tgisinternal
      AND t.tgname = 'quotation_budget_approval_trigger';

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Assertion failed: quotation_budget_approval_trigger missing';
    END IF;

    IF v_trigger.function_oid <> v_function.oid THEN
        RAISE EXCEPTION 'Assertion failed: budget trigger invokes wrong function';
    END IF;

    IF v_trigger.tgenabled <> 'O' THEN
        RAISE EXCEPTION 'Assertion failed: budget trigger is not enabled';
    END IF;

    -- BEFORE + ROW + INSERT + UPDATE
    IF (v_trigger.tgtype & 23) <> 23 THEN
        RAISE EXCEPTION 'Assertion failed: unexpected trigger event configuration (%)',
            v_trigger.trigger_definition;
    END IF;

    IF position('UPDATE OF' IN v_trigger.trigger_definition) = 0
       OR position('budget_id' IN v_trigger.trigger_definition) = 0
       OR position('project_id' IN v_trigger.trigger_definition) = 0 THEN
        RAISE EXCEPTION 'Assertion failed: trigger UPDATE columns changed (%)',
            v_trigger.trigger_definition;
    END IF;

    RAISE NOTICE 'PASS: function owner, SECURITY INVOKER, search_path and trigger verified';
END;
$$;
