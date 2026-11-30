'use strict';

const fs = require('fs');
const siteVisitService = require('../services/siteVisitService');
const siteVisitValidator = require('../validators/siteVisitValidator');
const projectService = require('../services/projectService');
const { generateToken } = require('../middleware/csrfProtection');

function requireSessionUser(req, res) {
  const user = req && req.session ? req.session.user : null;
  if (!user || typeof user !== 'object' || Array.isArray(user)) {
    res.status(403);
    if (typeof req?.accepts === 'function' && !req.accepts('html')) {
      res.json({ error: 'Forbidden' });
      return null;
    }
    res.type('html').send('Forbidden');
    return null;
  }
  return user;
}

function wantsJson(req) {
  return typeof req?.accepts === 'function' && !req.accepts('html');
}

const VALID_LIST_STATUSES = new Set(['SCHEDULED', 'COMPLETED', 'CANCELLED', '']);

/**
 * GET /site-visits
 * Standalone Site Visits listing page (OWNER: all projects; PROJECT_MANAGER: active assigned only).
 */
async function getSiteVisitsPage(req, res, next) {
  try {
    const user = requireSessionUser(req, res);
    if (!user) return;

    if (user.role !== 'OWNER' && user.role !== 'PROJECT_MANAGER') {
      res.status(403);
      if (wantsJson(req)) {
        return res.json({ error: 'Forbidden' });
      }
      return res.type('html').send('Forbidden');
    }

    const { search, status, page } = req.query || {};
    const rawStatus = typeof status === 'string' ? status.trim() : '';
    const cleanStatus = VALID_LIST_STATUSES.has(rawStatus) ? rawStatus : '';

    const data = await siteVisitService.listSiteVisits({
      userId: user.userId,
      role: user.role,
      search: typeof search === 'string' ? search : '',
      status: cleanStatus,
      page,
      pageSize: 10,
    });

    if (wantsJson(req)) {
      return res.json(data);
    }

    const csrfToken = generateToken(req);
    return res.render('site-visits/index', {
      user,
      csrfToken,
      data,
    });
  } catch (err) {
    return next(err);
  }
}

async function renderProjectDetailWithError(req, res, next, { projectId, user, statusCode, siteVisitError }) {
  const [p, siteVisits] = await Promise.all([
    projectService.getProjectDetails(projectId),
    siteVisitService.listProjectSiteVisits(projectId),
  ]);
  if (!p) {
    const err = new Error('Project not found');
    err.statusCode = 404;
    return next(err);
  }
  const csrfToken = generateToken(req);
  return res.status(statusCode).render('projects/detail', {
    user,
    csrfToken,
    p,
    siteVisits,
    siteVisitError,
  });
}

async function listSiteVisits(req, res, next) {
  try {
    const user = requireSessionUser(req, res);
    if (!user) return;

    const projectId = req.authorizedProjectId;
    const visits = await siteVisitService.listProjectSiteVisits(projectId);
    if (wantsJson(req)) {
      return res.json({ projectId, visits });
    }
    return res.redirect(`/projects/${projectId}#site-visits`);
  } catch (err) {
    return next(err);
  }
}

async function getSiteVisitDetails(req, res, next) {
  try {
    const user = requireSessionUser(req, res);
    if (!user) return;

    const projectId = req.authorizedProjectId;
    const visitId = siteVisitValidator.parsePositiveInteger(req.params.visitId);
    if (!visitId) {
      if (wantsJson(req)) {
        return res.status(400).json({ error: 'Invalid site visit identifier.' });
      }
      return res.redirect(`/projects/${projectId}#site-visits`);
    }

    const visit = await siteVisitService.getSiteVisitDetails(projectId, visitId);
    if (!visit) {
      if (wantsJson(req)) {
        return res.status(404).json({ error: 'Site visit not found.' });
      }
      const err = new Error('Site visit not found');
      err.statusCode = 404;
      return next(err);
    }

    if (wantsJson(req)) {
      return res.json({ visit });
    }
    return res.redirect(`/projects/${projectId}#site-visit-${visitId}`);
  } catch (err) {
    return next(err);
  }
}

