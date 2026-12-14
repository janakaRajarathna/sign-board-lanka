-- 006_customer_decision_metadata.sql
-- Adds customer decision metadata columns, constraints, and workflow trigger
-- enforcement to public.quotations for SENT -> ACCEPTED and SENT -> REJECTED.
--
-- SAFETY:
--   * Preserves all existing historical quotations (including ACCEPTED/REJECTED
--     rows without customer decision metadata) using NOT VALID constraints.
--   * Preserves Owner revision workflow (PENDING -> REJECTED with revision_reason).
--   * Safe to re-run (idempotent ADD COLUMN IF NOT EXISTS / DROP CONSTRAINT IF EXISTS).
--
-- Apply as DBA ONLY after explicit approval (never run as signboard_app).

BEGIN;

-- 0. Preconditions
DO $$
BEGIN
  IF to_regclass('public.quotations') IS NULL
     OR to_regclass('public.users') IS NULL
     OR to_regclass('public.roles') IS NULL THEN
    RAISE EXCEPTION 'Migration 006 precondition failed: required tables are missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_function_owner') THEN
    RAISE EXCEPTION 'Migration 006 precondition failed: role signboard_function_owner is missing';
  END IF;
END;
$$;

-- 1. Add customer decision metadata columns to public.quotations
ALTER TABLE public.quotations
  ADD COLUMN IF NOT EXISTS customer_decision_source VARCHAR(20),
  ADD COLUMN IF NOT EXISTS customer_decision_received_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS customer_decision_recorded_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS customer_decision_recorded_by BIGINT,
  ADD COLUMN IF NOT EXISTS customer_decision_notes TEXT;

-- 2. Constraints (idempotent; NOT VALID on metadata check to preserve historical rows)
ALTER TABLE public.quotations
  DROP CONSTRAINT IF EXISTS quotation_customer_decision_recorded_by_fk,
  DROP CONSTRAINT IF EXISTS quotation_customer_decision_source_check,
  DROP CONSTRAINT IF EXISTS quotation_customer_decision_notes_check,
  DROP CONSTRAINT IF EXISTS quotation_customer_decision_metadata_check;

ALTER TABLE public.quotations
  ADD CONSTRAINT quotation_customer_decision_recorded_by_fk
    FOREIGN KEY (customer_decision_recorded_by) REFERENCES public.users(user_id) ON DELETE RESTRICT,
  ADD CONSTRAINT quotation_customer_decision_source_check
    CHECK (
      customer_decision_source IS NULL
      OR customer_decision_source IN ('EMAIL', 'PHONE', 'IN_PERSON', 'OTHER')
    ),
  ADD CONSTRAINT quotation_customer_decision_notes_check
    CHECK (
      customer_decision_notes IS NULL
      OR length(customer_decision_notes) <= 2000
    ),
  ADD CONSTRAINT quotation_customer_decision_metadata_check
    CHECK (
      (
        quotation_status IN ('DRAFT', 'PENDING', 'APPROVED', 'SENT')
        AND customer_decision_source IS NULL
        AND customer_decision_received_at IS NULL
        AND customer_decision_recorded_at IS NULL
        AND customer_decision_recorded_by IS NULL
        AND customer_decision_notes IS NULL
      )
      OR (
        quotation_status = 'ACCEPTED'
        AND customer_rejected_by IS NULL
        AND customer_rejected_at IS NULL
        AND customer_rejection_reason IS NULL
        AND (
          (
            customer_decision_source IS NULL
            AND customer_decision_received_at IS NULL
            AND customer_decision_recorded_at IS NULL
            AND customer_decision_recorded_by IS NULL
            AND customer_decision_notes IS NULL
          )
          OR (
            customer_decision_source IN ('EMAIL', 'PHONE', 'IN_PERSON', 'OTHER')
            AND customer_decision_received_at IS NOT NULL
            AND customer_decision_recorded_at IS NOT NULL
            AND customer_decision_recorded_by IS NOT NULL
          )
        )
      )
      OR (
        quotation_status = 'REJECTED'
        AND sent_at IS NULL
        AND customer_decision_source IS NULL
        AND customer_decision_received_at IS NULL
        AND customer_decision_recorded_at IS NULL
        AND customer_decision_recorded_by IS NULL
        AND customer_decision_notes IS NULL
      )
      OR (
        quotation_status = 'REJECTED'
        AND sent_at IS NOT NULL
        AND (
          (
            customer_decision_source IS NULL
            AND customer_decision_received_at IS NULL
            AND customer_decision_recorded_at IS NULL
            AND customer_decision_recorded_by IS NULL
            AND customer_decision_notes IS NULL
          )
          OR (
            customer_decision_source IN ('EMAIL', 'PHONE', 'IN_PERSON', 'OTHER')
            AND customer_decision_received_at IS NOT NULL
            AND customer_decision_recorded_at IS NOT NULL
            AND customer_decision_recorded_by IS NOT NULL
            AND customer_rejection_reason IS NOT NULL
            AND length(btrim(customer_rejection_reason)) > 0
          )
        )
      )
    ) NOT VALID;

