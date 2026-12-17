-- 01_pre_migration_baseline.sql
-- Read-only pre-migration baseline verification for Migration 007.
-- Run against the dedicated disposable test database ONLY before applying Migration 007.

SELECT current_database() AS target_database, current_user AS executed_as;

-- Verify required base tables exist and Migration 007 tables do NOT exist yet
SELECT
  tbl,
  to_regclass(format('public.%I', tbl)) IS NOT NULL AS table_exists
FROM unnest(ARRAY[
  'projects', 'project_stages', 'project_status_history',
  'quotations', 'invoices', 'payments', 'installations',
  'users', 'roles', 'finance_settings',
  'finance_document_sequences', 'finance_audit_history',
  'payment_reversals', 'project_production_approvals'
]) AS u(tbl)
ORDER BY tbl;

-- Verify roles and LOGIN attributes
SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin
FROM pg_roles
WHERE rolname IN ('postgres', 'signboard_app', 'signboard_function_owner')
ORDER BY rolname;

-- Verify role memberships
SELECT
  r.rolname AS role_name,
  m.rolname AS member_name,
  am.admin_option
FROM pg_auth_members am
JOIN pg_roles r ON r.oid = am.roleid
JOIN pg_roles m ON m.oid = am.member
WHERE r.rolname IN ('signboard_app', 'signboard_function_owner')
   OR m.rolname IN ('signboard_app', 'signboard_function_owner')
ORDER BY r.rolname, m.rolname;

-- Verify existing unique constraint payments(project_id, payment_id)
SELECT c.conname, pg_get_constraintdef(c.oid) AS definition
FROM pg_constraint c
JOIN pg_class t ON t.oid = c.conrelid
JOIN pg_namespace n ON n.oid = t.relnamespace
WHERE n.nspname = 'public'
  AND t.relname = 'payments'
  AND c.conname = 'payment_project_id_unique';

-- Baseline row counts and legacy data snapshot
SELECT
  (SELECT COUNT(*) FROM public.invoices) AS invoice_count,
  (SELECT COUNT(*) FROM public.payments) AS payment_count,
  (SELECT COUNT(*) FROM public.installations) AS installation_count,
  (SELECT COUNT(*) FROM public.installations WHERE installation_status NOT IN ('INCOMPLETE', 'COMPLETED')) AS unexpected_installation_statuses;

SELECT invoice_id, project_id, quotation_id, invoice_number, tax_rate, subtotal, tax_amount, total_amount, advance_paid, balance_amount
FROM public.invoices
ORDER BY invoice_id;
