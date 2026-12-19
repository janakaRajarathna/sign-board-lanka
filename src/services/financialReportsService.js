'use strict';

const db = require('../config/database');
const { FinanceError, mapFinanceDbError } = require('./financeFoundationService');
const {
  parseScaledDecimal,
  formatScaledDecimal,
  parsePositiveBigIntString,
} = require('../validators/paymentValidator');
const { todayColomboIso } = require('../validators/quotationValidator');

const ALLOWED_FINANCE_ROLES = Object.freeze(new Set(['OWNER', 'ACCOUNTS']));
const ALLOWED_TIMEFRAMES = Object.freeze(
  new Set(['today', 'week', 'month', 'prev_month', 'year', 'all', 'custom'])
);
const ALLOWED_OUTSTANDING_MODES = Object.freeze(new Set(['CURRENT', 'HISTORICAL']));
const MAX_TOTAL_SCALED = 99999999999999n;
const MAX_PG_BIGINT = 9223372036854775807n;
const DEFAULT_PAGE_SIZE = 15;
const MAX_PAGE_SIZE = 100;
const MAX_PAGE = 100000;
const MAX_SEARCH_LENGTH = 150;
const MAX_EXPORT_ROWS = 50000;
const UNKNOWN_CURRENCY_KEY = '__UNKNOWN__';
const UNKNOWN_CURRENCY_LABEL = 'Unknown currency';

function normalizeBigIntId(value, fieldName = 'identifier') {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value <= 0 || !Number.isSafeInteger(value)) {
      throw new FinanceError(`Invalid ${fieldName}: number must be a positive safe integer.`, {
        statusCode: 400,
      });
    }
    return value;
  }
  if (typeof value === 'bigint') {
    if (value <= 0n || value > MAX_PG_BIGINT) {
      throw new FinanceError(`Invalid ${fieldName}: value must be a positive PostgreSQL BIGINT.`, {
        statusCode: 400,
      });
    }
    return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) {
      throw new FinanceError(`Invalid ${fieldName}: string must be a positive integer.`, {
        statusCode: 400,
      });
    }
    const asBigInt = BigInt(trimmed);
    if (asBigInt > MAX_PG_BIGINT) {
      throw new FinanceError(`Invalid ${fieldName}: exceeds PostgreSQL BIGINT maximum.`, {
        statusCode: 400,
      });
    }
    return asBigInt <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(asBigInt) : trimmed;
  }
  throw new FinanceError(`Invalid ${fieldName}.`, { statusCode: 400 });
}

function normalizeOptionalBigIntId(value, fieldName = 'identifier') {
  if (value === null || value === undefined) {
    return null;
  }
  return normalizeBigIntId(value, fieldName);
}

function assertAuthorizedActor(userId, userRole) {
  const actorId = parsePositiveBigIntString(userId);
  if (!actorId) {
    throw new FinanceError('Unauthorized: valid authenticated user is required.', { statusCode: 401 });
  }
  if (typeof userRole !== 'string' || !ALLOWED_FINANCE_ROLES.has(userRole)) {
    throw new FinanceError('Forbidden: insufficient role for Financial Reports.', { statusCode: 403 });
  }
  return actorId;
}

function parseMoneyScaled(value, fieldName = 'amount') {
  const scaled = parseScaledDecimal(value, { allowZero: true, maxScaled: MAX_TOTAL_SCALED });
  if (scaled === null) {
    throw new FinanceError(`Invalid monetary value in database for ${fieldName}.`, {
      statusCode: 500,
    });
  }
  return scaled;
}

function computeRemainingScaled(limitScaled, effectivePaidScaled) {
  if (typeof limitScaled !== 'bigint' || typeof effectivePaidScaled !== 'bigint') {
    throw new FinanceError('Invalid monetary values for remaining balance calculation.', {
      statusCode: 500,
    });
  }
  return limitScaled > effectivePaidScaled ? limitScaled - effectivePaidScaled : 0n;
}

function normalizeCurrency(currencyCode) {
  if (typeof currencyCode === 'string' && currencyCode.trim() !== '') {
    const clean = currencyCode.trim().toUpperCase();
    return {
      key: clean,
      currencyCode: clean,
      currencyLabel: clean,
    };
  }
  return {
    key: UNKNOWN_CURRENCY_KEY,
    currencyCode: null,
    currencyLabel: UNKNOWN_CURRENCY_LABEL,
  };
}

function validateIsoDate(value, fieldName = 'date') {
  if (typeof value !== 'string') {
    throw new FinanceError(`Invalid ${fieldName}. Expected YYYY-MM-DD.`, { statusCode: 400 });
  }
  const trimmed = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) {
    throw new FinanceError(`Invalid ${fieldName}. Expected YYYY-MM-DD.`, { statusCode: 400 });
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    throw new FinanceError(`Invalid ${fieldName}: not a valid calendar date.`, { statusCode: 400 });
  }
  return trimmed;
}

