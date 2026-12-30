'use strict';

const qualityCheckService = require('../services/qualityCheckService');
const { QualityCheckError, parsePositiveInteger } = qualityCheckService;
const { generateToken } = require('../middleware/csrfProtection');

const ALLOWED_ROLES = new Set(['OWNER', 'PROJECT_MANAGER']);

function wantsJson(req) {
  return typeof req?.accepts === 'function' && !req.accepts('html');
}

function getAuthorizedUser(req, res) {
  const user = req && req.session ? req.session.user : null;
  if (!user || typeof user !== 'object' || Array.isArray(user) || !ALLOWED_ROLES.has(user.role)) {
    res.status(403);
    if (wantsJson(req)) {
      res.json({ error: 'Forbidden' });
    } else {
      res.type('html').send('Forbidden');
    }
    return null;
  }
  return user;
}

function setFlash(req, message) {
  if (req && req.session) {
    req.session.qualityCheckFlash = message;
  }
}

function consumeFlash(req) {
  if (req && req.session && req.session.qualityCheckFlash) {
    const msg = req.session.qualityCheckFlash;
    delete req.session.qualityCheckFlash;
    return msg;
  }
  return null;
}

async function renderIndexWithError(req, res, next, { user, statusCode, qcError, fieldErrors, formValues }) {
  try {
    const [data, eligibleProjects] = await Promise.all([
      qualityCheckService.listQualityChecks({
        userId: user.userId,
        role: user.role,
        page: 1,
        pageSize: 15,
      }),
      qualityCheckService.listEligibleProjectsForQc({
        userId: user.userId,
        role: user.role,
      }),
    ]);

    return res.status(statusCode).render('quality-checks/index', {
      user,
      csrfToken: generateToken(req),
      data,
      eligibleProjects,
      qcError,
      fieldErrors: fieldErrors || {},
      formValues: formValues || {},
      flashMessage: null,
    });
  } catch (err) {
    return next(err);
  }
}

async function getQualityChecks(req, res, next) {
  try {
    const user = getAuthorizedUser(req, res);
    if (!user) return;

    const { search, result, page, projectId } = req.query || {};
    const preselectedProjectId = parsePositiveInteger(projectId);

    const [data, eligibleProjects] = await Promise.all([
      qualityCheckService.listQualityChecks({
        userId: user.userId,
        role: user.role,
        search: typeof search === 'string' ? search : '',
        result: typeof result === 'string' ? result : '',
        page: parsePositiveInteger(page) || 1,
        pageSize: 15,
      }),
      qualityCheckService.listEligibleProjectsForQc({
        userId: user.userId,
        role: user.role,
      }),
    ]);

    if (wantsJson(req)) {
      return res.json({ ...data, eligibleProjects });
    }

    return res.render('quality-checks/index', {
      user,
      csrfToken: generateToken(req),
      data,
      eligibleProjects,
      qcError: null,
      fieldErrors: {},
      formValues: preselectedProjectId ? { projectId: String(preselectedProjectId) } : {},
      flashMessage: consumeFlash(req),
    });
  } catch (err) {
    return next(err);
  }
}

async function postCreateQualityCheck(req, res, next) {
  const user = getAuthorizedUser(req, res);
  if (!user) return;

  const body = req.body || {};

  try {
    const created = await qualityCheckService.recordQualityCheck({
      userId: user.userId,
      role: user.role,
      projectId: body.projectId,
      result: body.result,
      remarks: body.remarks,
      checklist: body.checklist,
    });

    if (wantsJson(req)) {
      return res.status(201).json({ qualityCheck: created });
    }

    setFlash(req, `Quality check recorded as ${created.result} for ${created.projectCode}.`);
    return res.redirect('/quality-checks');
  } catch (err) {
    if (err instanceof QualityCheckError || (err && err.name === 'QualityCheckError')) {
      const status = err.statusCode || 400;
      if (wantsJson(req)) {
        return res.status(status).json({ error: err.message, fieldErrors: err.fieldErrors || {} });
      }
      return renderIndexWithError(req, res, next, {
        user,
        statusCode: status,
        qcError: err.message,
        fieldErrors: err.fieldErrors,
        formValues: body,
      });
    }
    return next(err);
  }
}

module.exports = {
  getQualityChecks,
  postCreateQualityCheck,
};
