'use strict';

const financeFoundationService = require('../services/financeFoundationService');
const {
  ALLOWED_DATE_FORMATS,
  ALLOWED_PAYMENT_METHODS,
  parsePositiveInteger,
} = require('../validators/financeSettingsValidator');
const { generateToken } = require('../middleware/csrfProtection');

const VIEW_ALLOWED_ROLES = new Set(['OWNER', 'ACCOUNTS']);
const EDIT_ALLOWED_ROLES = new Set(['OWNER']);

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

function requireAuthorizedUser(req, res, allowedRoles) {
  const user = req && req.session ? req.session.user : null;
  if (!user || typeof user !== 'object' || Array.isArray(user) || !allowedRoles.has(user.role)) {
    return sendForbidden(req, res);
  }
  return user;
}

function setFlash(req, message) {
  if (req && req.session) {
    req.session.financeSettingsFlash = message;
  }
}

function consumeFlash(req) {
  if (req && req.session && req.session.financeSettingsFlash) {
    const msg = req.session.financeSettingsFlash;
    delete req.session.financeSettingsFlash;
    return msg;
  }
  return null;
}

function isFinanceError(err) {
  return Boolean(
    err && (err.name === 'FinanceError' || err instanceof financeFoundationService.FinanceError)
  );
}

function normalizeFormValues(body = {}) {
  const src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  let paymentMethods = [];
  if (Array.isArray(src.paymentMethods)) {
    paymentMethods = src.paymentMethods.map((m) => String(m));
  } else if (typeof src.paymentMethods === 'string' && src.paymentMethods.trim() !== '') {
    paymentMethods = [src.paymentMethods];
  }

  return {
    taxEnabled:
      src.taxEnabled === true ||
      src.taxEnabled === 'true' ||
      src.taxEnabled === '1' ||
      src.taxEnabled === 'on',
    taxName: typeof src.taxName === 'string' ? src.taxName : '',
    taxRate: src.taxRate !== undefined && src.taxRate !== null ? String(src.taxRate) : '',
    taxEffectiveFrom: typeof src.taxEffectiveFrom === 'string' ? src.taxEffectiveFrom : '',
    currencyCode: typeof src.currencyCode === 'string' ? src.currencyCode : 'LKR',
    dateFormat: typeof src.dateFormat === 'string' ? src.dateFormat : 'DD/MM/YYYY',
    paymentTerms: typeof src.paymentTerms === 'string' ? src.paymentTerms : '',
    paymentMethods,
    reason: typeof src.reason === 'string' ? src.reason : '',
    companyName: typeof src.companyName === 'string' ? src.companyName : '',
    companyAddress: typeof src.companyAddress === 'string' ? src.companyAddress : '',
    companyPhone: typeof src.companyPhone === 'string' ? src.companyPhone : '',
    companyEmail: typeof src.companyEmail === 'string' ? src.companyEmail : '',
    companyWebsite: typeof src.companyWebsite === 'string' ? src.companyWebsite : '',
    companyTaxId: typeof src.companyTaxId === 'string' ? src.companyTaxId : '',
  };
}

async function loadSettingsAndHistory(user, page = 1) {
  const settings = await financeFoundationService.getFinanceSettings({
    userId: user.userId,
    role: user.role,
  });

  let history = null;
  let historyError = null;
  try {
    history = await financeFoundationService.listFinanceSettingHistory({
      userId: user.userId,
      role: user.role,
      page,
      pageSize: 10,
    });
  } catch (_historyErr) {
    history = {
      items: [],
      pagination: { page: 1, pageSize: 10, totalCount: 0, totalPages: 1 },
    };
    historyError = 'Settings change history is currently unavailable. Please try again later.';
  }

  return { settings, history, historyError };
}

/**
 * GET /finance/settings
 */
async function getFinanceSettings(req, res, next) {
  try {
    const user = requireAuthorizedUser(req, res, VIEW_ALLOWED_ROLES);
    if (!user) return;

    const page = parsePositiveInteger(req.query?.page) || 1;
    const { settings, history, historyError } = await loadSettingsAndHistory(user, page);

    if (wantsJson(req)) {
      return res.json({
        settings,
        history: historyError ? null : history,
        historyError,
      });
    }

    const csrfToken = generateToken(req);
    const flashMessage = consumeFlash(req);

    return res.render('finance/settings', {
      user,
      csrfToken,
      settings,
      history,
      historyError,
      allowedDateFormats: Array.from(ALLOWED_DATE_FORMATS),
      allowedPaymentMethods: Array.from(ALLOWED_PAYMENT_METHODS),
      isReadOnly: user.role !== 'OWNER',
      financeError: null,
      fieldErrors: {},
      formValues: null,
      flashMessage,
    });
  } catch (err) {
    if (isFinanceError(err) && err.statusCode === 403) {
      return sendForbidden(req, res);
    }
    return next(err);
  }
}

/**
 * POST /finance/settings (OWNER only)
 */
async function postSaveFinanceSettings(req, res, next) {
  try {
    const user = requireAuthorizedUser(req, res, EDIT_ALLOWED_ROLES);
    if (!user) return;

    if (req.uploadError) {
      if (wantsJson(req)) {
        return res.status(400).json({
          error: req.uploadError,
          fieldErrors: { companyLogo: req.uploadError },
        });
      }
      const { settings, history, historyError } = await loadSettingsAndHistory(user, 1);
      const csrfToken = generateToken(req);
      return res.status(400).render('finance/settings', {
        user,
        csrfToken,
        settings,
        history,
        historyError,
        allowedDateFormats: Array.from(ALLOWED_DATE_FORMATS),
        allowedPaymentMethods: Array.from(ALLOWED_PAYMENT_METHODS),
        isReadOnly: false,
        financeError: req.uploadError,
        fieldErrors: { companyLogo: req.uploadError },
        formValues: normalizeFormValues(req.body),
        flashMessage: null,
      });
    }

    const savedSettings = await financeFoundationService.upsertFinanceSettings({
      userId: user.userId,
      role: user.role,
      payload: req.body || {},
      logoFile: req.file || null,
    });

    if (wantsJson(req)) {
      return res.status(200).json({ settings: savedSettings });
    }

    setFlash(req, 'Finance settings saved successfully.');
    return res.redirect('/finance/settings');
  } catch (err) {
    if (isFinanceError(err) && err.statusCode >= 400 && err.statusCode < 500) {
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
        const user = req.session.user;
        const { settings, history, historyError } = await loadSettingsAndHistory(user, 1);
        const csrfToken = generateToken(req);
        return res.status(err.statusCode).render('finance/settings', {
          user,
          csrfToken,
          settings,
          history,
          historyError,
          allowedDateFormats: Array.from(ALLOWED_DATE_FORMATS),
          allowedPaymentMethods: Array.from(ALLOWED_PAYMENT_METHODS),
          isReadOnly: false,
          financeError: err.message,
          fieldErrors: err.fieldErrors || {},
          formValues: normalizeFormValues(req.body),
          flashMessage: null,
        });
      } catch (renderErr) {
        return next(renderErr);
      }
    }
    return next(err);
  }
}

module.exports = {
  getFinanceSettings,
  postSaveFinanceSettings,
};
