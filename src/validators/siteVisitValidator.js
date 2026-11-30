'use strict';

const LIMITS = {
  SITE_ADDRESS: 1000,
  TIME_SLOT: 100,
  REQUIREMENTS: 4000,
  MEASUREMENTS: 4000,
  VISIT_NOTES: 4000,
  CANCELLATION_REASON: 500,
  MAX_PHOTOS: 5,
  MAX_PHOTO_SIZE_BYTES: 5 * 1024 * 1024, // 5 MB
};

const VALID_VISIT_STATUSES = new Set(['SCHEDULED', 'COMPLETED', 'CANCELLED']);
const EDITABLE_VISIT_STATUSES = new Set(['SCHEDULED', 'COMPLETED']);

const ALLOWED_PHOTO_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_PHOTO_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

const MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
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

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Parses a date or datetime string in Asia/Colombo (+05:30) timezone.
 * Accepts 'YYYY-MM-DD' or 'YYYY-MM-DDTHH:mm' (or with seconds).
 * Validates that the calendar date is real (e.g., rejects 2026-02-30).
 *
 * @param {string} raw
 * @returns {{ valid: boolean, isoString: string|null, dateInput: string }}
 */
function parseColomboVisitDate(raw) {
  const value = cleanString(raw);
  if (!value) {
    return { valid: false, isoString: null, dateInput: '' };
  }

  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(value);
  if (!match) {
    return { valid: false, isoString: null, dateInput: value };
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] !== undefined ? Number(match[4]) : 9;
  const minute = match[5] !== undefined ? Number(match[5]) : 0;
  const second = match[6] !== undefined ? Number(match[6]) : 0;

  if (
    month < 1 || month > 12 ||
    day < 1 || day > 31 ||
    hour < 0 || hour > 23 ||
    minute < 0 || minute > 59 ||
    second < 0 || second > 59
  ) {
    return { valid: false, isoString: null, dateInput: value };
  }

  // Verify calendar date doesn't roll over (e.g., Feb 30 -> Mar 2)
  const utcCheck = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  if (
    utcCheck.getUTCFullYear() !== year ||
    utcCheck.getUTCMonth() !== month - 1 ||
    utcCheck.getUTCDate() !== day
  ) {
    return { valid: false, isoString: null, dateInput: value };
  }

  const pad = (n) => String(n).padStart(2, '0');
  const isoString = `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}+05:30`;
  const parsed = new Date(isoString);
  if (Number.isNaN(parsed.getTime())) {
    return { valid: false, isoString: null, dateInput: value };
  }

  return {
    valid: true,
    isoString: parsed.toISOString(),
    dateInput: `${year}-${pad(month)}-${pad(day)}`,
  };
}

/**
 * Formats a timestamp/Date as YYYY-MM-DD in Asia/Colombo.
 *
 * @param {Date|string|null} val
 * @returns {string}
 */