async function postCreateSiteVisit(req, res, next) {
  try {
    const user = requireSessionUser(req, res);
    if (!user) return;

    const projectId = req.authorizedProjectId;

    if (req.uploadError) {
      if (wantsJson(req)) {
        return res.status(400).json({ error: req.uploadError });
      }
      return renderProjectDetailWithError(req, res, next, {
        projectId,
        user,
        statusCode: 400,
        siteVisitError: req.uploadError,
      });
    }

    const validation = siteVisitValidator.validateSiteVisitInput(req.body, { mode: 'create' });
    if (!validation.valid) {
      const firstError = Object.values(validation.errors)[0] || 'Please check the site visit fields.';
      if (wantsJson(req)) {
        return res.status(400).json({ error: firstError, errors: validation.errors });
      }
      return renderProjectDetailWithError(req, res, next, {
        projectId,
        user,
        statusCode: 400,
        siteVisitError: firstError,
      });
    }

    try {
      const created = await siteVisitService.createSiteVisit({
        projectId,
        userId: user.userId,
        data: validation.data,
        files: req.files || [],
      });

      if (wantsJson(req)) {
        return res.status(201).json({ success: true, ...created });
      }
      return res.redirect(`/projects/${projectId}#site-visit-${created.visitId}`);
    } catch (err) {
      if (err && err.name === 'SiteVisitError') {
        const status = err.statusCode || 400;
        if (wantsJson(req)) {
          return res.status(status).json({ error: err.message, errors: err.fieldErrors || {} });
        }
        return renderProjectDetailWithError(req, res, next, {
          projectId,
          user,
          statusCode: status,
          siteVisitError: err.message,
        });
      }
      throw err;
    }
  } catch (err) {
    return next(err);
  }
}

async function postEditSiteVisit(req, res, next) {
  try {
    const user = requireSessionUser(req, res);
    if (!user) return;

    const projectId = req.authorizedProjectId;
    const visitId = siteVisitValidator.parsePositiveInteger(req.params.visitId);
    if (!visitId) {
      if (wantsJson(req)) {
        return res.status(400).json({ error: 'Invalid site visit identifier.' });
      }
      return renderProjectDetailWithError(req, res, next, {
        projectId,
        user,
        statusCode: 400,
        siteVisitError: 'Invalid site visit identifier.',
      });
    }

    if (req.uploadError) {
      if (wantsJson(req)) {
        return res.status(400).json({ error: req.uploadError });
      }
      return renderProjectDetailWithError(req, res, next, {
        projectId,
        user,
        statusCode: 400,
        siteVisitError: req.uploadError,
      });
    }

    const existing = await siteVisitService.getSiteVisitDetails(projectId, visitId);
    if (!existing) {
      if (wantsJson(req)) {
        return res.status(404).json({ error: 'Site visit not found.' });
      }
      return renderProjectDetailWithError(req, res, next, {
        projectId,
        user,
        statusCode: 404,
        siteVisitError: 'Site visit not found.',
      });
    }

    const validation = siteVisitValidator.validateSiteVisitInput(req.body, {
      mode: 'edit',
      currentStatus: existing.visitStatus,
    });
    if (!validation.valid) {
      const firstError = Object.values(validation.errors)[0] || 'Please check the site visit fields.';
      if (wantsJson(req)) {
        return res.status(400).json({ error: firstError, errors: validation.errors });
      }
      return renderProjectDetailWithError(req, res, next, {
        projectId,
        user,
        statusCode: 400,
        siteVisitError: firstError,
      });
    }

    try {
      const updated = await siteVisitService.updateSiteVisit({
        projectId,
        visitId,
        userId: user.userId,
        data: validation.data,
        files: req.files || [],
      });

      if (wantsJson(req)) {
        return res.status(200).json({ success: true, ...updated });
      }
      return res.redirect(`/projects/${projectId}#site-visit-${visitId}`);
    } catch (err) {
      if (err && err.name === 'SiteVisitError') {
        const status = err.statusCode || 400;
        if (wantsJson(req)) {
          return res.status(status).json({ error: err.message, errors: err.fieldErrors || {} });
        }
        return renderProjectDetailWithError(req, res, next, {
          projectId,
          user,
          statusCode: status,
          siteVisitError: err.message,
        });
      }
      throw err;
    }
  } catch (err) {
    return next(err);
  }
}

