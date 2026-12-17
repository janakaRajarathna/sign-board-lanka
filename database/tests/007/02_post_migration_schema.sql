-- 02_post_migration_schema.sql
-- Read-only post-migration schema, constraint, and index verification for Migration 007.

SELECT current_database() AS target_database;

-- Verify new tables exist
SELECT
  to_regclass('public.payment_reversals') IS NOT NULL AS has_payment_reversals,
  to_regclass('public.project_production_approvals') IS NOT NULL AS has_project_production_approvals;

-- Verify new/altered columns on installations, invoices, payments
SELECT table_name, column_name, data_type, numeric_precision, numeric_scale, is_nullable
FROM information_schema.columns
WHERE table_schema = 'public'
  AND (
    (table_name = 'installations' AND column_name IN ('verified_by', 'verified_at', 'cancelled_by', 'cancelled_at', 'cancellation_reason', 'updated_at', 'updated_by'))
    OR (table_name = 'invoices' AND column_name IN ('tax_rate', 'currency_code', 'tax_enabled', 'tax_name', 'issued_at', 'invoice_status'))
    OR (table_name = 'payments' AND column_name IN ('payment_number', 'idempotency_key', 'currency_code'))
  )
ORDER BY table_name, column_name;

-- Verify constraints on altered and new tables
SELECT t.relname AS table_name, c.conname, c.contype, pg_get_constraintdef(c.oid) AS definition
FROM pg_constraint c
JOIN pg_class t ON t.oid = c.conrelid
JOIN pg_namespace n ON n.oid = t.relnamespace
WHERE n.nspname = 'public'
  AND t.relname IN ('installations', 'invoices', 'payments', 'payment_reversals', 'project_production_approvals')
ORDER BY t.relname, c.conname;

-- Verify indexes on altered and new tables
SELECT tablename, indexname, indexdef
FROM pg_indexes
WHERE schemaname = 'public'
  AND tablename IN ('installations', 'invoices', 'payments', 'payment_reversals', 'project_production_approvals')
ORDER BY tablename, indexname;
