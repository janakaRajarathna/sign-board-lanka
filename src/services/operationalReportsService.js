'use strict';

const db = require('../config/database');

const ALLOWED_ROLES = new Set(['OWNER', 'PROJECT_MANAGER']);
const ALLOWED_TABS = new Set(['projects', 'quality', 'installations', 'feedback', 'history']);
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

class OperationalReportsError extends Error {
  constructor(message, { statusCode = 400 } = {}) {
    super(message);
    this.name = 'OperationalReportsError';
    this.statusCode = statusCode;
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

function parseDateOnly(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return '';
  return trimmed;
}

function escapeWildcard(value) {
  return String(value).replace(/[\\%_]/g, '\\$&');
}

function assertAuthorizedActor(userId, role) {
  const parsedId = parsePositiveInteger(userId);
  if (!parsedId) {
    throw new OperationalReportsError('Unauthorized: valid authenticated user is required.', { statusCode: 401 });
  }
  if (!ALLOWED_ROLES.has(role)) {
    throw new OperationalReportsError('Forbidden: insufficient role for operational reports.', { statusCode: 403 });
  }
  return parsedId;
}

function sanitizeCsvCell(val) {
  if (val === null || val === undefined) return '';
  let str = String(val);
  // Neutralize spreadsheet formula injection
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildCsvContent(headers, rows) {
  const lines = [headers.map(sanitizeCsvCell).join(',')];
  for (const row of rows) {
    lines.push(row.map(sanitizeCsvCell).join(','));
  }
  return lines.join('\r\n');
}

function buildPmScopeCondition(role, actorId, projectAlias, params) {
  if (role !== 'PROJECT_MANAGER') return null;
  params.push(actorId);
  return `EXISTS (
    SELECT 1 FROM public.project_assignments pa
    WHERE pa.project_id = ${projectAlias}.project_id
      AND pa.user_id = $${params.length}
      AND pa.ended_at IS NULL
  )`;
}

async function listReportProjects({ userId, role } = {}) {
  const actorId = assertAuthorizedActor(userId, role);
  const params = [];
  const pmCond = buildPmScopeCondition(role, actorId, 'p', params);
  const where = pmCond ? `WHERE ${pmCond}` : '';
  const { rows } = await db.query(
    `SELECT p.project_id, p.project_code, p.project_name
       FROM public.projects p
       ${where}
      ORDER BY p.project_code ASC`,
    params
  );
  return (rows || []).map((r) => ({
    projectId: Number(r.project_id),
    projectCode: r.project_code,
    projectName: r.project_name,
  }));
}

async function getOperationalReport({
  userId,
  role,
  tab = 'projects',
  search = '',
  fromDate = '',
  toDate = '',
  projectId = null,
  limit = DEFAULT_LIMIT,
} = {}) {
  const actorId = assertAuthorizedActor(userId, role);
  const activeTab = ALLOWED_TABS.has(String(tab || '').toLowerCase()) ? String(tab).toLowerCase() : 'projects';
  const cleanSearch = typeof search === 'string' ? search.trim().slice(0, 150) : '';
  const cleanFrom = parseDateOnly(fromDate);
  const cleanTo = parseDateOnly(toDate);
  const parsedProjectId = parsePositiveInteger(projectId);
  const safeLimit = Math.min(Math.max(parsePositiveInteger(limit) || DEFAULT_LIMIT, 1), MAX_LIMIT);

  const filters = {
    tab: activeTab,
    search: cleanSearch,
    fromDate: cleanFrom,
    toDate: cleanTo,
    projectId: parsedProjectId || '',
  };

  const projectsList = await listReportProjects({ userId: actorId, role });

  if (activeTab === 'projects') {
    const params = [];
    const conds = [];
    const pmCond = buildPmScopeCondition(role, actorId, 'p', params);
    if (pmCond) conds.push(pmCond);
    if (cleanFrom) {
      params.push(`${cleanFrom}T00:00:00+05:30`);
      conds.push(`p.created_at >= $${params.length}`);
    }
    if (cleanTo) {
      params.push(`${cleanTo}T23:59:59+05:30`);
      conds.push(`p.created_at <= $${params.length}`);
    }
    if (cleanSearch) {
      params.push(`%${escapeWildcard(cleanSearch)}%`);
      const idx = params.length;
      conds.push(`(p.project_code ILIKE $${idx} ESCAPE '\\' OR p.project_name ILIKE $${idx} ESCAPE '\\' OR c.full_name ILIKE $${idx} ESCAPE '\\')`);
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    params.push(safeLimit);

    const { rows } = await db.query(
      `SELECT p.project_id, p.project_code, p.project_name, p.project_status,
              p.created_at, p.completed_at,
              c.full_name AS customer_name,
              ps.stage_order, ps.stage_name,
              (
                SELECT string_agg(u.full_name, ', ' ORDER BY u.full_name)
                FROM public.project_assignments pa
                JOIN public.users u ON u.user_id = pa.user_id
                WHERE pa.project_id = p.project_id AND pa.ended_at IS NULL
              ) AS pm_names
         FROM public.projects p
         JOIN public.customers c ON c.customer_id = p.customer_id
         JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
         ${where}
        ORDER BY p.created_at DESC, p.project_id DESC
        LIMIT $${params.length}`,
      params
    );

    return { tab: activeTab, filters, projectsList, rows: rows || [] };
  }

  if (activeTab === 'quality') {
    const params = [];
    const conds = [];
    const pmCond = buildPmScopeCondition(role, actorId, 'p', params);
    if (pmCond) conds.push(pmCond);
    if (cleanFrom) {
      params.push(`${cleanFrom}T00:00:00+05:30`);
      conds.push(`qc.check_date >= $${params.length}`);
    }
    if (cleanTo) {
      params.push(`${cleanTo}T23:59:59+05:30`);
      conds.push(`qc.check_date <= $${params.length}`);
    }
    if (cleanSearch) {
      params.push(`%${escapeWildcard(cleanSearch)}%`);
      const idx = params.length;
      conds.push(`(p.project_code ILIKE $${idx} ESCAPE '\\' OR p.project_name ILIKE $${idx} ESCAPE '\\' OR COALESCE(qc.remarks, '') ILIKE $${idx} ESCAPE '\\' OR u.full_name ILIKE $${idx} ESCAPE '\\')`);
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    params.push(safeLimit);

    const { rows } = await db.query(
      `SELECT qc.quality_check_id, p.project_id, p.project_code, p.project_name,
              ps.stage_order, ps.stage_name, qc.result, qc.remarks, qc.check_date,
              u.full_name AS inspector_name
         FROM public.quality_checks qc
         JOIN public.projects p ON p.project_id = qc.project_id
         JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
         JOIN public.users u ON u.user_id = qc.checked_by
         ${where}
        ORDER BY qc.check_date DESC, qc.quality_check_id DESC
        LIMIT $${params.length}`,
      params
    );

    return { tab: activeTab, filters, projectsList, rows: rows || [] };
  }

  if (activeTab === 'installations') {
    const params = [];
    const conds = [];
    const pmCond = buildPmScopeCondition(role, actorId, 'p', params);
    if (pmCond) conds.push(pmCond);
    if (cleanFrom) {
      params.push(`${cleanFrom}T00:00:00+05:30`);
      conds.push(`i.installation_date >= $${params.length}`);
    }
    if (cleanTo) {
      params.push(`${cleanTo}T23:59:59+05:30`);
      conds.push(`i.installation_date <= $${params.length}`);
    }
    if (cleanSearch) {
      params.push(`%${escapeWildcard(cleanSearch)}%`);
      const idx = params.length;
      conds.push(`(p.project_code ILIKE $${idx} ESCAPE '\\' OR p.project_name ILIKE $${idx} ESCAPE '\\' OR COALESCE(i.team_details, '') ILIKE $${idx} ESCAPE '\\')`);
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    params.push(safeLimit);

    const { rows } = await db.query(
      `SELECT i.installation_id, p.project_id, p.project_code, p.project_name,
              i.installation_date, i.installation_status, i.team_details,
              i.completed_at, i.verified_at, i.cancellation_reason,
              uv.full_name AS verified_by_name,
              ur.full_name AS recorded_by_name
         FROM public.installations i
         JOIN public.projects p ON p.project_id = i.project_id
         JOIN public.users ur ON ur.user_id = i.recorded_by
         LEFT JOIN public.users uv ON uv.user_id = i.verified_by
         ${where}
        ORDER BY i.installation_date DESC, i.installation_id DESC
        LIMIT $${params.length}`,
      params
    );

    return { tab: activeTab, filters, projectsList, rows: rows || [] };
  }

  if (activeTab === 'feedback') {
    const params = [];
    const conds = [];
    const pmCond = buildPmScopeCondition(role, actorId, 'p', params);
    if (pmCond) conds.push(pmCond);
    if (cleanFrom) {
      params.push(`${cleanFrom}T00:00:00+05:30`);
      conds.push(`f.feedback_date >= $${params.length}`);
    }
    if (cleanTo) {
      params.push(`${cleanTo}T23:59:59+05:30`);
      conds.push(`f.feedback_date <= $${params.length}`);
    }
    if (cleanSearch) {
      params.push(`%${escapeWildcard(cleanSearch)}%`);
      const idx = params.length;
      conds.push(`(p.project_code ILIKE $${idx} ESCAPE '\\' OR p.project_name ILIKE $${idx} ESCAPE '\\' OR c.full_name ILIKE $${idx} ESCAPE '\\' OR COALESCE(f.comments, '') ILIKE $${idx} ESCAPE '\\')`);
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    params.push(safeLimit);

    const { rows } = await db.query(
      `SELECT f.feedback_id, p.project_id, p.project_code, p.project_name,
              c.full_name AS customer_name, f.rating, f.comments, f.feedback_date,
              u.full_name AS recorded_by_name
         FROM public.feedback f
         JOIN public.projects p ON p.project_id = f.project_id
         JOIN public.customers c ON c.customer_id = p.customer_id
         JOIN public.users u ON u.user_id = f.recorded_by
         ${where}
        ORDER BY f.feedback_date DESC, f.feedback_id DESC
        LIMIT $${params.length}`,
      params
    );

    return { tab: activeTab, filters, projectsList, rows: rows || [] };
  }

  // Unified Project History Timeline across all existing immutable audit/event tables
  const params = [];
  const outerConds = [];
  const pmCond = buildPmScopeCondition(role, actorId, 'p', params);
  if (pmCond) outerConds.push(pmCond);
  if (parsedProjectId) {
    params.push(parsedProjectId);
    outerConds.push(`ev.project_id = $${params.length}`);
  }
  if (cleanFrom) {
    params.push(`${cleanFrom}T00:00:00+05:30`);
    outerConds.push(`ev.event_at >= $${params.length}`);
  }
  if (cleanTo) {
    params.push(`${cleanTo}T23:59:59+05:30`);
    outerConds.push(`ev.event_at <= $${params.length}`);
  }
  if (cleanSearch) {
    params.push(`%${escapeWildcard(cleanSearch)}%`);
    const idx = params.length;
    outerConds.push(`(p.project_code ILIKE $${idx} ESCAPE '\\' OR p.project_name ILIKE $${idx} ESCAPE '\\' OR ev.module ILIKE $${idx} ESCAPE '\\' OR ev.action ILIKE $${idx} ESCAPE '\\' OR COALESCE(ev.details, '') ILIKE $${idx} ESCAPE '\\')`);
  }
  const where = outerConds.length ? `WHERE ${outerConds.join(' AND ')}` : '';
  params.push(safeLimit);

  const { rows } = await db.query(
    `SELECT ev.module, ev.action, ev.details, ev.actor_user_id, ev.event_at,
            p.project_id, p.project_code, p.project_name,
            COALESCE(u.full_name, 'System') AS actor_name
       FROM (
         SELECT 'STATUS' AS module, change_type AS action,
                COALESCE(change_reason, CONCAT_WS(' -> ', old_project_status, new_project_status)) AS details,
                changed_by AS actor_user_id, changed_at AS event_at, project_id
           FROM public.project_status_history
         UNION ALL
         SELECT 'SITE_VISIT', action_type, change_reason, changed_by, changed_at, project_id
           FROM public.site_visit_history
         UNION ALL
         SELECT 'DESIGN', action_type, change_reason, changed_by, changed_at, project_id
           FROM public.design_history
         UNION ALL
         SELECT 'BUDGET', action_type, COALESCE(change_reason, field_name), changed_by, changed_at, project_id
           FROM public.budget_history
         UNION ALL
         SELECT 'QUOTATION', action_type, COALESCE(reason, CONCAT_WS(' -> ', old_status, new_status)), changed_by, changed_at, project_id
           FROM public.quotation_history
         UNION ALL
         SELECT 'QUALITY_CHECK', result, remarks, checked_by, check_date, project_id
           FROM public.quality_checks
         UNION ALL
         SELECT 'INSTALLATION', installation_status, COALESCE(cancellation_reason, notes, team_details),
                COALESCE(verified_by, cancelled_by, updated_by, recorded_by),
                COALESCE(verified_at, cancelled_at, completed_at, updated_at, created_at), project_id
           FROM public.installations
         UNION ALL
         SELECT 'FEEDBACK', CONCAT(rating, '/5'), comments, recorded_by, feedback_date, project_id
           FROM public.feedback
       ) ev
       JOIN public.projects p ON p.project_id = ev.project_id
       LEFT JOIN public.users u ON u.user_id = ev.actor_user_id
       ${where}
      ORDER BY ev.event_at DESC
      LIMIT $${params.length}`,
    params
  );

  return { tab: 'history', filters, projectsList, rows: rows || [] };
}

module.exports = {
  OperationalReportsError,
  ALLOWED_TABS,
  parseDateOnly,
  sanitizeCsvCell,
  buildCsvContent,
  getOperationalReport,
};
