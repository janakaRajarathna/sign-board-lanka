'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../config/database');
const {
  LIMITS,
  MIME_TO_EXT,
  parsePositiveInteger,
  detectImageMagicBytes,
  formatDateInputColombo,
} = require('../validators/siteVisitValidator');

const STORAGE_ROOT = path.resolve(__dirname, '..', '..', 'storage', 'site-visits');
const DEFAULT_LIST_PAGE_SIZE = 10;
const MAX_LIST_PAGE_SIZE = 50;
const VALID_LIST_STATUSES = new Set(['SCHEDULED', 'COMPLETED', 'CANCELLED']);
const ALLOWED_LIST_ROLES = new Set(['OWNER', 'PROJECT_MANAGER']);

function escapeWildcard(str) {
  return str.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

const REQUIRED_MIGRATED_SITE_VISIT_COLUMNS = [
  'site_address',
  'time_slot',
  'visit_status',
  'cancellation_reason',
  'created_by',
  'updated_at',
  'updated_by',
  'cancelled_at',
  'cancelled_by',
];

let cachedHasMigratedSchema = null;

/**
 * Checks whether the Site Visits migration (new site_visits columns plus
 * site_visit_photos and site_visit_history tables) has been applied.
 * Caches true once detected; re-checks false so applying the migration does
 * not require a server restart.
 *
 * @returns {Promise<boolean>}
 */
async function hasMigratedSiteVisitsSchema() {
  if (cachedHasMigratedSchema === true) {
    return true;
  }

  const res = await db.query(
    `SELECT
       (
         SELECT COUNT(*)::int
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'site_visits'
           AND column_name = ANY($1::text[])
       ) = $2 AS has_columns,
       to_regclass('public.site_visit_photos') IS NOT NULL AS has_photos_table,
       to_regclass('public.site_visit_history') IS NOT NULL AS has_history_table`,
    [REQUIRED_MIGRATED_SITE_VISIT_COLUMNS, REQUIRED_MIGRATED_SITE_VISIT_COLUMNS.length]
  );

  const row = res?.rows?.[0];
  const migrated = Boolean(row?.has_columns && row?.has_photos_table && row?.has_history_table);
  if (migrated) {
    cachedHasMigratedSchema = true;
  }
  return migrated;
}

function resetSiteVisitSchemaCache() {
  cachedHasMigratedSchema = null;
}

class SiteVisitError extends Error {
  constructor(message, { statusCode = 400, fieldErrors = {} } = {}) {
    super(message);
    this.name = 'SiteVisitError';
    this.statusCode = statusCode;
    this.fieldErrors = fieldErrors;
  }
}

function normalizeAuditValue(val) {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  const str = String(val);
  return str.trim() === '' ? null : str;
}

function resolveSafeStoragePath(storedFilename) {
  if (typeof storedFilename !== 'string' || storedFilename.trim() === '') {
    return null;
  }
  const safeName = path.basename(storedFilename);
  if (safeName !== storedFilename) {
    return null;
  }
  const resolved = path.resolve(STORAGE_ROOT, safeName);
  if (!resolved.startsWith(STORAGE_ROOT + path.sep)) {
    return null;
  }
  return resolved;
}

async function unlinkFilesSafely(paths) {
  for (const filePath of paths) {
    if (!filePath) continue;
    try {
      await fs.promises.unlink(filePath);
    } catch (_err) {
      // Ignore missing files during cleanup
    }
  }
}

function validateAndPrepareFiles(files) {
  if (!Array.isArray(files) || files.length === 0) {
    return [];
  }

  if (files.length > LIMITS.MAX_PHOTOS) {
    throw new SiteVisitError(`A maximum of ${LIMITS.MAX_PHOTOS} photos are allowed per visit.`, {
      statusCode: 400,
    });
  }

  return files.map((file) => {
    if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
      throw new SiteVisitError('Uploaded photo file is empty or unreadable.', { statusCode: 400 });
    }
    if (file.buffer.length > LIMITS.MAX_PHOTO_SIZE_BYTES) {
      throw new SiteVisitError('Each photo must not exceed 5 MB.', { statusCode: 400 });
    }

    const detectedMime = detectImageMagicBytes(file.buffer);
    if (!detectedMime || !MIME_TO_EXT[detectedMime]) {
      throw new SiteVisitError('Invalid image file content. Only JPG, JPEG, PNG, and WebP are allowed.', {
        statusCode: 400,
      });
    }

    const ext = MIME_TO_EXT[detectedMime];
    const storedFilename = `sv-${crypto.randomUUID()}.${ext}`;
    const originalFilename = path.basename(String(file.originalname || `photo.${ext}`)).slice(0, 255);

    return {
      buffer: file.buffer,
      fileSize: file.buffer.length,
      mimeType: detectedMime,
      storedFilename,
      originalFilename,
      storagePath: `storage/site-visits/${storedFilename}`,
      diskPath: resolveSafeStoragePath(storedFilename),
    };
  });
}

