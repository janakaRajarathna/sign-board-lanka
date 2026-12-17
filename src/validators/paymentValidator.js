'use strict';

const MAX_REFERENCE_NUMBER_LEN = 150;
const MAX_NOTES_LEN = 2000;
const MAX_REASON_LEN = 2000;
const MAX_NUMERIC_SCALED = 999999999999n; // NUMERIC(12,2): 9,999,999,999.99
const MAX_PG_BIGINT = 9223372036854775807n;
const COLOMBO_OFFSET_MS = 330 * 60 * 1000;

const PAYMENT_TYPES = Object.freeze(new Set(['ADVANCE', 'FINAL']));
const PAYMENT_METHODS = Object.freeze(new Set(['CASH', 'BANK_TRANSFER', 'CHEQUE', 'OTHER']));

const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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

function parseScaledDecimal(value, { allowZero = false, maxScaled = MAX_NUMERIC_SCALED } = {}) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return null;
  }
  const raw = typeof value === 'string' ? value.trim() : String(value);
  if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) {
    return null;
  }
  const [wholePart, fracPart = ''] = raw.split('.');
  const paddedFrac = fracPart.padEnd(2, '0');
  const scaled = BigInt(wholePart) * 100n + BigInt(paddedFrac);
  if (scaled > maxScaled) {
    return null;
  }
  if (allowZero ? scaled < 0n : scaled <= 0n) {
    return null;
  }
  return scaled;
}

function formatScaledDecimal(scaled) {
  const negative = scaled < 0n;
  const abs = negative ? -scaled : scaled;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

function parseUuidV4(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!UUID_V4_REGEX.test(trimmed)) {
    return null;
  }
  return trimmed.toLowerCase();
}

/**
 * Validates optional payment date/time in Asia/Colombo (+05:30).
 * Accepts 'YYYY-MM-DD', 'YYYY-MM-DDTHH:MM', 'YYYY-MM-DDTHH:MM:SS'
 * (with 'T' or space separator, and optional '+05:30' suffix).
 *
 * @param {string|null|undefined} rawValue
 * @returns {{ valid: boolean, error: string|null, value: string|null }}
 */
function parseOptionalColomboPaymentDate(rawValue) {
  if (rawValue === undefined || rawValue === null) {
    return { valid: true, error: null, value: null };
  }
  if (typeof rawValue !== 'string') {
    return { valid: false, error: 'Payment date and time must be a valid date/time string.', value: null };
  }
  const trimmed = rawValue.trim();
  if (trimmed === '') {
    return { valid: true, error: null, value: null };
  }

  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\+05:30)?)?$/.exec(trimmed);
  if (!match) {
    return {
      valid: false,
      error: 'Payment date and time must be a valid YYYY-MM-DD or YYYY-MM-DDTHH:MM value.',
      value: null,
    };
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] !== undefined ? Number(match[4]) : 0;
  const minute = match[5] !== undefined ? Number(match[5]) : 0;
  const second = match[6] !== undefined ? Number(match[6]) : 0;

  if (hour > 23 || minute > 59 || second > 59) {
    return { valid: false, error: 'Payment time is invalid.', value: null };
  }

  const dtCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    dtCheck.getUTCFullYear() !== year ||
    dtCheck.getUTCMonth() !== month - 1 ||
    dtCheck.getUTCDate() !== day ||
    dtCheck.getUTCHours() !== hour ||
    dtCheck.getUTCMinutes() !== minute ||
    dtCheck.getUTCSeconds() !== second
  ) {
    return { valid: false, error: 'Payment date and time is not a valid calendar date.', value: null };
  }

  const utcMs = dtCheck.getTime() - COLOMBO_OFFSET_MS;
  if (utcMs > Date.now()) {
    return { valid: false, error: 'Payment date and time cannot be in the future.', value: null };
  }

  const pad = (n) => String(n).padStart(2, '0');
  const isoColombo = `${match[1]}-${match[2]}-${match[3]}T${pad(hour)}:${pad(minute)}:${pad(second)}+05:30`;
  return { valid: true, error: null, value: isoColombo };
}

function validateOptionalText(value, { label, maxLen }) {
  if (value === undefined || value === null) {
    return { valid: true, error: null, value: null };
  }
  if (typeof value !== 'string') {
    return { valid: false, error: `${label} must be text.`, value: null };
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen) {
    return { valid: false, error: `${label} cannot exceed ${maxLen} characters.`, value: null };
  }
  return { valid: true, error: null, value: trimmed.length > 0 ? trimmed : null };
}

function validateReversalReason(reason) {
  if (typeof reason !== 'string' || reason.trim().length === 0) {
    return {
      valid: false,
      error: 'A reversal reason is required.',
      value: null,
    };
  }
  const trimmed = reason.trim();
  if (trimmed.length > MAX_REASON_LEN) {
    return {
      valid: false,
      error: `Reversal reason cannot exceed ${MAX_REASON_LEN} characters.`,
      value: null,
    };
  }
  return { valid: true, error: null, value: trimmed };
}