function formatUtcDateOnly(date) {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function resolveDateRange({ timeframe = 'month', startDate = null, endDate = null } = {}) {
  const cleanTf =
    typeof timeframe === 'string' && timeframe.trim() !== ''
      ? timeframe.trim().toLowerCase()
      : 'month';

  if (!ALLOWED_TIMEFRAMES.has(cleanTf)) {
    throw new FinanceError(
      'Invalid timeframe. Expected today, week, month, prev_month, year, all, or custom.',
      { statusCode: 400 }
    );
  }

  if (cleanTf === 'custom') {
    if (!startDate || !endDate) {
      throw new FinanceError('Custom timeframe requires both startDate and endDate (YYYY-MM-DD).', {
        statusCode: 400,
      });
    }
    const validStart = validateIsoDate(startDate, 'startDate');
    const validEnd = validateIsoDate(endDate, 'endDate');
    if (validStart > validEnd) {
      throw new FinanceError('startDate must be on or before endDate.', { statusCode: 400 });
    }
    return { timeframe: cleanTf, startDate: validStart, endDate: validEnd };
  }

  const todayIso = validateIsoDate(todayColomboIso(), 'todayColombo');
  const [yStr, mStr, dStr] = todayIso.split('-');
  const year = Number(yStr);
  const monthIndex = Number(mStr) - 1;
  const day = Number(dStr);
  const todayUtc = new Date(Date.UTC(year, monthIndex, day));

  let start;
  let end;

  if (cleanTf === 'today') {
    start = todayUtc;
    end = todayUtc;
  } else if (cleanTf === 'week') {
    start = new Date(todayUtc);
    start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
    end = new Date(start);
    end.setUTCDate(end.getUTCDate() + 6);
  } else if (cleanTf === 'month') {
    start = new Date(Date.UTC(year, monthIndex, 1));
    end = new Date(Date.UTC(year, monthIndex + 1, 0));
  } else if (cleanTf === 'prev_month') {
    start = new Date(Date.UTC(year, monthIndex - 1, 1));
    end = new Date(Date.UTC(year, monthIndex, 0));
  } else if (cleanTf === 'year') {
    start = new Date(Date.UTC(year, 0, 1));
    end = new Date(Date.UTC(year, 11, 31));
  } else {
    // 'all'
    start = new Date(Date.UTC(2000, 0, 1));
    end = new Date(Date.UTC(2099, 11, 31));
  }

  return {
    timeframe: cleanTf,
    startDate: formatUtcDateOnly(start),
    endDate: formatUtcDateOnly(end),
  };
}

function normalizeOutstandingMode(mode = 'CURRENT') {
  if (mode === undefined || mode === null || String(mode).trim() === '') {
    return 'CURRENT';
  }
  const clean = String(mode).trim().toUpperCase();
  if (!ALLOWED_OUTSTANDING_MODES.has(clean)) {
    throw new FinanceError('Invalid outstanding report mode. Expected CURRENT or HISTORICAL.', {
      statusCode: 400,
    });
  }
  return clean;
}

function normalizeSearch(search) {
  if (search === undefined || search === null) {
    return '';
  }
  if (typeof search !== 'string') {
    throw new FinanceError('Invalid search parameter.', { statusCode: 400 });
  }
  const trimmed = search.trim();
  if (trimmed.length > MAX_SEARCH_LENGTH) {
    throw new FinanceError(`Search query cannot exceed ${MAX_SEARCH_LENGTH} characters.`, {
      statusCode: 400,
    });
  }
  return trimmed;
}

function normalizePagination(page, pageSize) {
  let currentPage = 1;
  if (page !== undefined && page !== null && String(page).trim() !== '') {
    const str = String(page).trim();
    if (!/^[1-9]\d*$/.test(str)) {
      throw new FinanceError('Invalid page parameter: must be a positive integer.', { statusCode: 400 });
    }
    const num = Number(str);
    currentPage = Number.isSafeInteger(num) ? Math.min(num, MAX_PAGE) : MAX_PAGE;
  }

  let limit = DEFAULT_PAGE_SIZE;
  if (pageSize !== undefined && pageSize !== null && String(pageSize).trim() !== '') {
    const str = String(pageSize).trim();
    if (!/^[1-9]\d*$/.test(str)) {
      throw new FinanceError('Invalid pageSize parameter: must be a positive integer.', {
        statusCode: 400,
      });
    }
    const num = Number(str);
    limit = Number.isSafeInteger(num) ? Math.min(num, MAX_PAGE_SIZE) : MAX_PAGE_SIZE;
  }

  return {
    currentPage,
    limit,
    offset: (currentPage - 1) * limit,
  };
}

function formatDateOnly(val) {
  if (!val) return null;
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return null;
    const year = val.getFullYear();
    const month = String(val.getMonth() + 1).padStart(2, '0');
    const day = String(val.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  const str = String(val).trim();
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(str);
  return match ? match[1] : str.slice(0, 10);
}

function formatColomboDateFromTimestamp(val) {
  if (!val) return null;
  const dt = val instanceof Date ? val : new Date(val);
  if (Number.isNaN(dt.getTime())) {
    return formatDateOnly(val);
  }
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Colombo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(dt);
  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  return year && month && day ? `${year}-${month}-${day}` : null;
}

function getOrCreateCurrencyBucket(map, currencyCode, factory) {
  const norm = normalizeCurrency(currencyCode);
  if (!map.has(norm.key)) {
    map.set(norm.key, {
      currencyCode: norm.currencyCode,
      currencyLabel: norm.currencyLabel,
      ...factory(),
    });
  }
  return map.get(norm.key);
}

function sortCurrencyBuckets(buckets) {
  return [...buckets].sort((a, b) => {
    if (a.currencyCode === null && b.currencyCode !== null) return 1;
    if (a.currencyCode !== null && b.currencyCode === null) return -1;
    if (a.currencyCode === 'LKR' && b.currencyCode !== 'LKR') return -1;
    if (a.currencyCode !== 'LKR' && b.currencyCode === 'LKR') return 1;
    return String(a.currencyLabel).localeCompare(String(b.currencyLabel));
  });
}

/**
 * 1. Executive Summary
 * Totals grouped by currency. Never combines different currencies.
 */
async function getExecutiveSummary({
  userId,
  userRole,
  timeframe = 'month',
  startDate = null,
  endDate = null,
} = {}) {
  assertAuthorizedActor(userId, userRole);
  const range = resolveDateRange({ timeframe, startDate, endDate });

  const invoicesSql = `
    SELECT inv.invoice_id,
           inv.project_id,
           inv.currency_code,
           inv.total_amount,
           COALESCE((
             SELECT SUM(p.amount)
               FROM public.payments p
              WHERE p.project_id = inv.project_id
                AND p.currency_code IS NOT DISTINCT FROM inv.currency_code
                AND NOT EXISTS (
                  SELECT 1
                    FROM public.payment_reversals pr
                   WHERE pr.payment_id = p.payment_id
                     AND pr.reversal_status = 'APPROVED'
                )
           ), 0)::numeric AS effective_paid_amount
      FROM public.invoices inv
     WHERE (inv.invoice_status = 'ISSUED' OR inv.invoice_status IS NULL)
       AND inv.invoice_date >= $1::date
       AND inv.invoice_date <= $2::date
  `;

  const paymentsSql = `
    SELECT p.payment_id,
           p.payment_type,
           p.amount,
           p.currency_code
      FROM public.payments p
     WHERE p.payment_date >= ($1::date::timestamp AT TIME ZONE 'Asia/Colombo')
       AND p.payment_date < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Colombo')
       AND NOT EXISTS (
         SELECT 1
           FROM public.payment_reversals pr
          WHERE pr.payment_id = p.payment_id
            AND pr.reversal_status = 'APPROVED'
       )
  `;

  let invRes;
  let payRes;
  try {
    [invRes, payRes] = await Promise.all([
      db.query(invoicesSql, [range.startDate, range.endDate]),
      db.query(paymentsSql, [range.startDate, range.endDate]),
    ]);
  } catch (err) {
    throw mapFinanceDbError(err, 'Failed to load Executive Summary.');
  }

  const bucketMap = new Map();
  const createEmptyBucket = () => ({
    totalInvoicedScaled: 0n,
    totalCollectedScaled: 0n,
    totalOutstandingScaled: 0n,
    advanceCollectionsScaled: 0n,
    finalCollectionsScaled: 0n,
    invoiceCount: 0,
    effectivePaymentCount: 0,
  });

  for (const row of invRes.rows || []) {
    const bucket = getOrCreateCurrencyBucket(bucketMap, row.currency_code, createEmptyBucket);
    const invoicedScaled = parseMoneyScaled(row.total_amount, 'invoices.total_amount');
    const paidScaled = parseMoneyScaled(row.effective_paid_amount, 'effective_paid_amount');
    const outstandingScaled = computeRemainingScaled(invoicedScaled, paidScaled);

    bucket.totalInvoicedScaled += invoicedScaled;
    bucket.totalOutstandingScaled += outstandingScaled;
    bucket.invoiceCount += 1;
  }

  for (const row of payRes.rows || []) {
    const bucket = getOrCreateCurrencyBucket(bucketMap, row.currency_code, createEmptyBucket);
    const amountScaled = parseMoneyScaled(row.amount, 'payments.amount');

    bucket.totalCollectedScaled += amountScaled;
    bucket.effectivePaymentCount += 1;
    if (row.payment_type === 'ADVANCE') {
      bucket.advanceCollectionsScaled += amountScaled;
    } else if (row.payment_type === 'FINAL') {
      bucket.finalCollectionsScaled += amountScaled;
    }
  }

  const currencies = sortCurrencyBuckets(bucketMap.values()).map((b) => ({
    currencyCode: b.currencyCode,
    currencyLabel: b.currencyLabel,
    totalInvoiced: formatScaledDecimal(b.totalInvoicedScaled),
    totalCollected: formatScaledDecimal(b.totalCollectedScaled),
    totalOutstanding: formatScaledDecimal(b.totalOutstandingScaled),
    advanceCollections: formatScaledDecimal(b.advanceCollectionsScaled),
    finalCollections: formatScaledDecimal(b.finalCollectionsScaled),
    invoiceCount: b.invoiceCount,
    effectivePaymentCount: b.effectivePaymentCount,
  }));

  return {
    range,
    currencies,
  };
}

/**
 * 2. Payment Collection Report
 * Approved reversals restate the original payment period by attributing the reversal
 * to the original payment date. Pending and rejected reversals do not reduce effective collections.
 */
async function getPaymentCollectionReport({
  userId,
  userRole,
  timeframe = 'month',
  startDate = null,
  endDate = null,
  search = '',
  page = 1,
  pageSize = DEFAULT_PAGE_SIZE,
  paginate = true,
} = {}) {
  assertAuthorizedActor(userId, userRole);
  const range = resolveDateRange({ timeframe, startDate, endDate });
  const cleanSearch = normalizeSearch(search);
  const { currentPage, limit, offset } = paginate
    ? normalizePagination(page, pageSize)
    : { currentPage: 1, limit: MAX_EXPORT_ROWS, offset: 0 };

  const params = [range.startDate, range.endDate];
  let searchSql = '';
  if (cleanSearch) {
    params.push(`%${cleanSearch}%`);
    const idx = params.length;
    searchSql = `
      AND (
        COALESCE(p.payment_number, '') ILIKE $${idx}
        OR COALESCE(p.reference_number, '') ILIKE $${idx}
        OR pr.project_code ILIKE $${idx}
        OR pr.project_name ILIKE $${idx}
        OR c.full_name ILIKE $${idx}
      )
    `;
  }

  const baseFrom = `
    FROM public.payments p
    JOIN public.projects pr ON pr.project_id = p.project_id
    JOIN public.customers c ON c.customer_id = pr.customer_id
    JOIN public.users u ON u.user_id = p.received_by
    LEFT JOIN LATERAL (
      SELECT r.reversal_id, r.reversal_status, r.reviewed_at
        FROM public.payment_reversals r
       WHERE r.payment_id = p.payment_id
       ORDER BY r.reversal_id DESC
       LIMIT 1
    ) rev ON TRUE
   WHERE p.payment_date >= ($1::date::timestamp AT TIME ZONE 'Asia/Colombo')
     AND p.payment_date < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Colombo')
     ${searchSql}
  `;

  const summarySql = `
    SELECT p.payment_type,
           p.payment_method,
           p.amount,
           p.currency_code,
           rev.reversal_status
      ${baseFrom}
  `;

  const listSql = `
    SELECT p.payment_id,
           p.project_id,
           p.invoice_id,
           p.payment_number,
           p.payment_type,
           p.payment_method,
           p.amount,
           p.currency_code,
           p.payment_date,
           p.reference_number,
           pr.project_code,
           pr.project_name,
           c.full_name AS customer_name,
           u.full_name AS received_by_name,
           rev.reversal_status
      ${baseFrom}
     ORDER BY p.payment_date DESC, p.payment_id DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}
  `;

  let summaryRes;
  let listRes;
  try {
    if (paginate) {
      [summaryRes, listRes] = await Promise.all([
        db.query(summarySql, params),
        db.query(listSql, [...params, limit, offset]),
      ]);
    } else {
      listRes = await db.query(listSql, [...params, MAX_EXPORT_ROWS + 1, 0]);
      if ((listRes.rows || []).length > MAX_EXPORT_ROWS) {
        throw new FinanceError(
          `CSV export exceeds the maximum limit of ${MAX_EXPORT_ROWS} rows. Narrow your date range or search filter.`,
          { statusCode: 400 }
        );
      }
      summaryRes = listRes;
    }
  } catch (err) {
    throw mapFinanceDbError(err, 'Failed to load Payment Collection Report.');
  }

  const allSummaryRows = summaryRes.rows || [];
  const totalCount = allSummaryRows.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / limit));

  const bucketMap = new Map();
  const createBucket = () => ({
    totalCollectedScaled: 0n,
    advanceCollectedScaled: 0n,
    finalCollectedScaled: 0n,
    cashCollectedScaled: 0n,
    bankTransferCollectedScaled: 0n,
    chequeCollectedScaled: 0n,
    otherCollectedScaled: 0n,
    effectiveTransactionCount: 0,
    reversedTransactionCount: 0,
    totalTransactionCount: 0,
  });

  for (const row of allSummaryRows) {
    const bucket = getOrCreateCurrencyBucket(bucketMap, row.currency_code, createBucket);
    const amountScaled = parseMoneyScaled(row.amount, 'payments.amount');
    bucket.totalTransactionCount += 1;

    if (row.reversal_status === 'APPROVED') {
      bucket.reversedTransactionCount += 1;
      continue;
    }

    bucket.effectiveTransactionCount += 1;
    bucket.totalCollectedScaled += amountScaled;
    if (row.payment_type === 'ADVANCE') {
      bucket.advanceCollectedScaled += amountScaled;
    } else if (row.payment_type === 'FINAL') {
      bucket.finalCollectedScaled += amountScaled;
    }

    if (row.payment_method === 'CASH') {
      bucket.cashCollectedScaled += amountScaled;
    } else if (row.payment_method === 'BANK_TRANSFER') {
      bucket.bankTransferCollectedScaled += amountScaled;
    } else if (row.payment_method === 'CHEQUE') {
      bucket.chequeCollectedScaled += amountScaled;
    } else {
      bucket.otherCollectedScaled += amountScaled;
    }
  }

  const summariesByCurrency = sortCurrencyBuckets(bucketMap.values()).map((b) => ({
    currencyCode: b.currencyCode,
    currencyLabel: b.currencyLabel,
    totalCollected: formatScaledDecimal(b.totalCollectedScaled),
    advanceCollected: formatScaledDecimal(b.advanceCollectedScaled),
    finalCollected: formatScaledDecimal(b.finalCollectedScaled),
    cashCollected: formatScaledDecimal(b.cashCollectedScaled),
    bankTransferCollected: formatScaledDecimal(b.bankTransferCollectedScaled),
    chequeCollected: formatScaledDecimal(b.chequeCollectedScaled),
    otherCollected: formatScaledDecimal(b.otherCollectedScaled),
    effectiveTransactionCount: b.effectiveTransactionCount,
    reversedTransactionCount: b.reversedTransactionCount,
    totalTransactionCount: b.totalTransactionCount,
  }));

  const rows = (listRes.rows || []).map((row) => {
    const paymentId = normalizeBigIntId(row.payment_id, 'payment_id');
    const currency = normalizeCurrency(row.currency_code);
    const isEffective = row.reversal_status !== 'APPROVED';
    const paymentNumber = row.payment_number || null;
    const legacyReference = paymentNumber ? null : `Legacy Payment (ID ${paymentId})`;

    return {
      paymentId,
      projectId: normalizeBigIntId(row.project_id, 'project_id'),
      invoiceId: normalizeOptionalBigIntId(row.invoice_id, 'invoice_id'),
      paymentDate: row.payment_date || null,
      paymentDateColombo: formatColomboDateFromTimestamp(row.payment_date),
      paymentNumber,
      legacyReference,
      displayReference: paymentNumber || row.reference_number || legacyReference,
      referenceNumber: row.reference_number || null,
      projectCode: row.project_code,
      projectName: row.project_name,
      customerName: row.customer_name,
      paymentType: row.payment_type,
      paymentMethod: row.payment_method,
      amount: formatScaledDecimal(parseMoneyScaled(row.amount, 'payments.amount')),
      currencyCode: currency.currencyCode,
      currencyLabel: currency.currencyLabel,
      recordedBy: row.received_by_name || null,
      reversalStatus: row.reversal_status || null,
      isEffective,
    };
  });

  return {
    range,
    filters: { search: cleanSearch },
    pagination: {
      page: currentPage,
      pageSize: limit,
      totalCount,
      totalPages,
    },
    summariesByCurrency,
    rows,
  };
}