async function persistPreparedPhotos(client, { visitId, projectId, userId, preparedFiles, writtenDiskPaths }) {
  if (!preparedFiles || preparedFiles.length === 0) {
    return [];
  }

  await fs.promises.mkdir(STORAGE_ROOT, { recursive: true });
  const insertedPhotos = [];

  for (const item of preparedFiles) {
    await fs.promises.writeFile(item.diskPath, item.buffer, { flag: 'wx' });
    writtenDiskPaths.push(item.diskPath);

    const photoRes = await client.query(
      `INSERT INTO public.site_visit_photos (
        visit_id, project_id, original_filename, stored_filename, storage_path, mime_type, file_size, uploaded_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING photo_id, original_filename, mime_type, file_size, uploaded_at`,
      [
        visitId,
        projectId,
        item.originalFilename,
        item.storedFilename,
        item.storagePath,
        item.mimeType,
        item.fileSize,
        userId,
      ]
    );

    const row = photoRes.rows[0];
    insertedPhotos.push({
      photoId: Number(row.photo_id),
      originalFilename: row.original_filename,
      mimeType: row.mime_type,
      fileSize: Number(row.file_size),
      uploadedAt: row.uploaded_at,
    });

    await client.query(
      `INSERT INTO public.site_visit_history (
        visit_id, project_id, action_type, field_name, old_value, new_value, changed_by
      ) VALUES ($1, $2, 'PHOTO_UPLOAD', 'photo', NULL, $3, $4)`,
      [visitId, projectId, item.originalFilename, userId]
    );
  }

  return insertedPhotos;
}

async function lockActiveProject(client, projectId) {
  const res = await client.query(
    `SELECT p.project_id, p.project_status, p.current_stage_id, ps.stage_order
     FROM public.projects p
     LEFT JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
     WHERE p.project_id = $1
     FOR UPDATE OF p`,
    [projectId]
  );

  const project = res?.rows?.[0];
  if (!project) {
    throw new SiteVisitError('Project not found.', { statusCode: 404 });
  }
  if (project.project_status !== 'ACTIVE') {
    throw new SiteVisitError(
      `Site visits cannot be modified when the project is ${project.project_status}.`,
      { statusCode: 409 }
    );
  }
  return project;
}

async function resolveActiveStageIdByOrder(client, stageOrder) {
  const res = await client.query(
    `SELECT stage_id
     FROM public.project_stages
     WHERE stage_order = $1 AND is_active = TRUE
     LIMIT 1`,
    [stageOrder]
  );
  const stageId = res?.rows?.[0]?.stage_id;
  if (!stageId) {
    throw new SiteVisitError(`Target project stage (Stage ${stageOrder}) is not configured.`, {
      statusCode: 500,
    });
  }
  return Number(stageId);
}

async function advanceProjectStageOnVisitCompletion(client, project, projectId, userId) {
  const currentStageOrder = project?.stage_order != null ? Number(project.stage_order) : null;
  if (currentStageOrder === 1 || currentStageOrder === 2) {
    // Migration 007 requires app.current_user_id to match p_user_id in change_project_stage()
    await client.query("SELECT set_config('app.current_user_id', $1, true)", [String(userId)]);
  }
  if (currentStageOrder === 1) {
    const stage2Id = await resolveActiveStageIdByOrder(client, 2);
    const stage3Id = await resolveActiveStageIdByOrder(client, 3);
    await client.query(
      'SELECT public.change_project_stage($1, $2, $3, $4, $5)',
      [
        projectId,
        userId,
        stage2Id,
        false,
        'Site visit completed; advancing project to Requirements Gathering (Stage 2).',
      ]
    );
    await client.query(
      'SELECT public.change_project_stage($1, $2, $3, $4, $5)',
      [
        projectId,
        userId,
        stage3Id,
        false,
        'Site visit completed; Requirements Gathering completed and project moved to Design (Stage 3).',
      ]
    );
  } else if (currentStageOrder === 2) {
    const stage3Id = await resolveActiveStageIdByOrder(client, 3);
    await client.query(
      'SELECT public.change_project_stage($1, $2, $3, $4, $5)',
      [
        projectId,
        userId,
        stage3Id,
        false,
        'Site visit completed; Requirements Gathering completed and project moved to Design (Stage 3).',
      ]
    );
  }
}

function mapVisitRow(row, photos = [], history = []) {
  return {
    visitId: Number(row.visit_id),
    projectId: Number(row.project_id),
    visitedBy: Number(row.visited_by),
    visitedByName: row.visited_by_name || null,
    visitDate: row.visit_date,
    visitDateInput: formatDateInputColombo(row.visit_date),
    siteAddress: row.site_address,
    timeSlot: row.time_slot || null,
    visitStatus: row.visit_status,
    requirements: row.requirements || null,
    measurements: row.measurements || null,
    visitNotes: row.visit_notes || null,
    cancellationReason: row.cancellation_reason || null,
    createdByName: row.created_by_name || null,
    createdAt: row.created_at,
    updatedByName: row.updated_by_name || null,
    updatedAt: row.updated_at || null,
    cancelledByName: row.cancelled_by_name || null,
    cancelledAt: row.cancelled_at || null,
    photos,
    history,
  };
}