function validateReversalReviewNotes(reviewNotes) {
  return validateOptionalText(reviewNotes, {
    label: 'Review notes',
    maxLen: MAX_NOTES_LEN,
  });
}

function validateRecordPaymentInput(input = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const fieldErrors = {};

  const parsedProjectId = parsePositiveBigIntString(src.projectId);
  if (!parsedProjectId) {
    fieldErrors.projectId = 'Please select a valid project.';
  }

  const amountScaled = parseScaledDecimal(src.amount, {
    allowZero: false,
    maxScaled: MAX_NUMERIC_SCALED,
  });
  if (amountScaled === null) {
    fieldErrors.amount = 'Payment amount must be greater than 0 with up to 2 decimal places.';
  }

  const cleanPaymentType = typeof src.paymentType === 'string'
    ? src.paymentType.trim().toUpperCase()
    : '';
  if (!PAYMENT_TYPES.has(cleanPaymentType)) {
    fieldErrors.paymentType = 'Payment type must be ADVANCE or FINAL.';
  }

  const cleanPaymentMethod = typeof src.paymentMethod === 'string'
    ? src.paymentMethod.trim().toUpperCase()
    : '';
  if (!PAYMENT_METHODS.has(cleanPaymentMethod)) {
    fieldErrors.paymentMethod = 'Payment method must be CASH, BANK_TRANSFER, CHEQUE, or OTHER.';
  }

  const dateCheck = parseOptionalColomboPaymentDate(src.paymentDate);
  if (!dateCheck.valid) {
    fieldErrors.paymentDate = dateCheck.error;
  }

  const referenceCheck = validateOptionalText(src.referenceNumber, {
    label: 'Reference number',
    maxLen: MAX_REFERENCE_NUMBER_LEN,
  });
  if (!referenceCheck.valid) {
    fieldErrors.referenceNumber = referenceCheck.error;
  }

  const notesCheck = validateOptionalText(src.notes, {
    label: 'Payment notes',
    maxLen: MAX_NOTES_LEN,
  });
  if (!notesCheck.valid) {
    fieldErrors.notes = notesCheck.error;
  }

  const cleanIdempotencyKey = parseUuidV4(src.idempotencyKey);
  if (!cleanIdempotencyKey) {
    fieldErrors.idempotencyKey = 'A valid UUID v4 idempotency key is required.';
  }

  return {
    valid: Object.keys(fieldErrors).length === 0,
    fieldErrors,
    value: {
      projectId: parsedProjectId,
      amount: amountScaled !== null ? formatScaledDecimal(amountScaled) : null,
      amountScaled,
      paymentType: PAYMENT_TYPES.has(cleanPaymentType) ? cleanPaymentType : null,
      paymentMethod: PAYMENT_METHODS.has(cleanPaymentMethod) ? cleanPaymentMethod : null,
      paymentDate: dateCheck.valid ? dateCheck.value : null,
      referenceNumber: referenceCheck.valid ? referenceCheck.value : null,
      notes: notesCheck.valid ? notesCheck.value : null,
      idempotencyKey: cleanIdempotencyKey,
    },
  };
}

function validateRequestReversalInput(input = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const fieldErrors = {};

  const parsedProjectId = parsePositiveBigIntString(src.projectId);
  if (!parsedProjectId) {
    fieldErrors.projectId = 'Please select a valid project.';
  }

  const parsedPaymentId = parsePositiveBigIntString(src.paymentId);
  if (!parsedPaymentId) {
    fieldErrors.paymentId = 'Please select a valid payment.';
  }

  const reasonCheck = validateReversalReason(src.reason);
  if (!reasonCheck.valid) {
    fieldErrors.reason = reasonCheck.error;
  }

  return {
    valid: Object.keys(fieldErrors).length === 0,
    fieldErrors,
    value: {
      projectId: parsedProjectId,
      paymentId: parsedPaymentId,
      reason: reasonCheck.valid ? reasonCheck.value : null,
    },
  };
}

function validateReviewReversalInput(input = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const fieldErrors = {};

  const reviewNotesCheck = validateReversalReviewNotes(src.reviewNotes);
  if (!reviewNotesCheck.valid) {
    fieldErrors.reviewNotes = reviewNotesCheck.error;
  }

  return {
    valid: Object.keys(fieldErrors).length === 0,
    fieldErrors,
    value: {
      reviewNotes: reviewNotesCheck.valid ? reviewNotesCheck.value : null,
    },
  };
}

module.exports = {
  MAX_REFERENCE_NUMBER_LEN,
  MAX_NOTES_LEN,
  MAX_REASON_LEN,
  MAX_NUMERIC_SCALED,
  MAX_PG_BIGINT,
  PAYMENT_TYPES,
  PAYMENT_METHODS,
  parsePositiveInteger,
  parsePositiveBigIntString,
  parseScaledDecimal,
  formatScaledDecimal,
  parseUuidV4,
  parseOptionalColomboPaymentDate,
  validateReversalReason,
  validateReversalReviewNotes,
  validateRecordPaymentInput,
  validateRequestReversalInput,
  validateReviewReversalInput,
};
