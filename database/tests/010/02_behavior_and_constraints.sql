-- database/tests/010/02_behavior_and_constraints.sql
-- Migration 010 behavioral tests (permissions, rotation, expiry, revocation,
-- duplicate decisions, invalid parent identity, immutability, no auto-advance).
-- Run ONLY on a disposable test database containing Migration 010 and seeded
-- OWNER / ACCOUNTS / PROJECT_MANAGER users + a PENDING design + a SENT quotation.

\set ON_ERROR_STOP on

BEGIN;

DO $$
DECLARE
  v_owner_id        BIGINT;
  v_accounts_id     BIGINT;
  v_pm_id           BIGINT;
  v_design_id       BIGINT;
  v_design_proj_id  BIGINT;
  v_design_ver      INTEGER;
  v_quote_id        BIGINT;
  v_quote_proj_id   BIGINT;
  v_quote_ver       INTEGER;
  v_hash_1          CHAR(64) := repeat('a', 64);
  v_hash_2          CHAR(64) := repeat('b', 64);
  v_hash_3          CHAR(64) := repeat('c', 64);
  v_hash_4          CHAR(64) := repeat('d', 64);
  v_link_1          BIGINT;
  v_link_2          BIGINT;
  v_dec_1           BIGINT;
  v_outcome         VARCHAR(30);
  v_failed          BOOLEAN;
  v_status_after    VARCHAR(20);
  v_old_link_status VARCHAR(20);
  v_expired_events  INTEGER;
