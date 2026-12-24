'use strict';

const ALLOWED_DATE_FORMATS = new Set(['DD/MM/YYYY', 'YYYY-MM-DD', 'MM/DD/YYYY']);
const ALLOWED_PAYMENT_METHODS = new Set(['CASH', 'BANK_TRANSFER', 'CHEQUE', 'OTHER']);
const ISO_4217_CURRENCIES = new Set(
  typeof Intl !== 'undefined' && typeof Intl.supportedValuesOf === 'function'
    ? Intl.supportedValuesOf('currency')
    : ['LKR', 'USD', 'EUR', 'GBP', 'INR', 'AUD', 'SGD', 'JPY']
);

const MAX_PG_BIGINT = 9223372036854775807n;

const LIMITS = {
  MAX_TAX_NAME_LEN: 50,
  MAX_PAYMENT_TERMS_LEN: 2000,
  MAX_REASON_LEN: 500,
  MAX_COMPANY_NAME_LEN: 200,
  MAX_COMPANY_ADDRESS_LEN: 1000,
  MAX_COMPANY_PHONE_LEN: 50,
  MAX_COMPANY_EMAIL_LEN: 150,
  MAX_COMPANY_WEBSITE_LEN: 200,
  MAX_COMPANY_TAX_ID_LEN: 100,
  MIN_TAX_RATE: 0,
  MAX_TAX_RATE: 100,
};

function parsePositiveInteger(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 && Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      return null;
    }
    const num = Number(trimmed);
    return num > 0 && Number.isSafeInteger(num) ? num : null;
  }
  return null;
}

function parsePositiveBigIntString(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 && Number.isSafeInteger(value)
      ? String(value)
      : null;
  }
  if (typeof value === 'bigint') {
    return value > 0n && value <= MAX_PG_BIGINT ? value.toString() : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      return null;
    }
    const asBigInt = BigInt(trimmed);
    return asBigInt > 0n && asBigInt <= MAX_PG_BIGINT ? asBigInt.toString() : null;
  }
  return null;
}

function parseStrictBooleanFlag(value) {
  if (value === undefined) {
    // Unchecked HTML checkboxes are omitted from form submissions.
    return { valid: true, value: false };
  }
  if (typeof value === 'boolean') {
    return { valid: true, value };
  }
  if (typeof value === 'number') {
    if (value === 1) return { valid: true, value: true };
    if (value === 0) return { valid: true, value: false };
    return { valid: false, value: false };
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 'on' || normalized === 'yes') {
      return { valid: true, value: true };
    }
    if (normalized === 'false' || normalized === '0' || normalized === 'off' || normalized === 'no') {
      return { valid: true, value: false };
    }
    return { valid: false, value: false };
  }
  return { valid: false, value: false };
}

