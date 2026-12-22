-- ============================================================================
-- Migration 009: Budget Management Security & Workflow Hardening
-- Description:
--   - B-01: Harden public.check_design_approval() with fixed search_path and
--           explicit public.design_versions qualification.
--   - B-02: Harden public.check_budget_owner() with fixed search_path and
--           explicit public.users / public.roles qualification.
--   - D-01: Harden public.check_budget_workflow_transition() with full
--           NULL-safe actor/preparer authorization, DRAFT->PENDING non-empty check,
--           immutable field guards (including budget_id and created_at),
--           PENDING budget_notes immutability, and cross-state metadata checks.
--   - A-01: Enforce at most one active budget (DRAFT, PENDING, APPROVED) per
--           project via partial unique index uq_budgets_one_active_per_project.
--
-- Target Role: Schema owner / DBA (DO NOT run as signboard_app)
-- Transaction: Atomic (BEGIN ... COMMIT). Do NOT use CREATE INDEX CONCURRENTLY.
-- Legacy Data: Does NOT rewrite, backfill, or delete any existing rows.
-- ============================================================================
-- Rollback Guidance:
--   1. Execute inside BEGIN ... COMMIT as schema owner / DBA:
--        DROP INDEX IF EXISTS public.uq_budgets_one_active_per_project;
--   2. Re-apply the pre-009 CREATE OR REPLACE FUNCTION definitions saved from
--      pg_get_functiondef() (or 002_budget_management_phase2.sql for
--      check_budget_workflow_transition()) for:
--        - public.check_design_approval()
--        - public.check_budget_owner()
--        - public.check_budget_workflow_transition()
--   No table data is altered by Migration 009.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 0. Preconditions
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_missing_tables   TEXT[];
  v_missing_cols     TEXT[];
  v_dup_projects     TEXT;
  v_null_status_count BIGINT;
  v_invalid_status_count BIGINT;
  v_trig_req         RECORD;
  v_expected_fn_oid  OID;
  v_trig_actual      RECORD;
