'use strict';

const db = require('../config/database');

const ALLOWED_ROLES = new Set(['OWNER', 'PROJECT_MANAGER']);
const DEFAULT_PAGE_SIZE = 15;
const MAX_PAGE_SIZE = 50;
const MAX_COMMENTS_LENGTH = 2000;

class FeedbackError extends Error {
  constructor(message, { statusCode = 400, fieldErrors = {} } = {}) {
    super(message);
    this.name = 'FeedbackError';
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

function parseRating(value) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1 || num > 5) return null;
  return num;
}

function escapeWildcard(value) {
  return String(value).replace(/[\\%_]/g, '\\$&');
}

function assertAuthorizedActor(userId, role) {
  const parsedId = parsePositiveInteger(userId);
  if (!parsedId) {
    throw new FeedbackError('Unauthorized: valid authenticated user is required.', { statusCode: 401 });
  }
  if (!ALLOWED_ROLES.has(role)) {
    throw new FeedbackError('Forbidden: insufficient role for customer feedback.', { statusCode: 403 });
  }
  return parsedId;
}

async function recordFeedback({ userId, role, projectId, rating, comments } = {}) {
  const actorId = assertAuthorizedActor(userId, role);

  const parsedProjectId = parsePositiveInteger(projectId);
  const parsedRating = parseRating(rating);
  const cleanComments = typeof comments === 'string' ? comments.trim() : '';

  const fieldErrors = {};
  if (!parsedProjectId) fieldErrors.projectId = 'Please select a valid completed project.';
  if (!parsedRating) fieldErrors.rating = 'Please select a rating between 1 and 5.';
  if (cleanComments.length > MAX_COMMENTS_LENGTH) {
    fieldErrors.comments = `Comments cannot exceed ${MAX_COMMENTS_LENGTH} characters.`;
  }

  if (Object.keys(fieldErrors).length > 0) {
    throw new FeedbackError('Please correct the highlighted fields.', {
      statusCode: 400,
      fieldErrors,
    });
  }

  const projectRes = await db.query(
    `SELECT p.project_id, p.project_code, p.project_name, p.project_status,
            EXISTS (
              SELECT 1 FROM public.project_assignments pa
              WHERE pa.project_id = p.project_id
                AND pa.user_id = $2
                AND pa.ended_at IS NULL
            ) AS is_assigned,
            EXISTS (
              SELECT 1 FROM public.feedback f
              WHERE f.project_id = p.project_id
            ) AS has_feedback
       FROM public.projects p
      WHERE p.project_id = $1`,
    [parsedProjectId, actorId]
  );

  const project = projectRes.rows[0];
  if (!project) {
    throw new FeedbackError('Project not found.', { statusCode: 404 });
  }
  if (role === 'PROJECT_MANAGER' && !project.is_assigned) {
    throw new FeedbackError('Forbidden: you are not assigned to this project.', { statusCode: 403 });
  }
  if (project.project_status !== 'COMPLETED') {
    throw new FeedbackError('Feedback can only be recorded after project completion.', { statusCode: 409 });
  }
  if (project.has_feedback) {
    throw new FeedbackError('Feedback has already been recorded for this project.', { statusCode: 409 });
  }

  try {
    const res = await db.query(
      `INSERT INTO public.feedback (project_id, rating, comments, recorded_by)
       VALUES ($1, $2, $3, $4)
       RETURNING feedback_id, project_id, rating, comments, feedback_date, recorded_by`,
      [parsedProjectId, parsedRating, cleanComments || null, actorId]
    );
    const row = res.rows[0];
    return {
      feedbackId: Number(row.feedback_id),
      projectId: Number(row.project_id),
      projectCode: project.project_code,
      projectName: project.project_name,
      rating: Number(row.rating),
      comments: row.comments || null,
      feedbackDate: row.feedback_date,
      recordedBy: Number(row.recorded_by),
    };
  } catch (err) {
    if (err && err.code === '23505') {
      throw new FeedbackError('Feedback has already been recorded for this project.', { statusCode: 409 });
    }
    if (err && /after project completion/i.test(err.message || '')) {
      throw new FeedbackError('Feedback can only be recorded after project completion.', { statusCode: 409 });
    }
    throw err;
  }
}

