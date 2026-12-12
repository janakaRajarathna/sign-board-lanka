-- 005_quotation_management_permissions.sql
-- Least-privilege permissions for Quotation Management.
-- Run after 005_quotation_management.sql as a database administrator.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.quotations') IS NULL
     OR to_regclass('public.quotation_items') IS NULL
     OR to_regclass('public.quotation_history') IS NULL THEN
    RAISE EXCEPTION 'Quotation Management tables are missing; run migration 005 first';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_app') THEN
    RAISE EXCEPTION 'Required role signboard_app is missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_function_owner') THEN
    RAISE EXCEPTION 'Required role signboard_function_owner is missing';
  END IF;
END;
$$;

REVOKE ALL ON TABLE public.quotation_history FROM PUBLIC;

-- Application access
GRANT SELECT, INSERT, UPDATE ON TABLE public.quotations TO signboard_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.quotations FROM signboard_app;
GRANT USAGE, SELECT ON SEQUENCE public.quotations_quotation_id_seq TO signboard_app;

GRANT SELECT, INSERT, UPDATE ON TABLE public.quotation_items TO signboard_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.quotation_items FROM signboard_app;
GRANT USAGE, SELECT ON SEQUENCE public.quotation_items_quotation_item_id_seq TO signboard_app;

GRANT SELECT, INSERT ON TABLE public.quotation_history TO signboard_app;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.quotation_history FROM signboard_app;
REVOKE ALL ON SEQUENCE public.quotation_history_history_id_seq FROM PUBLIC, signboard_app;

-- SECURITY DEFINER function owner privileges
GRANT USAGE ON SCHEMA public TO signboard_function_owner;
GRANT SELECT ON TABLE public.users, public.roles TO signboard_function_owner;
GRANT SELECT, UPDATE ON TABLE public.quotations TO signboard_function_owner;
GRANT SELECT, UPDATE, DELETE ON TABLE public.quotation_items TO signboard_function_owner;
GRANT INSERT ON TABLE public.quotation_history TO signboard_function_owner;
GRANT USAGE, SELECT ON SEQUENCE public.quotation_history_history_id_seq TO signboard_function_owner;

-- Helper execution
GRANT EXECUTE ON FUNCTION public.delete_draft_quotation_item(BIGINT, BIGINT) TO signboard_app;

COMMIT;