/**
 * 3. Outstanding Invoice Report
 * Mode A: CURRENT - Filter invoices by invoice date range, show current outstanding balance.
 * Mode B: HISTORICAL - Reconstruct outstanding balance as at selected date using Colombo next-day cutoff.
 */
async function getOutstandingInvoiceReport({
  userId,
  userRole,
  mode = 'CURRENT',
  asAtDate = null,
  timeframe = 'month',
  startDate = null,
  endDate = null,
  search = '',
  page = 1,
  pageSize = DEFAULT_PAGE_SIZE,
  paginate = true,
} = {}) {
  assertAuthorizedActor(userId, userRole);
  const cleanMode = normalizeOutstandingMode(mode);
  const cleanSearch = normalizeSearch(search);
  const { currentPage, limit, offset } = paginate
    ? normalizePagination(page, pageSize)
    : { currentPage: 1, limit: MAX_EXPORT_ROWS, offset: 0 };

  let range = null;
  let validAsAtDate = null;

  const params = [];
  let dateWhereSql = '';
  let paidSubquerySql = '';

  if (cleanMode === 'HISTORICAL') {
    validAsAtDate = asAtDate
      ? validateIsoDate(asAtDate, 'asAtDate')
      : validateIsoDate(todayColomboIso(), 'asAtDate');
    params.push(validAsAtDate);
    dateWhereSql = 'AND inv.invoice_date <= $1::date';
    paidSubquerySql = `
      COALESCE((
        SELECT SUM(p.amount)
          FROM public.payments p
         WHERE p.project_id = inv.project_id
           AND p.currency_code IS NOT DISTINCT FROM inv.currency_code
           AND p.payment_date < (($1::date + 1)::timestamp AT TIME ZONE 'Asia/Colombo')
           AND NOT EXISTS (
             SELECT 1
               FROM public.payment_reversals pr
              WHERE pr.payment_id = p.payment_id
                AND pr.reversal_status = 'APPROVED'
                AND pr.reviewed_at < (($1::date + 1)::timestamp AT TIME ZONE 'Asia/Colombo')
           )
      ), 0)::numeric AS effective_paid_amount
    `;
  } else {
    range = resolveDateRange({ timeframe, startDate, endDate });
    params.push(range.startDate, range.endDate);
    dateWhereSql = 'AND inv.invoice_date >= $1::date AND inv.invoice_date <= $2::date';
    paidSubquerySql = `
      COALESCE((
        SELECT SUM(p.amount)
          FROM public.payments p
         WHERE p.project_id = inv.project_id
           AND p.currency_code IS NOT DISTINCT FROM inv.currency_code
           AND NOT EXISTS (
             SELECT 1
               FROM public.payment_reversals pr
              WHERE pr.payment_id = p.payment_id
                AND pr.reversal_status = 'APPROVED'
           )
      ), 0)::numeric AS effective_paid_amount
    `;
  }

  let searchSql = '';
  if (cleanSearch) {
    params.push(`%${cleanSearch}%`);
    const idx = params.length;
    searchSql = `
      AND (
        COALESCE(inv.invoice_number, '') ILIKE $${idx}
        OR pr.project_code ILIKE $${idx}
        OR pr.project_name ILIKE $${idx}
        OR c.full_name ILIKE $${idx}
      )
    `;
  }

  const baseSelect = `
    SELECT inv.invoice_id,
           inv.project_id,
           inv.invoice_number,
           inv.invoice_date,
           inv.invoice_status,
           inv.currency_code,
           inv.total_amount,
           pr.project_code,
           pr.project_name,
           c.full_name AS customer_name,
           ${paidSubquerySql}
      FROM public.invoices inv
      JOIN public.projects pr ON pr.project_id = inv.project_id
      JOIN public.customers c ON c.customer_id = pr.customer_id
     WHERE (inv.invoice_status = 'ISSUED' OR inv.invoice_status IS NULL)
       ${dateWhereSql}
       ${searchSql}
  `;

  const listSql = `
    ${baseSelect}
     ORDER BY inv.invoice_date DESC, inv.invoice_id DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}
  `;

  let allRes;
  let listRes;
  try {
    if (paginate) {
      [allRes, listRes] = await Promise.all([
        db.query(baseSelect, params),
        db.query(listSql, [...params, limit, offset]),
      ]);
    } else {
      listRes = await db.query(listSql, [...params, MAX_EXPORT_ROWS + 1, 0]);
      if ((listRes.rows || []).length > MAX_EXPORT_ROWS) {
        throw new FinanceError(
          `CSV export exceeds the maximum limit of ${MAX_EXPORT_ROWS} rows. Narrow your date range or search filter.`,
          { statusCode: 400 }
        );
      }
      allRes = listRes;
    }
  } catch (err) {
    throw mapFinanceDbError(err, 'Failed to load Outstanding Invoice Report.');
  }

  const allRows = allRes.rows || [];
  const totalCount = allRows.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / limit));

  const bucketMap = new Map();
  const createBucket = () => ({
    totalInvoicedScaled: 0n,
    totalPaidScaled: 0n,
    totalOutstandingScaled: 0n,
    invoiceCount: 0,
    paidCount: 0,
    partiallyPaidCount: 0,
    unpaidCount: 0,
  });

  for (const row of allRows) {
    const bucket = getOrCreateCurrencyBucket(bucketMap, row.currency_code, createBucket);
    const invoiceScaled = parseMoneyScaled(row.total_amount, 'invoices.total_amount');
    const paidScaled = parseMoneyScaled(row.effective_paid_amount, 'effective_paid_amount');
    const outstandingScaled = computeRemainingScaled(invoiceScaled, paidScaled);

    bucket.totalInvoicedScaled += invoiceScaled;
    bucket.totalPaidScaled += paidScaled;
    bucket.totalOutstandingScaled += outstandingScaled;
    bucket.invoiceCount += 1;

    if (outstandingScaled === 0n) {
      bucket.paidCount += 1;
    } else if (paidScaled > 0n) {
      bucket.partiallyPaidCount += 1;
    } else {
      bucket.unpaidCount += 1;
    }
  }

  const summariesByCurrency = sortCurrencyBuckets(bucketMap.values()).map((b) => ({
    currencyCode: b.currencyCode,
    currencyLabel: b.currencyLabel,
    totalInvoiced: formatScaledDecimal(b.totalInvoicedScaled),
    totalPaid: formatScaledDecimal(b.totalPaidScaled),
    totalOutstanding: formatScaledDecimal(b.totalOutstandingScaled),
    invoiceCount: b.invoiceCount,
    paidCount: b.paidCount,
    partiallyPaidCount: b.partiallyPaidCount,
    unpaidCount: b.unpaidCount,
  }));

  const rows = (listRes.rows || []).map((row) => {
    const currency = normalizeCurrency(row.currency_code);
    const invoiceScaled = parseMoneyScaled(row.total_amount, 'invoices.total_amount');
    const paidScaled = parseMoneyScaled(row.effective_paid_amount, 'effective_paid_amount');
    const outstandingScaled = computeRemainingScaled(invoiceScaled, paidScaled);

    let paymentStatus = 'UNPAID';
    if (outstandingScaled === 0n) {
      paymentStatus = 'PAID';
    } else if (paidScaled > 0n) {
      paymentStatus = 'PARTIALLY_PAID';
    }

    return {
      invoiceId: normalizeBigIntId(row.invoice_id, 'invoice_id'),
      projectId: normalizeBigIntId(row.project_id, 'project_id'),
      invoiceNumber: row.invoice_number,
      invoiceDate: formatDateOnly(row.invoice_date),
      invoiceStatus: row.invoice_status || null,
      projectCode: row.project_code,
      projectName: row.project_name,
      customerName: row.customer_name,
      invoiceAmount: formatScaledDecimal(invoiceScaled),
      effectivePaidAmount: formatScaledDecimal(paidScaled),
      outstandingAmount: formatScaledDecimal(outstandingScaled),
      paymentStatus,
      currencyCode: currency.currencyCode,
      currencyLabel: currency.currencyLabel,
    };
  });

  return {
    mode: cleanMode,
    asAtDate: validAsAtDate,
    range,
    filters: { search: cleanSearch },
    pagination: {
      page: currentPage,
      pageSize: limit,
      totalCount,
      totalPages,
    },
    summariesByCurrency,
    rows,
  };
}

