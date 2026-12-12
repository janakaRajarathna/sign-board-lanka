-- ============================================================================
-- Migration: Design Management (Submission, Owner Review & Audit History)
-- Description: Extends public.design_versions with file & rejection metadata,
--              adds immutable append-only public.design_history populated
--              automatically by SECURITY DEFINER triggers, restricts
--              approval/revision decisions to active OWNERs, enforces workflow
--              transitions, concurrency safety, and APPROVED/REJECTED
--              immutability at the database level.
-- Target Role: Schema owner / DBA (DO NOT run as signboard_app)
-- ============================================================================
-- Implementation Notes:
--   1. Stage Transition (Stage 3 -> Stage 4):
--      Do NOT add a second stage-transition mechanism in SQL. The application
--      approval service must call the existing public.change_project_stage()
--      function to advance Stage 3 (DESIGN) to Stage 4 (BUDGET_AND_QUOTATION)
--      in the SAME database transaction as design approval and automatic
--      design_history creation.
--   2. Legacy Design History:
--      Existing public.design_versions records remain completely unchanged.
--      Historical SUBMITTED / APPROVED rows are NOT backfilled or fabricated
--      into public.design_history because legacy rows lack app.current_user_id
--      session context, already-APPROVED rows no longer satisfy PENDING state
--      checks, and legacy actors cannot be safely re-validated at deployment
--      time. Audit history in public.design_history begins from migration
--      deployment.
-- ============================================================================
-- Rollback Guidance (if reverting before Design Management data is created):
--   1. DROP TRIGGER IF EXISTS record_design_history_trigger ON public.design_versions;
--   2. DROP FUNCTION IF EXISTS public.record_design_history();
--   3. DROP TABLE IF EXISTS public.design_history CASCADE;
--   4. DROP TRIGGER IF EXISTS design_workflow_transition_trigger ON public.design_versions;
--   5. DROP FUNCTION IF EXISTS public.check_design_workflow_transition();
--   6. DROP INDEX IF EXISTS public.uq_design_versions_one_pending_per_project;
--   7. DROP INDEX IF EXISTS public.uq_design_versions_one_approved_per_project;
--   8. Restore original check_design_approver() and prevent_approved_design_changes() if needed.
--   9. ALTER TABLE public.design_versions
--        DROP CONSTRAINT IF EXISTS design_versions_decision_check,
--        DROP CONSTRAINT IF EXISTS design_versions_file_size_check,
--        DROP COLUMN IF EXISTS original_filename,
--        DROP COLUMN IF EXISTS stored_filename,
--        DROP COLUMN IF EXISTS mime_type,
--        DROP COLUMN IF EXISTS file_size,
--        DROP COLUMN IF EXISTS rejected_by,
--        DROP COLUMN IF EXISTS rejected_at,
--        DROP COLUMN IF EXISTS revision_reason;
-- ============================================================================

BEGIN;

-- 0. Safe migration preconditions (prevent partial/incompatible runs)
DO $$
DECLARE
  v_missing_tables        TEXT[];
  v_missing_cols          TEXT[];
  v_missing_triggers      TEXT[];
  v_approval_nullable     TEXT;
  v_bad_status_ids        TEXT;
  v_bad_approved_ids      TEXT;
  v_bad_pending_ids       TEXT;
  v_existing_rejected_ids TEXT;
  v_dup_pending_projects  TEXT;
  v_dup_approved_projects TEXT;
