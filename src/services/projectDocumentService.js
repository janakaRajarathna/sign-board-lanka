'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../config/database');
const { ALLOWED_EXTENSIONS } = require('../middleware/projectDocumentUpload');

const ALLOWED_ROLES = new Set(['OWNER', 'PROJECT_MANAGER']);
const VALID_CATEGORIES = new Set([
  'REQUIREMENTS',
  'DESIGN',
  'QUOTATION',
  'PAYMENT_EVIDENCE',
  'INSTALLATION_PHOTO',
  'OTHER',
]);
const DEFAULT_PAGE_SIZE = 15;
const MAX_PAGE_SIZE = 50;
const MAX_NAME_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 2000;
const STORAGE_DIR = path.resolve(__dirname, '../../uploads/project-documents');

class ProjectDocumentError extends Error {
  constructor(message, { statusCode = 400, fieldErrors = {} } = {}) {
    super(message);
    this.name = 'ProjectDocumentError';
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
    throw new ProjectDocumentError('Unauthorized: valid authenticated user is required.', { statusCode: 401 });
  }
  if (!ALLOWED_ROLES.has(role)) {
    throw new ProjectDocumentError('Forbidden: insufficient role for project documents.', { statusCode: 403 });
  }
  return parsedId;
}

function resolveSafeStoragePath(storedFilename) {
  if (typeof storedFilename !== 'string' || !storedFilename.trim()) return null;
  const base = path.basename(storedFilename.trim());
  if (base !== storedFilename.trim() || base.includes('..') || /[/\\]/.test(base)) {
    return null;
  }
  const resolved = path.resolve(STORAGE_DIR, base);
  if (!resolved.startsWith(STORAGE_DIR + path.sep)) {
    return null;
  }
  return resolved;
}

async function ensureStorageDir() {
  await fs.promises.mkdir(STORAGE_DIR, { recursive: true });
}

