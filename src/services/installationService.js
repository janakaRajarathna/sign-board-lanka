'use strict';

const db = require('../config/database');

const ALLOWED_ROLES = new Set(['OWNER', 'PROJECT_MANAGER']);
const VALID_STATUSES = new Set(['INCOMPLETE', 'COMPLETED', 'CANCELLED']);
const DEFAULT_PAGE_SIZE = 15;
const MAX_PAGE_SIZE = 50;
const MAX_TEAM_DETAILS_LENGTH = 2000;
const MAX_NOTES_LENGTH = 2000;
const MAX_REASON_LENGTH = 1000;

class InstallationError extends Error {
  constructor(message, { statusCode = 400, fieldErrors = {} } = {}) {
    super(message);
    this.name = 'InstallationError';
    this.statusCode = statusCode;
    this.fieldErrors = fieldErrors;
  }
}

function parsePositiveInteger(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 && Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) return null;
    const num = Number(trimmed);
    return Number.isSafeInteger(num) ? num : null;
  }
  return null;
}

function escapeWildcard(value) {
  return String(value).replace(/[\\%_]/g, '\\$&');
}

function assertAuthorizedActor(userId, role, allowedRoles = ALLOWED_ROLES) {
  const parsedId = parsePositiveInteger(userId);
  if (!parsedId) {
    throw new InstallationError('Unauthorized: valid authenticated user is required.', { statusCode: 401 });
  }
  if (!allowedRoles.has(role)) {
    throw new InstallationError('Forbidden: insufficient role for this installation action.', { statusCode: 403 });
  }
  return parsedId;
}

/**
 * Parses an HTML date or datetime-local string into a valid ISO timestamp
 * interpreted in Asia/Colombo (+05:30) when no explicit offset is provided.
 */
function parseInstallationDate(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  // Date only: YYYY-MM-DD -> 09:00 Asia/Colombo
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const dt = new Date(`${trimmed}T09:00:00+05:30`);
    return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
  }

  // datetime-local without timezone: YYYY-MM-DDTHH:mm(:ss)?
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(trimmed)) {
    const normalized = trimmed.length === 16 ? `${trimmed}:00` : trimmed;
    const dt = new Date(`${normalized}+05:30`);
    return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
  }

  const dt = new Date(trimmed);
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
}

function cleanOptionalText(value, maxLen, fieldLabel) {
  if (value === null || value === undefined) return { value: null, error: null };
  if (typeof value !== 'string') return { value: null, error: `${fieldLabel} must be text.` };
  const trimmed = value.trim();
  if (!trimmed) return { value: null, error: null };
  if (trimmed.length > maxLen) {
    return { value: null, error: `${fieldLabel} cannot exceed ${maxLen} characters.` };
  }
  return { value: trimmed, error: null };
}

function mapPgError(err) {
  if (err instanceof InstallationError) return err;
  const code = err && typeof err.code === 'string' ? err.code : '';
  const msg = (err && err.message) || 'Installation operation failed.';
  if (code === '42501') {
    return new InstallationError(msg, { statusCode: 403 });
  }
  if (code === 'P0002') {
    return new InstallationError(msg, { statusCode: 404 });
  }
  if (code === '23514' || code === '22P02' || code === '23503') {
    return new InstallationError(msg, { statusCode: 400 });
  }
  if (/Quality Check must PASS first/i.test(msg)) {
    return new InstallationError('Cannot schedule installation: at least one Quality Check must PASS first.', {
      statusCode: 409,
    });
  }
  if (/completed project|cancelled|verified|immutable/i.test(msg)) {
    return new InstallationError(msg, { statusCode: 409 });
  }
  if (code === 'P0001') {
    return new InstallationError(msg, { statusCode: 409 });
  }
  return err;
}

async function withActorTransaction(actorId, fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.current_user_id', $1, true)`, [String(actorId)]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw mapPgError(err);
  } finally {
    client.release();
  }
}

async function assertProjectAccess(client, projectId, actorId, role) {
  const res = await client.query(
    `SELECT p.project_id, p.project_code, p.project_name, p.project_status,
            EXISTS (
              SELECT 1 FROM public.project_assignments pa
              WHERE pa.project_id = p.project_id
                AND pa.user_id = $2
                AND pa.ended_at IS NULL
            ) AS is_assigned,
            EXISTS (
              SELECT 1 FROM public.quality_checks qc
              WHERE qc.project_id = p.project_id
                AND qc.result = 'PASS'
            ) AS has_qc_pass
       FROM public.projects p
      WHERE p.project_id = $1`,
    [projectId, actorId]
  );
  const project = res.rows[0];
  if (!project) {
    throw new InstallationError('Project not found.', { statusCode: 404 });
  }
  if (role === 'PROJECT_MANAGER' && !project.is_assigned) {
    throw new InstallationError('Forbidden: you are not assigned to this project.', { statusCode: 403 });
  }
  return project;
}