BEGIN
  SELECT ARRAY_AGG(u.tbl)
  INTO v_missing_tables
  FROM unnest(ARRAY['design_versions', 'projects', 'project_assignments', 'budgets', 'users', 'roles']) AS u(tbl)
  WHERE to_regclass(format('public.%I', u.tbl)) IS NULL;

  IF v_missing_tables IS NOT NULL THEN
    RAISE EXCEPTION 'Migration precondition failed: missing table(s): %', array_to_string(v_missing_tables, ', ');
  END IF;

  SELECT ARRAY_AGG(req.tbl || '.' || req.col)
  INTO v_missing_cols
  FROM (
    VALUES
      ('design_versions', 'design_id'),
      ('design_versions', 'project_id'),
      ('design_versions', 'version_number'),
      ('design_versions', 'design_file_path'),
      ('design_versions', 'design_notes'),
      ('design_versions', 'approval_status'),
      ('design_versions', 'approved_at'),
      ('design_versions', 'approved_by'),
      ('design_versions', 'created_by'),
      ('design_versions', 'created_at'),
      ('projects', 'project_id'),
      ('projects', 'project_status'),
      ('project_assignments', 'project_id'),
      ('project_assignments', 'user_id'),
      ('project_assignments', 'ended_at'),
      ('budgets', 'design_id'),
      ('users', 'user_id'),
      ('users', 'role_id'),
      ('users', 'is_active'),
      ('roles', 'role_id'),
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

  SELECT c.is_nullable
  INTO v_approval_nullable
  FROM information_schema.columns c
  WHERE c.table_schema = 'public'
    AND c.table_name = 'design_versions'
    AND c.column_name = 'approval_status';

  IF v_approval_nullable IS DISTINCT FROM 'NO' THEN
    RAISE EXCEPTION 'Migration precondition failed: public.design_versions.approval_status must be NOT NULL (is_nullable=%).', COALESCE(v_approval_nullable, '<missing>');
  END IF;

  SELECT ARRAY_AGG(req.trg)
  INTO v_missing_triggers
  FROM unnest(ARRAY['design_approver_role_trigger', 'prevent_approved_design_changes_trigger']) AS req(trg)
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_trigger t
    WHERE t.tgrelid = 'public.design_versions'::regclass
      AND t.tgname = req.trg
      AND NOT t.tgisinternal
  );

  IF v_missing_triggers IS NOT NULL THEN
    RAISE EXCEPTION 'Migration precondition failed: missing expected trigger(s) on public.design_versions: %', array_to_string(v_missing_triggers, ', ');
  END IF;

  IF to_regclass('public.design_history') IS NOT NULL THEN
    RAISE EXCEPTION 'Migration precondition failed: public.design_history already exists.';
  END IF;

  -- Validate existing public.design_versions rows without modifying any data
  SELECT string_agg(design_id::text, ', ' ORDER BY design_id)
  INTO v_bad_status_ids
  FROM public.design_versions
  WHERE approval_status IS NULL
     OR approval_status NOT IN ('PENDING', 'APPROVED', 'REJECTED');

  IF v_bad_status_ids IS NOT NULL THEN
    RAISE EXCEPTION 'Migration precondition failed: unsupported approval_status in design_versions design_id(s): %', v_bad_status_ids;
  END IF;

  SELECT string_agg(design_id::text, ', ' ORDER BY design_id)
  INTO v_bad_approved_ids
  FROM public.design_versions
  WHERE approval_status = 'APPROVED'
    AND (approved_by IS NULL OR approved_at IS NULL);

  IF v_bad_approved_ids IS NOT NULL THEN
    RAISE EXCEPTION 'Migration precondition failed: APPROVED design_versions missing approved_by/approved_at for design_id(s): %', v_bad_approved_ids;
  END IF;

  SELECT string_agg(design_id::text, ', ' ORDER BY design_id)
  INTO v_bad_pending_ids
  FROM public.design_versions
  WHERE approval_status = 'PENDING'
    AND (approved_by IS NOT NULL OR approved_at IS NOT NULL);

  IF v_bad_pending_ids IS NOT NULL THEN
    RAISE EXCEPTION 'Migration precondition failed: PENDING design_versions have unexpected approval metadata for design_id(s): %', v_bad_pending_ids;
  END IF;

  SELECT string_agg(design_id::text, ', ' ORDER BY design_id)
  INTO v_existing_rejected_ids
  FROM public.design_versions
  WHERE approval_status = 'REJECTED';

  IF v_existing_rejected_ids IS NOT NULL THEN
    RAISE EXCEPTION 'Migration precondition failed: pre-existing REJECTED design_versions lack rejected_by/rejected_at/revision_reason for design_id(s): %', v_existing_rejected_ids;
  END IF;

  SELECT string_agg(project_id::text, ', ' ORDER BY project_id)
  INTO v_dup_pending_projects
  FROM (
    SELECT project_id
    FROM public.design_versions
    WHERE approval_status = 'PENDING'
    GROUP BY project_id
    HAVING COUNT(*) > 1
  ) dup_p;

  IF v_dup_pending_projects IS NOT NULL THEN
    RAISE EXCEPTION 'Migration precondition failed: multiple PENDING design versions exist for project_id(s): %', v_dup_pending_projects;
  END IF;

  SELECT string_agg(project_id::text, ', ' ORDER BY project_id)
  INTO v_dup_approved_projects
  FROM (
    SELECT project_id
    FROM public.design_versions
    WHERE approval_status = 'APPROVED'
    GROUP BY project_id
    HAVING COUNT(*) > 1
  ) dup_a;

  IF v_dup_approved_projects IS NOT NULL THEN
    RAISE EXCEPTION 'Migration precondition failed: multiple APPROVED design versions exist for project_id(s): %', v_dup_approved_projects;
  END IF;
