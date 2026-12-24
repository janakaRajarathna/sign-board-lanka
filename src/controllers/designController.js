'use strict';

const fs = require('fs');
const designService = require('../services/designService');
const approvalLinkService = require('../services/approvalLinkService');
const { VALID_APPROVAL_STATUSES, parsePositiveInteger } = require('../validators/designValidator');
const { generateToken } = require('../middleware/csrfProtection');

async function loadDesignApprovalDataSafe(user, designId) {
  if (!user || user.role !== 'OWNER') {
    return { links: [], decisions: [] };
  }
  try {
    return await approvalLinkService.listApprovalLinksForResource({
      userId: user.userId,
      role: user.role,
      resourceType: 'DESIGN',
      resourceId: designId,
    });
  } catch (_err) {
    return { links: [], decisions: [] };
  }
}

const ALLOWED_ROLES = new Set(['OWNER', 'PROJECT_MANAGER']);

function wantsJson(req) {
  return typeof req?.accepts === 'function' && !req.accepts('html');
}

function sendForbidden(req, res) {
  res.status(403);
  if (wantsJson(req)) {
    res.json({ error: 'Forbidden' });
    return null;
  }
  res.type('html').send('Forbidden');
  return null;
}

function requireAuthorizedUser(req, res, allowedRoles = ALLOWED_ROLES) {
  const user = req && req.session ? req.session.user : null;
  if (!user || typeof user !== 'object' || Array.isArray(user) || !allowedRoles.has(user.role)) {
    return sendForbidden(req, res);
  }
  return user;
}

function setFlash(req, message) {
  if (req && req.session) {
    req.session.designFlash = message;
  }
}

function consumeFlash(req) {
  if (req && req.session && req.session.designFlash) {
    const msg = req.session.designFlash;
    delete req.session.designFlash;
    return msg;
  }
  return null;
}

function isDesignError(err) {
  return Boolean(err && (err.name === 'DesignError' || err instanceof designService.DesignError));
}

async function renderDesignsIndexWithError(req, res, next, { user, statusCode, designError, fieldErrors, formValues }) {
  try {
    const [data, pmProjects] = await Promise.all([
      designService.listDesigns({
        userId: user.userId,
        role: user.role,
        search: '',
        status: '',
        page: 1,
        pageSize: 10,
      }),
      user.role === 'PROJECT_MANAGER'
        ? designService.listPmAssignedProjectsForDesign(user.userId)
        : Promise.resolve([]),
    ]);
    const csrfToken = generateToken(req);
    return res.status(statusCode).render('designs/index', {
      user,
      csrfToken,
      data,
      pmProjects,
      designError,
      fieldErrors: fieldErrors || {},
      formValues: formValues || {},
      flashMessage: null,
    });
  } catch (renderErr) {
    return next(renderErr);
  }
}

async function renderDesignDetailWithError(
  req,
  res,
  next,
  { designId, user, statusCode, designError, fieldErrors, formValues }
) {
  try {
    const design = await designService.getDesignDetails({
      userId: user.userId,
      role: user.role,
      designId,
    });
    if (!design) {
      if (wantsJson(req)) {
        return res.status(404).json({ error: 'Design not found' });
      }
      const err = new Error('Design not found');
      err.statusCode = 404;
      return next(err);
    }
    const csrfToken = generateToken(req);
    const approvalData = await loadDesignApprovalDataSafe(user, designId);
    return res.status(statusCode).render('designs/detail', {
      user,
      csrfToken,
      design,
      approvalData,
      designError,
      fieldErrors: fieldErrors || {},
      formValues: formValues || {},
      flashMessage: null,
    });
  } catch (renderErr) {
    return next(renderErr);
  }
}

function handleMutationError(req, res, next, err, fallbackRenderer) {
  if (isDesignError(err) && err.statusCode >= 400 && err.statusCode < 500) {
    if (wantsJson(req)) {
      return res.status(err.statusCode).json({
        error: err.message,
        fieldErrors: err.fieldErrors || {},
      });
    }
    return fallbackRenderer(err);
  }
  return next(err);
}

