'use strict';

const quotationService = require('../services/quotationService');
const approvalLinkService = require('../services/approvalLinkService');
const { parsePositiveInteger } = require('../validators/quotationValidator');
const { generateToken } = require('../middleware/csrfProtection');

async function loadQuotationApprovalDataSafe(user, quotationId) {
  if (!user || (user.role !== 'OWNER' && user.role !== 'ACCOUNTS')) {
    return { links: [], decisions: [] };
  }
  try {
    return await approvalLinkService.listApprovalLinksForResource({
      userId: user.userId,
      role: user.role,
      resourceType: 'QUOTATION',
      resourceId: quotationId,
    });
  } catch (_err) {
    return { links: [], decisions: [] };
  }
}

const ALLOWED_ROLES = new Set(['OWNER', 'ACCOUNTS']);
const READ_ALLOWED_ROLES = new Set(['OWNER', 'ACCOUNTS', 'PROJECT_MANAGER']);
const OWNER_ONLY_ROLES = new Set(['OWNER']);
const VALID_STATUSES = new Set(['DRAFT', 'PENDING', 'APPROVED', 'SENT', 'ACCEPTED', 'REJECTED', '']);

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
    req.session.quotationFlash = message;
  }
}

function consumeFlash(req) {
  if (req && req.session && req.session.quotationFlash) {
    const msg = req.session.quotationFlash;
    delete req.session.quotationFlash;
    return msg;
  }
  return null;
}

function isQuotationError(err) {
  return Boolean(err && (err.name === 'QuotationError' || err instanceof quotationService.QuotationError));
}

async function renderIndexWithError(req, res, next, { user, statusCode, quotationError, fieldErrors, formValues }) {
  try {
    const [data, eligibleBudgets] = await Promise.all([
      quotationService.listQuotations({ userId: user.userId, role: user.role, page: 1, pageSize: 10 }),
      quotationService.listEligibleBudgetsForQuotation({ userId: user.userId, role: user.role }),
    ]);
    return res.status(statusCode).render('quotations/index', {
      user,
      csrfToken: generateToken(req),
      data,
      eligibleBudgets,
      quotationError,
      fieldErrors: fieldErrors || {},
      formValues: formValues || {},
      flashMessage: null,
    });
  } catch (err) {
    return next(err);
  }
}

async function renderDetailWithError(
  req,
  res,
  next,
  { quotationId, user, statusCode, quotationError, fieldErrors, formValues, editingItemId }
) {
  try {
    const quotation = await quotationService.getQuotationDetails({
      userId: user.userId,
      role: user.role,
      quotationId,
    });
    if (!quotation) {
      if (wantsJson(req)) return res.status(404).json({ error: 'Quotation not found' });
      const err = new Error('Quotation not found');
      err.statusCode = 404;
      return next(err);
    }
    const approvalData = await loadQuotationApprovalDataSafe(user, quotationId);
    return res.status(statusCode).render('quotations/detail', {
      user,
      csrfToken: generateToken(req),
      quotation,
      approvalData,
      quotationError,
      fieldErrors: fieldErrors || {},
      formValues: formValues || {},
      editingItemId: editingItemId || null,
      flashMessage: null,
    });
  } catch (err) {
    return next(err);
  }
}