function mapInstallationRow(r) {
  return {
    installationId: Number(r.installation_id),
    projectId: Number(r.project_id),
    projectCode: r.project_code || null,
    projectName: r.project_name || null,
    projectStatus: r.project_status || null,
    stageOrder: r.stage_order !== undefined && r.stage_order !== null ? Number(r.stage_order) : null,
    stageName: r.stage_name || null,
    installationDate: r.installation_date,
    teamDetails: r.team_details || null,
    installationStatus: r.installation_status,
    completedAt: r.completed_at || null,
    notes: r.notes || null,
    recordedBy: Number(r.recorded_by),
    recordedByName: r.recorded_by_name || null,
    createdAt: r.created_at,
    verifiedBy: r.verified_by !== null && r.verified_by !== undefined ? Number(r.verified_by) : null,
    verifiedByName: r.verified_by_name || null,
    verifiedAt: r.verified_at || null,
    cancelledBy: r.cancelled_by !== null && r.cancelled_by !== undefined ? Number(r.cancelled_by) : null,
    cancelledByName: r.cancelled_by_name || null,
    cancelledAt: r.cancelled_at || null,
    cancellationReason: r.cancellation_reason || null,
    updatedAt: r.updated_at || null,
    updatedByName: r.updated_by_name || null,
    isVerified: r.verified_by !== null && r.verified_by !== undefined,
  };
}

/**
 * Schedules a new INCOMPLETE installation for an ACTIVE project that has a PASS quality check.
 */
async function scheduleInstallation({ userId, role, projectId, installationDate, teamDetails, notes } = {}) {
  const actorId = assertAuthorizedActor(userId, role);

  const parsedProjectId = parsePositiveInteger(projectId);
  const parsedDate = parseInstallationDate(installationDate);
  const teamCheck = cleanOptionalText(teamDetails, MAX_TEAM_DETAILS_LENGTH, 'Team details');
  const notesCheck = cleanOptionalText(notes, MAX_NOTES_LENGTH, 'Notes');

  const fieldErrors = {};
  if (!parsedProjectId) fieldErrors.projectId = 'Please select a valid project.';
  if (!parsedDate) fieldErrors.installationDate = 'Please provide a valid installation date and time.';
  if (teamCheck.error) fieldErrors.teamDetails = teamCheck.error;
  if (notesCheck.error) fieldErrors.notes = notesCheck.error;

  if (Object.keys(fieldErrors).length > 0) {
    throw new InstallationError('Please correct the highlighted fields.', {
      statusCode: 400,
      fieldErrors,
    });
  }

  return withActorTransaction(actorId, async (client) => {
    const project = await assertProjectAccess(client, parsedProjectId, actorId, role);
    if (project.project_status !== 'ACTIVE') {
      throw new InstallationError(`Cannot schedule installation for a ${project.project_status} project.`, {
        statusCode: 409,
      });
    }
    if (!project.has_qc_pass) {
      throw new InstallationError('Cannot schedule installation: at least one Quality Check must PASS first.', {
        statusCode: 409,
      });
    }

    const res = await client.query(
      `INSERT INTO public.installations (
         project_id, installation_date, team_details, installation_status, notes, recorded_by
       )
       VALUES ($1, $2, $3, 'INCOMPLETE', $4, $5)
       RETURNING *`,
      [parsedProjectId, parsedDate, teamCheck.value, notesCheck.value, actorId]
    );

    return mapInstallationRow({
      ...res.rows[0],
      project_code: project.project_code,
      project_name: project.project_name,
      project_status: project.project_status,
    });
  });
}

async function fetchInstallationForMutation(client, installationId, actorId, role) {
  const res = await client.query(
    `SELECT i.*, p.project_code, p.project_name, p.project_status,
            EXISTS (
              SELECT 1 FROM public.project_assignments pa
              WHERE pa.project_id = p.project_id
                AND pa.user_id = $2
                AND pa.ended_at IS NULL
            ) AS is_assigned
       FROM public.installations i
       JOIN public.projects p ON p.project_id = i.project_id
      WHERE i.installation_id = $1
      FOR UPDATE OF i`,
    [installationId, actorId]
  );

  const row = res.rows[0];
  if (!row) {
    throw new InstallationError('Installation record not found.', { statusCode: 404 });
  }
  if (role === 'PROJECT_MANAGER' && !row.is_assigned) {
    throw new InstallationError('Forbidden: you are not assigned to this project.', { statusCode: 403 });
  }
  if (row.project_status !== 'ACTIVE') {
    throw new InstallationError(`Cannot modify installation for a ${row.project_status} project.`, {
      statusCode: 409,
    });
  }
  return row;
}

