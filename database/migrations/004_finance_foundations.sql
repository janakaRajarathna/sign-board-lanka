-- 004_finance_foundations.sql
-- Finance settings, document numbering, and append-only audit foundations.
--
-- SAFETY:
--   * This migration does not modify existing budgets, quotations, invoices, or payments.
--   * Existing document numbers and financial records remain unchanged.
--   * No default tax rate is activated. An OWNER must configure tax before future
--     quotation/invoice workflows rely on it.
--   * Rollback is safe only before operational rows are created in these tables.
--
-- Apply as a database administrator:
--   psql -U postgres -d sign_board_lanka_erp -v ON_ERROR_STOP=1 -f
--     database/migrations/004_finance_foundations.sql

BEGIN;

DO $$
BEGIN
    IF to_regclass('public.users') IS NULL
       OR to_regclass('public.roles') IS NULL THEN
        RAISE EXCEPTION 'Required users/roles tables are missing';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_app') THEN
        RAISE EXCEPTION 'Required role signboard_app is missing';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_function_owner') THEN
        RAISE EXCEPTION 'Required role signboard_function_owner is missing';
    END IF;

    IF to_regclass('public.finance_settings') IS NOT NULL
       OR to_regclass('public.finance_setting_history') IS NOT NULL
       OR to_regclass('public.finance_document_sequences') IS NOT NULL
       OR to_regclass('public.finance_audit_history') IS NOT NULL THEN
        RAISE EXCEPTION 'One or more Finance Foundations tables already exist; inspect before retrying';
    END IF;
END;
$$;

CREATE TABLE public.finance_settings (
    settings_id smallint PRIMARY KEY DEFAULT 1,
    tax_enabled boolean NOT NULL DEFAULT false,
    tax_name varchar(50),
    tax_rate numeric(7,4),
    tax_effective_from date,
    currency_code varchar(3) NOT NULL DEFAULT 'LKR',
    date_format varchar(20) NOT NULL DEFAULT 'DD/MM/YYYY',
    payment_terms text,
    payment_methods text[] NOT NULL
        DEFAULT ARRAY['CASH', 'BANK_TRANSFER', 'CHEQUE', 'OTHER']::text[],
    updated_by bigint NOT NULL REFERENCES public.users(user_id),
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT finance_settings_singleton_check CHECK (settings_id = 1),
    CONSTRAINT finance_settings_currency_check CHECK (currency_code ~ '^[A-Z]{3}$'),
    CONSTRAINT finance_settings_date_format_check
        CHECK (date_format IN ('DD/MM/YYYY', 'YYYY-MM-DD', 'MM/DD/YYYY')),
    CONSTRAINT finance_settings_tax_rate_check
        CHECK (tax_rate IS NULL OR (tax_rate >= 0 AND tax_rate <= 100)),
    CONSTRAINT finance_settings_tax_config_check
        CHECK (
            (tax_enabled = false)
            OR (
                tax_enabled = true
                AND tax_name IS NOT NULL
                AND length(btrim(tax_name)) > 0
                AND tax_rate IS NOT NULL
                AND tax_effective_from IS NOT NULL
            )
        ),
    CONSTRAINT finance_settings_payment_methods_check
        CHECK (
            cardinality(payment_methods) > 0
            AND payment_methods <@ ARRAY['CASH', 'BANK_TRANSFER', 'CHEQUE', 'OTHER']::text[]
        )
);

CREATE TABLE public.finance_setting_history (
    history_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    settings_id smallint NOT NULL,
    tax_enabled boolean NOT NULL,
    tax_name varchar(50),
    tax_rate numeric(7,4),
    tax_effective_from date,
    currency_code varchar(3) NOT NULL,
    date_format varchar(20) NOT NULL,
    payment_terms text,
    payment_methods text[] NOT NULL,
    changed_by bigint NOT NULL REFERENCES public.users(user_id),
    changed_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT finance_setting_history_settings_fk
        FOREIGN KEY (settings_id) REFERENCES public.finance_settings(settings_id),
    CONSTRAINT finance_setting_history_tax_rate_check
        CHECK (tax_rate IS NULL OR (tax_rate >= 0 AND tax_rate <= 100))
);

CREATE INDEX finance_setting_history_effective_idx
    ON public.finance_setting_history (tax_effective_from, changed_at);

CREATE TABLE public.finance_document_sequences (
    sequence_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    document_type varchar(30) NOT NULL UNIQUE,
    prefix varchar(20) NOT NULL,
    next_number bigint NOT NULL DEFAULT 1,
    updated_by bigint REFERENCES public.users(user_id),
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT finance_document_sequences_type_check
        CHECK (document_type IN (
            'QUOTATION',
            'INVOICE',
            'CUSTOMER_PAYMENT',
            'EXPENSE',
            'SUPPLIER_BILL',
            'STAFF_PAYMENT'
        )),
    CONSTRAINT finance_document_sequences_prefix_check
        CHECK (prefix ~ '^SBL-[A-Z]+-$'),
    CONSTRAINT finance_document_sequences_next_check CHECK (next_number > 0)
);

