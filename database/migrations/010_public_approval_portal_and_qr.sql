-- 010_public_approval_portal_and_qr.sql
-- Phase 3: Secure Public QR Approval Portal (Design & Quotation)
--
-- DESIGN PRINCIPLES:
--   * Strictly additive: does NOT modify design_versions, quotations, or projects
--     status/workflow triggers from Migrations 003, 005, 006, 007, 008, or 009.
--   * Plaintext approval tokens are NEVER stored at rest; only SHA-256 hex digests
--     are stored in public.approval_links.token_hash.
--   * Public customer decisions are stored in an isolated, strictly immutable
--     table (public.customer_approval_decisions) and NEVER automatically advance
--     project stages or update design_versions / quotations.
--   * Internal acknowledgements live in public.customer_decision_acknowledgements
--     so customer_approval_decisions requires zero UPDATE privileges.
--   * All mutations to approval_links, customer_approval_decisions, and
--     approval_link_events flow through SECURITY DEFINER functions owned by
--     signboard_function_owner with fixed search_path.
--
-- Apply as DBA ONLY after explicit approval. DO NOT run as signboard_app.

BEGIN;

-- ============================================================================
-- 0. Migration Preconditions
-- ============================================================================
DO $$
DECLARE
  v_missing_tables TEXT[];
BEGIN
  SELECT ARRAY_AGG(u.tbl)
    INTO v_missing_tables
    FROM unnest(ARRAY[
      'projects',
      'design_versions',
      'quotations',
      'users',
      'roles'
    ]) AS u(tbl)
   WHERE to_regclass(format('public.%I', u.tbl)) IS NULL;

  IF v_missing_tables IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 010 precondition failed: missing table(s): %',
      array_to_string(v_missing_tables, ', ');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_app') THEN
    RAISE EXCEPTION 'Migration 010 precondition failed: role signboard_app is missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signboard_function_owner') THEN
    RAISE EXCEPTION 'Migration 010 precondition failed: role signboard_function_owner is missing';
  END IF;

  IF to_regclass('public.approval_links') IS NOT NULL
     OR to_regclass('public.customer_approval_decisions') IS NOT NULL
     OR to_regclass('public.customer_decision_acknowledgements') IS NOT NULL
     OR to_regclass('public.approval_link_events') IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 010 precondition failed: one or more Phase 3 tables already exist';
  END IF;
END;
$$;

-- ============================================================================
-- 1. Ensure Composite Document/Version Unique Constraints Exist
-- ============================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND t.relname = 'design_versions'
       AND c.contype IN ('u', 'p')
       AND (
         SELECT ARRAY_AGG(a.attname::text ORDER BY u.ord)
           FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
           JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = u.attnum
       ) = ARRAY['project_id', 'design_id', 'version_number']
  ) THEN
    ALTER TABLE public.design_versions
      ADD CONSTRAINT design_versions_project_design_version_unique
      UNIQUE (project_id, design_id, version_number);
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND t.relname = 'quotations'
       AND c.contype IN ('u', 'p')
       AND (
         SELECT ARRAY_AGG(a.attname::text ORDER BY u.ord)
           FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
           JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = u.attnum
       ) = ARRAY['project_id', 'quotation_id', 'version_number']
  ) THEN
    ALTER TABLE public.quotations
      ADD CONSTRAINT quotations_project_quotation_version_unique
      UNIQUE (project_id, quotation_id, version_number);
  END IF;
END;
$$;

-- ============================================================================
-- 2. public.approval_links
-- ============================================================================
CREATE TABLE public.approval_links (
  link_id        BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  resource_type  VARCHAR(20) NOT NULL,
  project_id     BIGINT NOT NULL REFERENCES public.projects(project_id) ON DELETE RESTRICT,
  design_id      BIGINT,
  quotation_id   BIGINT,
  version_number INTEGER NOT NULL,
  token_hash     CHAR(64) NOT NULL,
  status         VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  expires_at     TIMESTAMPTZ NOT NULL,
  created_by     BIGINT NOT NULL REFERENCES public.users(user_id) ON DELETE RESTRICT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  used_at        TIMESTAMPTZ,
  revoked_by     BIGINT REFERENCES public.users(user_id) ON DELETE RESTRICT,
  revoked_at     TIMESTAMPTZ,
  revoke_reason  TEXT,

  CONSTRAINT approval_links_token_hash_unique
    UNIQUE (token_hash),
  CONSTRAINT approval_links_identity_unique
    UNIQUE (link_id, resource_type, project_id, version_number),
  CONSTRAINT approval_links_design_version_fk
    FOREIGN KEY (project_id, design_id, version_number)
    REFERENCES public.design_versions (project_id, design_id, version_number)
    ON DELETE RESTRICT,
  CONSTRAINT approval_links_quotation_version_fk
    FOREIGN KEY (project_id, quotation_id, version_number)
    REFERENCES public.quotations (project_id, quotation_id, version_number)
    ON DELETE RESTRICT,
  CONSTRAINT approval_links_resource_type_check
    CHECK (resource_type IN ('DESIGN', 'QUOTATION')),
  CONSTRAINT approval_links_resource_exclusivity_check
    CHECK (
      (resource_type = 'DESIGN' AND design_id IS NOT NULL AND quotation_id IS NULL)
      OR (resource_type = 'QUOTATION' AND quotation_id IS NOT NULL AND design_id IS NULL)
    ),
  CONSTRAINT approval_links_version_check
    CHECK (version_number > 0),
  CONSTRAINT approval_links_token_hash_hex_check
    CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT approval_links_status_check
    CHECK (status IN ('ACTIVE', 'USED', 'EXPIRED', 'REVOKED')),
  CONSTRAINT approval_links_expiry_check
    CHECK (expires_at > created_at),
  CONSTRAINT approval_links_used_check
    CHECK (
      (status = 'USED' AND used_at IS NOT NULL)
      OR (status <> 'USED' AND used_at IS NULL)
    ),
  CONSTRAINT approval_links_revocation_check
    CHECK (
      (status = 'REVOKED' AND revoked_by IS NOT NULL AND revoked_at IS NOT NULL)
      OR (status <> 'REVOKED' AND revoked_by IS NULL AND revoked_at IS NULL AND revoke_reason IS NULL)
    ),
  CONSTRAINT approval_links_revoke_reason_len_check
    CHECK (revoke_reason IS NULL OR length(revoke_reason) <= 1000)
);

