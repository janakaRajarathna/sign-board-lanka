-- ============================================================================
-- Migration: Site Visits Module
-- Description: Safely extends public.site_visits and creates
--              public.site_visit_photos and public.site_visit_history with
--              composite project/visit FKs, ON DELETE RESTRICT, DB-level
--              workflow/status guards, and immutable audit triggers.
-- Target Role: Schema owner / DBA (DO NOT run as signboard_app)
-- ============================================================================

BEGIN;

-- 0. Safe migration preconditions (prevent silent partial/incompatible runs)
DO $$
DECLARE
  v_missing_base TEXT[];
  v_missing_cols TEXT[];
BEGIN
  SELECT ARRAY_AGG(u.req_tbl)
  INTO v_missing_base
  FROM unnest(ARRAY['site_visits', 'projects', 'customers', 'users', 'roles']) AS u(req_tbl)
  WHERE to_regclass(format('public.%I', u.req_tbl)) IS NULL;

  IF v_missing_base IS NOT NULL THEN
    RAISE EXCEPTION 'Migration precondition failed: missing base table(s): %', array_to_string(v_missing_base, ', ');
  END IF;

  -- Verify all baseline columns referenced by this migration and its trigger functions exist
  SELECT ARRAY_AGG(req.tbl || '.' || req.col)
  INTO v_missing_cols
  FROM (
    VALUES
      ('site_visits', 'visit_id'),
      ('site_visits', 'project_id'),
      ('site_visits', 'visited_by'),
      ('site_visits', 'visit_date'),
      ('site_visits', 'requirements'),
      ('site_visits', 'measurements'),
      ('site_visits', 'visit_notes'),
      ('site_visits', 'created_at'),
      ('projects', 'project_id'),
      ('projects', 'customer_id'),
      ('projects', 'project_address'),
      ('projects', 'project_status'),
      ('customers', 'customer_id'),
      ('customers', 'address'),
      ('users', 'user_id'),
      ('users', 'is_active'),
      ('users', 'role_id'),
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
    RAISE EXCEPTION 'Migration precondition failed: missing required baseline column(s): %', array_to_string(v_missing_cols, ', ');
  END IF;

  -- Do not silently accept pre-existing site_visit_photos or site_visit_history tables
  IF to_regclass('public.site_visit_photos') IS NOT NULL THEN
    RAISE EXCEPTION 'Migration precondition failed: public.site_visit_photos already exists.';
  END IF;

  IF to_regclass('public.site_visit_history') IS NOT NULL THEN
    RAISE EXCEPTION 'Migration precondition failed: public.site_visit_history already exists.';
  END IF;
END $$;

-- 1. Extend public.site_visits safely while preserving all existing rows
ALTER TABLE public.site_visits
  ADD COLUMN IF NOT EXISTS site_address TEXT,
  ADD COLUMN IF NOT EXISTS time_slot VARCHAR(100),
  ADD COLUMN IF NOT EXISTS visit_status VARCHAR(20) NOT NULL DEFAULT 'SCHEDULED',
  ADD COLUMN IF NOT EXISTS cancellation_reason TEXT,
  ADD COLUMN IF NOT EXISTS created_by BIGINT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_by BIGINT,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_by BIGINT;

-- 2. Backfill existing records safely
-- 2a. site_address: parent project's project_address, then customer's address
UPDATE public.site_visits sv
SET site_address = COALESCE(
  NULLIF(TRIM(p.project_address), ''),
  NULLIF(TRIM(c.address), '')
)
FROM public.projects p
JOIN public.customers c ON c.customer_id = p.customer_id
WHERE sv.project_id = p.project_id
  AND (sv.site_address IS NULL OR TRIM(sv.site_address) = '');

-- 2b. created_by: backfill from visited_by for pre-existing rows
UPDATE public.site_visits
SET created_by = visited_by
WHERE created_by IS NULL;

-- 2c. Confirmed requirement: existing visit_id = 1 must be COMPLETED; do not alter other rows
DO $$
DECLARE
  v_updated_count INTEGER;
BEGIN
  UPDATE public.site_visits
  SET visit_status = 'COMPLETED'
  WHERE visit_id = 1;

  GET DIAGNOSTICS v_updated_count = ROW_COUNT;
  IF v_updated_count <> 1 THEN
    RAISE EXCEPTION 'Expected existing site_visits row with visit_id = 1 to be updated to COMPLETED, but updated % row(s).', v_updated_count;
  END IF;
END $$;

-- Fail loudly if any existing site_visit still lacks a valid site_address
DO $$
DECLARE
  v_missing_count INTEGER;
BEGIN
  SELECT COUNT(*) INTO v_missing_count
  FROM public.site_visits
  WHERE site_address IS NULL OR TRIM(site_address) = '';

  IF v_missing_count > 0 THEN
    RAISE EXCEPTION 'Cannot enforce NOT NULL on site_visits.site_address: % row(s) have no project_address or customer.address to backfill.', v_missing_count;
  END IF;
END $$;

ALTER TABLE public.site_visits
  ALTER COLUMN site_address SET NOT NULL,
  ALTER COLUMN created_by SET NOT NULL;

-- 3. Enforce ON DELETE RESTRICT on all foreign keys + composite unique key for child integrity
ALTER TABLE public.site_visits
  DROP CONSTRAINT IF EXISTS site_visit_project_fk,
  DROP CONSTRAINT IF EXISTS site_visit_user_fk,
  DROP CONSTRAINT IF EXISTS site_visit_created_by_fk,
  DROP CONSTRAINT IF EXISTS site_visit_updated_by_fk,
  DROP CONSTRAINT IF EXISTS site_visit_cancelled_by_fk,
  DROP CONSTRAINT IF EXISTS site_visits_project_visit_uq;

ALTER TABLE public.site_visits
  ADD CONSTRAINT site_visit_project_fk
    FOREIGN KEY (project_id) REFERENCES public.projects(project_id) ON DELETE RESTRICT,
  ADD CONSTRAINT site_visit_user_fk
    FOREIGN KEY (visited_by) REFERENCES public.users(user_id) ON DELETE RESTRICT,
  ADD CONSTRAINT site_visit_created_by_fk
    FOREIGN KEY (created_by) REFERENCES public.users(user_id) ON DELETE RESTRICT,
  ADD CONSTRAINT site_visit_updated_by_fk
    FOREIGN KEY (updated_by) REFERENCES public.users(user_id) ON DELETE RESTRICT,
  ADD CONSTRAINT site_visit_cancelled_by_fk
    FOREIGN KEY (cancelled_by) REFERENCES public.users(user_id) ON DELETE RESTRICT,
  ADD CONSTRAINT site_visits_project_visit_uq
    UNIQUE (project_id, visit_id);

-- 4. Check constraints for public.site_visits
ALTER TABLE public.site_visits
  DROP CONSTRAINT IF EXISTS site_visits_site_address_not_blank,
  DROP CONSTRAINT IF EXISTS site_visits_status_check,
  DROP CONSTRAINT IF EXISTS site_visits_cancellation_check;

ALTER TABLE public.site_visits
  ADD CONSTRAINT site_visits_site_address_not_blank
    CHECK (TRIM(site_address) <> ''),
  ADD CONSTRAINT site_visits_status_check
    CHECK (visit_status IN ('SCHEDULED', 'COMPLETED', 'CANCELLED')),
  ADD CONSTRAINT site_visits_cancellation_check
    CHECK (
      (visit_status <> 'CANCELLED' AND cancelled_at IS NULL AND cancelled_by IS NULL AND cancellation_reason IS NULL)
      OR
      (visit_status = 'CANCELLED' AND cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL AND cancellation_reason IS NOT NULL AND TRIM(cancellation_reason) <> '')
    );

-- 5. Indexes for public.site_visits
CREATE INDEX IF NOT EXISTS idx_site_visits_project_date
  ON public.site_visits (project_id, visit_date DESC, visit_id DESC);

CREATE INDEX IF NOT EXISTS idx_site_visits_project_status
  ON public.site_visits (project_id, visit_status);

-- 6. DB-level workflow & status protection on public.site_visits
CREATE OR REPLACE FUNCTION public.check_site_visit_write_allowed()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_project_status VARCHAR(20);
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.visit_status IS DISTINCT FROM 'SCHEDULED' THEN
      RAISE EXCEPTION 'New site visits must be created with status SCHEDULED.';
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.project_id IS DISTINCT FROM OLD.project_id THEN
      RAISE EXCEPTION 'Cannot move a site visit to a different project.';
    END IF;

    IF OLD.visit_status = 'CANCELLED' THEN
      RAISE EXCEPTION 'Cancelled site visits are read-only and cannot be modified.';
    END IF;

    IF OLD.visit_status = 'COMPLETED' AND NEW.visit_status = 'SCHEDULED' THEN
      RAISE EXCEPTION 'Completed site visits cannot be reverted to SCHEDULED.';
    END IF;
  END IF;

  -- Read parent project status without locking projects after site_visits to avoid
  -- lock-order inversion (projects -> site_visits vs site_visits -> projects).
  -- Application transactions lock projects FOR UPDATE before touching site_visits.
  SELECT p.project_status
  INTO v_project_status
  FROM public.projects p
  WHERE p.project_id = NEW.project_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Parent project (%) does not exist.', NEW.project_id;
  END IF;

  IF v_project_status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'Site visits can only be created or modified when the parent project is ACTIVE (current status: %).', v_project_status;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS check_site_visit_write_trigger ON public.site_visits;
DROP TRIGGER IF EXISTS prevent_cancelled_site_visit_update_trigger ON public.site_visits;
CREATE TRIGGER check_site_visit_write_trigger
  BEFORE INSERT OR UPDATE ON public.site_visits
  FOR EACH ROW
  EXECUTE FUNCTION public.check_site_visit_write_allowed();

-- 7. Create public.site_visit_photos with composite FK (project_id, visit_id) -> site_visits
CREATE TABLE public.site_visit_photos (
  photo_id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  visit_id BIGINT NOT NULL,
  project_id BIGINT NOT NULL,
  original_filename VARCHAR(255) NOT NULL,
  stored_filename VARCHAR(255) NOT NULL UNIQUE,
  storage_path TEXT NOT NULL,
  mime_type VARCHAR(50) NOT NULL,
  file_size BIGINT NOT NULL,
  uploaded_by BIGINT NOT NULL REFERENCES public.users(user_id) ON DELETE RESTRICT,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  is_removed BOOLEAN NOT NULL DEFAULT FALSE,
  removed_by BIGINT REFERENCES public.users(user_id) ON DELETE RESTRICT,
  removed_at TIMESTAMPTZ,
  CONSTRAINT site_visit_photos_project_visit_fk
    FOREIGN KEY (project_id, visit_id)
    REFERENCES public.site_visits (project_id, visit_id)
    ON DELETE RESTRICT,
  CONSTRAINT site_visit_photos_mime_check
    CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  CONSTRAINT site_visit_photos_size_check
    CHECK (file_size > 0 AND file_size <= 5242880),
  CONSTRAINT site_visit_photos_removal_check
    CHECK (
      (is_removed = FALSE AND removed_by IS NULL AND removed_at IS NULL)
      OR
      (is_removed = TRUE AND removed_by IS NOT NULL AND removed_at IS NOT NULL)
    )
);

CREATE INDEX idx_site_visit_photos_visit_active
  ON public.site_visit_photos (visit_id, is_removed, uploaded_at ASC, photo_id ASC);

CREATE INDEX idx_site_visit_photos_project
  ON public.site_visit_photos (project_id);

-- DB-level photo guards: active project, non-cancelled visit, max 5 active photos, immutable metadata.
-- Note on photo audit consistency: pairing each PHOTO_UPLOAD / PHOTO_REMOVE with its
-- public.site_visit_history row is enforced by the application service transaction
-- (siteVisitService.js) rather than a row trigger, avoiding circular/duplicate inserts.
CREATE OR REPLACE FUNCTION public.check_site_visit_photo_write_allowed()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_project_status VARCHAR(20);
  v_visit_status VARCHAR(20);
  v_active_count INTEGER;
BEGIN
  -- Lock site_visits FOR UPDATE FIRST to establish the canonical top-down lock order:
  --   projects → site_visits → site_visit_photos
  -- The application transaction always acquires projects FOR UPDATE before writing to
  -- site_visits or site_visit_photos, so locking site_visits here (while application
  -- already holds the project lock) is safe and prevents deadlock.
  SELECT sv.visit_status
  INTO v_visit_status
  FROM public.site_visits sv
  WHERE sv.visit_id = NEW.visit_id
    AND sv.project_id = NEW.project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Parent site visit (%) does not belong to project (%).', NEW.visit_id, NEW.project_id;
  END IF;

  IF v_visit_status = 'CANCELLED' THEN
    RAISE EXCEPTION 'Cancelled site visits are read-only; photos cannot be uploaded or removed.';
  END IF;

  -- Read parent project status WITHOUT locking (application already holds the project
  -- row lock FOR UPDATE, so no additional lock is needed here; a second FOR UPDATE on
  -- projects could cause lock-order inversion with other concurrent paths).
  SELECT p.project_status
  INTO v_project_status
  FROM public.projects p
  WHERE p.project_id = NEW.project_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Parent project (%) does not exist.', NEW.project_id;
  END IF;

  IF v_project_status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'Site visit photos can only be modified when the parent project is ACTIVE.';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.is_removed IS DISTINCT FROM FALSE THEN
      RAISE EXCEPTION 'New site visit photos cannot be inserted as already removed.';
    END IF;

    SELECT COUNT(*)
    INTO v_active_count
    FROM public.site_visit_photos
    WHERE visit_id = NEW.visit_id
      AND is_removed = FALSE;

    IF v_active_count >= 5 THEN
      RAISE EXCEPTION 'Maximum 5 active photos allowed per site visit.';
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.photo_id IS DISTINCT FROM OLD.photo_id
       OR NEW.original_filename IS DISTINCT FROM OLD.original_filename
       OR NEW.visit_id IS DISTINCT FROM OLD.visit_id
       OR NEW.project_id IS DISTINCT FROM OLD.project_id
       OR NEW.stored_filename IS DISTINCT FROM OLD.stored_filename
       OR NEW.storage_path IS DISTINCT FROM OLD.storage_path
       OR NEW.mime_type IS DISTINCT FROM OLD.mime_type
       OR NEW.file_size IS DISTINCT FROM OLD.file_size
       OR NEW.uploaded_by IS DISTINCT FROM OLD.uploaded_by
       OR NEW.uploaded_at IS DISTINCT FROM OLD.uploaded_at THEN
      RAISE EXCEPTION 'Photo metadata cannot be altered after upload; only soft-removal is permitted.';
    END IF;

    IF OLD.is_removed = TRUE THEN
      RAISE EXCEPTION 'Removed site visit photos are immutable and cannot be modified or restored.';
    END IF;

    IF NEW.is_removed IS DISTINCT FROM TRUE
       OR NEW.removed_by IS NULL
       OR NEW.removed_at IS NULL THEN
      RAISE EXCEPTION 'Photo updates may only transition is_removed from FALSE to TRUE with valid removed_by and removed_at.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_site_visit_photo_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Site visit photo records cannot be hard-deleted; use soft-removal with audit history.';
  RETURN OLD;
END;
$$;

CREATE TRIGGER check_site_visit_photo_write_trigger
  BEFORE INSERT OR UPDATE ON public.site_visit_photos
  FOR EACH ROW
  EXECUTE FUNCTION public.check_site_visit_photo_write_allowed();

CREATE TRIGGER prevent_site_visit_photo_delete_trigger
  BEFORE DELETE ON public.site_visit_photos
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_site_visit_photo_delete();

-- 8. Create public.site_visit_history (immutable field-level audit log)
--    field_name conventions:
--      CREATE / UPDATE : 'visit_date', 'site_address', 'visit_status', 'time_slot',
--                        'requirements', 'measurements', 'visit_notes'
--      CANCEL          : 'visit_status' (new_value = 'CANCELLED', non-empty change_reason)
--      PHOTO_UPLOAD    : 'photo' (old_value IS NULL, new_value = original_filename)
--      PHOTO_REMOVE    : 'photo' (old_value = original_filename, new_value IS NULL)
CREATE TABLE public.site_visit_history (
  history_id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  visit_id BIGINT NOT NULL,
  project_id BIGINT NOT NULL,
  action_type VARCHAR(20) NOT NULL,
  field_name VARCHAR(100) NOT NULL,
  old_value TEXT,
  new_value TEXT,
  change_reason TEXT,
  changed_by BIGINT NOT NULL REFERENCES public.users(user_id) ON DELETE RESTRICT,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT site_visit_history_project_visit_fk
    FOREIGN KEY (project_id, visit_id)
    REFERENCES public.site_visits (project_id, visit_id)
    ON DELETE RESTRICT,
  CONSTRAINT site_visit_history_action_check
    CHECK (action_type IN ('CREATE', 'UPDATE', 'CANCEL', 'PHOTO_UPLOAD', 'PHOTO_REMOVE')),
  CONSTRAINT site_visit_history_field_name_check
    CHECK (
      (
        action_type IN ('CREATE', 'UPDATE')
        AND field_name IN ('visit_date', 'site_address', 'visit_status', 'time_slot', 'requirements', 'measurements', 'visit_notes')
      )
      OR (
        action_type = 'CANCEL'
        AND field_name = 'visit_status'
        AND new_value = 'CANCELLED'
        AND change_reason IS NOT NULL
        AND TRIM(change_reason) <> ''
      )
      OR (
        action_type = 'PHOTO_UPLOAD'
        AND field_name = 'photo'
        AND old_value IS NULL
        AND new_value IS NOT NULL
        AND TRIM(new_value) <> ''
      )
      OR (
        action_type = 'PHOTO_REMOVE'
        AND field_name = 'photo'
        AND old_value IS NOT NULL
        AND TRIM(old_value) <> ''
        AND new_value IS NULL
      )
    )
);

CREATE INDEX idx_site_visit_history_visit_changed
  ON public.site_visit_history (visit_id, changed_at DESC, history_id DESC);

CREATE INDEX idx_site_visit_history_project_changed
  ON public.site_visit_history (project_id, changed_at DESC, history_id DESC);

-- 9. Immutability & actor validation functions/triggers for public.site_visit_history
CREATE OR REPLACE FUNCTION public.validate_site_visit_history_actor()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_is_active BOOLEAN;
  v_role_name VARCHAR(50);
BEGIN
  SELECT u.is_active, r.role_name
  INTO v_is_active, v_role_name
  FROM public.users u
  JOIN public.roles r ON r.role_id = u.role_id
  WHERE u.user_id = NEW.changed_by;

  IF NOT FOUND OR v_is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'Site visit history actor (%) is invalid or inactive.', NEW.changed_by;
  END IF;

  IF v_role_name IS NULL OR v_role_name NOT IN ('OWNER', 'PROJECT_MANAGER') THEN
    RAISE EXCEPTION 'Only active OWNER or PROJECT_MANAGER users can record site visit history.';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_site_visit_history_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Site visit history records cannot be updated.';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_site_visit_history_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Site visit history records cannot be deleted.';
  RETURN OLD;
END;
$$;

CREATE TRIGGER validate_site_visit_history_actor_trigger
  BEFORE INSERT ON public.site_visit_history
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_site_visit_history_actor();

CREATE TRIGGER prevent_site_visit_history_update_trigger
  BEFORE UPDATE ON public.site_visit_history
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_site_visit_history_update();

CREATE TRIGGER prevent_site_visit_history_delete_trigger
  BEFORE DELETE ON public.site_visit_history
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_site_visit_history_delete();

COMMIT;