/**
 * 4. Invoice Ledger
 */
async function getInvoiceLedger({
  userId,
  userRole,
  timeframe = 'month',
  startDate = null,
  endDate = null,
  search = '',
  page = 1,
  pageSize = DEFAULT_PAGE_SIZE,
  paginate = true,
} = {}) {
  const result = await getOutstandingInvoiceReport({
    userId,
    userRole,
    mode: 'CURRENT',
    timeframe,
    startDate,
    endDate,
    search,
    page,
    pageSize,
    paginate,
  });

  return {
    range: result.range,
    filters: result.filters,
    pagination: result.pagination,
    summariesByCurrency: result.summariesByCurrency,
    rows: result.rows.map((r) => ({
      invoiceId: r.invoiceId,
      projectId: r.projectId,
      invoiceNumber: r.invoiceNumber,
      projectCode: r.projectCode,
      projectName: r.projectName,
      customerName: r.customerName,
      invoiceDate: r.invoiceDate,
      invoiceAmount: r.invoiceAmount,
      effectivePaidAmount: r.effectivePaidAmount,
      outstandingBalance: r.outstandingAmount,
      invoiceStatus: r.invoiceStatus,
      paymentStatus: r.paymentStatus,
      currencyCode: r.currencyCode,
      currencyLabel: r.currencyLabel,
    })),
  };
}