/**
 * Updates schedule/team/notes of an INCOMPLETE installation.
 */
async function updateInstallation({ userId, role, installationId, installationDate, teamDetails, notes } = {}) {
  const actorId = assertAuthorizedActor(userId, role);
  const parsedId = parsePositiveInteger(installationId);
  if (!parsedId) {
    throw new InstallationError('Invalid installation identifier.', { statusCode: 400 });
  }

  const parsedDate = parseInstallationDate(installationDate);
  const teamCheck = cleanOptionalText(teamDetails, MAX_TEAM_DETAILS_LENGTH, 'Team details');
  const notesCheck = cleanOptionalText(notes, MAX_NOTES_LENGTH, 'Notes');

  const fieldErrors = {};
  if (!parsedDate) fieldErrors.installationDate = 'Please provide a valid installation date and time.';
  if (teamCheck.error) fieldErrors.teamDetails = teamCheck.error;
  if (notesCheck.error) fieldErrors.notes = notesCheck.error;

  if (Object.keys(fieldErrors).length > 0) {
    throw new InstallationError('Please correct the highlighted fields.', {
      statusCode: 400,
      fieldErrors,
    });
  }

  return withActorTransaction(actorId, async (client) => {
    const existing = await fetchInstallationForMutation(client, parsedId, actorId, role);
    if (existing.installation_status !== 'INCOMPLETE') {
      throw new InstallationError('Only INCOMPLETE installations can be rescheduled or edited.', {
        statusCode: 409,
      });
    }

    const res = await client.query(
      `UPDATE public.installations
          SET installation_date = $2,
              team_details = $3,
              notes = $4
        WHERE installation_id = $1
        RETURNING *`,
      [parsedId, parsedDate, teamCheck.value, notesCheck.value]
    );

    return mapInstallationRow({
      ...res.rows[0],
      project_code: existing.project_code,
      project_name: existing.project_name,
      project_status: existing.project_status,
    });
  });
}

/**
 * Marks an INCOMPLETE installation as COMPLETED.
 */
async function markInstallationCompleted({ userId, role, installationId, notes } = {}) {
  const actorId = assertAuthorizedActor(userId, role);
  const parsedId = parsePositiveInteger(installationId);
  if (!parsedId) {
    throw new InstallationError('Invalid installation identifier.', { statusCode: 400 });
  }
  const notesCheck = cleanOptionalText(notes, MAX_NOTES_LENGTH, 'Completion notes');
  if (notesCheck.error) {
    throw new InstallationError(notesCheck.error, {
      statusCode: 400,
      fieldErrors: { notes: notesCheck.error },
    });
  }

  return withActorTransaction(actorId, async (client) => {
    const existing = await fetchInstallationForMutation(client, parsedId, actorId, role);
    if (existing.installation_status !== 'INCOMPLETE') {
      throw new InstallationError(`Cannot mark a ${existing.installation_status} installation as completed.`, {
        statusCode: 409,
      });
    }

    const nextNotes = notesCheck.value !== null ? notesCheck.value : existing.notes;
    const res = await client.query(
      `UPDATE public.installations
          SET installation_status = 'COMPLETED',
              notes = $2
        WHERE installation_id = $1
        RETURNING *`,
      [parsedId, nextNotes]
    );

    return mapInstallationRow({
      ...res.rows[0],
      project_code: existing.project_code,
      project_name: existing.project_name,
      project_status: existing.project_status,
    });
  });
}

/**
 * Cancels an INCOMPLETE installation with a mandatory reason.
 */