END $$;

-- Ensure composite UNIQUE (project_id, design_id) exists on public.design_versions
-- without dropping any existing constraint (e.g. design_project_design_unique
-- referenced by budgets.budget_project_design_fk).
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
      ) = ARRAY['project_id', 'design_id']
  ) THEN
    ALTER TABLE public.design_versions
      ADD CONSTRAINT design_project_design_unique UNIQUE (project_id, design_id);
  END IF;
END $$;

-- 1. Extend public.design_versions with file metadata and rejection/revision metadata
-- Note: File metadata columns remain nullable at the table level so pre-existing
--       APPROVED rows are not mutated (preserving prevent_approved_design_changes_trigger).
--       New INSERTs require full file metadata via check_design_workflow_transition().
ALTER TABLE public.design_versions
  ADD COLUMN IF NOT EXISTS original_filename VARCHAR(255),
  ADD COLUMN IF NOT EXISTS stored_filename VARCHAR(255),
  ADD COLUMN IF NOT EXISTS mime_type VARCHAR(100),
  ADD COLUMN IF NOT EXISTS file_size INTEGER,
  ADD COLUMN IF NOT EXISTS rejected_by BIGINT REFERENCES public.users(user_id),
  ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS revision_reason TEXT;

ALTER TABLE public.design_versions
  DROP CONSTRAINT IF EXISTS design_versions_file_size_check,
  DROP CONSTRAINT IF EXISTS design_versions_decision_check;

ALTER TABLE public.design_versions
  ADD CONSTRAINT design_versions_file_size_check
    CHECK (file_size IS NULL OR file_size > 0),
  ADD CONSTRAINT design_versions_decision_check
    CHECK (
      (approval_status = 'PENDING' AND approved_by IS NULL AND approved_at IS NULL AND rejected_by IS NULL AND rejected_at IS NULL AND revision_reason IS NULL)
      OR
      (approval_status = 'APPROVED' AND approved_by IS NOT NULL AND approved_at IS NOT NULL AND rejected_by IS NULL AND rejected_at IS NULL AND revision_reason IS NULL)
      OR
      (approval_status = 'REJECTED' AND approved_by IS NULL AND approved_at IS NULL AND rejected_by IS NOT NULL AND rejected_at IS NOT NULL AND revision_reason IS NOT NULL AND TRIM(revision_reason) <> '')
    );

CREATE INDEX IF NOT EXISTS idx_design_versions_project_version
  ON public.design_versions (project_id, version_number DESC, design_id DESC);

CREATE INDEX IF NOT EXISTS idx_design_versions_status_created
  ON public.design_versions (approval_status, created_at ASC);

