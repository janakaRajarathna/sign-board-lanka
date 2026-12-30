-- 014_unified_customer_approval_portal.sql
-- Evolves Phase 3 Public QR Approval Portal:
--   1. Allows generating & using QR approval links AFTER Owner approval:
--        * DESIGN:    approval_status = 'APPROVED' (was 'PENDING')
--        * QUOTATION: quotation_status IN ('APPROVED', 'SENT') (was 'SENT' only)
--        * INVOICE:   any issued/legacy invoice (not CANCELLED/VOID)
--   2. Adds unified PROJECT approval links (resource_type = 'PROJECT') so a single
--      QR link / single public page lets the customer review and approve/reject
--      the project's Design, Quotation, and Invoice together.
--   3. Allows a single PROJECT link to store up to one immutable decision per
--      document (DESIGN, QUOTATION, INVOICE) while keeping the link ACTIVE until
--      expiry or revocation.
--   4. Does NOT touch the stage-monitoring QR (/track/:token) in any way.

BEGIN;

-- ============================================================================
-- 1. Evolve public.approval_links
-- ============================================================================
ALTER TABLE public.approval_links
  ADD COLUMN IF NOT EXISTS invoice_id BIGINT REFERENCES public.invoices(invoice_id) ON DELETE RESTRICT;

ALTER TABLE public.approval_links
  DROP CONSTRAINT IF EXISTS approval_links_resource_type_check,
  DROP CONSTRAINT IF EXISTS approval_links_resource_exclusivity_check;

ALTER TABLE public.approval_links
  ADD CONSTRAINT approval_links_resource_type_check
    CHECK (resource_type IN ('DESIGN', 'QUOTATION', 'INVOICE', 'PROJECT')),
  ADD CONSTRAINT approval_links_resource_exclusivity_check
    CHECK (
      (resource_type = 'DESIGN' AND design_id IS NOT NULL AND quotation_id IS NULL AND invoice_id IS NULL)
      OR (resource_type = 'QUOTATION' AND quotation_id IS NOT NULL AND design_id IS NULL AND invoice_id IS NULL)
      OR (resource_type = 'INVOICE' AND invoice_id IS NOT NULL AND design_id IS NULL AND quotation_id IS NULL)
      OR (resource_type = 'PROJECT' AND design_id IS NULL AND quotation_id IS NULL AND invoice_id IS NULL)
    );

CREATE UNIQUE INDEX IF NOT EXISTS uq_approval_links_active_invoice
  ON public.approval_links (invoice_id)
  WHERE status = 'ACTIVE' AND resource_type = 'INVOICE';

CREATE UNIQUE INDEX IF NOT EXISTS uq_approval_links_active_project
  ON public.approval_links (project_id)
  WHERE status = 'ACTIVE' AND resource_type = 'PROJECT';

CREATE INDEX IF NOT EXISTS idx_approval_links_invoice
  ON public.approval_links (invoice_id, created_at DESC)
  WHERE invoice_id IS NOT NULL;

-- ============================================================================
-- 2. Evolve public.customer_approval_decisions
-- ============================================================================
ALTER TABLE public.customer_approval_decisions
  ADD COLUMN IF NOT EXISTS invoice_id BIGINT REFERENCES public.invoices(invoice_id) ON DELETE RESTRICT;

ALTER TABLE public.customer_approval_decisions
  DROP CONSTRAINT IF EXISTS cad_link_unique,
  DROP CONSTRAINT IF EXISTS cad_link_identity_fk,
  DROP CONSTRAINT IF EXISTS cad_resource_type_check,
  DROP CONSTRAINT IF EXISTS cad_resource_exclusivity_check,
  DROP CONSTRAINT IF EXISTS cad_decision_check;

ALTER TABLE public.customer_approval_decisions
  ADD CONSTRAINT cad_link_fk
    FOREIGN KEY (link_id)
    REFERENCES public.approval_links (link_id)
    ON DELETE RESTRICT,
  ADD CONSTRAINT cad_resource_type_check
    CHECK (resource_type IN ('DESIGN', 'QUOTATION', 'INVOICE')),
  ADD CONSTRAINT cad_resource_exclusivity_check
    CHECK (
      (resource_type = 'DESIGN' AND design_id IS NOT NULL AND quotation_id IS NULL AND invoice_id IS NULL)
      OR (resource_type = 'QUOTATION' AND quotation_id IS NOT NULL AND design_id IS NULL AND invoice_id IS NULL)
      OR (resource_type = 'INVOICE' AND invoice_id IS NOT NULL AND design_id IS NULL AND quotation_id IS NULL)
    ),
  ADD CONSTRAINT cad_decision_check
    CHECK (
      (resource_type = 'DESIGN' AND decision IN ('APPROVE', 'REJECT', 'REQUEST_REVISION'))
      OR (resource_type = 'QUOTATION' AND decision IN ('ACCEPT', 'REJECT', 'REQUEST_REVISION'))
      OR (resource_type = 'INVOICE' AND decision IN ('APPROVE', 'REJECT', 'REQUEST_REVISION'))
    );

