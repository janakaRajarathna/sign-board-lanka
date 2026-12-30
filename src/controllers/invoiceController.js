'use strict';

const invoiceService = require('../services/invoiceService');
const financeQueryService = require('../services/financeQueryService');
const approvalLinkService = require('../services/approvalLinkService');
const { FinanceError } = require('../services/financeFoundationService');
const { parsePositiveBigIntParam } = financeQueryService;
const { generateToken } = require('../middleware/csrfProtection');

async function loadInvoiceApprovalDataSafe(user, invoiceId) {
  if (!user || (user.role !== 'OWNER' && user.role !== 'ACCOUNTS')) {
    return { links: [], decisions: [] };
  }
  try {
    return await approvalLinkService.listApprovalLinksForResource({
      userId: user.userId,
      role: user.role,
      resourceType: 'INVOICE',
      resourceId: invoiceId,
    });
  } catch (_err) {
    return { links: [], decisions: [] };
  }
}

const ALL_SYSTEM_ROLES = new Set(['OWNER', 'PROJECT_MANAGER', 'ACCOUNTS']);
const ALLOWED_ROLES = new Set(['OWNER', 'ACCOUNTS']);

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

function requireAuthorizedUser(req, res) {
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
  if (!ALLOWED_ROLES.has(user.role)) {
    return sendForbidden(req, res);
  }
  return user;
}

function setFlash(req, message) {
  if (req && req.session) {
    req.session.invoiceFlash = message;
  }
}

function consumeFlash(req) {
  if (req && req.session && req.session.invoiceFlash) {
    const msg = req.session.invoiceFlash;
    delete req.session.invoiceFlash;
    return msg;
  }
  return null;
}

function isFinanceError(err) {
  return Boolean(err && (err.name === 'FinanceError' || err instanceof FinanceError));
}

async function renderIndexWithError(req, res, _next, { user, statusCode, invoiceError, fieldErrors, formValues }) {
  try {
    const [data, candidates] = await Promise.all([
      financeQueryService.listInvoices({
        userId: user.userId,
        userRole: user.role,
        page: 1,
        pageSize: 15,
      }),
      financeQueryService.listInvoiceCandidates({
        userId: user.userId,
        userRole: user.role,
      }),
    ]);
    return res.status(statusCode).render('invoices/index', {
      user,
      csrfToken: generateToken(req),
      data,
      candidates,
      invoiceError,
      fieldErrors: fieldErrors || {},
      formValues: formValues || {},
      flashMessage: null,
    });
  } catch (_secondaryErr) {
    // Preserve the original FinanceError status and message if secondary query/render fails
    return res.status(statusCode).type('html').send(escapeHtml(invoiceError));
  }
}

async function getInvoices(req, res, next) {
  try {
    const user = requireAuthorizedUser(req, res);
    if (!user) return;

    const { search, page, projectId } = req.query || {};
    const preselectedProjectId = parsePositiveBigIntParam(projectId);

    const [data, candidates] = await Promise.all([
      financeQueryService.listInvoices({
        userId: user.userId,
        userRole: user.role,
        search: typeof search === 'string' ? search : '',
        page: page || 1,
        pageSize: 15,
      }),
      financeQueryService.listInvoiceCandidates({
        userId: user.userId,
        userRole: user.role,
      }),
    ]);

    if (wantsJson(req)) {
      return res.json({ data, candidates });
    }

    return res.render('invoices/index', {
      user,
      csrfToken: generateToken(req),
      data,
      candidates,
      invoiceError: null,
      fieldErrors: {},
      formValues: preselectedProjectId ? { projectId: String(preselectedProjectId) } : {},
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

async function postCreateInvoice(req, res, next) {
  const user = requireAuthorizedUser(req, res);
  if (!user) return;

  const body = req.body || {};

  try {
    const created = await invoiceService.createFinalInvoice({
      userId: user.userId,
      userRole: user.role,
      projectId: body.projectId,
    });

    if (wantsJson(req)) {
      return res.status(201).json({ invoice: created });
    }

    setFlash(req, `Final invoice ${created.invoiceNumber} issued.`);
    return res.redirect(`/invoices/${created.invoiceId}`);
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
      return renderIndexWithError(req, res, next, {
        user,
        statusCode: err.statusCode,
        invoiceError: err.message,
        fieldErrors: err.fieldErrors,
        formValues: body,
      });
    }
    return next(err);
  }
}

async function getInvoiceDetails(req, res, next) {
  try {
    const user = requireAuthorizedUser(req, res);
    if (!user) return;

    const invoiceId = parsePositiveBigIntParam(req.params?.invoiceId);
    if (!invoiceId) {
      if (wantsJson(req)) return res.status(400).json({ error: 'Invalid invoice ID' });
      const err = new Error('Invalid invoice ID');
      err.statusCode = 400;
      return next(err);
    }

    const invoice = await financeQueryService.getInvoiceDetails({
      userId: user.userId,
      userRole: user.role,
      invoiceId,
    });

    if (!invoice) {
      if (wantsJson(req)) return res.status(404).json({ error: 'Invoice not found' });
      const err = new Error('Invoice not found');
      err.statusCode = 404;
      return next(err);
    }

    if (wantsJson(req)) {
      return res.json({ invoice });
    }
    const approvalData = await loadInvoiceApprovalDataSafe(user, invoiceId);
    return res.render('invoices/detail', {
      user,
      csrfToken: generateToken(req),
      invoice,
      approvalData,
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

module.exports = {
  getInvoices,
  postCreateInvoice,
  getInvoiceDetails,
};