async function postCompleteSiteVisit(req, res, next) {
  try {
    const user = requireSessionUser(req, res);
    if (!user) return;

    const projectId = req.authorizedProjectId;
    const visitId = siteVisitValidator.parsePositiveInteger(req.params.visitId);
    if (!visitId) {
      if (wantsJson(req)) {
        return res.status(400).json({ error: 'Invalid site visit identifier.' });
      }
      return renderProjectDetailWithError(req, res, next, {
        projectId,
        user,
        statusCode: 400,
        siteVisitError: 'Invalid site visit identifier.',
      });
    }

    try {
      await siteVisitService.completeSiteVisit({
        projectId,
        visitId,
        userId: user.userId,
      });
      if (wantsJson(req)) {
        return res.status(200).json({ success: true, projectId, visitId });
      }
      return res.redirect(`/projects/${projectId}#site-visit-${visitId}`);
    } catch (err) {
      if (err && err.name === 'SiteVisitError') {
        const status = err.statusCode || 400;
        if (wantsJson(req)) {
          return res.status(status).json({ error: err.message });
        }
        return renderProjectDetailWithError(req, res, next, {
          projectId,
          user,
          statusCode: status,
          siteVisitError: err.message,
        });
      }
      throw err;
    }
  } catch (err) {
    return next(err);
  }
}

async function postCancelSiteVisit(req, res, next) {
  try {
    const user = requireSessionUser(req, res);
    if (!user) return;

    const projectId = req.authorizedProjectId;
    const visitId = siteVisitValidator.parsePositiveInteger(req.params.visitId);
    if (!visitId) {
      if (wantsJson(req)) {
        return res.status(400).json({ error: 'Invalid site visit identifier.' });
      }
      return renderProjectDetailWithError(req, res, next, {
        projectId,
        user,
        statusCode: 400,
        siteVisitError: 'Invalid site visit identifier.',
      });
    }

    const validation = siteVisitValidator.validateCancelSiteVisitInput(req.body);
    if (!validation.valid) {
      const firstError = Object.values(validation.errors)[0] || 'Cancellation reason is required.';
      if (wantsJson(req)) {
        return res.status(400).json({ error: firstError, errors: validation.errors });
      }
      return renderProjectDetailWithError(req, res, next, {
        projectId,
        user,
        statusCode: 400,
        siteVisitError: firstError,
      });
    }

    try {
      await siteVisitService.cancelSiteVisit({
        projectId,
        visitId,
        userId: user.userId,
        reason: validation.data.reason,
      });
      if (wantsJson(req)) {
        return res.status(200).json({ success: true, projectId, visitId });
      }
      return res.redirect(`/projects/${projectId}#site-visit-${visitId}`);
    } catch (err) {
      if (err && err.name === 'SiteVisitError') {
        const status = err.statusCode || 400;
        if (wantsJson(req)) {
          return res.status(status).json({ error: err.message });
        }
        return renderProjectDetailWithError(req, res, next, {
          projectId,
          user,
          statusCode: status,
          siteVisitError: err.message,
        });
      }
      throw err;
    }
  } catch (err) {
    return next(err);
  }
}

