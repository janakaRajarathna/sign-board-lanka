'use strict';

const MAX_ITEM_NAME_LEN = 150;
const MAX_DESCRIPTION_LEN = 2000;
const MAX_NOTES_LEN = 2000;
const MAX_REASON_LEN = 2000;
const MAX_NUMERIC_SCALED = 999999999999n; // NUMERIC(12,2): 9,999,999,999.99
const MAX_TOTAL_SCALED = 99999999999999n; // NUMERIC(14,2): 999,999,999,999.99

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

function todayColomboIso() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Colombo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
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

function parseTaxRateScaled4(value) {
  if (value === null || value === undefined || value === '') {
    return 0n;
  }
  const raw = typeof value === 'number' ? String(value) : String(value).trim();
  if (!/^\d+(?:\.\d{1,4})?$/.test(raw)) {
    return 0n;
  }
  const [wholePart, fracPart = ''] = raw.split('.');
  return BigInt(wholePart) * 10000n + BigInt(fracPart.padEnd(4, '0'));
}

function formatScaledDecimal(scaled) {
  const negative = scaled < 0n;
  const abs = negative ? -scaled : scaled;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

/**
 * Half-up rounding to 2 decimal places matching PostgreSQL ROUND(quantity * unit_price, 2).
 */
function computeLineTotalScaled(qtyScaled, unitPriceScaled) {
  return (qtyScaled * unitPriceScaled + 50n) / 100n;
}

/**
 * Half-up rounding to 2 decimal places matching PostgreSQL ROUND(subtotal * (tax_rate / 100), 2).
 * subtotalScaled is scale 2 (10^2); taxRateScaled4 is scale 4 (10^4).
 * Dividing by 100 (%) yields scale 8; converting to scale 2 divides by 10^6 with +500_000n.
 */
function computeTaxAmountScaled(subtotalScaled, taxRateScaled4) {
  if (subtotalScaled <= 0n || taxRateScaled4 <= 0n) {
    return 0n;
  }
  return (subtotalScaled * taxRateScaled4 + 500000n) / 1000000n;
}

function validateCreateQuotationInput({ projectId, budgetId, quotationDate, validUntil, quotationNotes } = {}) {
  const fieldErrors = {};

  const parsedProjectId = parsePositiveInteger(projectId);
  if (!parsedProjectId) {
    fieldErrors.projectId = 'Please select a valid project.';
  }

  const parsedBudgetId = parsePositiveInteger(budgetId);
  if (!parsedBudgetId) {
    fieldErrors.budgetId = 'Please select a valid approved budget.';
  }

  const rawDate = typeof quotationDate === 'string' && quotationDate.trim() !== ''
    ? quotationDate.trim()
    : todayColomboIso();
  if (!isValidIsoDate(rawDate)) {
    fieldErrors.quotationDate = 'Quotation date must be a valid YYYY-MM-DD date.';
  }

  let cleanValidUntil = null;
  if (validUntil !== undefined && validUntil !== null && String(validUntil).trim() !== '') {
    const trimmed = String(validUntil).trim();
    if (!isValidIsoDate(trimmed)) {
      fieldErrors.validUntil = 'Valid until must be a valid YYYY-MM-DD date.';
    } else if (!fieldErrors.quotationDate && trimmed < rawDate) {
      fieldErrors.validUntil = 'Valid until date cannot be earlier than quotation date.';
    } else {
      cleanValidUntil = trimmed;
    }
  }

  let cleanNotes = null;
  if (quotationNotes !== undefined && quotationNotes !== null) {
    if (typeof quotationNotes !== 'string') {
      fieldErrors.quotationNotes = 'Quotation notes must be text.';
    } else {
      const trimmed = quotationNotes.trim();
      if (trimmed.length > MAX_NOTES_LEN) {
        fieldErrors.quotationNotes = `Quotation notes cannot exceed ${MAX_NOTES_LEN} characters.`;
      } else if (trimmed.length > 0) {
        cleanNotes = trimmed;
      }
    }
  }

  return {
    valid: Object.keys(fieldErrors).length === 0,
    fieldErrors,
    value: {
      projectId: parsedProjectId,
      budgetId: parsedBudgetId,
      quotationDate: rawDate,
      validUntil: cleanValidUntil,
      quotationNotes: cleanNotes,
    },
  };
}

function validateHeaderUpdateInput({ quotationDate, validUntil, quotationNotes } = {}) {
  const fieldErrors = {};

  const rawDate = typeof quotationDate === 'string' ? quotationDate.trim() : '';
  if (!isValidIsoDate(rawDate)) {
    fieldErrors.quotationDate = 'Quotation date must be a valid YYYY-MM-DD date.';
  }

  let cleanValidUntil = null;
  if (validUntil !== undefined && validUntil !== null && String(validUntil).trim() !== '') {
    const trimmed = String(validUntil).trim();
    if (!isValidIsoDate(trimmed)) {
      fieldErrors.validUntil = 'Valid until must be a valid YYYY-MM-DD date.';
    } else if (!fieldErrors.quotationDate && trimmed < rawDate) {
      fieldErrors.validUntil = 'Valid until date cannot be earlier than quotation date.';
    } else {
      cleanValidUntil = trimmed;
    }
  }

  let cleanNotes = null;
  if (quotationNotes !== undefined && quotationNotes !== null) {
    if (typeof quotationNotes !== 'string') {
      fieldErrors.quotationNotes = 'Quotation notes must be text.';
    } else {
      const trimmed = quotationNotes.trim();
      if (trimmed.length > MAX_NOTES_LEN) {
        fieldErrors.quotationNotes = `Quotation notes cannot exceed ${MAX_NOTES_LEN} characters.`;
      } else if (trimmed.length > 0) {
        cleanNotes = trimmed;
      }
    }
  }

  return {
    valid: Object.keys(fieldErrors).length === 0,
    fieldErrors,
    value: {
      quotationDate: rawDate,
      validUntil: cleanValidUntil,
      quotationNotes: cleanNotes,
    },
  };
}

function validateQuotationItemInput({ itemName, description, quantity, unitPrice } = {}) {
  const fieldErrors = {};

  const cleanItemName = typeof itemName === 'string' ? itemName.trim() : '';
  if (!cleanItemName) {
    fieldErrors.itemName = 'Item name is required.';
  } else if (cleanItemName.length > MAX_ITEM_NAME_LEN) {
    fieldErrors.itemName = `Item name must not exceed ${MAX_ITEM_NAME_LEN} characters.`;
  }

  let cleanDescription = null;
  if (description !== undefined && description !== null) {
    if (typeof description !== 'string') {
      fieldErrors.description = 'Description must be text.';
    } else {
      const trimmed = description.trim();
      if (trimmed.length > MAX_DESCRIPTION_LEN) {
        fieldErrors.description = `Description must not exceed ${MAX_DESCRIPTION_LEN} characters.`;
      } else if (trimmed.length > 0) {
        cleanDescription = trimmed;
      }
    }
  }

  const qtyScaled = parseScaledDecimal(quantity, { allowZero: false });
  if (qtyScaled === null) {
    fieldErrors.quantity = 'Quantity must be greater than 0 with up to 2 decimal places.';
  }

  const unitPriceScaled = parseScaledDecimal(unitPrice, { allowZero: true });
  if (unitPriceScaled === null) {
    fieldErrors.unitPrice = 'Unit price must be 0 or greater with up to 2 decimal places.';
  }

  let totalPriceScaled = null;
  if (qtyScaled !== null && unitPriceScaled !== null) {
    totalPriceScaled = computeLineTotalScaled(qtyScaled, unitPriceScaled);
    if (totalPriceScaled > MAX_TOTAL_SCALED) {
      fieldErrors.unitPrice = 'Line total exceeds maximum allowed amount.';
    }
  }

  return {
    valid: Object.keys(fieldErrors).length === 0,
    fieldErrors,
    value: {
      itemName: cleanItemName,
      description: cleanDescription,
      quantity: qtyScaled !== null ? formatScaledDecimal(qtyScaled) : null,
      unitPrice: unitPriceScaled !== null ? formatScaledDecimal(unitPriceScaled) : null,
      totalPrice: totalPriceScaled !== null ? formatScaledDecimal(totalPriceScaled) : null,
      totalPriceScaled,
    },
  };
}

function validateRevisionReason(reason) {
  if (typeof reason !== 'string' || reason.trim().length === 0) {
    return { valid: false, error: 'A revision reason is required when requesting quotation revisions.', value: null };
  }
  const trimmed = reason.trim();
  if (trimmed.length > MAX_REASON_LEN) {
    return { valid: false, error: `Revision reason cannot exceed ${MAX_REASON_LEN} characters.`, value: null };
  }
  return { valid: true, error: null, value: trimmed };
}

function validateCustomerRejectionReason(reason) {
  if (reason === undefined || reason === null) {
    return { valid: true, error: null, value: null };
  }
  if (typeof reason !== 'string') {
    return { valid: false, error: 'Customer rejection reason must be text.', value: null };
  }
  const trimmed = reason.trim();
  if (trimmed.length > MAX_REASON_LEN) {
    return { valid: false, error: `Customer rejection reason cannot exceed ${MAX_REASON_LEN} characters.`, value: null };
  }
  return { valid: true, error: null, value: trimmed.length > 0 ? trimmed : null };
}

const CUSTOMER_DECISION_SOURCES = new Set(['EMAIL', 'PHONE', 'IN_PERSON', 'OTHER']);
const CUSTOMER_DECISION_SOURCE_LABELS = Object.freeze({
  EMAIL: 'Email',
  PHONE: 'Telephone',
  IN_PERSON: 'In person',
  OTHER: 'Other',
});
const COLOMBO_OFFSET_MS = 330 * 60 * 1000;

function parseColomboDateTimeLocal(rawValue) {
  if (typeof rawValue !== 'string' || rawValue.trim() === '') {
    return { valid: false, error: 'Customer decision received date and time is required.', value: null };
  }
  const trimmed = rawValue.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
  if (!match) {
    return { valid: false, error: 'Decision received date and time must be a valid YYYY-MM-DDTHH:MM value.', value: null };
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] !== undefined ? Number(match[6]) : 0;

  if (hour > 23 || minute > 59 || second > 59) {
    return { valid: false, error: 'Decision received time is invalid.', value: null };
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
    return { valid: false, error: 'Decision received date and time is not a valid calendar date.', value: null };
  }

  const utcMs = dtCheck.getTime() - COLOMBO_OFFSET_MS;
  if (utcMs > Date.now()) {
    return { valid: false, error: 'Customer decision received date and time cannot be in the future.', value: null };
  }

  const isoColombo = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${String(second).padStart(2, '0')}+05:30`;
  return { valid: true, error: null, value: isoColombo };
}

function validateCustomerDecisionInput({
  customerDecisionSource,
  customerDecisionReceivedAt,
  customerDecisionNotes,
  customerRejectionReason,
  requireRejectionReason = false,
} = {}) {
  const fieldErrors = {};

  const cleanSource = typeof customerDecisionSource === 'string'
    ? customerDecisionSource.trim().toUpperCase()
    : '';
  if (!CUSTOMER_DECISION_SOURCES.has(cleanSource)) {
    fieldErrors.customerDecisionSource = 'Please select a valid customer decision source (Email, Telephone, In person, or Other).';
  }

  const receivedCheck = parseColomboDateTimeLocal(customerDecisionReceivedAt);
  if (!receivedCheck.valid) {
    fieldErrors.customerDecisionReceivedAt = receivedCheck.error;
  }

  let cleanNotes = null;
  if (customerDecisionNotes !== undefined && customerDecisionNotes !== null) {
    if (typeof customerDecisionNotes !== 'string') {
      fieldErrors.customerDecisionNotes = 'Decision notes must be text.';
    } else {
      const trimmed = customerDecisionNotes.trim();
      if (trimmed.length > MAX_NOTES_LEN) {
        fieldErrors.customerDecisionNotes = `Decision notes cannot exceed ${MAX_NOTES_LEN} characters.`;
      } else if (trimmed.length > 0) {
        cleanNotes = trimmed;
      }
    }
  }

  let cleanReason = null;
  if (requireRejectionReason) {
    if (typeof customerRejectionReason !== 'string' || customerRejectionReason.trim().length === 0) {
      fieldErrors.customerRejectionReason = 'A rejection reason is required when recording customer rejection.';
    } else {
      const trimmedReason = customerRejectionReason.trim();
      if (trimmedReason.length > MAX_REASON_LEN) {
        fieldErrors.customerRejectionReason = `Customer rejection reason cannot exceed ${MAX_REASON_LEN} characters.`;
      } else {
        cleanReason = trimmedReason;
      }
    }
  }

  return {
    valid: Object.keys(fieldErrors).length === 0,
    fieldErrors,
    value: {
      customerDecisionSource: CUSTOMER_DECISION_SOURCES.has(cleanSource) ? cleanSource : null,
      customerDecisionReceivedAt: receivedCheck.valid ? receivedCheck.value : null,
      customerDecisionNotes: cleanNotes,
      customerRejectionReason: cleanReason,
    },
  };
}

module.exports = {
  MAX_ITEM_NAME_LEN,
  MAX_DESCRIPTION_LEN,
  MAX_NOTES_LEN,
  MAX_REASON_LEN,
  MAX_NUMERIC_SCALED,
  MAX_TOTAL_SCALED,
  CUSTOMER_DECISION_SOURCES,
  CUSTOMER_DECISION_SOURCE_LABELS,
  parsePositiveInteger,
  isValidIsoDate,
  todayColomboIso,
  parseScaledDecimal,
  parseTaxRateScaled4,
  formatScaledDecimal,
  computeLineTotalScaled,
  computeTaxAmountScaled,
  validateCreateQuotationInput,
  validateHeaderUpdateInput,
  validateQuotationItemInput,
  validateRevisionReason,
  validateCustomerRejectionReason,
  parseColomboDateTimeLocal,
  validateCustomerDecisionInput,
};