function isValidIsoDate(value) {
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

function parseTaxRate(rawValue) {
  if (rawValue === undefined || rawValue === null) {
    return { provided: false, valid: true, value: null };
  }
  if (typeof rawValue === 'string' && rawValue.trim() === '') {
    return { provided: false, valid: true, value: null };
  }

  const str = typeof rawValue === 'number' ? String(rawValue) : String(rawValue).trim();
  if (!/^\d+(?:\.\d{1,4})?$/.test(str)) {
    return { provided: true, valid: false, value: null };
  }

  const num = Number(str);
  if (!Number.isFinite(num) || num < LIMITS.MIN_TAX_RATE || num > LIMITS.MAX_TAX_RATE) {
    return { provided: true, valid: false, value: null };
  }

  return { provided: true, valid: true, value: num };
}

function normalizePaymentMethods(rawMethods) {
  let items = [];
  if (Array.isArray(rawMethods)) {
    items = rawMethods;
  } else if (typeof rawMethods === 'string' && rawMethods.trim() !== '') {
    items = [rawMethods];
  }

  const normalized = [];
  const seen = new Set();
  for (const item of items) {
    if (typeof item !== 'string') {
      return { valid: false, value: [] };
    }
    const clean = item.trim().toUpperCase();
    if (!ALLOWED_PAYMENT_METHODS.has(clean)) {
      return { valid: false, value: [] };
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      normalized.push(clean);
    }
  }

  if (normalized.length === 0) {
    return { valid: false, value: [] };
  }

  return { valid: true, value: normalized };
}

/**
 * Validates Finance Settings input against database constraints in 004_finance_foundations.sql.
 *
 * @param {object} input
 * @returns {{ valid: boolean, value: object, fieldErrors: object }}
 */
function validateFinanceSettings(input = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const fieldErrors = {};

  const taxEnabledResult = parseStrictBooleanFlag(src.taxEnabled);
  const taxEnabled = taxEnabledResult.value;
  if (!taxEnabledResult.valid) {
    fieldErrors.taxEnabled = 'Tax enabled must be a valid boolean value (true/false, 1/0, on/off, yes/no).';
  }

  const rawTaxName = typeof src.taxName === 'string' ? src.taxName.trim() : '';
  let taxName = rawTaxName.length > 0 ? rawTaxName : null;
  if (taxEnabled && !taxName) {
    fieldErrors.taxName = 'Tax name is required when tax is enabled.';
  } else if (taxName && taxName.length > LIMITS.MAX_TAX_NAME_LEN) {
    fieldErrors.taxName = `Tax name cannot exceed ${LIMITS.MAX_TAX_NAME_LEN} characters.`;
  }

  const rateResult = parseTaxRate(src.taxRate);
  if (!rateResult.valid) {
    fieldErrors.taxRate = 'Tax rate must be a number between 0 and 100 with up to 4 decimal places.';
  } else if (taxEnabled && !rateResult.provided) {
    fieldErrors.taxRate = 'Tax rate is required when tax is enabled.';
  }

  const rawEffectiveFrom = typeof src.taxEffectiveFrom === 'string' ? src.taxEffectiveFrom.trim() : '';
  let taxEffectiveFrom = rawEffectiveFrom.length > 0 ? rawEffectiveFrom : null;
  if (taxEnabled && !taxEffectiveFrom) {
    fieldErrors.taxEffectiveFrom = 'Tax effective date is required when tax is enabled.';
  } else if (taxEffectiveFrom && !isValidIsoDate(taxEffectiveFrom)) {
    fieldErrors.taxEffectiveFrom = 'Tax effective date must be a valid YYYY-MM-DD date.';
  }

  const rawCurrency = typeof src.currencyCode === 'string' ? src.currencyCode.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(rawCurrency) || !ISO_4217_CURRENCIES.has(rawCurrency)) {
    fieldErrors.currencyCode = 'Currency code must be a valid ISO 4217 currency code (e.g. LKR, USD, EUR).';
  }

  const rawDateFormat = typeof src.dateFormat === 'string' ? src.dateFormat.trim() : '';
  if (!ALLOWED_DATE_FORMATS.has(rawDateFormat)) {
    fieldErrors.dateFormat = 'Date format must be DD/MM/YYYY, YYYY-MM-DD, or MM/DD/YYYY.';
  }

  const rawPaymentTerms = typeof src.paymentTerms === 'string' ? src.paymentTerms.trim() : '';
  const paymentTerms = rawPaymentTerms.length > 0 ? rawPaymentTerms : null;
  if (paymentTerms && paymentTerms.length > LIMITS.MAX_PAYMENT_TERMS_LEN) {
    fieldErrors.paymentTerms = `Payment terms cannot exceed ${LIMITS.MAX_PAYMENT_TERMS_LEN} characters.`;
  }

  const methodsResult = normalizePaymentMethods(src.paymentMethods);
  if (!methodsResult.valid) {
    fieldErrors.paymentMethods = 'Select at least one valid payment method (CASH, BANK_TRANSFER, CHEQUE, OTHER).';
  }

  const rawReason = typeof src.reason === 'string' ? src.reason.trim() : '';
  const reason = rawReason.length > 0 ? rawReason : null;
  if (reason && reason.length > LIMITS.MAX_REASON_LEN) {
    fieldErrors.reason = `Audit reason cannot exceed ${LIMITS.MAX_REASON_LEN} characters.`;
  }

  function cleanOptionalText(raw, maxLen, key, label) {
    const val = typeof raw === 'string' ? raw.trim() : '';
    if (!val) return null;
    if (val.length > maxLen) {
      fieldErrors[key] = `${label} cannot exceed ${maxLen} characters.`;
      return null;
    }
    return val;
  }

  const companyName = cleanOptionalText(src.companyName, LIMITS.MAX_COMPANY_NAME_LEN, 'companyName', 'Company name');
  const companyAddress = cleanOptionalText(src.companyAddress, LIMITS.MAX_COMPANY_ADDRESS_LEN, 'companyAddress', 'Company address');
  const companyPhone = cleanOptionalText(src.companyPhone, LIMITS.MAX_COMPANY_PHONE_LEN, 'companyPhone', 'Company phone');
  const companyEmail = cleanOptionalText(src.companyEmail, LIMITS.MAX_COMPANY_EMAIL_LEN, 'companyEmail', 'Company email');
  if (companyEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(companyEmail)) {
    fieldErrors.companyEmail = 'Company email must be a valid email address.';
  }
  const companyWebsite = cleanOptionalText(src.companyWebsite, LIMITS.MAX_COMPANY_WEBSITE_LEN, 'companyWebsite', 'Company website');
  if (companyWebsite && !/^https?:\/\/[^\s]+$/i.test(companyWebsite)) {
    fieldErrors.companyWebsite = 'Company website must start with http:// or https://.';
  }
  const companyTaxId = cleanOptionalText(src.companyTaxId, LIMITS.MAX_COMPANY_TAX_ID_LEN, 'companyTaxId', 'Company Tax ID / TIN');

  return {
    valid: Object.keys(fieldErrors).length === 0,
    value: {
      taxEnabled,
      taxName,
      taxRate: rateResult.valid ? rateResult.value : null,
      taxEffectiveFrom,
      currencyCode: rawCurrency,
      dateFormat: rawDateFormat,
      paymentTerms,
      paymentMethods: methodsResult.value,
      reason,
      companyName,
      companyAddress,
      companyPhone,
      companyEmail,
      companyWebsite,
      companyTaxId,
    },
    fieldErrors,
  };
}

module.exports = {
  ALLOWED_DATE_FORMATS,
  ALLOWED_PAYMENT_METHODS,
  ISO_4217_CURRENCIES,
  LIMITS,
  MAX_PG_BIGINT,
  parsePositiveInteger,
  parsePositiveBigIntString,
  validateFinanceSettings,
};
