'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../config/database');
const {
  LIMITS,
  VALID_APPROVAL_STATUSES,
  parsePositiveInteger,
  detectDesignFileType,
  validateDesignSubmission,
  validateRevisionReason,
  formatDesignStatusLabel,
} = require('../validators/designValidator');
const { captureDocumentBrandingSnapshot } = require('./brandingSnapshotService');

const STORAGE_ROOT = path.resolve(__dirname, '..', '..', 'storage', 'designs');
const ALLOWED_ROLES = new Set(['OWNER', 'PROJECT_MANAGER']);
const STAGE_DESIGN_ORDER = 3;
const STAGE_BUDGET_ORDER = 4;
const STAGE_BUDGET_NAME = 'BUDGET_AND_QUOTATION';

class DesignError extends Error {
  constructor(message, { statusCode = 400, fieldErrors = {} } = {}) {
    super(message);
    this.name = 'DesignError';
    this.statusCode = statusCode;
    this.fieldErrors = fieldErrors;
  }
}

function escapeWildcard(raw) {
  return raw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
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
      // Ignore cleanup errors
    }
  }
}

function assertAuthorizedActor(userId, role, allowedRoles = ALLOWED_ROLES) {
  const parsedUserId = parsePositiveInteger(userId);
  if (!parsedUserId) {
    throw new DesignError('Invalid or missing userId.', { statusCode: 403 });
  }
  if (!allowedRoles.has(role)) {
    throw new DesignError('Forbidden: insufficient role for this design action.', { statusCode: 403 });
  }
  return parsedUserId;
}

function mapDatabaseError(err, fallbackMessage) {
  if (err instanceof DesignError) {
    return err;
  }
  if (err && err.name === 'BrandingSnapshotError') {
    return new DesignError(err.message, { statusCode: err.statusCode || 500 });
  }
  const code = err && typeof err.code === 'string' ? err.code : '';
  const msg = err && typeof err.message === 'string' ? err.message : '';
  if (code === '23505') {
    if (msg.includes('uq_design_versions_one_pending_per_project')) {
      return new DesignError('This project already has a PENDING design awaiting Owner review.', { statusCode: 409 });
    }
    if (msg.includes('uq_design_versions_one_approved_per_project')) {
      return new DesignError('This project already has an APPROVED design version.', { statusCode: 409 });
    }
    return new DesignError('A conflicting design version already exists.', { statusCode: 409 });
  }
  if (code === '23503') {
    return new DesignError('Referenced project or user record was not found.', { statusCode: 400 });
  }
  if (code === '23514' || code === '22P02' || code === 'P0001') {
    return new DesignError(fallbackMessage || 'Design operation violates workflow or validation rules.', {
      statusCode: 400,
    });
  }
  return new DesignError(fallbackMessage || 'Unable to complete design operation.', { statusCode: 500 });
}

async function withActorTransaction(userId, fn, fallbackErrorMessage) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.current_user_id', $1, true)", [String(userId)]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_rollbackErr) {
      // Ignore rollback errors
    }
    throw mapDatabaseError(err, fallbackErrorMessage);
  } finally {
    client.release();
  }
}

function mapDesignListRow(row) {
  return {
    designId: Number(row.design_id),
    projectId: Number(row.project_id),
    projectCode: row.project_code,
    projectName: row.project_name,
    customerName: row.customer_name,
    projectStatus: row.project_status,
    stageOrder: Number(row.stage_order),
    stageName: row.stage_name,
    versionNumber: Number(row.version_number),
    approvalStatus: row.approval_status,
    statusLabel: formatDesignStatusLabel(row.approval_status),
    originalFilename: row.original_filename || null,
    mimeType: row.mime_type || null,
    fileSize: row.file_size != null ? Number(row.file_size) : null,
    hasDownloadableFile: Boolean(row.stored_filename),
    designNotes: row.design_notes || null,
    revisionReason: row.revision_reason || null,
    createdBy: Number(row.created_by),
    createdByName: row.created_by_name,
    createdAt: row.created_at,
    approvedBy: row.approved_by != null ? Number(row.approved_by) : null,
    approvedByName: row.approved_by_name || null,
    approvedAt: row.approved_at || null,
    rejectedBy: row.rejected_by != null ? Number(row.rejected_by) : null,
    rejectedByName: row.rejected_by_name || null,
    rejectedAt: row.rejected_at || null,
  };
}

