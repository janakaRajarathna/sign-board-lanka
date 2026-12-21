-- ============================================================================
-- Migration 008: Fix budget approval trigger search_path vulnerability
-- Scope: Replace only public.check_budget_approval()
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.check_budget_approval()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
    budget_status VARCHAR(20);
BEGIN
    SELECT approval_status
      INTO budget_status
      FROM public.budgets
     WHERE budget_id = NEW.budget_id
       AND project_id = NEW.project_id;

    IF budget_status IS DISTINCT FROM 'APPROVED' THEN
        RAISE EXCEPTION
            'Cannot create quotation: Budget must be APPROVED first.';
    END IF;

    RETURN NEW;
END;
$function$;

COMMIT;
