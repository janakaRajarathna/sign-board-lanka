-- 05_legacy_data_integrity.sql
-- Read-only verification that Migration 007 preserved legacy invoices, payments,
-- and installations without fabricating metadata or altering historical rows.

SELECT current_database() AS target_database;

-- Legacy invoice SBL-INV-TEST-002 preserved without fabricated metadata
SELECT
  invoice_id,
  project_id,
  quotation_id,
  invoice_number,
  tax_rate,
  subtotal,
  tax_amount,
  total_amount,
  advance_paid,
  balance_amount,
  currency_code,
  tax_enabled,
  tax_name,
  issued_at,
  invoice_status
FROM public.invoices
WHERE invoice_number = 'SBL-INV-TEST-002';

-- Legacy payments preserved without fabricated payment_number / idempotency_key / currency_code
SELECT
  COUNT(*) AS total_payments,
  COUNT(*) FILTER (WHERE payment_number IS NULL) AS legacy_null_payment_number,
  COUNT(*) FILTER (WHERE idempotency_key IS NULL) AS legacy_null_idempotency_key,
  COUNT(*) FILTER (WHERE currency_code IS NULL) AS legacy_null_currency_code,
  COUNT(*) FILTER (WHERE payment_type = 'ADVANCE' AND invoice_id IS NULL) AS pre_invoice_advance_count
FROM public.payments;

-- Legacy installations preserved without fabricated verification/cancellation metadata
SELECT
  installation_id,
  project_id,
  installation_status,
  completed_at,
  verified_by,
  verified_at,
  cancelled_by,
  cancelled_at
FROM public.installations
ORDER BY installation_id;