async function cancelInstallation({ userId, role, installationId, cancellationReason } = {}) {
  const actorId = assertAuthorizedActor(userId, role);
  const parsedId = parsePositiveInteger(installationId);
  if (!parsedId) {
    throw new InstallationError('Invalid installation identifier.', { statusCode: 400 });
  }

  const reasonCheck = cleanOptionalText(cancellationReason, MAX_REASON_LENGTH, 'Cancellation reason');
  if (reasonCheck.error || !reasonCheck.value) {
    const msg = reasonCheck.error || 'A cancellation reason is required.';
    throw new InstallationError(msg, {
      statusCode: 400,
      fieldErrors: { cancellationReason: msg },
    });
  }

  return withActorTransaction(actorId, async (client) => {
    const existing = await fetchInstallationForMutation(client, parsedId, actorId, role);
    if (existing.installation_status !== 'INCOMPLETE') {
      throw new InstallationError(`Cannot cancel a ${existing.installation_status} installation.`, {
        statusCode: 409,
      });
    }

    const res = await client.query(
      `UPDATE public.installations
          SET installation_status = 'CANCELLED',
              cancelled_by = $2,
              cancellation_reason = $3
        WHERE installation_id = $1
        RETURNING *`,
      [parsedId, actorId, reasonCheck.value]
    );

    return mapInstallationRow({
      ...res.rows[0],
      project_code: existing.project_code,
      project_name: existing.project_name,
      project_status: existing.project_status,
    });
  });
}

/**
 * OWNER-only verification of a COMPLETED installation.
 * Once verified, the row is immutable (enforced by guard_installation_write).
 */
async function verifyInstallation({ userId, role, installationId } = {}) {
  const actorId = assertAuthorizedActor(userId, role, new Set(['OWNER']));
  const parsedId = parsePositiveInteger(installationId);
  if (!parsedId) {
    throw new InstallationError('Invalid installation identifier.', { statusCode: 400 });
  }

  return withActorTransaction(actorId, async (client) => {
    const existing = await fetchInstallationForMutation(client, parsedId, actorId, role);
    if (existing.installation_status !== 'COMPLETED') {
      throw new InstallationError('Only COMPLETED installations can be verified by the Owner.', {
        statusCode: 409,
      });
    }
    if (existing.verified_by !== null) {
      throw new InstallationError('This installation has already been verified.', {
        statusCode: 409,
      });
    }

    const res = await client.query(
      `UPDATE public.installations
          SET verified_by = $2,
              verified_at = CURRENT_TIMESTAMP
        WHERE installation_id = $1
        RETURNING *`,
      [parsedId, actorId]
    );

    const mapped = mapInstallationRow({
      ...res.rows[0],
      project_code: existing.project_code,
      project_name: existing.project_name,
      project_status: existing.project_status,
    });

    // Auto-advance Stage 7 (INSTALLATION) -> Stage 8 (FINAL_PAYMENT_AND_COMPLETION)
    // once all non-cancelled installations for the project are COMPLETED and OWNER-verified.
    const projStageRes = await client.query(
      `SELECT p.project_id, p.project_status, ps.stage_order,
              COUNT(*) FILTER (WHERE i.installation_status = 'COMPLETED') AS completed_count,
              COUNT(*) FILTER (WHERE i.installation_status = 'INCOMPLETE') AS incomplete_count,
              COUNT(*) FILTER (
                WHERE i.installation_status = 'COMPLETED'
                  AND (i.verified_by IS NULL OR i.verified_at IS NULL)
              ) AS unverified_count
         FROM public.projects p
         JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
         LEFT JOIN public.installations i ON i.project_id = p.project_id
        WHERE p.project_id = $1
        GROUP BY p.project_id, p.project_status, ps.stage_order`,
      [Number(existing.project_id)]
    );
    const projStage = projStageRes.rows[0];
    if (
      projStage &&
      projStage.project_status === 'ACTIVE' &&
      Number(projStage.stage_order) === 7 &&
      Number(projStage.completed_count) > 0 &&
      Number(projStage.incomplete_count) === 0 &&
      Number(projStage.unverified_count) === 0
    ) {
      const stage8Res = await client.query(
        `SELECT stage_id
           FROM public.project_stages
          WHERE stage_order = 8
            AND is_active = TRUE
          LIMIT 1`
      );
      const stage8Id = stage8Res.rows[0]?.stage_id;
      if (stage8Id) {
        await client.query(
          'SELECT public.change_project_stage($1, $2, $3, $4, $5)',
          [
            Number(existing.project_id),
            actorId,
            Number(stage8Id),
            false,
            'All installations completed and Owner-verified. Advancing to Final Payment & Completion.',
          ]
        );
        mapped.stageAdvanced = true;
      }
    }

    return mapped;
  });
}

/**
 * Lists ACTIVE projects that have passed at least one Quality Check (eligible for installation).
 */
