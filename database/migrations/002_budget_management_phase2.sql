-- ============================================================================
-- Migration: Budget Management Phase 2 (Preparation, Submission & Owner Review)
-- Description: Extends public.budgets and public.budget_items, adds immutable
--              public.budget_history, enforces DRAFT-only item mutations/deletions
--              and budget workflow transitions at the database level.
-- Target Role: Schema owner / DBA (DO NOT run as signboard_app)
-- ============================================================================
-- Rollback Guidance (if reverting before Phase 2 data is created):
--   1. DROP TABLE IF EXISTS public.budget_history CASCADE;
--   2. DROP FUNCTION IF EXISTS public.delete_draft_budget_item(BIGINT, BIGINT);
--   3. DROP TRIGGER IF EXISTS check_budget_item_write_allowed_trigger ON public.budget_items;
--   4. DROP FUNCTION IF EXISTS public.check_budget_item_write_allowed();
--   5. DROP TRIGGER IF EXISTS budget_workflow_transition_trigger ON public.budgets;
--   6. DROP FUNCTION IF EXISTS public.check_budget_workflow_transition();
--   7. ALTER TABLE public.budget_items DROP CONSTRAINT IF EXISTS budget_items_category_check, DROP COLUMN IF EXISTS category;
--   8. ALTER TABLE public.budgets
--        DROP CONSTRAINT IF EXISTS budgets_rejection_check,
--        DROP CONSTRAINT IF EXISTS budgets_submission_check,
--        DROP CONSTRAINT IF EXISTS budget_approval_status_check,
--        ALTER COLUMN approval_status DROP DEFAULT,
--        DROP COLUMN IF EXISTS submitted_by, DROP COLUMN IF EXISTS submitted_at,
--        DROP COLUMN IF EXISTS rejected_by, DROP COLUMN IF EXISTS rejected_at,
--        DROP COLUMN IF EXISTS revision_reason;
--   9. Recreate original budget_approval_status_check:
--        ALTER TABLE public.budgets ADD CONSTRAINT budget_approval_status_check
--        CHECK (approval_status IN ('PENDING', 'APPROVED', 'REJECTED'));
-- ============================================================================

BEGIN;

-- 0. Safe migration preconditions (prevent partial/incompatible runs)
DO $$
DECLARE
  v_missing_tables TEXT[];
  v_missing_cols   TEXT[];
BEGIN
  SELECT ARRAY_AGG(u.tbl)
  INTO v_missing_tables
  FROM unnest(ARRAY['budgets', 'budget_items', 'projects', 'design_versions', 'users', 'roles']) AS u(tbl)
  WHERE to_regclass(format('public.%I', u.tbl)) IS NULL;

  IF v_missing_tables IS NOT NULL THEN
    RAISE EXCEPTION 'Migration precondition failed: missing table(s): %', array_to_string(v_missing_tables, ', ');
  END IF;

  SELECT ARRAY_AGG(req.tbl || '.' || req.col)
  INTO v_missing_cols
  FROM (
    VALUES
      ('budgets', 'budget_id'),
      ('budgets', 'project_id'),
      ('budgets', 'design_id'),
      ('budgets', 'version_number'),
      ('budgets', 'approval_status'),
      ('budgets', 'prepared_by'),
      ('budgets', 'approved_by'),
      ('budgets', 'approved_at'),
      ('budgets', 'budget_notes'),
      ('budgets', 'created_at'),
      ('budget_items', 'budget_item_id'),
      ('budget_items', 'budget_id'),
      ('budget_items', 'item_name'),
      ('budget_items', 'description'),
      ('budget_items', 'quantity'),
      ('budget_items', 'unit_cost'),
      ('budget_items', 'total_cost'),
      ('budget_items', 'created_at'),
      ('users', 'is_active'),
      ('users', 'role_id'),
      ('roles', 'role_name')
  ) AS req(tbl, col)
  WHERE NOT EXISTS (
    SELECT 1
    FROM information_schema.columns c
    WHERE c.table_schema = 'public'
      AND c.table_name = req.tbl
      AND c.column_name = req.col
  );

  IF v_missing_cols IS NOT NULL THEN
    RAISE EXCEPTION 'Migration precondition failed: missing column(s): %', array_to_string(v_missing_cols, ', ');
  END IF;

  IF to_regclass('public.budget_history') IS NOT NULL THEN
    RAISE EXCEPTION 'Migration precondition failed: public.budget_history already exists.';
  END IF;
