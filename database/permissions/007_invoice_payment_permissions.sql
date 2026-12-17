-- 007_invoice_payment_permissions.sql
-- Least-privilege permissions for Invoice & Payment Management (Migration 007).
-- Run after 007_invoice_payment_management.sql as a database administrator.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.invoices') IS NULL
     OR to_regclass('public.payments') IS NULL
     OR to_regclass('public.payment_reversals') IS NULL
     OR to_regclass('public.installations') IS NULL
     OR to_regclass('public.project_production_approvals') IS NULL THEN
    RAISE EXCEPTION 'Migration 007 tables are missing; run 007_invoice_payment_management.sql first';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_app') THEN
    RAISE EXCEPTION 'Required role signboard_app is missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_function_owner') THEN
    RAISE EXCEPTION 'Required role signboard_function_owner is missing';
  END IF;
END;
$$;

REVOKE ALL ON TABLE
  public.payment_reversals,
  public.project_production_approvals
FROM PUBLIC;

-- Application access: invoices (insert-only; balance updates occur exclusively via SECURITY DEFINER sync)
GRANT SELECT, INSERT ON TABLE public.invoices TO signboard_app;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.invoices FROM signboard_app;
REVOKE UPDATE (
  invoice_id, project_id, quotation_id, invoice_number, invoice_date,
  subtotal, tax_rate, tax_amount, total_amount, advance_paid, balance_amount,
  issued_by, created_at, currency_code, tax_enabled, tax_name, issued_at, invoice_status
) ON TABLE public.invoices FROM PUBLIC, signboard_app;
GRANT USAGE, SELECT ON SEQUENCE public.invoices_invoice_id_seq TO signboard_app;

-- Application access: payments (append-only; original payments are immutable)
GRANT SELECT, INSERT ON TABLE public.payments TO signboard_app;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.payments FROM signboard_app;
REVOKE UPDATE (
  payment_id, project_id, invoice_id, payment_type, amount, payment_method,
  payment_date, reference_number, received_by, payment_notes, created_at,
  payment_number, idempotency_key, currency_code
) ON TABLE public.payments FROM PUBLIC, signboard_app;
GRANT USAGE, SELECT ON SEQUENCE public.payments_payment_id_seq TO signboard_app;

-- Application access: payment_reversals (request + OWNER approve/reject)
GRANT SELECT, INSERT, UPDATE ON TABLE public.payment_reversals TO signboard_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.payment_reversals FROM signboard_app;
GRANT USAGE, SELECT ON SEQUENCE public.payment_reversals_reversal_id_seq TO signboard_app;

-- Application access: installations (create, complete, cancel, OWNER verify)
GRANT SELECT, INSERT, UPDATE ON TABLE public.installations TO signboard_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.installations FROM signboard_app;
GRANT USAGE, SELECT ON SEQUENCE public.installations_installation_id_seq TO signboard_app;

-- Application access: project_production_approvals (append-only OWNER override)
GRANT SELECT, INSERT ON TABLE public.project_production_approvals TO signboard_app;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.project_production_approvals FROM signboard_app;
GRANT USAGE, SELECT ON SEQUENCE public.project_production_approvals_approval_id_seq TO signboard_app;

-- SECURITY DEFINER function owner privileges
GRANT USAGE ON SCHEMA public TO signboard_function_owner;
GRANT SELECT ON TABLE
  public.users,
  public.roles,
  public.projects,
  public.project_stages,
  public.quotations,
  public.finance_settings,
  public.payments,
  public.payment_reversals,
  public.installations,
  public.project_production_approvals
TO signboard_function_owner;
GRANT SELECT ON TABLE public.invoices TO signboard_function_owner;
REVOKE UPDATE ON TABLE public.invoices FROM signboard_function_owner;
REVOKE UPDATE (
  invoice_id, project_id, quotation_id, invoice_number, invoice_date,
  subtotal, tax_rate, tax_amount, total_amount,
  issued_by, created_at, currency_code, tax_enabled, tax_name, issued_at, invoice_status
) ON TABLE public.invoices FROM signboard_function_owner;
GRANT UPDATE (advance_paid, balance_amount) ON TABLE public.invoices TO signboard_function_owner;
GRANT INSERT ON TABLE public.finance_audit_history TO signboard_function_owner;
GRANT USAGE, SELECT ON SEQUENCE public.finance_audit_history_audit_id_seq TO signboard_function_owner;
GRANT SELECT, INSERT ON TABLE public.project_status_history TO signboard_function_owner;
GRANT USAGE, SELECT ON SEQUENCE public.project_status_history_history_id_seq TO signboard_function_owner;
GRANT UPDATE (current_stage_id, updated_at) ON TABLE public.projects TO signboard_function_owner;

-- Helper & workflow function execution grants for signboard_app
GRANT EXECUTE ON FUNCTION public.get_project_effective_advance_total(BIGINT) TO signboard_app;
GRANT EXECUTE ON FUNCTION public.get_project_effective_paid_total(BIGINT) TO signboard_app;
GRANT EXECUTE ON FUNCTION public.change_project_stage(BIGINT, BIGINT, BIGINT, BOOLEAN, TEXT) TO signboard_app;
GRANT EXECUTE ON FUNCTION public.change_project_status(BIGINT, BIGINT, VARCHAR, TEXT) TO signboard_app;

-- Explicitly ensure internal/trigger functions are not executable by signboard_app
REVOKE EXECUTE ON FUNCTION public.reconcile_invoice_payment_totals(BIGINT) FROM PUBLIC, signboard_app;
REVOKE EXECUTE ON FUNCTION public.guard_installation_write() FROM PUBLIC, signboard_app;
REVOKE EXECUTE ON FUNCTION public.guard_invoice_insert() FROM PUBLIC, signboard_app;
REVOKE EXECUTE ON FUNCTION public.guard_invoice_update() FROM PUBLIC, signboard_app;
REVOKE EXECUTE ON FUNCTION public.check_invoice_payment_limit() FROM PUBLIC, signboard_app;
REVOKE EXECUTE ON FUNCTION public.guard_payment_insert() FROM PUBLIC, signboard_app;
REVOKE EXECUTE ON FUNCTION public.prevent_payment_mutation() FROM PUBLIC, signboard_app;
REVOKE EXECUTE ON FUNCTION public.check_payment_limit() FROM PUBLIC, signboard_app;
REVOKE EXECUTE ON FUNCTION public.sync_invoice_payment_totals() FROM PUBLIC, signboard_app;
REVOKE EXECUTE ON FUNCTION public.guard_payment_reversal_write() FROM PUBLIC, signboard_app;
REVOKE EXECUTE ON FUNCTION public.sync_invoice_totals_on_reversal() FROM PUBLIC, signboard_app;
REVOKE EXECUTE ON FUNCTION public.audit_payment_reversal_event() FROM PUBLIC, signboard_app;
REVOKE EXECUTE ON FUNCTION public.guard_production_approval_write() FROM PUBLIC, signboard_app;
REVOKE EXECUTE ON FUNCTION public.audit_production_approval_event() FROM PUBLIC, signboard_app;
REVOKE EXECUTE ON FUNCTION public.check_project_completion() FROM PUBLIC, signboard_app;

COMMIT;