CREATE TABLE public.finance_audit_history (
    audit_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    entity_type varchar(40) NOT NULL,
    entity_id varchar(100) NOT NULL,
    action_type varchar(40) NOT NULL,
    old_values jsonb,
    new_values jsonb,
    reason text,
    changed_by bigint NOT NULL REFERENCES public.users(user_id),
    changed_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT finance_audit_entity_type_check
        CHECK (length(btrim(entity_type)) > 0),
    CONSTRAINT finance_audit_entity_id_check
        CHECK (length(btrim(entity_id)) > 0),
    CONSTRAINT finance_audit_action_type_check
        CHECK (length(btrim(action_type)) > 0)
);

CREATE INDEX finance_audit_entity_idx
    ON public.finance_audit_history (entity_type, entity_id, changed_at DESC);

CREATE INDEX finance_audit_changed_at_idx
    ON public.finance_audit_history (changed_at DESC);

-- Seed only the numbering configuration. The existing test invoice
-- SBL-INV-TEST-002 is intentionally preserved and does not collide with SBL-INV-0001.
INSERT INTO public.finance_document_sequences
    (document_type, prefix, next_number)
VALUES
    ('QUOTATION',       'SBL-QUO-', 1),
    ('INVOICE',         'SBL-INV-', 1),
    ('CUSTOMER_PAYMENT','SBL-PAY-', 1),
    ('EXPENSE',         'SBL-EXP-', 1),
    ('SUPPLIER_BILL',   'SBL-SUP-', 1),
    ('STAFF_PAYMENT',   'SBL-STF-', 1);

-- Validate the trusted application actor against active ERP users and roles.
CREATE OR REPLACE FUNCTION public.validate_finance_actor()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $$
DECLARE
    v_actor_setting text;
    v_actor_id bigint;
    v_is_active boolean;
    v_role_name text;
    v_record_actor bigint;
BEGIN
    v_actor_setting := current_setting('app.current_user_id', true);

    IF v_actor_setting IS NULL OR v_actor_setting !~ '^[0-9]+$' THEN
        RAISE EXCEPTION 'A valid app.current_user_id is required'
            USING ERRCODE = '42501';
    END IF;

    v_actor_id := v_actor_setting::bigint;

    IF TG_TABLE_NAME = 'finance_settings' THEN
        v_record_actor := NEW.updated_by;
    ELSE
        v_record_actor := NEW.changed_by;
    END IF;

    IF v_record_actor IS DISTINCT FROM v_actor_id THEN
        RAISE EXCEPTION 'Finance actor does not match the trusted session actor'
            USING ERRCODE = '42501';
    END IF;

    SELECT u.is_active, r.role_name
      INTO v_is_active, v_role_name
      FROM public.users u
      JOIN public.roles r ON r.role_id = u.role_id
     WHERE u.user_id = v_actor_id;

    IF NOT FOUND OR v_is_active IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'Finance actor is not an active ERP user'
            USING ERRCODE = '42501';
    END IF;

    IF TG_TABLE_NAME = 'finance_setting_history' THEN
        IF v_role_name <> 'OWNER' THEN
            RAISE EXCEPTION 'Only OWNER may change Finance Settings'
                USING ERRCODE = '42501';
        END IF;
    ELSIF v_role_name NOT IN ('OWNER', 'ACCOUNTS') THEN
        RAISE EXCEPTION 'Only OWNER or ACCOUNTS may create Finance audit records'
            USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
END;
$$;

-- Settings are OWNER-managed. ACCOUNTS may read settings but cannot change them.
CREATE OR REPLACE FUNCTION public.guard_finance_settings_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $$
DECLARE
    v_actor_setting text;
    v_actor_id bigint;
    v_is_active boolean;
    v_role_name text;
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Finance Settings cannot be deleted'
            USING ERRCODE = '42501';
    END IF;

    v_actor_setting := current_setting('app.current_user_id', true);
    IF v_actor_setting IS NULL OR v_actor_setting !~ '^[0-9]+$' THEN
        RAISE EXCEPTION 'A valid app.current_user_id is required'
            USING ERRCODE = '42501';
    END IF;

    v_actor_id := v_actor_setting::bigint;
    IF NEW.updated_by IS DISTINCT FROM v_actor_id THEN
        RAISE EXCEPTION 'Finance Settings actor does not match the trusted session actor'
            USING ERRCODE = '42501';
    END IF;

    SELECT u.is_active, r.role_name
      INTO v_is_active, v_role_name
      FROM public.users u
      JOIN public.roles r ON r.role_id = u.role_id
     WHERE u.user_id = v_actor_id;

    IF NOT FOUND OR v_is_active IS DISTINCT FROM true OR v_role_name <> 'OWNER' THEN
        RAISE EXCEPTION 'Only an active OWNER may change Finance Settings'
            USING ERRCODE = '42501';
    END IF;

    NEW.updated_at := CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$;