END $$;

-- Ensure composite UNIQUE (project_id, budget_id) exists on public.budgets
-- without dropping any existing constraint (e.g. budget_project_budget_unique
-- referenced by quotations.quotation_project_budget_fk).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'budgets'
      AND c.contype IN ('u', 'p')
      AND (
        SELECT ARRAY_AGG(a.attname::TEXT ORDER BY u.ord)
        FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = u.attnum
      ) = ARRAY['project_id', 'budget_id']
  ) THEN
    ALTER TABLE public.budgets
      ADD CONSTRAINT budget_project_budget_unique UNIQUE (project_id, budget_id);
  END IF;
END $$;

-- 1. Extend public.budgets (preserve all existing rows and statuses)
ALTER TABLE public.budgets
  ADD COLUMN IF NOT EXISTS submitted_by BIGINT,
  ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS rejected_by BIGINT,
  ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS revision_reason TEXT;

-- Backfill submission metadata for pre-existing PENDING budgets using prepared_by/created_at
-- so they can still be approved or rejected under Phase 2 constraints.
-- Do NOT update APPROVED rows (blocked by prevent_approved_budget_changes_trigger)
-- and do NOT invent historical rejection reasons or actors for existing REJECTED rows.
UPDATE public.budgets
SET submitted_by = COALESCE(submitted_by, prepared_by),
    submitted_at = COALESCE(submitted_at, created_at)
WHERE approval_status = 'PENDING'
  AND (submitted_by IS NULL OR submitted_at IS NULL);

ALTER TABLE public.budgets
  DROP CONSTRAINT IF EXISTS budget_submitted_by_fk,
  DROP CONSTRAINT IF EXISTS budget_rejected_by_fk,
  DROP CONSTRAINT IF EXISTS budget_approval_status_check,
  DROP CONSTRAINT IF EXISTS budgets_rejection_check,
  DROP CONSTRAINT IF EXISTS budgets_submission_check;

ALTER TABLE public.budgets
  ALTER COLUMN approval_status SET DEFAULT 'DRAFT';

-- budgets_rejection_check and budgets_submission_check use NOT VALID so pre-existing
-- Phase 1 APPROVED/REJECTED rows without Phase 2 metadata remain intact while all
-- new inserts and updates are strictly validated.
ALTER TABLE public.budgets
  ADD CONSTRAINT budget_submitted_by_fk
    FOREIGN KEY (submitted_by) REFERENCES public.users(user_id) ON DELETE RESTRICT,
  ADD CONSTRAINT budget_rejected_by_fk
    FOREIGN KEY (rejected_by) REFERENCES public.users(user_id) ON DELETE RESTRICT,
  ADD CONSTRAINT budget_approval_status_check
    CHECK (approval_status IN ('DRAFT', 'PENDING', 'APPROVED', 'REJECTED')),
  ADD CONSTRAINT budgets_rejection_check
    CHECK (
      (approval_status <> 'REJECTED' AND rejected_by IS NULL AND rejected_at IS NULL AND revision_reason IS NULL)
      OR
      (approval_status = 'REJECTED' AND rejected_by IS NOT NULL AND rejected_at IS NOT NULL AND revision_reason IS NOT NULL AND TRIM(revision_reason) <> '')
    ) NOT VALID,
  ADD CONSTRAINT budgets_submission_check
    CHECK (
      (approval_status = 'DRAFT' AND submitted_by IS NULL AND submitted_at IS NULL)
      OR
      (approval_status IN ('PENDING', 'APPROVED', 'REJECTED') AND submitted_by IS NOT NULL AND submitted_at IS NOT NULL)
    ) NOT VALID;