/**
 * Lists projects that have financial activity (accepted quotation, issued/legacy invoice, or payments)
 * for the Project Financial Details selector.
 */
async function listReportProjects({ userId, userRole } = {}) {
  assertAuthorizedActor(userId, userRole);

  const sql = `
    SELECT pr.project_id,
           pr.project_code,
           pr.project_name,
           pr.project_status,
           c.full_name AS customer_name
      FROM public.projects pr
      JOIN public.customers c ON c.customer_id = pr.customer_id
     WHERE EXISTS (
             SELECT 1 FROM public.invoices inv
              WHERE inv.project_id = pr.project_id
                AND (inv.invoice_status = 'ISSUED' OR inv.invoice_status IS NULL)
           )
        OR EXISTS (
             SELECT 1 FROM public.quotations q
              WHERE q.project_id = pr.project_id
                AND q.quotation_status = 'ACCEPTED'
           )
        OR EXISTS (
             SELECT 1 FROM public.payments p
              WHERE p.project_id = pr.project_id
           )
     ORDER BY pr.project_id DESC
  `;

  try {
    const { rows } = await db.query(sql);
    return (rows || []).map((row) => ({
      projectId: normalizeBigIntId(row.project_id, 'project_id'),
      projectCode: row.project_code,
      projectName: row.project_name,
      projectStatus: row.project_status,
      customerName: row.customer_name,
    }));
  } catch (err) {
    throw mapFinanceDbError(err, 'Failed to load projects for Financial Reports.');
  }
}

