'use strict';

const MONEY_PATTERN = /^(-)?(\d+)(?:\.(\d{1,2}))?$/;

/**
 * Formats a numeric/string monetary value into an exact 2-decimal string with
 * thousands separators using BigInt arithmetic (no IEEE-754 float drift).
 *
 * Returns null if the value cannot be parsed as a finite decimal with <= 2 dp.
 */
function formatExactDecimal(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return null;
  }
  const raw = typeof value === 'string' ? value.trim() : String(value);
  const match = MONEY_PATTERN.exec(raw);
  if (!match) {
    return null;
  }

  const sign = match[1] ? '-' : '';
  const wholeDigits = match[2].replace(/^0+(?=\d)/, '') || '0';
  const fracDigits = (match[3] || '').padEnd(2, '0');
  const withCommas = wholeDigits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${sign}${withCommas}.${fracDigits}`;
}

/**
 * Parses a decimal string with up to 2 decimal places into scaled BigInt cents.
 */
function parseExactScaled(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return null;
  }
  const raw = typeof value === 'string' ? value.trim() : String(value);
  const match = MONEY_PATTERN.exec(raw);
  if (!match) {
    return null;
  }
  const sign = match[1] ? -1n : 1n;
  const whole = BigInt(match[2]);
  const frac = BigInt((match[3] || '').padEnd(2, '0'));
  return sign * (whole * 100n + frac);
}

/**
 * Formats a monetary value with an explicit currency code.
 * NEVER fabricates 'LKR' when currencyCode is missing or invalid.
 */
function formatMoneyExact(currencyCode, value, { unspecifiedLabel = 'Unspecified currency' } = {}) {
  const formatted = formatExactDecimal(value);
  if (formatted === null) {
    return '—';
  }
  const cleanCurrency = typeof currencyCode === 'string' ? currencyCode.trim().toUpperCase() : '';
  if (/^[A-Z]{3}$/.test(cleanCurrency)) {
    return `${cleanCurrency} ${formatted}`;
  }
  return `${formatted} (${unspecifiedLabel})`;
}

/**
 * Formats a tax rate string cleanly without floating-point artifacts.
 */
function formatTaxRate(rate) {
  if (rate === null || rate === undefined || rate === '') {
    return null;
  }
  const raw = typeof rate === 'number' ? (Number.isFinite(rate) ? String(rate) : '') : String(rate).trim();
  if (!/^\d+(?:\.\d{1,4})?$/.test(raw)) {
    return null;
  }
  return raw.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
}

/**
 * Compares stored invoice balance_amount against (total_amount - effective_total_paid)
 * using exact BigInt arithmetic.
 */
function checkInvoiceBalanceIntegrity({ totalAmount, effectiveTotalPaid, balanceAmount }) {
  const total = parseExactScaled(totalAmount);
  const paid = parseExactScaled(effectiveTotalPaid);
  const balance = parseExactScaled(balanceAmount);
  if (total === null || paid === null || balance === null) {
    return { valid: false, reason: 'Invalid monetary value for balance integrity check' };
  }
  const expected = total - paid;
  if (expected !== balance) {
    return {
      valid: false,
      expectedBalance: formatExactDecimal(
        `${expected < 0n ? '-' : ''}${(expected < 0n ? -expected : expected) / 100n}.${((expected < 0n ? -expected : expected) % 100n).toString().padStart(2, '0')}`
      ),
      storedBalance: formatExactDecimal(balanceAmount),
      reason: 'Stored balance_amount does not equal total_amount - effective_total_paid',
    };
  }
  return { valid: true };
}

module.exports = {
  formatExactDecimal,
  parseExactScaled,
  formatMoneyExact,
  formatTaxRate,
  checkInvoiceBalanceIntegrity,
};
