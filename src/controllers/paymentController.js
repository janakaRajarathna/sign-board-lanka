'use strict';

const crypto = require('crypto');

const paymentService = require('../services/paymentService');
const paymentReversalService = require('../services/paymentReversalService');
const financeQueryService = require('../services/financeQueryService');
const { FinanceError } = require('../services/financeFoundationService');
const { parseUuidV4 } = require('../validators/paymentValidator');
const { parsePositiveBigIntParam } = financeQueryService;
const { generateToken } = require('../middleware/csrfProtection');

const ALL_SYSTEM_ROLES = new Set(['OWNER', 'PROJECT_MANAGER', 'ACCOUNTS']);
const ALLOWED_ROLES = new Set(['OWNER', 'ACCOUNTS']);
const OWNER_ONLY_ROLES = new Set(['OWNER']);
const VALID_PAYMENT_TYPES = new Set(['ADVANCE', 'FINAL', '']);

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

function requireAuthorizedUser(req, res, allowedRoles = ALLOWED_ROLES) {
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
  if (!allowedRoles.has(user.role)) {
    return sendForbidden(req, res);
  }
  return user;
}

function setFlash(req, message) {
  if (req && req.session) {
    req.session.paymentFlash = message;
  }
}

function consumeFlash(req) {
  if (req && req.session && req.session.paymentFlash) {
    const msg = req.session.paymentFlash;
    delete req.session.paymentFlash;
    return msg;
  }
  return null;
}

function isFinanceError(err) {
  return Boolean(err && (err.name === 'FinanceError' || err instanceof FinanceError));
}

function handleFinanceError(req, res, next, err, fallbackRenderer) {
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
        code: err.code || null,
      });
    }
    return fallbackRenderer(err);
  }
  return next(err);
}

async function renderIndexWithError(req, res, _next, { user, statusCode, paymentError, fieldErrors, formValues }) {
  try {
    const [data, eligibleProjects] = await Promise.all([
      financeQueryService.listPayments({
        userId: user.userId,
        userRole: user.role,
        page: 1,
        pageSize: 15,
      }),
      financeQueryService.listEligibleProjectsForPayment({
        userId: user.userId,
        userRole: user.role,
      }),
    ]);

    // Preserve a valid submitted UUID v4 key for safe retry; never silently replace an invalid key
    const validSubmittedKey = parseUuidV4(formValues?.idempotencyKey);
    const preservedKey = validSubmittedKey || '';

    return res.status(statusCode).render('payments/index', {
      user,
      csrfToken: generateToken(req),
      data,
      eligibleProjects,
      idempotencyKey: preservedKey,
      paymentError,
      fieldErrors: fieldErrors || {},
      formValues: formValues || {},
      flashMessage: null,
    });
  } catch (_secondaryErr) {
    return res.status(statusCode).type('html').send(escapeHtml(paymentError));
  }
}

async function renderDetailWithError(req, res, _next, { paymentId, user, statusCode, reversalError, fieldErrors, formValues }) {
  try {
    const payment = await financeQueryService.getPaymentDetails({
      userId: user.userId,
      userRole: user.role,
      paymentId,
    });
    if (!payment) {
      if (wantsJson(req)) return res.status(404).json({ error: 'Payment not found' });
      return res.status(404).type('html').send('Payment not found');
    }
    return res.status(statusCode).render('payments/detail', {
      user,
      csrfToken: generateToken(req),
      payment,
      reversalError,
      fieldErrors: fieldErrors || {},
      formValues: formValues || {},
      flashMessage: null,
    });
  } catch (_secondaryErr) {
    return res.status(statusCode).type('html').send(escapeHtml(reversalError));
  }
}