-- 3. Replace workflow transition guard to enforce customer decision metadata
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
       OR NEW.customer_rejection_reason IS NOT NULL
       OR NEW.customer_decision_source IS NOT NULL
       OR NEW.customer_decision_received_at IS NOT NULL
       OR NEW.customer_decision_recorded_at IS NOT NULL
       OR NEW.customer_decision_recorded_by IS NOT NULL
       OR NEW.customer_decision_notes IS NOT NULL THEN
      RAISE EXCEPTION 'New DRAFT quotations cannot contain submission, approval, sent, rejection, or customer decision metadata';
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
       OR NEW.customer_rejection_reason IS NOT NULL
       OR NEW.customer_decision_source IS NOT NULL
       OR NEW.customer_decision_received_at IS NOT NULL
       OR NEW.customer_decision_recorded_at IS NOT NULL
       OR NEW.customer_decision_recorded_by IS NOT NULL
       OR NEW.customer_decision_notes IS NOT NULL THEN
      RAISE EXCEPTION 'DRAFT quotations cannot contain workflow transition or customer decision metadata';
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

  -- DRAFT -> PENDING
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
       OR NEW.customer_rejection_reason IS DISTINCT FROM OLD.customer_rejection_reason
       OR NEW.customer_decision_source IS NOT NULL
       OR NEW.customer_decision_received_at IS NOT NULL
       OR NEW.customer_decision_recorded_at IS NOT NULL
       OR NEW.customer_decision_recorded_by IS NOT NULL
       OR NEW.customer_decision_notes IS NOT NULL THEN
      RAISE EXCEPTION 'Unrelated workflow or customer decision metadata cannot be modified during submission';
    END IF;
    RETURN NEW;
  END IF;

  -- PENDING -> APPROVED (OWNER only)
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
       OR NEW.customer_rejection_reason IS DISTINCT FROM OLD.customer_rejection_reason
       OR NEW.customer_decision_source IS NOT NULL
       OR NEW.customer_decision_received_at IS NOT NULL
       OR NEW.customer_decision_recorded_at IS NOT NULL
       OR NEW.customer_decision_recorded_by IS NOT NULL
       OR NEW.customer_decision_notes IS NOT NULL THEN
      RAISE EXCEPTION 'Unrelated workflow or customer decision metadata cannot be modified during approval';
    END IF;
    RETURN NEW;
  END IF;

  -- PENDING -> REJECTED (OWNER revision request)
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
       OR NEW.customer_rejection_reason IS DISTINCT FROM OLD.customer_rejection_reason
       OR NEW.customer_decision_source IS NOT NULL
       OR NEW.customer_decision_received_at IS NOT NULL
       OR NEW.customer_decision_recorded_at IS NOT NULL
       OR NEW.customer_decision_recorded_by IS NOT NULL
       OR NEW.customer_decision_notes IS NOT NULL THEN
      RAISE EXCEPTION 'Unrelated workflow or customer decision metadata cannot be modified during revision request';
    END IF;
    RETURN NEW;
  END IF;

  -- APPROVED -> SENT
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
       OR NEW.customer_rejection_reason IS DISTINCT FROM OLD.customer_rejection_reason
       OR NEW.customer_decision_source IS NOT NULL
       OR NEW.customer_decision_received_at IS NOT NULL
       OR NEW.customer_decision_recorded_at IS NOT NULL
       OR NEW.customer_decision_recorded_by IS NOT NULL
       OR NEW.customer_decision_notes IS NOT NULL THEN
      RAISE EXCEPTION 'Unrelated workflow or customer decision metadata cannot be modified when marking SENT';
    END IF;
    RETURN NEW;
  END IF;

  -- SENT -> ACCEPTED (Customer acceptance with decision metadata)
  IF OLD.quotation_status = 'SENT' AND NEW.quotation_status = 'ACCEPTED' THEN
    IF NEW.accepted_at IS NULL THEN
      RAISE EXCEPTION 'Accepting a quotation requires accepted_at';
    END IF;
    IF NEW.customer_decision_source IS NULL
       OR NEW.customer_decision_source NOT IN ('EMAIL', 'PHONE', 'IN_PERSON', 'OTHER') THEN
      RAISE EXCEPTION 'Accepting a quotation requires a valid customer_decision_source';
    END IF;
    IF NEW.customer_decision_received_at IS NULL THEN
      RAISE EXCEPTION 'Accepting a quotation requires customer_decision_received_at';
    END IF;
    IF NEW.customer_decision_recorded_at IS NULL THEN
      RAISE EXCEPTION 'Accepting a quotation requires customer_decision_recorded_at';
    END IF;
    IF NEW.customer_decision_recorded_by IS DISTINCT FROM v_actor_id THEN
      RAISE EXCEPTION 'Customer decision recorder does not match trusted session actor'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.customer_decision_notes IS NOT NULL AND length(NEW.customer_decision_notes) > 2000 THEN
      RAISE EXCEPTION 'Customer decision notes cannot exceed 2000 characters';
    END IF;
    IF NEW.submitted_by IS DISTINCT FROM OLD.submitted_by OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at
       OR NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
       OR NEW.rejected_by IS DISTINCT FROM OLD.rejected_by OR NEW.rejected_at IS DISTINCT FROM OLD.rejected_at
       OR NEW.revision_reason IS DISTINCT FROM OLD.revision_reason
       OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
       OR NEW.customer_rejected_by IS NOT NULL
       OR NEW.customer_rejected_at IS NOT NULL
       OR NEW.customer_rejection_reason IS NOT NULL THEN
      RAISE EXCEPTION 'Unrelated workflow or customer rejection metadata cannot be modified during acceptance';
    END IF;
    RETURN NEW;
  END IF;

  -- SENT -> REJECTED (Customer rejection with decision metadata and mandatory reason)
  IF OLD.quotation_status = 'SENT' AND NEW.quotation_status = 'REJECTED' THEN
    IF NEW.customer_rejected_by IS DISTINCT FROM v_actor_id OR NEW.customer_rejected_at IS NULL THEN
      RAISE EXCEPTION 'Recording customer rejection requires matching customer_rejected_by and customer_rejected_at'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.customer_rejection_reason IS NULL OR length(btrim(NEW.customer_rejection_reason)) = 0 THEN
      RAISE EXCEPTION 'Recording customer rejection requires a non-empty customer_rejection_reason';
    END IF;
    IF NEW.customer_decision_source IS NULL
       OR NEW.customer_decision_source NOT IN ('EMAIL', 'PHONE', 'IN_PERSON', 'OTHER') THEN
      RAISE EXCEPTION 'Recording customer rejection requires a valid customer_decision_source';
    END IF;
    IF NEW.customer_decision_received_at IS NULL THEN
      RAISE EXCEPTION 'Recording customer rejection requires customer_decision_received_at';
    END IF;
    IF NEW.customer_decision_recorded_at IS NULL THEN
      RAISE EXCEPTION 'Recording customer rejection requires customer_decision_recorded_at';
    END IF;
    IF NEW.customer_decision_recorded_by IS DISTINCT FROM v_actor_id THEN
      RAISE EXCEPTION 'Customer decision recorder does not match trusted session actor'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.customer_decision_notes IS NOT NULL AND length(NEW.customer_decision_notes) > 2000 THEN
      RAISE EXCEPTION 'Customer decision notes cannot exceed 2000 characters';
    END IF;
    IF NEW.submitted_by IS DISTINCT FROM OLD.submitted_by OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at
       OR NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
       OR NEW.rejected_by IS DISTINCT FROM OLD.rejected_by OR NEW.rejected_at IS DISTINCT FROM OLD.rejected_at
       OR NEW.revision_reason IS DISTINCT FROM OLD.revision_reason
       OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
       OR NEW.accepted_at IS NOT NULL THEN
      RAISE EXCEPTION 'Unrelated workflow or acceptance metadata cannot be modified during customer rejection';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Invalid quotation status transition from % to %', OLD.quotation_status, NEW.quotation_status;
END;
$$;

-- 4. Preserve SECURITY DEFINER ownership and restricted execute privileges
GRANT CREATE ON SCHEMA public TO signboard_function_owner;
ALTER FUNCTION public.check_quotation_workflow_transition() OWNER TO signboard_function_owner;
REVOKE CREATE ON SCHEMA public FROM signboard_function_owner;
REVOKE ALL ON FUNCTION public.check_quotation_workflow_transition() FROM PUBLIC;

COMMIT;
