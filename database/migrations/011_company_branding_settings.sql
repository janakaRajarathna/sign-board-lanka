-- 011_company_branding_settings.sql
-- Phase 4: Company Branding Settings & Immutable Historical Branding Snapshots
--
-- DESIGN PRINCIPLES:
--   * Extends existing public.finance_settings (singleton row settings_id = 1)
--     and public.finance_setting_history with nullable branding columns.
--   * Preserves existing finance_settings row without backfill or mutation.
--   * Historical logo files are UUID-named (never overwritten on upload) and
--     indexed by SHA-256 digest so historical references cannot silently change.
--   * public.document_branding_snapshots captures an immutable branding snapshot
--     bound to each issued document (DESIGN, QUOTATION, INVOICE) so later edits
--     to company branding never alter previously issued documents.
--   * English-only interface; no Sinhala font assets required.
--
-- Apply as DBA ONLY after explicit approval. DO NOT run as signboard_app.

BEGIN;

-- ============================================================================
-- 0. Migration Preconditions
-- ============================================================================
DO $$
BEGIN
  IF to_regclass('public.finance_settings') IS NULL
     OR to_regclass('public.finance_setting_history') IS NULL
     OR to_regclass('public.users') IS NULL
     OR to_regclass('public.roles') IS NULL
     OR to_regclass('public.projects') IS NULL
     OR to_regclass('public.project_assignments') IS NULL
     OR to_regclass('public.design_versions') IS NULL
     OR to_regclass('public.quotations') IS NULL
     OR to_regclass('public.invoices') IS NULL THEN
    RAISE EXCEPTION 'Migration 011 precondition failed: required tables are missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_app') THEN
    RAISE EXCEPTION 'Migration 011 precondition failed: role signboard_app is missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_function_owner') THEN
    RAISE EXCEPTION 'Migration 011 precondition failed: role signboard_function_owner is missing';
  END IF;

  IF to_regclass('public.document_branding_snapshots') IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 011 precondition failed: public.document_branding_snapshots already exists';
  END IF;
END;
$$;

-- ============================================================================
-- 1. Extend public.finance_settings with nullable branding columns
-- ============================================================================
ALTER TABLE public.finance_settings
  ADD COLUMN IF NOT EXISTS company_name             VARCHAR(200),
  ADD COLUMN IF NOT EXISTS company_address          TEXT,
  ADD COLUMN IF NOT EXISTS company_phone            VARCHAR(50),
  ADD COLUMN IF NOT EXISTS company_email            VARCHAR(150),
  ADD COLUMN IF NOT EXISTS company_website          VARCHAR(200),
  ADD COLUMN IF NOT EXISTS company_tax_id           VARCHAR(100),
  ADD COLUMN IF NOT EXISTS company_logo_filename    VARCHAR(255),
  ADD COLUMN IF NOT EXISTS company_logo_mime_type   VARCHAR(100),
  ADD COLUMN IF NOT EXISTS company_logo_sha256      CHAR(64);

ALTER TABLE public.finance_settings
  DROP CONSTRAINT IF EXISTS finance_settings_logo_sha256_check,
  DROP CONSTRAINT IF EXISTS finance_settings_logo_tuple_check,
  DROP CONSTRAINT IF EXISTS finance_settings_company_address_len_check;