-- Workflow transition guard on public.budgets
-- Trigger firing order on public.budgets (alphabetical):
--   1. budget_design_approval_trigger (existing: BEFORE INSERT OR UPDATE OF design_id, project_id)
--   2. budget_owner_approval_trigger (existing: BEFORE INSERT OR UPDATE OF approval_status, approved_by)
--   3. budget_workflow_transition_trigger (new: BEFORE INSERT OR UPDATE)
--   4. prevent_approved_budget_changes_trigger (existing: BEFORE DELETE OR UPDATE)
-- Note: app.current_user_id is a transaction-local GUC set by Express from req.session
--       (SELECT set_config('app.current_user_id', $1, true)); it does not independently
--       authenticate the HTTP user at the database layer.
CREATE OR REPLACE FUNCTION public.check_budget_workflow_transition()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_session_user_raw TEXT;
  v_session_user_id BIGINT;
  v_role_name VARCHAR(50);
  v_is_active BOOLEAN;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.approval_status IS DISTINCT FROM 'DRAFT' THEN
      RAISE EXCEPTION 'New budgets must be created with status DRAFT.';
    END IF;

    IF NEW.submitted_by IS NOT NULL OR NEW.submitted_at IS NOT NULL
       OR NEW.approved_by IS NOT NULL OR NEW.approved_at IS NOT NULL
       OR NEW.rejected_by IS NOT NULL OR NEW.rejected_at IS NOT NULL
       OR NEW.revision_reason IS NOT NULL THEN
      RAISE EXCEPTION 'New DRAFT budgets cannot have submission, approval, or rejection metadata.';
    END IF;

    v_session_user_raw := NULLIF(TRIM(current_setting('app.current_user_id', true)), '');
    IF v_session_user_raw IS NULL OR v_session_user_raw !~ '^\d+$' THEN
      RAISE EXCEPTION 'Trusted session actor (app.current_user_id) must be set to a valid user ID in the transaction.';
    END IF;
    v_session_user_id := v_session_user_raw::BIGINT;

    IF NEW.prepared_by IS DISTINCT FROM v_session_user_id THEN
      RAISE EXCEPTION 'Budget preparer (%) does not match trusted session actor (%).', NEW.prepared_by, v_session_user_id;
    END IF;

    SELECT u.is_active, r.role_name
    INTO v_is_active, v_role_name
    FROM public.users u
    JOIN public.roles r ON r.role_id = u.role_id
    WHERE u.user_id = NEW.prepared_by;

    IF NOT FOUND OR v_is_active IS NOT TRUE OR v_role_name NOT IN ('ACCOUNTS', 'OWNER') THEN
      RAISE EXCEPTION 'Budget preparer (%) must be an active ACCOUNTS or OWNER user.', NEW.prepared_by;
    END IF;

    RETURN NEW;
  END IF;

  -- TG_OP = 'UPDATE'
  IF OLD.approval_status = 'APPROVED' THEN
    RAISE EXCEPTION 'Approved budgets cannot be updated or deleted. Create a new budget version instead.';
  END IF;

  IF NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.design_id IS DISTINCT FROM OLD.design_id
     OR NEW.version_number IS DISTINCT FROM OLD.version_number
     OR NEW.prepared_by IS DISTINCT FROM OLD.prepared_by THEN
    RAISE EXCEPTION 'Budget project, design, version_number, and prepared_by cannot be modified.';
  END IF;

  IF OLD.approval_status = 'REJECTED' THEN
    RAISE EXCEPTION 'Rejected budgets are read-only. Create a new budget version instead.';
  END IF;

  IF OLD.approval_status = 'DRAFT' THEN
    IF NEW.approval_status NOT IN ('DRAFT', 'PENDING') THEN
      RAISE EXCEPTION 'A DRAFT budget can only remain DRAFT or be submitted to PENDING.';
    END IF;

    IF NEW.approved_by IS NOT NULL OR NEW.approved_at IS NOT NULL THEN
      RAISE EXCEPTION 'A DRAFT or PENDING budget cannot have approval metadata.';
    END IF;

    IF NEW.approval_status = 'PENDING' THEN
      IF NEW.submitted_by IS NULL OR NEW.submitted_at IS NULL THEN
        RAISE EXCEPTION 'Submitting a budget requires submitted_by and submitted_at.';
      END IF;

      v_session_user_raw := NULLIF(TRIM(current_setting('app.current_user_id', true)), '');
      IF v_session_user_raw IS NULL OR v_session_user_raw !~ '^\d+$' THEN
        RAISE EXCEPTION 'Trusted session actor (app.current_user_id) must be set to a valid user ID in the transaction.';
      END IF;
      v_session_user_id := v_session_user_raw::BIGINT;

      IF NEW.submitted_by IS DISTINCT FROM v_session_user_id THEN
        RAISE EXCEPTION 'Budget submitter (%) does not match trusted session actor (%).', NEW.submitted_by, v_session_user_id;
      END IF;

      SELECT u.is_active, r.role_name
      INTO v_is_active, v_role_name
      FROM public.users u
      JOIN public.roles r ON r.role_id = u.role_id
      WHERE u.user_id = NEW.submitted_by;

      IF NOT FOUND OR v_is_active IS NOT TRUE OR v_role_name NOT IN ('ACCOUNTS', 'OWNER') THEN
        RAISE EXCEPTION 'Only an active ACCOUNTS or OWNER user can submit a budget.';
      END IF;
    END IF;
  ELSIF OLD.approval_status = 'PENDING' THEN
    IF NEW.approval_status NOT IN ('APPROVED', 'REJECTED') THEN
      RAISE EXCEPTION 'A PENDING budget can only transition to APPROVED or REJECTED.';
    END IF;

    IF NEW.submitted_by IS DISTINCT FROM OLD.submitted_by
       OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at THEN
      RAISE EXCEPTION 'Budget submission metadata cannot be modified after submission.';
    END IF;

    IF NEW.submitted_by IS NULL OR NEW.submitted_at IS NULL THEN
      RAISE EXCEPTION 'A submitted budget must have submitted_by and submitted_at.';
    END IF;

    v_session_user_raw := NULLIF(TRIM(current_setting('app.current_user_id', true)), '');
    IF v_session_user_raw IS NULL OR v_session_user_raw !~ '^\d+$' THEN
      RAISE EXCEPTION 'Trusted session actor (app.current_user_id) must be set to a valid user ID in the transaction.';
    END IF;
    v_session_user_id := v_session_user_raw::BIGINT;

    IF NEW.approval_status = 'APPROVED' THEN
      -- Role 'OWNER' is also enforced by budget_owner_approval_trigger; verify active status here too
      IF NEW.approved_by IS NULL OR NEW.approved_at IS NULL THEN
        RAISE EXCEPTION 'Approving a budget requires approved_by and approved_at.';
      END IF;

      IF NEW.approved_by IS DISTINCT FROM v_session_user_id THEN
        RAISE EXCEPTION 'Budget approver (%) does not match trusted session actor (%).', NEW.approved_by, v_session_user_id;
      END IF;

      SELECT u.is_active, r.role_name
      INTO v_is_active, v_role_name
      FROM public.users u
      JOIN public.roles r ON r.role_id = u.role_id
      WHERE u.user_id = NEW.approved_by;

      IF NOT FOUND OR v_is_active IS NOT TRUE OR v_role_name <> 'OWNER' THEN
        RAISE EXCEPTION 'Only an active OWNER can approve a budget.';
      END IF;
    ELSIF NEW.approval_status = 'REJECTED' THEN
      IF NEW.approved_by IS NOT NULL OR NEW.approved_at IS NOT NULL THEN
        RAISE EXCEPTION 'A rejected budget cannot have approval metadata.';
      END IF;

      IF NEW.rejected_by IS NULL OR NEW.rejected_at IS NULL OR NEW.revision_reason IS NULL OR TRIM(NEW.revision_reason) = '' THEN
        RAISE EXCEPTION 'Requesting a budget revision requires rejected_by, rejected_at, and a non-empty revision_reason.';
      END IF;

      IF NEW.rejected_by IS DISTINCT FROM v_session_user_id THEN
        RAISE EXCEPTION 'Budget revision requester (%) does not match trusted session actor (%).', NEW.rejected_by, v_session_user_id;
      END IF;

      SELECT u.is_active, r.role_name
      INTO v_is_active, v_role_name
      FROM public.users u
      JOIN public.roles r ON r.role_id = u.role_id
      WHERE u.user_id = NEW.rejected_by;

      IF NOT FOUND OR v_is_active IS NOT TRUE OR v_role_name <> 'OWNER' THEN
        RAISE EXCEPTION 'Only an active OWNER can request a budget revision.';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS budget_workflow_transition_trigger ON public.budgets;
