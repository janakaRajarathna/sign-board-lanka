-- 007_invoice_payment_management.sql
-- Invoice & Payment Management:
--   * Final tax invoice enforcement (accepted quotation, all applicable installations
--     completed & OWNER-verified, issued_at/invoice_status metadata, commercial field
--     immutability, atomic balance sync).
--   * Multiple ADVANCE and FINAL payments with SBL-PAY- numbering, composite
--     (project_id, idempotency_key) UUID idempotency, extended payment methods
--     (CASH, BANK_TRANSFER, CHEQUE, OTHER), post-invoice linkage, and full immutability.
--   * Payment reversal requests (OWNER-only approve/reject, DB-controlled timestamps,
--     finance_audit_history logging) and centralized effective payment calculations.
--   * Installation CANCELLED status and OWNER verification (verified_by, DB-generated
--     verified_at / cancelled_at).
--   * Stage 5 -> Stage 6 30% effective advance gate & OWNER special production approval
--     with strict app.current_user_id validation in change_project_stage().
--   * Project completion gate updated for verified installations & effective payments.
--
-- SAFETY:
--   * Preserves legacy invoice SBL-INV-TEST-002 without fabricating tax/currency/status/issued_at metadata.
--   * Preserves legacy payments without inventing payment numbers, idempotency keys, or
--     attaching legacy pre-invoice ADVANCE payments to invoices (invoice_id remains NULL).
--   * Preserves existing one-invoice-per-project constraint (invoice_project_unique).
--   * Apply as DBA ONLY inside a single transaction (never run as signboard_app).

BEGIN;

-- ============================================================================
-- 0. Migration Preconditions
-- ============================================================================
DO $$
DECLARE
  v_missing_tables TEXT[];
  v_invalid_installations INTEGER;
BEGIN
  SELECT ARRAY_AGG(u.tbl)
    INTO v_missing_tables
    FROM unnest(ARRAY[
      'projects',
      'project_stages',
      'project_status_history',
      'quotations',
      'invoices',
      'payments',
      'installations',
      'users',
      'roles',
      'finance_settings',
      'finance_document_sequences',
      'finance_audit_history'
    ]) AS u(tbl)
   WHERE to_regclass(format('public.%I', u.tbl)) IS NULL;

  IF v_missing_tables IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 007 precondition failed: missing table(s): %',
      array_to_string(v_missing_tables, ', ');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_app') THEN
    RAISE EXCEPTION 'Migration 007 precondition failed: required role signboard_app is missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_function_owner') THEN
    RAISE EXCEPTION 'Migration 007 precondition failed: required role signboard_function_owner is missing';
  END IF;

  IF to_regclass('public.payment_reversals') IS NOT NULL
     OR to_regclass('public.project_production_approvals') IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 007 precondition failed: Migration 007 tables already exist';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND t.relname = 'payments'
       AND c.conname = 'payment_project_id_unique'
       AND c.contype = 'u'
  ) THEN
    RAISE EXCEPTION 'Migration 007 precondition failed: payments(project_id, payment_id) unique constraint is missing';
  END IF;

  SELECT COUNT(*)
    INTO v_invalid_installations
    FROM public.installations
   WHERE installation_status NOT IN ('INCOMPLETE', 'COMPLETED');

  IF v_invalid_installations > 0 THEN
    RAISE EXCEPTION 'Migration 007 precondition failed: % installation(s) have unexpected status',
      v_invalid_installations;
  END IF;
END;
$$;

-- ============================================================================
-- 1. Installations: CANCELLED status & OWNER verification
-- ============================================================================
ALTER TABLE public.installations
  ADD COLUMN IF NOT EXISTS verified_by BIGINT,
  ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_by BIGINT,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancellation_reason TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_by BIGINT;

ALTER TABLE public.installations
  DROP CONSTRAINT IF EXISTS installation_verified_by_fk,
  DROP CONSTRAINT IF EXISTS installation_cancelled_by_fk,
  DROP CONSTRAINT IF EXISTS installation_updated_by_fk,
  DROP CONSTRAINT IF EXISTS installation_status_check,
  DROP CONSTRAINT IF EXISTS installation_completion_check;

ALTER TABLE public.installations
  ADD CONSTRAINT installation_verified_by_fk
    FOREIGN KEY (verified_by) REFERENCES public.users(user_id) ON DELETE RESTRICT,
  ADD CONSTRAINT installation_cancelled_by_fk
    FOREIGN KEY (cancelled_by) REFERENCES public.users(user_id) ON DELETE RESTRICT,
  ADD CONSTRAINT installation_updated_by_fk
    FOREIGN KEY (updated_by) REFERENCES public.users(user_id) ON DELETE RESTRICT,
  ADD CONSTRAINT installation_status_check
    CHECK (installation_status IN ('INCOMPLETE', 'COMPLETED', 'CANCELLED')),
  ADD CONSTRAINT installation_completion_check
    CHECK (
      (
        installation_status = 'INCOMPLETE'
        AND completed_at IS NULL
        AND verified_by IS NULL
        AND verified_at IS NULL
        AND cancelled_by IS NULL
        AND cancelled_at IS NULL
        AND cancellation_reason IS NULL
      )
      OR (
        installation_status = 'COMPLETED'
        AND completed_at IS NOT NULL
        AND cancelled_by IS NULL
        AND cancelled_at IS NULL
        AND cancellation_reason IS NULL
        AND (
          (verified_by IS NULL AND verified_at IS NULL)
          OR (verified_by IS NOT NULL AND verified_at IS NOT NULL)
        )
      )
      OR (
        installation_status = 'CANCELLED'
        AND completed_at IS NULL
        AND verified_by IS NULL
        AND verified_at IS NULL
        AND cancelled_by IS NOT NULL
        AND cancelled_at IS NOT NULL
        AND cancellation_reason IS NOT NULL
        AND length(btrim(cancellation_reason)) > 0
      )
    );

CREATE INDEX IF NOT EXISTS idx_installations_project_status
  ON public.installations (project_id, installation_status, installation_id);

-- ============================================================================
-- 2. Invoices: Tax/currency/issuance metadata (legacy NULLs preserved)
-- ============================================================================
ALTER TABLE public.invoices
  ALTER COLUMN tax_rate TYPE NUMERIC(7,4);

ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS currency_code VARCHAR(3),
  ADD COLUMN IF NOT EXISTS tax_enabled BOOLEAN,
  ADD COLUMN IF NOT EXISTS tax_name VARCHAR(50),
  ADD COLUMN IF NOT EXISTS issued_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS invoice_status VARCHAR(20);

ALTER TABLE public.invoices
  DROP CONSTRAINT IF EXISTS invoice_currency_check,
  DROP CONSTRAINT IF EXISTS invoice_status_check,
  DROP CONSTRAINT IF EXISTS invoice_tax_rate_check;

ALTER TABLE public.invoices
  ADD CONSTRAINT invoice_currency_check
    CHECK (currency_code IS NULL OR currency_code ~ '^[A-Z]{3}$'),
  ADD CONSTRAINT invoice_status_check
    CHECK (invoice_status IS NULL OR invoice_status IN ('ISSUED')),
  ADD CONSTRAINT invoice_tax_rate_check
    CHECK (tax_rate >= 0 AND tax_rate <= 100);