function handleError(req, res, next, err, fallbackRenderer) {
  if (isQuotationError(err) && err.statusCode >= 400 && err.statusCode < 500) {
    if (err.statusCode === 403) {
      return sendForbidden(req, res);
    }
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

async function getQuotations(req, res, next) {
  try {
    const user = requireAuthorizedUser(req, res, READ_ALLOWED_ROLES);
    if (!user) return;

    const { search, status, page } = req.query || {};
    const rawStatus = typeof status === 'string' ? status.trim().toUpperCase() : '';
    const cleanStatus = VALID_STATUSES.has(rawStatus) ? rawStatus : '';

    const [data, eligibleBudgets] = await Promise.all([
      quotationService.listQuotations({
        userId: user.userId,
        role: user.role,
        search: typeof search === 'string' ? search : '',
        status: cleanStatus,
        page: parsePositiveInteger(page) || 1,
        pageSize: 10,
      }),
      user.role !== 'PROJECT_MANAGER'
        ? quotationService.listEligibleBudgetsForQuotation({ userId: user.userId, role: user.role })
        : Promise.resolve([]),
    ]);

    if (wantsJson(req)) {
      return res.json({ data, eligibleBudgets });
    }

    const preselectedBudgetId = parsePositiveInteger(req.query && req.query.budgetId);
    const preselectedProjectId = parsePositiveInteger(req.query && req.query.projectId);
    let formValues = {};
    if (Array.isArray(eligibleBudgets) && eligibleBudgets.length > 0) {
      let match = null;
      if (preselectedBudgetId) {
        match = eligibleBudgets.find((b) => Number(b.budgetId) === preselectedBudgetId) || null;
      }
      if (!match && preselectedProjectId) {
        match = eligibleBudgets.find((b) => Number(b.projectId) === preselectedProjectId) || null;
      }
      if (match) {
        formValues = {
          budgetId: String(match.budgetId),
          projectId: String(match.projectId),
        };
      }
    }

    return res.render('quotations/index', {
      user,
      csrfToken: generateToken(req),
      data,
      eligibleBudgets,
      quotationError: null,
      fieldErrors: {},
      formValues,
      flashMessage: consumeFlash(req),
    });
  } catch (err) {
    return next(err);
  }
}

async function postCreateQuotation(req, res, next) {
  const user = requireAuthorizedUser(req, res);
  if (!user) return;
  const body = req.body || {};

  try {
    const created = await quotationService.createDraftQuotation({
      userId: user.userId,
      role: user.role,
      projectId: body.projectId,
      budgetId: body.budgetId,
      quotationDate: body.quotationDate,
      validUntil: body.validUntil,
      quotationNotes: body.quotationNotes,
    });
    if (wantsJson(req)) {
      return res.status(201).json({ quotation: created });
    }
    setFlash(req, `Draft quotation ${created.quotationNumber} created.`);
    return res.redirect(`/quotations/${created.quotationId}`);
  } catch (err) {
    return handleError(req, res, next, err, (qErr) =>
      renderIndexWithError(req, res, next, {
        user,
        statusCode: qErr.statusCode,
        quotationError: qErr.message,
        fieldErrors: qErr.fieldErrors,
        formValues: body,
      })
    );
  }
}

async function getQuotationDetails(req, res, next) {
  try {
    const user = requireAuthorizedUser(req, res, READ_ALLOWED_ROLES);
    if (!user) return;

    const quotationId = parsePositiveInteger(req.params?.quotationId);
    if (!quotationId) {
      if (wantsJson(req)) return res.status(400).json({ error: 'Invalid quotation identifier.' });
      const err = new Error('Invalid quotation identifier.');
      err.statusCode = 400;
      return next(err);
    }

    const quotation = await quotationService.getQuotationDetails({
      userId: user.userId,
      role: user.role,
      quotationId,
    });
    if (!quotation) {
      if (wantsJson(req)) return res.status(404).json({ error: 'Quotation not found' });
      const err = new Error('Quotation not found');
      err.statusCode = 404;
      return next(err);
    }

    if (wantsJson(req)) {
      return res.json({ quotation });
    }

    const editingItemId = parsePositiveInteger(req.query?.editItem);
    const approvalData = await loadQuotationApprovalDataSafe(user, quotationId);
    return res.render('quotations/detail', {
      user,
      csrfToken: generateToken(req),
      quotation,
      approvalData,
      quotationError: null,
      fieldErrors: {},
      formValues: {},
      editingItemId: editingItemId || null,
      flashMessage: consumeFlash(req),
    });
  } catch (err) {
    return next(err);
  }
}

async function postUpdateQuotationHeader(req, res, next) {
  const user = requireAuthorizedUser(req, res);
  if (!user) return;
  const quotationId = parsePositiveInteger(req.params?.quotationId);
  const body = req.body || {};

  try {
    const totals = await quotationService.updateDraftQuotationHeader({
      userId: user.userId,
      role: user.role,
      quotationId,
      quotationDate: body.quotationDate,
      validUntil: body.validUntil,
      quotationNotes: body.quotationNotes,
    });
    if (wantsJson(req)) return res.json({ totals });
    setFlash(req, 'Quotation header updated.');
    return res.redirect(`/quotations/${quotationId}`);
  } catch (err) {
    return handleError(req, res, next, err, (qErr) =>
      renderDetailWithError(req, res, next, {
        quotationId,
        user,
        statusCode: qErr.statusCode,
        quotationError: qErr.message,
        fieldErrors: qErr.fieldErrors,
        formValues: body,
      })
    );
  }
}

async function postImportBudgetItems(req, res, next) {
  const user = requireAuthorizedUser(req, res);
  if (!user) return;
  const quotationId = parsePositiveInteger(req.params?.quotationId);

  try {
    const result = await quotationService.importBudgetItemsToQuotation({
      userId: user.userId,
      role: user.role,
      quotationId,
    });
    if (wantsJson(req)) return res.json(result);
    setFlash(req, `Imported ${result.importedCount} item(s) from the approved budget. Set customer selling prices before submitting.`);
    return res.redirect(`/quotations/${quotationId}`);
  } catch (err) {
    return handleError(req, res, next, err, (qErr) =>
      renderDetailWithError(req, res, next, {
        quotationId,
        user,
        statusCode: qErr.statusCode,
        quotationError: qErr.message,
        fieldErrors: qErr.fieldErrors,
      })
    );
  }
}

async function postAddQuotationItem(req, res, next) {
  const user = requireAuthorizedUser(req, res);
  if (!user) return;
  const quotationId = parsePositiveInteger(req.params?.quotationId);
  const body = req.body || {};

  try {
    const result = await quotationService.addQuotationItem({
      userId: user.userId,
      role: user.role,
      quotationId,
      itemName: body.itemName,
      description: body.description,
      quantity: body.quantity,
      unitPrice: body.unitPrice,
    });
    if (wantsJson(req)) return res.status(201).json(result);
    setFlash(req, 'Quotation item added.');
    return res.redirect(`/quotations/${quotationId}`);
  } catch (err) {
    return handleError(req, res, next, err, (qErr) =>
      renderDetailWithError(req, res, next, {
        quotationId,
        user,
        statusCode: qErr.statusCode,
        quotationError: qErr.message,
        fieldErrors: qErr.fieldErrors,
        formValues: body,
      })
    );
  }
}

async function postUpdateQuotationItem(req, res, next) {
  const user = requireAuthorizedUser(req, res);
  if (!user) return;
  const quotationId = parsePositiveInteger(req.params?.quotationId);
  const itemId = parsePositiveInteger(req.params?.itemId);
  const body = req.body || {};

  try {
    const result = await quotationService.updateQuotationItem({
      userId: user.userId,
      role: user.role,
      quotationId,
      itemId,
      itemName: body.itemName,
      description: body.description,
      quantity: body.quantity,
      unitPrice: body.unitPrice,
    });
    if (wantsJson(req)) return res.json(result);
    setFlash(req, 'Quotation item updated.');
    return res.redirect(`/quotations/${quotationId}`);
  } catch (err) {
    return handleError(req, res, next, err, (qErr) =>
      renderDetailWithError(req, res, next, {
        quotationId,
        user,
        statusCode: qErr.statusCode,
        quotationError: qErr.message,
        fieldErrors: qErr.fieldErrors,
        formValues: body,
        editingItemId: itemId,
      })
    );
  }
}

async function postDeleteQuotationItem(req, res, next) {
  const user = requireAuthorizedUser(req, res);
  if (!user) return;
  const quotationId = parsePositiveInteger(req.params?.quotationId);
  const itemId = parsePositiveInteger(req.params?.itemId);

  try {
    const totals = await quotationService.deleteQuotationItem({
      userId: user.userId,
      role: user.role,
      quotationId,
      itemId,
    });
    if (wantsJson(req)) return res.json(totals);
    setFlash(req, 'Quotation item removed.');
    return res.redirect(`/quotations/${quotationId}`);
  } catch (err) {
    return handleError(req, res, next, err, (qErr) =>
      renderDetailWithError(req, res, next, {
        quotationId,
        user,
        statusCode: qErr.statusCode,
        quotationError: qErr.message,
      })
    );
  }
}

async function postSubmitQuotation(req, res, next) {
  const user = requireAuthorizedUser(req, res);
  if (!user) return;
  const quotationId = parsePositiveInteger(req.params?.quotationId);

  try {
    const result = await quotationService.submitQuotation({
      userId: user.userId,
      role: user.role,
      quotationId,
    });
    if (wantsJson(req)) return res.json(result);
    setFlash(req, 'Quotation submitted for Owner approval.');
    return res.redirect(`/quotations/${quotationId}`);
  } catch (err) {
    return handleError(req, res, next, err, (qErr) =>
      renderDetailWithError(req, res, next, {
        quotationId,
        user,
        statusCode: qErr.statusCode,
        quotationError: qErr.message,
      })
    );
  }
}

async function postApproveQuotation(req, res, next) {
  const user = requireAuthorizedUser(req, res, OWNER_ONLY_ROLES);
  if (!user) return;
  const quotationId = parsePositiveInteger(req.params?.quotationId);

  try {
    const result = await quotationService.approveQuotation({
      userId: user.userId,
      role: user.role,
      quotationId,
    });
    if (wantsJson(req)) return res.json(result);
    setFlash(req, 'Quotation approved by Owner and ready to send.');
    return res.redirect(`/quotations/${quotationId}`);
  } catch (err) {
    return handleError(req, res, next, err, (qErr) =>
      renderDetailWithError(req, res, next, {
        quotationId,
        user,
        statusCode: qErr.statusCode,
        quotationError: qErr.message,
      })
    );
  }
}

async function postRequestQuotationRevision(req, res, next) {
  const user = requireAuthorizedUser(req, res, OWNER_ONLY_ROLES);
  if (!user) return;
  const quotationId = parsePositiveInteger(req.params?.quotationId);
  const body = req.body || {};

  try {
    const result = await quotationService.requestQuotationRevision({
      userId: user.userId,
      role: user.role,
      quotationId,
      revisionReason: body.revisionReason,
    });
    if (wantsJson(req)) return res.json(result);
    setFlash(req, 'Quotation returned for revision.');
    return res.redirect(`/quotations/${quotationId}`);
  } catch (err) {
    return handleError(req, res, next, err, (qErr) =>
      renderDetailWithError(req, res, next, {
        quotationId,
        user,
        statusCode: qErr.statusCode,
        quotationError: qErr.message,
        fieldErrors: qErr.fieldErrors,
        formValues: body,
      })
    );
  }
}

async function postSendQuotation(req, res, next) {
  const user = requireAuthorizedUser(req, res);
  if (!user) return;
  const quotationId = parsePositiveInteger(req.params?.quotationId);

  try {
    const result = await quotationService.sendQuotation({
      userId: user.userId,
      role: user.role,
      quotationId,
    });
    if (wantsJson(req)) return res.json(result);
    setFlash(req, 'Quotation marked as SENT to customer.');
    return res.redirect(`/quotations/${quotationId}`);
  } catch (err) {
    return handleError(req, res, next, err, (qErr) =>
      renderDetailWithError(req, res, next, {
        quotationId,
        user,
        statusCode: qErr.statusCode,
        quotationError: qErr.message,
      })
    );
  }
}

async function postAcceptQuotation(req, res, next) {
  const user = requireAuthorizedUser(req, res);
  if (!user) return;
  const quotationId = parsePositiveInteger(req.params?.quotationId);
  const body = req.body || {};

  try {
    const result = await quotationService.acceptQuotation({
      userId: user.userId,
      role: user.role,
      quotationId,
      customerDecisionSource: body.customerDecisionSource,
      customerDecisionReceivedAt: body.customerDecisionReceivedAt,
      customerDecisionNotes: body.customerDecisionNotes,
    });
    if (wantsJson(req)) return res.json(result);
    setFlash(req, 'Customer acceptance recorded. Project advanced to Stage 5 (Advance Payment).');
    return res.redirect(`/quotations/${quotationId}`);
  } catch (err) {
    return handleError(req, res, next, err, (qErr) =>
      renderDetailWithError(req, res, next, {
        quotationId,
        user,
        statusCode: qErr.statusCode,
        quotationError: qErr.message,
        fieldErrors: qErr.fieldErrors,
        formValues: { ...body, decisionAction: 'accept' },
      })
    );
  }
}

async function postRejectQuotationByCustomer(req, res, next) {
  const user = requireAuthorizedUser(req, res);
  if (!user) return;
  const quotationId = parsePositiveInteger(req.params?.quotationId);
  const body = req.body || {};

  try {
    const result = await quotationService.rejectQuotationByCustomer({
      userId: user.userId,
      role: user.role,
      quotationId,
      customerDecisionSource: body.customerDecisionSource,
      customerDecisionReceivedAt: body.customerDecisionReceivedAt,
      customerDecisionNotes: body.customerDecisionNotes,
      customerRejectionReason: body.customerRejectionReason,
    });
    if (wantsJson(req)) return res.json(result);
    setFlash(req, 'Customer rejection recorded. You can now create a new quotation version.');
    return res.redirect(`/quotations/${quotationId}`);
  } catch (err) {
    return handleError(req, res, next, err, (qErr) =>
      renderDetailWithError(req, res, next, {
        quotationId,
        user,
        statusCode: qErr.statusCode,
        quotationError: qErr.message,
        fieldErrors: qErr.fieldErrors,
        formValues: { ...body, decisionAction: 'reject' },
      })
    );
  }
}

async function postCreateRevision(req, res, next) {
  const user = requireAuthorizedUser(req, res);
  if (!user) return;
  const quotationId = parsePositiveInteger(req.params?.quotationId);
  const body = req.body || {};

  try {
    const created = await quotationService.createRevisionFromQuotation({
      userId: user.userId,
      role: user.role,
      quotationId,
      budgetId: body.budgetId,
    });
    if (wantsJson(req)) return res.status(201).json({ quotation: created });
    setFlash(req, `Revision ${created.quotationNumber} (v${created.versionNumber}) created as DRAFT.`);
    return res.redirect(`/quotations/${created.quotationId}`);
  } catch (err) {
    return handleError(req, res, next, err, (qErr) =>
      renderDetailWithError(req, res, next, {
        quotationId,
        user,
        statusCode: qErr.statusCode,
        quotationError: qErr.message,
      })
    );
  }
}

module.exports = {
  getQuotations,
  postCreateQuotation,
  getQuotationDetails,
  postUpdateQuotationHeader,
  postImportBudgetItems,
  postAddQuotationItem,
  postUpdateQuotationItem,
  postDeleteQuotationItem,
  postSubmitQuotation,
  postApproveQuotation,
  postRequestQuotationRevision,
  postSendQuotation,
  postAcceptQuotation,
  postRejectQuotationByCustomer,
  postCreateRevision,
};