CREATE TRIGGER budget_workflow_transition_trigger
  BEFORE INSERT OR UPDATE ON public.budgets
  FOR EACH ROW
  EXECUTE FUNCTION public.check_budget_workflow_transition();

-- 2. Extend public.budget_items with category & DRAFT-only mutation/deletion guard
ALTER TABLE public.budget_items
  ADD COLUMN IF NOT EXISTS category VARCHAR(30);

-- Backfill existing records safely
UPDATE public.budget_items
SET category = CASE
  WHEN item_name ILIKE '%Labour%' THEN 'Labour'
  WHEN item_name ILIKE '%Transport%' THEN 'Transport'
  WHEN item_name ILIKE '%Installation%' THEN 'Installation'
  WHEN item_name ILIKE '%LED%' OR item_name ILIKE '%Frame%' OR item_name ILIKE '%Material%' THEN 'Materials'
  ELSE 'Other'
END
WHERE category IS NULL;

ALTER TABLE public.budget_items
  ALTER COLUMN category SET DEFAULT 'Other',
  ALTER COLUMN category SET NOT NULL;

ALTER TABLE public.budget_items
  DROP CONSTRAINT IF EXISTS budget_items_category_check,
  DROP CONSTRAINT IF EXISTS budget_item_total_check;

ALTER TABLE public.budget_items
  ADD CONSTRAINT budget_items_category_check
    CHECK (category IN ('Materials', 'Labour', 'Transport', 'Installation', 'Other')),
  ADD CONSTRAINT budget_item_total_check
    CHECK (total_cost = ROUND(quantity * unit_cost, 2));