/**
 * Lists all site visits (with active photos and field-level history) for a project.
 *
 * @param {number|string} projectId
 * @returns {Promise<Array<Object>>}
 */
async function listProjectSiteVisits(projectId) {
  const parsedProjectId = parsePositiveInteger(projectId);
  if (!parsedProjectId) {
    return [];
  }

  const isMigrated = await hasMigratedSiteVisitsSchema();

  if (!isMigrated) {
    const legacyVisitsSql = `
      SELECT
        sv.visit_id,
        sv.project_id,
        sv.visited_by,
        sv.visit_date,
        sv.requirements,
        sv.measurements,
        sv.visit_notes,
        sv.created_at,
        vb.full_name AS visited_by_name
      FROM public.site_visits sv
      JOIN public.users vb ON vb.user_id = sv.visited_by
      WHERE sv.project_id = $1
      ORDER BY sv.visit_date DESC, sv.visit_id DESC
    `;

    const legacyRes = await db.query(legacyVisitsSql, [parsedProjectId]);
    return (legacyRes?.rows || []).map((row) =>
      mapVisitRow(
        {
          ...row,
          site_address: '—',
          visit_status: 'LEGACY',
        },
        [],
        []
      )
    );
  }

  const visitsSql = `
    SELECT
      sv.visit_id,
      sv.project_id,
      sv.visited_by,
      sv.visit_date,
      sv.site_address,
      sv.time_slot,
      sv.visit_status,
      sv.requirements,
      sv.measurements,
      sv.visit_notes,
      sv.cancellation_reason,
      sv.created_at,
      sv.updated_at,
      sv.cancelled_at,
      vb.full_name AS visited_by_name,
      cb.full_name AS created_by_name,
      ub.full_name AS updated_by_name,
      xb.full_name AS cancelled_by_name
    FROM public.site_visits sv
    JOIN public.users vb ON vb.user_id = sv.visited_by
    JOIN public.users cb ON cb.user_id = sv.created_by
    LEFT JOIN public.users ub ON ub.user_id = sv.updated_by
    LEFT JOIN public.users xb ON xb.user_id = sv.cancelled_by
    WHERE sv.project_id = $1
    ORDER BY sv.visit_date DESC, sv.visit_id DESC
  `;

  const photosSql = `
    SELECT
      p.photo_id,
      p.visit_id,
      p.original_filename,
      p.mime_type,
      p.file_size,
      p.uploaded_at,
      u.full_name AS uploaded_by_name
    FROM public.site_visit_photos p
    JOIN public.users u ON u.user_id = p.uploaded_by
    WHERE p.project_id = $1
      AND p.is_removed = FALSE
    ORDER BY p.uploaded_at ASC, p.photo_id ASC
  `;

  const historySql = `
    SELECT
      h.history_id,
      h.visit_id,
      h.action_type,
      h.field_name,
      h.old_value,
      h.new_value,
      h.change_reason,
      h.changed_at,
      u.full_name AS changed_by_name
    FROM public.site_visit_history h
    JOIN public.users u ON u.user_id = h.changed_by
    WHERE h.project_id = $1
    ORDER BY h.changed_at DESC, h.history_id DESC
  `;

  const [visitsRes, photosRes, historyRes] = await Promise.all([
    db.query(visitsSql, [parsedProjectId]),
    db.query(photosSql, [parsedProjectId]),
    db.query(historySql, [parsedProjectId]),
  ]);

  const photosByVisit = new Map();
  for (const p of photosRes?.rows || []) {
    const vid = Number(p.visit_id);
    if (!photosByVisit.has(vid)) photosByVisit.set(vid, []);
    photosByVisit.get(vid).push({
      photoId: Number(p.photo_id),
      originalFilename: p.original_filename,
      mimeType: p.mime_type,
      fileSize: Number(p.file_size),
      uploadedAt: p.uploaded_at,
      uploadedByName: p.uploaded_by_name,
    });
  }

  const historyByVisit = new Map();
  for (const h of historyRes?.rows || []) {
    const vid = Number(h.visit_id);
    if (!historyByVisit.has(vid)) historyByVisit.set(vid, []);
    historyByVisit.get(vid).push({
      historyId: Number(h.history_id),
      actionType: h.action_type,
      fieldName: h.field_name,
      oldValue: h.old_value,
      newValue: h.new_value,
      changeReason: h.change_reason || null,
      changedAt: h.changed_at,
      changedByName: h.changed_by_name,
    });
  }

  return (visitsRes?.rows || []).map((row) => {
    const vid = Number(row.visit_id);
    return mapVisitRow(row, photosByVisit.get(vid) || [], historyByVisit.get(vid) || []);
  });
}

