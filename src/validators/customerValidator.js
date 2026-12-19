'use strict';

const DEFAULT_PAGE_SIZE = 15;
const MAX_PAGE_SIZE = 100;
const MAX_SEARCH_LENGTH = 200;
const VALID_STATUSES = new Set(['ACTIVE', 'INACTIVE', 'ALL']);

/**
 * Parses a positive safe integer from number or numeric string.
 *
 * @param {*} value
 * @returns {number|null}
 */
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

/**
 * Validates a route :customerId parameter.
 *
 * @param {*} value
 * @returns {{ valid: boolean, customerId: number|null, error: string|null }}
 */
function validateCustomerId(value) {
  const parsed = parsePositiveInteger(value);
  if (!parsed) {
    return { valid: false, customerId: null, error: 'Invalid customer ID.' };
  }
  return { valid: true, customerId: parsed, error: null };
}

/**
 * Sanitizes and normalizes query parameters for GET /customers.
 * Defaults status to 'ACTIVE', page to 1, and pageSize to 15 (max 100).
 *
 * @param {Object} query
 * @returns {{ search: string, status: string, page: number, pageSize: number }}
 */
function validateListCustomersQuery(query) {
  const raw = query && typeof query === 'object' && !Array.isArray(query) ? query : {};

  const search = typeof raw.search === 'string'
    ? raw.search.trim().slice(0, MAX_SEARCH_LENGTH)
    : '';

  const rawStatus = typeof raw.status === 'string' ? raw.status.trim().toUpperCase() : '';
  const status = VALID_STATUSES.has(rawStatus) ? rawStatus : 'ACTIVE';

  const page = parsePositiveInteger(raw.page) || 1;

  let pageSize = parsePositiveInteger(raw.pageSize) || DEFAULT_PAGE_SIZE;
  if (pageSize > MAX_PAGE_SIZE) {
    pageSize = MAX_PAGE_SIZE;
  }

  return { search, status, page, pageSize };
}

module.exports = {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  MAX_SEARCH_LENGTH,
  VALID_STATUSES,
  parsePositiveInteger,
  validateCustomerId,
  validateListCustomersQuery,
};