CREATE INDEX IF NOT EXISTS idx_budget_items_budget_id
  ON public.budget_items (budget_id, budget_item_id ASC);

CREATE OR REPLACE FUNCTION public.check_budget_item_write_allowed()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_session_user_raw TEXT;
  v_session_user_id BIGINT;
  v_is_active BOOLEAN;
  v_role_name VARCHAR(50);
  v_budget_id BIGINT;
  v_approval_status VARCHAR(20);
  v_prepared_by BIGINT;
BEGIN
  v_session_user_raw := NULLIF(TRIM(current_setting('app.current_user_id', true)), '');
  IF v_session_user_raw IS NULL OR v_session_user_raw !~ '^\d+$' THEN
    RAISE EXCEPTION 'Trusted session actor (app.current_user_id) must be set to a valid user ID in the transaction.';
  END IF;
  v_session_user_id := v_session_user_raw::BIGINT;

  SELECT u.is_active, r.role_name
  INTO v_is_active, v_role_name
  FROM public.users u
  JOIN public.roles r ON r.role_id = u.role_id
  WHERE u.user_id = v_session_user_id;

  IF NOT FOUND OR v_is_active IS NOT TRUE OR v_role_name NOT IN ('ACCOUNTS', 'OWNER') THEN
    RAISE EXCEPTION 'Only active ACCOUNTS or OWNER users can modify or delete budget items.';
  END IF;

  v_budget_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.budget_id ELSE NEW.budget_id END;

  IF TG_OP = 'UPDATE' AND NEW.budget_id IS DISTINCT FROM OLD.budget_id THEN
    RAISE EXCEPTION 'Cannot move a budget item to a different budget.';
  END IF;

  -- Lock parent budget FOR UPDATE (canonical lock order: budgets -> budget_items)
  SELECT b.approval_status, b.prepared_by
  INTO v_approval_status, v_prepared_by
  FROM public.budgets b
  WHERE b.budget_id = v_budget_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Parent budget (%) does not exist.', v_budget_id;
  END IF;

  IF v_approval_status <> 'DRAFT' THEN
    RAISE EXCEPTION 'Budget items can only be modified or deleted when the parent budget is DRAFT (current status: %).', v_approval_status;
  END IF;

  IF v_role_name <> 'OWNER' AND v_prepared_by IS DISTINCT FROM v_session_user_id THEN
    RAISE EXCEPTION 'Only the budget preparer or an active OWNER can modify or delete draft budget items.';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS check_budget_item_write_allowed_trigger ON public.budget_items;
