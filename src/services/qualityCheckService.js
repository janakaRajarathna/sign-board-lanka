'use strict';

const db = require('../config/database');

const ALLOWED_ROLES = new Set(['OWNER', 'PROJECT_MANAGER']);
const VALID_RESULTS = new Set(['PASS', 'FAIL']);
const DEFAULT_PAGE_SIZE = 15;
const MAX_PAGE_SIZE = 50;
const MAX_REMARKS_LENGTH = 2000;

class QualityCheckError extends Error {
  constructor(message, { statusCode = 400, fieldErrors = {} } = {}) {
    super(message);
    this.name = 'QualityCheckError';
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

function assertAuthorizedActor(userId, role) {
  const parsedId = parsePositiveInteger(userId);
  if (!parsedId) {
    throw new QualityCheckError('Unauthorized: valid authenticated user is required.', { statusCode: 401 });
  }
  if (!ALLOWED_ROLES.has(role)) {
    throw new QualityCheckError('Forbidden: insufficient role for quality checks.', { statusCode: 403 });
  }
  return parsedId;
}

function buildCombinedRemarks(remarks, checklist) {
  const cleanRemarks = typeof remarks === 'string' ? remarks.trim() : '';
  const items = Array.isArray(checklist)
    ? checklist.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean)
    : (typeof checklist === 'string' && checklist.trim() ? [checklist.trim()] : []);

  const parts = [];
  if (items.length > 0) {
    parts.push(`Checklist verified: ${items.join('; ')}`);
  }
  if (cleanRemarks) {
    parts.push(cleanRemarks);
  }
  const combined = parts.join('\n');
  if (combined.length > MAX_REMARKS_LENGTH) {
    return { error: `Remarks cannot exceed ${MAX_REMARKS_LENGTH} characters.`, value: null };
  }
  return { error: null, value: combined || null };
}

async function recordQualityCheck({ userId, role, projectId, result, remarks, checklist } = {}) {
  const actorId = assertAuthorizedActor(userId, role);

  const parsedProjectId = parsePositiveInteger(projectId);
  const fieldErrors = {};
  if (!parsedProjectId) {
    fieldErrors.projectId = 'Please select a valid project.';
  }

  const normalizedResult = typeof result === 'string' ? result.trim().toUpperCase() : '';
  if (!VALID_RESULTS.has(normalizedResult)) {
    fieldErrors.result = 'Please select PASS or FAIL.';
  }

  const remarksCheck = buildCombinedRemarks(remarks, checklist);
  if (remarksCheck.error) {
    fieldErrors.remarks = remarksCheck.error;
  }

  if (Object.keys(fieldErrors).length > 0) {
    throw new QualityCheckError('Please correct the highlighted fields.', {
      statusCode: 400,
      fieldErrors,
    });
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.current_user_id', $1, true)", [String(actorId)]);

    const projectRes = await client.query(
      `SELECT p.project_id, p.project_code, p.project_name, p.project_status,
              ps.stage_order,
              EXISTS (
                SELECT 1 FROM public.project_assignments pa
                WHERE pa.project_id = p.project_id
                  AND pa.user_id = $2
                  AND pa.ended_at IS NULL
              ) AS is_assigned
         FROM public.projects p
         LEFT JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
        WHERE p.project_id = $1
        FOR UPDATE OF p`,
      [parsedProjectId, actorId]
    );

    const project = projectRes.rows[0];
    if (!project) {
      await client.query('ROLLBACK');
      throw new QualityCheckError('Project not found.', { statusCode: 404 });
    }
    if (role === 'PROJECT_MANAGER' && !project.is_assigned) {
      await client.query('ROLLBACK');
      throw new QualityCheckError('Forbidden: you are not assigned to this project.', { statusCode: 403 });
    }
    if (project.project_status !== 'ACTIVE') {
      await client.query('ROLLBACK');
      throw new QualityCheckError(`Cannot record quality check for a ${project.project_status} project.`, {
        statusCode: 409,
      });
    }

    const insertRes = await client.query(
      `INSERT INTO public.quality_checks (project_id, checked_by, check_date, result, remarks)
       VALUES ($1, $2, CURRENT_TIMESTAMP, $3, $4)
       RETURNING quality_check_id, project_id, checked_by, check_date, result, remarks, created_at`,
      [parsedProjectId, actorId, normalizedResult, remarksCheck.value]
    );

    let stageAdvanced = false;
    if (normalizedResult === 'PASS' && Number(project.stage_order) === 6) {
      const stage7Res = await client.query(
        `SELECT stage_id
           FROM public.project_stages
          WHERE stage_order = 7
            AND is_active = TRUE
          LIMIT 1`
      );
      const stage7Id = stage7Res.rows[0]?.stage_id;
      if (stage7Id) {
        await client.query(
          'SELECT public.change_project_stage($1, $2, $3, $4, $5)',
          [
            parsedProjectId,
            actorId,
            Number(stage7Id),
            false,
            'Quality check passed. Advancing to Installation.',
          ]
        );
        stageAdvanced = true;
      }
    }

    await client.query('COMMIT');

    const row = insertRes.rows[0];
    return {
      qualityCheckId: Number(row.quality_check_id),
      projectId: Number(row.project_id),
      projectCode: project.project_code,
      projectName: project.project_name,
      checkedBy: Number(row.checked_by),
      checkDate: row.check_date,
      result: row.result,
      remarks: row.remarks || null,
      createdAt: row.created_at,
      stageAdvanced,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function listEligibleProjectsForQc({ userId, role } = {}) {
  const actorId = assertAuthorizedActor(userId, role);

  const conditions = [`p.project_status = 'ACTIVE'`];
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
    `SELECT p.project_id, p.project_code, p.project_name, ps.stage_order, ps.stage_name,
            EXISTS (
              SELECT 1 FROM public.quality_checks qc
              WHERE qc.project_id = p.project_id AND qc.result = 'FAIL'
            ) AND NOT EXISTS (
              SELECT 1 FROM public.quality_checks qc2
              WHERE qc2.project_id = p.project_id AND qc2.result = 'PASS'
            ) AS needs_reinspection
       FROM public.projects p
       JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY
        (CASE WHEN ps.stage_order = 6 THEN 0 ELSE 1 END),
        p.project_code ASC`,
    params
  );

  return (rows || []).map((r) => ({
    projectId: Number(r.project_id),
    projectCode: r.project_code,
    projectName: r.project_name,
    stageOrder: Number(r.stage_order),
    stageName: r.stage_name,
    isStageSix: Number(r.stage_order) === 6,
    needsReinspection: Boolean(r.needs_reinspection),
  }));
}

async function listQualityChecks({ userId, role, search = '', result = '', page = 1, pageSize = DEFAULT_PAGE_SIZE } = {}) {
  const actorId = assertAuthorizedActor(userId, role);

  let parsedPage = parsePositiveInteger(page) || 1;
  let parsedPageSize = parsePositiveInteger(pageSize) || DEFAULT_PAGE_SIZE;
  if (parsedPageSize > MAX_PAGE_SIZE) parsedPageSize = MAX_PAGE_SIZE;

  const cleanSearch = typeof search === 'string' ? search.trim().slice(0, 200) : '';
  const rawResult = typeof result === 'string' ? result.trim().toUpperCase() : '';
  const cleanResult = VALID_RESULTS.has(rawResult) ? rawResult : '';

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
      `(p.project_code ILIKE $${idx} ESCAPE '\\' OR p.project_name ILIKE $${idx} ESCAPE '\\' OR COALESCE(qc.remarks, '') ILIKE $${idx} ESCAPE '\\' OR u.full_name ILIKE $${idx} ESCAPE '\\')`
    );
  }

  if (cleanResult) {
    params.push(cleanResult);
    conditions.push(`qc.result = $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const fromClause = `
    FROM public.quality_checks qc
    JOIN public.projects p ON p.project_id = qc.project_id
    JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
    JOIN public.users u ON u.user_id = qc.checked_by
  `;

  const countRes = await db.query(`SELECT COUNT(*)::int AS total ${fromClause} ${whereClause}`, params);
  const totalCount = Number(countRes.rows[0]?.total) || 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / parsedPageSize));
  if (parsedPage > totalPages) parsedPage = totalPages;

  const dataParams = [...params, parsedPageSize, (parsedPage - 1) * parsedPageSize];
  const { rows } = await db.query(
    `SELECT qc.quality_check_id, qc.project_id, p.project_code, p.project_name, p.project_status,
            ps.stage_order, ps.stage_name, qc.result, qc.remarks, qc.check_date,
            u.full_name AS inspector_name,
            EXISTS (
              SELECT 1 FROM public.quality_checks qc2
              WHERE qc2.project_id = qc.project_id
                AND qc2.result = 'PASS'
                AND (qc2.check_date > qc.check_date OR (qc2.check_date = qc.check_date AND qc2.quality_check_id > qc.quality_check_id))
            ) AS resolved_by_pass
       ${fromClause}
       ${whereClause}
      ORDER BY qc.check_date DESC, qc.quality_check_id DESC
      LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
    dataParams
  );

  return {
    qualityChecks: (rows || []).map((r) => ({
      qualityCheckId: Number(r.quality_check_id),
      projectId: Number(r.project_id),
      projectCode: r.project_code,
      projectName: r.project_name,
      projectStatus: r.project_status,
      stageOrder: Number(r.stage_order),
      stageName: r.stage_name,
      result: r.result,
      remarks: r.remarks || null,
      checkDate: r.check_date,
      inspectorName: r.inspector_name,
      needsReinspection: r.result === 'FAIL' && !r.resolved_by_pass && r.project_status === 'ACTIVE',
    })),
    filters: { search: cleanSearch, result: cleanResult },
    pagination: { page: parsedPage, pageSize: parsedPageSize, totalCount, totalPages },
  };
}

module.exports = {
  QualityCheckError,
  VALID_RESULTS,
  parsePositiveInteger,
  recordQualityCheck,
  listEligibleProjectsForQc,
  listQualityChecks,
};