-- Note: invoice_project_unique (UNIQUE (project_id)) and
-- invoices_quotation_unique (UNIQUE (quotation_id)) are preserved untouched.
-- No strict invoice_number CHECK constraint is added so legacy SBL-INV-TEST-002
-- remains intact; new SBL-INV-[0-9]+ numbers are validated in guard_invoice_insert().

-- ============================================================================
-- 3. Payments: Numbering, composite UUID idempotency, currency, and methods
-- ============================================================================
ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS payment_number VARCHAR(50),
  ADD COLUMN IF NOT EXISTS idempotency_key UUID,
  ADD COLUMN IF NOT EXISTS currency_code VARCHAR(3);

ALTER TABLE public.payments
  DROP CONSTRAINT IF EXISTS payment_method_check,
  DROP CONSTRAINT IF EXISTS payments_payment_number_unique,
  DROP CONSTRAINT IF EXISTS payments_idempotency_key_unique,
  DROP CONSTRAINT IF EXISTS payments_project_idempotency_key_unique,
  DROP CONSTRAINT IF EXISTS payments_currency_check;

ALTER TABLE public.payments
  ADD CONSTRAINT payment_method_check
    CHECK (payment_method IN ('CASH', 'BANK_TRANSFER', 'CHEQUE', 'OTHER')),
  ADD CONSTRAINT payments_payment_number_unique
    UNIQUE (payment_number),
  ADD CONSTRAINT payments_project_idempotency_key_unique
    UNIQUE (project_id, idempotency_key),
  ADD CONSTRAINT payments_currency_check
    CHECK (currency_code IS NULL OR currency_code ~ '^[A-Z]{3}$');

CREATE INDEX IF NOT EXISTS idx_payments_project_type
  ON public.payments (project_id, payment_type, payment_id);

-- ============================================================================
-- 4. Payment Reversals Table
-- ============================================================================
CREATE TABLE public.payment_reversals (
  reversal_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payment_id BIGINT NOT NULL,
  project_id BIGINT NOT NULL,
  reversal_status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
  reason TEXT NOT NULL,
  requested_by BIGINT NOT NULL REFERENCES public.users(user_id) ON DELETE RESTRICT,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_by BIGINT REFERENCES public.users(user_id) ON DELETE RESTRICT,
  reviewed_at TIMESTAMPTZ,
  review_notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT payment_reversals_project_payment_fk
    FOREIGN KEY (project_id, payment_id)
    REFERENCES public.payments (project_id, payment_id)
    ON DELETE RESTRICT,
  CONSTRAINT payment_reversals_status_check
    CHECK (reversal_status IN ('PENDING', 'APPROVED', 'REJECTED')),
  CONSTRAINT payment_reversals_reason_check
    CHECK (length(btrim(reason)) > 0),
  CONSTRAINT payment_reversals_review_check
    CHECK (
      (
        reversal_status = 'PENDING'
        AND reviewed_by IS NULL
        AND reviewed_at IS NULL
        AND review_notes IS NULL
      )
      OR (
        reversal_status IN ('APPROVED', 'REJECTED')
        AND reviewed_by IS NOT NULL
        AND reviewed_at IS NOT NULL
      )
    )
);

CREATE UNIQUE INDEX payment_reversals_one_active_or_approved_per_payment_idx
  ON public.payment_reversals (payment_id)
  WHERE reversal_status IN ('PENDING', 'APPROVED');

CREATE INDEX idx_payment_reversals_project_status
  ON public.payment_reversals (project_id, reversal_status, reversal_id DESC);

-- ============================================================================
-- 5. Special Production Approvals Table (Stage 6 < 30% advance override)
-- ============================================================================
CREATE TABLE public.project_production_approvals (
  approval_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES public.projects(project_id) ON DELETE RESTRICT,
  quotation_id BIGINT NOT NULL,
  required_advance_amount NUMERIC(14,2) NOT NULL,
  effective_advance_at_approval NUMERIC(14,2) NOT NULL,
  reason TEXT NOT NULL,
  approved_by BIGINT NOT NULL REFERENCES public.users(user_id) ON DELETE RESTRICT,
  approved_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT project_production_approvals_project_quotation_unique
    UNIQUE (project_id, quotation_id),
  CONSTRAINT project_production_approvals_project_quotation_fk
    FOREIGN KEY (project_id, quotation_id)
    REFERENCES public.quotations (project_id, quotation_id)
    ON DELETE RESTRICT,
  CONSTRAINT project_production_approvals_reason_check
    CHECK (length(btrim(reason)) > 0),
  CONSTRAINT project_production_approvals_amounts_check
    CHECK (required_advance_amount >= 0 AND effective_advance_at_approval >= 0)
);

-- ============================================================================
-- 6. Centralized Effective Payment Calculation & Invoice Balance Reconciliation
-- ============================================================================
-- VOLATILE ensures each call takes a fresh snapshot with the current CommandId,
-- guaranteeing AFTER triggers and multi-statement transactions see all newly
-- inserted payments and newly approved reversals.
CREATE OR REPLACE FUNCTION public.get_project_effective_advance_total(p_project_id BIGINT)
RETURNS NUMERIC(14,2)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT COALESCE(SUM(p.amount), 0)::NUMERIC(14,2)
    FROM public.payments p
   WHERE p.project_id = p_project_id
     AND p.payment_type = 'ADVANCE'
     AND NOT EXISTS (
       SELECT 1
         FROM public.payment_reversals pr
        WHERE pr.payment_id = p.payment_id
          AND pr.reversal_status = 'APPROVED'
     );
$$;

CREATE OR REPLACE FUNCTION public.get_project_effective_paid_total(p_project_id BIGINT)
RETURNS NUMERIC(14,2)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT COALESCE(SUM(p.amount), 0)::NUMERIC(14,2)
    FROM public.payments p
   WHERE p.project_id = p_project_id
     AND NOT EXISTS (
       SELECT 1
         FROM public.payment_reversals pr
        WHERE pr.payment_id = p.payment_id
          AND pr.reversal_status = 'APPROVED'
     );
$$;