-- At most one decision per (link, document) — supports unified PROJECT links
CREATE UNIQUE INDEX IF NOT EXISTS uq_cad_link_design
  ON public.customer_approval_decisions (link_id, design_id)
  WHERE resource_type = 'DESIGN';

CREATE UNIQUE INDEX IF NOT EXISTS uq_cad_link_quotation
  ON public.customer_approval_decisions (link_id, quotation_id)
  WHERE resource_type = 'QUOTATION';

CREATE UNIQUE INDEX IF NOT EXISTS uq_cad_link_invoice
  ON public.customer_approval_decisions (link_id, invoice_id)
  WHERE resource_type = 'INVOICE';

CREATE INDEX IF NOT EXISTS idx_cad_invoice
  ON public.customer_approval_decisions (invoice_id, submitted_at DESC)
  WHERE invoice_id IS NOT NULL;

-- ============================================================================
-- 3. Update parent & acknowledgement validation triggers
-- ============================================================================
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

  IF NEW.project_id IS DISTINCT FROM v_link.project_id THEN
    RAISE EXCEPTION 'Customer decision project does not match parent approval link'
      USING ERRCODE = '23514';
  END IF;

  IF v_link.resource_type = 'PROJECT' THEN
    IF NEW.resource_type NOT IN ('DESIGN', 'QUOTATION', 'INVOICE') THEN
      RAISE EXCEPTION 'Invalid resource type (%) for unified project approval link', NEW.resource_type
        USING ERRCODE = '23514';
    END IF;
  ELSE
    IF NEW.resource_type IS DISTINCT FROM v_link.resource_type
       OR NEW.design_id IS DISTINCT FROM v_link.design_id
       OR NEW.quotation_id IS DISTINCT FROM v_link.quotation_id
       OR NEW.invoice_id IS DISTINCT FROM v_link.invoice_id
       OR NEW.version_number IS DISTINCT FROM v_link.version_number THEN
      RAISE EXCEPTION 'Customer decision identity does not match parent approval link'
        USING ERRCODE = '23514';
    END IF;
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

  IF v_resource_type IN ('QUOTATION', 'INVOICE') AND v_role_name NOT IN ('OWNER', 'ACCOUNTS') THEN
    RAISE EXCEPTION 'Only active OWNER or ACCOUNTS may acknowledge % customer decisions', lower(v_resource_type)
      USING ERRCODE = '42501';
  END IF;

  NEW.acknowledged_at := CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$;

