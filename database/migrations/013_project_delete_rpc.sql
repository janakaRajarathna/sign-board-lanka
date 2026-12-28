-- 013_project_delete_rpc.sql
-- Owner-only safe project deletion RPC.
-- Allows OWNER to permanently delete a project (including CANCELLED projects with
-- site visits, designs, budgets, quotations, or approval links) as long as it has
-- NO invoices, payments, installations, quality checks, feedback, or project documents.
-- Apply as DBA ONLY. DO NOT run as signboard_app.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.projects') IS NULL
     OR to_regclass('public.project_assignments') IS NULL
     OR to_regclass('public.project_status_history') IS NULL THEN
    RAISE EXCEPTION 'Migration 013 precondition failed: core project tables are missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_app') THEN
    RAISE EXCEPTION 'Migration 013 precondition failed: role signboard_app is missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_function_owner') THEN
    RAISE EXCEPTION 'Migration 013 precondition failed: role signboard_function_owner is missing';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.delete_project(
  p_project_id BIGINT
)
RETURNS TABLE (
  project_id   BIGINT,
  project_code VARCHAR
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_actor_raw     TEXT;
  v_actor_id      BIGINT;
  v_actor_active  BOOLEAN;
  v_actor_role    VARCHAR(50);
  v_project_code  VARCHAR(50);
  v_project_stat  VARCHAR(20);
BEGIN
  v_actor_raw := NULLIF(btrim(current_setting('app.current_user_id', true)), '');
  IF v_actor_raw IS NULL OR v_actor_raw !~ '^\d+$' THEN
    RAISE EXCEPTION 'Trusted session actor (app.current_user_id) is required'
      USING ERRCODE = '42501';
  END IF;
  v_actor_id := v_actor_raw::BIGINT;

  SELECT u.is_active, r.role_name
    INTO v_actor_active, v_actor_role
    FROM public.users u
    JOIN public.roles r ON r.role_id = u.role_id
   WHERE u.user_id = v_actor_id;

  IF NOT FOUND OR v_actor_active IS NOT TRUE OR v_actor_role <> 'OWNER' THEN
    RAISE EXCEPTION 'Only an active OWNER may delete projects'
      USING ERRCODE = '42501';
  END IF;

  IF p_project_id IS NULL OR p_project_id <= 0 THEN
    RAISE EXCEPTION 'Valid positive project_id is required'
      USING ERRCODE = '22023';
  END IF;

  SELECT p.project_code, p.project_status
    INTO v_project_code, v_project_stat
    FROM public.projects p
   WHERE p.project_id = p_project_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project (%) not found', p_project_id
      USING ERRCODE = 'P0002';
  END IF;

  -- Never delete projects that already have accounting or post-production records
  IF EXISTS (SELECT 1 FROM public.invoices i WHERE i.project_id = p_project_id)
     OR EXISTS (SELECT 1 FROM public.payments pay WHERE pay.project_id = p_project_id)
     OR EXISTS (SELECT 1 FROM public.installations inst WHERE inst.project_id = p_project_id)
     OR EXISTS (SELECT 1 FROM public.quality_checks qc WHERE qc.project_id = p_project_id)
     OR EXISTS (SELECT 1 FROM public.feedback fb WHERE fb.project_id = p_project_id)
     OR EXISTS (SELECT 1 FROM public.project_documents pd WHERE pd.project_id = p_project_id) THEN
    RAISE EXCEPTION 'Cannot delete project (%) because it has invoice, payment, or post-production records.', v_project_code
      USING ERRCODE = '23503';
  END IF;

  -- Non-cancelled projects can only be deleted before designs/budgets/quotations exist
  IF v_project_stat <> 'CANCELLED' AND (
     EXISTS (SELECT 1 FROM public.design_versions dv WHERE dv.project_id = p_project_id)
     OR EXISTS (SELECT 1 FROM public.budgets b WHERE b.project_id = p_project_id)
     OR EXISTS (SELECT 1 FROM public.quotations q WHERE q.project_id = p_project_id)
     OR EXISTS (SELECT 1 FROM public.approval_links al WHERE al.project_id = p_project_id)
  ) THEN
    RAISE EXCEPTION 'Cannot delete active project (%) with design, approval, or budget records. Cancel it first, then delete.', v_project_code
      USING ERRCODE = '23503';
  END IF;

  -- Transaction-local bypass strictly scoped to OWNER project deletion
  PERFORM set_config('app.allow_project_delete_history', 'on', true);

  -- Public approval portal records (leaf -> parent)
  DELETE FROM public.approval_link_events ale
   WHERE ale.link_id IN (SELECT al.link_id FROM public.approval_links al WHERE al.project_id = p_project_id);
  DELETE FROM public.customer_decision_acknowledgements cda
   WHERE cda.decision_id IN (
     SELECT cad.decision_id FROM public.customer_approval_decisions cad WHERE cad.project_id = p_project_id
   );
  DELETE FROM public.customer_approval_decisions cad
   WHERE cad.project_id = p_project_id;
  DELETE FROM public.approval_links al
   WHERE al.project_id = p_project_id;

  -- Production approvals & quotations
  DELETE FROM public.project_production_approvals ppa
   WHERE ppa.project_id = p_project_id;
  DELETE FROM public.quotation_history qh
   WHERE qh.project_id = p_project_id;
  DELETE FROM public.quotation_items qi
   WHERE qi.quotation_id IN (SELECT q.quotation_id FROM public.quotations q WHERE q.project_id = p_project_id);
  DELETE FROM public.quotations q
   WHERE q.project_id = p_project_id;

  -- Budgets
  DELETE FROM public.budget_history bh
   WHERE bh.project_id = p_project_id;
  DELETE FROM public.budget_items bi
   WHERE bi.budget_id IN (SELECT b.budget_id FROM public.budgets b WHERE b.project_id = p_project_id);
  DELETE FROM public.budgets b
   WHERE b.project_id = p_project_id;

  -- Designs
  DELETE FROM public.design_history dh
   WHERE dh.project_id = p_project_id;
  DELETE FROM public.design_versions dv
   WHERE dv.project_id = p_project_id;

  -- Site visits
  DELETE FROM public.site_visit_photos svp
   WHERE svp.project_id = p_project_id;
  DELETE FROM public.site_visit_history svh
   WHERE svh.project_id = p_project_id;
  DELETE FROM public.site_visits sv
   WHERE sv.project_id = p_project_id;

  -- Assignments, history & project row
  DELETE FROM public.project_assignments pa
   WHERE pa.project_id = p_project_id;
  DELETE FROM public.project_status_history psh
   WHERE psh.project_id = p_project_id;

  PERFORM set_config('app.allow_project_delete_history', '', true);

  DELETE FROM public.projects p
   WHERE p.project_id = p_project_id;

  RETURN QUERY SELECT p_project_id, v_project_code;
END;
$$;

-- Scoped bypass checks on existing DELETE immutability triggers
CREATE OR REPLACE FUNCTION public.prevent_history_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF current_setting('app.allow_project_delete_history', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Project status history records cannot be deleted.';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_site_visit_photo_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF current_setting('app.allow_project_delete_history', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Site visit photo records cannot be hard-deleted; use soft-removal with audit history.';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_approval_record_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('app.allow_project_delete_history', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Public approval audit and decision records are immutable'
    USING ERRCODE = '42501';
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_accepted_quotation_changes()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('app.allow_project_delete_history', true) = 'on' THEN
    RETURN OLD;
  END IF;
  IF OLD.quotation_status = 'ACCEPTED' THEN
    RAISE EXCEPTION 'Accepted quotations cannot be updated or deleted. Create a new quotation version instead.';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_approved_budget_changes()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('app.allow_project_delete_history', true) = 'on' THEN
    RETURN OLD;
  END IF;
  IF OLD.approval_status = 'APPROVED' THEN
    RAISE EXCEPTION 'Approved budgets cannot be updated or deleted. Create a new budget version instead.';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_approved_design_changes()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('app.allow_project_delete_history', true) = 'on' THEN
    RETURN OLD;
  END IF;
  IF OLD.approval_status IN ('APPROVED', 'REJECTED')
     OR EXISTS (SELECT 1 FROM public.budgets b WHERE b.design_id = OLD.design_id) THEN
    RAISE EXCEPTION 'Approved, rejected, or budget-linked designs cannot be updated or deleted. Create a new design version instead.';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.check_budget_item_write_allowed()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_session_user_raw TEXT;
  v_session_user_id BIGINT;
  v_is_active BOOLEAN;
  v_role_name VARCHAR(50);
  v_budget_id BIGINT;
  v_approval_status VARCHAR(20);
  v_prepared_by BIGINT;
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('app.allow_project_delete_history', true) = 'on' THEN
    RETURN OLD;
  END IF;

  v_session_user_raw := NULLIF(TRIM(current_setting('app.current_user_id', true)), '');
  IF v_session_user_raw IS NULL OR v_session_user_raw !~ '^\d+$' THEN
    RAISE EXCEPTION 'Trusted session actor (app.current_user_id) must be set to a valid user ID in the transaction.';
  END IF;
  v_session_user_id := v_session_user_raw::BIGINT;

  SELECT u.is_active, r.role_name
  INTO v_is_active, v_role_name
  FROM public.users u
  JOIN public.roles r ON r.role_id = u.role_id
  WHERE u.user_id = v_session_user_id;

  IF NOT FOUND OR v_is_active IS NOT TRUE OR v_role_name NOT IN ('ACCOUNTS', 'OWNER') THEN
    RAISE EXCEPTION 'Only active ACCOUNTS or OWNER users can modify or delete budget items.';
  END IF;

  v_budget_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.budget_id ELSE NEW.budget_id END;

  IF TG_OP = 'UPDATE' AND NEW.budget_id IS DISTINCT FROM OLD.budget_id THEN
    RAISE EXCEPTION 'Cannot move a budget item to a different budget.';
  END IF;

  SELECT b.approval_status, b.prepared_by
  INTO v_approval_status, v_prepared_by
  FROM public.budgets b
  WHERE b.budget_id = v_budget_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Parent budget (%) does not exist.', v_budget_id;
  END IF;

  IF v_approval_status <> 'DRAFT' THEN
    RAISE EXCEPTION 'Budget items can only be modified or deleted when the parent budget is DRAFT (current status: %).', v_approval_status;
  END IF;

  IF v_role_name <> 'OWNER' AND v_prepared_by IS DISTINCT FROM v_session_user_id THEN
    RAISE EXCEPTION 'Only the budget preparer or an active OWNER can modify or delete draft budget items.';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.check_quotation_item_write_allowed()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_actor_raw TEXT;
  v_actor_id BIGINT;
  v_is_active BOOLEAN;
  v_role_name VARCHAR(50);
  v_quotation_id BIGINT;
  v_status VARCHAR(20);
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('app.allow_project_delete_history', true) = 'on' THEN
    RETURN OLD;
  END IF;

  v_actor_raw := NULLIF(btrim(current_setting('app.current_user_id', true)), '');
  IF v_actor_raw IS NULL OR v_actor_raw !~ '^\d+$' THEN
    RAISE EXCEPTION 'Trusted session actor (app.current_user_id) is required'
      USING ERRCODE = '42501';
  END IF;
  v_actor_id := v_actor_raw::BIGINT;

  SELECT u.is_active, r.role_name
    INTO v_is_active, v_role_name
    FROM public.users u
    JOIN public.roles r ON r.role_id = u.role_id
   WHERE u.user_id = v_actor_id;

  IF NOT FOUND OR v_is_active IS NOT TRUE OR v_role_name NOT IN ('OWNER', 'ACCOUNTS') THEN
    RAISE EXCEPTION 'Only active OWNER or ACCOUNTS users may modify quotation items'
      USING ERRCODE = '42501';
  END IF;

  v_quotation_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.quotation_id ELSE NEW.quotation_id END;
  IF TG_OP = 'UPDATE' AND NEW.quotation_id IS DISTINCT FROM OLD.quotation_id THEN
    RAISE EXCEPTION 'Cannot move a quotation item to another quotation';
  END IF;

  SELECT q.quotation_status
    INTO v_status
    FROM public.quotations q
   WHERE q.quotation_id = v_quotation_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Parent quotation (%) does not exist', v_quotation_id;
  END IF;

  IF v_status IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION 'Quotation items can only be modified when quotation is DRAFT (current status: %)', v_status
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_site_visit_history_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF current_setting('app.allow_project_delete_history', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Site visit history records cannot be deleted.';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_design_history_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF current_setting('app.allow_project_delete_history', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Design history records cannot be deleted.';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_budget_history_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF current_setting('app.allow_project_delete_history', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Budget history records cannot be deleted.';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_quotation_history_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('app.allow_project_delete_history', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Quotation history records are append-only'
    USING ERRCODE = '42501';
END;
$$;

GRANT CREATE ON SCHEMA public TO signboard_function_owner;
ALTER FUNCTION public.delete_project(BIGINT) OWNER TO signboard_function_owner;
REVOKE CREATE ON SCHEMA public FROM signboard_function_owner;
REVOKE ALL ON FUNCTION public.delete_project(BIGINT) FROM PUBLIC;

COMMIT;