CREATE UNIQUE INDEX uq_design_versions_one_pending_per_project
  ON public.design_versions (project_id)
  WHERE approval_status = 'PENDING';

CREATE UNIQUE INDEX uq_design_versions_one_approved_per_project
  ON public.design_versions (project_id)
  WHERE approval_status = 'APPROVED';

-- 2. Correct check_design_approver() to permit active OWNER only (remove PROJECT_MANAGER)
CREATE OR REPLACE FUNCTION public.check_design_approver()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_role_name VARCHAR(50);
  v_is_active BOOLEAN;
BEGIN
  IF NEW.approval_status = 'APPROVED' THEN
    IF NEW.approved_by IS NULL THEN
      RAISE EXCEPTION 'Design approval requires an authorized OWNER user.';
    END IF;

    SELECT u.is_active, r.role_name
    INTO v_is_active, v_role_name
    FROM public.users u
    JOIN public.roles r ON r.role_id = u.role_id
    WHERE u.user_id = NEW.approved_by;

    IF NOT FOUND OR v_is_active IS NOT TRUE OR v_role_name IS DISTINCT FROM 'OWNER' THEN
      RAISE EXCEPTION 'Only an active OWNER can approve designs.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- 3. Extend prevent_approved_design_changes() to also protect REJECTED versions
CREATE OR REPLACE FUNCTION public.prevent_approved_design_changes()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  IF OLD.approval_status IN ('APPROVED', 'REJECTED')
     OR EXISTS (
       SELECT 1
       FROM public.budgets b
       WHERE b.design_id = OLD.design_id
     )
  THEN
    RAISE EXCEPTION 'Approved, rejected, or budget-linked designs cannot be updated or deleted. Create a new design version instead.';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  RETURN NEW;
END;
$$;

-- 4. Workflow transition & concurrency guard on public.design_versions
-- Trigger firing order on public.design_versions (alphabetical):
--   BEFORE:
--     1. design_approver_role_trigger (existing: BEFORE INSERT OR UPDATE OF approval_status, approved_by)
--     2. design_workflow_transition_trigger (new: BEFORE INSERT OR UPDATE)
--     3. prevent_approved_design_changes_trigger (existing: BEFORE DELETE OR UPDATE)
--   AFTER:
--     4. record_design_history_trigger (new: AFTER INSERT OR UPDATE, SECURITY DEFINER)
-- Note: app.current_user_id is a transaction-local GUC set by Express from req.session
--       (SELECT set_config('app.current_user_id', $1, true)); it does not independently
--       authenticate the HTTP user at the database layer.
CREATE OR REPLACE FUNCTION public.check_design_workflow_transition()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_session_user_raw TEXT;
  v_session_user_id  BIGINT;
  v_role_name        VARCHAR(50);
  v_is_active        BOOLEAN;
  v_project_status   VARCHAR(20);
  v_current_stage_id BIGINT;
  v_expected_version INTEGER;