BEGIN
  SELECT ARRAY_AGG(u.tbl)
  INTO v_missing_tables
  FROM unnest(ARRAY['budgets', 'budget_items', 'design_versions', 'users', 'roles']) AS u(tbl)
  WHERE to_regclass(format('public.%I', u.tbl)) IS NULL;

  IF v_missing_tables IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 009 precondition failed: missing table(s): %',
      array_to_string(v_missing_tables, ', ');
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
      ('budgets', 'submitted_by'),
      ('budgets', 'submitted_at'),
      ('budgets', 'approved_by'),
      ('budgets', 'approved_at'),
      ('budgets', 'rejected_by'),
      ('budgets', 'rejected_at'),
      ('budgets', 'revision_reason'),
      ('budgets', 'budget_notes'),
      ('budgets', 'created_at'),
      ('budget_items', 'budget_id'),
      ('design_versions', 'design_id'),
      ('design_versions', 'project_id'),
      ('design_versions', 'approval_status'),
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
    RAISE EXCEPTION 'Migration 009 precondition failed: missing column(s): %',
      array_to_string(v_missing_cols, ', ');
  END IF;

  -- Trigger preconditions: verify all three required BEFORE ROW INSERT OR UPDATE
  -- triggers exist on public.budgets, are enabled, invoke the exact expected
  -- public function OIDs, and have their expected UPDATE OF column sets. The
  -- design/owner triggers are baseline dependencies; the workflow trigger is
  -- required by D-01 and must already be installed. Do not recreate, rename,
  -- disable, or alter any of these triggers.
  FOR v_trig_req IN
    SELECT *
    FROM (
      VALUES
        ('budget_design_approval_trigger', 'check_design_approval', ARRAY['design_id', 'project_id']::TEXT[]),
        ('budget_owner_approval_trigger', 'check_budget_owner', ARRAY['approval_status', 'approved_by']::TEXT[]),
        ('budget_workflow_transition_trigger', 'check_budget_workflow_transition', ARRAY[]::TEXT[])
    ) AS req(tgname, fnname, expected_update_cols)
  LOOP
    SELECT p.oid
    INTO v_expected_fn_oid
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = v_trig_req.fnname
      AND p.pronargs = 0;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Migration 009 precondition failed: expected baseline function public.%() is missing.',
        v_trig_req.fnname;
    END IF;

    SELECT
      tn.nspname AS table_schema,
      tbl.relname AS table_name,
      t.tgname,
      t.tgenabled,
      t.tgtype,
      t.tgfoid,
      fn_ns.nspname AS fn_schema,
      p.proname AS fn_name,
      COALESCE(
        (
          SELECT ARRAY_AGG(a.attname::TEXT ORDER BY a.attname::TEXT COLLATE "C")
          FROM unnest(t.tgattr::SMALLINT[]) AS u(attnum)
          JOIN pg_attribute a
            ON a.attrelid = t.tgrelid
           AND a.attnum = u.attnum
           AND NOT a.attisdropped
        ),
        ARRAY[]::TEXT[]
      ) AS update_cols,
      COALESCE(array_length(t.tgattr::SMALLINT[], 1), 0) AS update_col_count,
      pg_get_triggerdef(t.oid) AS trigger_def
    INTO v_trig_actual
    FROM pg_trigger t
    JOIN pg_class tbl ON tbl.oid = t.tgrelid
    JOIN pg_namespace tn ON tn.oid = tbl.relnamespace
    JOIN pg_proc p ON p.oid = t.tgfoid
    JOIN pg_namespace fn_ns ON fn_ns.oid = p.pronamespace
    WHERE tn.nspname = 'public'
      AND tbl.relname = 'budgets'
      AND NOT t.tgisinternal
      AND t.tgname = v_trig_req.tgname;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Migration 009 precondition failed: baseline trigger % is missing on public.budgets.',
        v_trig_req.tgname;
    END IF;

    IF v_trig_actual.tgfoid IS DISTINCT FROM v_expected_fn_oid
       OR v_trig_actual.fn_schema IS DISTINCT FROM 'public'
       OR v_trig_actual.fn_name IS DISTINCT FROM v_trig_req.fnname THEN
      RAISE EXCEPTION 'Migration 009 precondition failed: trigger % on public.budgets is linked to %.%() (oid=%), expected public.%() (oid=%).',
        v_trig_req.tgname,
        v_trig_actual.fn_schema,
        v_trig_actual.fn_name,
        v_trig_actual.tgfoid,
        v_trig_req.fnname,
        v_expected_fn_oid;
    END IF;

    IF v_trig_actual.tgenabled IS DISTINCT FROM 'O' THEN
      RAISE EXCEPTION 'Migration 009 precondition failed: trigger % on public.budgets is not enabled (tgenabled=%).',
        v_trig_req.tgname, v_trig_actual.tgenabled;
    END IF;

    -- Require the exact BEFORE ROW INSERT OR UPDATE event mask (2 + 1 + 4 + 16 = 23).
    -- Reject any additional event bits as well as missing required bits.
    IF v_trig_actual.tgtype IS DISTINCT FROM 23 THEN
      RAISE EXCEPTION 'Migration 009 precondition failed: trigger % on public.budgets has timing/event mask %, expected exact mask 23 (BEFORE ROW INSERT OR UPDATE).',
        v_trig_req.tgname, v_trig_actual.trigger_def;
    END IF;

    -- Exact UPDATE OF column set check via pg_trigger.tgattr and pg_attribute.attnum
    -- (rejects missing, additional, duplicate, or dropped columns)
    IF v_trig_actual.update_col_count <> COALESCE(array_length(v_trig_req.expected_update_cols, 1), 0)
       OR v_trig_actual.update_cols IS DISTINCT FROM v_trig_req.expected_update_cols THEN
      RAISE EXCEPTION 'Migration 009 precondition failed: trigger % on public.budgets has UPDATE OF columns % (raw_count=%), expected exact set % (%).',
        v_trig_req.tgname,
        v_trig_actual.update_cols,
        v_trig_actual.update_col_count,
        v_trig_req.expected_update_cols,
        v_trig_actual.trigger_def;
    END IF;
  END LOOP;

  -- Preserve the baseline DELETE guard for approved budgets. The workflow
  -- transition trigger is INSERT/UPDATE-only; this existing BEFORE UPDATE OR
  -- DELETE trigger is the separate protection against deleting approved rows.
  SELECT
    t.tgenabled,
    t.tgtype,
    COALESCE(array_length(t.tgattr::SMALLINT[], 1), 0) AS update_col_count,
    p.oid AS actual_fn_oid,
    fn_ns.nspname AS fn_schema,
    p.proname AS fn_name
  INTO v_trig_actual
  FROM pg_trigger t
  JOIN pg_class tbl ON tbl.oid = t.tgrelid
  JOIN pg_namespace tn ON tn.oid = tbl.relnamespace
  JOIN pg_proc p ON p.oid = t.tgfoid
  JOIN pg_namespace fn_ns ON fn_ns.oid = p.pronamespace
  WHERE tn.nspname = 'public'
    AND tbl.relname = 'budgets'
    AND NOT t.tgisinternal
    AND t.tgname = 'prevent_approved_budget_changes_trigger';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Migration 009 precondition failed: required baseline trigger prevent_approved_budget_changes_trigger is missing on public.budgets.';
  END IF;

  IF v_trig_actual.tgenabled IS DISTINCT FROM 'O'
     OR v_trig_actual.tgtype IS DISTINCT FROM 27
     OR v_trig_actual.update_col_count <> 0
     OR v_trig_actual.fn_schema IS DISTINCT FROM 'public'
     OR v_trig_actual.fn_name IS DISTINCT FROM 'prevent_approved_budget_changes' THEN
    RAISE EXCEPTION 'Migration 009 precondition failed: prevent_approved_budget_changes_trigger must be enabled BEFORE ROW UPDATE OR DELETE and invoke public.prevent_approved_budget_changes() (enabled=%, tgtype=%, update_of_count=%, function=%.%).',
      v_trig_actual.tgenabled, v_trig_actual.tgtype,
      v_trig_actual.update_col_count, v_trig_actual.fn_schema, v_trig_actual.fn_name;
  END IF;

  -- D-01 legacy-data precondition: NULL is not a valid workflow state.
  -- Abort before replacing functions or creating the index; do not silently
  -- repair or reinterpret existing rows.
  SELECT COUNT(*)
  INTO v_null_status_count
  FROM public.budgets
  WHERE approval_status IS NULL;

  IF v_null_status_count > 0 THEN
    RAISE EXCEPTION 'Migration 009 precondition failed: % budget row(s) have NULL approval_status; remediate these rows under an approved data-repair plan before retrying.',
      v_null_status_count;
  END IF;

  -- Reject unknown legacy states before replacing the transition function.
  SELECT COUNT(*)
  INTO v_invalid_status_count
  FROM public.budgets
  WHERE approval_status NOT IN ('DRAFT', 'PENDING', 'APPROVED', 'REJECTED');

  IF v_invalid_status_count > 0 THEN
    RAISE EXCEPTION 'Migration 009 precondition failed: % budget row(s) have unsupported approval_status values; remediate them under an approved data-repair plan before retrying.',
      v_invalid_status_count;
  END IF;

  -- A-01 precondition: abort if duplicate active budgets exist
  SELECT STRING_AGG(d.project_id::TEXT, ', ' ORDER BY d.project_id)
  INTO v_dup_projects
  FROM (
    SELECT project_id
    FROM public.budgets
    WHERE approval_status IN ('DRAFT', 'PENDING', 'APPROVED')
    GROUP BY project_id
    HAVING COUNT(*) > 1
  ) d;

  IF v_dup_projects IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 009 aborted: duplicate active (DRAFT/PENDING/APPROVED) budgets exist for project_id(s): %',
      v_dup_projects;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 1. B-01: Harden public.check_design_approval()