CREATE TRIGGER check_budget_item_write_allowed_trigger
  BEFORE INSERT OR UPDATE OR DELETE ON public.budget_items
  FOR EACH ROW
  EXECUTE FUNCTION public.check_budget_item_write_allowed();

-- 3. Create immutable public.budget_history table
-- Audit Completeness & Trusted Actor Contract (Application-Managed, Transactional):
--   budget_history is intentionally application-managed (not auto-populated by DB triggers)
--   because budget_items lacks a per-row actor column and Express connects via the shared
--   signboard_app pool. Every budget mutation below MUST run inside a single DB transaction
--   that first executes parameterized:
--     SELECT set_config('app.current_user_id', $1, true)
--   where $1 is derived exclusively from req.session (never from req.body/req.query/req.params).
--   Note: A custom PostgreSQL GUC (app.current_user_id) does NOT independently authenticate
--   the HTTP user at the database layer; it relies on Express setting it truthfully from
--   req.session within the transaction.
--   Required history inserts per operation:
--     1. Budget creation       -> action_type = 'CREATE'
--     2. Item addition         -> action_type = 'ITEM_ADD'
--     3. Item update           -> action_type = 'ITEM_UPDATE'
--     4. Item removal          -> action_type = 'ITEM_REMOVE' (with delete_draft_budget_item())
--     5. Budget submission     -> action_type = 'SUBMIT'
--     6. Budget approval       -> action_type = 'APPROVE'
--     7. Revision request      -> action_type = 'REQUEST_REVISION' (non-empty change_reason)
CREATE TABLE public.budget_history (
  history_id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  budget_id BIGINT NOT NULL,
  project_id BIGINT NOT NULL,
  action_type VARCHAR(30) NOT NULL,
  field_name VARCHAR(100),
  old_value TEXT,
  new_value TEXT,
  change_reason TEXT,
  changed_by BIGINT NOT NULL REFERENCES public.users(user_id) ON DELETE RESTRICT,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT budget_history_project_budget_fk
    FOREIGN KEY (project_id, budget_id)
    REFERENCES public.budgets (project_id, budget_id)
    ON DELETE RESTRICT,
  CONSTRAINT budget_history_action_check
    CHECK (action_type IN ('CREATE', 'SUBMIT', 'APPROVE', 'REQUEST_REVISION', 'ITEM_ADD', 'ITEM_UPDATE', 'ITEM_REMOVE')),
  CONSTRAINT budget_history_revision_reason_check
    CHECK (
      action_type <> 'REQUEST_REVISION'
      OR (change_reason IS NOT NULL AND TRIM(change_reason) <> '')
    )
);

CREATE INDEX idx_budget_history_budget_changed
  ON public.budget_history (budget_id, changed_at DESC, history_id DESC);

CREATE INDEX idx_budget_history_project_changed
  ON public.budget_history (project_id, changed_at DESC, history_id DESC);

CREATE UNIQUE INDEX uq_budget_history_singleton_actions
  ON public.budget_history (project_id, budget_id, action_type)
  WHERE action_type IN ('CREATE', 'SUBMIT', 'APPROVE', 'REQUEST_REVISION');

CREATE OR REPLACE FUNCTION public.validate_budget_history_actor()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_session_user_raw TEXT;
  v_session_user_id BIGINT;
  v_is_active BOOLEAN;
  v_role_name VARCHAR(50);
  v_approval_status VARCHAR(20);
  v_expected_status VARCHAR(20);
  v_prepared_by BIGINT;
  v_submitted_by BIGINT;
  v_approved_by BIGINT;
  v_rejected_by BIGINT;
