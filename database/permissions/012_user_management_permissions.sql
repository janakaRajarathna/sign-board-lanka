-- 012_user_management_permissions.sql
-- Least-privilege permissions for Owner User Management (Migration 012).
-- Apply as DBA ONLY after 012_user_management_access.sql.

BEGIN;

GRANT USAGE ON SCHEMA public TO signboard_function_owner;
GRANT SELECT, INSERT, UPDATE ON TABLE public.users TO signboard_function_owner;
GRANT SELECT ON TABLE public.roles TO signboard_function_owner;
GRANT USAGE, SELECT ON SEQUENCE public.users_user_id_seq TO signboard_function_owner;

GRANT EXECUTE ON FUNCTION public.create_erp_user(VARCHAR, VARCHAR, TEXT, VARCHAR) TO signboard_app;
GRANT EXECUTE ON FUNCTION public.set_erp_user_active(BIGINT, BOOLEAN) TO signboard_app;

COMMIT;