BEGIN
  v_session_user_raw := NULLIF(TRIM(current_setting('app.current_user_id', true)), '');
  IF v_session_user_raw IS NULL OR v_session_user_raw !~ '^\d+$' THEN
    RAISE EXCEPTION 'Trusted session actor (app.current_user_id) must be set to a valid user ID in the transaction.';
  END IF;
  v_session_user_id := v_session_user_raw::BIGINT;

  IF TG_OP = 'INSERT' THEN
    IF NEW.approval_status IS DISTINCT FROM 'PENDING' THEN
      RAISE EXCEPTION 'New design versions must be inserted with status PENDING.';
    END IF;

    IF NEW.approved_by IS NOT NULL OR NEW.approved_at IS NOT NULL
       OR NEW.rejected_by IS NOT NULL OR NEW.rejected_at IS NOT NULL
       OR NEW.revision_reason IS NOT NULL THEN
      RAISE EXCEPTION 'New PENDING design versions cannot have approval or rejection metadata.';
    END IF;

    IF NEW.design_file_path IS NULL OR TRIM(NEW.design_file_path) = ''
       OR NEW.original_filename IS NULL OR TRIM(NEW.original_filename) = ''
       OR NEW.stored_filename IS NULL OR TRIM(NEW.stored_filename) = ''
       OR NEW.mime_type IS NULL OR TRIM(NEW.mime_type) = ''
       OR NEW.file_size IS NULL OR NEW.file_size <= 0 THEN
      RAISE EXCEPTION 'New design versions require valid file metadata (path, original_filename, stored_filename, mime_type, file_size).';
    END IF;

    IF NEW.created_by IS DISTINCT FROM v_session_user_id THEN
      RAISE EXCEPTION 'Design submitter (%) does not match trusted session actor (%).', NEW.created_by, v_session_user_id;
    END IF;

    SELECT u.is_active, r.role_name
    INTO v_is_active, v_role_name
    FROM public.users u
    JOIN public.roles r ON r.role_id = u.role_id
    WHERE u.user_id = NEW.created_by;

    IF NOT FOUND OR v_is_active IS NOT TRUE OR v_role_name IS DISTINCT FROM 'PROJECT_MANAGER' THEN
      RAISE EXCEPTION 'Only an active PROJECT_MANAGER can submit a design version.';
    END IF;

    -- Lock parent project row to serialize concurrent submissions and version numbering
    SELECT p.project_status, p.current_stage_id
    INTO v_project_status, v_current_stage_id
    FROM public.projects p
    WHERE p.project_id = NEW.project_id
    FOR UPDATE;

    IF NOT FOUND OR v_project_status IS DISTINCT FROM 'ACTIVE' THEN
      RAISE EXCEPTION 'Design versions can only be submitted for ACTIVE projects.';
    END IF;

    IF v_current_stage_id IS DISTINCT FROM 3 THEN
      RAISE EXCEPTION 'Design versions can only be submitted when the project is at Stage 3 (DESIGN).';
    END IF;

    -- Lock active assignment row(s) with FOR SHARE to prevent concurrent unassignment
    PERFORM 1
    FROM public.project_assignments pa
    WHERE pa.project_id = NEW.project_id
      AND pa.user_id = NEW.created_by
      AND pa.ended_at IS NULL
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'PROJECT_MANAGER (%) is not actively assigned to project (%).', NEW.created_by, NEW.project_id;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.design_versions d
      WHERE d.project_id = NEW.project_id
        AND d.approval_status = 'APPROVED'
    ) THEN
      RAISE EXCEPTION 'Cannot submit a new design version: project (%) already has an APPROVED design.', NEW.project_id;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.design_versions d
      WHERE d.project_id = NEW.project_id
        AND d.approval_status = 'PENDING'
    ) THEN
      RAISE EXCEPTION 'Cannot submit a new design version: project (%) already has a PENDING design awaiting review.', NEW.project_id;
    END IF;

    SELECT COALESCE(MAX(d.version_number), 0) + 1
    INTO v_expected_version
    FROM public.design_versions d
    WHERE d.project_id = NEW.project_id;

    IF NEW.version_number IS DISTINCT FROM v_expected_version THEN
      RAISE EXCEPTION 'Design version_number (%) must equal next sequential version (%) for project (%).',
        NEW.version_number, v_expected_version, NEW.project_id;
    END IF;

    RETURN NEW;
  END IF;

  -- TG_OP = 'UPDATE'
  IF OLD.approval_status IN ('APPROVED', 'REJECTED') THEN
    RAISE EXCEPTION 'Approved or rejected design versions cannot be modified. Submit a new version instead.';
  END IF;

  IF OLD.approval_status IS DISTINCT FROM 'PENDING' THEN
    RAISE EXCEPTION 'Only PENDING design versions can transition (current status: %).', COALESCE(OLD.approval_status, '<NULL>');
  END IF;

  IF NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.version_number IS DISTINCT FROM OLD.version_number
     OR NEW.design_file_path IS DISTINCT FROM OLD.design_file_path
     OR NEW.original_filename IS DISTINCT FROM OLD.original_filename
     OR NEW.stored_filename IS DISTINCT FROM OLD.stored_filename
     OR NEW.mime_type IS DISTINCT FROM OLD.mime_type
     OR NEW.file_size IS DISTINCT FROM OLD.file_size
     OR NEW.design_notes IS DISTINCT FROM OLD.design_notes
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Design submission details and file metadata cannot be modified after submission.';
  END IF;

  IF NEW.approval_status IS NULL
     OR (NEW.approval_status IS DISTINCT FROM 'APPROVED' AND NEW.approval_status IS DISTINCT FROM 'REJECTED') THEN
    RAISE EXCEPTION 'A PENDING design version must transition to non-null APPROVED or REJECTED.';
  END IF;

  -- Lock parent project row to ensure project remains ACTIVE and at Stage 3 during decision
  SELECT p.project_status, p.current_stage_id
  INTO v_project_status, v_current_stage_id
  FROM public.projects p
  WHERE p.project_id = NEW.project_id
  FOR SHARE;

  IF NOT FOUND OR v_project_status IS DISTINCT FROM 'ACTIVE' THEN
    RAISE EXCEPTION 'Design decisions can only be recorded for ACTIVE projects.';
  END IF;

  IF v_current_stage_id IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'Design decisions can only be recorded when the project is at Stage 3 (DESIGN).';
  END IF;

  IF NEW.approval_status = 'APPROVED' THEN
    IF NEW.approved_by IS NULL OR NEW.approved_at IS NULL
       OR NEW.rejected_by IS NOT NULL OR NEW.rejected_at IS NOT NULL OR NEW.revision_reason IS NOT NULL THEN
      RAISE EXCEPTION 'Approving a design requires approved_by and approved_at, with no rejection metadata.';
    END IF;

    IF NEW.approved_by IS DISTINCT FROM v_session_user_id THEN
      RAISE EXCEPTION 'Design approver (%) does not match trusted session actor (%).', NEW.approved_by, v_session_user_id;
    END IF;

    SELECT u.is_active, r.role_name
    INTO v_is_active, v_role_name
    FROM public.users u
    JOIN public.roles r ON r.role_id = u.role_id
    WHERE u.user_id = NEW.approved_by;

    IF NOT FOUND OR v_is_active IS NOT TRUE OR v_role_name IS DISTINCT FROM 'OWNER' THEN
      RAISE EXCEPTION 'Only an active OWNER can approve a design.';
    END IF;
  ELSIF NEW.approval_status = 'REJECTED' THEN
    IF NEW.approved_by IS NOT NULL OR NEW.approved_at IS NOT NULL THEN
      RAISE EXCEPTION 'A rejected design cannot have approval metadata.';
    END IF;

    IF NEW.rejected_by IS NULL OR NEW.rejected_at IS NULL
       OR NEW.revision_reason IS NULL OR TRIM(NEW.revision_reason) = '' THEN
      RAISE EXCEPTION 'Requesting a design revision requires rejected_by, rejected_at, and a non-empty revision_reason.';
    END IF;

    IF NEW.rejected_by IS DISTINCT FROM v_session_user_id THEN
      RAISE EXCEPTION 'Design revision requester (%) does not match trusted session actor (%).', NEW.rejected_by, v_session_user_id;
    END IF;

    SELECT u.is_active, r.role_name
    INTO v_is_active, v_role_name
    FROM public.users u
    JOIN public.roles r ON r.role_id = u.role_id
    WHERE u.user_id = NEW.rejected_by;

    IF NOT FOUND OR v_is_active IS NOT TRUE OR v_role_name IS DISTINCT FROM 'OWNER' THEN
      RAISE EXCEPTION 'Only an active OWNER can request a design revision.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS design_workflow_transition_trigger ON public.design_versions;