CREATE UNIQUE INDEX uq_approval_links_active_design
  ON public.approval_links (design_id)
  WHERE status = 'ACTIVE' AND resource_type = 'DESIGN';

CREATE UNIQUE INDEX uq_approval_links_active_quotation
  ON public.approval_links (quotation_id)
  WHERE status = 'ACTIVE' AND resource_type = 'QUOTATION';

CREATE INDEX idx_approval_links_project_created
  ON public.approval_links (project_id, created_at DESC, link_id DESC);

CREATE INDEX idx_approval_links_design
  ON public.approval_links (design_id, created_at DESC)
  WHERE design_id IS NOT NULL;

CREATE INDEX idx_approval_links_quotation
  ON public.approval_links (quotation_id, created_at DESC)
  WHERE quotation_id IS NOT NULL;

-- ============================================================================
-- 3. public.customer_approval_decisions (strictly immutable)
-- ============================================================================
CREATE TABLE public.customer_approval_decisions (
  decision_id       BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  link_id           BIGINT NOT NULL,
  resource_type     VARCHAR(20) NOT NULL,
  project_id        BIGINT NOT NULL,
  design_id         BIGINT,
  quotation_id      BIGINT,
  version_number    INTEGER NOT NULL,
  decision          VARCHAR(30) NOT NULL,
  customer_comment  TEXT,
  submitted_ip_hash CHAR(64),
  user_agent        VARCHAR(500),
  submitted_at      TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT cad_link_unique
    UNIQUE (link_id),
  CONSTRAINT cad_link_identity_fk
    FOREIGN KEY (link_id, resource_type, project_id, version_number)
    REFERENCES public.approval_links (link_id, resource_type, project_id, version_number)
    ON DELETE RESTRICT,
  CONSTRAINT cad_design_version_fk
    FOREIGN KEY (project_id, design_id, version_number)
    REFERENCES public.design_versions (project_id, design_id, version_number)
    ON DELETE RESTRICT,
  CONSTRAINT cad_quotation_version_fk
    FOREIGN KEY (project_id, quotation_id, version_number)
    REFERENCES public.quotations (project_id, quotation_id, version_number)
    ON DELETE RESTRICT,
  CONSTRAINT cad_resource_type_check
    CHECK (resource_type IN ('DESIGN', 'QUOTATION')),
  CONSTRAINT cad_resource_exclusivity_check
    CHECK (
      (resource_type = 'DESIGN' AND design_id IS NOT NULL AND quotation_id IS NULL)
      OR (resource_type = 'QUOTATION' AND quotation_id IS NOT NULL AND design_id IS NULL)
    ),
  CONSTRAINT cad_decision_check
    CHECK (
      (resource_type = 'DESIGN' AND decision IN ('APPROVE', 'REJECT', 'REQUEST_REVISION'))
      OR (resource_type = 'QUOTATION' AND decision IN ('ACCEPT', 'REJECT', 'REQUEST_REVISION'))
    ),
  CONSTRAINT cad_comment_len_check
    CHECK (customer_comment IS NULL OR length(customer_comment) <= 2000),
  CONSTRAINT cad_ip_hash_hex_check
    CHECK (submitted_ip_hash IS NULL OR submitted_ip_hash ~ '^[0-9a-f]{64}$')
);

CREATE INDEX idx_cad_project_submitted
  ON public.customer_approval_decisions (project_id, submitted_at DESC, decision_id DESC);

CREATE INDEX idx_cad_design
  ON public.customer_approval_decisions (design_id, submitted_at DESC)
  WHERE design_id IS NOT NULL;

CREATE INDEX idx_cad_quotation
  ON public.customer_approval_decisions (quotation_id, submitted_at DESC)
  WHERE quotation_id IS NOT NULL;