BEGIN
  v_session_user_raw := NULLIF(TRIM(current_setting('app.current_user_id', true)), '');
  IF v_session_user_raw IS NULL OR v_session_user_raw !~ '^\d+$' THEN
    RAISE EXCEPTION 'Trusted session actor (app.current_user_id) must be set to a valid user ID in the transaction.';
  END IF;
  v_session_user_id := v_session_user_raw::BIGINT;

  IF NEW.changed_by IS DISTINCT FROM v_session_user_id THEN
    RAISE EXCEPTION 'History actor (%) does not match trusted session actor (%).', NEW.changed_by, v_session_user_id;
  END IF;

  SELECT u.is_active, r.role_name
  INTO v_is_active, v_role_name
  FROM public.users u
  JOIN public.roles r ON r.role_id = u.role_id
  WHERE u.user_id = NEW.changed_by;

  IF NOT FOUND OR v_is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'Budget history actor (%) is invalid or inactive.', NEW.changed_by;
  END IF;

  IF v_role_name IS NULL OR v_role_name NOT IN ('OWNER', 'ACCOUNTS') THEN
    RAISE EXCEPTION 'Only active OWNER or ACCOUNTS users can record budget history.';
  END IF;

  IF NEW.action_type IN ('APPROVE', 'REQUEST_REVISION') AND v_role_name <> 'OWNER' THEN
    RAISE EXCEPTION 'Only an active OWNER can record % budget history.', NEW.action_type;
  END IF;

  SELECT b.approval_status, b.prepared_by, b.submitted_by, b.approved_by, b.rejected_by
  INTO v_approval_status, v_prepared_by, v_submitted_by, v_approved_by, v_rejected_by
    FROM public.budgets b
  WHERE b.budget_id = NEW.budget_id
    AND b.project_id = NEW.project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Parent budget (%) for project (%) does not exist.', NEW.budget_id, NEW.project_id;
  END IF;

  v_expected_status := CASE NEW.action_type
    WHEN 'CREATE' THEN 'DRAFT'
    WHEN 'ITEM_ADD' THEN 'DRAFT'
    WHEN 'ITEM_UPDATE' THEN 'DRAFT'
    WHEN 'ITEM_REMOVE' THEN 'DRAFT'
    WHEN 'SUBMIT' THEN 'PENDING'
    WHEN 'APPROVE' THEN 'APPROVED'
    WHEN 'REQUEST_REVISION' THEN 'REJECTED'
  END;

  IF v_approval_status IS DISTINCT FROM v_expected_status THEN
    RAISE EXCEPTION '% history requires parent budget status % (current status: %).', NEW.action_type, v_expected_status, v_approval_status;
  END IF;

  IF NEW.action_type IN ('ITEM_ADD', 'ITEM_UPDATE', 'ITEM_REMOVE') THEN
    IF v_role_name <> 'OWNER' AND v_prepared_by IS DISTINCT FROM NEW.changed_by THEN
      RAISE EXCEPTION 'Only the budget preparer or an active OWNER can record % history.', NEW.action_type;
    END IF;
  ELSIF NEW.action_type = 'CREATE' AND NEW.changed_by IS DISTINCT FROM v_prepared_by THEN
    RAISE EXCEPTION 'CREATE history actor (%) must match budget prepared_by (%).', NEW.changed_by, v_prepared_by;
  ELSIF NEW.action_type = 'SUBMIT' AND NEW.changed_by IS DISTINCT FROM v_submitted_by THEN
    RAISE EXCEPTION 'SUBMIT history actor (%) must match budget submitted_by (%).', NEW.changed_by, v_submitted_by;
  ELSIF NEW.action_type = 'APPROVE' AND NEW.changed_by IS DISTINCT FROM v_approved_by THEN
    RAISE EXCEPTION 'APPROVE history actor (%) must match budget approved_by (%).', NEW.changed_by, v_approved_by;
  ELSIF NEW.action_type = 'REQUEST_REVISION' AND NEW.changed_by IS DISTINCT FROM v_rejected_by THEN
    RAISE EXCEPTION 'REQUEST_REVISION history actor (%) must match budget rejected_by (%).', NEW.changed_by, v_rejected_by;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_budget_history_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  RAISE EXCEPTION 'Budget history records cannot be updated.';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_budget_history_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  RAISE EXCEPTION 'Budget history records cannot be deleted.';
  RETURN OLD;