--    Preserves owner and ACLs via CREATE OR REPLACE FUNCTION; keeps
--    SECURITY INVOKER; sets fixed search_path with pg_temp last; qualifies
--    public.design_versions.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.check_design_approval()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
    design_status VARCHAR(20);
BEGIN
    SELECT approval_status
    INTO design_status
    FROM public.design_versions
    WHERE design_id = NEW.design_id
      AND project_id = NEW.project_id;

    IF design_status IS DISTINCT FROM 'APPROVED' THEN
        RAISE EXCEPTION
        'Cannot create budget: Design must be APPROVED first.';
    END IF;

    RETURN NEW;
END;
$function$;

-- ----------------------------------------------------------------------------
-- 2. B-02: Harden public.check_budget_owner()
--    Preserves owner and ACLs via CREATE OR REPLACE FUNCTION; keeps
--    SECURITY INVOKER; sets fixed search_path with pg_temp last; qualifies
--    public.users and public.roles.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.check_budget_owner()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
    v_role_name VARCHAR(50);
BEGIN
    IF NEW.approval_status = 'APPROVED' THEN

        IF NEW.approved_by IS NULL THEN
            RAISE EXCEPTION
            'Budget approval requires an OWNER.';
        END IF;

        SELECT r.role_name
        INTO v_role_name
        FROM public.users u
        JOIN public.roles r ON r.role_id = u.role_id
        WHERE u.user_id = NEW.approved_by;

        IF v_role_name IS DISTINCT FROM 'OWNER' THEN
            RAISE EXCEPTION
            'Only OWNER can approve budgets.';
        END IF;

    END IF;

    RETURN NEW;