CREATE TRIGGER design_workflow_transition_trigger
  BEFORE INSERT OR UPDATE ON public.design_versions
  FOR EACH ROW
  EXECUTE FUNCTION public.check_design_workflow_transition();

-- 5. Immutable append-only public.design_history table
CREATE TABLE public.design_history (
  history_id BIGSERIAL PRIMARY KEY,
  design_id BIGINT NOT NULL,
  project_id BIGINT NOT NULL,
  action_type VARCHAR(30) NOT NULL,
  changed_by BIGINT NOT NULL REFERENCES public.users(user_id),
  change_reason TEXT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT design_history_project_design_fk
    FOREIGN KEY (project_id, design_id)
    REFERENCES public.design_versions(project_id, design_id),
  CONSTRAINT design_history_action_type_check
    CHECK (action_type IN ('SUBMITTED', 'APPROVED', 'REVISION_REQUESTED')),
  CONSTRAINT design_history_revision_reason_check
    CHECK (
      action_type <> 'REVISION_REQUESTED'
      OR (change_reason IS NOT NULL AND TRIM(change_reason) <> '')
    )
);

CREATE INDEX idx_design_history_design_changed
  ON public.design_history (design_id, changed_at DESC, history_id DESC);

CREATE INDEX idx_design_history_project_changed
  ON public.design_history (project_id, changed_at DESC, history_id DESC);