async function listEligibleProjectsForInstallation({ userId, role } = {}) {
  const actorId = assertAuthorizedActor(userId, role);

  const conditions = [
    `p.project_status = 'ACTIVE'`,
    `EXISTS (
      SELECT 1 FROM public.quality_checks qc
      WHERE qc.project_id = p.project_id
        AND qc.result = 'PASS'
    )`,
  ];
  const params = [];

  if (role === 'PROJECT_MANAGER') {
    params.push(actorId);
    conditions.push(`EXISTS (
      SELECT 1 FROM public.project_assignments pa
      WHERE pa.project_id = p.project_id
        AND pa.user_id = $${params.length}
        AND pa.ended_at IS NULL
    )`);
  }

  const { rows } = await db.query(
    `SELECT p.project_id, p.project_code, p.project_name, ps.stage_order, ps.stage_name
       FROM public.projects p
       JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY p.project_code ASC`,
    params
  );

  return (rows || []).map((r) => ({
    projectId: Number(r.project_id),
    projectCode: r.project_code,
    projectName: r.project_name,
    stageOrder: Number(r.stage_order),
    stageName: r.stage_name,
  }));
}

/**
 * Lists installations with filtering, search, pagination, and PM assignment scoping.
 */
async function listInstallations({ userId, role, search = '', status = '', page = 1, pageSize = DEFAULT_PAGE_SIZE } = {}) {
  const actorId = assertAuthorizedActor(userId, role);

  let parsedPage = parsePositiveInteger(page) || 1;
  let parsedPageSize = parsePositiveInteger(pageSize) || DEFAULT_PAGE_SIZE;
  if (parsedPageSize > MAX_PAGE_SIZE) parsedPageSize = MAX_PAGE_SIZE;

  const cleanSearch = typeof search === 'string' ? search.trim().slice(0, 200) : '';
  const rawStatus = typeof status === 'string' ? status.trim().toUpperCase() : '';
  const cleanStatus = VALID_STATUSES.has(rawStatus) ? rawStatus : '';

  const conditions = [];
  const params = [];

  if (role === 'PROJECT_MANAGER') {
    params.push(actorId);
    conditions.push(`EXISTS (
      SELECT 1 FROM public.project_assignments pa
      WHERE pa.project_id = p.project_id
        AND pa.user_id = $${params.length}
        AND pa.ended_at IS NULL
    )`);
  }

  if (cleanSearch) {
    params.push(`%${escapeWildcard(cleanSearch)}%`);
    const idx = params.length;
    conditions.push(
      `(p.project_code ILIKE $${idx} ESCAPE '\\' OR p.project_name ILIKE $${idx} ESCAPE '\\' OR COALESCE(i.team_details, '') ILIKE $${idx} ESCAPE '\\' OR COALESCE(i.notes, '') ILIKE $${idx} ESCAPE '\\')`
    );
  }

  if (cleanStatus) {
    params.push(cleanStatus);
    conditions.push(`i.installation_status = $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const fromClause = `
    FROM public.installations i
    JOIN public.projects p ON p.project_id = i.project_id
    JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
    JOIN public.users ur ON ur.user_id = i.recorded_by
    LEFT JOIN public.users uv ON uv.user_id = i.verified_by
    LEFT JOIN public.users uc ON uc.user_id = i.cancelled_by
    LEFT JOIN public.users uu ON uu.user_id = i.updated_by
  `;

  const countRes = await db.query(`SELECT COUNT(*)::int AS total ${fromClause} ${whereClause}`, params);
  const totalCount = Number(countRes.rows[0]?.total) || 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / parsedPageSize));
  if (parsedPage > totalPages) parsedPage = totalPages;

  const dataParams = [...params, parsedPageSize, (parsedPage - 1) * parsedPageSize];
  const { rows } = await db.query(
    `SELECT i.*,
            p.project_code, p.project_name, p.project_status,
            ps.stage_order, ps.stage_name,
            ur.full_name AS recorded_by_name,
            uv.full_name AS verified_by_name,
            uc.full_name AS cancelled_by_name,
            uu.full_name AS updated_by_name
       ${fromClause}
       ${whereClause}
      ORDER BY i.installation_date DESC, i.installation_id DESC
      LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
    dataParams
  );

  return {
    installations: (rows || []).map(mapInstallationRow),
    filters: { search: cleanSearch, status: cleanStatus },
    pagination: { page: parsedPage, pageSize: parsedPageSize, totalCount, totalPages },
  };
}

module.exports = {
  InstallationError,
  VALID_STATUSES,
  parsePositiveInteger,
  parseInstallationDate,
  scheduleInstallation,
  updateInstallation,
  markInstallationCompleted,
  cancelInstallation,
  verifyInstallation,
  listEligibleProjectsForInstallation,
  listInstallations,
};