CREATE OR REPLACE FUNCTION public.reconcile_invoice_payment_totals(p_project_id BIGINT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_invoice_id BIGINT;
  v_total_amount NUMERIC(14,2);
  v_advance_paid NUMERIC(14,2);
  v_total_paid NUMERIC(14,2);
BEGIN
  SELECT i.invoice_id, i.total_amount
    INTO v_invoice_id, v_total_amount
    FROM public.invoices i
   WHERE i.project_id = p_project_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  v_advance_paid := public.get_project_effective_advance_total(p_project_id);
  v_total_paid := public.get_project_effective_paid_total(p_project_id);

  UPDATE public.invoices
     SET advance_paid = v_advance_paid,
         balance_amount = v_total_amount - v_total_paid
   WHERE invoice_id = v_invoice_id;
END;
$$;

-- ============================================================================
-- 7. Installation Workflow & OWNER Verification Trigger
-- ============================================================================
CREATE OR REPLACE FUNCTION public.guard_installation_write()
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
  v_project_status VARCHAR(20);
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Installation records cannot be deleted'
      USING ERRCODE = '42501';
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

  IF NOT FOUND OR v_is_active IS NOT TRUE
     OR v_role_name NOT IN ('OWNER', 'PROJECT_MANAGER') THEN
    RAISE EXCEPTION 'Only active OWNER or PROJECT_MANAGER users may manage installations'
      USING ERRCODE = '42501';
  END IF;

  SELECT p.project_status
    INTO v_project_status
    FROM public.projects p
   WHERE p.project_id = NEW.project_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project (%) not found', NEW.project_id;
  END IF;

  IF v_project_status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'Cannot modify installations for a % project', v_project_status
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.recorded_by IS DISTINCT FROM v_actor_id THEN
      RAISE EXCEPTION 'Installation recorded_by does not match trusted session actor'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.installation_status IS DISTINCT FROM 'INCOMPLETE' THEN
      RAISE EXCEPTION 'New installations must start in INCOMPLETE status';
    END IF;
    IF NEW.completed_at IS NOT NULL
       OR NEW.verified_by IS NOT NULL OR NEW.verified_at IS NOT NULL
       OR NEW.cancelled_by IS NOT NULL OR NEW.cancelled_at IS NOT NULL
       OR NEW.cancellation_reason IS NOT NULL THEN
      RAISE EXCEPTION 'New INCOMPLETE installations cannot contain completion, verification, or cancellation metadata';
    END IF;
    RETURN NEW;
  END IF;

  -- TG_OP = 'UPDATE'
  IF NEW.installation_id IS DISTINCT FROM OLD.installation_id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.recorded_by IS DISTINCT FROM OLD.recorded_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Installation identity fields cannot be modified';
  END IF;

  IF OLD.installation_status = 'CANCELLED' THEN
    RAISE EXCEPTION 'Cancelled installations are immutable'
      USING ERRCODE = '42501';
  END IF;

  IF OLD.verified_by IS NOT NULL THEN
    RAISE EXCEPTION 'OWNER-verified installations are immutable'
      USING ERRCODE = '42501';
  END IF;

  NEW.updated_by := v_actor_id;
  NEW.updated_at := CURRENT_TIMESTAMP;

  IF OLD.installation_status = 'INCOMPLETE' AND NEW.installation_status = 'INCOMPLETE' THEN
    IF NEW.completed_at IS NOT NULL
       OR NEW.verified_by IS NOT NULL OR NEW.verified_at IS NOT NULL
       OR NEW.cancelled_by IS NOT NULL OR NEW.cancelled_at IS NOT NULL
       OR NEW.cancellation_reason IS NOT NULL THEN
      RAISE EXCEPTION 'INCOMPLETE installations cannot contain completion, verification, or cancellation metadata';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.installation_status = 'INCOMPLETE' AND NEW.installation_status = 'COMPLETED' THEN
    IF NEW.cancelled_by IS NOT NULL OR NEW.cancelled_at IS NOT NULL
       OR NEW.cancellation_reason IS NOT NULL THEN
      RAISE EXCEPTION 'Completed installations cannot contain cancellation metadata';
    END IF;
    NEW.completed_at := CURRENT_TIMESTAMP;
    IF NEW.verified_by IS NOT NULL OR NEW.verified_at IS NOT NULL THEN
      IF v_role_name <> 'OWNER' THEN
        RAISE EXCEPTION 'Only an active OWNER may verify an installation'
          USING ERRCODE = '42501';
      END IF;
      IF NEW.verified_by IS DISTINCT FROM v_actor_id THEN
        RAISE EXCEPTION 'Installation verified_by does not match trusted session actor'
          USING ERRCODE = '42501';
      END IF;
      NEW.verified_at := CURRENT_TIMESTAMP;
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.installation_status = 'INCOMPLETE' AND NEW.installation_status = 'CANCELLED' THEN
    IF NEW.verified_by IS NOT NULL OR NEW.verified_at IS NOT NULL
       OR NEW.completed_at IS NOT NULL THEN
      RAISE EXCEPTION 'Cancelled installations cannot contain completion or verification metadata';
    END IF;
    IF NEW.cancelled_by IS DISTINCT FROM v_actor_id
       OR NEW.cancellation_reason IS NULL OR length(btrim(NEW.cancellation_reason)) = 0 THEN
      RAISE EXCEPTION 'Cancelling an installation requires matching cancelled_by and non-empty cancellation_reason';
    END IF;
    NEW.cancelled_at := CURRENT_TIMESTAMP;
    RETURN NEW;
  END IF;

  IF OLD.installation_status = 'COMPLETED' AND NEW.installation_status = 'COMPLETED' THEN
    IF NEW.installation_date IS DISTINCT FROM OLD.installation_date
       OR NEW.team_details IS DISTINCT FROM OLD.team_details
       OR NEW.completed_at IS DISTINCT FROM OLD.completed_at
       OR NEW.cancelled_by IS NOT NULL
       OR NEW.cancelled_at IS NOT NULL
       OR NEW.cancellation_reason IS NOT NULL THEN
      RAISE EXCEPTION 'Completed installation schedule and completion timestamp cannot be modified';
    END IF;
    IF NEW.verified_by IS NOT NULL OR NEW.verified_at IS NOT NULL THEN
      IF v_role_name <> 'OWNER' THEN
        RAISE EXCEPTION 'Only an active OWNER may verify an installation'
          USING ERRCODE = '42501';
      END IF;
      IF NEW.verified_by IS DISTINCT FROM v_actor_id THEN
        RAISE EXCEPTION 'Installation verified_by does not match trusted session actor'
          USING ERRCODE = '42501';
      END IF;
      NEW.verified_at := CURRENT_TIMESTAMP;
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Invalid installation status transition from % to %',
    OLD.installation_status, NEW.installation_status;
END;
$$;

DROP TRIGGER IF EXISTS guard_installation_write_trigger ON public.installations;
CREATE TRIGGER guard_installation_write_trigger
  BEFORE INSERT OR UPDATE OR DELETE ON public.installations
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_installation_write();

-- ============================================================================
-- 8. Invoice Issuance, Immutability, & Balance Sync Triggers
-- ============================================================================
CREATE OR REPLACE FUNCTION public.guard_invoice_insert()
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
  v_project_status VARCHAR(20);
  v_q RECORD;
  v_completed_count INTEGER;
  v_incomplete_count INTEGER;
  v_unverified_count INTEGER;
  v_effective_advance NUMERIC(14,2);
  v_effective_paid NUMERIC(14,2);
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

  IF NOT FOUND OR v_is_active IS NOT TRUE
     OR v_role_name NOT IN ('OWNER', 'ACCOUNTS') THEN
    RAISE EXCEPTION 'Only active OWNER or ACCOUNTS users may issue invoices'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.issued_by IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'Invoice issued_by does not match trusted session actor'
      USING ERRCODE = '42501';
  END IF;

  -- Project-first locking to serialize invoice/payment operations
  SELECT p.project_status
    INTO v_project_status
    FROM public.projects p
   WHERE p.project_id = NEW.project_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project (%) not found', NEW.project_id;
  END IF;

  IF v_project_status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'Cannot issue invoice for a % project', v_project_status
      USING ERRCODE = '42501';
  END IF;

  IF NEW.invoice_number IS NULL OR NEW.invoice_number !~ '^SBL-INV-[0-9]+$' THEN
    RAISE EXCEPTION 'New invoices require a valid SBL-INV document number';
  END IF;

  -- Validate referenced ACCEPTED quotation & snapshot commercial fields
  SELECT q.quotation_id,
         q.project_id,
         q.quotation_status,
         q.currency_code,
         q.tax_enabled,
         q.tax_name,
         COALESCE(q.tax_rate, 0) AS tax_rate,
         q.subtotal,
         q.tax_amount,
         q.total_amount
    INTO v_q
    FROM public.quotations q
   WHERE q.quotation_id = NEW.quotation_id
     AND q.project_id = NEW.project_id
   FOR UPDATE;

  IF NOT FOUND OR v_q.quotation_status IS DISTINCT FROM 'ACCEPTED' THEN
    RAISE EXCEPTION 'Cannot create invoice: Quotation must be ACCEPTED first.';
  END IF;

  IF NEW.currency_code IS NULL OR NEW.currency_code IS DISTINCT FROM v_q.currency_code THEN
    RAISE EXCEPTION 'Invoice currency_code must match the accepted quotation (%)', v_q.currency_code;
  END IF;

  IF NEW.tax_enabled IS DISTINCT FROM v_q.tax_enabled
     OR NEW.tax_name IS DISTINCT FROM v_q.tax_name
     OR NEW.tax_rate IS DISTINCT FROM v_q.tax_rate
     OR NEW.subtotal IS DISTINCT FROM v_q.subtotal
     OR NEW.tax_amount IS DISTINCT FROM v_q.tax_amount
     OR NEW.total_amount IS DISTINCT FROM v_q.total_amount THEN
    RAISE EXCEPTION 'Invoice commercial and tax snapshot fields must match the accepted quotation';
  END IF;

  -- All applicable (non-cancelled) installations must be COMPLETED and OWNER-verified
  SELECT
    COUNT(*) FILTER (WHERE installation_status = 'COMPLETED'),
    COUNT(*) FILTER (WHERE installation_status = 'INCOMPLETE'),
    COUNT(*) FILTER (WHERE installation_status = 'COMPLETED' AND (verified_by IS NULL OR verified_at IS NULL))
    INTO v_completed_count, v_incomplete_count, v_unverified_count
    FROM public.installations
   WHERE project_id = NEW.project_id;

  IF v_completed_count = 0 OR v_incomplete_count > 0 OR v_unverified_count > 0 THEN
    RAISE EXCEPTION 'Cannot issue final invoice: all applicable installations must be completed and OWNER-verified.';
  END IF;

  -- Atomic balance reconciliation against effective payments (excluding approved reversals)
  v_effective_advance := public.get_project_effective_advance_total(NEW.project_id);
  v_effective_paid := public.get_project_effective_paid_total(NEW.project_id);

  IF v_effective_paid > NEW.total_amount THEN
    RAISE EXCEPTION 'Invoice total cannot be less than effective payments already received.';
  END IF;

  NEW.issued_at := CURRENT_TIMESTAMP;
  NEW.invoice_status := 'ISSUED';
  NEW.advance_paid := v_effective_advance;
  NEW.balance_amount := NEW.total_amount - v_effective_paid;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.guard_invoice_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Invoices cannot be deleted'
      USING ERRCODE = '42501';
  END IF;

  -- Only internal SECURITY DEFINER functions owned by signboard_function_owner
  -- may update invoice balance columns.
  IF current_user IS DISTINCT FROM 'signboard_function_owner' THEN
    RAISE EXCEPTION 'Direct invoice updates are prohibited'
      USING ERRCODE = '42501';
  END IF;

  IF (to_jsonb(NEW) - ARRAY['advance_paid', 'balance_amount'])
     IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['advance_paid', 'balance_amount']) THEN
    RAISE EXCEPTION 'Invoice commercial, status, and identity fields are immutable after issuance'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