CREATE UNIQUE INDEX uq_design_history_singleton_actions
  ON public.design_history (project_id, design_id, action_type);

CREATE OR REPLACE FUNCTION public.validate_design_history_actor()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_session_user_raw TEXT;
  v_session_user_id  BIGINT;
  v_is_active        BOOLEAN;
  v_role_name        VARCHAR(50);
  v_approval_status  VARCHAR(20);
  v_expected_status  VARCHAR(20);
  v_created_by       BIGINT;
  v_approved_by      BIGINT;
  v_rejected_by      BIGINT;
  v_revision_reason  TEXT;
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
    RAISE EXCEPTION 'Design history actor (%) is invalid or inactive.', NEW.changed_by;
  END IF;

  IF NEW.action_type = 'SUBMITTED' AND v_role_name IS DISTINCT FROM 'PROJECT_MANAGER' THEN
    RAISE EXCEPTION 'Only an active PROJECT_MANAGER can record SUBMITTED design history.';
  END IF;

  IF NEW.action_type IN ('APPROVED', 'REVISION_REQUESTED') AND v_role_name IS DISTINCT FROM 'OWNER' THEN
    RAISE EXCEPTION 'Only an active OWNER can record % design history.', NEW.action_type;
  END IF;

  SELECT d.approval_status, d.created_by, d.approved_by, d.rejected_by, d.revision_reason
  INTO v_approval_status, v_created_by, v_approved_by, v_rejected_by, v_revision_reason
  FROM public.design_versions d
  WHERE d.design_id = NEW.design_id
    AND d.project_id = NEW.project_id;
  -- FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Parent design (%) for project (%) does not exist.', NEW.design_id, NEW.project_id;
  END IF;

  v_expected_status := CASE NEW.action_type
    WHEN 'SUBMITTED' THEN 'PENDING'
    WHEN 'APPROVED' THEN 'APPROVED'
    WHEN 'REVISION_REQUESTED' THEN 'REJECTED'
  END;

  IF v_approval_status IS DISTINCT FROM v_expected_status THEN
    RAISE EXCEPTION '% history requires parent design status % (current status: %).', NEW.action_type, v_expected_status, v_approval_status;
  END IF;

  IF NEW.action_type = 'SUBMITTED' AND NEW.changed_by IS DISTINCT FROM v_created_by THEN
    RAISE EXCEPTION 'SUBMITTED history actor (%) must match design created_by (%).', NEW.changed_by, v_created_by;
  ELSIF NEW.action_type = 'APPROVED' AND NEW.changed_by IS DISTINCT FROM v_approved_by THEN
    RAISE EXCEPTION 'APPROVED history actor (%) must match design approved_by (%).', NEW.changed_by, v_approved_by;
  ELSIF NEW.action_type = 'REVISION_REQUESTED' THEN
    IF NEW.changed_by IS DISTINCT FROM v_rejected_by THEN
      RAISE EXCEPTION 'REVISION_REQUESTED history actor (%) must match design rejected_by (%).', NEW.changed_by, v_rejected_by;
    END IF;
    IF NEW.change_reason IS NULL OR TRIM(NEW.change_reason) = '' THEN
      RAISE EXCEPTION 'REVISION_REQUESTED history requires a non-empty change_reason.';
    END IF;
    IF NEW.change_reason IS DISTINCT FROM v_revision_reason THEN
      RAISE EXCEPTION 'REVISION_REQUESTED history change_reason must exactly match parent design revision_reason.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_design_history_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  RAISE EXCEPTION 'Design history records cannot be updated.';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_design_history_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  RAISE EXCEPTION 'Design history records cannot be deleted.';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_design_history_truncate()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  RAISE EXCEPTION 'Design history records cannot be truncated.';
  RETURN NULL;
