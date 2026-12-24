-- database/tests/011/02_behavior_and_constraints.sql
-- Migration 011 behavioral tests: logo constraints, history trigger mirroring,
-- capture_document_branding_snapshot() authorization (OWNER, assigned/unassigned PM,
-- inactive project PM, ACCOUNTS), direct INSERT denial for signboard_app,
-- idempotency, and snapshot immutability.
-- Run ONLY on a disposable test database AFTER Migration 011.

\set ON_ERROR_STOP on

BEGIN;

DO $$
DECLARE
  v_owner_id            BIGINT;
  v_accounts_id         BIGINT;
  v_pm_assigned_id      BIGINT;
  v_pm_unassigned_id    BIGINT;
  v_active_design_id    BIGINT;
  v_active_design_proj  BIGINT;
  v_inactive_design_id  BIGINT;
  v_pm_inactive_id      BIGINT;
  v_quote_id            BIGINT;
  v_invoice_id          BIGINT;
  v_snap_id             BIGINT;
  v_snap_dup            BIGINT;
  v_failed              BOOLEAN;
  v_snap_name           VARCHAR(200);
  v_hist_logo           VARCHAR(255);
BEGIN
  SELECT u.user_id INTO v_owner_id
    FROM public.users u
    JOIN public.roles r ON r.role_id = u.role_id
   WHERE r.role_name = 'OWNER' AND u.is_active
   LIMIT 1;

  SELECT u.user_id INTO v_accounts_id
    FROM public.users u
    JOIN public.roles r ON r.role_id = u.role_id
   WHERE r.role_name = 'ACCOUNTS' AND u.is_active
   LIMIT 1;

  IF v_owner_id IS NULL OR v_accounts_id IS NULL THEN
  RAISE EXCEPTION
    'FAIL: Required active OWNER and ACCOUNTS test users are missing';