END;
$function$;

-- ----------------------------------------------------------------------------
-- 3. D-01: Harden public.check_budget_workflow_transition()
--    Invoked by BEFORE INSERT OR UPDATE trigger budget_workflow_transition_trigger
--    (no DELETE event). Preserves legacy APPROVED/REJECTED rows (read-only) and
--    legacy PENDING rows (non-empty item check applies only to DRAFT -> PENDING).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.check_budget_workflow_transition()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_session_user_raw TEXT;
  v_session_user_id BIGINT;
  v_role_name VARCHAR(50);
  v_is_active BOOLEAN;
BEGIN
  IF NEW.approval_status IS NULL THEN
    RAISE EXCEPTION 'Budget approval_status cannot be NULL';
  END IF;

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

    IF NOT FOUND OR v_is_active IS NOT TRUE OR v_role_name IS NULL
       OR v_role_name NOT IN ('ACCOUNTS', 'OWNER') THEN
      RAISE EXCEPTION 'Budget preparer (%) must be an active ACCOUNTS or OWNER user.', NEW.prepared_by;
    END IF;

    RETURN NEW;
  END IF;

  -- TG_OP = 'UPDATE'
  -- Defensive guard for legacy rows: the migration precondition rejects any
  -- existing NULL status rows, and this guard prevents a future bypass if one
  -- is introduced through an out-of-band path.
  IF OLD.approval_status IS NULL THEN
    RAISE EXCEPTION 'Budgets with NULL approval_status cannot be updated; remediate the legacy row before workflow changes.';
  END IF;

  IF OLD.approval_status = 'APPROVED' THEN
    RAISE EXCEPTION 'Approved budgets cannot be updated or deleted. Create a new budget version instead.';
  END IF;

  IF NEW.budget_id IS DISTINCT FROM OLD.budget_id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.design_id IS DISTINCT FROM OLD.design_id
     OR NEW.version_number IS DISTINCT FROM OLD.version_number
     OR NEW.prepared_by IS DISTINCT FROM OLD.prepared_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Budget identity, project, design, version_number, prepared_by, and created_at cannot be modified.';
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

    IF NEW.rejected_by IS NOT NULL OR NEW.rejected_at IS NOT NULL OR NEW.revision_reason IS NOT NULL THEN
      RAISE EXCEPTION 'A DRAFT or PENDING budget cannot have rejection metadata.';
    END IF;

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

    IF NOT FOUND OR v_is_active IS NOT TRUE OR v_role_name IS NULL
       OR v_role_name NOT IN ('ACCOUNTS', 'OWNER') THEN
      RAISE EXCEPTION 'Only an active ACCOUNTS or OWNER user can modify or submit a DRAFT budget.';
    END IF;

    IF v_role_name IS DISTINCT FROM 'OWNER' AND OLD.prepared_by IS DISTINCT FROM v_session_user_id THEN
      RAISE EXCEPTION 'Only the budget preparer or an active OWNER can modify or submit this DRAFT budget.';
    END IF;

    IF NEW.approval_status = 'DRAFT' THEN
      IF NEW.submitted_by IS NOT NULL OR NEW.submitted_at IS NOT NULL THEN
        RAISE EXCEPTION 'A DRAFT budget cannot have submission metadata.';
      END IF;
    ELSIF NEW.approval_status = 'PENDING' THEN
      IF NEW.submitted_by IS NULL OR NEW.submitted_at IS NULL THEN
        RAISE EXCEPTION 'Submitting a budget requires submitted_by and submitted_at.';
      END IF;

      IF NEW.submitted_by IS DISTINCT FROM v_session_user_id THEN
        RAISE EXCEPTION 'Budget submitter (%) does not match trusted session actor (%).', NEW.submitted_by, v_session_user_id;
      END IF;

      IF NOT EXISTS (
        SELECT 1
        FROM public.budget_items bi
        WHERE bi.budget_id = NEW.budget_id
      ) THEN
        RAISE EXCEPTION 'Cannot submit an empty budget. Add at least one line item first.';
      END IF;
    END IF;
  ELSIF OLD.approval_status = 'PENDING' THEN
    IF NEW.approval_status NOT IN ('APPROVED', 'REJECTED') THEN
      RAISE EXCEPTION 'A PENDING budget can only transition to APPROVED or REJECTED.';
    END IF;

    IF NEW.budget_notes IS DISTINCT FROM OLD.budget_notes THEN
      RAISE EXCEPTION 'Budget notes cannot be modified after submission.';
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
      IF NEW.rejected_by IS NOT NULL OR NEW.rejected_at IS NOT NULL OR NEW.revision_reason IS NOT NULL THEN
        RAISE EXCEPTION 'An approved budget cannot have rejection metadata.';
      END IF;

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

      IF NOT FOUND OR v_is_active IS NOT TRUE OR v_role_name IS DISTINCT FROM 'OWNER' THEN
        RAISE EXCEPTION 'Only an active OWNER can approve a budget.';
      END IF;
    ELSIF NEW.approval_status = 'REJECTED' THEN
      IF NEW.approved_by IS NOT NULL OR NEW.approved_at IS NOT NULL THEN
        RAISE EXCEPTION 'A rejected budget cannot have approval metadata.';
      END IF;

      IF NEW.rejected_by IS NULL OR NEW.rejected_at IS NULL
         OR NEW.revision_reason IS NULL OR TRIM(NEW.revision_reason) = '' THEN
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

      IF NOT FOUND OR v_is_active IS NOT TRUE OR v_role_name IS DISTINCT FROM 'OWNER' THEN
        RAISE EXCEPTION 'Only an active OWNER can request a budget revision.';
      END IF;
    END IF;
  ELSE
    RAISE EXCEPTION 'Unsupported legacy budget approval_status (%); remediate the row before workflow changes.',
      OLD.approval_status;
  END IF;

  RETURN NEW;