async function uploadProjectDocument({
  userId,
  role,
  projectId,
  documentName,
  category,
  description,
  file,
} = {}) {
  const actorId = assertAuthorizedActor(userId, role);

  const parsedProjectId = parsePositiveInteger(projectId);
  const cleanCategory = typeof category === 'string' ? category.trim().toUpperCase() : '';
  const cleanDesc = typeof description === 'string' ? description.trim() : '';
  const rawName = typeof documentName === 'string' ? documentName.trim() : '';

  const fieldErrors = {};
  if (!parsedProjectId) fieldErrors.projectId = 'Please select a valid project.';
  if (!VALID_CATEGORIES.has(cleanCategory)) fieldErrors.category = 'Please select a valid document category.';
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    fieldErrors.documentFile = 'Please choose a file to upload.';
  } else {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      fieldErrors.documentFile = 'Unsupported file type.';
    }
  }

  const effectiveName = rawName || (file && file.originalname ? path.basename(file.originalname) : '');
  if (!effectiveName) {
    fieldErrors.documentName = 'Document name is required.';
  } else if (effectiveName.length > MAX_NAME_LENGTH) {
    fieldErrors.documentName = `Document name cannot exceed ${MAX_NAME_LENGTH} characters.`;
  }

  if (cleanDesc.length > MAX_DESCRIPTION_LENGTH) {
    fieldErrors.description = `Description cannot exceed ${MAX_DESCRIPTION_LENGTH} characters.`;
  }

  if (Object.keys(fieldErrors).length > 0) {
    throw new ProjectDocumentError('Please correct the highlighted fields.', {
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
            ) AS is_assigned
       FROM public.projects p
      WHERE p.project_id = $1`,
    [parsedProjectId, actorId]
  );

  const project = projectRes.rows[0];
  if (!project) {
    throw new ProjectDocumentError('Project not found.', { statusCode: 404 });
  }
  if (role === 'PROJECT_MANAGER' && !project.is_assigned) {
    throw new ProjectDocumentError('Forbidden: you are not assigned to this project.', { statusCode: 403 });
  }

  const ext = path.extname(file.originalname || '').toLowerCase();
  const storedFilename = `${crypto.randomUUID()}${ext}`;
  const diskPath = resolveSafeStoragePath(storedFilename);
  if (!diskPath) {
    throw new ProjectDocumentError('Invalid storage path.', { statusCode: 500 });
  }

  await ensureStorageDir();
  await fs.promises.writeFile(diskPath, file.buffer);

  try {
    const res = await db.query(
      `INSERT INTO public.project_documents (
         project_id, document_name, category, file_path, file_type, file_size, description, uploaded_by
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING document_id, project_id, document_name, category, file_path, file_type, file_size, description, uploaded_by, uploaded_at`,
      [
        parsedProjectId,
        effectiveName,
        cleanCategory,
        storedFilename,
        file.mimetype || 'application/octet-stream',
        file.buffer.length,
        cleanDesc || null,
        actorId,
      ]
    );
    const row = res.rows[0];
    return {
      documentId: Number(row.document_id),
      projectId: Number(row.project_id),
      projectCode: project.project_code,
      projectName: project.project_name,
      documentName: row.document_name,
      category: row.category,
      fileType: row.file_type,
      fileSize: Number(row.file_size),
      description: row.description || null,
      uploadedAt: row.uploaded_at,
    };
  } catch (err) {
    await fs.promises.unlink(diskPath).catch(() => {});
    throw err;
  }
}

async function listEligibleProjectsForDocuments({ userId, role } = {}) {
  const actorId = assertAuthorizedActor(userId, role);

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

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const { rows } = await db.query(
    `SELECT p.project_id, p.project_code, p.project_name, p.project_status
       FROM public.projects p
       ${whereClause}
      ORDER BY p.project_code ASC`,
    params
  );

  return (rows || []).map((r) => ({
    projectId: Number(r.project_id),
    projectCode: r.project_code,
    projectName: r.project_name,
    projectStatus: r.project_status,
  }));
}

async function listProjectDocuments({
  userId,
  role,
  search = '',
  category = '',
  projectId = null,
  page = 1,
  pageSize = DEFAULT_PAGE_SIZE,
} = {}) {
  const actorId = assertAuthorizedActor(userId, role);

  let parsedPage = parsePositiveInteger(page) || 1;
  let parsedPageSize = parsePositiveInteger(pageSize) || DEFAULT_PAGE_SIZE;
  if (parsedPageSize > MAX_PAGE_SIZE) parsedPageSize = MAX_PAGE_SIZE;

  const cleanSearch = typeof search === 'string' ? search.trim().slice(0, 200) : '';
  const rawCategory = typeof category === 'string' ? category.trim().toUpperCase() : '';
  const cleanCategory = VALID_CATEGORIES.has(rawCategory) ? rawCategory : '';
  const parsedProjectId = parsePositiveInteger(projectId);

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

  if (parsedProjectId) {
    params.push(parsedProjectId);
    conditions.push(`pd.project_id = $${params.length}`);
  }

  if (cleanCategory) {
    params.push(cleanCategory);
    conditions.push(`pd.category = $${params.length}`);
  }

  if (cleanSearch) {
    params.push(`%${escapeWildcard(cleanSearch)}%`);
    const idx = params.length;
    conditions.push(
      `(pd.document_name ILIKE $${idx} ESCAPE '\\' OR COALESCE(pd.description, '') ILIKE $${idx} ESCAPE '\\' OR p.project_code ILIKE $${idx} ESCAPE '\\' OR p.project_name ILIKE $${idx} ESCAPE '\\')`
    );
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const fromClause = `
    FROM public.project_documents pd
    JOIN public.projects p ON p.project_id = pd.project_id
    JOIN public.users u ON u.user_id = pd.uploaded_by
  `;

  const countRes = await db.query(`SELECT COUNT(*)::int AS total ${fromClause} ${whereClause}`, params);
  const totalCount = Number(countRes.rows[0]?.total) || 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / parsedPageSize));
  if (parsedPage > totalPages) parsedPage = totalPages;

  const dataParams = [...params, parsedPageSize, (parsedPage - 1) * parsedPageSize];
  const { rows } = await db.query(
    `SELECT pd.document_id, pd.project_id, p.project_code, p.project_name,
            pd.document_name, pd.category, pd.file_type, pd.file_size,
            pd.description, pd.uploaded_at, u.full_name AS uploaded_by_name
       ${fromClause}
       ${whereClause}
      ORDER BY pd.uploaded_at DESC, pd.document_id DESC
      LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
    dataParams
  );

  return {
    documents: (rows || []).map((r) => ({
      documentId: Number(r.document_id),
      projectId: Number(r.project_id),
      projectCode: r.project_code,
      projectName: r.project_name,
      documentName: r.document_name,
      category: r.category,
      fileType: r.file_type || 'application/octet-stream',
      fileSize: r.file_size !== null ? Number(r.file_size) : null,
      description: r.description || null,
      uploadedAt: r.uploaded_at,
      uploadedByName: r.uploaded_by_name,
    })),
    filters: { search: cleanSearch, category: cleanCategory, projectId: parsedProjectId || '' },
    pagination: { page: parsedPage, pageSize: parsedPageSize, totalCount, totalPages },
  };
}

async function getProjectDocumentFile({ userId, role, documentId } = {}) {
  const actorId = assertAuthorizedActor(userId, role);
  const parsedDocId = parsePositiveInteger(documentId);
  if (!parsedDocId) {
    throw new ProjectDocumentError('Invalid document ID.', { statusCode: 400 });
  }

  const res = await db.query(
    `SELECT pd.document_id, pd.project_id, pd.document_name, pd.file_path, pd.file_type, pd.file_size,
            EXISTS (
              SELECT 1 FROM public.project_assignments pa
              WHERE pa.project_id = pd.project_id
                AND pa.user_id = $2
                AND pa.ended_at IS NULL
            ) AS is_assigned
       FROM public.project_documents pd
      WHERE pd.document_id = $1`,
    [parsedDocId, actorId]
  );

  const doc = res.rows[0];
  if (!doc) {
    throw new ProjectDocumentError('Document not found.', { statusCode: 404 });
  }
  if (role === 'PROJECT_MANAGER' && !doc.is_assigned) {
    throw new ProjectDocumentError('Forbidden: you are not assigned to this project.', { statusCode: 403 });
  }

  const diskPath = resolveSafeStoragePath(doc.file_path);
  if (!diskPath) {
    throw new ProjectDocumentError('Document file path is invalid.', { statusCode: 500 });
  }

  return {
    diskPath,
    documentName: doc.document_name,
    mimeType: doc.file_type || 'application/octet-stream',
    fileSize: doc.file_size !== null ? Number(doc.file_size) : null,
  };
}

module.exports = {
  ProjectDocumentError,
  VALID_CATEGORIES,
  STORAGE_DIR,
  parsePositiveInteger,
  resolveSafeStoragePath,
  uploadProjectDocument,
  listEligibleProjectsForDocuments,
  listProjectDocuments,
  getProjectDocumentFile,
};
