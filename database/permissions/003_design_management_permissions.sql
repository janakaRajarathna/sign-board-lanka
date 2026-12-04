-- ============================================================================
-- Permissions: Design Management
-- Description: Grants least-privilege permissions to application role
--              signboard_app and trusted trigger-function owner
--              signboard_function_owner for design_versions and append-only
--              design_history (populated automatically via SECURITY DEFINER).
-- Target Role: Schema owner / DBA (execute AFTER 003_design_management.sql)
-- ============================================================================
-- Note on design_versions_design_id_seq:
--   public.design_versions.design_id is an IDENTITY column (attidentity = 'a',
--   GENERATED ALWAYS AS IDENTITY). PostgreSQL automatically generates identity
--   values on INSERT without requiring USAGE on design_versions_design_id_seq,
--   so no sequence grant is needed for design_versions.
--
-- Note on design_history & design_history_history_id_seq:
--   History rows are inserted exclusively by public.record_design_history(),
--   a SECURITY DEFINER trigger function owned by signboard_function_owner.
--   Therefore signboard_app only receives SELECT on design_history and does not
--   need INSERT on design_history or USAGE on design_history_history_id_seq.
-- ============================================================================

BEGIN;

-- design_versions: SELECT, INSERT, UPDATE only (no DELETE / TRUNCATE)
GRANT SELECT, INSERT, UPDATE ON TABLE public.design_versions TO signboard_app;
REVOKE DELETE, TRUNCATE ON TABLE public.design_versions FROM signboard_app;
REVOKE DELETE, TRUNCATE ON TABLE public.design_versions FROM PUBLIC;

-- design_history: read-only for signboard_app (inserts are performed automatically
-- by record_design_history() owned by signboard_function_owner)
GRANT SELECT ON TABLE public.design_history TO signboard_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.design_history FROM signboard_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.design_history FROM PUBLIC;
REVOKE ALL ON SEQUENCE public.design_history_history_id_seq FROM signboard_app;
REVOKE ALL ON SEQUENCE public.design_history_history_id_seq FROM PUBLIC;

-- Automatic history trigger function ownership & least-privilege grants
-- (matches existing SECURITY DEFINER pattern for signboard_function_owner)
GRANT USAGE, CREATE ON SCHEMA public TO signboard_function_owner;
ALTER FUNCTION public.record_design_history() OWNER TO signboard_function_owner;
REVOKE CREATE ON SCHEMA public FROM signboard_function_owner;

REVOKE ALL ON FUNCTION public.record_design_history() FROM PUBLIC;

GRANT SELECT ON TABLE public.design_versions, public.users, public.roles TO signboard_function_owner;
GRANT SELECT, INSERT ON TABLE public.design_history TO signboard_function_owner;
GRANT USAGE, SELECT ON SEQUENCE public.design_history_history_id_seq TO signboard_function_owner;

COMMIT;