-- ============================================================================
-- 4. Update create_or_rotate_approval_link (post-owner-approval + PROJECT/INVOICE)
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
  v_actor_raw     TEXT;
  v_actor_id      BIGINT;
  v_is_active     BOOLEAN;
  v_role_name     VARCHAR(50);
  v_project_id    BIGINT;
  v_design_id     BIGINT := NULL;
  v_quotation_id  BIGINT := NULL;
  v_invoice_id    BIGINT := NULL;
  v_version       INTEGER := 1;
  v_doc_status    VARCHAR(30);
  v_valid_until   DATE;
  v_now           TIMESTAMPTZ := CURRENT_TIMESTAMP;
  v_ttl_days      INTEGER := LEAST(GREATEST(COALESCE(p_ttl_days, 14), 1), 14);
  v_expires_at    TIMESTAMPTZ;
  v_valid_cap     TIMESTAMPTZ;
  v_rotated_cnt   INTEGER := 0;
  v_new_link_id   BIGINT;
  v_has_shareable BOOLEAN := FALSE;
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

    SELECT dv.project_id, dv.design_id, dv.version_number, dv.approval_status
      INTO v_project_id, v_design_id, v_version, v_doc_status
      FROM public.design_versions dv
     WHERE dv.design_id = p_resource_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Design version (%) not found', p_resource_id
        USING ERRCODE = 'P0002';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('sbl-approval-proj:DESIGN:' || v_project_id::TEXT, 0));

    SELECT dv.approval_status
      INTO v_doc_status
      FROM public.design_versions dv
     WHERE dv.design_id = p_resource_id;

    IF v_doc_status IS DISTINCT FROM 'APPROVED' THEN
      RAISE EXCEPTION 'Design approval link can only be created after Owner approval (current: %)', v_doc_status
        USING ERRCODE = '23514';
    END IF;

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

    IF v_doc_status NOT IN ('APPROVED', 'SENT') THEN
      RAISE EXCEPTION 'Quotation approval link can only be created when status is APPROVED or SENT (current: %)', v_doc_status
        USING ERRCODE = '23514';
    END IF;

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

  ELSIF p_resource_type = 'INVOICE' THEN
    IF v_role_name NOT IN ('OWNER', 'ACCOUNTS') THEN
      RAISE EXCEPTION 'Only active OWNER or ACCOUNTS may create or rotate invoice approval links'
        USING ERRCODE = '42501';
    END IF;

    SELECT i.project_id, i.invoice_id, i.invoice_status
      INTO v_project_id, v_invoice_id, v_doc_status
      FROM public.invoices i
     WHERE i.invoice_id = p_resource_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Invoice (%) not found', p_resource_id
        USING ERRCODE = 'P0002';
    END IF;

    IF v_doc_status IN ('CANCELLED', 'VOID') THEN
      RAISE EXCEPTION 'Invoice approval link cannot be created for a % invoice', v_doc_status
        USING ERRCODE = '23514';
    END IF;

    v_version := 1;

    PERFORM pg_advisory_xact_lock(hashtextextended('sbl-approval-proj:INVOICE:' || v_project_id::TEXT, 0));

    WITH revoked AS (
      UPDATE public.approval_links al
         SET status = 'REVOKED',
             revoked_by = v_actor_id,
             revoked_at = v_now,
             revoke_reason = 'Superseded by newly issued approval link'
       WHERE al.resource_type = 'INVOICE'
         AND al.project_id = v_project_id
         AND al.status = 'ACTIVE'
      RETURNING al.link_id
    )
    INSERT INTO public.approval_link_events (link_id, event_type, actor_user_id, metadata)
    SELECT r.link_id, 'ROTATED', v_actor_id, jsonb_build_object('reason', 'superseded')
      FROM revoked r;

    GET DIAGNOSTICS v_rotated_cnt = ROW_COUNT;

  ELSIF p_resource_type = 'PROJECT' THEN
    IF v_role_name NOT IN ('OWNER', 'ACCOUNTS') THEN
      RAISE EXCEPTION 'Only active OWNER or ACCOUNTS may create or rotate unified customer approval links'
        USING ERRCODE = '42501';
    END IF;

    SELECT p.project_id, p.project_status
      INTO v_project_id, v_doc_status
      FROM public.projects p
     WHERE p.project_id = p_resource_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Project (%) not found', p_resource_id
        USING ERRCODE = 'P0002';
    END IF;

    IF v_doc_status IS DISTINCT FROM 'ACTIVE' THEN
      RAISE EXCEPTION 'Customer approval link can only be created for ACTIVE projects (current: %)', v_doc_status
        USING ERRCODE = '23514';
    END IF;

    SELECT (
      EXISTS (SELECT 1 FROM public.design_versions dv WHERE dv.project_id = v_project_id AND dv.approval_status = 'APPROVED')
      OR EXISTS (SELECT 1 FROM public.quotations q WHERE q.project_id = v_project_id AND q.quotation_status IN ('APPROVED', 'SENT', 'ACCEPTED'))
      OR EXISTS (SELECT 1 FROM public.invoices i WHERE i.project_id = v_project_id AND (i.invoice_status IS NULL OR i.invoice_status NOT IN ('CANCELLED', 'VOID')))
    ) INTO v_has_shareable;

    IF NOT v_has_shareable THEN
      RAISE EXCEPTION 'No owner-approved design, quotation, or issued invoice is available to share for this project'
        USING ERRCODE = '23514';
    END IF;

    v_version := 1;

    PERFORM pg_advisory_xact_lock(hashtextextended('sbl-approval-proj:PROJECT:' || v_project_id::TEXT, 0));

    WITH revoked AS (
      UPDATE public.approval_links al
         SET status = 'REVOKED',
             revoked_by = v_actor_id,
             revoked_at = v_now,
             revoke_reason = 'Superseded by newly issued approval link'
       WHERE al.resource_type = 'PROJECT'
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
    resource_type, project_id, design_id, quotation_id, invoice_id,
    version_number, token_hash, status, expires_at, created_by, created_at
  )
  VALUES (
    p_resource_type, v_project_id, v_design_id, v_quotation_id, v_invoice_id,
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

-- ============================================================================
-- 5. Update revoke_approval_link to allow PROJECT and INVOICE
-- ============================================================================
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

  IF v_resource_type IN ('QUOTATION', 'INVOICE', 'PROJECT') AND v_role_name NOT IN ('OWNER', 'ACCOUNTS') THEN
    RAISE EXCEPTION 'Only active OWNER or ACCOUNTS may revoke % approval links', lower(v_resource_type)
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

-- ============================================================================
-- 6. Update submit_public_approval_decision (supports unified PROJECT + post-approval)
-- ============================================================================
DROP FUNCTION IF EXISTS public.submit_public_approval_decision(CHAR, VARCHAR, TEXT, CHAR, VARCHAR);

CREATE OR REPLACE FUNCTION public.submit_public_approval_decision(
  p_token_hash           CHAR(64),
  p_decision             VARCHAR(30),
  p_customer_comment     TEXT DEFAULT NULL,
  p_ip_hash              CHAR(64) DEFAULT NULL,
  p_user_agent           VARCHAR(500) DEFAULT NULL,
  p_target_resource_type VARCHAR(20) DEFAULT NULL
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
  v_target_type   VARCHAR(20);
  v_design_id     BIGINT := NULL;
  v_quotation_id  BIGINT := NULL;
  v_invoice_id    BIGINT := NULL;
  v_version       INTEGER := 1;
  v_doc_status    VARCHAR(30);
  v_valid_until   DATE;
  v_already_voted BOOLEAN := FALSE;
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

  IF v_link.resource_type = 'PROJECT' THEN
    v_target_type := upper(btrim(COALESCE(p_target_resource_type, '')));
    IF v_target_type NOT IN ('DESIGN', 'QUOTATION', 'INVOICE') THEN
      RAISE EXCEPTION 'Target resource type (DESIGN, QUOTATION, or INVOICE) is required'
        USING ERRCODE = '22023';
    END IF;
  ELSE
    v_target_type := v_link.resource_type;
  END IF;

  IF v_target_type = 'DESIGN' THEN
    IF p_decision NOT IN ('APPROVE', 'REJECT', 'REQUEST_REVISION') THEN
      RAISE EXCEPTION 'Invalid decision for DESIGN resource'
        USING ERRCODE = '22023';
    END IF;

    IF v_link.resource_type = 'PROJECT' THEN
      SELECT dv.design_id, dv.version_number, dv.approval_status
        INTO v_design_id, v_version, v_doc_status
        FROM public.design_versions dv
       WHERE dv.project_id = v_link.project_id
         AND dv.approval_status = 'APPROVED'
       ORDER BY dv.version_number DESC
       LIMIT 1;
    ELSE
      SELECT dv.design_id, dv.version_number, dv.approval_status
        INTO v_design_id, v_version, v_doc_status
        FROM public.design_versions dv
       WHERE dv.project_id = v_link.project_id
         AND dv.design_id = v_link.design_id
         AND dv.version_number = v_link.version_number;
    END IF;

    IF v_design_id IS NULL OR v_doc_status IS DISTINCT FROM 'APPROVED' THEN
      INSERT INTO public.approval_link_events (link_id, event_type, ip_hash, user_agent, metadata)
      VALUES (v_link.link_id, 'INVALID_ACCESS', p_ip_hash, v_clean_ua, jsonb_build_object('reason', 'design_not_approved'));
      RETURN QUERY SELECT 'INVALID'::VARCHAR(30), NULL::BIGINT, NULL::BIGINT, NULL::VARCHAR(20),
                          NULL::BIGINT, NULL::BIGINT, NULL::BIGINT, NULL::INTEGER,
                          NULL::VARCHAR(30), NULL::TIMESTAMPTZ;
      RETURN;
    END IF;

    SELECT EXISTS (
      SELECT 1 FROM public.customer_approval_decisions cad
       WHERE cad.link_id = v_link.link_id
         AND cad.resource_type = 'DESIGN'
         AND cad.design_id = v_design_id
    ) INTO v_already_voted;

    IF v_already_voted THEN
      RETURN QUERY SELECT 'ALREADY_SUBMITTED'::VARCHAR(30), NULL::BIGINT, v_link.link_id, 'DESIGN'::VARCHAR(20),
                          v_link.project_id, v_design_id, NULL::BIGINT, v_version,
                          NULL::VARCHAR(30), NULL::TIMESTAMPTZ;
      RETURN;
    END IF;

  ELSIF v_target_type = 'QUOTATION' THEN
    IF p_decision NOT IN ('ACCEPT', 'REJECT', 'REQUEST_REVISION') THEN
      RAISE EXCEPTION 'Invalid decision for QUOTATION resource'
        USING ERRCODE = '22023';
    END IF;

    IF v_link.resource_type = 'PROJECT' THEN
      SELECT q.quotation_id, q.version_number, q.quotation_status, q.valid_until
        INTO v_quotation_id, v_version, v_doc_status, v_valid_until
        FROM public.quotations q
       WHERE q.project_id = v_link.project_id
         AND q.quotation_status IN ('APPROVED', 'SENT')
       ORDER BY q.version_number DESC
       LIMIT 1;
    ELSE
      SELECT q.quotation_id, q.version_number, q.quotation_status, q.valid_until
        INTO v_quotation_id, v_version, v_doc_status, v_valid_until
        FROM public.quotations q
       WHERE q.project_id = v_link.project_id
         AND q.quotation_id = v_link.quotation_id
         AND q.version_number = v_link.version_number;
    END IF;

    IF v_quotation_id IS NULL
       OR v_doc_status NOT IN ('APPROVED', 'SENT')
       OR (v_valid_until IS NOT NULL
           AND ((v_valid_until::TEXT || ' 23:59:59')::TIMESTAMP AT TIME ZONE 'Asia/Colombo') <= v_now) THEN
      INSERT INTO public.approval_link_events (link_id, event_type, ip_hash, user_agent, metadata)
      VALUES (v_link.link_id, 'INVALID_ACCESS', p_ip_hash, v_clean_ua, jsonb_build_object('reason', 'quotation_ineligible'));
      RETURN QUERY SELECT 'INVALID'::VARCHAR(30), NULL::BIGINT, NULL::BIGINT, NULL::VARCHAR(20),
                          NULL::BIGINT, NULL::BIGINT, NULL::BIGINT, NULL::INTEGER,
                          NULL::VARCHAR(30), NULL::TIMESTAMPTZ;
      RETURN;
    END IF;

    SELECT EXISTS (
      SELECT 1 FROM public.customer_approval_decisions cad
       WHERE cad.link_id = v_link.link_id
         AND cad.resource_type = 'QUOTATION'
         AND cad.quotation_id = v_quotation_id
    ) INTO v_already_voted;

    IF v_already_voted THEN
      RETURN QUERY SELECT 'ALREADY_SUBMITTED'::VARCHAR(30), NULL::BIGINT, v_link.link_id, 'QUOTATION'::VARCHAR(20),
                          v_link.project_id, NULL::BIGINT, v_quotation_id, v_version,
                          NULL::VARCHAR(30), NULL::TIMESTAMPTZ;
      RETURN;
    END IF;

  ELSIF v_target_type = 'INVOICE' THEN
    IF p_decision NOT IN ('APPROVE', 'REJECT', 'REQUEST_REVISION') THEN
      RAISE EXCEPTION 'Invalid decision for INVOICE resource'
        USING ERRCODE = '22023';
    END IF;

    IF v_link.resource_type = 'PROJECT' THEN
      SELECT i.invoice_id, i.invoice_status
        INTO v_invoice_id, v_doc_status
        FROM public.invoices i
       WHERE i.project_id = v_link.project_id
         AND (i.invoice_status IS NULL OR i.invoice_status NOT IN ('CANCELLED', 'VOID'))
       ORDER BY i.invoice_id DESC
       LIMIT 1;
    ELSE
      SELECT i.invoice_id, i.invoice_status
        INTO v_invoice_id, v_doc_status
        FROM public.invoices i
       WHERE i.project_id = v_link.project_id
         AND i.invoice_id = v_link.invoice_id;
    END IF;

    v_version := 1;

    IF v_invoice_id IS NULL OR v_doc_status IN ('CANCELLED', 'VOID') THEN
      INSERT INTO public.approval_link_events (link_id, event_type, ip_hash, user_agent, metadata)
      VALUES (v_link.link_id, 'INVALID_ACCESS', p_ip_hash, v_clean_ua, jsonb_build_object('reason', 'invoice_ineligible'));
      RETURN QUERY SELECT 'INVALID'::VARCHAR(30), NULL::BIGINT, NULL::BIGINT, NULL::VARCHAR(20),
                          NULL::BIGINT, NULL::BIGINT, NULL::BIGINT, NULL::INTEGER,
                          NULL::VARCHAR(30), NULL::TIMESTAMPTZ;
      RETURN;
    END IF;

    SELECT EXISTS (
      SELECT 1 FROM public.customer_approval_decisions cad
       WHERE cad.link_id = v_link.link_id
         AND cad.resource_type = 'INVOICE'
         AND cad.invoice_id = v_invoice_id
    ) INTO v_already_voted;

    IF v_already_voted THEN
      RETURN QUERY SELECT 'ALREADY_SUBMITTED'::VARCHAR(30), NULL::BIGINT, v_link.link_id, 'INVOICE'::VARCHAR(20),
                          v_link.project_id, NULL::BIGINT, NULL::BIGINT, v_version,
                          NULL::VARCHAR(30), NULL::TIMESTAMPTZ;
      RETURN;
    END IF;
  END IF;

  INSERT INTO public.customer_approval_decisions (
    link_id, resource_type, project_id, design_id, quotation_id, invoice_id,
    version_number, decision, customer_comment, submitted_ip_hash,
    user_agent, submitted_at
  )
  VALUES (
    v_link.link_id, v_target_type, v_link.project_id,
    v_design_id, v_quotation_id, v_invoice_id, v_version,
    p_decision, v_clean_comment, p_ip_hash, v_clean_ua, v_now
  )
  RETURNING public.customer_approval_decisions.decision_id INTO v_decision_id;

  -- Single-document links become USED immediately; unified PROJECT links stay ACTIVE
  -- so the customer can approve/reject the remaining documents on the same page.
  IF v_link.resource_type <> 'PROJECT' THEN
    UPDATE public.approval_links al
       SET status = 'USED',
           used_at = v_now
     WHERE al.link_id = v_link.link_id;
  END IF;

  INSERT INTO public.approval_link_events (link_id, event_type, ip_hash, user_agent, metadata)
  VALUES (
    v_link.link_id,
    'DECISION_SUBMITTED',
    p_ip_hash,
    v_clean_ua,
    jsonb_build_object('target_resource_type', v_target_type, 'decision', p_decision, 'decision_id', v_decision_id)
  );

  RETURN QUERY
  SELECT 'RECORDED'::VARCHAR(30), d.decision_id, d.link_id, d.resource_type, d.project_id,
         d.design_id, d.quotation_id, d.version_number, d.decision, d.submitted_at
    FROM public.customer_approval_decisions d
   WHERE d.decision_id = v_decision_id;
END;
$$;

-- ============================================================================
-- 7. Grants & ownership
-- ============================================================================
GRANT CREATE ON SCHEMA public TO signboard_function_owner;
ALTER FUNCTION public.validate_customer_decision_parent() OWNER TO signboard_function_owner;
ALTER FUNCTION public.validate_decision_acknowledgement() OWNER TO signboard_function_owner;
ALTER FUNCTION public.create_or_rotate_approval_link(VARCHAR, BIGINT, CHAR, INTEGER) OWNER TO signboard_function_owner;
ALTER FUNCTION public.revoke_approval_link(BIGINT, TEXT) OWNER TO signboard_function_owner;
ALTER FUNCTION public.submit_public_approval_decision(CHAR, VARCHAR, TEXT, CHAR, VARCHAR, VARCHAR) OWNER TO signboard_function_owner;

GRANT SELECT ON TABLE public.invoices, public.projects TO signboard_function_owner;
REVOKE CREATE ON SCHEMA public FROM signboard_function_owner;

REVOKE ALL ON FUNCTION public.submit_public_approval_decision(CHAR, VARCHAR, TEXT, CHAR, VARCHAR, VARCHAR) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.submit_public_approval_decision(CHAR, VARCHAR, TEXT, CHAR, VARCHAR, VARCHAR) TO signboard_app;

COMMIT;