/**
 * Retrieves a single site visit scoped to a project.
 */
async function getSiteVisitDetails(projectId, visitId) {
  const parsedProjectId = parsePositiveInteger(projectId);
  const parsedVisitId = parsePositiveInteger(visitId);
  if (!parsedProjectId || !parsedVisitId) {
    return null;
  }

  const visits = await listProjectSiteVisits(parsedProjectId);
  return visits.find((v) => v.visitId === parsedVisitId) || null;
}

/**
 * Retrieves a paginated, filtered list of Site Visits across projects.
 *
 * Authorization scoping:
 * - OWNER: sees site visits across all projects.
 * - PROJECT_MANAGER: sees only site visits for projects with an active assignment (ended_at IS NULL).
 */
async function listSiteVisits({ userId, role, search, status, page, pageSize } = {}) {
  const parsedUserId = parsePositiveInteger(userId);
  if (!parsedUserId) {
    throw new Error('Invalid or missing userId');
  }
  if (!ALLOWED_LIST_ROLES.has(role)) {
    throw new Error('Unauthorized role for site visit listing');
  }

  const requestedPage = parsePositiveInteger(page) || 1;
  let parsedPageSize = parsePositiveInteger(pageSize) || DEFAULT_LIST_PAGE_SIZE;
  if (parsedPageSize > MAX_LIST_PAGE_SIZE) {
    parsedPageSize = MAX_LIST_PAGE_SIZE;
  }

  const cleanStatus =
    typeof status === 'string' && VALID_LIST_STATUSES.has(status.trim()) ? status.trim() : '';
  const cleanSearch =
    typeof search === 'string' && search.trim().length > 0 ? search.trim().slice(0, 200) : '';

  const isMigrated = await hasMigratedSiteVisitsSchema();

  const conditions = [];
  const params = [];

  if (role === 'PROJECT_MANAGER') {
    params.push(parsedUserId);
    conditions.push(
      `EXISTS (
        SELECT 1 FROM public.project_assignments pa
        WHERE pa.project_id = p.project_id
          AND pa.user_id = $${params.length}
          AND pa.ended_at IS NULL
      )`
    );
  }

  if (cleanSearch !== '') {
    const wildcard = `%${escapeWildcard(cleanSearch)}%`;
    params.push(wildcard);
    const idx = params.length;
    if (isMigrated) {
      conditions.push(
        `(p.project_code ILIKE $${idx} ESCAPE '\\' OR p.project_name ILIKE $${idx} ESCAPE '\\' OR sv.site_address ILIKE $${idx} ESCAPE '\\')`
      );
    } else {
      conditions.push(
        `(p.project_code ILIKE $${idx} ESCAPE '\\' OR p.project_name ILIKE $${idx} ESCAPE '\\')`
      );
    }
  }

  if (isMigrated && cleanStatus !== '') {
    params.push(cleanStatus);
    conditions.push(`sv.visit_status = $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const fromClause = `
    FROM public.site_visits sv
    JOIN public.projects p ON p.project_id = sv.project_id
  `;

  const countSql = `SELECT COUNT(*)::int AS total ${fromClause} ${whereClause}`;
  const countRes = await db.query(countSql, params);
  const totalCount = Number(countRes?.rows?.[0]?.total) || 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / parsedPageSize));
  const currentPage = Math.min(requestedPage, totalPages);

  const dataParams = [...params, parsedPageSize, (currentPage - 1) * parsedPageSize];
  const limitIdx = dataParams.length - 1;
  const offsetIdx = dataParams.length;

  const selectColumns = isMigrated
    ? `sv.visit_id,
       sv.project_id,
       p.project_code,
       p.project_name,
       sv.visit_date,
       sv.time_slot,
       sv.site_address,
       sv.visit_status`
    : `sv.visit_id,
       sv.project_id,
       p.project_code,
       p.project_name,
       sv.visit_date`;

  const dataSql = `
    SELECT
      ${selectColumns}
    ${fromClause}
    ${whereClause}
    ORDER BY sv.visit_date DESC, sv.visit_id DESC
    LIMIT $${limitIdx} OFFSET $${offsetIdx}
  `;

  const dataRes = await db.query(dataSql, dataParams);

  const visits = (dataRes?.rows || []).map((row) => ({
    visitId: Number(row.visit_id),
    projectId: Number(row.project_id),
    projectCode: row.project_code,
    projectName: row.project_name,
    visitDate: row.visit_date,
    timeSlot: isMigrated ? row.time_slot || null : null,
    siteAddress: isMigrated ? row.site_address : '—',
    visitStatus: isMigrated ? row.visit_status : 'LEGACY',
  }));

  return {
    visits,
    isMigrated,
    pagination: {
      page: currentPage,
      pageSize: parsedPageSize,
      totalCount,
      totalPages,
    },
    filters: {
      search: cleanSearch,
      status: cleanStatus,
    },
  };
}

/**
 * Creates a new Site Visit (SCHEDULED) with optional photos and field-level CREATE history.
 */
async function createSiteVisit({ projectId, userId, data, files = [] }) {
  const parsedProjectId = parsePositiveInteger(projectId);
  const parsedUserId = parsePositiveInteger(userId);
  if (!parsedProjectId || !parsedUserId) {
    throw new SiteVisitError('Invalid project or user identifier.', { statusCode: 400 });
  }

  const preparedFiles = validateAndPrepareFiles(files);
  const writtenDiskPaths = [];
  const client = await db.connect();

  try {
    await client.query('BEGIN');
    const project = await lockActiveProject(client, parsedProjectId);

    const insertRes = await client.query(
      `INSERT INTO public.site_visits (
        project_id, visited_by, visit_date, site_address, time_slot,
        visit_status, requirements, measurements, visit_notes, created_by
      ) VALUES ($1, $2, $3, $4, $5, 'SCHEDULED', $6, $7, $8, $2)
      RETURNING visit_id`,
      [
        parsedProjectId,
        parsedUserId,
        data.visitDate,
        data.siteAddress,
        data.timeSlot,
        data.requirements,
        data.measurements,
        data.visitNotes,
      ]
    );

    const visitId = Number(insertRes.rows[0].visit_id);

    const initialFields = [
      ['visit_date', formatDateInputColombo(data.visitDate)],
      ['site_address', data.siteAddress],
      ['visit_status', 'SCHEDULED'],
      ['time_slot', data.timeSlot],
      ['requirements', data.requirements],
      ['measurements', data.measurements],
      ['visit_notes', data.visitNotes],
    ];

    for (const [fieldName, newVal] of initialFields) {
      if (newVal !== null && newVal !== undefined) {
        await client.query(
          `INSERT INTO public.site_visit_history (
            visit_id, project_id, action_type, field_name, old_value, new_value, changed_by
          ) VALUES ($1, $2, 'CREATE', $3, NULL, $4, $5)`,
          [visitId, parsedProjectId, fieldName, String(newVal), parsedUserId]
        );
      }
    }

    await persistPreparedPhotos(client, {
      visitId,
      projectId: parsedProjectId,
      userId: parsedUserId,
      preparedFiles,
      writtenDiskPaths,
    });

    await client.query('COMMIT');
    return { visitId, projectId: parsedProjectId };
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_rbErr) {
      // ignore rollback error
    }
    await unlinkFilesSafely(writtenDiskPaths);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Updates a SCHEDULED or COMPLETED Site Visit and records field-level old/new audit history.
 * CANCELLED visits are read-only.
 */
async function updateSiteVisit({ projectId, visitId, userId, data, files = [] }) {
  const parsedProjectId = parsePositiveInteger(projectId);
  const parsedVisitId = parsePositiveInteger(visitId);
  const parsedUserId = parsePositiveInteger(userId);
  if (!parsedProjectId || !parsedVisitId || !parsedUserId) {
    throw new SiteVisitError('Invalid identifier.', { statusCode: 400 });
  }

  const preparedFiles = validateAndPrepareFiles(files);
  const writtenDiskPaths = [];
  const client = await db.connect();

  try {
    await client.query('BEGIN');
    const project = await lockActiveProject(client, parsedProjectId);

    const visitRes = await client.query(
      `SELECT *
       FROM public.site_visits
       WHERE visit_id = $1 AND project_id = $2
       FOR UPDATE`,
      [parsedVisitId, parsedProjectId]
    );
    const current = visitRes?.rows?.[0];
    if (!current) {
      throw new SiteVisitError('Site visit not found.', { statusCode: 404 });
    }
    if (current.visit_status === 'CANCELLED') {
      throw new SiteVisitError('Cancelled site visits are read-only and cannot be edited.', {
        statusCode: 409,
      });
    }
    if (current.visit_status === 'COMPLETED' && data.visitStatus === 'SCHEDULED') {
      throw new SiteVisitError('A completed site visit cannot be reverted to scheduled.', {
        statusCode: 400,
      });
    }

    if (preparedFiles.length > 0) {
      const countRes = await client.query(
        `SELECT COUNT(*)::int AS cnt
         FROM public.site_visit_photos
         WHERE visit_id = $1 AND is_removed = FALSE`,
        [parsedVisitId]
      );
      const existingCount = countRes?.rows?.[0]?.cnt || 0;
      if (existingCount + preparedFiles.length > LIMITS.MAX_PHOTOS) {
        throw new SiteVisitError(
          `Maximum ${LIMITS.MAX_PHOTOS} photos allowed per visit (currently ${existingCount}).`,
          { statusCode: 400 }
        );
      }
    }

    const nextStatus = data.visitStatus || current.visit_status;
    const oldVisitDate = formatDateInputColombo(current.visit_date);
    const newVisitDate = formatDateInputColombo(data.visitDate);

    const diffFields = [
      ['visit_date', oldVisitDate, newVisitDate],
      ['site_address', normalizeAuditValue(current.site_address), normalizeAuditValue(data.siteAddress)],
      ['time_slot', normalizeAuditValue(current.time_slot), normalizeAuditValue(data.timeSlot)],
      ['visit_status', current.visit_status, nextStatus],
      ['requirements', normalizeAuditValue(current.requirements), normalizeAuditValue(data.requirements)],
      ['measurements', normalizeAuditValue(current.measurements), normalizeAuditValue(data.measurements)],
      ['visit_notes', normalizeAuditValue(current.visit_notes), normalizeAuditValue(data.visitNotes)],
    ];

    const changedFields = diffFields.filter(([, oldVal, newVal]) => oldVal !== newVal);

    if (changedFields.length > 0) {
      await client.query(
        `UPDATE public.site_visits
         SET visit_date = $1,
             site_address = $2,
             time_slot = $3,
             visit_status = $4,
             requirements = $5,
             measurements = $6,
             visit_notes = $7,
             updated_at = CURRENT_TIMESTAMP,
             updated_by = $8
         WHERE visit_id = $9 AND project_id = $10`,
        [
          data.visitDate,
          data.siteAddress,
          data.timeSlot,
          nextStatus,
          data.requirements,
          data.measurements,
          data.visitNotes,
          parsedUserId,
          parsedVisitId,
          parsedProjectId,
        ]
      );

      for (const [fieldName, oldVal, newVal] of changedFields) {
        await client.query(
          `INSERT INTO public.site_visit_history (
            visit_id, project_id, action_type, field_name, old_value, new_value, changed_by
          ) VALUES ($1, $2, 'UPDATE', $3, $4, $5, $6)`,
          [parsedVisitId, parsedProjectId, fieldName, oldVal, newVal, parsedUserId]
        );
      }
    }

    await persistPreparedPhotos(client, {
      visitId: parsedVisitId,
      projectId: parsedProjectId,
      userId: parsedUserId,
      preparedFiles,
      writtenDiskPaths,
    });

    if (current.visit_status !== 'COMPLETED' && nextStatus === 'COMPLETED') {
      await advanceProjectStageOnVisitCompletion(client, project, parsedProjectId, parsedUserId);
    }

    await client.query('COMMIT');
    return { visitId: parsedVisitId, projectId: parsedProjectId, updatedFields: changedFields.length };
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_rbErr) {
      // ignore
    }
    await unlinkFilesSafely(writtenDiskPaths);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Marks a SCHEDULED Site Visit as COMPLETED and records audit history.
 */
async function completeSiteVisit({ projectId, visitId, userId }) {
  const parsedProjectId = parsePositiveInteger(projectId);
  const parsedVisitId = parsePositiveInteger(visitId);
  const parsedUserId = parsePositiveInteger(userId);
  if (!parsedProjectId || !parsedVisitId || !parsedUserId) {
    throw new SiteVisitError('Invalid identifier.', { statusCode: 400 });
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const project = await lockActiveProject(client, parsedProjectId);

    const visitRes = await client.query(
      `SELECT visit_id, visit_status
       FROM public.site_visits
       WHERE visit_id = $1 AND project_id = $2
       FOR UPDATE`,
      [parsedVisitId, parsedProjectId]
    );
    const current = visitRes?.rows?.[0];
    if (!current) {
      throw new SiteVisitError('Site visit not found.', { statusCode: 404 });
    }
    if (current.visit_status === 'CANCELLED') {
      throw new SiteVisitError('Cancelled site visits are read-only and cannot be completed.', {
        statusCode: 409,
      });
    }
    if (current.visit_status === 'COMPLETED') {
      throw new SiteVisitError('Site visit is already completed.', { statusCode: 409 });
    }

    await client.query(
      `UPDATE public.site_visits
       SET visit_status = 'COMPLETED',
           updated_at = CURRENT_TIMESTAMP,
           updated_by = $1
       WHERE visit_id = $2 AND project_id = $3`,
      [parsedUserId, parsedVisitId, parsedProjectId]
    );

    await client.query(
      `INSERT INTO public.site_visit_history (
        visit_id, project_id, action_type, field_name, old_value, new_value, changed_by
      ) VALUES ($1, $2, 'UPDATE', 'visit_status', $3, 'COMPLETED', $4)`,
      [parsedVisitId, parsedProjectId, current.visit_status, parsedUserId]
    );

    await advanceProjectStageOnVisitCompletion(client, project, parsedProjectId, parsedUserId);

    await client.query('COMMIT');
    return { visitId: parsedVisitId, projectId: parsedProjectId };
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_rbErr) {
      // ignore
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Cancels a Site Visit with a mandatory reason and records audit history.
 */
async function cancelSiteVisit({ projectId, visitId, userId, reason }) {
  const parsedProjectId = parsePositiveInteger(projectId);
  const parsedVisitId = parsePositiveInteger(visitId);
  const parsedUserId = parsePositiveInteger(userId);
  const cleanReason = typeof reason === 'string' ? reason.trim() : '';

  if (!parsedProjectId || !parsedVisitId || !parsedUserId) {
    throw new SiteVisitError('Invalid identifier.', { statusCode: 400 });
  }
  if (!cleanReason) {
    throw new SiteVisitError('Cancellation reason is required.', { statusCode: 400 });
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const project = await lockActiveProject(client, parsedProjectId);

    const visitRes = await client.query(
      `SELECT visit_id, visit_status
       FROM public.site_visits
       WHERE visit_id = $1 AND project_id = $2
       FOR UPDATE`,
      [parsedVisitId, parsedProjectId]
    );
    const current = visitRes?.rows?.[0];
    if (!current) {
      throw new SiteVisitError('Site visit not found.', { statusCode: 404 });
    }
    if (current.visit_status === 'CANCELLED') {
      throw new SiteVisitError('Site visit is already cancelled.', { statusCode: 409 });
    }

    await client.query(
      `UPDATE public.site_visits
       SET visit_status = 'CANCELLED',
           cancellation_reason = $1,
           cancelled_at = CURRENT_TIMESTAMP,
           cancelled_by = $2,
           updated_at = CURRENT_TIMESTAMP,
           updated_by = $2
       WHERE visit_id = $3 AND project_id = $4`,
      [cleanReason, parsedUserId, parsedVisitId, parsedProjectId]
    );

    await client.query(
      `INSERT INTO public.site_visit_history (
        visit_id, project_id, action_type, field_name, old_value, new_value, change_reason, changed_by
      ) VALUES ($1, $2, 'CANCEL', 'visit_status', $3, 'CANCELLED', $4, $5)`,
      [parsedVisitId, parsedProjectId, current.visit_status, cleanReason, parsedUserId]
    );

    await client.query('COMMIT');
    return { visitId: parsedVisitId, projectId: parsedProjectId };
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_rbErr) {
      // ignore
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Uploads additional photos to an existing SCHEDULED or COMPLETED Site Visit.
 */
async function uploadSiteVisitPhotos({ projectId, visitId, userId, files = [] }) {
  const parsedProjectId = parsePositiveInteger(projectId);
  const parsedVisitId = parsePositiveInteger(visitId);
  const parsedUserId = parsePositiveInteger(userId);
  if (!parsedProjectId || !parsedVisitId || !parsedUserId) {
    throw new SiteVisitError('Invalid identifier.', { statusCode: 400 });
  }
  if (!Array.isArray(files) || files.length === 0) {
    throw new SiteVisitError('Please select at least one photo to upload.', { statusCode: 400 });
  }

  const preparedFiles = validateAndPrepareFiles(files);
  const writtenDiskPaths = [];
  const client = await db.connect();

  try {
    await client.query('BEGIN');
    const project = await lockActiveProject(client, parsedProjectId);

    const visitRes = await client.query(
      `SELECT visit_id, visit_status
       FROM public.site_visits
       WHERE visit_id = $1 AND project_id = $2
       FOR UPDATE`,
      [parsedVisitId, parsedProjectId]
    );
    const current = visitRes?.rows?.[0];
    if (!current) {
      throw new SiteVisitError('Site visit not found.', { statusCode: 404 });
    }
    if (current.visit_status === 'CANCELLED') {
      throw new SiteVisitError('Cancelled site visits are read-only and cannot accept photos.', {
        statusCode: 409,
      });
    }

    const countRes = await client.query(
      `SELECT COUNT(*)::int AS cnt
       FROM public.site_visit_photos
       WHERE visit_id = $1 AND is_removed = FALSE`,
      [parsedVisitId]
    );
    const existingCount = countRes?.rows?.[0]?.cnt || 0;
    if (existingCount + preparedFiles.length > LIMITS.MAX_PHOTOS) {
      throw new SiteVisitError(
        `Maximum ${LIMITS.MAX_PHOTOS} photos allowed per visit (currently ${existingCount}).`,
        { statusCode: 400 }
      );
    }

    const photos = await persistPreparedPhotos(client, {
      visitId: parsedVisitId,
      projectId: parsedProjectId,
      userId: parsedUserId,
      preparedFiles,
      writtenDiskPaths,
    });

    await client.query('COMMIT');
    return { visitId: parsedVisitId, projectId: parsedProjectId, photos };
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_rbErr) {
      // ignore
    }
    await unlinkFilesSafely(writtenDiskPaths);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Safely removes a photo from a SCHEDULED or COMPLETED Site Visit, records PHOTO_REMOVE in audit history,
 * and deletes the private file from disk after commit.
 */
async function removeSiteVisitPhoto({ projectId, visitId, photoId, userId }) {
  const parsedProjectId = parsePositiveInteger(projectId);
  const parsedVisitId = parsePositiveInteger(visitId);
  const parsedPhotoId = parsePositiveInteger(photoId);
  const parsedUserId = parsePositiveInteger(userId);
  if (!parsedProjectId || !parsedVisitId || !parsedPhotoId || !parsedUserId) {
    throw new SiteVisitError('Invalid identifier.', { statusCode: 400 });
  }

  const client = await db.connect();
  let diskPathToDelete = null;

  try {
    await client.query('BEGIN');
    const project = await lockActiveProject(client, parsedProjectId);

    const visitRes = await client.query(
      `SELECT visit_id, visit_status
       FROM public.site_visits
       WHERE visit_id = $1 AND project_id = $2
       FOR UPDATE`,
      [parsedVisitId, parsedProjectId]
    );
    const visit = visitRes?.rows?.[0];
    if (!visit) {
      throw new SiteVisitError('Site visit not found.', { statusCode: 404 });
    }
    if (visit.visit_status === 'CANCELLED') {
      throw new SiteVisitError('Cancelled site visits are read-only and photos cannot be removed.', {
        statusCode: 409,
      });
    }

    const photoRes = await client.query(
      `SELECT photo_id, original_filename, stored_filename
       FROM public.site_visit_photos
       WHERE photo_id = $1
         AND visit_id = $2
         AND project_id = $3
         AND is_removed = FALSE
       FOR UPDATE`,
      [parsedPhotoId, parsedVisitId, parsedProjectId]
    );
    const photo = photoRes?.rows?.[0];
    if (!photo) {
      throw new SiteVisitError('Photo not found.', { statusCode: 404 });
    }

    await client.query(
      `UPDATE public.site_visit_photos
       SET is_removed = TRUE,
           removed_by = $1,
           removed_at = CURRENT_TIMESTAMP
       WHERE photo_id = $2`,
      [parsedUserId, parsedPhotoId]
    );

    await client.query(
      `INSERT INTO public.site_visit_history (
        visit_id, project_id, action_type, field_name, old_value, new_value, changed_by
      ) VALUES ($1, $2, 'PHOTO_REMOVE', 'photo', $3, NULL, $4)`,
      [parsedVisitId, parsedProjectId, photo.original_filename, parsedUserId]
    );

    diskPathToDelete = resolveSafeStoragePath(photo.stored_filename);
    await client.query('COMMIT');
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_rbErr) {
      // ignore
    }
    throw err;
  } finally {
    client.release();
  }

  if (diskPathToDelete) {
    await unlinkFilesSafely([diskPathToDelete]);
  }

  return { visitId: parsedVisitId, projectId: parsedProjectId, photoId: parsedPhotoId };
}

/**
 * Fetches photo metadata and resolves its private disk path for authorized streaming.
 */
async function getSiteVisitPhotoForDownload({ projectId, visitId, photoId }) {
  const parsedProjectId = parsePositiveInteger(projectId);
  const parsedVisitId = parsePositiveInteger(visitId);
  const parsedPhotoId = parsePositiveInteger(photoId);
  if (!parsedProjectId || !parsedVisitId || !parsedPhotoId) {
    return null;
  }

  const res = await db.query(
    `SELECT p.photo_id, p.original_filename, p.stored_filename, p.mime_type, p.file_size
     FROM public.site_visit_photos p
     JOIN public.site_visits sv ON sv.visit_id = p.visit_id
     WHERE p.photo_id = $1
       AND p.visit_id = $2
       AND p.project_id = $3
       AND sv.project_id = $3
       AND p.is_removed = FALSE`,
    [parsedPhotoId, parsedVisitId, parsedProjectId]
  );

  const row = res?.rows?.[0];
  if (!row) {
    return null;
  }

  const diskPath = resolveSafeStoragePath(row.stored_filename);
  if (!diskPath) {
    return null;
  }

  return {
    photoId: Number(row.photo_id),
    originalFilename: row.original_filename,
    mimeType: row.mime_type,
    fileSize: Number(row.file_size),
    diskPath,
  };
}

module.exports = {
  STORAGE_ROOT,
  SiteVisitError,
  resolveSafeStoragePath,
  resetSiteVisitSchemaCache,
  listSiteVisits,
  listProjectSiteVisits,
  getSiteVisitDetails,
  createSiteVisit,
  updateSiteVisit,
  completeSiteVisit,
  cancelSiteVisit,
  uploadSiteVisitPhotos,
  removeSiteVisitPhoto,
  getSiteVisitPhotoForDownload,
};