-- Replace check_invoice_payment_limit() so it uses centralized effective payments
CREATE OR REPLACE FUNCTION public.check_invoice_payment_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_paid_amount NUMERIC(14,2);
BEGIN
  PERFORM 1
    FROM public.projects
   WHERE project_id = NEW.project_id
   FOR UPDATE;

  v_paid_amount := public.get_project_effective_paid_total(NEW.project_id);

  IF v_paid_amount > NEW.total_amount THEN
    RAISE EXCEPTION 'Invoice total cannot be less than effective payments already received.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_invoice_insert_trigger ON public.invoices;
CREATE TRIGGER guard_invoice_insert_trigger
  BEFORE INSERT ON public.invoices
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_invoice_insert();

DROP TRIGGER IF EXISTS guard_invoice_update_trigger ON public.invoices;
CREATE TRIGGER guard_invoice_update_trigger
  BEFORE UPDATE OR DELETE ON public.invoices
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_invoice_update();

-- ============================================================================
-- 9. Payments: Insertion Guard, Immutability, Limit Check, & Total Sync
-- ============================================================================
CREATE OR REPLACE FUNCTION public.guard_payment_insert()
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
  v_project_status VARCHAR(20);
  v_enabled_methods TEXT[];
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

  IF NOT FOUND OR v_is_active IS NOT TRUE
     OR v_role_name NOT IN ('OWNER', 'ACCOUNTS') THEN
    RAISE EXCEPTION 'Only active OWNER or ACCOUNTS users may record payments'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.received_by IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'Payment received_by does not match trusted session actor'
      USING ERRCODE = '42501';
  END IF;

  -- Project-first locking
  SELECT p.project_status
    INTO v_project_status
    FROM public.projects p
   WHERE p.project_id = NEW.project_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project (%) not found', NEW.project_id;
  END IF;

  IF v_project_status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'Cannot record payments for a % project', v_project_status
      USING ERRCODE = '42501';
  END IF;

  IF NEW.payment_number IS NULL OR NEW.payment_number !~ '^SBL-PAY-[0-9]+$' THEN
    RAISE EXCEPTION 'New payments require a valid SBL-PAY document number';
  END IF;

  IF NEW.idempotency_key IS NULL THEN
    RAISE EXCEPTION 'New payments require a UUID idempotency_key';
  END IF;

  IF NEW.currency_code IS NULL OR NEW.currency_code !~ '^[A-Z]{3}$' THEN
    RAISE EXCEPTION 'New payments require a valid 3-letter currency_code';
  END IF;

  SELECT fs.payment_methods
    INTO v_enabled_methods
    FROM public.finance_settings fs
   WHERE fs.settings_id = 1;

  IF FOUND AND NOT (NEW.payment_method = ANY(v_enabled_methods)) THEN
    RAISE EXCEPTION 'Payment method % is not enabled in Finance Settings', NEW.payment_method;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_payment_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Payment records are immutable and cannot be updated or deleted'
    USING ERRCODE = '42501';