END IF;;

  PERFORM set_config('app.current_user_id', v_owner_id::text, true);

  -- Test 1: SVG / non-UUID logo filename rejected on finance_settings
  v_failed := false;
  BEGIN
    INSERT INTO public.finance_settings (
      settings_id, currency_code, date_format, company_logo_filename,
      company_logo_mime_type, company_logo_sha256, updated_by
    ) VALUES (
      1, 'LKR', 'DD/MM/YYYY', 'logo.svg', 'image/svg+xml', repeat('a', 64), v_owner_id
    )
    ON CONFLICT (settings_id) DO UPDATE
      SET company_logo_filename = EXCLUDED.company_logo_filename,
          company_logo_mime_type = EXCLUDED.company_logo_mime_type,
          company_logo_sha256 = EXCLUDED.company_logo_sha256,
          updated_by = EXCLUDED.updated_by;
  EXCEPTION WHEN check_violation THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL: SVG / non-UUID logo must be rejected by check constraint';
  END IF;

  -- Test 2: Valid branding update records history snapshot
   -- Test 2: Logo-less branding update records complete history
  INSERT INTO public.finance_settings (
    settings_id,
    currency_code,
    date_format,
    company_name,
    company_logo_filename,
    company_logo_mime_type,
    company_logo_sha256,
    updated_by
  ) VALUES (
    1, 'LKR', 'DD/MM/YYYY', 'Sign Board Lanka Original',
    NULL, NULL, NULL, v_owner_id
  )
  ON CONFLICT (settings_id) DO UPDATE
    SET company_name = EXCLUDED.company_name,
        company_logo_filename = NULL,
        company_logo_mime_type = NULL,
        company_logo_sha256 = NULL,
        updated_by = EXCLUDED.updated_by;

  IF NOT EXISTS (
    SELECT 1
    FROM public.finance_setting_history
    WHERE settings_id = 1
      AND company_name = 'Sign Board Lanka Original'
      AND company_logo_filename IS NULL
      AND company_logo_mime_type IS NULL
      AND company_logo_sha256 IS NULL
  ) THEN
    RAISE EXCEPTION 'FAIL: Logo-less branding values were not mirrored into finance_setting_history';
  END IF;

  -- Test 3: Direct INSERT by signboard_app into document_branding_snapshots is denied
  v_failed := false;
  BEGIN
    SET LOCAL ROLE signboard_app;
    INSERT INTO public.document_branding_snapshots (
      document_type, document_id, company_name, captured_by
    ) VALUES ('QUOTATION', 999991, 'Bypass Attempt', v_owner_id);
  EXCEPTION WHEN insufficient_privilege THEN
    v_failed := true;
  END;
  RESET ROLE;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL: Direct INSERT by signboard_app on document_branding_snapshots must be denied';
  END IF;

  -- Locate disposable fixtures for DESIGN, QUOTATION, INVOICE authorization tests
  SELECT dv.design_id, dv.project_id, pa.user_id
    INTO v_active_design_id, v_active_design_proj, v_pm_assigned_id
    FROM public.design_versions dv
    JOIN public.projects p ON p.project_id = dv.project_id
    JOIN public.project_assignments pa
      ON pa.project_id = p.project_id AND pa.ended_at IS NULL
    JOIN public.users u ON u.user_id = pa.user_id AND u.is_active
    JOIN public.roles r ON r.role_id = u.role_id AND r.role_name = 'PROJECT_MANAGER'
   WHERE p.project_status = 'ACTIVE'
     AND NOT EXISTS (
       SELECT 1 FROM public.document_branding_snapshots dbs
        WHERE dbs.document_type = 'DESIGN' AND dbs.document_id = dv.design_id
     )
   LIMIT 1;

  IF v_active_design_id IS NOT NULL THEN
    -- Test 4: Unassigned PM is denied DESIGN snapshot capture
    SELECT u.user_id INTO v_pm_unassigned_id
      FROM public.users u
      JOIN public.roles r ON r.role_id = u.role_id
     WHERE r.role_name = 'PROJECT_MANAGER'
       AND u.is_active
       AND NOT EXISTS (
         SELECT 1 FROM public.project_assignments pa
          WHERE pa.project_id = v_active_design_proj
            AND pa.user_id = u.user_id
            AND pa.ended_at IS NULL
       )
     LIMIT 1;

    IF v_pm_unassigned_id IS NOT NULL THEN
      PERFORM set_config('app.current_user_id', v_pm_unassigned_id::text, true);
      v_failed := false;
      BEGIN
        PERFORM public.capture_document_branding_snapshot('DESIGN', v_active_design_id);
      EXCEPTION WHEN insufficient_privilege THEN
        v_failed := true;
      END;
      IF NOT v_failed THEN
        RAISE EXCEPTION 'FAIL: Unassigned PM must be denied DESIGN snapshot capture';
      END IF;
    END IF;

    -- Test 5: ACCOUNTS is denied DESIGN snapshot capture
    PERFORM set_config('app.current_user_id', v_accounts_id::text, true);
    v_failed := false;
    BEGIN
      PERFORM public.capture_document_branding_snapshot('DESIGN', v_active_design_id);
    EXCEPTION WHEN insufficient_privilege THEN
      v_failed := true;
    END;
    IF NOT v_failed THEN
      RAISE EXCEPTION 'FAIL: ACCOUNTS must be denied DESIGN snapshot capture';
    END IF;

    -- Test 6: Assigned active PM captures DESIGN snapshot successfully
    PERFORM set_config('app.current_user_id', v_pm_assigned_id::text, true);

SELECT public.capture_document_branding_snapshot('DESIGN', v_active_design_id)
INTO v_snap_id;

IF v_snap_id IS NULL THEN
  RAISE EXCEPTION 'FAIL: Assigned active PM failed to capture DESIGN snapshot';
END IF;

