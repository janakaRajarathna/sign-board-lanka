-- 03_post_migration_privileges.sql
-- Read-only post-migration table, column, sequence, and function privilege verification.

SELECT current_database() AS target_database;

-- Role attributes & memberships
SELECT rolname, rolsuper, rolinherit, rolcanlogin
FROM pg_roles
WHERE rolname IN ('signboard_app', 'signboard_function_owner')
ORDER BY rolname;

SELECT r.rolname AS role_name, m.rolname AS member_name
FROM pg_auth_members am
JOIN pg_roles r ON r.oid = am.roleid
JOIN pg_roles m ON m.oid = am.member
WHERE r.rolname IN ('signboard_app', 'signboard_function_owner')
   OR m.rolname IN ('signboard_app', 'signboard_function_owner')
ORDER BY r.rolname, m.rolname;

-- Table-level privileges for signboard_app and signboard_function_owner
SELECT grantee, table_name, privilege_type
FROM information_schema.role_table_grants
WHERE table_schema = 'public'
  AND grantee IN ('PUBLIC', 'signboard_app', 'signboard_function_owner')
  AND table_name IN (
    'invoices', 'payments', 'payment_reversals',
    'installations', 'project_production_approvals',
    'projects', 'project_status_history', 'finance_audit_history'
  )
ORDER BY table_name, grantee, privilege_type;

-- Column-level privileges (specifically verifying invoices, payments, projects)
SELECT grantee, table_name, column_name, privilege_type
FROM information_schema.column_privileges
WHERE table_schema = 'public'
  AND grantee IN ('PUBLIC', 'signboard_app', 'signboard_function_owner')
  AND table_name IN ('invoices', 'payments', 'projects')
  AND privilege_type = 'UPDATE'
ORDER BY table_name, grantee, column_name;

-- Sequence privileges
SELECT
  c.relname AS sequence_name,
  r.rolname AS grantee,
  has_sequence_privilege(r.rolname, c.oid, 'USAGE') AS has_usage,
  has_sequence_privilege(r.rolname, c.oid, 'SELECT') AS has_select
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
CROSS JOIN pg_roles r
WHERE n.nspname = 'public'
  AND c.relkind = 'S'
  AND r.rolname IN ('signboard_app', 'signboard_function_owner')
  AND c.relname IN (
    'invoices_invoice_id_seq',
    'payments_payment_id_seq',
    'payment_reversals_reversal_id_seq',
    'installations_installation_id_seq',
    'project_production_approvals_approval_id_seq',
    'finance_audit_history_audit_id_seq',
    'project_status_history_history_id_seq'
  )
ORDER BY c.relname, r.rolname;
