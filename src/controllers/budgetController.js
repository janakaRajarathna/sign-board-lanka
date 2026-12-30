'use strict';

const budgetService = require('../services/budgetService');
const { generateToken } = require('../middleware/csrfProtection');

const ALLOWED_ROLES = new Set(['OWNER', 'ACCOUNTS']);
const READ_ALLOWED_ROLES = new Set(['OWNER', 'ACCOUNTS', 'PROJECT_MANAGER']);
const VALID_APPROVAL_STATUSES = new Set(['DRAFT', 'PENDING', 'APPROVED', 'REJECTED', '']);
const DEFAULT_CATEGORIES = ['Materials', 'Labour', 'Transport', 'Installation', 'Other'];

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
    req.session.budgetFlash = message;
  }
}

function consumeFlash(req) {
  if (req && req.session && req.session.budgetFlash) {
    const msg = req.session.budgetFlash;
    delete req.session.budgetFlash;
    return msg;
  }
  return null;
}

function isBudgetError(err) {
  return Boolean(err && (err.name === 'BudgetError' || err instanceof budgetService.BudgetError));
}

async function renderBudgetsIndexWithError(req, res, next, { user, statusCode, budgetError, fieldErrors, formValues }) {
  try {
    const [data, eligibleProjects] = await Promise.all([
      budgetService.listBudgets({
        userId: user.userId,
        role: user.role,
        search: '',
        status: '',
        page: 1,
        pageSize: 10,
      }),
      typeof budgetService.listEligibleProjectsForBudget === 'function'
        ? budgetService.listEligibleProjectsForBudget({ userId: user.userId, role: user.role })
        : Promise.resolve([]),
    ]);
    const csrfToken = generateToken(req);
    return res.status(statusCode).render('budgets/index', {
      user,
      csrfToken,
      data,
      eligibleProjects,
      budgetError,
      fieldErrors: fieldErrors || {},
      formValues: formValues || {},
      flashMessage: null,
    });
  } catch (renderErr) {
    return next(renderErr);
  }
}

async function renderBudgetDetailWithError(
  req,
  res,
  next,
  { budgetId, user, statusCode, budgetError, fieldErrors, formValues, editingItemId }
) {
  try {
    const budget = await budgetService.getBudgetDetails(budgetId, { userId: user.userId, role: user.role });
    if (!budget) {
      if (wantsJson(req)) {
        return res.status(404).json({ error: 'Budget not found' });
      }
      const notFoundErr = new Error('Budget not found');
      notFoundErr.statusCode = 404;
      return next(notFoundErr);
    }
    const csrfToken = generateToken(req);
    return res.status(statusCode).render('budgets/detail', {
      user,
      csrfToken,
      budget,
      categories: budgetService.VALID_CATEGORIES || DEFAULT_CATEGORIES,
      budgetError,
      fieldErrors: fieldErrors || {},
      formValues: formValues || {},
      editingItemId: editingItemId || null,
      flashMessage: null,
    });
  } catch (renderErr) {
    return next(renderErr);
  }
}