END;
$$;

CREATE TRIGGER validate_budget_history_actor_trigger
  BEFORE INSERT ON public.budget_history
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_budget_history_actor();

CREATE TRIGGER prevent_budget_history_update_trigger
  BEFORE UPDATE ON public.budget_history
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_budget_history_update();

CREATE TRIGGER prevent_budget_history_delete_trigger
  BEFORE DELETE ON public.budget_history
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_budget_history_delete();

-- 4. Controlled DRAFT-only item deletion function (avoids granting unrestricted DELETE on budget_items)
-- Authorization boundary:
--   - Enforced in PostgreSQL: DRAFT-only parent status, item/budget membership,
--     trusted transaction-local actor (app.current_user_id) is active ACCOUNTS/OWNER,
--     and actor is either the budget's prepared_by user or an OWNER.
--   - Must remain in Express application layer: HTTP session authentication (req.session),
--     executing parameterized `SELECT set_config('app.current_user_id', $1, true)` from
--     req.session (never client input), and inserting the corresponding 'ITEM_REMOVE' row
--     into budget_history.
DROP FUNCTION IF EXISTS public.delete_draft_budget_item(BIGINT, BIGINT, BIGINT);

CREATE OR REPLACE FUNCTION public.delete_draft_budget_item(
  p_budget_item_id BIGINT,
  p_budget_id BIGINT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_session_user_raw TEXT;
  v_session_user_id BIGINT;
  v_is_active BOOLEAN;
  v_role_name VARCHAR(50);
  v_approval_status VARCHAR(20);
  v_prepared_by BIGINT;
BEGIN
  v_session_user_raw := NULLIF(TRIM(current_setting('app.current_user_id', true)), '');
  IF v_session_user_raw IS NULL OR v_session_user_raw !~ '^\d+$' THEN
    RAISE EXCEPTION 'Trusted session actor (app.current_user_id) must be set to a valid user ID in the transaction.';
  END IF;
  v_session_user_id := v_session_user_raw::BIGINT;

  SELECT u.is_active, r.role_name
  INTO v_is_active, v_role_name
  FROM public.users u
  JOIN public.roles r ON r.role_id = u.role_id
  WHERE u.user_id = v_session_user_id;

  IF NOT FOUND OR v_is_active IS NOT TRUE OR v_role_name NOT IN ('ACCOUNTS', 'OWNER') THEN
    RAISE EXCEPTION 'Only active ACCOUNTS or OWNER users can delete draft budget items.';
  END IF;

  SELECT b.approval_status, b.prepared_by
  INTO v_approval_status, v_prepared_by
  FROM public.budgets b
  WHERE b.budget_id = p_budget_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Budget (%) not found.', p_budget_id;
  END IF;

  IF v_approval_status <> 'DRAFT' THEN
    RAISE EXCEPTION 'Budget items can only be deleted when the parent budget is DRAFT.';
  END IF;

  IF v_role_name <> 'OWNER' AND v_prepared_by IS DISTINCT FROM v_session_user_id THEN
    RAISE EXCEPTION 'Only the budget preparer or an active OWNER can delete draft budget items.';
  END IF;

  PERFORM 1
  FROM public.budget_items bi
  WHERE bi.budget_item_id = p_budget_item_id
    AND bi.budget_id = p_budget_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Budget item (%) not found for budget (%).', p_budget_item_id, p_budget_id;
  END IF;

  DELETE FROM public.budget_items
  WHERE budget_item_id = p_budget_item_id
    AND budget_id = p_budget_id;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_draft_budget_item(BIGINT, BIGINT) FROM PUBLIC;

COMMIT;