END;
$$;

CREATE TRIGGER validate_design_history_actor_trigger
  BEFORE INSERT ON public.design_history
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_design_history_actor();

CREATE TRIGGER prevent_design_history_update_trigger
  BEFORE UPDATE ON public.design_history
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_design_history_update();

CREATE TRIGGER prevent_design_history_delete_trigger
  BEFORE DELETE ON public.design_history
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_design_history_delete();

CREATE TRIGGER prevent_design_history_truncate_trigger
  BEFORE TRUNCATE ON public.design_history
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.prevent_design_history_truncate();

-- 6. Automatic mandatory design_history creation (SECURITY DEFINER trigger on design_versions)
-- Ownership is transferred to signboard_function_owner in 003_design_management_permissions.sql.
CREATE OR REPLACE FUNCTION public.record_design_history()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_session_user_raw TEXT;
  v_session_user_id  BIGINT;
BEGIN
  v_session_user_raw := NULLIF(TRIM(current_setting('app.current_user_id', true)), '');
  IF v_session_user_raw IS NULL OR v_session_user_raw !~ '^\d+$' THEN
    RAISE EXCEPTION 'Trusted session actor (app.current_user_id) must be set to a valid user ID in the transaction.';
  END IF;
  v_session_user_id := v_session_user_raw::BIGINT;

  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.design_history (
      design_id,
      project_id,
      action_type,
      changed_by,
      change_reason,
      metadata
    ) VALUES (
      NEW.design_id,
      NEW.project_id,
      'SUBMITTED',
      v_session_user_id,
      NULLIF(TRIM(NEW.design_notes), ''),
      jsonb_build_object(
        'version_number', NEW.version_number,
        'original_filename', NEW.original_filename
      )
    );
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.approval_status = 'PENDING' THEN
    IF NEW.approval_status = 'APPROVED' THEN
      INSERT INTO public.design_history (
        design_id,
        project_id,
        action_type,
        changed_by,
        change_reason,
        metadata
      ) VALUES (
        NEW.design_id,
        NEW.project_id,
        'APPROVED',
        v_session_user_id,
        NULL,
        jsonb_build_object('version_number', NEW.version_number)
      );
    ELSIF NEW.approval_status = 'REJECTED' THEN
      INSERT INTO public.design_history (
        design_id,
        project_id,
        action_type,
        changed_by,
        change_reason,
        metadata
      ) VALUES (
        NEW.design_id,
        NEW.project_id,
        'REVISION_REQUESTED',
        v_session_user_id,
        NEW.revision_reason,
        jsonb_build_object('version_number', NEW.version_number)
      );
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS record_design_history_trigger ON public.design_versions;
CREATE TRIGGER record_design_history_trigger
  AFTER INSERT OR UPDATE ON public.design_versions
  FOR EACH ROW
  EXECUTE FUNCTION public.record_design_history();

COMMIT;