ALTER TABLE public.finance_settings
  ADD CONSTRAINT finance_settings_logo_sha256_check
    CHECK (company_logo_sha256 IS NULL OR company_logo_sha256 ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT finance_settings_logo_tuple_check
    CHECK (
      (company_logo_filename IS NULL AND company_logo_mime_type IS NULL AND company_logo_sha256 IS NULL)
      OR (
        company_logo_filename IS NOT NULL
        AND company_logo_filename ~ '^logo-[0-9a-f-]{36}\.(png|jpg|jpeg)$'
        AND company_logo_mime_type IN ('image/png', 'image/jpeg')
        AND company_logo_sha256 IS NOT NULL
      )
    ),
  ADD CONSTRAINT finance_settings_company_address_len_check
    CHECK (company_address IS NULL OR length(company_address) <= 1000);

-- ============================================================================
-- 2. Mirror branding columns in public.finance_setting_history
-- ============================================================================
ALTER TABLE public.finance_setting_history
  ADD COLUMN IF NOT EXISTS company_name             VARCHAR(200),
  ADD COLUMN IF NOT EXISTS company_address          TEXT,
  ADD COLUMN IF NOT EXISTS company_phone            VARCHAR(50),
  ADD COLUMN IF NOT EXISTS company_email            VARCHAR(150),
  ADD COLUMN IF NOT EXISTS company_website          VARCHAR(200),
  ADD COLUMN IF NOT EXISTS company_tax_id           VARCHAR(100),
  ADD COLUMN IF NOT EXISTS company_logo_filename    VARCHAR(255),
  ADD COLUMN IF NOT EXISTS company_logo_mime_type   VARCHAR(100),
  ADD COLUMN IF NOT EXISTS company_logo_sha256      CHAR(64);

-- Update record_finance_setting_history() to capture full branding fields
CREATE OR REPLACE FUNCTION public.record_finance_setting_history()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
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
    company_name,
    company_address,
    company_phone,
    company_email,
    company_website,
    company_tax_id,
    company_logo_filename,
    company_logo_mime_type,
    company_logo_sha256,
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
    NEW.company_name,
    NEW.company_address,
    NEW.company_phone,
    NEW.company_email,
    NEW.company_website,
    NEW.company_tax_id,
    NEW.company_logo_filename,
    NEW.company_logo_mime_type,
    NEW.company_logo_sha256,
    NEW.updated_by
  );

  RETURN NEW;
END;
$$;