END;
$$;

-- Replace check_payment_limit() to enforce limits against invoice total (post-invoice)
-- or accepted quotation total (pre-invoice) using effective payments, and require
-- post-invoice payments to reference the project's invoice.
CREATE OR REPLACE FUNCTION public.check_payment_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_invoice_id BIGINT;
  v_limit_total NUMERIC(14,2);
  v_limit_currency VARCHAR(3);
  v_effective_paid NUMERIC(14,2);
BEGIN
  -- Lock the project row first to prevent concurrent overpayments
  PERFORM 1
    FROM public.projects
   WHERE project_id = NEW.project_id
   FOR UPDATE;

  SELECT i.invoice_id, i.total_amount, i.currency_code
    INTO v_invoice_id, v_limit_total, v_limit_currency
    FROM public.invoices i
   WHERE i.project_id = NEW.project_id
   FOR UPDATE;

  IF FOUND THEN
    IF NEW.invoice_id IS DISTINCT FROM v_invoice_id THEN
      RAISE EXCEPTION 'New payments after invoice issuance must reference project invoice (%)', v_invoice_id;
    END IF;
    IF v_limit_currency IS NOT NULL AND NEW.currency_code IS DISTINCT FROM v_limit_currency THEN
      RAISE EXCEPTION 'Payment currency_code (%) must match invoice currency (%)',
        NEW.currency_code, v_limit_currency;
    END IF;
  ELSE
    IF NEW.invoice_id IS NOT NULL THEN
      RAISE EXCEPTION 'Cannot attach invoice_id before an invoice exists for this project';
    END IF;

    SELECT q.total_amount, q.currency_code
      INTO v_limit_total, v_limit_currency
      FROM public.quotations q
     WHERE q.project_id = NEW.project_id
       AND q.quotation_status = 'ACCEPTED'
     FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Cannot record payment: project has no ACCEPTED quotation.';
    END IF;

    IF NEW.currency_code IS DISTINCT FROM v_limit_currency THEN
      RAISE EXCEPTION 'Payment currency_code (%) must match accepted quotation currency (%)',
        NEW.currency_code, v_limit_currency;
    END IF;
  END IF;

  v_effective_paid := public.get_project_effective_paid_total(NEW.project_id);

  IF v_effective_paid + NEW.amount > v_limit_total THEN
    RAISE EXCEPTION 'Payment exceeds the allowed total amount (%).', v_limit_total;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_invoice_payment_totals()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_project_id BIGINT;
  v_limit_total NUMERIC(14,2);
  v_effective_paid NUMERIC(14,2);
BEGIN
  v_project_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.project_id ELSE NEW.project_id END;

  -- Re-verify total effective payments in AFTER INSERT so multi-row INSERTs
  -- cannot exceed the invoice total or accepted quotation total.
  IF TG_OP = 'INSERT' THEN
    SELECT i.total_amount
      INTO v_limit_total
      FROM public.invoices i
     WHERE i.project_id = v_project_id;

    IF NOT FOUND THEN
      SELECT q.total_amount
        INTO v_limit_total
        FROM public.quotations q
       WHERE q.project_id = v_project_id
         AND q.quotation_status = 'ACCEPTED';
    END IF;

    IF v_limit_total IS NOT NULL THEN
      v_effective_paid := public.get_project_effective_paid_total(v_project_id);
      IF v_effective_paid > v_limit_total THEN
        RAISE EXCEPTION 'Total effective payments (%) exceed the allowed total amount (%).',
          v_effective_paid, v_limit_total;
      END IF;
    END IF;
  END IF;

  PERFORM public.reconcile_invoice_payment_totals(v_project_id);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS guard_payment_insert_trigger ON public.payments;
CREATE TRIGGER guard_payment_insert_trigger
  BEFORE INSERT ON public.payments
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_payment_insert();

DROP TRIGGER IF EXISTS prevent_payment_mutation_trigger ON public.payments;
CREATE TRIGGER prevent_payment_mutation_trigger
  BEFORE UPDATE OR DELETE ON public.payments
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_payment_mutation();

-- ============================================================================
-- 10. Payment Reversal Workflow, Audit Logging, & Invoice Re-sync Triggers
-- ============================================================================
CREATE OR REPLACE FUNCTION public.guard_payment_reversal_write()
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
  v_project_status VARCHAR(20);
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Payment reversal records cannot be deleted'
      USING ERRCODE = '42501';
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

  IF NOT FOUND OR v_is_active IS NOT TRUE
     OR v_role_name NOT IN ('OWNER', 'ACCOUNTS') THEN
    RAISE EXCEPTION 'Only active OWNER or ACCOUNTS users may access payment reversals'
      USING ERRCODE = '42501';
  END IF;

  -- Project-first locking
  SELECT p.project_status
    INTO v_project_status
    FROM public.projects p
   WHERE p.project_id = NEW.project_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project (%) not found', NEW.project_id;
  END IF;

  IF v_project_status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'Cannot process payment reversals for a % project', v_project_status
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.reversal_status IS DISTINCT FROM 'PENDING' THEN
      RAISE EXCEPTION 'New payment reversal requests must start in PENDING status';
    END IF;
    IF NEW.requested_by IS DISTINCT FROM v_actor_id THEN
      RAISE EXCEPTION 'Reversal requested_by does not match trusted session actor'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.reviewed_by IS NOT NULL OR NEW.reviewed_at IS NOT NULL OR NEW.review_notes IS NOT NULL THEN
      RAISE EXCEPTION 'New PENDING reversal requests cannot contain review metadata';
    END IF;
    NEW.requested_at := CURRENT_TIMESTAMP;
    NEW.created_at := CURRENT_TIMESTAMP;
    RETURN NEW;
  END IF;

  -- TG_OP = 'UPDATE'
  IF OLD.reversal_status IN ('APPROVED', 'REJECTED') THEN
    RAISE EXCEPTION 'Payment reversal in % status is immutable', OLD.reversal_status
      USING ERRCODE = '42501';
  END IF;

  IF NEW.reversal_id IS DISTINCT FROM OLD.reversal_id
     OR NEW.payment_id IS DISTINCT FROM OLD.payment_id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
     OR NEW.requested_at IS DISTINCT FROM OLD.requested_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Payment reversal identity and request fields cannot be modified';
  END IF;

  IF OLD.reversal_status = 'PENDING' AND NEW.reversal_status IN ('APPROVED', 'REJECTED') THEN
    IF v_role_name <> 'OWNER' THEN
      RAISE EXCEPTION 'Only an active OWNER may approve or reject payment reversals'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.reviewed_by IS DISTINCT FROM v_actor_id THEN
      RAISE EXCEPTION 'Reviewing a payment reversal requires matching reviewed_by'
        USING ERRCODE = '42501';
    END IF;
    NEW.reviewed_at := CURRENT_TIMESTAMP;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Invalid payment reversal status transition from % to %',
    OLD.reversal_status, NEW.reversal_status;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_invoice_totals_on_reversal()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.reversal_status = 'APPROVED' THEN
      PERFORM public.reconcile_invoice_payment_totals(NEW.project_id);
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.reversal_status IS DISTINCT FROM 'APPROVED'
       AND NEW.reversal_status = 'APPROVED' THEN
      PERFORM public.reconcile_invoice_payment_totals(NEW.project_id);
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.audit_payment_reversal_event()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.finance_audit_history (
      entity_type,
      entity_id,
      action_type,
      old_values,
      new_values,
      reason,
      changed_by
    )
    VALUES (
      'PAYMENT_REVERSAL',
      NEW.reversal_id::text,
      'REVERSAL_REQUESTED',
      NULL,
      jsonb_build_object(
        'payment_id', NEW.payment_id,
        'project_id', NEW.project_id,
        'reversal_status', NEW.reversal_status,
        'requested_by', NEW.requested_by,
        'requested_at', NEW.requested_at
      ),
      NEW.reason,
      NEW.requested_by
    );
  ELSIF TG_OP = 'UPDATE'
    AND OLD.reversal_status = 'PENDING'
    AND NEW.reversal_status IN ('APPROVED', 'REJECTED') THEN
    INSERT INTO public.finance_audit_history (
      entity_type,
      entity_id,
      action_type,
      old_values,
      new_values,
      reason,
      changed_by
    )
    VALUES (
      'PAYMENT_REVERSAL',
      NEW.reversal_id::text,
      CASE
        WHEN NEW.reversal_status = 'APPROVED' THEN 'REVERSAL_APPROVED'
        ELSE 'REVERSAL_REJECTED'
      END,
      jsonb_build_object('reversal_status', OLD.reversal_status),
      jsonb_build_object(
        'payment_id', NEW.payment_id,
        'project_id', NEW.project_id,
        'reversal_status', NEW.reversal_status,
        'reviewed_by', NEW.reviewed_by,
        'reviewed_at', NEW.reviewed_at,
        'review_notes', NEW.review_notes
      ),
      COALESCE(NULLIF(btrim(NEW.review_notes), ''), NEW.reason),
      NEW.reviewed_by
    );
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS guard_payment_reversal_write_trigger ON public.payment_reversals;
CREATE TRIGGER guard_payment_reversal_write_trigger
  BEFORE INSERT OR UPDATE OR DELETE ON public.payment_reversals
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_payment_reversal_write();