/**
 * Lists design versions paginated & filtered.
 * - OWNER: all projects.
 * - PROJECT_MANAGER: only currently assigned ACTIVE projects.
 */
async function listDesigns({ userId, role, search, status, page, pageSize } = {}) {
  const actorId = assertAuthorizedActor(userId, role);

  let parsedPage = parsePositiveInteger(page) || 1;
  let parsedPageSize = parsePositiveInteger(pageSize) || LIMITS.DEFAULT_PAGE_SIZE;
  if (parsedPageSize > LIMITS.MAX_PAGE_SIZE) {
    parsedPageSize = LIMITS.MAX_PAGE_SIZE;
  }

  const cleanStatus =
    typeof status === 'string' && VALID_APPROVAL_STATUSES.has(status.trim()) ? status.trim() : '';
  const cleanSearch =
    typeof search === 'string' && search.trim().length > 0 ? search.trim().slice(0, 200) : '';

  const conditions = [];
  const params = [];

  if (role === 'PROJECT_MANAGER') {
    params.push(actorId);
    const pmIdx = params.length;
    conditions.push(`p.project_status = 'ACTIVE'`);
    conditions.push(`EXISTS (
      SELECT 1 FROM public.project_assignments pa
      WHERE pa.project_id = p.project_id
        AND pa.user_id = $${pmIdx}
        AND pa.ended_at IS NULL
    )`);
  }

  if (cleanStatus !== '') {
    params.push(cleanStatus);
    conditions.push(`dv.approval_status = $${params.length}`);
  }

  if (cleanSearch !== '') {
    const wildcard = `%${escapeWildcard(cleanSearch)}%`;
    params.push(wildcard);
    const sIdx = params.length;
    conditions.push(`(
      p.project_code ILIKE $${sIdx} ESCAPE '\\'
      OR p.project_name ILIKE $${sIdx} ESCAPE '\\'
      OR c.full_name ILIKE $${sIdx} ESCAPE '\\'
      OR COALESCE(dv.original_filename, '') ILIKE $${sIdx} ESCAPE '\\'
    )`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const baseJoins = `
    FROM public.design_versions dv
    JOIN public.projects p ON p.project_id = dv.project_id
    JOIN public.customers c ON c.customer_id = p.customer_id
    JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
    JOIN public.users uc ON uc.user_id = dv.created_by
    LEFT JOIN public.users ua ON ua.user_id = dv.approved_by
    LEFT JOIN public.users ur ON ur.user_id = dv.rejected_by
  `;

  const countSql = `SELECT COUNT(*)::int AS total ${baseJoins} ${whereClause}`;
  const countRes = await db.query(countSql, params);
  const totalCount = Number(countRes?.rows?.[0]?.total) || 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / parsedPageSize));
  if (parsedPage > totalPages) {
    parsedPage = totalPages;
  }
  const offset = (parsedPage - 1) * parsedPageSize;

  const listParams = [...params, parsedPageSize, offset];
  const limitIdx = params.length + 1;
  const offsetIdx = params.length + 2;

  const listSql = `
    SELECT
      dv.design_id,
      dv.project_id,
      p.project_code,
      p.project_name,
      c.full_name AS customer_name,
      p.project_status,
      ps.stage_order,
      ps.stage_name,
      dv.version_number,
      dv.approval_status,
      dv.original_filename,
      dv.stored_filename,
      dv.mime_type,
      dv.file_size,
      dv.design_notes,
      dv.revision_reason,
      dv.created_by,
      uc.full_name AS created_by_name,
      dv.created_at,
      dv.approved_by,
      ua.full_name AS approved_by_name,
      dv.approved_at,
      dv.rejected_by,
      ur.full_name AS rejected_by_name,
      dv.rejected_at
    ${baseJoins}
    ${whereClause}
    ORDER BY
      CASE dv.approval_status WHEN 'PENDING' THEN 0 WHEN 'REJECTED' THEN 1 ELSE 2 END ASC,
      dv.created_at DESC,
      dv.design_id DESC
    LIMIT $${limitIdx} OFFSET $${offsetIdx}
  `;

  const listRes = await db.query(listSql, listParams);
  return {
    designs: (listRes?.rows || []).map(mapDesignListRow),
    pagination: {
      page: parsedPage,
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
 * Lists currently assigned ACTIVE projects for a PM, along with their latest
 * design version status and whether a new version can be submitted.
 */
async function listPmAssignedProjectsForDesign(pmUserId) {
  const actorId = assertAuthorizedActor(pmUserId, 'PROJECT_MANAGER', new Set(['PROJECT_MANAGER']));
  const sql = `
    SELECT
      p.project_id,
      p.project_code,
      p.project_name,
      c.full_name AS customer_name,
      ps.stage_order,
      ps.stage_name,
      latest.design_id AS latest_design_id,
      latest.version_number AS latest_version_number,
      latest.approval_status AS latest_approval_status,
      latest.revision_reason AS latest_revision_reason,
      EXISTS (
        SELECT 1 FROM public.design_versions d_pend
        WHERE d_pend.project_id = p.project_id AND d_pend.approval_status = 'PENDING'
      ) AS has_pending,
      EXISTS (
        SELECT 1 FROM public.design_versions d_app
        WHERE d_app.project_id = p.project_id AND d_app.approval_status = 'APPROVED'
      ) AS has_approved
    FROM public.projects p
    JOIN public.customers c ON c.customer_id = p.customer_id
    JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
    LEFT JOIN LATERAL (
      SELECT d.design_id, d.version_number, d.approval_status, d.revision_reason
      FROM public.design_versions d
      WHERE d.project_id = p.project_id
      ORDER BY d.version_number DESC, d.design_id DESC
      LIMIT 1
    ) latest ON TRUE
    WHERE p.project_status = 'ACTIVE'
      AND EXISTS (
        SELECT 1 FROM public.project_assignments pa
        WHERE pa.project_id = p.project_id
          AND pa.user_id = $1
          AND pa.ended_at IS NULL
      )
    ORDER BY p.project_code ASC
  `;

  const res = await db.query(sql, [actorId]);
  return (res?.rows || []).map((row) => {
    const hasPending = Boolean(row.has_pending);
    const hasApproved = Boolean(row.has_approved);
    return {
      projectId: Number(row.project_id),
      projectCode: row.project_code,
      projectName: row.project_name,
      customerName: row.customer_name,
      stageOrder: Number(row.stage_order),
      stageName: row.stage_name,
      latestDesignId: row.latest_design_id != null ? Number(row.latest_design_id) : null,
      latestVersionNumber: row.latest_version_number != null ? Number(row.latest_version_number) : null,
      latestApprovalStatus: row.latest_approval_status || null,
      latestStatusLabel: row.latest_approval_status ? formatDesignStatusLabel(row.latest_approval_status) : 'Not Submitted',
      latestRevisionReason: row.latest_revision_reason || null,
      canSubmit:
        Number(row.stage_order) === STAGE_DESIGN_ORDER &&
        !hasPending &&
        !hasApproved,
      nextVersionNumber: (Number(row.latest_version_number) || 0) + 1,
    };
  });
}

/**
 * Retrieves full design version details, all project design versions, and
 * immutable design_history audit entries.
 */
async function getDesignDetails({ userId, role, designId } = {}) {
  const actorId = assertAuthorizedActor(userId, role);
  const parsedDesignId = parsePositiveInteger(designId);
  if (!parsedDesignId) {
    return null;
  }

  const res = await db.query(
    `SELECT
       dv.design_id,
       dv.project_id,
       p.project_code,
       p.project_name,
       p.project_status,
       c.full_name AS customer_name,
       ps.stage_order,
       ps.stage_name,
       dv.version_number,
       dv.original_filename,
       dv.stored_filename,
       dv.mime_type,
       dv.file_size,
       dv.design_notes,
       dv.approval_status,
       dv.revision_reason,
       dv.created_by,
       uc.full_name AS created_by_name,
       dv.created_at,
       dv.approved_by,
       ua.full_name AS approved_by_name,
       dv.approved_at,
       dv.rejected_by,
       ur.full_name AS rejected_by_name,
       dv.rejected_at
     FROM public.design_versions dv
     JOIN public.projects p ON p.project_id = dv.project_id
     JOIN public.customers c ON c.customer_id = p.customer_id
     JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
     JOIN public.users uc ON uc.user_id = dv.created_by
     LEFT JOIN public.users ua ON ua.user_id = dv.approved_by
     LEFT JOIN public.users ur ON ur.user_id = dv.rejected_by
     WHERE dv.design_id = $1`,
    [parsedDesignId]
  );

  const row = res?.rows?.[0];
  if (!row) {
    return null;
  }

  const projectId = Number(row.project_id);

  if (role === 'PROJECT_MANAGER') {
    if (row.project_status !== 'ACTIVE') {
      throw new DesignError('Forbidden: you can only access designs for ACTIVE projects.', { statusCode: 403 });
    }
    const assignRes = await db.query(
      `SELECT 1 FROM public.project_assignments
       WHERE project_id = $1 AND user_id = $2 AND ended_at IS NULL
       LIMIT 1`,
      [projectId, actorId]
    );
    if (!assignRes?.rows?.[0]) {
      throw new DesignError('Forbidden: you are not assigned to this project.', { statusCode: 403 });
    }
  }

  const [versionsRes, historyRes] = await Promise.all([
    db.query(
      `SELECT
         dv.design_id,
         dv.version_number,
         dv.approval_status,
         dv.original_filename,
         dv.stored_filename,
         dv.design_notes,
         dv.revision_reason,
         dv.created_at,
         uc.full_name AS created_by_name,
         dv.approved_at,
         ua.full_name AS approved_by_name,
         dv.rejected_at,
         ur.full_name AS rejected_by_name
       FROM public.design_versions dv
       JOIN public.users uc ON uc.user_id = dv.created_by
       LEFT JOIN public.users ua ON ua.user_id = dv.approved_by
       LEFT JOIN public.users ur ON ur.user_id = dv.rejected_by
       WHERE dv.project_id = $1
       ORDER BY dv.version_number DESC, dv.design_id DESC`,
      [projectId]
    ),
    db.query(
      `SELECT
         dh.history_id,
         dh.design_id,
         dv.version_number,
         dh.action_type,
         dh.change_reason,
         dh.changed_at,
         u.full_name AS changed_by_name
       FROM public.design_history dh
       JOIN public.design_versions dv ON dv.design_id = dh.design_id
       JOIN public.users u ON u.user_id = dh.changed_by
       WHERE dh.project_id = $1
       ORDER BY dh.changed_at DESC, dh.history_id DESC`,
      [projectId]
    ),
  ]);

  const versions = (versionsRes?.rows || []).map((v) => ({
    designId: Number(v.design_id),
    versionNumber: Number(v.version_number),
    approvalStatus: v.approval_status,
    statusLabel: formatDesignStatusLabel(v.approval_status),
    originalFilename: v.original_filename || null,
    hasDownloadableFile: Boolean(v.stored_filename),
    designNotes: v.design_notes || null,
    revisionReason: v.revision_reason || null,
    createdAt: v.created_at,
    createdByName: v.created_by_name,
    approvedAt: v.approved_at || null,
    approvedByName: v.approved_by_name || null,
    rejectedAt: v.rejected_at || null,
    rejectedByName: v.rejected_by_name || null,
  }));

  const hasPending = versions.some((v) => v.approvalStatus === 'PENDING');
  const hasApproved = versions.some((v) => v.approvalStatus === 'APPROVED');

  return {
    ...mapDesignListRow(row),
    versions,
    history: (historyRes?.rows || []).map((h) => ({
      historyId: Number(h.history_id),
      designId: Number(h.design_id),
      versionNumber: Number(h.version_number),
      actionType: h.action_type,
      changeReason: h.change_reason || null,
      changedAt: h.changed_at,
      changedByName: h.changed_by_name,
    })),
    canApprove: role === 'OWNER' && row.approval_status === 'PENDING' && row.project_status === 'ACTIVE',
    canRequestRevision: role === 'OWNER' && row.approval_status === 'PENDING' && row.project_status === 'ACTIVE',
    canResubmit:
      role === 'PROJECT_MANAGER' &&
      row.project_status === 'ACTIVE' &&
      Number(row.stage_order) === STAGE_DESIGN_ORDER &&
      row.approval_status === 'REJECTED' &&
      !hasPending &&
      !hasApproved,
  };
}

/**
 * Fetches design file metadata and safe disk path for authorized download/preview.
 */
async function getDesignFileForDownload({ userId, role, designId } = {}) {
  const actorId = assertAuthorizedActor(userId, role);
  const parsedDesignId = parsePositiveInteger(designId);
  if (!parsedDesignId) {
    return null;
  }

  const res = await db.query(
    `SELECT dv.design_id, dv.project_id, p.project_status,
            dv.original_filename, dv.stored_filename, dv.mime_type, dv.file_size
     FROM public.design_versions dv
     JOIN public.projects p ON p.project_id = dv.project_id
     WHERE dv.design_id = $1`,
    [parsedDesignId]
  );

  const row = res?.rows?.[0];
  if (!row) {
    return null;
  }

  if (role === 'PROJECT_MANAGER') {
    if (row.project_status !== 'ACTIVE') {
      throw new DesignError('Forbidden: you can only download design files for ACTIVE projects.', { statusCode: 403 });
    }
    const assignRes = await db.query(
      `SELECT 1 FROM public.project_assignments
       WHERE project_id = $1 AND user_id = $2 AND ended_at IS NULL
       LIMIT 1`,
      [Number(row.project_id), actorId]
    );
    if (!assignRes?.rows?.[0]) {
      throw new DesignError('Forbidden: you are not assigned to this project.', { statusCode: 403 });
    }
  }

  const diskPath = resolveSafeStoragePath(row.stored_filename);
  if (!diskPath) {
    return null;
  }

  return {
    designId: Number(row.design_id),
    projectId: Number(row.project_id),
    originalFilename: row.original_filename || path.basename(row.stored_filename),
    mimeType: row.mime_type || 'application/octet-stream',
    fileSize: row.file_size != null ? Number(row.file_size) : null,
    diskPath,
  };
}

/**
 * Submits a new PENDING design version (PROJECT_MANAGER only, active assigned ACTIVE project).
 * Database trigger record_design_history_trigger automatically creates SUBMITTED history.
 */
async function submitDesign({ userId, role, projectId, designNotes, file } = {}) {
  const actorId = assertAuthorizedActor(userId, role, new Set(['PROJECT_MANAGER']));
  const validation = validateDesignSubmission({ projectId, designNotes });
  const fieldErrors = { ...validation.fieldErrors };

  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    fieldErrors.designFile = 'Please select a valid design file to upload.';
  } else if (file.buffer.length > LIMITS.MAX_FILE_SIZE_BYTES) {
    fieldErrors.designFile = 'Design file must not exceed 10 MB.';
  }

  let detected = null;
  if (!fieldErrors.designFile) {
    detected = detectDesignFileType(file.buffer, file.originalname);
    if (!detected) {
      fieldErrors.designFile = 'Invalid design file content or extension. Allowed: PDF, PNG, JPG, JPEG, AI.';
    }
  }

  if (Object.keys(fieldErrors).length > 0) {
    throw new DesignError('Please correct the highlighted design submission fields.', {
      statusCode: 400,
      fieldErrors,
    });
  }

  const storedFilename = `design-${crypto.randomUUID()}.${detected.ext}`;
  const diskPath = resolveSafeStoragePath(storedFilename);
  const originalFilename = path.basename(String(file.originalname || `design.${detected.ext}`)).slice(0, 255);
  const designFilePath = `storage/designs/${storedFilename}`;
  const writtenPaths = [];

  try {
    return await withActorTransaction(
      actorId,
      async (client) => {
        const projRes = await client.query(
          `SELECT p.project_id, p.project_status, ps.stage_order, ps.stage_name
           FROM public.projects p
           JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
           WHERE p.project_id = $1
           FOR UPDATE OF p`,
          [validation.projectId]
        );
        const proj = projRes?.rows?.[0];
        if (!proj) {
          throw new DesignError('Project not found.', { statusCode: 404 });
        }
        if (proj.project_status !== 'ACTIVE') {
          throw new DesignError('Design versions can only be submitted for ACTIVE projects.', { statusCode: 409 });
        }

        const assignRes = await client.query(
          `SELECT 1 FROM public.project_assignments
           WHERE project_id = $1 AND user_id = $2 AND ended_at IS NULL
           FOR SHARE`,
          [validation.projectId, actorId]
        );
        if (!assignRes?.rows?.[0]) {
          throw new DesignError('Forbidden: you are not actively assigned to this project.', { statusCode: 403 });
        }

        if (Number(proj.stage_order) !== STAGE_DESIGN_ORDER) {
          throw new DesignError('Design versions can only be submitted when the project is at Stage 3 (DESIGN).', {
            statusCode: 409,
          });
        }

        const existingRes = await client.query(
          `SELECT approval_status
           FROM public.design_versions
           WHERE project_id = $1 AND approval_status IN ('PENDING', 'APPROVED')
           LIMIT 1`,
          [validation.projectId]
        );
        const existingStatus = existingRes?.rows?.[0]?.approval_status;
        if (existingStatus === 'APPROVED') {
          throw new DesignError('Cannot submit a new design version: project already has an APPROVED design.', {
            statusCode: 409,
          });
        }
        if (existingStatus === 'PENDING') {
          throw new DesignError('Cannot submit a new design version: project already has a PENDING design awaiting review.', {
            statusCode: 409,
          });
        }

        const verRes = await client.query(
          'SELECT COALESCE(MAX(version_number), 0)::int + 1 AS next_version FROM public.design_versions WHERE project_id = $1',
          [validation.projectId]
        );
        const nextVersion = Number(verRes?.rows?.[0]?.next_version) || 1;

        await fs.promises.mkdir(STORAGE_ROOT, { recursive: true });
        await fs.promises.writeFile(diskPath, file.buffer, { flag: 'wx' });
        writtenPaths.push(diskPath);

        const insertRes = await client.query(
          `INSERT INTO public.design_versions (
             project_id, version_number, design_file_path, original_filename,
             stored_filename, mime_type, file_size, design_notes, approval_status, created_by
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING', $9)
           RETURNING design_id, project_id, version_number, approval_status, created_at`,
          [
            validation.projectId,
            nextVersion,
            designFilePath,
            originalFilename,
            storedFilename,
            detected.mimeType,
            file.buffer.length,
            validation.designNotes,
            actorId,
          ]
        );
        const created = insertRes?.rows?.[0];
        if (!created) {
          throw new DesignError('Failed to submit design version.', { statusCode: 500 });
        }

        await captureDocumentBrandingSnapshot(client, {
          documentType: 'DESIGN',
          documentId: String(created.design_id),
        });

        return {
          designId: Number(created.design_id),
          projectId: Number(created.project_id),
          versionNumber: Number(created.version_number),
          approvalStatus: created.approval_status,
          createdAt: created.created_at,
        };
      },
      'Unable to submit design version.'
    );
  } catch (err) {
    await unlinkFilesSafely(writtenPaths);
    throw err;
  }
}

/**
 * Approves a PENDING design version (OWNER only).
 * Automatically records APPROVED in design_history via DB trigger and advances
 * Stage 3 (DESIGN) -> Stage 4 (BUDGET_AND_QUOTATION) via public.change_project_stage()
 * in the SAME transaction.
 */
async function approveDesign({ userId, role, designId } = {}) {
  const actorId = assertAuthorizedActor(userId, role, new Set(['OWNER']));
  const parsedDesignId = parsePositiveInteger(designId);
  if (!parsedDesignId) {
    throw new DesignError('Invalid design identifier.', { statusCode: 400 });
  }

  return withActorTransaction(
    actorId,
    async (client) => {
      const designRes = await client.query(
        `SELECT design_id, project_id, version_number, approval_status
         FROM public.design_versions
         WHERE design_id = $1
         FOR UPDATE`,
        [parsedDesignId]
      );
      const design = designRes?.rows?.[0];
      if (!design) {
        throw new DesignError('Design version not found.', { statusCode: 404 });
      }
      if (design.approval_status !== 'PENDING') {
        throw new DesignError(
          `Only PENDING design versions can be approved (current status: ${design.approval_status}).`,
          { statusCode: 409 }
        );
      }

      const projRes = await client.query(
        `SELECT p.project_id, p.project_status, p.current_stage_id, ps.stage_order, ps.stage_name
         FROM public.projects p
         JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
         WHERE p.project_id = $1
         FOR UPDATE OF p`,
        [Number(design.project_id)]
      );
      const project = projRes?.rows?.[0];
      if (!project) {
        throw new DesignError('Parent project not found.', { statusCode: 404 });
      }
      if (project.project_status !== 'ACTIVE') {
        throw new DesignError('Design decisions can only be recorded for ACTIVE projects.', { statusCode: 409 });
      }
      if (Number(project.stage_order) !== STAGE_DESIGN_ORDER) {
        throw new DesignError('Design approval is only allowed when the project is at Stage 3 (DESIGN).', {
          statusCode: 409,
        });
      }

      await client.query(
        `UPDATE public.design_versions
         SET approval_status = 'APPROVED',
             approved_by = $1,
             approved_at = CURRENT_TIMESTAMP
         WHERE design_id = $2`,
        [actorId, parsedDesignId]
      );

      const stageRes = await client.query(
        `SELECT stage_id
         FROM public.project_stages
         WHERE stage_order = $1 AND stage_name = $2 AND is_active = TRUE
         LIMIT 1`,
        [STAGE_BUDGET_ORDER, STAGE_BUDGET_NAME]
      );
      const stage4Id = stageRes?.rows?.[0]?.stage_id;
      if (!stage4Id) {
        throw new DesignError('Target stage BUDGET_AND_QUOTATION (Stage 4) is not configured.', { statusCode: 500 });
      }

      await client.query(
        'SELECT public.change_project_stage($1, $2, $3, $4, $5)',
        [
          Number(project.project_id),
          actorId,
          Number(stage4Id),
          false,
          `Design v${Number(design.version_number)} approved by Owner.`,
        ]
      );

      return {
        designId: parsedDesignId,
        projectId: Number(design.project_id),
        versionNumber: Number(design.version_number),
        approvalStatus: 'APPROVED',
        stageAdvanced: true,
      };
    },
    'Unable to approve design version.'
  );
}

/**
 * Requests revisions on a PENDING design version (OWNER only, mandatory reason).
 * Automatically records REVISION_REQUESTED in design_history via DB trigger.
 * Does NOT advance project stage.
 */
async function requestDesignRevision({ userId, role, designId, revisionReason } = {}) {
  const actorId = assertAuthorizedActor(userId, role, new Set(['OWNER']));
  const parsedDesignId = parsePositiveInteger(designId);
  if (!parsedDesignId) {
    throw new DesignError('Invalid design identifier.', { statusCode: 400 });
  }

  const reasonCheck = validateRevisionReason(revisionReason);
  if (!reasonCheck.valid) {
    throw new DesignError(reasonCheck.error, {
      statusCode: 400,
      fieldErrors: { revisionReason: reasonCheck.error },
    });
  }

  return withActorTransaction(
    actorId,
    async (client) => {
      const designRes = await client.query(
        `SELECT design_id, project_id, version_number, approval_status
         FROM public.design_versions
         WHERE design_id = $1
         FOR UPDATE`,
        [parsedDesignId]
      );
      const design = designRes?.rows?.[0];
      if (!design) {
        throw new DesignError('Design version not found.', { statusCode: 404 });
      }
      if (design.approval_status !== 'PENDING') {
        throw new DesignError(
          `Only PENDING design versions can be returned for revision (current status: ${design.approval_status}).`,
          { statusCode: 409 }
        );
      }

      const projRes = await client.query(
        `SELECT project_id, project_status
         FROM public.projects
         WHERE project_id = $1
         FOR SHARE`,
        [Number(design.project_id)]
      );
      const project = projRes?.rows?.[0];
      if (!project || project.project_status !== 'ACTIVE') {
        throw new DesignError('Design decisions can only be recorded for ACTIVE projects.', { statusCode: 409 });
      }

      await client.query(
        `UPDATE public.design_versions
         SET approval_status = 'REJECTED',
             rejected_by = $1,
             rejected_at = CURRENT_TIMESTAMP,
             revision_reason = $2
         WHERE design_id = $3`,
        [actorId, reasonCheck.value, parsedDesignId]
      );

      return {
        designId: parsedDesignId,
        projectId: Number(design.project_id),
        versionNumber: Number(design.version_number),
        approvalStatus: 'REJECTED',
        revisionReason: reasonCheck.value,
      };
    },
    'Unable to request design revision.'
  );
}

module.exports = {
  STORAGE_ROOT,
  DesignError,
  resolveSafeStoragePath,
  listDesigns,
  listPmAssignedProjectsForDesign,
  getDesignDetails,
  getDesignFileForDownload,
  submitDesign,
  approveDesign,
  requestDesignRevision,
};