async function getPayments(req, res, next) {
  try {
    const user = requireAuthorizedUser(req, res);
    if (!user) return;

    const { search, paymentType, page, projectId } = req.query || {};
    const rawType = typeof paymentType === 'string' ? paymentType.trim().toUpperCase() : '';
    const cleanType = VALID_PAYMENT_TYPES.has(rawType) ? rawType : '';
    const preselectedProjectId = parsePositiveBigIntParam(projectId);

    const [data, eligibleProjects] = await Promise.all([
      financeQueryService.listPayments({
        userId: user.userId,
        userRole: user.role,
        search: typeof search === 'string' ? search : '',
        paymentType: cleanType,
        page: page || 1,
        pageSize: 15,
      }),
      financeQueryService.listEligibleProjectsForPayment({
        userId: user.userId,
        userRole: user.role,
      }),
    ]);

    const idempotencyKey = crypto.randomUUID();

    if (wantsJson(req)) {
      return res.json({ data, eligibleProjects, idempotencyKey });
    }

    const formValues = {};
    if (preselectedProjectId) {
      formValues.projectId = String(preselectedProjectId);
    }
    if (cleanType === 'ADVANCE' || cleanType === 'FINAL') {
      formValues.paymentType = cleanType;
    }

    return res.render('payments/index', {
      user,
      csrfToken: generateToken(req),
      data,
      eligibleProjects,
      idempotencyKey,
      paymentError: null,
      fieldErrors: {},
      formValues,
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

async function postCreatePayment(req, res, next) {
  const user = requireAuthorizedUser(req, res);
  if (!user) return;

  const body = req.body || {};

  try {
    const created = await paymentService.createPayment({
      userId: user.userId,
      userRole: user.role,
      projectId: body.projectId,
      paymentType: body.paymentType,
      amount: body.amount,
      paymentMethod: body.paymentMethod,
      paymentDate: body.paymentDate,
      referenceNumber: body.referenceNumber,
      notes: body.notes,
      idempotencyKey: body.idempotencyKey,
    });

    if (wantsJson(req)) {
      return res.status(created.idempotentReplay ? 200 : 201).json({ payment: created });
    }

    const msg = created.idempotentReplay
      ? `Payment ${created.paymentNumber} was already recorded for this submission (idempotent replay).`
      : `Payment ${created.paymentNumber} (${created.currencyCode} ${created.amount}) recorded.`;
    setFlash(req, msg);
    return res.redirect(`/payments/${created.paymentId}`);
  } catch (err) {
    return handleFinanceError(req, res, next, err, (fErr) =>
      renderIndexWithError(req, res, next, {
        user,
        statusCode: fErr.statusCode,
        paymentError: fErr.message,
        fieldErrors: fErr.fieldErrors,
        formValues: body,
      })
    );
  }
}

async function getPaymentDetails(req, res, next) {
  try {
    const user = requireAuthorizedUser(req, res);
    if (!user) return;

    const paymentId = parsePositiveBigIntParam(req.params?.paymentId);
    if (!paymentId) {
      if (wantsJson(req)) return res.status(400).json({ error: 'Invalid payment ID' });
      const err = new Error('Invalid payment ID');
      err.statusCode = 400;
      return next(err);
    }

    const payment = await financeQueryService.getPaymentDetails({
      userId: user.userId,
      userRole: user.role,
      paymentId,
    });

    if (!payment) {
      if (wantsJson(req)) return res.status(404).json({ error: 'Payment not found' });
      const err = new Error('Payment not found');
      err.statusCode = 404;
      return next(err);
    }

    if (wantsJson(req)) {
      return res.json({ payment });
    }

    return res.render('payments/detail', {
      user,
      csrfToken: generateToken(req),
      payment,
      reversalError: null,
      fieldErrors: {},
      formValues: {},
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

async function postRequestReversal(req, res, next) {
  const user = requireAuthorizedUser(req, res, ALLOWED_ROLES);
  if (!user) return;

  const paymentId = parsePositiveBigIntParam(req.params?.paymentId);
  if (!paymentId) {
    if (wantsJson(req)) return res.status(400).json({ error: 'Invalid payment ID' });
    const err = new Error('Invalid payment ID');
    err.statusCode = 400;
    return next(err);
  }

  const body = req.body || {};

  try {
    const payment = await financeQueryService.getPaymentDetails({
      userId: user.userId,
      userRole: user.role,
      paymentId,
    });
    if (!payment) {
      throw new FinanceError('Payment not found.', { statusCode: 404 });
    }

    // Transactional locking and duplicate PENDING/APPROVED checks are enforced in paymentReversalService
    const reversal = await paymentReversalService.requestPaymentReversal({
      userId: user.userId,
      userRole: user.role,
      projectId: payment.projectId,
      paymentId,
      reason: body.reason,
    });

    if (wantsJson(req)) {
      return res.status(201).json({ reversal });
    }

    setFlash(req, `Full reversal request #${reversal.reversalId} submitted for Owner review.`);
    return res.redirect(`/payments/${paymentId}`);
  } catch (err) {
    return handleFinanceError(req, res, next, err, (fErr) =>
      renderDetailWithError(req, res, next, {
        paymentId,
        user,
        statusCode: fErr.statusCode,
        reversalError: fErr.message,
        fieldErrors: fErr.fieldErrors,
        formValues: body,
      })
    );
  }
}

async function handleReviewReversal(req, res, next, decision) {
  const user = requireAuthorizedUser(req, res, OWNER_ONLY_ROLES);
  if (!user) return;

  const paymentId = parsePositiveBigIntParam(req.params?.paymentId);
  if (!paymentId) {
    if (wantsJson(req)) return res.status(400).json({ error: 'Invalid payment ID' });
    const err = new Error('Invalid payment ID');
    err.statusCode = 400;
    return next(err);
  }

  const body = req.body || {};

  try {
    const payment = await financeQueryService.getPaymentDetails({
      userId: user.userId,
      userRole: user.role,
      paymentId,
    });
    if (!payment) {
      throw new FinanceError('Payment not found.', { statusCode: 404 });
    }

    const submittedReversalId = body.reversalId !== undefined && body.reversalId !== null && body.reversalId !== ''
      ? parsePositiveBigIntParam(body.reversalId)
      : null;

    if (body.reversalId !== undefined && body.reversalId !== null && body.reversalId !== '' && !submittedReversalId) {
      throw new FinanceError('Invalid reversal ID.', { statusCode: 400 });
    }

    let targetReversalId = submittedReversalId;
    if (targetReversalId) {
      const belongsToPayment = Array.isArray(payment.reversals)
        && payment.reversals.some((r) => String(r.reversalId) === String(targetReversalId));
      if (!belongsToPayment) {
        throw new FinanceError('Reversal request does not belong to this payment.', { statusCode: 409 });
      }
    } else if (payment.pendingReversal) {
      targetReversalId = payment.pendingReversal.reversalId;
    } else {
      throw new FinanceError('No pending reversal request exists for this payment.', { statusCode: 409 });
    }

    // Transactional FOR UPDATE locking and PENDING state verification are enforced inside reviewPaymentReversal
    const reviewed = await paymentReversalService.reviewPaymentReversal({
      userId: user.userId,
      userRole: user.role,
      paymentId,
      reversalId: targetReversalId,
      decision,
      reviewNotes: body.reviewNotes,
    });

    if (wantsJson(req)) {
      return res.json({ reversal: reviewed });
    }

    const label = decision === 'APPROVED' ? 'approved' : 'rejected';
    setFlash(req, `Reversal request #${reviewed.reversalId} ${label}.`);
    return res.redirect(`/payments/${paymentId}`);
  } catch (err) {
    return handleFinanceError(req, res, next, err, (fErr) =>
      renderDetailWithError(req, res, next, {
        paymentId,
        user,
        statusCode: fErr.statusCode,
        reversalError: fErr.message,
        fieldErrors: fErr.fieldErrors,
        formValues: body,
      })
    );
  }
}

async function postApproveReversal(req, res, next) {
  return handleReviewReversal(req, res, next, 'APPROVED');
}

async function postRejectReversal(req, res, next) {
  return handleReviewReversal(req, res, next, 'REJECTED');
}

module.exports = {
  getPayments,
  postCreatePayment,
  getPaymentDetails,
  postRequestReversal,
  postApproveReversal,
  postRejectReversal,
};