/**
 * 5. Project Financial Details
 */
async function getProjectFinancialDetails({ userId, userRole, projectId, exportMode = false } = {}) {
  assertAuthorizedActor(userId, userRole);
  if (projectId === undefined || projectId === null || String(projectId).trim() === '') {
    return null;
  }

  const normalizedProjectId = normalizeBigIntId(projectId, 'projectId');

  const headerSql = `
    SELECT pr.project_id,
           pr.project_code,
           pr.project_name,
           pr.project_status,
           c.full_name AS customer_name,
           q.quotation_id,
           q.quotation_number,
           q.total_amount AS quotation_total,
           q.currency_code AS quotation_currency,
           inv.invoice_id,
           inv.invoice_number,
           inv.invoice_date,
           inv.invoice_status,
           inv.total_amount AS invoice_total,
           inv.currency_code AS invoice_currency
      FROM public.projects pr
      JOIN public.customers c ON c.customer_id = pr.customer_id
      LEFT JOIN public.quotations q
        ON q.project_id = pr.project_id
       AND q.quotation_status = 'ACCEPTED'
      LEFT JOIN public.invoices inv
        ON inv.project_id = pr.project_id
       AND (inv.invoice_status = 'ISSUED' OR inv.invoice_status IS NULL)
     WHERE pr.project_id = $1
  `;

  const paymentsLimitSql = exportMode ? 'LIMIT $2' : '';
  const paymentsParams = exportMode
    ? [normalizedProjectId, MAX_EXPORT_ROWS + 1]
    : [normalizedProjectId];

  const paymentsSql = `
    SELECT p.payment_id,
           p.invoice_id,
           p.payment_number,
           p.payment_type,
           p.payment_method,
           p.amount,
           p.currency_code,
           p.payment_date,
           p.reference_number,
           u.full_name AS received_by_name,
           rev.reversal_status
      FROM public.payments p
      JOIN public.users u ON u.user_id = p.received_by
      LEFT JOIN LATERAL (
        SELECT r.reversal_status
          FROM public.payment_reversals r
         WHERE r.payment_id = p.payment_id
         ORDER BY r.reversal_id DESC
         LIMIT 1
      ) rev ON TRUE
     WHERE p.project_id = $1
     ORDER BY p.payment_date DESC, p.payment_id DESC
     ${paymentsLimitSql}
  `;

  let headerRes;
  let payRes;
  try {
    [headerRes, payRes] = await Promise.all([
      db.query(headerSql, [normalizedProjectId]),
      db.query(paymentsSql, paymentsParams),
    ]);
  } catch (err) {
    throw mapFinanceDbError(err, 'Failed to load Project Financial Details.');
  }

  if (exportMode && (payRes.rows || []).length > MAX_EXPORT_ROWS) {
    throw new FinanceError(
      `CSV export exceeds the maximum limit of ${MAX_EXPORT_ROWS} rows. Narrow your date range or search filter.`,
      { statusCode: 400 }
    );
  }

  const header = headerRes.rows && headerRes.rows[0];
  if (!header) {
    return null;
  }

  const hasQuotation = header.quotation_id !== null && header.quotation_id !== undefined;
  const hasInvoice = header.invoice_id !== null && header.invoice_id !== undefined;

  const quotationTotalScaled = hasQuotation
    ? parseMoneyScaled(header.quotation_total, 'quotations.total_amount')
    : null;
  const invoiceTotalScaled = hasInvoice
    ? parseMoneyScaled(header.invoice_total, 'invoices.total_amount')
    : null;

  const quotationCurrency = hasQuotation ? normalizeCurrency(header.quotation_currency) : null;
  const invoiceCurrency = hasInvoice ? normalizeCurrency(header.invoice_currency) : null;

  const paymentBucketMap = new Map();
  const createPayBucket = () => ({
    effectiveAdvanceScaled: 0n,
    effectiveFinalScaled: 0n,
    totalEffectiveScaled: 0n,
  });

  const paymentLedger = (payRes.rows || []).map((row) => {
    const paymentId = normalizeBigIntId(row.payment_id, 'payment_id');
    const currency = normalizeCurrency(row.currency_code);
    const amountScaled = parseMoneyScaled(row.amount, 'payments.amount');
    const isEffective = row.reversal_status !== 'APPROVED';
    const paymentNumber = row.payment_number || null;
    const legacyReference = paymentNumber ? null : `Legacy Payment (ID ${paymentId})`;

    if (isEffective) {
      const bucket = getOrCreateCurrencyBucket(paymentBucketMap, row.currency_code, createPayBucket);
      bucket.totalEffectiveScaled += amountScaled;
      if (row.payment_type === 'ADVANCE') {
        bucket.effectiveAdvanceScaled += amountScaled;
      } else if (row.payment_type === 'FINAL') {
        bucket.effectiveFinalScaled += amountScaled;
      }
    }

    return {
      paymentId,
      invoiceId: normalizeOptionalBigIntId(row.invoice_id, 'invoice_id'),
      paymentDate: row.payment_date || null,
      paymentDateColombo: formatColomboDateFromTimestamp(row.payment_date),
      paymentNumber,
      legacyReference,
      displayReference: paymentNumber || row.reference_number || legacyReference,
      paymentType: row.payment_type,
      paymentMethod: row.payment_method,
      amount: formatScaledDecimal(amountScaled),
      currencyCode: currency.currencyCode,
      currencyLabel: currency.currencyLabel,
      recordedBy: row.received_by_name || null,
      reversalStatus: row.reversal_status || null,
      isEffective,
    };
  });

  const paymentSummariesByCurrency = sortCurrencyBuckets(paymentBucketMap.values()).map((b) => ({
    currencyCode: b.currencyCode,
    currencyLabel: b.currencyLabel,
    effectiveAdvancePayments: formatScaledDecimal(b.effectiveAdvanceScaled),
    effectiveFinalPayments: formatScaledDecimal(b.effectiveFinalScaled),
    totalEffectivePayments: formatScaledDecimal(b.totalEffectiveScaled),
  }));

  // Match invoice balance strictly against payments of the exact same currency (NULL matches only NULL).
  let effectivePaidForInvoice = null;
  let outstandingBalance = null;
  if (hasInvoice && invoiceTotalScaled !== null) {
    const invKey = invoiceCurrency.key;
    const matchingBucket = paymentBucketMap.get(invKey);
    const paidForInvoiceBalanceScaled = matchingBucket ? matchingBucket.totalEffectiveScaled : 0n;
    effectivePaidForInvoice = formatScaledDecimal(paidForInvoiceBalanceScaled);
    outstandingBalance = formatScaledDecimal(
      computeRemainingScaled(invoiceTotalScaled, paidForInvoiceBalanceScaled)
    );
  }

  return {
    projectId: normalizeBigIntId(header.project_id, 'project_id'),
    projectCode: header.project_code,
    projectName: header.project_name,
    projectStatus: header.project_status,
    customerName: header.customer_name,
    quotationId: normalizeOptionalBigIntId(header.quotation_id, 'quotation_id'),
    quotationNumber: header.quotation_number || null,
    acceptedQuotationAmount:
      quotationTotalScaled !== null ? formatScaledDecimal(quotationTotalScaled) : null,
    quotationCurrencyCode: quotationCurrency ? quotationCurrency.currencyCode : null,
    quotationCurrencyLabel: quotationCurrency ? quotationCurrency.currencyLabel : null,
    invoiceId: normalizeOptionalBigIntId(header.invoice_id, 'invoice_id'),
    invoiceNumber: header.invoice_number || null,
    invoiceDate: formatDateOnly(header.invoice_date),
    invoiceStatus: header.invoice_status || null,
    invoiceAmount: invoiceTotalScaled !== null ? formatScaledDecimal(invoiceTotalScaled) : null,
    invoiceCurrencyCode: invoiceCurrency ? invoiceCurrency.currencyCode : null,
    invoiceCurrencyLabel: invoiceCurrency ? invoiceCurrency.currencyLabel : null,
    effectivePaidForInvoice,
    outstandingBalance,
    paymentSummariesByCurrency,
    paymentLedger,
  };
}

