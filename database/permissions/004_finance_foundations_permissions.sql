-- 004_finance_foundations_permissions.sql
-- Least-privilege permissions for Finance Foundations.
-- Run after 004_finance_foundations.sql as a database administrator.

BEGIN;

DO $$
BEGIN
    IF to_regclass('public.finance_settings') IS NULL
       OR to_regclass('public.finance_setting_history') IS NULL
       OR to_regclass('public.finance_document_sequences') IS NULL
       OR to_regclass('public.finance_audit_history') IS NULL THEN
        RAISE EXCEPTION 'Finance Foundations tables are missing; run migration 004 first';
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
    public.finance_settings,
    public.finance_setting_history,
    public.finance_document_sequences,
    public.finance_audit_history
FROM PUBLIC;

REVOKE ALL ON FUNCTION public.validate_finance_actor() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.guard_finance_settings_write() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_finance_setting_history() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.prevent_finance_history_mutation() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.next_finance_document_number(varchar) FROM PUBLIC;

-- Application access:
-- OWNER/ACCOUNTS role restrictions are enforced by database triggers/functions.
GRANT SELECT, INSERT, UPDATE ON TABLE public.finance_settings TO signboard_app;
GRANT SELECT ON TABLE public.finance_setting_history TO signboard_app;
GRANT SELECT ON TABLE public.finance_document_sequences TO signboard_app;
GRANT SELECT, INSERT ON TABLE public.finance_audit_history TO signboard_app;

-- The app cannot directly rewrite numbering state or historical records.
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER
ON TABLE public.finance_settings,
         public.finance_setting_history,
         public.finance_document_sequences,
         public.finance_audit_history
FROM signboard_app;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
ON TABLE public.finance_setting_history
FROM signboard_app;

REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
ON TABLE public.finance_audit_history
FROM signboard_app;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
ON TABLE public.finance_document_sequences
FROM signboard_app;

REVOKE ALL ON SEQUENCE
    public.finance_setting_history_history_id_seq,
    public.finance_document_sequences_sequence_id_seq
FROM PUBLIC, signboard_app;

-- SECURITY DEFINER function owner: only the reads/writes required by the helpers.
GRANT USAGE ON SCHEMA public TO signboard_function_owner;
GRANT SELECT ON TABLE public.users, public.roles TO signboard_function_owner;
GRANT INSERT ON TABLE public.finance_setting_history TO signboard_function_owner;
GRANT SELECT, UPDATE ON TABLE public.finance_document_sequences TO signboard_function_owner;

-- Explicitly restrict helper execution, then allow the app to allocate document numbers.
GRANT EXECUTE ON FUNCTION public.next_finance_document_number(varchar)
TO signboard_app;

COMMIT;