async function postUploadSiteVisitPhotos(req, res, next) {
  try {
    const user = requireSessionUser(req, res);
    if (!user) return;

    const projectId = req.authorizedProjectId;
    const visitId = siteVisitValidator.parsePositiveInteger(req.params.visitId);
    if (!visitId) {
      if (wantsJson(req)) {
        return res.status(400).json({ error: 'Invalid site visit identifier.' });
      }
      return renderProjectDetailWithError(req, res, next, {
        projectId,
        user,
        statusCode: 400,
        siteVisitError: 'Invalid site visit identifier.',
      });
    }

    if (req.uploadError) {
      if (wantsJson(req)) {
        return res.status(400).json({ error: req.uploadError });
      }
      return renderProjectDetailWithError(req, res, next, {
        projectId,
        user,
        statusCode: 400,
        siteVisitError: req.uploadError,
      });
    }

    try {
      const result = await siteVisitService.uploadSiteVisitPhotos({
        projectId,
        visitId,
        userId: user.userId,
        files: req.files || [],
      });
      if (wantsJson(req)) {
        return res.status(201).json({ success: true, ...result });
      }
      return res.redirect(`/projects/${projectId}#site-visit-${visitId}`);
    } catch (err) {
      if (err && err.name === 'SiteVisitError') {
        const status = err.statusCode || 400;
        if (wantsJson(req)) {
          return res.status(status).json({ error: err.message });
        }
        return renderProjectDetailWithError(req, res, next, {
          projectId,
          user,
          statusCode: status,
          siteVisitError: err.message,
        });
      }
      throw err;
    }
  } catch (err) {
    return next(err);
  }
}

async function postRemoveSiteVisitPhoto(req, res, next) {
  try {
    const user = requireSessionUser(req, res);
    if (!user) return;

    const projectId = req.authorizedProjectId;
    const visitId = siteVisitValidator.parsePositiveInteger(req.params.visitId);
    const photoId = siteVisitValidator.parsePositiveInteger(req.params.photoId);
    if (!visitId || !photoId) {
      if (wantsJson(req)) {
        return res.status(400).json({ error: 'Invalid site visit or photo identifier.' });
      }
      return renderProjectDetailWithError(req, res, next, {
        projectId,
        user,
        statusCode: 400,
        siteVisitError: 'Invalid site visit or photo identifier.',
      });
    }

    try {
      await siteVisitService.removeSiteVisitPhoto({
        projectId,
        visitId,
        photoId,
        userId: user.userId,
      });
      if (wantsJson(req)) {
        return res.status(200).json({ success: true, projectId, visitId, photoId });
      }
      return res.redirect(`/projects/${projectId}#site-visit-${visitId}`);
    } catch (err) {
      if (err && err.name === 'SiteVisitError') {
        const status = err.statusCode || 400;
        if (wantsJson(req)) {
          return res.status(status).json({ error: err.message });
        }
        return renderProjectDetailWithError(req, res, next, {
          projectId,
          user,
          statusCode: status,
          siteVisitError: err.message,
        });
      }
      throw err;
    }
  } catch (err) {
    return next(err);
  }
}

async function getSiteVisitPhoto(req, res, next) {
  try {
    const user = requireSessionUser(req, res);
    if (!user) return;

    const projectId = req.authorizedProjectId;
    const visitId = siteVisitValidator.parsePositiveInteger(req.params.visitId);
    const photoId = siteVisitValidator.parsePositiveInteger(req.params.photoId);
    if (!visitId || !photoId) {
      return res.status(400).json({ error: 'Invalid site visit or photo identifier.' });
    }

    const photo = await siteVisitService.getSiteVisitPhotoForDownload({
      projectId,
      visitId,
      photoId,
    });
    if (!photo) {
      return res.status(404).json({ error: 'Photo not found.' });
    }

    try {
      await fs.promises.access(photo.diskPath, fs.constants.R_OK);
    } catch (_err) {
      return res.status(404).json({ error: 'Photo file not found.' });
    }

    const safeFilename = String(photo.originalFilename || 'photo').replace(/["\\\r\n]/g, '_');
    res.setHeader('Content-Type', photo.mimeType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Disposition', `inline; filename="${safeFilename}"`);
    return res.sendFile(photo.diskPath);
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getSiteVisitsPage,
  listSiteVisits,
  getSiteVisitDetails,
  postCreateSiteVisit,
  postEditSiteVisit,
  postCompleteSiteVisit,
  postCancelSiteVisit,
  postUploadSiteVisitPhotos,
  postRemoveSiteVisitPhoto,
  getSiteVisitPhoto,
};