-- ============================================================================
-- 4. public.customer_decision_acknowledgements (append-only internal review)
-- ============================================================================
CREATE TABLE public.customer_decision_acknowledgements (
  acknowledgement_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  decision_id        BIGINT NOT NULL UNIQUE
    REFERENCES public.customer_approval_decisions(decision_id) ON DELETE RESTRICT,
  acknowledged_by    BIGINT NOT NULL REFERENCES public.users(user_id) ON DELETE RESTRICT,
  acknowledged_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  notes              TEXT,

  CONSTRAINT cda_notes_len_check
    CHECK (notes IS NULL OR length(notes) <= 1000)
);

-- ============================================================================
-- 5. public.approval_link_events (strictly immutable audit log)
-- ============================================================================
CREATE TABLE public.approval_link_events (
  event_id      BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  link_id       BIGINT REFERENCES public.approval_links(link_id) ON DELETE RESTRICT,
  event_type    VARCHAR(40) NOT NULL,
  actor_user_id BIGINT REFERENCES public.users(user_id) ON DELETE RESTRICT,
  ip_hash       CHAR(64),
  user_agent    VARCHAR(500),
  metadata      JSONB,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT ale_event_type_check
    CHECK (event_type IN (
      'CREATED',
      'ROTATED',
      'VIEWED',
      'FILE_VIEWED',
      'DECISION_SUBMITTED',
      'REVOKED',
      'EXPIRED_ACCESS',
      'INVALID_ACCESS',
      'RATE_LIMITED'
    )),
  CONSTRAINT ale_ip_hash_hex_check
    CHECK (ip_hash IS NULL OR ip_hash ~ '^[0-9a-f]{64}$')
);

CREATE INDEX idx_ale_link_created
  ON public.approval_link_events (link_id, created_at DESC, event_id DESC);

CREATE INDEX idx_ale_event_type_created
  ON public.approval_link_events (event_type, created_at DESC);

-- ============================================================================
-- 6. Immutability & Integrity Triggers
-- ============================================================================
CREATE OR REPLACE FUNCTION public.prevent_approval_record_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Public approval audit and decision records are immutable'
    USING ERRCODE = '42501';
END;
$$;

CREATE OR REPLACE FUNCTION public.validate_customer_decision_parent()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_link public.approval_links%ROWTYPE;
BEGIN
  SELECT *
    INTO v_link
    FROM public.approval_links
   WHERE link_id = NEW.link_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Approval link (%) does not exist', NEW.link_id;
  END IF;

  IF NEW.resource_type IS DISTINCT FROM v_link.resource_type
     OR NEW.project_id IS DISTINCT FROM v_link.project_id
     OR NEW.design_id IS DISTINCT FROM v_link.design_id
     OR NEW.quotation_id IS DISTINCT FROM v_link.quotation_id
     OR NEW.version_number IS DISTINCT FROM v_link.version_number THEN
    RAISE EXCEPTION 'Customer decision identity does not match parent approval link'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.validate_decision_acknowledgement()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_actor_raw TEXT;
  v_actor_id BIGINT;
  v_is_active BOOLEAN;
  v_role_name VARCHAR(50);
  v_resource_type VARCHAR(20);
BEGIN
  v_actor_raw := NULLIF(btrim(current_setting('app.current_user_id', true)), '');
  IF v_actor_raw IS NULL OR v_actor_raw !~ '^\d+$' THEN
    RAISE EXCEPTION 'Trusted session actor (app.current_user_id) is required'
      USING ERRCODE = '42501';
  END IF;
  v_actor_id := v_actor_raw::BIGINT;

  IF NEW.acknowledged_by IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'Acknowledgement actor does not match trusted session actor'
      USING ERRCODE = '42501';
  END IF;

  SELECT u.is_active, r.role_name
    INTO v_is_active, v_role_name
    FROM public.users u
    JOIN public.roles r ON r.role_id = u.role_id
   WHERE u.user_id = v_actor_id;

  IF NOT FOUND OR v_is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'Acknowledgement actor is not an active ERP user'
      USING ERRCODE = '42501';
  END IF;

  SELECT resource_type
    INTO v_resource_type
    FROM public.customer_approval_decisions
   WHERE decision_id = NEW.decision_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Customer decision (%) not found', NEW.decision_id;
  END IF;

  IF v_resource_type = 'DESIGN' AND v_role_name <> 'OWNER' THEN
    RAISE EXCEPTION 'Only an active OWNER may acknowledge design customer decisions'
      USING ERRCODE = '42501';
  END IF;

  IF v_resource_type = 'QUOTATION' AND v_role_name NOT IN ('OWNER', 'ACCOUNTS') THEN
    RAISE EXCEPTION 'Only active OWNER or ACCOUNTS may acknowledge quotation customer decisions'
      USING ERRCODE = '42501';
  END IF;

  NEW.acknowledged_at := CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_cad_validate_parent
  BEFORE INSERT ON public.customer_approval_decisions
  FOR EACH ROW EXECUTE FUNCTION public.validate_customer_decision_parent();

