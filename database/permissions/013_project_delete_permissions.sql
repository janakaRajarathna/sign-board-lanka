-- 013_project_delete_permissions.sql
-- Least-privilege permissions for Owner Project Deletion (Migration 013).
-- Apply as DBA ONLY after 013_project_delete_rpc.sql.

BEGIN;

GRANT USAGE ON SCHEMA public TO signboard_function_owner;

GRANT SELECT, DELETE ON TABLE
  public.projects,
  public.project_assignments,
  public.project_status_history,
  public.site_visits,
  public.site_visit_history,
  public.site_visit_photos,
  public.design_versions,
  public.design_history,
  public.budgets,
  public.budget_items,
  public.budget_history,
  public.quotations,
  public.quotation_items,
  public.quotation_history,
  public.project_production_approvals,
  public.approval_links,
  public.approval_link_events,
  public.customer_approval_decisions,
  public.customer_decision_acknowledgements
TO signboard_function_owner;

GRANT SELECT ON TABLE
  public.users,
  public.roles,
  public.invoices,
  public.payments,
  public.installations,
  public.quality_checks,
  public.feedback,
  public.project_documents
TO signboard_function_owner;

GRANT EXECUTE ON FUNCTION public.delete_project(BIGINT) TO signboard_app;

COMMIT;
