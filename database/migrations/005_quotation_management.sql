-- 005_quotation_management.sql
-- Quotation Management module: workflow, server-side totals/tax snapshots,
-- DRAFT-only item/header protection, and append-only quotation_history.
--
-- SAFETY:
--   * Preserves legacy quotation_id = 1 (ACCEPTED, quotation_number = NULL) and
--     all existing quotation_items, budgets, and invoices.
--   * Uses NOT VALID constraints on new workflow metadata so legacy rows remain intact
--     while all new inserts/updates are strictly validated.
--
-- Apply as DBA ONLY to target database (never run as signboard_app).

BEGIN;

-- 0. Migration preconditions & conflict pre-checks
DO $$
DECLARE
  v_missing_tables TEXT[];
  v_conflict_projects TEXT;
  v_accepted_conflicts TEXT;
  v_invoice_conflicts TEXT;
BEGIN
  SELECT ARRAY_AGG(u.tbl)
    INTO v_missing_tables
    FROM unnest(ARRAY[
      'quotations', 'quotation_items', 'budgets', 'budget_items', 'invoices',
      'projects', 'project_stages', 'users', 'roles',
      'finance_settings', 'finance_setting_history',
      'finance_document_sequences', 'finance_audit_history'
    ]) AS u(tbl)
   WHERE to_regclass(format('public.%I', u.tbl)) IS NULL;

  IF v_missing_tables IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 005 precondition failed: missing table(s): %',
      array_to_string(v_missing_tables, ', ');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_app') THEN
    RAISE EXCEPTION 'Migration 005 precondition failed: role signboard_app is missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_function_owner') THEN
    RAISE EXCEPTION 'Migration 005 precondition failed: role signboard_function_owner is missing';
  END IF;

  IF to_regclass('public.quotation_history') IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 005 precondition failed: public.quotation_history already exists';
  END IF;

  SELECT string_agg(project_id::text, ', ' ORDER BY project_id)
    INTO v_conflict_projects
    FROM (
      SELECT project_id
        FROM public.quotations
       WHERE quotation_status IN ('DRAFT', 'PENDING', 'APPROVED', 'SENT')
       GROUP BY project_id
      HAVING COUNT(*) > 1
    ) t;

  IF v_conflict_projects IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 005 aborted: project(s) [%] already have multiple active quotations in DRAFT/PENDING/APPROVED/SENT status',
      v_conflict_projects;
  END IF;

  SELECT string_agg(project_id::text, ', ' ORDER BY project_id)
    INTO v_accepted_conflicts
    FROM (
      SELECT project_id
        FROM public.quotations
       WHERE quotation_status = 'ACCEPTED'
       GROUP BY project_id
      HAVING COUNT(*) > 1
    ) t;

  IF v_accepted_conflicts IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 005 aborted: project(s) [%] already have multiple ACCEPTED quotations',
      v_accepted_conflicts;
  END IF;

  SELECT string_agg(quotation_id::text, ', ' ORDER BY quotation_id)
    INTO v_invoice_conflicts
    FROM (
      SELECT quotation_id
        FROM public.invoices
       GROUP BY quotation_id
      HAVING COUNT(*) > 1
    ) t;

  IF v_invoice_conflicts IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 005 aborted: quotation(s) [%] already have multiple invoices',
      v_invoice_conflicts;
  END IF;
END;
$$;