CREATE TRIGGER trg_cad_immutable
  BEFORE UPDATE OR DELETE ON public.customer_approval_decisions
  FOR EACH ROW EXECUTE FUNCTION public.prevent_approval_record_mutation();

CREATE TRIGGER trg_cad_no_truncate
  BEFORE TRUNCATE ON public.customer_approval_decisions
  FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_approval_record_mutation();

CREATE TRIGGER trg_cda_validate
  BEFORE INSERT ON public.customer_decision_acknowledgements
  FOR EACH ROW EXECUTE FUNCTION public.validate_decision_acknowledgement();

CREATE TRIGGER trg_cda_immutable
  BEFORE UPDATE OR DELETE ON public.customer_decision_acknowledgements
  FOR EACH ROW EXECUTE FUNCTION public.prevent_approval_record_mutation();

CREATE TRIGGER trg_cda_no_truncate
  BEFORE TRUNCATE ON public.customer_decision_acknowledgements
  FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_approval_record_mutation();

CREATE TRIGGER trg_ale_immutable
  BEFORE UPDATE OR DELETE ON public.approval_link_events
  FOR EACH ROW EXECUTE FUNCTION public.prevent_approval_record_mutation();

CREATE TRIGGER trg_ale_no_truncate
  BEFORE TRUNCATE ON public.approval_link_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_approval_record_mutation();

CREATE TRIGGER trg_approval_links_no_delete
  BEFORE DELETE ON public.approval_links
  FOR EACH ROW EXECUTE FUNCTION public.prevent_approval_record_mutation();

CREATE TRIGGER trg_approval_links_no_truncate
  BEFORE TRUNCATE ON public.approval_links
  FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_approval_record_mutation();

