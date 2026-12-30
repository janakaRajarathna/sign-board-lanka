'use strict';

const feedbackService = require('../services/feedbackService');
const { FeedbackError, parsePositiveInteger } = feedbackService;
const { generateToken } = require('../middleware/csrfProtection');

const ALLOWED_ROLES = new Set(['OWNER', 'PROJECT_MANAGER']);

function wantsJson(req) {
  return typeof req?.accepts === 'function' && !req.accepts('html');
}

function getAuthorizedUser(req, res) {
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
  if (!ALLOWED_ROLES.has(user.role)) {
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
    req.session.feedbackFlash = message;
  }
}

function consumeFlash(req) {
  if (req && req.session && req.session.feedbackFlash) {
    const msg = req.session.feedbackFlash;
    delete req.session.feedbackFlash;
    return msg;
  }
  return null;
}

async function renderIndexWithError(req, res, next, { user, statusCode, feedbackError, fieldErrors, formValues }) {
  try {
    const [data, eligibleProjects] = await Promise.all([
      feedbackService.listFeedback({
        userId: user.userId,
        role: user.role,
        page: 1,
        pageSize: 15,
      }),
      feedbackService.listEligibleProjectsForFeedback({
        userId: user.userId,
        role: user.role,
      }),
    ]);

    return res.status(statusCode).render('feedback/index', {
      user,
      csrfToken: generateToken(req),
      data,
      eligibleProjects,
      feedbackError,
      fieldErrors: fieldErrors || {},
      formValues: formValues || {},
      flashMessage: null,
    });
  } catch (err) {
    return next(err);
  }
}

async function getFeedback(req, res, next) {
  try {
    const user = getAuthorizedUser(req, res);
    if (!user) return;

    const { search, rating, page } = req.query || {};

    const [data, eligibleProjects] = await Promise.all([
      feedbackService.listFeedback({
        userId: user.userId,
        role: user.role,
        search: typeof search === 'string' ? search : '',
        rating: typeof rating === 'string' ? rating : '',
        page: parsePositiveInteger(page) || 1,
        pageSize: 15,
      }),
      feedbackService.listEligibleProjectsForFeedback({
        userId: user.userId,
        role: user.role,
      }),
    ]);

    if (wantsJson(req)) {
      return res.json({ ...data, eligibleProjects });
    }

    return res.render('feedback/index', {
      user,
      csrfToken: generateToken(req),
      data,
      eligibleProjects,
      feedbackError: null,
      fieldErrors: {},
      formValues: {},
      flashMessage: consumeFlash(req),
    });
  } catch (err) {
    return next(err);
  }
}

async function postCreateFeedback(req, res, next) {
  const user = getAuthorizedUser(req, res);
  if (!user) return;

  const body = req.body || {};

  try {
    const created = await feedbackService.recordFeedback({
      userId: user.userId,
      role: user.role,
      projectId: body.projectId,
      rating: body.rating,
      comments: body.comments,
    });

    if (wantsJson(req)) {
      return res.status(201).json({ feedback: created });
    }

    setFlash(req, `Customer feedback (${created.rating}/5) recorded for ${created.projectCode}.`);
    return res.redirect('/feedback');
  } catch (err) {
    if (err instanceof FeedbackError || (err && err.name === 'FeedbackError')) {
      const status = err.statusCode || 400;
      if (wantsJson(req)) {
        return res.status(status).json({ error: err.message, fieldErrors: err.fieldErrors || {} });
      }
      return renderIndexWithError(req, res, next, {
        user,
        statusCode: status,
        feedbackError: err.message,
        fieldErrors: err.fieldErrors,
        formValues: body,
      });
    }
    return next(err);
  }
}

module.exports = {
  getFeedback,
  postCreateFeedback,
};
