'use strict';

const installationService = require('../services/installationService');
const { InstallationError, parsePositiveInteger } = installationService;
const { generateToken } = require('../middleware/csrfProtection');

const ALLOWED_ROLES = new Set(['OWNER', 'PROJECT_MANAGER']);
const OWNER_ONLY = new Set(['OWNER']);

function wantsJson(req) {
  return typeof req?.accepts === 'function' && !req.accepts('html');
}

function getAuthorizedUser(req, res, allowedRoles = ALLOWED_ROLES) {
  const user = req && req.session ? req.session.user : null;
  if (!user || typeof user !== 'object' || Array.isArray(user)) {
    res.status(401);
    if (wantsJson(req)) {
      res.json({ error: 'Unauthorized' });
    } else {
      res.redirect('/login');
    }
    return null;
  }
  if (!allowedRoles.has(user.role)) {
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
    req.session.installationFlash = message;
  }
}

function consumeFlash(req) {
  if (req && req.session && req.session.installationFlash) {
    const msg = req.session.installationFlash;
    delete req.session.installationFlash;
    return msg;
  }
  return null;
}

function isInstallationError(err) {
  return Boolean(err && (err instanceof InstallationError || err.name === 'InstallationError'));
}

async function renderIndexWithError(req, res, next, { user, statusCode, installationError, fieldErrors, formValues }) {
  try {
    const [data, eligibleProjects] = await Promise.all([
      installationService.listInstallations({
        userId: user.userId,
        role: user.role,
        page: 1,
        pageSize: 15,
      }),
      installationService.listEligibleProjectsForInstallation({
        userId: user.userId,
        role: user.role,
      }),
    ]);

    return res.status(statusCode).render('installations/index', {
      user,
      csrfToken: generateToken(req),
      data,
      eligibleProjects,
      installationError,
      fieldErrors: fieldErrors || {},
      formValues: formValues || {},
      flashMessage: null,
    });
  } catch (err) {
    return next(err);
  }
}

function handleMutationError(req, res, next, err, user, formValues = {}) {
  if (isInstallationError(err) && err.statusCode >= 400 && err.statusCode < 500) {
    if (wantsJson(req)) {
      return res.status(err.statusCode).json({
        error: err.message,
        fieldErrors: err.fieldErrors || {},
      });
    }
    return renderIndexWithError(req, res, next, {
      user,
      statusCode: err.statusCode,
      installationError: err.message,
      fieldErrors: err.fieldErrors,
      formValues,
    });
  }
  return next(err);
}

async function getInstallations(req, res, next) {
  try {
    const user = getAuthorizedUser(req, res);
    if (!user) return;

    const { search, status, page } = req.query || {};

    const [data, eligibleProjects] = await Promise.all([
      installationService.listInstallations({
        userId: user.userId,
        role: user.role,
        search: typeof search === 'string' ? search : '',
        status: typeof status === 'string' ? status : '',
        page: parsePositiveInteger(page) || 1,
        pageSize: 15,
      }),
      installationService.listEligibleProjectsForInstallation({
        userId: user.userId,
        role: user.role,
      }),
    ]);

    if (wantsJson(req)) {
      return res.json({ ...data, eligibleProjects });
    }

    return res.render('installations/index', {
      user,
      csrfToken: generateToken(req),
      data,
      eligibleProjects,
      installationError: null,
      fieldErrors: {},
      formValues: {},
      flashMessage: consumeFlash(req),
    });
  } catch (err) {
    return next(err);
  }
}

async function postCreateInstallation(req, res, next) {
  const user = getAuthorizedUser(req, res);
  if (!user) return;
  const body = req.body || {};

  try {
    const created = await installationService.scheduleInstallation({
      userId: user.userId,
      role: user.role,
      projectId: body.projectId,
      installationDate: body.installationDate,
      teamDetails: body.teamDetails,
      notes: body.notes,
    });

    if (wantsJson(req)) {
      return res.status(201).json({ installation: created });
    }

    setFlash(req, `Installation scheduled for ${created.projectCode}.`);
    return res.redirect('/installations');
  } catch (err) {
    return handleMutationError(req, res, next, err, user, body);
  }
}

async function postUpdateInstallation(req, res, next) {
  const user = getAuthorizedUser(req, res);
  if (!user) return;
  const body = req.body || {};

  try {
    const updated = await installationService.updateInstallation({
      userId: user.userId,
      role: user.role,
      installationId: req.params.installationId,
      installationDate: body.installationDate,
      teamDetails: body.teamDetails,
      notes: body.notes,
    });

    if (wantsJson(req)) {
      return res.json({ installation: updated });
    }

    setFlash(req, `Installation #${updated.installationId} updated for ${updated.projectCode}.`);
    return res.redirect('/installations');
  } catch (err) {
    return handleMutationError(req, res, next, err, user, body);
  }
}

async function postCompleteInstallation(req, res, next) {
  const user = getAuthorizedUser(req, res);
  if (!user) return;
  const body = req.body || {};

  try {
    const updated = await installationService.markInstallationCompleted({
      userId: user.userId,
      role: user.role,
      installationId: req.params.installationId,
      notes: body.notes,
    });

    if (wantsJson(req)) {
      return res.json({ installation: updated });
    }

    setFlash(req, `Installation #${updated.installationId} marked COMPLETED for ${updated.projectCode}.`);
    return res.redirect('/installations');
  } catch (err) {
    return handleMutationError(req, res, next, err, user, body);
  }
}

async function postCancelInstallation(req, res, next) {
  const user = getAuthorizedUser(req, res);
  if (!user) return;
  const body = req.body || {};

  try {
    const updated = await installationService.cancelInstallation({
      userId: user.userId,
      role: user.role,
      installationId: req.params.installationId,
      cancellationReason: body.cancellationReason,
    });

    if (wantsJson(req)) {
      return res.json({ installation: updated });
    }

    setFlash(req, `Installation #${updated.installationId} cancelled for ${updated.projectCode}.`);
    return res.redirect('/installations');
  } catch (err) {
    return handleMutationError(req, res, next, err, user, body);
  }
}

async function postVerifyInstallation(req, res, next) {
  const user = getAuthorizedUser(req, res, OWNER_ONLY);
  if (!user) return;

  try {
    const updated = await installationService.verifyInstallation({
      userId: user.userId,
      role: user.role,
      installationId: req.params.installationId,
    });

    if (wantsJson(req)) {
      return res.json({ installation: updated });
    }

    setFlash(req, `Installation #${updated.installationId} verified by Owner for ${updated.projectCode}.`);
    return res.redirect('/installations');
  } catch (err) {
    return handleMutationError(req, res, next, err, user);
  }
}

module.exports = {
  getInstallations,
  postCreateInstallation,
  postUpdateInstallation,
  postCompleteInstallation,
  postCancelInstallation,
  postVerifyInstallation,
};
