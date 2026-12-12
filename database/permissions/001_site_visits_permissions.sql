-- ============================================================================
-- Permissions: Site Visits Module
-- Description: Grants least-privilege permissions to application role
--              signboard_app for site_visits, site_visit_photos, and
--              append-only site_visit_history.
-- Target Role: Schema owner / DBA (execute AFTER 001_site_visits_module.sql)
-- ============================================================================

BEGIN;

-- site_visits: SELECT, INSERT, UPDATE only (no DELETE / TRUNCATE)
GRANT SELECT, INSERT, UPDATE ON TABLE public.site_visits TO signboard_app;
REVOKE DELETE, TRUNCATE ON TABLE public.site_visits FROM signboard_app;
GRANT USAGE, SELECT ON SEQUENCE public.site_visits_visit_id_seq TO signboard_app;

-- site_visit_photos: SELECT, INSERT, UPDATE (soft-removal) only (no DELETE / TRUNCATE)
GRANT SELECT, INSERT, UPDATE ON TABLE public.site_visit_photos TO signboard_app;
REVOKE DELETE, TRUNCATE ON TABLE public.site_visit_photos FROM signboard_app;
GRANT USAGE, SELECT ON SEQUENCE public.site_visit_photos_photo_id_seq TO signboard_app;

-- site_visit_history: append-only (SELECT, INSERT only; no UPDATE, DELETE, TRUNCATE)
GRANT SELECT, INSERT ON TABLE public.site_visit_history TO signboard_app;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.site_visit_history FROM signboard_app;
GRANT USAGE, SELECT ON SEQUENCE public.site_visit_history_history_id_seq TO signboard_app;

COMMIT;