END;
$function$;

-- ----------------------------------------------------------------------------
-- 4. A-01: Enforce at most one active budget per project
--    Inspect catalog metadata if uq_budgets_one_active_per_project already
--    exists (table, uniqueness, validity, readiness, access method, indexed
--    column, and exact partial predicate). Skip only if identical; abort if
--    occupied by any incompatible index or relation.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_relkind     CHAR;
  v_table_ns    TEXT;
  v_table_name  TEXT;
  v_amname      TEXT;
  v_is_unique   BOOLEAN;
  v_is_valid    BOOLEAN;
  v_is_ready    BOOLEAN;
  v_is_live     BOOLEAN;
  v_is_immediate BOOLEAN;
  v_is_exclusion BOOLEAN;
  v_nkeyatts    SMALLINT;
  v_natts       SMALLINT;
  v_key_cols    TEXT[];
  v_pred_raw    TEXT;
  v_pred_norm   TEXT;
  v_pred_ok     BOOLEAN;
BEGIN
  SELECT c.relkind
  INTO v_relkind
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'uq_budgets_one_active_per_project';

  IF FOUND THEN
    IF v_relkind <> 'i' THEN
      RAISE EXCEPTION 'Migration 009 aborted: public.uq_budgets_one_active_per_project exists but is not an index (relkind=%).',
        v_relkind;
    END IF;

    SELECT
      tn.nspname,
      tbl.relname,
      am.amname,
      i.indisunique,
      i.indisvalid,
      i.indisready,
      i.indislive,
      i.indimmediate,
      i.indisexclusion,
      i.indnkeyatts,
      i.indnatts,
      (
        SELECT ARRAY_AGG(a.attname::TEXT ORDER BY u.ord)
        FROM unnest(i.indkey::SMALLINT[]) WITH ORDINALITY AS u(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.attnum
      ),
      pg_get_expr(i.indpred, i.indrelid)
    INTO
      v_table_ns,
      v_table_name,
      v_amname,
      v_is_unique,
      v_is_valid,
      v_is_ready,
      v_is_live,
      v_is_immediate,
      v_is_exclusion,
      v_nkeyatts,
      v_natts,
      v_key_cols,
      v_pred_raw
    FROM pg_class idx
    JOIN pg_namespace n ON n.oid = idx.relnamespace
    JOIN pg_index i ON i.indexrelid = idx.oid
    JOIN pg_class tbl ON tbl.oid = i.indrelid
    JOIN pg_namespace tn ON tn.oid = tbl.relnamespace
    JOIN pg_am am ON am.oid = idx.relam
    WHERE n.nspname = 'public'
      AND idx.relname = 'uq_budgets_one_active_per_project';

    -- Normalize PostgreSQL-emitted casts (array casts before scalar casts so no
    -- stray '[]' remains) and whitespace for exact structural predicate check
    v_pred_norm := COALESCE(v_pred_raw, '');
    v_pred_norm := replace(v_pred_norm, '::character varying[]', '');
    v_pred_norm := replace(v_pred_norm, '::character varying', '');
    v_pred_norm := replace(v_pred_norm, '::text[]', '');
    v_pred_norm := replace(v_pred_norm, '::text', '');
    v_pred_norm := replace(v_pred_norm, ' ', '');
    v_pred_norm := regexp_replace(v_pred_norm, '\((''[^'']+'')\)', '\1', 'g');
    v_pred_norm := replace(v_pred_norm, '(approval_status)', 'approval_status');

    v_pred_ok := v_pred_norm IN (
      '(approval_status=ANY(ARRAY[''DRAFT'',''PENDING'',''APPROVED'']))',
      '(approval_status=ANY((ARRAY[''DRAFT'',''PENDING'',''APPROVED''])))'
    );

    IF v_table_ns IS DISTINCT FROM 'public'
       OR v_table_name IS DISTINCT FROM 'budgets'
       OR v_amname IS DISTINCT FROM 'btree'
       OR v_is_unique IS NOT TRUE
       OR v_is_valid IS NOT TRUE
       OR v_is_ready IS NOT TRUE
       OR v_is_live IS NOT TRUE
       OR v_is_immediate IS NOT TRUE
       OR v_is_exclusion IS TRUE
       OR v_nkeyatts IS DISTINCT FROM 1
       OR v_natts IS DISTINCT FROM 1
       OR v_key_cols IS DISTINCT FROM ARRAY['project_id']
       OR v_pred_ok IS NOT TRUE THEN
      RAISE EXCEPTION
        'Migration 009 aborted: existing index public.uq_budgets_one_active_per_project is incompatible (table=%.%, am=%, unique=%, valid=%, ready=%, live=%, immediate=%, exclusion=%, key_cols=%, pred=%).',
        v_table_ns, v_table_name, v_amname, v_is_unique, v_is_valid, v_is_ready,
        v_is_live, v_is_immediate, v_is_exclusion, v_key_cols, v_pred_raw;
    END IF;

    RAISE NOTICE 'Skipping creation: compatible public.uq_budgets_one_active_per_project already exists.';
  ELSE
    CREATE UNIQUE INDEX uq_budgets_one_active_per_project
      ON public.budgets (project_id)
      WHERE approval_status IN ('DRAFT', 'PENDING', 'APPROVED');
  END IF;
END $$;

COMMIT;
