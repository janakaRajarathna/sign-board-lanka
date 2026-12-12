-- ============================================================================
-- Permissions: Budget Management Phase 2
-- Description: Grants least-privilege permissions to application role
--              signboard_app for budgets, budget_items, append-only
--              budget_history, and the DRAFT-only item deletion function.
-- Target Role: Schema owner / DBA (execute AFTER 002_budget_management_phase2.sql)
-- ============================================================================

BEGIN;

-- budgets: SELECT, INSERT, UPDATE only (no DELETE / TRUNCATE)
GRANT SELECT, INSERT, UPDATE ON TABLE public.budgets TO signboard_app;
REVOKE DELETE, TRUNCATE ON TABLE public.budgets FROM signboard_app;
GRANT USAGE, SELECT ON SEQUENCE public.budgets_budget_id_seq TO signboard_app;

-- budget_items: SELECT, INSERT, UPDATE only (no unrestricted DELETE / TRUNCATE;
-- DRAFT-only deletion is performed via delete_draft_budget_item() + trigger)
GRANT SELECT, INSERT, UPDATE ON TABLE public.budget_items TO signboard_app;
REVOKE DELETE, TRUNCATE ON TABLE public.budget_items FROM signboard_app;
GRANT USAGE, SELECT ON SEQUENCE public.budget_items_budget_item_id_seq TO signboard_app;

-- budget_history: append-only (SELECT, INSERT only; no UPDATE, DELETE, TRUNCATE)
GRANT SELECT, INSERT ON TABLE public.budget_history TO signboard_app;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.budget_history FROM signboard_app;
GRANT USAGE, SELECT ON SEQUENCE public.budget_history_history_id_seq TO signboard_app;

-- Controlled DRAFT-only item deletion function
-- Owned by trusted function-owner role signboard_function_owner (matching Phase 1 SECURITY DEFINER functions)
GRANT USAGE, CREATE ON SCHEMA public TO signboard_function_owner;
ALTER FUNCTION public.delete_draft_budget_item(BIGINT, BIGINT) OWNER TO signboard_function_owner;
REVOKE CREATE ON SCHEMA public FROM signboard_function_owner;
GRANT SELECT ON TABLE public.users, public.roles, public.budgets TO signboard_function_owner;
GRANT SELECT, DELETE ON TABLE public.budget_items TO signboard_function_owner;

REVOKE ALL ON FUNCTION public.delete_draft_budget_item(BIGINT, BIGINT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delete_draft_budget_item(BIGINT, BIGINT) TO signboard_app;

COMMIT;