/**
 * 6. Reversal Activity Report
 * Reports APPROVED reversals by their reversal approval date (reviewed_at) in Asia/Colombo.
 * Distinct from Net Collections, which attributes approved reversals to the original payment date.
 */
async function getReversalActivityReport({
  userId,
  userRole,
  timeframe = 'month',
  startDate = null,
  endDate = null,
  search = '',
  page = 1,
  pageSize = DEFAULT_PAGE_SIZE,
  paginate = true,
} = {}) {
  assertAuthorizedActor(userId, userRole);
  const range = resolveDateRange({ timeframe, startDate, endDate });
  const cleanSearch = normalizeSearch(search);
  const { currentPage, limit, offset } = paginate
    ? normalizePagination(page, pageSize)
    : { currentPage: 1, limit: MAX_EXPORT_ROWS, offset: 0 };

  const params = [range.startDate, range.endDate];
  let searchSql = '';
  if (cleanSearch) {
    params.push(`%${cleanSearch}%`);
    const idx = params.length;
    searchSql = `
      AND (
        COALESCE(p.payment_number, '') ILIKE $${idx}
        OR COALESCE(p.reference_number, '') ILIKE $${idx}
        OR pr.project_code ILIKE $${idx}
        OR pr.project_name ILIKE $${idx}
        OR c.full_name ILIKE $${idx}
        OR rev.reason ILIKE $${idx}
      )
    `;
  }

  const baseFrom = `
    FROM public.payment_reversals rev
    JOIN public.payments p ON p.payment_id = rev.payment_id
    JOIN public.projects pr ON pr.project_id = rev.project_id
    JOIN public.customers c ON c.customer_id = pr.customer_id
    JOIN public.users req_u ON req_u.user_id = rev.requested_by
    LEFT JOIN public.users rev_u ON rev_u.user_id = rev.reviewed_by
   WHERE rev.reversal_status = 'APPROVED'
     AND rev.reviewed_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Colombo')
     AND rev.reviewed_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Colombo')
     ${searchSql}
  `;

  const summarySql = `
    SELECT p.amount,
           p.currency_code
      ${baseFrom}
  `;

  const listSql = `
    SELECT rev.reversal_id,
           rev.payment_id,
           rev.project_id,
           rev.reason,
           rev.requested_at,
           rev.reviewed_at,
           rev.review_notes,
           p.payment_number,
           p.reference_number,
           p.payment_date,
           p.payment_type,
           p.payment_method,
           p.amount,
           p.currency_code,
           pr.project_code,
           pr.project_name,
           c.full_name AS customer_name,
           req_u.full_name AS requested_by_name,
           rev_u.full_name AS reviewed_by_name
      ${baseFrom}
     ORDER BY rev.reviewed_at DESC, rev.reversal_id DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}
  `;

  let summaryRes;
  let listRes;
  try {
    if (paginate) {
      [summaryRes, listRes] = await Promise.all([
        db.query(summarySql, params),
        db.query(listSql, [...params, limit, offset]),
      ]);
    } else {
      listRes = await db.query(listSql, [...params, MAX_EXPORT_ROWS + 1, 0]);
      if ((listRes.rows || []).length > MAX_EXPORT_ROWS) {
        throw new FinanceError(
          `CSV export exceeds the maximum limit of ${MAX_EXPORT_ROWS} rows. Narrow your date range or search filter.`,
          { statusCode: 400 }
        );
      }
      summaryRes = listRes;
    }
  } catch (err) {
    throw mapFinanceDbError(err, 'Failed to load Reversal Activity Report.');
  }

  const allSummaryRows = summaryRes.rows || [];
  const totalCount = allSummaryRows.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / limit));

  const bucketMap = new Map();
  const createBucket = () => ({
    totalReversedScaled: 0n,
    reversalCount: 0,
  });

  for (const row of allSummaryRows) {
    const bucket = getOrCreateCurrencyBucket(bucketMap, row.currency_code, createBucket);
    const amountScaled = parseMoneyScaled(row.amount, 'payments.amount');
    bucket.totalReversedScaled += amountScaled;
    bucket.reversalCount += 1;
  }

  const summariesByCurrency = sortCurrencyBuckets(bucketMap.values()).map((b) => ({
    currencyCode: b.currencyCode,
    currencyLabel: b.currencyLabel,
    totalReversedAmount: formatScaledDecimal(b.totalReversedScaled),
    reversalCount: b.reversalCount,
  }));

  const rows = (listRes.rows || []).map((row) => {
    const reversalId = normalizeBigIntId(row.reversal_id, 'reversal_id');
    const paymentId = normalizeBigIntId(row.payment_id, 'payment_id');
    const currency = normalizeCurrency(row.currency_code);
    const paymentNumber = row.payment_number || null;
    const legacyReference = paymentNumber ? null : `Legacy Payment (ID ${paymentId})`;

    return {
      reversalId,
      paymentId,
      projectId: normalizeBigIntId(row.project_id, 'project_id'),
      paymentNumber,
      legacyReference,
      displayReference: paymentNumber || row.reference_number || legacyReference,
      referenceNumber: row.reference_number || null,
      projectCode: row.project_code,
      projectName: row.project_name,
      customerName: row.customer_name,
      paymentDate: row.payment_date || null,
      paymentDateColombo: formatColomboDateFromTimestamp(row.payment_date),
      reviewedAt: row.reviewed_at || null,
      approvalDateColombo: formatColomboDateFromTimestamp(row.reviewed_at),
      paymentType: row.payment_type,
      paymentMethod: row.payment_method,
      amount: formatScaledDecimal(parseMoneyScaled(row.amount, 'payments.amount')),
      currencyCode: currency.currencyCode,
      currencyLabel: currency.currencyLabel,
      reason: row.reason || '',
      requestedByName: row.requested_by_name || null,
      reviewedByName: row.reviewed_by_name || null,
      reviewNotes: row.review_notes || null,
    };
  });

  return {
    range,
    filters: { search: cleanSearch },
    pagination: {
      page: currentPage,
      pageSize: limit,
      totalCount,
      totalPages,
    },
    summariesByCurrency,
    rows,
  };
}