-- ============================================================================
-- 7. Secure SECURITY DEFINER Workflows
-- ============================================================================
CREATE OR REPLACE FUNCTION public.create_or_rotate_approval_link(
  p_resource_type VARCHAR(20),
  p_resource_id   BIGINT,
  p_token_hash    CHAR(64),
  p_ttl_days      INTEGER DEFAULT 14
)
RETURNS TABLE (
  link_id        BIGINT,
  resource_type  VARCHAR(20),
  project_id     BIGINT,
  design_id      BIGINT,
  quotation_id   BIGINT,
  version_number INTEGER,
  status         VARCHAR(20),
  expires_at     TIMESTAMPTZ,
  created_at     TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_actor_raw    TEXT;
  v_actor_id     BIGINT;
  v_is_active    BOOLEAN;
  v_role_name    VARCHAR(50);
  v_project_id   BIGINT;
  v_design_id    BIGINT := NULL;
  v_quotation_id BIGINT := NULL;
  v_version      INTEGER;
  v_doc_status   VARCHAR(20);
  v_valid_until  DATE;
  v_now          TIMESTAMPTZ := CURRENT_TIMESTAMP;
  v_ttl_days     INTEGER := LEAST(GREATEST(COALESCE(p_ttl_days, 14), 1), 14);
  v_expires_at   TIMESTAMPTZ;
  v_valid_cap    TIMESTAMPTZ;
  v_rotated_cnt  INTEGER := 0;
  v_new_link_id  BIGINT;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Token hash must be a 64-character lowercase SHA-256 hex digest'
      USING ERRCODE = '22023';
  END IF;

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

  v_expires_at := v_now + make_interval(days => v_ttl_days);

  IF p_resource_type = 'DESIGN' THEN
    IF v_role_name <> 'OWNER' THEN
      RAISE EXCEPTION 'Only an active OWNER may create or rotate design approval links'
        USING ERRCODE = '42501';
    END IF;

    -- Read design version identity without requiring UPDATE privilege on design_versions
    SELECT dv.project_id, dv.design_id, dv.version_number, dv.approval_status
      INTO v_project_id, v_design_id, v_version, v_doc_status
      FROM public.design_versions dv
     WHERE dv.design_id = p_resource_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Design version (%) not found', p_resource_id
        USING ERRCODE = 'P0002';
    END IF;

    -- Serialize concurrent rotation, submission, and new-version revocation per (resource_type, project_id)
    PERFORM pg_advisory_xact_lock(hashtextextended('sbl-approval-proj:DESIGN:' || v_project_id::TEXT, 0));

    -- Re-verify status under the advisory lock
    SELECT dv.approval_status
      INTO v_doc_status
      FROM public.design_versions dv
     WHERE dv.design_id = p_resource_id;

    IF v_doc_status IS DISTINCT FROM 'PENDING' THEN
      RAISE EXCEPTION 'Design approval link can only be created when status is PENDING (current: %)', v_doc_status
        USING ERRCODE = '23514';
    END IF;

    -- Revoke any prior ACTIVE link for this design version (or older versions in same project)
    WITH revoked AS (
      UPDATE public.approval_links al
         SET status = 'REVOKED',
             revoked_by = v_actor_id,
             revoked_at = v_now,
             revoke_reason = 'Superseded by newly issued approval link'
       WHERE al.resource_type = 'DESIGN'
         AND al.project_id = v_project_id
         AND al.status = 'ACTIVE'
      RETURNING al.link_id
    )
    INSERT INTO public.approval_link_events (link_id, event_type, actor_user_id, metadata)
    SELECT r.link_id, 'ROTATED', v_actor_id, jsonb_build_object('reason', 'superseded')
      FROM revoked r;

    GET DIAGNOSTICS v_rotated_cnt = ROW_COUNT;

  ELSIF p_resource_type = 'QUOTATION' THEN
    IF v_role_name NOT IN ('OWNER', 'ACCOUNTS') THEN
      RAISE EXCEPTION 'Only active OWNER or ACCOUNTS may create or rotate quotation approval links'
        USING ERRCODE = '42501';
    END IF;

    SELECT q.project_id, q.quotation_id, q.version_number, q.quotation_status, q.valid_until
      INTO v_project_id, v_quotation_id, v_version, v_doc_status, v_valid_until
      FROM public.quotations q
     WHERE q.quotation_id = p_resource_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Quotation (%) not found', p_resource_id
        USING ERRCODE = 'P0002';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('sbl-approval-proj:QUOTATION:' || v_project_id::TEXT, 0));

    SELECT q.quotation_status, q.valid_until
      INTO v_doc_status, v_valid_until
      FROM public.quotations q
     WHERE q.quotation_id = p_resource_id;

    IF v_doc_status IS DISTINCT FROM 'SENT' THEN
      RAISE EXCEPTION 'Quotation approval link can only be created when status is SENT (current: %)', v_doc_status
        USING ERRCODE = '23514';
    END IF;

    -- Cap expiry by quotation valid_until (end of day Asia/Colombo) when set
    IF v_valid_until IS NOT NULL THEN
      v_valid_cap := ((v_valid_until::TEXT || ' 23:59:59')::TIMESTAMP AT TIME ZONE 'Asia/Colombo');
      IF v_valid_cap <= v_now THEN
        RAISE EXCEPTION 'Cannot create approval link: quotation validity date (%) has already passed', v_valid_until
          USING ERRCODE = '23514';
      END IF;
      v_expires_at := LEAST(v_expires_at, v_valid_cap);
    END IF;

    WITH revoked AS (
      UPDATE public.approval_links al
         SET status = 'REVOKED',
             revoked_by = v_actor_id,
             revoked_at = v_now,
             revoke_reason = 'Superseded by newly issued approval link'
       WHERE al.resource_type = 'QUOTATION'
         AND al.project_id = v_project_id
         AND al.status = 'ACTIVE'
      RETURNING al.link_id
    )
    INSERT INTO public.approval_link_events (link_id, event_type, actor_user_id, metadata)
    SELECT r.link_id, 'ROTATED', v_actor_id, jsonb_build_object('reason', 'superseded')
      FROM revoked r;

    GET DIAGNOSTICS v_rotated_cnt = ROW_COUNT;

  ELSE
    RAISE EXCEPTION 'Unsupported approval resource_type: %', p_resource_type
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.approval_links (
    resource_type, project_id, design_id, quotation_id,
    version_number, token_hash, status, expires_at, created_by, created_at
  )
  VALUES (
    p_resource_type, v_project_id, v_design_id, v_quotation_id,
    v_version, p_token_hash, 'ACTIVE', v_expires_at, v_actor_id, v_now
  )
  RETURNING public.approval_links.link_id INTO v_new_link_id;

  INSERT INTO public.approval_link_events (link_id, event_type, actor_user_id, metadata)
  VALUES (
    v_new_link_id,
    'CREATED',
    v_actor_id,
    jsonb_build_object('rotated_previous_count', v_rotated_cnt, 'expires_at', v_expires_at)
  );

  RETURN QUERY
  SELECT al.link_id, al.resource_type, al.project_id, al.design_id, al.quotation_id,
         al.version_number, al.status, al.expires_at, al.created_at
    FROM public.approval_links al
   WHERE al.link_id = v_new_link_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.revoke_approval_link(
  p_link_id BIGINT,
  p_reason  TEXT DEFAULT NULL
)
RETURNS TABLE (
  link_id    BIGINT,
  status     VARCHAR(20),
  revoked_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_actor_raw     TEXT;
  v_actor_id      BIGINT;
  v_is_active     BOOLEAN;
  v_role_name     VARCHAR(50);
  v_resource_type VARCHAR(20);
  v_status        VARCHAR(20);
  v_now           TIMESTAMPTZ := CURRENT_TIMESTAMP;
  v_clean_reason  TEXT := NULLIF(btrim(COALESCE(p_reason, '')), '');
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

  SELECT al.resource_type, al.status
    INTO v_resource_type, v_status
    FROM public.approval_links al
   WHERE al.link_id = p_link_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Approval link (%) not found', p_link_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_resource_type = 'DESIGN' AND v_role_name <> 'OWNER' THEN
    RAISE EXCEPTION 'Only an active OWNER may revoke design approval links'
      USING ERRCODE = '42501';
  END IF;

  IF v_resource_type = 'QUOTATION' AND v_role_name NOT IN ('OWNER', 'ACCOUNTS') THEN
    RAISE EXCEPTION 'Only active OWNER or ACCOUNTS may revoke quotation approval links'
      USING ERRCODE = '42501';
  END IF;

  IF v_status IS DISTINCT FROM 'ACTIVE' THEN
    RAISE EXCEPTION 'Only ACTIVE approval links can be revoked (current: %)', v_status
      USING ERRCODE = '23514';
  END IF;

  UPDATE public.approval_links al
     SET status = 'REVOKED',
         revoked_by = v_actor_id,
         revoked_at = v_now,
         revoke_reason = v_clean_reason
   WHERE al.link_id = p_link_id;

  INSERT INTO public.approval_link_events (link_id, event_type, actor_user_id, metadata)
  VALUES (p_link_id, 'REVOKED', v_actor_id, jsonb_build_object('reason', v_clean_reason));

  RETURN QUERY
  SELECT al.link_id, al.status, al.revoked_at
    FROM public.approval_links al
   WHERE al.link_id = p_link_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.submit_public_approval_decision(
  p_token_hash       CHAR(64),
  p_decision         VARCHAR(30),
  p_customer_comment TEXT DEFAULT NULL,
  p_ip_hash          CHAR(64) DEFAULT NULL,
  p_user_agent       VARCHAR(500) DEFAULT NULL
)
RETURNS TABLE (
  outcome        VARCHAR(30),
  decision_id    BIGINT,
  link_id        BIGINT,
  resource_type  VARCHAR(20),
  project_id     BIGINT,
  design_id      BIGINT,
  quotation_id   BIGINT,
  version_number INTEGER,
  decision       VARCHAR(30),
  submitted_at   TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_link          public.approval_links%ROWTYPE;
  v_now           TIMESTAMPTZ := clock_timestamp();
  v_doc_status    VARCHAR(20);
  v_valid_until   DATE;
  v_newer_exists  BOOLEAN;
  v_decision_id   BIGINT;
  v_clean_comment TEXT := NULLIF(btrim(COALESCE(p_customer_comment, '')), '');
  v_clean_ua      VARCHAR(500) := CASE WHEN p_user_agent IS NULL THEN NULL ELSE left(p_user_agent, 500) END;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    INSERT INTO public.approval_link_events (link_id, event_type, ip_hash, user_agent)
    VALUES (NULL, 'INVALID_ACCESS', p_ip_hash, v_clean_ua);
    RETURN QUERY SELECT 'INVALID'::VARCHAR(30), NULL::BIGINT, NULL::BIGINT, NULL::VARCHAR(20),
                        NULL::BIGINT, NULL::BIGINT, NULL::BIGINT, NULL::INTEGER,
                        NULL::VARCHAR(30), NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  -- Lookup link first to acquire project-level advisory lock in consistent order
  SELECT *
    INTO v_link
    FROM public.approval_links al
   WHERE al.token_hash = p_token_hash;

  IF NOT FOUND THEN
    INSERT INTO public.approval_link_events (link_id, event_type, ip_hash, user_agent)
    VALUES (NULL, 'INVALID_ACCESS', p_ip_hash, v_clean_ua);
    RETURN QUERY SELECT 'INVALID'::VARCHAR(30), NULL::BIGINT, NULL::BIGINT, NULL::VARCHAR(20),
                        NULL::BIGINT, NULL::BIGINT, NULL::BIGINT, NULL::INTEGER,
                        NULL::VARCHAR(30), NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended('sbl-approval-proj:' || v_link.resource_type || ':' || v_link.project_id::TEXT, 0)
  );

  SELECT *
    INTO v_link
    FROM public.approval_links al
   WHERE al.link_id = v_link.link_id
   FOR UPDATE;

  IF v_link.status <> 'ACTIVE' THEN
    INSERT INTO public.approval_link_events (link_id, event_type, ip_hash, user_agent, metadata)
    VALUES (v_link.link_id, 'INVALID_ACCESS', p_ip_hash, v_clean_ua, jsonb_build_object('reason', 'not_active'));
    RETURN QUERY SELECT 'INVALID'::VARCHAR(30), NULL::BIGINT, NULL::BIGINT, NULL::VARCHAR(20),
                        NULL::BIGINT, NULL::BIGINT, NULL::BIGINT, NULL::INTEGER,
                        NULL::VARCHAR(30), NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  IF v_link.expires_at <= v_now THEN
    UPDATE public.approval_links
       SET status = 'EXPIRED'
     WHERE public.approval_links.link_id = v_link.link_id;
    INSERT INTO public.approval_link_events (link_id, event_type, ip_hash, user_agent)
    VALUES (v_link.link_id, 'EXPIRED_ACCESS', p_ip_hash, v_clean_ua);
    RETURN QUERY SELECT 'INVALID'::VARCHAR(30), NULL::BIGINT, NULL::BIGINT, NULL::VARCHAR(20),
                        NULL::BIGINT, NULL::BIGINT, NULL::BIGINT, NULL::INTEGER,
                        NULL::VARCHAR(30), NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  IF v_link.resource_type = 'DESIGN' THEN
    IF p_decision NOT IN ('APPROVE', 'REJECT', 'REQUEST_REVISION') THEN
      RAISE EXCEPTION 'Invalid decision for DESIGN resource'
        USING ERRCODE = '22023';
    END IF;

    SELECT dv.approval_status
      INTO v_doc_status
      FROM public.design_versions dv
     WHERE dv.project_id = v_link.project_id
       AND dv.design_id = v_link.design_id
       AND dv.version_number = v_link.version_number;

    SELECT EXISTS (
      SELECT 1
        FROM public.design_versions dv2
       WHERE dv2.project_id = v_link.project_id
         AND dv2.version_number > v_link.version_number
    ) INTO v_newer_exists;

    IF v_doc_status IS DISTINCT FROM 'PENDING' OR v_newer_exists THEN
      INSERT INTO public.approval_link_events (link_id, event_type, ip_hash, user_agent, metadata)
      VALUES (v_link.link_id, 'INVALID_ACCESS', p_ip_hash, v_clean_ua, jsonb_build_object('reason', 'superseded_or_ineligible'));
      RETURN QUERY SELECT 'INVALID'::VARCHAR(30), NULL::BIGINT, NULL::BIGINT, NULL::VARCHAR(20),
                          NULL::BIGINT, NULL::BIGINT, NULL::BIGINT, NULL::INTEGER,
                          NULL::VARCHAR(30), NULL::TIMESTAMPTZ;
      RETURN;
    END IF;

  ELSIF v_link.resource_type = 'QUOTATION' THEN
    IF p_decision NOT IN ('ACCEPT', 'REJECT', 'REQUEST_REVISION') THEN
      RAISE EXCEPTION 'Invalid decision for QUOTATION resource'
        USING ERRCODE = '22023';
    END IF;

    SELECT q.quotation_status, q.valid_until
      INTO v_doc_status, v_valid_until
      FROM public.quotations q
     WHERE q.project_id = v_link.project_id
       AND q.quotation_id = v_link.quotation_id
       AND q.version_number = v_link.version_number;

    SELECT EXISTS (
      SELECT 1
        FROM public.quotations q2
       WHERE q2.project_id = v_link.project_id
         AND q2.version_number > v_link.version_number
    ) INTO v_newer_exists;

    IF v_doc_status IS DISTINCT FROM 'SENT'
       OR v_newer_exists
       OR (v_valid_until IS NOT NULL
           AND ((v_valid_until::TEXT || ' 23:59:59')::TIMESTAMP AT TIME ZONE 'Asia/Colombo') <= v_now) THEN
      INSERT INTO public.approval_link_events (link_id, event_type, ip_hash, user_agent, metadata)
      VALUES (v_link.link_id, 'INVALID_ACCESS', p_ip_hash, v_clean_ua, jsonb_build_object('reason', 'superseded_or_ineligible'));
      RETURN QUERY SELECT 'INVALID'::VARCHAR(30), NULL::BIGINT, NULL::BIGINT, NULL::VARCHAR(20),
                          NULL::BIGINT, NULL::BIGINT, NULL::BIGINT, NULL::INTEGER,
                          NULL::VARCHAR(30), NULL::TIMESTAMPTZ;
      RETURN;
    END IF;
  END IF;

  INSERT INTO public.customer_approval_decisions (
    link_id, resource_type, project_id, design_id, quotation_id,
    version_number, decision, customer_comment, submitted_ip_hash,
    user_agent, submitted_at
  )
  VALUES (
    v_link.link_id, v_link.resource_type, v_link.project_id,
    v_link.design_id, v_link.quotation_id, v_link.version_number,
    p_decision, v_clean_comment, p_ip_hash, v_clean_ua, v_now
  )
  RETURNING public.customer_approval_decisions.decision_id INTO v_decision_id;

  UPDATE public.approval_links al
     SET status = 'USED',
         used_at = v_now
   WHERE al.link_id = v_link.link_id;

  INSERT INTO public.approval_link_events (link_id, event_type, ip_hash, user_agent, metadata)
  VALUES (
    v_link.link_id,
    'DECISION_SUBMITTED',
    p_ip_hash,
    v_clean_ua,
    jsonb_build_object('decision', p_decision, 'decision_id', v_decision_id)
  );

  RETURN QUERY
  SELECT 'RECORDED'::VARCHAR(30), d.decision_id, d.link_id, d.resource_type, d.project_id,
         d.design_id, d.quotation_id, d.version_number, d.decision, d.submitted_at
    FROM public.customer_approval_decisions d
   WHERE d.decision_id = v_decision_id;
END;
$$;

-- Automatically revoke older ACTIVE approval links when a newer document version is inserted.
CREATE OR REPLACE FUNCTION public.revoke_superseded_approval_links()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_resource_type VARCHAR(20);
  v_actor_raw     TEXT;
  v_actor_id      BIGINT := NULL;
  v_now           TIMESTAMPTZ := CURRENT_TIMESTAMP;
BEGIN
  IF TG_TABLE_NAME = 'design_versions' THEN
    v_resource_type := 'DESIGN';
  ELSIF TG_TABLE_NAME = 'quotations' THEN
    v_resource_type := 'QUOTATION';
  ELSE
    RETURN NEW;
  END IF;

  v_actor_raw := NULLIF(btrim(current_setting('app.current_user_id', true)), '');
  IF v_actor_raw IS NOT NULL AND v_actor_raw ~ '^\d+$' THEN
    v_actor_id := v_actor_raw::BIGINT;
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended('sbl-approval-proj:' || v_resource_type || ':' || NEW.project_id::TEXT, 0)
  );

  WITH revoked AS (
    UPDATE public.approval_links al
       SET status = 'REVOKED',
           revoked_by = COALESCE(v_actor_id, al.created_by),
           revoked_at = v_now,
           revoke_reason = 'Automatically revoked because a newer document version was issued'
     WHERE al.resource_type = v_resource_type
       AND al.project_id = NEW.project_id
       AND al.status = 'ACTIVE'
       AND al.version_number < NEW.version_number
    RETURNING al.link_id
  )
  INSERT INTO public.approval_link_events (link_id, event_type, actor_user_id, metadata)
  SELECT r.link_id, 'ROTATED', v_actor_id, jsonb_build_object('reason', 'newer_version_issued', 'new_version', NEW.version_number)
    FROM revoked r;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_design_versions_revoke_old_links
  AFTER INSERT ON public.design_versions
  FOR EACH ROW EXECUTE FUNCTION public.revoke_superseded_approval_links();