DROP TRIGGER IF EXISTS sync_invoice_totals_on_reversal_trigger ON public.payment_reversals;
CREATE TRIGGER sync_invoice_totals_on_reversal_trigger
  AFTER INSERT OR UPDATE ON public.payment_reversals
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_invoice_totals_on_reversal();

DROP TRIGGER IF EXISTS audit_payment_reversal_event_trigger ON public.payment_reversals;
CREATE TRIGGER audit_payment_reversal_event_trigger
  AFTER INSERT OR UPDATE ON public.payment_reversals
  FOR EACH ROW
  EXECUTE FUNCTION public.audit_payment_reversal_event();

-- ============================================================================
-- 11. Special Production Approval Trigger & Stage 5 -> 6 Gate
-- ============================================================================
CREATE OR REPLACE FUNCTION public.guard_production_approval_write()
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
  v_project_status VARCHAR(20);
  v_quotation_status VARCHAR(20);
  v_quotation_total NUMERIC(14,2);
  v_required_advance NUMERIC(14,2);
  v_effective_advance NUMERIC(14,2);
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    RAISE EXCEPTION 'Special production approval records are append-only'
      USING ERRCODE = '42501';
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

  IF NOT FOUND OR v_is_active IS NOT TRUE OR v_role_name <> 'OWNER' THEN
    RAISE EXCEPTION 'Only an active OWNER may grant a special production approval'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.approved_by IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'Production approval approved_by does not match trusted session actor'
      USING ERRCODE = '42501';
  END IF;

  SELECT p.project_status
    INTO v_project_status
    FROM public.projects p
   WHERE p.project_id = NEW.project_id
   FOR UPDATE;

  IF NOT FOUND OR v_project_status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'Active project (%) not found', NEW.project_id;
  END IF;

  SELECT q.quotation_status, q.total_amount
    INTO v_quotation_status, v_quotation_total
    FROM public.quotations q
   WHERE q.quotation_id = NEW.quotation_id
     AND q.project_id = NEW.project_id
   FOR UPDATE;

  IF NOT FOUND OR v_quotation_status IS DISTINCT FROM 'ACCEPTED' THEN
    RAISE EXCEPTION 'Special production approval requires an ACCEPTED quotation';
  END IF;

  v_required_advance := ROUND(v_quotation_total * 0.30, 2);
  v_effective_advance := public.get_project_effective_advance_total(NEW.project_id);

  IF v_effective_advance >= v_required_advance THEN
    RAISE EXCEPTION 'Special production approval is not required when effective advance (%) meets 30%% (%)',
      v_effective_advance, v_required_advance;
  END IF;

  NEW.required_advance_amount := v_required_advance;
  NEW.effective_advance_at_approval := v_effective_advance;
  NEW.approved_at := CURRENT_TIMESTAMP;
  NEW.created_at := CURRENT_TIMESTAMP;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_production_approval_write_trigger ON public.project_production_approvals;
CREATE TRIGGER guard_production_approval_write_trigger
  BEFORE INSERT OR UPDATE OR DELETE ON public.project_production_approvals
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_production_approval_write();

CREATE OR REPLACE FUNCTION public.audit_production_approval_event()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  INSERT INTO public.finance_audit_history (
    entity_type,
    entity_id,
    action_type,
    old_values,
    new_values,
    reason,
    changed_by
  )
  VALUES (
    'PRODUCTION_APPROVAL',
    NEW.approval_id::text,
    'SPECIAL_PRODUCTION_APPROVED',
    NULL,
    jsonb_build_object(
      'project_id', NEW.project_id,
      'quotation_id', NEW.quotation_id,
      'required_advance_amount', NEW.required_advance_amount,
      'effective_advance_at_approval', NEW.effective_advance_at_approval,
      'approved_by', NEW.approved_by,
      'approved_at', NEW.approved_at
    ),
    NEW.reason,
    NEW.approved_by
  );

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS audit_production_approval_event_trigger ON public.project_production_approvals;
CREATE TRIGGER audit_production_approval_event_trigger
  AFTER INSERT ON public.project_production_approvals
  FOR EACH ROW
  EXECUTE FUNCTION public.audit_production_approval_event();