async function listEligibleProjectsForFeedback({ userId, role } = {}) {
  const actorId = assertAuthorizedActor(userId, role);

  const conditions = [
    `p.project_status = 'COMPLETED'`,
    `NOT EXISTS (SELECT 1 FROM public.feedback f WHERE f.project_id = p.project_id)`,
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
    `SELECT p.project_id, p.project_code, p.project_name, c.full_name AS customer_name, p.completed_at
       FROM public.projects p
       JOIN public.customers c ON c.customer_id = p.customer_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY p.completed_at DESC NULLS LAST, p.project_code ASC`,
    params
  );

  return (rows || []).map((r) => ({
    projectId: Number(r.project_id),
    projectCode: r.project_code,
    projectName: r.project_name,
    customerName: r.customer_name,
    completedAt: r.completed_at || null,
  }));
}

async function listFeedback({ userId, role, search = '', rating = '', page = 1, pageSize = DEFAULT_PAGE_SIZE } = {}) {
  const actorId = assertAuthorizedActor(userId, role);

  let parsedPage = parsePositiveInteger(page) || 1;
  let parsedPageSize = parsePositiveInteger(pageSize) || DEFAULT_PAGE_SIZE;
  if (parsedPageSize > MAX_PAGE_SIZE) parsedPageSize = MAX_PAGE_SIZE;

  const cleanSearch = typeof search === 'string' ? search.trim().slice(0, 200) : '';
  const cleanRating = parseRating(rating);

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
      `(p.project_code ILIKE $${idx} ESCAPE '\\' OR p.project_name ILIKE $${idx} ESCAPE '\\' OR c.full_name ILIKE $${idx} ESCAPE '\\' OR COALESCE(f.comments, '') ILIKE $${idx} ESCAPE '\\')`
    );
  }

  if (cleanRating) {
    params.push(cleanRating);
    conditions.push(`f.rating = $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const fromClause = `
    FROM public.feedback f
    JOIN public.projects p ON p.project_id = f.project_id
    JOIN public.customers c ON c.customer_id = p.customer_id
    JOIN public.users u ON u.user_id = f.recorded_by
  `;

  const countRes = await db.query(
    `SELECT COUNT(*)::int AS total, ROUND(AVG(f.rating)::numeric, 2) AS avg_rating ${fromClause} ${whereClause}`,
    params
  );
  const totalCount = Number(countRes.rows[0]?.total) || 0;
  const averageRating = countRes.rows[0]?.avg_rating !== null && countRes.rows[0]?.avg_rating !== undefined
    ? Number(countRes.rows[0].avg_rating)
    : null;
  const totalPages = Math.max(1, Math.ceil(totalCount / parsedPageSize));
  if (parsedPage > totalPages) parsedPage = totalPages;

  const dataParams = [...params, parsedPageSize, (parsedPage - 1) * parsedPageSize];
  const { rows } = await db.query(
    `SELECT f.feedback_id, f.project_id, p.project_code, p.project_name,
            c.full_name AS customer_name, f.rating, f.comments, f.feedback_date,
            u.full_name AS recorded_by_name
       ${fromClause}
       ${whereClause}
      ORDER BY f.feedback_date DESC, f.feedback_id DESC
      LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
    dataParams
  );

  return {
    feedbackList: (rows || []).map((r) => ({
      feedbackId: Number(r.feedback_id),
      projectId: Number(r.project_id),
      projectCode: r.project_code,
      projectName: r.project_name,
      customerName: r.customer_name,
      rating: Number(r.rating),
      comments: r.comments || null,
      feedbackDate: r.feedback_date,
      recordedByName: r.recorded_by_name,
    })),
    averageRating,
    filters: { search: cleanSearch, rating: cleanRating || '' },
    pagination: { page: parsedPage, pageSize: parsedPageSize, totalCount, totalPages },
  };
}

module.exports = {
  FeedbackError,
  parsePositiveInteger,
  parseRating,
  recordFeedback,
  listEligibleProjectsForFeedback,
  listFeedback,
};