-- 1. Extend public.quotations (preserving legacy quotation_id = 1)
ALTER TABLE public.quotations
  ADD COLUMN IF NOT EXISTS quotation_number VARCHAR(50),
  ADD COLUMN IF NOT EXISTS submitted_by BIGINT,
  ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS approved_by BIGINT,
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS rejected_by BIGINT,
  ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS revision_reason TEXT,
  ADD COLUMN IF NOT EXISTS customer_rejected_by BIGINT,
  ADD COLUMN IF NOT EXISTS customer_rejected_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS customer_rejection_reason TEXT,
  ADD COLUMN IF NOT EXISTS currency_code VARCHAR(3) NOT NULL DEFAULT 'LKR',
  ADD COLUMN IF NOT EXISTS tax_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS tax_name VARCHAR(50),
  ADD COLUMN IF NOT EXISTS tax_rate NUMERIC(7,4),
  ADD COLUMN IF NOT EXISTS subtotal NUMERIC(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_amount NUMERIC(14,2) NOT NULL DEFAULT 0;

ALTER TABLE public.quotations
  DROP CONSTRAINT IF EXISTS quotation_status_check,
  DROP CONSTRAINT IF EXISTS quotation_number_unique,
  DROP CONSTRAINT IF EXISTS quotation_number_format_check,
  DROP CONSTRAINT IF EXISTS quotation_submitted_by_fk,
  DROP CONSTRAINT IF EXISTS quotation_approved_by_fk,
  DROP CONSTRAINT IF EXISTS quotation_rejected_by_fk,
  DROP CONSTRAINT IF EXISTS quotation_customer_rejected_by_fk,
  DROP CONSTRAINT IF EXISTS quotation_currency_check,
  DROP CONSTRAINT IF EXISTS quotation_tax_rate_check,
  DROP CONSTRAINT IF EXISTS quotation_totals_check,
  DROP CONSTRAINT IF EXISTS quotation_submission_check,
  DROP CONSTRAINT IF EXISTS quotation_approval_check,
  DROP CONSTRAINT IF EXISTS quotation_owner_revision_check,
  DROP CONSTRAINT IF EXISTS quotation_customer_rejection_check;

ALTER TABLE public.quotations
  ADD CONSTRAINT quotation_number_unique UNIQUE (quotation_number),
  ADD CONSTRAINT quotation_number_format_check
    CHECK (quotation_number IS NOT NULL AND quotation_number ~ '^SBL-QUO-[0-9]+$') NOT VALID,
  ADD CONSTRAINT quotation_submitted_by_fk
    FOREIGN KEY (submitted_by) REFERENCES public.users(user_id) ON DELETE RESTRICT,
  ADD CONSTRAINT quotation_approved_by_fk
    FOREIGN KEY (approved_by) REFERENCES public.users(user_id) ON DELETE RESTRICT,
  ADD CONSTRAINT quotation_rejected_by_fk
    FOREIGN KEY (rejected_by) REFERENCES public.users(user_id) ON DELETE RESTRICT,
  ADD CONSTRAINT quotation_customer_rejected_by_fk
    FOREIGN KEY (customer_rejected_by) REFERENCES public.users(user_id) ON DELETE RESTRICT,
  ADD CONSTRAINT quotation_status_check
    CHECK (quotation_status IN ('DRAFT', 'PENDING', 'APPROVED', 'SENT', 'ACCEPTED', 'REJECTED')),
  ADD CONSTRAINT quotation_currency_check
    CHECK (currency_code ~ '^[A-Z]{3}$'),
  ADD CONSTRAINT quotation_tax_rate_check
    CHECK (tax_rate IS NULL OR (tax_rate >= 0 AND tax_rate <= 100)),
  ADD CONSTRAINT quotation_totals_check
    CHECK (subtotal >= 0 AND tax_amount >= 0 AND total_amount = subtotal + tax_amount),
  ADD CONSTRAINT quotation_submission_check
    CHECK (
      (quotation_status = 'DRAFT' AND submitted_by IS NULL AND submitted_at IS NULL)
      OR (quotation_status IN ('PENDING', 'APPROVED', 'SENT', 'ACCEPTED', 'REJECTED')
          AND (submitted_by IS NOT NULL AND submitted_at IS NOT NULL OR sent_at IS NOT NULL))
    ) NOT VALID,
  ADD CONSTRAINT quotation_approval_check
    CHECK (
      (quotation_status IN ('DRAFT', 'PENDING') AND approved_by IS NULL AND approved_at IS NULL)
      OR (quotation_status IN ('APPROVED', 'SENT', 'ACCEPTED') AND approved_by IS NOT NULL AND approved_at IS NOT NULL)
      OR (quotation_status = 'REJECTED')
    ) NOT VALID,
  ADD CONSTRAINT quotation_owner_revision_check
    CHECK (
      (quotation_status <> 'REJECTED' AND rejected_by IS NULL AND rejected_at IS NULL AND revision_reason IS NULL)
      OR (quotation_status = 'REJECTED' AND sent_at IS NULL
          AND rejected_by IS NOT NULL AND rejected_at IS NOT NULL
          AND revision_reason IS NOT NULL AND length(btrim(revision_reason)) > 0
          AND customer_rejected_by IS NULL AND customer_rejected_at IS NULL AND customer_rejection_reason IS NULL)
      OR (quotation_status = 'REJECTED' AND sent_at IS NOT NULL
          AND rejected_by IS NULL AND rejected_at IS NULL AND revision_reason IS NULL)
    ) NOT VALID,
  ADD CONSTRAINT quotation_customer_rejection_check
    CHECK (
      (quotation_status <> 'REJECTED' AND customer_rejected_by IS NULL AND customer_rejected_at IS NULL AND customer_rejection_reason IS NULL)
      OR (quotation_status = 'REJECTED' AND sent_at IS NULL)
      OR (quotation_status = 'REJECTED' AND sent_at IS NOT NULL
          AND customer_rejected_by IS NOT NULL AND customer_rejected_at IS NOT NULL)
    ) NOT VALID;

CREATE UNIQUE INDEX quotations_one_active_per_project_idx
  ON public.quotations (project_id)
  WHERE quotation_status IN ('DRAFT', 'PENDING', 'APPROVED', 'SENT');

CREATE UNIQUE INDEX quotations_one_accepted_per_project_idx
  ON public.quotations (project_id)
  WHERE quotation_status = 'ACCEPTED';

-- 2. Update public.quotation_items rounding constraint & index
ALTER TABLE public.quotation_items
  DROP CONSTRAINT IF EXISTS quotation_item_total_check;

ALTER TABLE public.quotation_items
  ADD CONSTRAINT quotation_item_total_check
    CHECK (total_price = ROUND(quantity * unit_price, 2));

CREATE INDEX IF NOT EXISTS idx_quotation_items_quotation_id
  ON public.quotation_items (quotation_id, quotation_item_id ASC);

-- 3. Enforce 1 accepted quotation -> 1 full invoice
ALTER TABLE public.invoices
  DROP CONSTRAINT IF EXISTS invoices_quotation_unique;

ALTER TABLE public.invoices
  ADD CONSTRAINT invoices_quotation_unique UNIQUE (quotation_id);

-- 4. Append-only public.quotation_history table
CREATE TABLE public.quotation_history (
  history_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  quotation_id BIGINT NOT NULL,
  project_id BIGINT NOT NULL,
  version_number INTEGER NOT NULL,
  action_type VARCHAR(30) NOT NULL,
  old_status VARCHAR(20),
  new_status VARCHAR(20),
  details JSONB,
  reason TEXT,
  changed_by BIGINT NOT NULL REFERENCES public.users(user_id) ON DELETE RESTRICT,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT quotation_history_project_quotation_fk
    FOREIGN KEY (project_id, quotation_id)
    REFERENCES public.quotations (project_id, quotation_id)
    ON DELETE RESTRICT,
  CONSTRAINT quotation_history_action_check
    CHECK (action_type IN (
      'CREATED',
      'BUDGET_ITEMS_IMPORTED',
      'ITEM_ADDED',
      'ITEM_UPDATED',
      'ITEM_REMOVED',
      'SUBMITTED',
      'APPROVED',
      'REVISION_REQUESTED',
      'SENT',
      'ACCEPTED',
      'CUSTOMER_REJECTED'
    )),
  CONSTRAINT quotation_history_revision_reason_check
    CHECK (
      action_type <> 'REVISION_REQUESTED'
      OR (reason IS NOT NULL AND length(btrim(reason)) > 0)
    )
);

CREATE INDEX idx_quotation_history_quotation_changed
  ON public.quotation_history (quotation_id, changed_at DESC, history_id DESC);

CREATE INDEX idx_quotation_history_project_changed
  ON public.quotation_history (project_id, changed_at DESC, history_id DESC);

-- 5. Workflow transition guard on public.quotations
CREATE OR REPLACE FUNCTION public.check_quotation_workflow_transition()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $$
DECLARE
  v_actor_raw TEXT;
  v_actor_id BIGINT;
  v_is_active BOOLEAN;
  v_role_name VARCHAR(50);
BEGIN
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
    RAISE EXCEPTION 'Only active OWNER or ACCOUNTS users may write quotations'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.quotation_status IS DISTINCT FROM 'DRAFT' THEN
      RAISE EXCEPTION 'New quotations must be created in DRAFT status';
    END IF;
    IF NEW.quotation_number IS NULL OR NEW.quotation_number !~ '^SBL-QUO-[0-9]+$' THEN
      RAISE EXCEPTION 'New quotations require a valid SBL-QUO document number';
    END IF;
    IF NEW.prepared_by IS DISTINCT FROM v_actor_id THEN
      RAISE EXCEPTION 'Quotation preparer does not match trusted session actor'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.submitted_by IS NOT NULL OR NEW.submitted_at IS NOT NULL
       OR NEW.approved_by IS NOT NULL OR NEW.approved_at IS NOT NULL
       OR NEW.rejected_by IS NOT NULL OR NEW.rejected_at IS NOT NULL OR NEW.revision_reason IS NOT NULL
       OR NEW.sent_at IS NOT NULL OR NEW.accepted_at IS NOT NULL
       OR NEW.customer_rejected_by IS NOT NULL OR NEW.customer_rejected_at IS NOT NULL
       OR NEW.customer_rejection_reason IS NOT NULL THEN
      RAISE EXCEPTION 'New DRAFT quotations cannot contain submission, approval, sent, or rejection metadata';
    END IF;
    RETURN NEW;
  END IF;

  -- TG_OP = 'UPDATE'
  IF OLD.quotation_status IN ('ACCEPTED', 'REJECTED') THEN
    RAISE EXCEPTION 'Quotations in % status are immutable. Create a new version instead.', OLD.quotation_status
      USING ERRCODE = '42501';
  END IF;

  IF NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.version_number IS DISTINCT FROM OLD.version_number
     OR NEW.quotation_number IS DISTINCT FROM OLD.quotation_number
     OR NEW.prepared_by IS DISTINCT FROM OLD.prepared_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Quotation identity fields cannot be modified';
  END IF;

  -- DRAFT -> DRAFT: allow header, date, notes, budget, settings snapshot, and server totals edits
  IF OLD.quotation_status = 'DRAFT' AND NEW.quotation_status = 'DRAFT' THEN
    IF NEW.submitted_by IS NOT NULL OR NEW.submitted_at IS NOT NULL
       OR NEW.approved_by IS NOT NULL OR NEW.approved_at IS NOT NULL
       OR NEW.rejected_by IS NOT NULL OR NEW.rejected_at IS NOT NULL OR NEW.revision_reason IS NOT NULL
       OR NEW.sent_at IS NOT NULL OR NEW.accepted_at IS NOT NULL
       OR NEW.customer_rejected_by IS NOT NULL OR NEW.customer_rejected_at IS NOT NULL
       OR NEW.customer_rejection_reason IS NOT NULL THEN
      RAISE EXCEPTION 'DRAFT quotations cannot contain workflow transition metadata';
    END IF;
    RETURN NEW;
  END IF;

  -- Outside DRAFT->DRAFT, all content/pricing/settings fields are frozen
  IF NEW.budget_id IS DISTINCT FROM OLD.budget_id
     OR NEW.quotation_date IS DISTINCT FROM OLD.quotation_date
     OR NEW.valid_until IS DISTINCT FROM OLD.valid_until
     OR NEW.quotation_notes IS DISTINCT FROM OLD.quotation_notes
     OR NEW.currency_code IS DISTINCT FROM OLD.currency_code
     OR NEW.tax_enabled IS DISTINCT FROM OLD.tax_enabled
     OR NEW.tax_name IS DISTINCT FROM OLD.tax_name
     OR NEW.tax_rate IS DISTINCT FROM OLD.tax_rate
     OR NEW.subtotal IS DISTINCT FROM OLD.subtotal
     OR NEW.tax_amount IS DISTINCT FROM OLD.tax_amount
     OR NEW.total_amount IS DISTINCT FROM OLD.total_amount THEN
    RAISE EXCEPTION 'Quotation header and totals cannot be modified during or after submission'
      USING ERRCODE = '42501';
  END IF;

  -- Valid state transitions & exclusive metadata checks
  IF OLD.quotation_status = 'DRAFT' AND NEW.quotation_status = 'PENDING' THEN
    IF NEW.submitted_by IS DISTINCT FROM v_actor_id OR NEW.submitted_at IS NULL THEN
      RAISE EXCEPTION 'Submitting a quotation requires matching submitted_by and submitted_at';
    END IF;
    IF NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
       OR NEW.rejected_by IS DISTINCT FROM OLD.rejected_by OR NEW.rejected_at IS DISTINCT FROM OLD.rejected_at
       OR NEW.revision_reason IS DISTINCT FROM OLD.revision_reason
       OR NEW.sent_at IS DISTINCT FROM OLD.sent_at OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at
       OR NEW.customer_rejected_by IS DISTINCT FROM OLD.customer_rejected_by
       OR NEW.customer_rejected_at IS DISTINCT FROM OLD.customer_rejected_at
       OR NEW.customer_rejection_reason IS DISTINCT FROM OLD.customer_rejection_reason THEN
      RAISE EXCEPTION 'Unrelated workflow metadata cannot be modified during submission';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.quotation_status = 'PENDING' AND NEW.quotation_status = 'APPROVED' THEN
    IF v_role_name <> 'OWNER' THEN
      RAISE EXCEPTION 'Only an active OWNER may approve a quotation'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.approved_by IS DISTINCT FROM v_actor_id OR NEW.approved_at IS NULL THEN
      RAISE EXCEPTION 'Approving a quotation requires matching approved_by and approved_at';
    END IF;
    IF NEW.submitted_by IS DISTINCT FROM OLD.submitted_by OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at
       OR NEW.rejected_by IS DISTINCT FROM OLD.rejected_by OR NEW.rejected_at IS DISTINCT FROM OLD.rejected_at
       OR NEW.revision_reason IS DISTINCT FROM OLD.revision_reason
       OR NEW.sent_at IS DISTINCT FROM OLD.sent_at OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at
       OR NEW.customer_rejected_by IS DISTINCT FROM OLD.customer_rejected_by
       OR NEW.customer_rejected_at IS DISTINCT FROM OLD.customer_rejected_at
       OR NEW.customer_rejection_reason IS DISTINCT FROM OLD.customer_rejection_reason THEN
      RAISE EXCEPTION 'Unrelated workflow metadata cannot be modified during approval';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.quotation_status = 'PENDING' AND NEW.quotation_status = 'REJECTED' THEN
    IF v_role_name <> 'OWNER' THEN
      RAISE EXCEPTION 'Only an active OWNER may request a quotation revision'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.rejected_by IS DISTINCT FROM v_actor_id OR NEW.rejected_at IS NULL
       OR NEW.revision_reason IS NULL OR length(btrim(NEW.revision_reason)) = 0 THEN
      RAISE EXCEPTION 'Requesting a quotation revision requires matching rejected_by, rejected_at, and non-empty revision_reason';
    END IF;
    IF NEW.submitted_by IS DISTINCT FROM OLD.submitted_by OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at
       OR NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
       OR NEW.sent_at IS DISTINCT FROM OLD.sent_at OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at
       OR NEW.customer_rejected_by IS DISTINCT FROM OLD.customer_rejected_by
       OR NEW.customer_rejected_at IS DISTINCT FROM OLD.customer_rejected_at
       OR NEW.customer_rejection_reason IS DISTINCT FROM OLD.customer_rejection_reason THEN
      RAISE EXCEPTION 'Unrelated workflow metadata cannot be modified during revision request';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.quotation_status = 'APPROVED' AND NEW.quotation_status = 'SENT' THEN
    IF NEW.sent_at IS NULL THEN
      RAISE EXCEPTION 'Marking a quotation SENT requires sent_at';
    END IF;
    IF NEW.submitted_by IS DISTINCT FROM OLD.submitted_by OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at
       OR NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
       OR NEW.rejected_by IS DISTINCT FROM OLD.rejected_by OR NEW.rejected_at IS DISTINCT FROM OLD.rejected_at
       OR NEW.revision_reason IS DISTINCT FROM OLD.revision_reason
       OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at
       OR NEW.customer_rejected_by IS DISTINCT FROM OLD.customer_rejected_by
       OR NEW.customer_rejected_at IS DISTINCT FROM OLD.customer_rejected_at
       OR NEW.customer_rejection_reason IS DISTINCT FROM OLD.customer_rejection_reason THEN
      RAISE EXCEPTION 'Unrelated workflow metadata cannot be modified when marking SENT';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.quotation_status = 'SENT' AND NEW.quotation_status = 'ACCEPTED' THEN
    IF NEW.accepted_at IS NULL THEN
      RAISE EXCEPTION 'Accepting a quotation requires accepted_at';
    END IF;
    IF NEW.submitted_by IS DISTINCT FROM OLD.submitted_by OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at
       OR NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
       OR NEW.rejected_by IS DISTINCT FROM OLD.rejected_by OR NEW.rejected_at IS DISTINCT FROM OLD.rejected_at
       OR NEW.revision_reason IS DISTINCT FROM OLD.revision_reason
       OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
       OR NEW.customer_rejected_by IS DISTINCT FROM OLD.customer_rejected_by
       OR NEW.customer_rejected_at IS DISTINCT FROM OLD.customer_rejected_at
       OR NEW.customer_rejection_reason IS DISTINCT FROM OLD.customer_rejection_reason THEN
      RAISE EXCEPTION 'Unrelated workflow metadata cannot be modified during acceptance';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.quotation_status = 'SENT' AND NEW.quotation_status = 'REJECTED' THEN
    IF NEW.customer_rejected_by IS DISTINCT FROM v_actor_id OR NEW.customer_rejected_at IS NULL THEN
      RAISE EXCEPTION 'Recording customer rejection requires matching customer_rejected_by and customer_rejected_at';
    END IF;
    IF NEW.submitted_by IS DISTINCT FROM OLD.submitted_by OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at
       OR NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
       OR NEW.rejected_by IS DISTINCT FROM OLD.rejected_by OR NEW.rejected_at IS DISTINCT FROM OLD.rejected_at
       OR NEW.revision_reason IS DISTINCT FROM OLD.revision_reason
       OR NEW.sent_at IS DISTINCT FROM OLD.sent_at OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at THEN
      RAISE EXCEPTION 'Unrelated workflow metadata cannot be modified during customer rejection';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Invalid quotation status transition from % to %', OLD.quotation_status, NEW.quotation_status;
END;
$$;

DROP TRIGGER IF EXISTS quotation_workflow_transition_trigger ON public.quotations;
CREATE TRIGGER quotation_workflow_transition_trigger
  BEFORE INSERT OR UPDATE ON public.quotations
  FOR EACH ROW
  EXECUTE FUNCTION public.check_quotation_workflow_transition();

-- 6. DRAFT-only mutation/deletion guard on public.quotation_items
CREATE OR REPLACE FUNCTION public.check_quotation_item_write_allowed()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $$
DECLARE
  v_actor_raw TEXT;
  v_actor_id BIGINT;
  v_is_active BOOLEAN;
  v_role_name VARCHAR(50);
  v_quotation_id BIGINT;
  v_status VARCHAR(20);
BEGIN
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

DROP TRIGGER IF EXISTS check_quotation_item_write_allowed_trigger ON public.quotation_items;
CREATE TRIGGER check_quotation_item_write_allowed_trigger
  BEFORE INSERT OR UPDATE OR DELETE ON public.quotation_items
  FOR EACH ROW
  EXECUTE FUNCTION public.check_quotation_item_write_allowed();

CREATE OR REPLACE FUNCTION public.delete_draft_quotation_item(
  p_quotation_item_id BIGINT,
  p_quotation_id BIGINT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $$
DECLARE
  v_actor_raw TEXT;
  v_actor_id BIGINT;
  v_is_active BOOLEAN;
  v_role_name VARCHAR(50);
  v_status VARCHAR(20);
BEGIN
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
    RAISE EXCEPTION 'Only active OWNER or ACCOUNTS users may delete draft quotation items'
      USING ERRCODE = '42501';
  END IF;

  SELECT q.quotation_status
    INTO v_status
    FROM public.quotations q
   WHERE q.quotation_id = p_quotation_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation (%) not found', p_quotation_id;
  END IF;

  IF v_status IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION 'Quotation items can only be deleted when quotation is DRAFT'
      USING ERRCODE = '42501';
  END IF;

  PERFORM 1
    FROM public.quotation_items qi
   WHERE qi.quotation_item_id = p_quotation_item_id
     AND qi.quotation_id = p_quotation_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation item (%) not found for quotation (%)', p_quotation_item_id, p_quotation_id;
  END IF;

  DELETE FROM public.quotation_items
   WHERE quotation_item_id = p_quotation_item_id
     AND quotation_id = p_quotation_id;
END;
$$;

-- 7. Quotation history actor validation & immutability
CREATE OR REPLACE FUNCTION public.validate_quotation_history_actor()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $$
DECLARE
  v_actor_raw TEXT;
  v_actor_id BIGINT;
  v_is_active BOOLEAN;
  v_role_name VARCHAR(50);
BEGIN
  v_actor_raw := NULLIF(btrim(current_setting('app.current_user_id', true)), '');
  IF v_actor_raw IS NULL OR v_actor_raw !~ '^\d+$' THEN
    RAISE EXCEPTION 'Trusted session actor (app.current_user_id) is required'
      USING ERRCODE = '42501';
  END IF;
  v_actor_id := v_actor_raw::BIGINT;

  IF NEW.changed_by IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'Quotation history actor does not match trusted session actor'
      USING ERRCODE = '42501';
  END IF;

  SELECT u.is_active, r.role_name
    INTO v_is_active, v_role_name
    FROM public.users u
    JOIN public.roles r ON r.role_id = u.role_id
   WHERE u.user_id = v_actor_id;

  IF NOT FOUND OR v_is_active IS NOT TRUE OR v_role_name NOT IN ('OWNER', 'ACCOUNTS') THEN
    RAISE EXCEPTION 'Only active OWNER or ACCOUNTS users may record quotation history'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.action_type IN ('APPROVED', 'REVISION_REQUESTED') AND v_role_name <> 'OWNER' THEN
    RAISE EXCEPTION 'Only an active OWNER may record % quotation history', NEW.action_type
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_quotation_history_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Quotation history records are append-only'
    USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER validate_quotation_history_actor_trigger
  BEFORE INSERT ON public.quotation_history
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_quotation_history_actor();

CREATE TRIGGER prevent_quotation_history_immutable
  BEFORE UPDATE OR DELETE ON public.quotation_history
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_quotation_history_mutation();

CREATE TRIGGER prevent_quotation_history_no_truncate
  BEFORE TRUNCATE ON public.quotation_history
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.prevent_quotation_history_mutation();

-- 8. Transfer SECURITY DEFINER function ownership to signboard_function_owner
GRANT CREATE ON SCHEMA public TO signboard_function_owner;

ALTER FUNCTION public.check_quotation_workflow_transition() OWNER TO signboard_function_owner;
ALTER FUNCTION public.check_quotation_item_write_allowed() OWNER TO signboard_function_owner;
ALTER FUNCTION public.delete_draft_quotation_item(BIGINT, BIGINT) OWNER TO signboard_function_owner;
ALTER FUNCTION public.validate_quotation_history_actor() OWNER TO signboard_function_owner;

REVOKE CREATE ON SCHEMA public FROM signboard_function_owner;

REVOKE ALL ON FUNCTION public.check_quotation_workflow_transition() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.check_quotation_item_write_allowed() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.delete_draft_quotation_item(BIGINT, BIGINT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.validate_quotation_history_actor() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.prevent_quotation_history_mutation() FROM PUBLIC;

COMMIT;