-- Record a complete settings snapshot after each settings insert/update.
CREATE OR REPLACE FUNCTION public.record_finance_setting_history()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $$
BEGIN
    INSERT INTO public.finance_setting_history (
        settings_id,
        tax_enabled,
        tax_name,
        tax_rate,
        tax_effective_from,
        currency_code,
        date_format,
        payment_terms,
        payment_methods,
        changed_by
    )
    VALUES (
        NEW.settings_id,
        NEW.tax_enabled,
        NEW.tax_name,
        NEW.tax_rate,
        NEW.tax_effective_from,
        NEW.currency_code,
        NEW.date_format,
        NEW.payment_terms,
        NEW.payment_methods,
        NEW.updated_by
    );

    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_finance_history_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp
AS $$
BEGIN
    RAISE EXCEPTION 'Finance history records are append-only'
        USING ERRCODE = '42501';
END;
$$;

-- Allocate numbers atomically. The returned number is consumed within the caller's
-- transaction; a committed document/void keeps its number and must never be renumbered.
CREATE OR REPLACE FUNCTION public.next_finance_document_number(p_document_type varchar)
RETURNS varchar
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $$
DECLARE
    v_actor_setting text;
    v_actor_id bigint;
    v_is_active boolean;
    v_role_name text;
    v_prefix varchar(20);
    v_issued_number bigint;
BEGIN
    v_actor_setting := current_setting('app.current_user_id', true);
    IF v_actor_setting IS NULL OR v_actor_setting !~ '^[0-9]+$' THEN
        RAISE EXCEPTION 'A valid app.current_user_id is required'
            USING ERRCODE = '42501';
    END IF;

    v_actor_id := v_actor_setting::bigint;

    SELECT u.is_active, r.role_name
      INTO v_is_active, v_role_name
      FROM public.users u
      JOIN public.roles r ON r.role_id = u.role_id
     WHERE u.user_id = v_actor_id;

    IF NOT FOUND OR v_is_active IS DISTINCT FROM true
       OR v_role_name NOT IN ('OWNER', 'ACCOUNTS') THEN
        RAISE EXCEPTION 'Only active OWNER or ACCOUNTS users may allocate Finance document numbers'
            USING ERRCODE = '42501';
    END IF;

    UPDATE public.finance_document_sequences
       SET next_number = next_number + 1,
           updated_by = v_actor_id,
           updated_at = CURRENT_TIMESTAMP
     WHERE document_type = p_document_type
     RETURNING prefix, next_number - 1
          INTO v_prefix, v_issued_number;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Unknown Finance document type: %', p_document_type
            USING ERRCODE = '22023';
    END IF;

    RETURN v_prefix || CASE
        WHEN v_issued_number < 10000 THEN lpad(v_issued_number::text, 4, '0')
        ELSE v_issued_number::text
    END;
END;
$$;

CREATE TRIGGER finance_settings_write_guard
BEFORE INSERT OR UPDATE OR DELETE ON public.finance_settings
FOR EACH ROW EXECUTE FUNCTION public.guard_finance_settings_write();

CREATE TRIGGER finance_settings_history_record
AFTER INSERT OR UPDATE ON public.finance_settings
FOR EACH ROW EXECUTE FUNCTION public.record_finance_setting_history();

CREATE TRIGGER finance_setting_history_actor
BEFORE INSERT ON public.finance_setting_history
FOR EACH ROW EXECUTE FUNCTION public.validate_finance_actor();

CREATE TRIGGER finance_setting_history_immutable
BEFORE UPDATE OR DELETE ON public.finance_setting_history
FOR EACH ROW EXECUTE FUNCTION public.prevent_finance_history_mutation();

CREATE TRIGGER finance_setting_history_no_truncate
BEFORE TRUNCATE ON public.finance_setting_history
FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_finance_history_mutation();

CREATE TRIGGER finance_audit_history_actor
BEFORE INSERT ON public.finance_audit_history
FOR EACH ROW EXECUTE FUNCTION public.validate_finance_actor();

CREATE TRIGGER finance_audit_history_immutable
BEFORE UPDATE OR DELETE ON public.finance_audit_history
FOR EACH ROW EXECUTE FUNCTION public.prevent_finance_history_mutation();

CREATE TRIGGER finance_audit_history_no_truncate
BEFORE TRUNCATE ON public.finance_audit_history
FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_finance_history_mutation();

-- Trigger/helper functions execute with the restricted function-owner role.
-- PostgreSQL requires CREATE on the containing schema while changing function ownership.
GRANT CREATE ON SCHEMA public TO signboard_function_owner;

ALTER FUNCTION public.validate_finance_actor() OWNER TO signboard_function_owner;
ALTER FUNCTION public.guard_finance_settings_write() OWNER TO signboard_function_owner;
ALTER FUNCTION public.record_finance_setting_history() OWNER TO signboard_function_owner;
ALTER FUNCTION public.next_finance_document_number(varchar) OWNER TO signboard_function_owner;

REVOKE CREATE ON SCHEMA public FROM signboard_function_owner;

REVOKE ALL ON FUNCTION public.validate_finance_actor() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.guard_finance_settings_write() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_finance_setting_history() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.prevent_finance_history_mutation() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.next_finance_document_number(varchar) FROM PUBLIC;

COMMIT;