CREATE TRIGGER trg_quotations_revoke_old_links
  AFTER INSERT ON public.quotations
  FOR EACH ROW EXECUTE FUNCTION public.revoke_superseded_approval_links();

CREATE OR REPLACE FUNCTION public.record_approval_link_event(
  p_link_id    BIGINT,
  p_event_type VARCHAR(40),
  p_ip_hash    CHAR(64) DEFAULT NULL,
  p_user_agent VARCHAR(500) DEFAULT NULL,
  p_metadata   JSONB DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_event_type NOT IN ('VIEWED', 'FILE_VIEWED', 'EXPIRED_ACCESS', 'INVALID_ACCESS', 'RATE_LIMITED') THEN
    RAISE EXCEPTION 'Event type % is not allowed via public event logger', p_event_type
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.approval_link_events (link_id, event_type, ip_hash, user_agent, metadata)
  VALUES (
    p_link_id,
    p_event_type,
    p_ip_hash,
    CASE WHEN p_user_agent IS NULL THEN NULL ELSE left(p_user_agent, 500) END,
    p_metadata
  );
END;
$$;

-- ============================================================================
-- 8. Transfer SECURITY DEFINER Ownership
-- ============================================================================
GRANT CREATE ON SCHEMA public TO signboard_function_owner;

ALTER FUNCTION public.validate_customer_decision_parent() OWNER TO signboard_function_owner;
ALTER FUNCTION public.validate_decision_acknowledgement() OWNER TO signboard_function_owner;
ALTER FUNCTION public.create_or_rotate_approval_link(VARCHAR, BIGINT, CHAR, INTEGER) OWNER TO signboard_function_owner;
ALTER FUNCTION public.revoke_approval_link(BIGINT, TEXT) OWNER TO signboard_function_owner;
ALTER FUNCTION public.submit_public_approval_decision(CHAR, VARCHAR, TEXT, CHAR, VARCHAR) OWNER TO signboard_function_owner;
ALTER FUNCTION public.record_approval_link_event(BIGINT, VARCHAR, CHAR, VARCHAR, JSONB) OWNER TO signboard_function_owner;
ALTER FUNCTION public.revoke_superseded_approval_links() OWNER TO signboard_function_owner;

-- Required table privileges for SECURITY DEFINER workflows.

GRANT SELECT, INSERT, UPDATE
  ON TABLE public.approval_links
  TO signboard_function_owner;

GRANT INSERT
  ON TABLE public.approval_link_events
  TO signboard_function_owner;

GRANT SELECT, INSERT
  ON TABLE public.customer_approval_decisions
  TO signboard_function_owner;

GRANT SELECT
  ON TABLE public.users,
               public.roles,
               public.design_versions,
               public.quotations
  TO signboard_function_owner;

-- Identity sequence privileges.

GRANT USAGE, SELECT
  ON SEQUENCE
    public.approval_links_link_id_seq,
    public.approval_link_events_event_id_seq,
    public.customer_approval_decisions_decision_id_seq,
    public.customer_decision_acknowledgements_acknowledgement_id_seq
  TO signboard_function_owner;
REVOKE CREATE ON SCHEMA public FROM signboard_function_owner;

REVOKE ALL ON FUNCTION public.prevent_approval_record_mutation() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.validate_customer_decision_parent() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.validate_decision_acknowledgement() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_or_rotate_approval_link(VARCHAR, BIGINT, CHAR, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.revoke_approval_link(BIGINT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.submit_public_approval_decision(CHAR, VARCHAR, TEXT, CHAR, VARCHAR) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_approval_link_event(BIGINT, VARCHAR, CHAR, VARCHAR, JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.revoke_superseded_approval_links() FROM PUBLIC;

COMMIT;