-- Update change_project_stage() to require a valid app.current_user_id matching p_user_id,
-- and enforce the 30% effective advance gate (or OWNER special production approval)
-- when transitioning into Stage 6 (Production) or beyond from before Stage 6,
-- including during manual stage overrides, while preserving all existing role checks.
CREATE OR REPLACE FUNCTION public.change_project_stage(
  p_project_id bigint,
  p_user_id bigint,
  p_new_stage_id bigint,
  p_is_manual_change boolean,
  p_reason text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_old_stage_id BIGINT;
  v_old_stage_order INTEGER;
  v_new_stage_order INTEGER;
  v_role_name VARCHAR(50);
  v_is_active BOOLEAN;
  v_session_actor_raw TEXT;
  v_history_id BIGINT;
  v_change_type VARCHAR(20);
  v_quotation_id BIGINT;
  v_quotation_total NUMERIC(14,2);
  v_required_advance NUMERIC(14,2);
  v_effective_advance NUMERIC(14,2);
  v_has_special_approval BOOLEAN;
BEGIN
  v_session_actor_raw := NULLIF(btrim(current_setting('app.current_user_id', true)), '');
  IF v_session_actor_raw IS NULL
     OR v_session_actor_raw !~ '^\d+$'
     OR v_session_actor_raw::BIGINT IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'Trusted session actor (app.current_user_id) is required and must match p_user_id'
      USING ERRCODE = '42501';
  END IF;

  SELECT current_stage_id
    INTO v_old_stage_id
    FROM public.projects
   WHERE project_id = p_project_id
     AND project_status = 'ACTIVE'
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Active project not found.';
  END IF;

  SELECT u.is_active, r.role_name
    INTO v_is_active, v_role_name
    FROM public.users u
    JOIN public.roles r ON r.role_id = u.role_id
   WHERE u.user_id = p_user_id;

  IF NOT FOUND OR v_is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'Invalid or inactive user.'
      USING ERRCODE = '42501';
  END IF;

  SELECT stage_order
    INTO v_old_stage_order
    FROM public.project_stages
   WHERE stage_id = v_old_stage_id
     AND is_active = TRUE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Current project stage is invalid.';
  END IF;

  SELECT stage_order
    INTO v_new_stage_order
    FROM public.project_stages
   WHERE stage_id = p_new_stage_id
     AND is_active = TRUE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'New project stage is invalid.';
  END IF;

  IF v_old_stage_id = p_new_stage_id THEN
    RAISE EXCEPTION 'Project is already in this stage.';
  END IF;

  IF p_is_manual_change THEN
    IF v_role_name <> 'OWNER' THEN
      RAISE EXCEPTION 'Only an OWNER can perform manual stage changes.';
    END IF;

    IF p_reason IS NULL OR TRIM(p_reason) = '' THEN
      RAISE EXCEPTION 'A reason is required.';
    END IF;

    v_change_type := 'MANUAL_STAGE_CHANGE';
  ELSE
    IF v_new_stage_order <> v_old_stage_order + 1 THEN
      RAISE EXCEPTION 'Normal stage changes must move to the next stage.';
    END IF;

    IF v_role_name = 'PROJECT_MANAGER'
       AND p_new_stage_id NOT IN (2, 3, 6, 7) THEN
      RAISE EXCEPTION 'PROJECT_MANAGER is not authorized for this stage.';
    ELSIF v_role_name = 'ACCOUNTS'
       AND p_new_stage_id NOT IN (4, 5, 8) THEN
      RAISE EXCEPTION 'ACCOUNTS is not authorized for this stage.';
    ELSIF v_role_name NOT IN ('OWNER', 'PROJECT_MANAGER', 'ACCOUNTS') THEN
      RAISE EXCEPTION 'Unauthorized user role.';
    END IF;

    v_change_type := 'STAGE_CHANGE';
  END IF;

  -- Enforce 30% effective advance gate (or OWNER special production approval)
  -- when transitioning into Stage 6 (Production) or beyond from before Stage 6.
  IF v_old_stage_order < 6 AND v_new_stage_order >= 6 THEN
    SELECT q.quotation_id, q.total_amount
      INTO v_quotation_id, v_quotation_total
      FROM public.quotations q
     WHERE q.project_id = p_project_id
       AND q.quotation_status = 'ACCEPTED'
     FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Cannot advance to production: project has no ACCEPTED quotation.';
    END IF;

    v_required_advance := ROUND(v_quotation_total * 0.30, 2);
    v_effective_advance := public.get_project_effective_advance_total(p_project_id);

    IF v_effective_advance < v_required_advance THEN
      SELECT EXISTS (
        SELECT 1
          FROM public.project_production_approvals ppa
         WHERE ppa.project_id = p_project_id
           AND ppa.quotation_id = v_quotation_id
      )
      INTO v_has_special_approval;

      IF NOT v_has_special_approval THEN
        RAISE EXCEPTION 'Cannot advance to Stage 6 (Production): effective advance payments (%) are below 30%% (%) of the accepted quotation total, and no OWNER special production approval exists.',
          v_effective_advance, v_required_advance;
      END IF;
    END IF;
  END IF;

  INSERT INTO public.project_status_history (
    project_id,
    old_stage_id,
    new_stage_id,
    change_type,
    changed_by,
    is_manual_change,
    change_reason
  )
  VALUES (
    p_project_id,
    v_old_stage_id,
    p_new_stage_id,
    v_change_type,
    p_user_id,
    p_is_manual_change,
    p_reason
  )
  RETURNING history_id INTO v_history_id;

  PERFORM set_config('app.stage_history_id', v_history_id::TEXT, TRUE);

  UPDATE public.projects
     SET current_stage_id = p_new_stage_id,
         updated_at = CURRENT_TIMESTAMP
   WHERE project_id = p_project_id;
END;
$$;

-- ============================================================================
-- 12. Project Completion Gate & Status Transition Hardening
-- ============================================================================
-- Harden change_project_status() to require a valid app.current_user_id matching
-- p_user_id (preventing p_user_id spoofing), while preserving all existing
-- locking, role, transition, history, and status_history_id behavior.
CREATE OR REPLACE FUNCTION public.change_project_status(
  p_project_id bigint,
  p_user_id bigint,
  p_new_status character varying,
  p_reason text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_session_actor_raw TEXT;
  v_session_actor_id BIGINT;
  v_old_status VARCHAR(20);
  v_role_name VARCHAR(50);
  v_is_active BOOLEAN;
  v_change_type VARCHAR(20);
  v_history_id BIGINT;
BEGIN
  v_session_actor_raw := NULLIF(btrim(current_setting('app.current_user_id', true)), '');
  IF v_session_actor_raw IS NULL
     OR v_session_actor_raw !~ '^[1-9][0-9]*$'
     OR length(v_session_actor_raw) > 19
     OR v_session_actor_raw::NUMERIC > 9223372036854775807 THEN
    RAISE EXCEPTION 'Trusted session actor (app.current_user_id) is required and must be a valid positive BIGINT'
      USING ERRCODE = '42501';
  END IF;

  v_session_actor_id := v_session_actor_raw::BIGINT;
  IF v_session_actor_id IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'Trusted session actor (app.current_user_id) must match p_user_id'
      USING ERRCODE = '42501';
  END IF;

  SELECT project_status
    INTO v_old_status
    FROM public.projects
   WHERE project_id = p_project_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project not found.';
  END IF;

  SELECT u.is_active, r.role_name
    INTO v_is_active, v_role_name
    FROM public.users u
    JOIN public.roles r ON r.role_id = u.role_id
   WHERE u.user_id = p_user_id;

  IF NOT FOUND OR v_is_active = FALSE THEN
    RAISE EXCEPTION 'Invalid or inactive user.'
      USING ERRCODE = '42501';
  END IF;

  IF v_old_status = 'ACTIVE'
     AND p_new_status = 'CANCELLED' THEN
    v_change_type := 'PROJECT_CANCELLED';
  ELSIF v_old_status = 'CANCELLED'
     AND p_new_status = 'ACTIVE' THEN
    v_change_type := 'PROJECT_REACTIVATED';
  ELSIF v_old_status = 'ACTIVE'
     AND p_new_status = 'COMPLETED' THEN
    v_change_type := 'PROJECT_COMPLETED';
  ELSE
    RAISE EXCEPTION 'This project status transition is not allowed.';
  END IF;

  IF v_change_type IN (
    'PROJECT_CANCELLED',
    'PROJECT_REACTIVATED',
    'PROJECT_COMPLETED'
  ) THEN
    IF v_role_name <> 'OWNER' THEN
      RAISE EXCEPTION 'Only an OWNER can change this project status.';
    END IF;
  END IF;

  IF v_change_type IN (
    'PROJECT_CANCELLED',
    'PROJECT_REACTIVATED'
  ) THEN
    IF p_reason IS NULL OR TRIM(p_reason) = '' THEN
      RAISE EXCEPTION 'A reason is required.';
    END IF;
  END IF;

  INSERT INTO public.project_status_history (
    project_id,
    old_stage_id,
    new_stage_id,
    old_project_status,
    new_project_status,
    change_type,
    changed_by,
    is_manual_change,
    change_reason
  )
  VALUES (
    p_project_id,
    NULL,
    NULL,
    v_old_status,
    p_new_status,
    v_change_type,
    p_user_id,
    FALSE,
    p_reason
  )
  RETURNING history_id INTO v_history_id;

  PERFORM set_config('app.status_history_id', v_history_id::TEXT, TRUE);

  UPDATE public.projects
     SET project_status = p_new_status,
         updated_at = CURRENT_TIMESTAMP,
         completed_at = CASE
           WHEN p_new_status = 'COMPLETED'
           THEN CURRENT_TIMESTAMP
           ELSE completed_at
         END
   WHERE project_id = p_project_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.check_project_completion()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_total_amount NUMERIC(14,2);
  v_paid_amount NUMERIC(14,2);
  v_completed_count INTEGER;
  v_incomplete_count INTEGER;
  v_unverified_count INTEGER;
BEGIN
  IF NEW.project_status = 'COMPLETED'
     AND OLD.project_status IS DISTINCT FROM 'COMPLETED' THEN

    SELECT total_amount
      INTO v_total_amount
      FROM public.invoices
     WHERE project_id = NEW.project_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Project cannot be completed: Invoice not found.';
    END IF;

    SELECT
      COUNT(*) FILTER (WHERE installation_status = 'COMPLETED'),
      COUNT(*) FILTER (WHERE installation_status = 'INCOMPLETE'),
      COUNT(*) FILTER (WHERE installation_status = 'COMPLETED' AND (verified_by IS NULL OR verified_at IS NULL))
      INTO v_completed_count, v_incomplete_count, v_unverified_count
      FROM public.installations
     WHERE project_id = NEW.project_id;

    IF v_completed_count = 0 OR v_incomplete_count > 0 OR v_unverified_count > 0 THEN
      RAISE EXCEPTION 'Project cannot be completed: All applicable installations must be completed and OWNER-verified.';
    END IF;

    v_paid_amount := public.get_project_effective_paid_total(NEW.project_id);

    IF v_paid_amount < v_total_amount THEN
      RAISE EXCEPTION 'Project cannot be completed: Full payment has not been received.';
    END IF;

    IF v_paid_amount > v_total_amount THEN
      RAISE EXCEPTION 'Project cannot be completed: Effective payments exceed invoice total.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS project_completion_trigger
ON public.projects;

DROP TRIGGER IF EXISTS check_project_completion_trigger
ON public.projects;

CREATE TRIGGER check_project_completion_trigger
BEFORE UPDATE OF project_status ON public.projects
FOR EACH ROW
EXECUTE FUNCTION public.check_project_completion();

-- ============================================================================
-- 13. Function Ownership & PUBLIC Execute Revocation
-- ============================================================================
GRANT CREATE ON SCHEMA public TO signboard_function_owner;

ALTER FUNCTION public.get_project_effective_advance_total(BIGINT) OWNER TO signboard_function_owner;
ALTER FUNCTION public.get_project_effective_paid_total(BIGINT) OWNER TO signboard_function_owner;
ALTER FUNCTION public.reconcile_invoice_payment_totals(BIGINT) OWNER TO signboard_function_owner;
ALTER FUNCTION public.guard_installation_write() OWNER TO signboard_function_owner;
ALTER FUNCTION public.guard_invoice_insert() OWNER TO signboard_function_owner;
ALTER FUNCTION public.guard_invoice_update() OWNER TO signboard_function_owner;
ALTER FUNCTION public.check_invoice_payment_limit() OWNER TO signboard_function_owner;
ALTER FUNCTION public.guard_payment_insert() OWNER TO signboard_function_owner;
ALTER FUNCTION public.prevent_payment_mutation() OWNER TO signboard_function_owner;
ALTER FUNCTION public.check_payment_limit() OWNER TO signboard_function_owner;
ALTER FUNCTION public.sync_invoice_payment_totals() OWNER TO signboard_function_owner;
ALTER FUNCTION public.guard_payment_reversal_write() OWNER TO signboard_function_owner;
ALTER FUNCTION public.sync_invoice_totals_on_reversal() OWNER TO signboard_function_owner;
ALTER FUNCTION public.audit_payment_reversal_event() OWNER TO signboard_function_owner;
ALTER FUNCTION public.guard_production_approval_write() OWNER TO signboard_function_owner;
ALTER FUNCTION public.audit_production_approval_event() OWNER TO signboard_function_owner;
ALTER FUNCTION public.change_project_stage(BIGINT, BIGINT, BIGINT, BOOLEAN, TEXT) OWNER TO signboard_function_owner;
ALTER FUNCTION public.change_project_status(BIGINT, BIGINT, VARCHAR, TEXT) OWNER TO signboard_function_owner;
ALTER FUNCTION public.check_project_completion() OWNER TO signboard_function_owner;

REVOKE CREATE ON SCHEMA public FROM signboard_function_owner;

REVOKE ALL ON FUNCTION public.get_project_effective_advance_total(BIGINT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_project_effective_paid_total(BIGINT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reconcile_invoice_payment_totals(BIGINT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.guard_installation_write() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.guard_invoice_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.guard_invoice_update() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.check_invoice_payment_limit() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.guard_payment_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.prevent_payment_mutation() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.check_payment_limit() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sync_invoice_payment_totals() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.guard_payment_reversal_write() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sync_invoice_totals_on_reversal() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.audit_payment_reversal_event() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.guard_production_approval_write() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.audit_production_approval_event() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.change_project_stage(BIGINT, BIGINT, BIGINT, BOOLEAN, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.change_project_status(BIGINT, BIGINT, VARCHAR, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.check_project_completion() FROM PUBLIC;

COMMIT;