function handleMutationError(req, res, next, err, fallbackRenderer) {
  if (isBudgetError(err) && err.statusCode >= 400 && err.statusCode < 500) {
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
 * GET /budgets
 */
async function getBudgets(req, res, next) {
  try {
    const user = requireAuthorizedUser(req, res, READ_ALLOWED_ROLES);
    if (!user) return;

    const { search, status, page, projectId } = req.query || {};
    const rawStatus = typeof status === 'string' ? status.trim() : '';
    const cleanStatus = VALID_APPROVAL_STATUSES.has(rawStatus) ? rawStatus : '';
    const preselectedProjectId = budgetService.parsePositiveInteger(projectId);

    const [data, eligibleProjects] = await Promise.all([
      budgetService.listBudgets({
        userId: user.userId,
        role: user.role,
        search: typeof search === 'string' ? search : '',
        status: cleanStatus,
        page,
        pageSize: 10,
      }),
      user.role !== 'PROJECT_MANAGER' && typeof budgetService.listEligibleProjectsForBudget === 'function'
        ? budgetService.listEligibleProjectsForBudget({ userId: user.userId, role: user.role })
        : Promise.resolve([]),
    ]);

    if (wantsJson(req)) {
      return res.json(data);
    }

    const csrfToken = generateToken(req);
    return res.render('budgets/index', {
      user,
      csrfToken,
      data,
      eligibleProjects,
      budgetError: null,
      fieldErrors: {},
      formValues: preselectedProjectId ? { projectId: String(preselectedProjectId) } : {},
      flashMessage: consumeFlash(req),
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * GET /budgets/:budgetId
 */
async function getBudgetDetails(req, res, next) {
  try {
    const user = requireAuthorizedUser(req, res, READ_ALLOWED_ROLES);
    if (!user) return;

    const budgetId = budgetService.parsePositiveInteger(req.params?.budgetId);
    if (!budgetId) {
      if (wantsJson(req)) {
        return res.status(400).json({ error: 'Invalid budget identifier' });
      }
      const err = new Error('Invalid budget identifier');
      err.statusCode = 400;
      return next(err);
    }

    const budget = await budgetService.getBudgetDetails(budgetId, { userId: user.userId, role: user.role });
    if (!budget) {
      if (wantsJson(req)) {
        return res.status(404).json({ error: 'Budget not found' });
      }
      const err = new Error('Budget not found');
      err.statusCode = 404;
      return next(err);
    }

    if (wantsJson(req)) {
      return res.json({ budget });
    }

    const csrfToken = generateToken(req);
    return res.render('budgets/detail', {
      user,
      csrfToken,
      budget,
      categories: budgetService.VALID_CATEGORIES || DEFAULT_CATEGORIES,
      budgetError: null,
      fieldErrors: {},
      formValues: {},
      editingItemId: null,
      flashMessage: consumeFlash(req),
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * POST /budgets
 * Creates a new DRAFT budget for an eligible project.
 */
async function postCreateBudget(req, res, next) {
  const user = requireAuthorizedUser(req, res);
  if (!user) return;

  const { projectId, designId, budgetNotes } = req.body || {};

  try {
    const created = await budgetService.createDraftBudget({
      userId: user.userId,
      role: user.role,
      projectId,
      designId,
      budgetNotes,
    });

    if (wantsJson(req)) {
      return res.status(201).json({ budget: created });
    }
    setFlash(req, `Draft budget v${created.versionNumber} created.`);
    return res.redirect(`/budgets/${created.budgetId}`);
  } catch (err) {
    return handleMutationError(req, res, next, err, (budgetErr) =>
      renderBudgetsIndexWithError(req, res, next, {
        user,
        statusCode: budgetErr.statusCode,
        budgetError: budgetErr.message,
        fieldErrors: budgetErr.fieldErrors,
        formValues: { projectId, designId, budgetNotes },
      })
    );
  }
}

/**
 * POST /budgets/:budgetId/items
 */
async function postAddBudgetItem(req, res, next) {
  const user = requireAuthorizedUser(req, res);
  if (!user) return;

  const budgetId = budgetService.parsePositiveInteger(req.params?.budgetId);
  if (!budgetId) {
    if (wantsJson(req)) {
      return res.status(400).json({ error: 'Invalid budget identifier' });
    }
    const err = new Error('Invalid budget identifier');
    err.statusCode = 400;
    return next(err);
  }

  const { itemName, category, description, quantity, unitCost } = req.body || {};

  try {
    const item = await budgetService.addBudgetItem({
      userId: user.userId,
      role: user.role,
      budgetId,
      itemName,
      category,
      description,
      quantity,
      unitCost,
    });

    if (wantsJson(req)) {
      return res.status(201).json({ item });
    }
    setFlash(req, `Added item "${item.itemName}".`);
    return res.redirect(`/budgets/${budgetId}`);
  } catch (err) {
    return handleMutationError(req, res, next, err, (budgetErr) =>
      renderBudgetDetailWithError(req, res, next, {
        budgetId,
        user,
        statusCode: budgetErr.statusCode,
        budgetError: budgetErr.message,
        fieldErrors: budgetErr.fieldErrors,
        formValues: { itemName, category, description, quantity, unitCost },
      })
    );
  }
}

/**
 * POST /budgets/:budgetId/items/:itemId/edit
 */
async function postUpdateBudgetItem(req, res, next) {
  const user = requireAuthorizedUser(req, res);
  if (!user) return;

  const budgetId = budgetService.parsePositiveInteger(req.params?.budgetId);
  const itemId = budgetService.parsePositiveInteger(req.params?.itemId);
  if (!budgetId || !itemId) {
    if (wantsJson(req)) {
      return res.status(400).json({ error: 'Invalid budget or item identifier' });
    }
    const err = new Error('Invalid budget or item identifier');
    err.statusCode = 400;
    return next(err);
  }

  const { itemName, category, description, quantity, unitCost } = req.body || {};

  try {
    const item = await budgetService.updateBudgetItem({
      userId: user.userId,
      role: user.role,
      budgetId,
      budgetItemId: itemId,
      itemName,
      category,
      description,
      quantity,
      unitCost,
    });

    if (wantsJson(req)) {
      return res.json({ item });
    }
    setFlash(req, `Updated item "${item.itemName}".`);
    return res.redirect(`/budgets/${budgetId}`);
  } catch (err) {
    return handleMutationError(req, res, next, err, (budgetErr) =>
      renderBudgetDetailWithError(req, res, next, {
        budgetId,
        user,
        statusCode: budgetErr.statusCode,
        budgetError: budgetErr.message,
        fieldErrors: budgetErr.fieldErrors,
        formValues: { itemName, category, description, quantity, unitCost },
        editingItemId: itemId,
      })
    );
  }
}

/**
 * POST /budgets/:budgetId/items/:itemId/delete
 */
async function postDeleteBudgetItem(req, res, next) {
  const user = requireAuthorizedUser(req, res);
  if (!user) return;

  const budgetId = budgetService.parsePositiveInteger(req.params?.budgetId);
  const itemId = budgetService.parsePositiveInteger(req.params?.itemId);
  if (!budgetId || !itemId) {
    if (wantsJson(req)) {
      return res.status(400).json({ error: 'Invalid budget or item identifier' });
    }
    const err = new Error('Invalid budget or item identifier');
    err.statusCode = 400;
    return next(err);
  }

  try {
    const deleted = await budgetService.deleteBudgetItem({
      userId: user.userId,
      role: user.role,
      budgetId,
      budgetItemId: itemId,
    });

    if (wantsJson(req)) {
      return res.json(deleted);
    }
    setFlash(req, 'Removed budget item.');
    return res.redirect(`/budgets/${budgetId}`);
  } catch (err) {
    return handleMutationError(req, res, next, err, (budgetErr) =>
      renderBudgetDetailWithError(req, res, next, {
        budgetId,
        user,
        statusCode: budgetErr.statusCode,
        budgetError: budgetErr.message,
        fieldErrors: budgetErr.fieldErrors,
      })
    );
  }
}

/**
 * POST /budgets/:budgetId/submit
 */
async function postSubmitBudget(req, res, next) {
  const user = requireAuthorizedUser(req, res);
  if (!user) return;

  const budgetId = budgetService.parsePositiveInteger(req.params?.budgetId);
  if (!budgetId) {
    if (wantsJson(req)) {
      return res.status(400).json({ error: 'Invalid budget identifier' });
    }
    const err = new Error('Invalid budget identifier');
    err.statusCode = 400;
    return next(err);
  }

  try {
    const result = await budgetService.submitBudget({
      userId: user.userId,
      role: user.role,
      budgetId,
    });

    if (wantsJson(req)) {
      return res.json({ budget: result });
    }
    setFlash(req, 'Budget submitted for OWNER approval.');
    return res.redirect(`/budgets/${budgetId}`);
  } catch (err) {
    return handleMutationError(req, res, next, err, (budgetErr) =>
      renderBudgetDetailWithError(req, res, next, {
        budgetId,
        user,
        statusCode: budgetErr.statusCode,
        budgetError: budgetErr.message,
        fieldErrors: budgetErr.fieldErrors,
      })
    );
  }
}

/**
 * POST /budgets/:budgetId/approve
 * OWNER only.
 */
async function postApproveBudget(req, res, next) {
  const user = requireAuthorizedUser(req, res, new Set(['OWNER']));
  if (!user) return;

  const budgetId = budgetService.parsePositiveInteger(req.params?.budgetId);
  if (!budgetId) {
    if (wantsJson(req)) {
      return res.status(400).json({ error: 'Invalid budget identifier' });
    }
    const err = new Error('Invalid budget identifier');
    err.statusCode = 400;
    return next(err);
  }

  try {
    const result = await budgetService.approveBudget({
      userId: user.userId,
      role: user.role,
      budgetId,
    });

    if (wantsJson(req)) {
      return res.json({ budget: result });
    }
    setFlash(req, 'Budget approved.');
    return res.redirect(`/budgets/${budgetId}`);
  } catch (err) {
    return handleMutationError(req, res, next, err, (budgetErr) =>
      renderBudgetDetailWithError(req, res, next, {
        budgetId,
        user,
        statusCode: budgetErr.statusCode,
        budgetError: budgetErr.message,
        fieldErrors: budgetErr.fieldErrors,
      })
    );
  }
}

/**
 * POST /budgets/:budgetId/request-revision
 * OWNER only.
 */
async function postRequestBudgetRevision(req, res, next) {
  const user = requireAuthorizedUser(req, res, new Set(['OWNER']));
  if (!user) return;

  const budgetId = budgetService.parsePositiveInteger(req.params?.budgetId);
  if (!budgetId) {
    if (wantsJson(req)) {
      return res.status(400).json({ error: 'Invalid budget identifier' });
    }
    const err = new Error('Invalid budget identifier');
    err.statusCode = 400;
    return next(err);
  }

  const { revisionReason } = req.body || {};

  try {
    const result = await budgetService.requestBudgetRevision({
      userId: user.userId,
      role: user.role,
      budgetId,
      revisionReason,
    });

    if (wantsJson(req)) {
      return res.json({ budget: result });
    }
    setFlash(req, 'Budget returned for revision.');
    return res.redirect(`/budgets/${budgetId}`);
  } catch (err) {
    return handleMutationError(req, res, next, err, (budgetErr) =>
      renderBudgetDetailWithError(req, res, next, {
        budgetId,
        user,
        statusCode: budgetErr.statusCode,
        budgetError: budgetErr.message,
        fieldErrors: budgetErr.fieldErrors,
        formValues: { revisionReason },
      })
    );
  }
}

module.exports = {
  getBudgets,
  getBudgetDetails,
  postCreateBudget,
  postAddBudgetItem,
  postUpdateBudgetItem,
  postDeleteBudgetItem,
  postSubmitBudget,
  postApproveBudget,
  postRequestBudgetRevision,
};