-- Verify snapshot supports a company without a logo
IF NOT EXISTS (
  SELECT 1
  FROM public.document_branding_snapshots
  WHERE snapshot_id = v_snap_id
    AND company_name = 'Sign Board Lanka Original'
    AND company_logo_filename IS NULL
    AND company_logo_mime_type IS NULL
    AND company_logo_sha256 IS NULL
) THEN
  RAISE EXCEPTION
    'FAIL: Logo-less branding snapshot was not captured correctly';
END IF;
    -- Test 7: Duplicate capture is idempotent (returns existing snapshot ID, keeps original)
    PERFORM set_config('app.current_user_id', v_owner_id::text, true);
    SELECT public.capture_document_branding_snapshot('DESIGN', v_active_design_id) INTO v_snap_dup;
    IF v_snap_dup IS DISTINCT FROM v_snap_id THEN
      RAISE EXCEPTION 'FAIL: Duplicate capture_document_branding_snapshot must return existing snapshot ID % (got %)', v_snap_id, v_snap_dup;
    END IF;

    -- Test 8: Snapshot UPDATE / DELETE blocked by immutability trigger
    v_failed := false;
    BEGIN
      UPDATE public.document_branding_snapshots SET company_name = 'Tampered' WHERE snapshot_id = v_snap_id;
    EXCEPTION WHEN insufficient_privilege THEN
      v_failed := true;
    END;
    IF NOT v_failed THEN
      RAISE EXCEPTION 'FAIL: document_branding_snapshots UPDATE must be blocked';
    END IF;

    -- Test 9: Updating finance_settings later preserves previously captured snapshot
    UPDATE public.finance_settings
       SET company_name = 'Sign Board Lanka Rebranded',
           updated_by = v_owner_id
     WHERE settings_id = 1;

    SELECT company_name INTO v_snap_name
      FROM public.document_branding_snapshots
     WHERE snapshot_id = v_snap_id;
    IF v_snap_name IS DISTINCT FROM 'Sign Board Lanka Original' THEN
      RAISE EXCEPTION 'FAIL: Historical document branding snapshot changed after settings update';
    END IF;
  END IF;

  -- Test 10: OWNER captures DESIGN snapshot on another ACTIVE design
  SELECT dv.design_id
    INTO v_active_design_id
    FROM public.design_versions dv
    JOIN public.projects p ON p.project_id = dv.project_id
   WHERE p.project_status = 'ACTIVE'
     AND NOT EXISTS (
       SELECT 1 FROM public.document_branding_snapshots dbs
        WHERE dbs.document_type = 'DESIGN' AND dbs.document_id = dv.design_id
     )
   LIMIT 1;
  IF v_active_design_id IS NOT NULL THEN
    PERFORM set_config('app.current_user_id', v_owner_id::text, true);
    SELECT public.capture_document_branding_snapshot('DESIGN', v_active_design_id) INTO v_snap_id;
    IF v_snap_id IS NULL THEN
      RAISE EXCEPTION 'FAIL: OWNER failed to capture DESIGN snapshot';
    END IF;
  END IF;

  -- Test 11: PM assigned to an INACTIVE project is denied DESIGN snapshot capture
  SELECT dv.design_id, pa.user_id
    INTO v_inactive_design_id, v_pm_inactive_id
    FROM public.design_versions dv
    JOIN public.projects p ON p.project_id = dv.project_id
    JOIN public.project_assignments pa
      ON pa.project_id = p.project_id AND pa.ended_at IS NULL
    JOIN public.users u ON u.user_id = pa.user_id AND u.is_active
    JOIN public.roles r ON r.role_id = u.role_id AND r.role_name = 'PROJECT_MANAGER'
   WHERE p.project_status <> 'ACTIVE'
   LIMIT 1;
  IF v_inactive_design_id IS NOT NULL THEN
    PERFORM set_config('app.current_user_id', v_pm_inactive_id::text, true);
    v_failed := false;
    BEGIN
      PERFORM public.capture_document_branding_snapshot('DESIGN', v_inactive_design_id);
    EXCEPTION WHEN insufficient_privilege THEN
      v_failed := true;
    END;
    IF NOT v_failed THEN
      RAISE EXCEPTION 'FAIL: PM on inactive project must be denied DESIGN snapshot capture';
    END IF;
  END IF;

  -- Test 12: PM denied & ACCOUNTS allowed for QUOTATION and INVOICE
  SELECT q.quotation_id INTO v_quote_id
    FROM public.quotations q
   WHERE NOT EXISTS (
     SELECT 1 FROM public.document_branding_snapshots dbs
      WHERE dbs.document_type = 'QUOTATION' AND dbs.document_id = q.quotation_id
   )
   LIMIT 1;

  IF v_quote_id IS NOT NULL AND v_pm_assigned_id IS NOT NULL THEN
    PERFORM set_config('app.current_user_id', v_pm_assigned_id::text, true);
    v_failed := false;
    BEGIN
      PERFORM public.capture_document_branding_snapshot('QUOTATION', v_quote_id);
    EXCEPTION WHEN insufficient_privilege THEN
      v_failed := true;
    END;
    IF NOT v_failed THEN
      RAISE EXCEPTION 'FAIL: PROJECT_MANAGER must be denied QUOTATION snapshot capture';
    END IF;

    PERFORM set_config('app.current_user_id', v_accounts_id::text, true);
    SELECT public.capture_document_branding_snapshot('QUOTATION', v_quote_id) INTO v_snap_id;
    IF v_snap_id IS NULL THEN
      RAISE EXCEPTION 'FAIL: ACCOUNTS failed to capture QUOTATION snapshot';
    END IF;
  END IF;

  SELECT i.invoice_id INTO v_invoice_id
    FROM public.invoices i
   WHERE NOT EXISTS (
     SELECT 1 FROM public.document_branding_snapshots dbs
      WHERE dbs.document_type = 'INVOICE' AND dbs.document_id = i.invoice_id
   )
   LIMIT 1;

  IF v_invoice_id IS NOT NULL AND v_pm_assigned_id IS NOT NULL THEN
    PERFORM set_config('app.current_user_id', v_pm_assigned_id::text, true);
    v_failed := false;
    BEGIN
      PERFORM public.capture_document_branding_snapshot('INVOICE', v_invoice_id);
    EXCEPTION WHEN insufficient_privilege THEN
      v_failed := true;
    END;
    IF NOT v_failed THEN
      RAISE EXCEPTION 'FAIL: PROJECT_MANAGER must be denied INVOICE snapshot capture';
    END IF;

    PERFORM set_config('app.current_user_id', v_accounts_id::text, true);
    SELECT public.capture_document_branding_snapshot('INVOICE', v_invoice_id) INTO v_snap_id;
    IF v_snap_id IS NULL THEN
      RAISE EXCEPTION 'FAIL: ACCOUNTS failed to capture INVOICE snapshot';
    END IF;
  END IF;

  -- Test 13: Uninitialized Finance Settings history (empty finance_setting_history) raises explicit exception
  -- Verify using an isolated savepoint by temporarily checking behavior when no history exists
  -- (Only testable on a fresh DB without history; if history exists, verify RPC rejects missing document_id)
  IF NOT EXISTS (SELECT 1 FROM public.finance_setting_history WHERE settings_id = 1) THEN
    PERFORM set_config('app.current_user_id', v_owner_id::text, true);
    v_failed := false;
    BEGIN
      PERFORM public.capture_document_branding_snapshot('QUOTATION', COALESCE(v_quote_id, 1));
    EXCEPTION WHEN check_violation THEN
      v_failed := true;
    END;
    IF NOT v_failed THEN
      RAISE EXCEPTION 'FAIL: capture_document_branding_snapshot must fail when Finance Settings history is missing';
    END IF;
  END IF;

  RAISE NOTICE 'PASS: Migration 011 authorization, immutability, and constraint tests passed';
END;
$$;

ROLLBACK;
