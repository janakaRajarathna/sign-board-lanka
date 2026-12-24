-- 011_company_branding_permissions.sql
-- Least-privilege permissions for Phase 4 Company Branding (Migration 011).
-- Apply as DBA ONLY after 011_company_branding_settings.sql.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.document_branding_snapshots') IS NULL THEN
    RAISE EXCEPTION 'Migration 011 table document_branding_snapshots is missing; run 011_company_branding_settings.sql first';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_app') THEN
    RAISE EXCEPTION 'Required role signboard_app is missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_function_owner') THEN
    RAISE EXCEPTION 'Required role signboard_function_owner is missing';
  END IF;
END;
$$;

REVOKE ALL ON TABLE public.document_branding_snapshots FROM PUBLIC;

-- Application role is read-only on document_branding_snapshots; inserts flow
-- exclusively through SECURITY DEFINER public.capture_document_branding_snapshot().
GRANT SELECT ON TABLE public.document_branding_snapshots TO signboard_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE
  public.document_branding_snapshots FROM signboard_app;
REVOKE ALL ON SEQUENCE public.document_branding_snapshots_snapshot_id_seq FROM PUBLIC, signboard_app;

-- SECURITY DEFINER owner privileges
GRANT USAGE ON SCHEMA public TO signboard_function_owner;
GRANT SELECT ON TABLE
  public.users,
  public.roles,
  public.projects,
  public.project_assignments,
  public.design_versions,
  public.quotations,
  public.invoices,
  public.finance_setting_history
TO signboard_function_owner;
GRANT SELECT, INSERT ON TABLE public.document_branding_snapshots TO signboard_function_owner;
GRANT USAGE, SELECT ON SEQUENCE public.document_branding_snapshots_snapshot_id_seq TO signboard_function_owner;

-- Allowed RPC for signboard_app
GRANT EXECUTE ON FUNCTION public.capture_document_branding_snapshot(VARCHAR, BIGINT) TO signboard_app;

REVOKE EXECUTE ON FUNCTION public.prevent_branding_snapshot_mutation() FROM PUBLIC, signboard_app;

COMMIT;
