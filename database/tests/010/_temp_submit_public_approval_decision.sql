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