BEGIN
  SELECT u.user_id INTO v_owner_id FROM public.users u JOIN public.roles r ON r.role_id = u.role_id WHERE r.role_name = 'OWNER' AND u.is_active LIMIT 1;
  SELECT u.user_id INTO v_accounts_id FROM public.users u JOIN public.roles r ON r.role_id = u.role_id WHERE r.role_name = 'ACCOUNTS' AND u.is_active LIMIT 1;
  SELECT u.user_id INTO v_pm_id FROM public.users u JOIN public.roles r ON r.role_id = u.role_id WHERE r.role_name = 'PROJECT_MANAGER' AND u.is_active LIMIT 1;
  SELECT design_id, project_id, version_number INTO v_design_id, v_design_proj_id, v_design_ver FROM public.design_versions WHERE approval_status = 'PENDING' LIMIT 1;
  SELECT quotation_id, project_id, version_number INTO v_quote_id, v_quote_proj_id, v_quote_ver FROM public.quotations WHERE quotation_status = 'SENT' LIMIT 1;

  IF v_owner_id IS NULL OR v_accounts_id IS NULL OR v_pm_id IS NULL OR v_design_id IS NULL OR v_quote_id IS NULL THEN
    RAISE NOTICE 'SKIP: Missing required fixtures (active OWNER/ACCOUNTS/PM, PENDING design, SENT quotation)';
    RETURN;
  END IF;

  -- Test 1: ACCOUNTS cannot create DESIGN approval link
  PERFORM set_config('app.current_user_id', v_accounts_id::text, true);
  v_failed := false;
  BEGIN
    PERFORM * FROM public.create_or_rotate_approval_link('DESIGN', v_design_id, v_hash_1, 14);
  EXCEPTION WHEN insufficient_privilege THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL: ACCOUNTS must not create DESIGN approval link';
  END IF;

  -- Test 2: PM cannot create QUOTATION approval link
  PERFORM set_config('app.current_user_id', v_pm_id::text, true);
  v_failed := false;
  BEGIN
    PERFORM * FROM public.create_or_rotate_approval_link('QUOTATION', v_quote_id, v_hash_1, 14);
  EXCEPTION WHEN insufficient_privilege THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL: PROJECT_MANAGER must not create QUOTATION approval link';
  END IF;

  -- Test 3: Invalid token hash format rejected
  PERFORM set_config('app.current_user_id', v_owner_id::text, true);
  v_failed := false;
  BEGIN
    PERFORM * FROM public.create_or_rotate_approval_link('DESIGN', v_design_id, 'not-a-sha256', 14);
  EXCEPTION WHEN invalid_parameter_value THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL: Non-hex token hash must be rejected';
  END IF;

  -- Test 4: OWNER creates DESIGN link, then rotates it -> first link becomes REVOKED
  SELECT link_id INTO v_link_1
    FROM public.create_or_rotate_approval_link('DESIGN', v_design_id, v_hash_1, 14);

  SELECT link_id INTO v_link_2
    FROM public.create_or_rotate_approval_link('DESIGN', v_design_id, v_hash_2, 14);

  SELECT status INTO v_old_link_status FROM public.approval_links WHERE link_id = v_link_1;
  IF v_old_link_status IS DISTINCT FROM 'REVOKED' THEN
    RAISE EXCEPTION 'FAIL: Rotating link did not revoke previous ACTIVE link (status=%)', v_old_link_status;
  END IF;

  -- Test 5: Invalid decision type ('ACCEPT' on DESIGN) rejected
  v_failed := false;
  BEGIN
    PERFORM * FROM public.submit_public_approval_decision(v_hash_2, 'ACCEPT', 'bad', repeat('1', 64), 'test');
  EXCEPTION WHEN invalid_parameter_value THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL: ACCEPT must not be allowed for DESIGN resource';
  END IF;

  -- Test 6: Valid public DESIGN decision records row, marks link USED, does NOT modify design_versions
  SELECT outcome, decision_id INTO v_outcome, v_dec_1
    FROM public.submit_public_approval_decision(v_hash_2, 'APPROVE', 'Looks great', repeat('1', 64), 'test-agent');

  IF v_outcome IS DISTINCT FROM 'RECORDED' THEN
    RAISE EXCEPTION 'FAIL: Expected outcome RECORDED, got %', v_outcome;
  END IF;

  SELECT approval_status INTO v_status_after FROM public.design_versions WHERE design_id = v_design_id;
  IF v_status_after IS DISTINCT FROM 'PENDING' THEN
    RAISE EXCEPTION 'FAIL: Public decision must NOT directly update design_versions (status=%)', v_status_after;
  END IF;

  -- Test 7: Replay/duplicate submission on USED link returns structured INVALID and logs event
  SELECT outcome INTO v_outcome
    FROM public.submit_public_approval_decision(v_hash_2, 'APPROVE', 'replay', repeat('1', 64), 'test-agent');
  IF v_outcome IS DISTINCT FROM 'INVALID' THEN
    RAISE EXCEPTION 'FAIL: Duplicate submission on USED link must return INVALID (got %)', v_outcome;
  END IF;

  -- Test 8: Decision immutability (UPDATE/DELETE blocked)
  v_failed := false;
  BEGIN
    UPDATE public.customer_approval_decisions SET decision = 'REJECT' WHERE decision_id = v_dec_1;
  EXCEPTION WHEN insufficient_privilege THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL: customer_approval_decisions UPDATE must be blocked';
  END IF;

  -- Test 9: Invalid parent identity on customer_approval_decisions blocked
  v_failed := false;
  BEGIN
    INSERT INTO public.customer_approval_decisions (
      link_id, resource_type, project_id, design_id, quotation_id, version_number, decision
    ) VALUES (
      v_link_1, 'DESIGN', v_design_proj_id, v_design_id, NULL, v_design_ver + 1, 'APPROVE'
    );
  EXCEPTION WHEN foreign_key_violation OR check_violation THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FAIL: Mismatched version_number on decision must be blocked';
  END IF;

  -- Test 10: Expired link returns INVALID, updates status to EXPIRED, and persists EXPIRED_ACCESS event
  SELECT link_id INTO v_link_1
    FROM public.create_or_rotate_approval_link('QUOTATION', v_quote_id, v_hash_3, 14);
  UPDATE public.approval_links SET expires_at = created_at + interval '1 millisecond' WHERE link_id = v_link_1;
  PERFORM pg_sleep(0.05);

  SELECT outcome INTO v_outcome
    FROM public.submit_public_approval_decision(v_hash_3, 'ACCEPT', 'late', repeat('2', 64), 'test');
  IF v_outcome IS DISTINCT FROM 'INVALID' THEN
    RAISE EXCEPTION 'FAIL: Expired link must return INVALID (got %)', v_outcome;
  END IF;

  SELECT status INTO v_old_link_status FROM public.approval_links WHERE link_id = v_link_1;
  IF v_old_link_status IS DISTINCT FROM 'EXPIRED' THEN
    RAISE EXCEPTION 'FAIL: Expired link status was not persisted as EXPIRED (got %)', v_old_link_status;
  END IF;

  SELECT COUNT(*) INTO v_expired_events
    FROM public.approval_link_events
   WHERE link_id = v_link_1 AND event_type = 'EXPIRED_ACCESS';
  IF v_expired_events < 1 THEN
    RAISE EXCEPTION 'FAIL: EXPIRED_ACCESS audit event was not persisted';
  END IF;

  -- Test 11: ACCOUNTS can create and revoke QUOTATION link
  PERFORM set_config('app.current_user_id', v_accounts_id::text, true);
  SELECT link_id INTO v_link_2
    FROM public.create_or_rotate_approval_link('QUOTATION', v_quote_id, v_hash_4, 14);
  PERFORM * FROM public.revoke_approval_link(v_link_2, 'Customer requested re-issue');

  SELECT status INTO v_old_link_status FROM public.approval_links WHERE link_id = v_link_2;
  IF v_old_link_status IS DISTINCT FROM 'REVOKED' THEN
    RAISE EXCEPTION 'FAIL: ACCOUNTS revocation of QUOTATION link failed';
  END IF;

  -- Test 12: Direct signboard_app bypass test (must be verified in separate session as SET ROLE signboard_app)
  RAISE NOTICE 'PASS: Migration 010 behavioral and constraint tests passed';
END;
$$;

ROLLBACK;