-- ============================================================================
-- 3. Immutable per-document branding snapshot table
-- ============================================================================
CREATE TABLE public.document_branding_snapshots (
  snapshot_id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  document_type          VARCHAR(20) NOT NULL,
  document_id            BIGINT NOT NULL,
  settings_history_id    BIGINT NOT NULL REFERENCES public.finance_setting_history(history_id) ON DELETE RESTRICT,
  company_name           VARCHAR(200),
  company_address        TEXT,
  company_phone          VARCHAR(50),
  company_email          VARCHAR(150),
  company_website        VARCHAR(200),
  company_tax_id         VARCHAR(100),
  company_logo_filename  VARCHAR(255),
  company_logo_mime_type VARCHAR(100),
  company_logo_sha256    CHAR(64),
  captured_by            BIGINT REFERENCES public.users(user_id) ON DELETE RESTRICT,
  captured_at            TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT dbs_document_unique
    UNIQUE (document_type, document_id),
  CONSTRAINT dbs_document_type_check
    CHECK (document_type IN ('DESIGN', 'QUOTATION', 'INVOICE')),
  CONSTRAINT dbs_document_id_check
    CHECK (document_id > 0),
  CONSTRAINT dbs_logo_sha256_check
    CHECK (company_logo_sha256 IS NULL OR company_logo_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT dbs_logo_tuple_check
    CHECK (
      (company_logo_filename IS NULL AND company_logo_mime_type IS NULL AND company_logo_sha256 IS NULL)
      OR (
        company_logo_filename IS NOT NULL
        AND company_logo_filename ~ '^logo-[0-9a-f-]{36}\.(png|jpg|jpeg)$'
        AND company_logo_mime_type IN ('image/png', 'image/jpeg')
        AND company_logo_sha256 IS NOT NULL
      )
    )
);

CREATE OR REPLACE FUNCTION public.prevent_branding_snapshot_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Document branding snapshots are immutable'
    USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER trg_dbs_immutable
  BEFORE UPDATE OR DELETE ON public.document_branding_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.prevent_branding_snapshot_mutation();

CREATE TRIGGER trg_dbs_no_truncate
  BEFORE TRUNCATE ON public.document_branding_snapshots
  FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_branding_snapshot_mutation();

-- ============================================================================
-- 4. SECURITY DEFINER Snapshot Capture RPC
-- ============================================================================
-- Note on actor context:
--   app.current_user_id is a transaction-local GUC set by the application from
--   req.session.user.userId. It is application-provided actor context, NOT an
--   independently authenticated PostgreSQL identity, and does not prevent a party
--   with arbitrary SQL access under the shared signboard_app credential from
--   spoofing actor context.
CREATE OR REPLACE FUNCTION public.capture_document_branding_snapshot(
  p_document_type VARCHAR(20),
  p_document_id   BIGINT
)
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_actor_raw      TEXT;
  v_actor_id       BIGINT;
  v_is_active      BOOLEAN;
  v_role_name      VARCHAR(50);
  v_doc_type       VARCHAR(20);
  v_project_id     BIGINT;
  v_project_status VARCHAR(20);
  v_assigned       BOOLEAN;
  v_hist           public.finance_setting_history%ROWTYPE;
  v_snapshot_id    BIGINT;
BEGIN
  v_actor_raw := NULLIF(btrim(current_setting('app.current_user_id', true)), '');
  IF v_actor_raw IS NULL OR v_actor_raw !~ '^\d+$' THEN
    RAISE EXCEPTION 'Trusted session actor (app.current_user_id) is required'
      USING ERRCODE = '42501';
  END IF;
  v_actor_id := v_actor_raw::BIGINT;

  SELECT u.is_active, r.role_name
    INTO v_is_active, v_role_name
    FROM public.users u
    JOIN public.roles r ON r.role_id = u.role_id
   WHERE u.user_id = v_actor_id;

  IF NOT FOUND OR v_is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'Actor is not an active ERP user'
      USING ERRCODE = '42501';
  END IF;

  v_doc_type := upper(btrim(COALESCE(p_document_type, '')));
  IF v_doc_type NOT IN ('DESIGN', 'QUOTATION', 'INVOICE') THEN
    RAISE EXCEPTION 'Unsupported document_type for branding snapshot: %', p_document_type
      USING ERRCODE = '22023';
  END IF;

  IF p_document_id IS NULL OR p_document_id <= 0 THEN
    RAISE EXCEPTION 'Valid positive document_id is required'
      USING ERRCODE = '22023';
  END IF;

  IF v_doc_type = 'DESIGN' THEN
    SELECT dv.project_id
      INTO v_project_id
      FROM public.design_versions dv
     WHERE dv.design_id = p_document_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Design version (%) not found', p_document_id
        USING ERRCODE = 'P0002';
    END IF;

    SELECT p.project_status
      INTO v_project_status
      FROM public.projects p
     WHERE p.project_id = v_project_id;

    IF NOT FOUND OR v_project_status IS DISTINCT FROM 'ACTIVE' THEN
      RAISE EXCEPTION 'Design branding snapshot requires an ACTIVE parent project'
        USING ERRCODE = '42501';
    END IF;

    IF v_role_name = 'OWNER' THEN
      NULL;
    ELSIF v_role_name = 'PROJECT_MANAGER' THEN
      SELECT EXISTS (
        SELECT 1
          FROM public.project_assignments pa
         WHERE pa.project_id = v_project_id
           AND pa.user_id = v_actor_id
           AND pa.ended_at IS NULL
      ) INTO v_assigned;

      IF NOT v_assigned THEN
        RAISE EXCEPTION 'PROJECT_MANAGER is not actively assigned to project (%)', v_project_id
          USING ERRCODE = '42501';
      END IF;
    ELSE
      RAISE EXCEPTION 'Only OWNER or actively assigned PROJECT_MANAGER may capture DESIGN branding snapshots'
        USING ERRCODE = '42501';
    END IF;

  ELSIF v_doc_type = 'QUOTATION' THEN
    IF v_role_name NOT IN ('OWNER', 'ACCOUNTS') THEN
      RAISE EXCEPTION 'Only OWNER or ACCOUNTS may capture QUOTATION branding snapshots'
        USING ERRCODE = '42501';
    END IF;

    SELECT q.project_id
      INTO v_project_id
      FROM public.quotations q
     WHERE q.quotation_id = p_document_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Quotation (%) not found', p_document_id
        USING ERRCODE = 'P0002';
    END IF;

  ELSIF v_doc_type = 'INVOICE' THEN
    IF v_role_name NOT IN ('OWNER', 'ACCOUNTS') THEN
      RAISE EXCEPTION 'Only OWNER or ACCOUNTS may capture INVOICE branding snapshots'
        USING ERRCODE = '42501';
    END IF;

    SELECT i.project_id
      INTO v_project_id
      FROM public.invoices i
     WHERE i.invoice_id = p_document_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Invoice (%) not found', p_document_id
        USING ERRCODE = 'P0002';
    END IF;
  END IF;

  -- Serialize concurrent snapshot creation / duplicate requests per document
  PERFORM pg_advisory_xact_lock(
    hashtextextended('sbl-brand-snap:' || v_doc_type || ':' || p_document_id::TEXT, 0)
  );

  -- Return existing snapshot ID without modifying the immutable record
  SELECT dbs.snapshot_id
    INTO v_snapshot_id
    FROM public.document_branding_snapshots dbs
   WHERE dbs.document_type = v_doc_type
     AND dbs.document_id = p_document_id;

  IF FOUND THEN
    RETURN v_snapshot_id;
  END IF;

  -- Require an initialized Finance Settings history record (never fabricate branding)
  SELECT fsh.*
    INTO v_hist
    FROM public.finance_setting_history fsh
   WHERE fsh.settings_id = 1
   ORDER BY fsh.changed_at DESC, fsh.history_id DESC
   LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Finance Settings have not been initialized; a valid Finance Settings history record is required before capturing a branding snapshot.'
      USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.document_branding_snapshots (
    document_type,
    document_id,
    settings_history_id,
    company_name,
    company_address,
    company_phone,
    company_email,
    company_website,
    company_tax_id,
    company_logo_filename,
    company_logo_mime_type,
    company_logo_sha256,
    captured_by
  )
  VALUES (
    v_doc_type,
    p_document_id,
    v_hist.history_id,
    v_hist.company_name,
    v_hist.company_address,
    v_hist.company_phone,
    v_hist.company_email,
    v_hist.company_website,
    v_hist.company_tax_id,
    v_hist.company_logo_filename,
    v_hist.company_logo_mime_type,
    v_hist.company_logo_sha256,
    v_actor_id
  )
  RETURNING snapshot_id INTO v_snapshot_id;

  RETURN v_snapshot_id;
END;
$$;

-- Ensure SECURITY DEFINER ownership stays with signboard_function_owner
GRANT CREATE ON SCHEMA public TO signboard_function_owner;
ALTER FUNCTION public.record_finance_setting_history() OWNER TO signboard_function_owner;
ALTER FUNCTION public.capture_document_branding_snapshot(VARCHAR, BIGINT) OWNER TO signboard_function_owner;
REVOKE CREATE ON SCHEMA public FROM signboard_function_owner;

REVOKE ALL ON FUNCTION public.record_finance_setting_history() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.prevent_branding_snapshot_mutation() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.capture_document_branding_snapshot(VARCHAR, BIGINT) FROM PUBLIC;

-- ============================================================================
-- Hardening: enforce complete and canonical logo metadata
-- ============================================================================

ALTER TABLE public.finance_settings
  DROP CONSTRAINT IF EXISTS finance_settings_logo_tuple_check;

ALTER TABLE public.finance_settings
  ADD CONSTRAINT finance_settings_logo_tuple_check
  CHECK (
    (
      company_logo_filename IS NULL
      AND company_logo_mime_type IS NULL
      AND company_logo_sha256 IS NULL
    )
    OR
    (
      company_logo_filename IS NOT NULL
      AND company_logo_filename ~
       '^logo-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.](png|jpg|jpeg)$'
      AND company_logo_mime_type IS NOT NULL
      AND company_logo_mime_type IN ('image/png', 'image/jpeg')
      AND company_logo_sha256 IS NOT NULL
      AND company_logo_sha256 ~ '^[0-9a-f]{64}$'
    )
  );

ALTER TABLE public.document_branding_snapshots
  DROP CONSTRAINT IF EXISTS dbs_logo_tuple_check;

ALTER TABLE public.document_branding_snapshots
  ADD CONSTRAINT dbs_logo_tuple_check
  CHECK (
    (
      company_logo_filename IS NULL
      AND company_logo_mime_type IS NULL
      AND company_logo_sha256 IS NULL
    )
    OR
    (
      company_logo_filename IS NOT NULL
      AND company_logo_filename ~
       '^logo-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.](png|jpg|jpeg)$'
      AND company_logo_mime_type IS NOT NULL
      AND company_logo_mime_type IN ('image/png', 'image/jpeg')
      AND company_logo_sha256 IS NOT NULL
      AND company_logo_sha256 ~ '^[0-9a-f]{64}$'
    )
  );
COMMIT;
