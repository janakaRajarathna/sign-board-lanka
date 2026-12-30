-- 015_hardening_qc_and_triggers.sql
-- Phase 2: Quality Check Immutability & Trigger search_path Hardening
--
--   1. Makes public.quality_checks strictly append-only (blocks UPDATE/DELETE/TRUNCATE)
--      and revokes UPDATE from signboard_app.
--   2. Adds fixed SET search_path = pg_catalog, public, pg_temp to:
--        * public.check_quality_pass()
--        * public.check_feedback_eligibility()
--        * public.prevent_completed_project_changes()
--
-- Apply as DBA/owner (NOT signboard_app).

BEGIN;

-- ============================================================================
-- 1. Make public.quality_checks append-only (immutable audit records)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.prevent_quality_check_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Quality check records are immutable and cannot be modified or deleted'
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_quality_checks_immutable ON public.quality_checks;
CREATE TRIGGER trg_quality_checks_immutable
  BEFORE UPDATE OR DELETE ON public.quality_checks
  FOR EACH ROW EXECUTE FUNCTION public.prevent_quality_check_mutation();

DROP TRIGGER IF EXISTS trg_quality_checks_no_truncate ON public.quality_checks;
CREATE TRIGGER trg_quality_checks_no_truncate
  BEFORE TRUNCATE ON public.quality_checks
  FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_quality_check_mutation();

REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.quality_checks FROM signboard_app;

-- ============================================================================
-- 2. Harden search_path on existing trigger functions
-- ============================================================================
CREATE OR REPLACE FUNCTION public.check_quality_pass()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM public.quality_checks
     WHERE project_id = NEW.project_id
       AND result = 'PASS'
  ) THEN
    RAISE EXCEPTION 'Cannot install: Quality Check must PASS first.';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.check_feedback_eligibility()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_project_status VARCHAR(20);
BEGIN
  SELECT project_status
    INTO v_project_status
    FROM public.projects
   WHERE project_id = NEW.project_id;

  IF v_project_status IS DISTINCT FROM 'COMPLETED' THEN
    RAISE EXCEPTION 'Feedback can only be recorded after project completion.';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_completed_project_changes()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_project_id BIGINT;
  v_project_status VARCHAR(20);
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_project_id := OLD.project_id;
  ELSE
    v_project_id := NEW.project_id;
  END IF;

  IF TG_OP = 'UPDATE'
     AND NEW.project_id IS DISTINCT FROM OLD.project_id THEN
    RAISE EXCEPTION 'Cannot change the project of an existing record.';
  END IF;

  SELECT project_status
    INTO v_project_status
    FROM public.projects
   WHERE project_id = v_project_id
   FOR UPDATE;

  IF v_project_status = 'COMPLETED' THEN
    RAISE EXCEPTION 'Cannot modify payments or installations of a completed project.';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.prevent_quality_check_mutation() FROM PUBLIC;

COMMIT;
