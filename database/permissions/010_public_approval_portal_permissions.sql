-- 010_public_approval_portal_permissions.sql
-- Least-privilege permissions for Phase 3 Public QR Approval Portal (Migration 010).
-- Apply as DBA ONLY after 010_public_approval_portal_and_qr.sql.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.approval_links') IS NULL
     OR to_regclass('public.customer_approval_decisions') IS NULL
     OR to_regclass('public.customer_decision_acknowledgements') IS NULL
     OR to_regclass('public.approval_link_events') IS NULL THEN
    RAISE EXCEPTION 'Migration 010 tables are missing; run 010_public_approval_portal_and_qr.sql first';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_app') THEN
    RAISE EXCEPTION 'Required role signboard_app is missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_function_owner') THEN
    RAISE EXCEPTION 'Required role signboard_function_owner is missing';
  END IF;
END;
$$;

REVOKE ALL ON TABLE
  public.approval_links,
  public.customer_approval_decisions,
  public.customer_decision_acknowledgements,
  public.approval_link_events
FROM PUBLIC;

-- Application role: read-only on links, decisions, and events.
-- All mutations MUST flow through SECURITY DEFINER RPC functions.
GRANT SELECT ON TABLE
  public.approval_links,
  public.customer_approval_decisions,
  public.approval_link_events
TO signboard_app;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE
  public.approval_links,
  public.customer_approval_decisions,
  public.approval_link_events
FROM signboard_app;

-- Application role may insert internal acknowledgements (trigger-validated).
GRANT SELECT, INSERT ON TABLE public.customer_decision_acknowledgements TO signboard_app;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE
  public.customer_decision_acknowledgements FROM signboard_app;
GRANT USAGE, SELECT ON SEQUENCE public.customer_decision_acknowledgements_acknowledgement_id_seq TO signboard_app;

-- SECURITY DEFINER owner privileges
GRANT USAGE ON SCHEMA public TO signboard_function_owner;
GRANT SELECT ON TABLE
  public.users,
  public.roles,
  public.projects,
  public.design_versions,
  public.quotations
TO signboard_function_owner;
GRANT SELECT, INSERT, UPDATE ON TABLE public.approval_links TO signboard_function_owner;
GRANT SELECT, INSERT ON TABLE public.customer_approval_decisions TO signboard_function_owner;
GRANT SELECT, INSERT ON TABLE public.approval_link_events TO signboard_function_owner;
GRANT USAGE, SELECT ON SEQUENCE
  public.approval_links_link_id_seq,
  public.customer_approval_decisions_decision_id_seq,
  public.approval_link_events_event_id_seq
TO signboard_function_owner;

-- Allowed RPC calls for signboard_app
GRANT EXECUTE ON FUNCTION public.create_or_rotate_approval_link(VARCHAR, BIGINT, CHAR, INTEGER) TO signboard_app;
GRANT EXECUTE ON FUNCTION public.revoke_approval_link(BIGINT, TEXT) TO signboard_app;
GRANT EXECUTE ON FUNCTION public.submit_public_approval_decision(CHAR, VARCHAR, TEXT, CHAR, VARCHAR) TO signboard_app;
GRANT EXECUTE ON FUNCTION public.record_approval_link_event(BIGINT, VARCHAR, CHAR, VARCHAR, JSONB) TO signboard_app;

-- Trigger helpers must never be directly executable by signboard_app
REVOKE EXECUTE ON FUNCTION public.prevent_approval_record_mutation() FROM PUBLIC, signboard_app;
REVOKE EXECUTE ON FUNCTION public.validate_customer_decision_parent() FROM PUBLIC, signboard_app;
REVOKE EXECUTE ON FUNCTION public.validate_decision_acknowledgement() FROM PUBLIC, signboard_app;
REVOKE EXECUTE ON FUNCTION public.revoke_superseded_approval_links() FROM PUBLIC, signboard_app;

COMMIT;
