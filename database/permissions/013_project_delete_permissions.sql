-- 013_project_delete_permissions.sql
-- Least-privilege permissions for Owner Project Deletion (Migration 013).
-- Apply as DBA ONLY after 013_project_delete_rpc.sql.

BEGIN;

GRANT USAGE ON SCHEMA public TO signboard_function_owner;
GRANT SELECT, DELETE ON TABLE
  public.projects,
  public.project_assignments,
  public.project_status_history
TO signboard_function_owner;
GRANT SELECT ON TABLE
  public.users,
  public.roles,
  public.site_visits,
  public.design_versions,
  public.budgets,
  public.quotations,
  public.invoices,
  public.payments,
  public.installations,
  public.quality_checks,
  public.feedback,
  public.project_documents,
  public.project_production_approvals,
  public.approval_links
TO signboard_function_owner;

GRANT EXECUTE ON FUNCTION public.delete_project(BIGINT) TO signboard_app;

COMMIT;
