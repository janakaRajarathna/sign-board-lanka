'use strict';

const productionApprovalService = require('../services/productionApprovalService');
const financeQueryService = require('../services/financeQueryService');
const { FinanceError } = require('../services/financeFoundationService');
const { parsePositiveBigIntParam } = financeQueryService;
const { generateToken } = require('../middleware/csrfProtection');

const ALL_SYSTEM_ROLES = new Set(['OWNER', 'PROJECT_MANAGER', 'ACCOUNTS']);

function wantsJson(req) {
  return typeof req?.accepts === 'function' && !req.accepts('html');
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sendUnauthenticated(req, res) {
  res.status(401);
  if (wantsJson(req)) {
    res.json({ error: 'Unauthorized' });
    return null;
  }
  res.type('html').send('Unauthorized');
  return null;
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

function requireOwnerUser(req, res) {
  const user = req && req.session ? req.session.user : null;
  if (
    !user ||
    typeof user !== 'object' ||
    Array.isArray(user) ||
    !parsePositiveBigIntParam(user.userId) ||
    typeof user.role !== 'string' ||
    !ALL_SYSTEM_ROLES.has(user.role)
  ) {
    return sendUnauthenticated(req, res);
  }
  if (user.role !== 'OWNER') {
    return sendForbidden(req, res);
  }
  return user;
}

function setFlash(req, message) {
  if (req && req.session) {
    req.session.productionApprovalFlash = message;
  }
}

function consumeFlash(req) {
  if (req && req.session && req.session.productionApprovalFlash) {
    const msg = req.session.productionApprovalFlash;
    delete req.session.productionApprovalFlash;
    return msg;
  }
  return null;
}

function isFinanceError(err) {
  return Boolean(err && (err.name === 'FinanceError' || err instanceof FinanceError));
}

async function getProductionApprovals(req, res, next) {
  try {
    const user = requireOwnerUser(req, res);
    if (!user) return;

    const candidates = await financeQueryService.listProductionApprovalCandidates({
      userId: user.userId,
      userRole: user.role,
    });

    if (wantsJson(req)) {
      return res.json({ candidates });
    }

    return res.render('production-approvals/index', {
      user,
      csrfToken: generateToken(req),
      candidates,
      approvalError: null,
      fieldErrors: {},
      formValues: {},
      errorProjectId: null,
      flashMessage: consumeFlash(req),
    });
  } catch (err) {
    if (isFinanceError(err) && err.statusCode >= 400 && err.statusCode < 500) {
      if (err.statusCode === 401) return sendUnauthenticated(req, res);
      if (err.statusCode === 403) return sendForbidden(req, res);
      if (wantsJson(req)) {
        return res.status(err.statusCode).json({ error: err.message, fieldErrors: err.fieldErrors || {} });
      }
    }
    return next(err);
  }
}

async function postCreateProductionApproval(req, res, next) {
  const user = requireOwnerUser(req, res);
  if (!user) return;

  const projectId = parsePositiveBigIntParam(req.params?.projectId);
  if (!projectId) {
    const message = 'Please select a valid project.';
    if (wantsJson(req)) {
      return res.status(400).json({ error: message, fieldErrors: { projectId: message } });
    }
    try {
      const candidates = await financeQueryService.listProductionApprovalCandidates({
        userId: user.userId,
        userRole: user.role,
      });
      return res.status(400).render('production-approvals/index', {
        user,
        csrfToken: generateToken(req),
        candidates,
        approvalError: message,
        fieldErrors: { projectId: message },
        formValues: req.body || {},
        errorProjectId: null,
        flashMessage: null,
      });
    } catch (_secondaryErr) {
      return res.status(400).type('html').send(escapeHtml(message));
    }
  }

  const body = req.body || {};

  try {
    const approval = await productionApprovalService.createProductionApproval({
      userId: user.userId,
      userRole: user.role,
      projectId,
      reason: body.reason,
    });

    if (wantsJson(req)) {
      return res.status(201).json({ approval });
    }

    setFlash(
      req,
      `Special production approval granted for project #${approval.projectId}. Note: this authorizes production start only and does not record, waive, or reduce any payment.`
    );
    return res.redirect('/production-approvals');
  } catch (err) {
    if (isFinanceError(err) && err.statusCode >= 400 && err.statusCode < 500) {
      if (err.statusCode === 401) {
        return sendUnauthenticated(req, res);
      }
      if (err.statusCode === 403) {
        return sendForbidden(req, res);
      }
      if (wantsJson(req)) {
        return res.status(err.statusCode).json({
          error: err.message,
          fieldErrors: err.fieldErrors || {},
        });
      }
      try {
        const candidates = await financeQueryService.listProductionApprovalCandidates({
          userId: user.userId,
          userRole: user.role,
        });
        return res.status(err.statusCode).render('production-approvals/index', {
          user,
          csrfToken: generateToken(req),
          candidates,
          approvalError: err.message,
          fieldErrors: err.fieldErrors || {},
          formValues: body,
          errorProjectId: projectId,
          flashMessage: null,
        });
      } catch (_secondaryErr) {
        // Preserve the original FinanceError status and message if secondary query/render fails
        return res.status(err.statusCode).type('html').send(escapeHtml(err.message));
      }
    }
    return next(err);
  }
}

module.exports = {
  getProductionApprovals,
  postCreateProductionApproval,
};