function formatDateInputColombo(val) {
  if (!val) return '';
  const dt = val instanceof Date ? val : new Date(val);
  if (Number.isNaN(dt.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Colombo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(dt);
}

/**
 * Validates create or edit input for a Site Visit.
 *
 * @param {Object} body
 * @param {Object} [options]
 * @param {'create'|'edit'} [options.mode='create']
 * @param {string} [options.currentStatus='SCHEDULED']
 * @returns {{ valid: boolean, errors: Object<string, string>, formValues: Object, data: Object|null }}
 */
function validateSiteVisitInput(body, { mode = 'create', currentStatus = 'SCHEDULED' } = {}) {
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const errors = {};

  const visitDateRaw = cleanString(raw.visitDate);
  const siteAddress = cleanString(raw.siteAddress);
  const timeSlot = cleanString(raw.timeSlot);
  const requirements = cleanString(raw.requirements);
  const measurements = cleanString(raw.measurements);
  const visitNotes = cleanString(raw.visitNotes);
  const requestedStatusRaw = cleanString(raw.visitStatus);

  const parsedDate = parseColomboVisitDate(visitDateRaw);
  if (!visitDateRaw) {
    errors.visitDate = 'Visit date is required.';
  } else if (!parsedDate.valid) {
    errors.visitDate = 'Please enter a valid visit date.';
  }

  if (!siteAddress) {
    errors.siteAddress = 'Site address is required.';
  } else if (siteAddress.length > LIMITS.SITE_ADDRESS) {
    errors.siteAddress = `Site address must not exceed ${LIMITS.SITE_ADDRESS} characters.`;
  }

  if (timeSlot.length > LIMITS.TIME_SLOT) {
    errors.timeSlot = `Time slot must not exceed ${LIMITS.TIME_SLOT} characters.`;
  }

  if (requirements.length > LIMITS.REQUIREMENTS) {
    errors.requirements = `Requirements must not exceed ${LIMITS.REQUIREMENTS} characters.`;
  }

  if (measurements.length > LIMITS.MEASUREMENTS) {
    errors.measurements = `Measurements must not exceed ${LIMITS.MEASUREMENTS} characters.`;
  }

  if (visitNotes.length > LIMITS.VISIT_NOTES) {
    errors.visitNotes = `Visit notes must not exceed ${LIMITS.VISIT_NOTES} characters.`;
  }

  let resolvedStatus = mode === 'create' ? 'SCHEDULED' : currentStatus;
  if (mode === 'edit' && requestedStatusRaw) {
    if (!EDITABLE_VISIT_STATUSES.has(requestedStatusRaw)) {
      errors.visitStatus = 'Invalid visit status.';
    } else if (currentStatus === 'COMPLETED' && requestedStatusRaw === 'SCHEDULED') {
      errors.visitStatus = 'A completed site visit cannot be reverted to scheduled.';
    } else {
      resolvedStatus = requestedStatusRaw;
    }
  }

  const formValues = {
    visitDate: parsedDate.dateInput || visitDateRaw,
    siteAddress,
    timeSlot,
    requirements,
    measurements,
    visitNotes,
    visitStatus: resolvedStatus,
  };

  const valid = Object.keys(errors).length === 0;
  return {
    valid,
    errors,
    formValues,
    data: valid
      ? {
          visitDate: parsedDate.isoString,
          siteAddress,
          timeSlot: timeSlot || null,
          requirements: requirements || null,
          measurements: measurements || null,
          visitNotes: visitNotes || null,
          visitStatus: resolvedStatus,
        }
      : null,
  };
}

/**
 * Validates site visit cancellation input (mandatory reason).
 *
 * @param {Object} body
 * @returns {{ valid: boolean, errors: Object<string, string>, data: { reason: string }|null }}
 */
function validateCancelSiteVisitInput(body) {
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const reason = cleanString(raw.reason);
  const errors = {};

  if (!reason) {
    errors.reason = 'Cancellation reason is required.';
  } else if (reason.length > LIMITS.CANCELLATION_REASON) {
    errors.reason = `Cancellation reason must not exceed ${LIMITS.CANCELLATION_REASON} characters.`;
  }

  const valid = Object.keys(errors).length === 0;
  return {
    valid,
    errors,
    data: valid ? { reason } : null,
  };
}

/**
 * Inspects file magic bytes to verify actual image format (JPEG, PNG, WebP).
 *
 * @param {Buffer} buffer
 * @returns {'image/jpeg'|'image/png'|'image/webp'|null}
 */
function detectImageMagicBytes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    return null;
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  // WebP: "RIFF" at 0..3 and "WEBP" at 8..11
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }

  return null;
}

module.exports = {
  LIMITS,
  VALID_VISIT_STATUSES,
  EDITABLE_VISIT_STATUSES,
  ALLOWED_PHOTO_MIME_TYPES,
  ALLOWED_PHOTO_EXTENSIONS,
  MIME_TO_EXT,
  parsePositiveInteger,
  cleanString,
  parseColomboVisitDate,
  formatDateInputColombo,
  validateSiteVisitInput,
  validateCancelSiteVisitInput,
  detectImageMagicBytes,
};