/**
 * Orchestrates all Financial Report sections for GET /financial-reports.
 */
async function getFinancialReportsDashboard({
  userId,
  userRole,
  timeframe = 'month',
  startDate = null,
  endDate = null,
  outstandingMode = 'CURRENT',
  asAtDate = null,
  search = '',
  page = 1,
  pageSize = DEFAULT_PAGE_SIZE,
  projectId = null,
} = {}) {
  assertAuthorizedActor(userId, userRole);

  const projects = await listReportProjects({ userId, userRole });
  let selectedProjectId = null;
  if (projectId !== undefined && projectId !== null && String(projectId).trim() !== '') {
    selectedProjectId = normalizeBigIntId(projectId, 'projectId');
  } else if (projects.length > 0) {
    selectedProjectId = projects[0].projectId;
  }

  const [
    executiveSummary,
    paymentCollection,
    outstandingInvoices,
    invoiceLedger,
    reversalActivity,
    projectFinancialDetails,
  ] = await Promise.all([
    getExecutiveSummary({ userId, userRole, timeframe, startDate, endDate }),
    getPaymentCollectionReport({ userId, userRole, timeframe, startDate, endDate, search, page, pageSize }),
    getOutstandingInvoiceReport({
      userId,
      userRole,
      mode: outstandingMode,
      asAtDate,
      timeframe,
      startDate,
      endDate,
      search,
      page,
      pageSize,
    }),
    getInvoiceLedger({ userId, userRole, timeframe, startDate, endDate, search, page, pageSize }),
    getReversalActivityReport({ userId, userRole, timeframe, startDate, endDate, search, page, pageSize }),
    selectedProjectId
      ? getProjectFinancialDetails({ userId, userRole, projectId: selectedProjectId })
      : Promise.resolve(null),
  ]);

  return {
    executiveSummary,
    paymentCollection,
    outstandingInvoices,
    invoiceLedger,
    reversalActivity,
    projectFinancialDetails,
    projects,
    selectedProjectId,
  };
}

/**
 * Retrieves unpaginated data for a single CSV export section so exports always
 * include all filtered records without loading unrelated report sections.
 */
async function getFinancialReportExportData({
  userId,
  userRole,
  section = 'summary',
  timeframe = 'month',
  startDate = null,
  endDate = null,
  outstandingMode = 'CURRENT',
  asAtDate = null,
  search = '',
  projectId = null,
} = {}) {
  assertAuthorizedActor(userId, userRole);

  if (section === 'summary') {
    return {
      executiveSummary: await getExecutiveSummary({ userId, userRole, timeframe, startDate, endDate }),
    };
  }
  if (section === 'payments') {
    return {
      paymentCollection: await getPaymentCollectionReport({
        userId,
        userRole,
        timeframe,
        startDate,
        endDate,
        search,
        paginate: false,
      }),
    };
  }
  if (section === 'outstanding') {
    return {
      outstandingInvoices: await getOutstandingInvoiceReport({
        userId,
        userRole,
        mode: outstandingMode,
        asAtDate,
        timeframe,
        startDate,
        endDate,
        search,
        paginate: false,
      }),
    };
  }
  if (section === 'invoices') {
    return {
      invoiceLedger: await getInvoiceLedger({
        userId,
        userRole,
        timeframe,
        startDate,
        endDate,
        search,
        paginate: false,
      }),
    };
  }
  if (section === 'reversals') {
    return {
      reversalActivity: await getReversalActivityReport({
        userId,
        userRole,
        timeframe,
        startDate,
        endDate,
        search,
        paginate: false,
      }),
    };
  }
  if (section === 'project') {
    let targetProjectId = projectId;
    if (!targetProjectId) {
      const projects = await listReportProjects({ userId, userRole });
      targetProjectId = projects.length > 0 ? projects[0].projectId : null;
    }
    return {
      projectFinancialDetails: targetProjectId
        ? await getProjectFinancialDetails({
            userId,
            userRole,
            projectId: targetProjectId,
            exportMode: true,
          })
        : null,
    };
  }

  throw new FinanceError('Invalid CSV export section.', { statusCode: 400 });
}

function escapeCsvCell(value) {
  if (value === null || value === undefined) {
    return '';
  }
  let str = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : String(value);

  // Preserve legitimate numeric values (including negative numbers) without formula prefixing.
  const isNumericValue = /^-?\d+(?:\.\d+)?$/.test(str.trim());
  if (!isNumericValue && /^[\s\u0000-\u001F]*[=+\-@]/.test(str)) {
    str = `'${str}`;
  }

  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildCsvContent(headers, rows) {
  const lines = [headers.map(escapeCsvCell).join(',')];
  for (const row of rows) {
    lines.push(row.map(escapeCsvCell).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

module.exports = {
  ALLOWED_FINANCE_ROLES,
  ALLOWED_TIMEFRAMES,
  ALLOWED_OUTSTANDING_MODES,
  UNKNOWN_CURRENCY_LABEL,
  resolveDateRange,
  validateIsoDate,
  normalizeOutstandingMode,
  normalizeCurrency,
  getExecutiveSummary,
  getPaymentCollectionReport,
  getOutstandingInvoiceReport,
  getInvoiceLedger,
  getReversalActivityReport,
  listReportProjects,
  getProjectFinancialDetails,
  getFinancialReportsDashboard,
  getFinancialReportExportData,
  escapeCsvCell,
  buildCsvContent,
};