/**
 * GET /designs
 */
async function getDesigns(req, res, next) {
  try {
    const user = requireAuthorizedUser(req, res);
    if (!user) return;

    const { search, status, page } = req.query || {};
    const rawStatus = typeof status === 'string' ? status.trim() : '';
    const cleanStatus = VALID_APPROVAL_STATUSES.has(rawStatus) ? rawStatus : '';

    const [data, pmProjects] = await Promise.all([
      designService.listDesigns({
        userId: user.userId,
        role: user.role,
        search: typeof search === 'string' ? search : '',
        status: cleanStatus,
        page,
        pageSize: 10,
      }),
      user.role === 'PROJECT_MANAGER'
        ? designService.listPmAssignedProjectsForDesign(user.userId)
        : Promise.resolve([]),
    ]);

    if (wantsJson(req)) {
      return res.json({ ...data, pmProjects });
    }

    const csrfToken = generateToken(req);
    return res.render('designs/index', {
      user,
      csrfToken,
      data,
      pmProjects,
      designError: null,
      fieldErrors: {},
      formValues: {},
      flashMessage: consumeFlash(req),
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * GET /designs/:designId
 */
async function getDesignDetails(req, res, next) {
  try {
    const user = requireAuthorizedUser(req, res);
    if (!user) return;

    const designId = parsePositiveInteger(req.params?.designId);
    if (!designId) {
      if (wantsJson(req)) {
        return res.status(400).json({ error: 'Invalid design identifier' });
      }
      const err = new Error('Invalid design identifier');
      err.statusCode = 400;
      return next(err);
    }

    const design = await designService.getDesignDetails({
      userId: user.userId,
      role: user.role,
      designId,
    });
    if (!design) {
      if (wantsJson(req)) {
        return res.status(404).json({ error: 'Design not found' });
      }
      const err = new Error('Design not found');
      err.statusCode = 404;
      return next(err);
    }

    if (wantsJson(req)) {
      return res.json({ design });
    }

    const csrfToken = generateToken(req);
    const approvalData = await loadDesignApprovalDataSafe(user, designId);
    return res.render('designs/detail', {
      user,
      csrfToken,
      design,
      approvalData,
      designError: null,
      fieldErrors: {},
      formValues: {},
      flashMessage: consumeFlash(req),
    });
  } catch (err) {
    if (isDesignError(err) && err.statusCode === 403) {
      return sendForbidden(req, res);
    }
    return next(err);
  }
}

/**
 * POST /designs
 * PM only (enforced by route middleware + service).
 */
async function postSubmitDesign(req, res, next) {
  const user = requireAuthorizedUser(req, res, new Set(['PROJECT_MANAGER']));
  if (!user) return;

  const { projectId, designNotes } = req.body || {};

  if (req.uploadError) {
    return renderDesignsIndexWithError(req, res, next, {
      user,
      statusCode: 400,
      designError: req.uploadError,
      fieldErrors: { designFile: req.uploadError },
      formValues: { projectId, designNotes },
    });
  }

  try {
    const created = await designService.submitDesign({
      userId: user.userId,
      role: user.role,
      projectId,
      designNotes,
      file: req.file,
    });

    if (wantsJson(req)) {
      return res.status(201).json({ design: created });
    }
    setFlash(req, `Design v${created.versionNumber} submitted for Owner review.`);
    return res.redirect(`/designs/${created.designId}`);
  } catch (err) {
    return handleMutationError(req, res, next, err, (designErr) =>
      renderDesignsIndexWithError(req, res, next, {
        user,
        statusCode: designErr.statusCode,
        designError: designErr.message,
        fieldErrors: designErr.fieldErrors,
        formValues: { projectId, designNotes },
      })
    );
  }
}

/**
 * POST /designs/:designId/approve
 * OWNER only.
 */
async function postApproveDesign(req, res, next) {
  const user = requireAuthorizedUser(req, res, new Set(['OWNER']));
  if (!user) return;

  const designId = parsePositiveInteger(req.params?.designId);
  if (!designId) {
    if (wantsJson(req)) {
      return res.status(400).json({ error: 'Invalid design identifier' });
    }
    const err = new Error('Invalid design identifier');
    err.statusCode = 400;
    return next(err);
  }

  try {
    const result = await designService.approveDesign({
      userId: user.userId,
      role: user.role,
      designId,
    });

    if (wantsJson(req)) {
      return res.json({ design: result });
    }
    const stageMsg = result.stageAdvanced ? ' Project advanced to Budget & Quotation.' : '';
    setFlash(req, `Design v${result.versionNumber} approved.${stageMsg}`);
    return res.redirect(`/designs/${designId}`);
  } catch (err) {
    return handleMutationError(req, res, next, err, (designErr) =>
      renderDesignDetailWithError(req, res, next, {
        designId,
        user,
        statusCode: designErr.statusCode,
        designError: designErr.message,
        fieldErrors: designErr.fieldErrors,
      })
    );
  }
}

/**
 * POST /designs/:designId/request-revision
 * OWNER only.
 */
async function postRequestDesignRevision(req, res, next) {
  const user = requireAuthorizedUser(req, res, new Set(['OWNER']));
  if (!user) return;

  const designId = parsePositiveInteger(req.params?.designId);
  if (!designId) {
    if (wantsJson(req)) {
      return res.status(400).json({ error: 'Invalid design identifier' });
    }
    const err = new Error('Invalid design identifier');
    err.statusCode = 400;
    return next(err);
  }

  const { revisionReason } = req.body || {};

  try {
    const result = await designService.requestDesignRevision({
      userId: user.userId,
      role: user.role,
      designId,
      revisionReason,
    });

    if (wantsJson(req)) {
      return res.json({ design: result });
    }
    setFlash(req, `Design v${result.versionNumber} returned for revision.`);
    return res.redirect(`/designs/${designId}`);
  } catch (err) {
    return handleMutationError(req, res, next, err, (designErr) =>
      renderDesignDetailWithError(req, res, next, {
        designId,
        user,
        statusCode: designErr.statusCode,
        designError: designErr.message,
        fieldErrors: designErr.fieldErrors,
        formValues: { revisionReason },
      })
    );
  }
}

/**
 * GET /designs/:designId/file
 * Authenticated & project-authorized file preview/download.
 */
async function getDesignFile(req, res, next) {
  try {
    const user = requireAuthorizedUser(req, res);
    if (!user) return;

    const designId = parsePositiveInteger(req.params?.designId);
    if (!designId) {
      return res.status(400).json({ error: 'Invalid design identifier' });
    }

    const fileInfo = await designService.getDesignFileForDownload({
      userId: user.userId,
      role: user.role,
      designId,
    });
    if (!fileInfo) {
      return res.status(404).json({ error: 'Design file not found.' });
    }

    try {
      await fs.promises.access(fileInfo.diskPath, fs.constants.R_OK);
    } catch (_err) {
      return res.status(404).json({ error: 'Design file not found.' });
    }

    const safeFilename = String(fileInfo.originalFilename || 'design').replace(/["\\\r\n]/g, '_');
    const forceDownload = req.query?.download === '1' || fileInfo.mimeType === 'application/postscript';
    const disposition = forceDownload ? 'attachment' : 'inline';

    res.setHeader('Content-Type', fileInfo.mimeType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Disposition', `${disposition}; filename="${safeFilename}"`);
    return res.sendFile(fileInfo.diskPath);
  } catch (err) {
    if (isDesignError(err) && err.statusCode === 403) {
      return sendForbidden(req, res);
    }
    return next(err);
  }
}

module.exports = {
  getDesigns,
  getDesignDetails,
  postSubmitDesign,
  postApproveDesign,
  postRequestDesignRevision,
  getDesignFile,
};
