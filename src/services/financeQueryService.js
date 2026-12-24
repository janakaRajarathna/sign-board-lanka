'use strict';

const db = require('../config/database');
const { FinanceError } = require('./financeFoundationService');
const { computeRequiredAdvanceScaled } = require('./productionApprovalService');
const {
  parseScaledDecimal,
  formatScaledDecimal,
} = require('../validators/paymentValidator');

const ALLOWED_FINANCE_ROLES = Object.freeze(new Set(['OWNER', 'ACCOUNTS']));
const OWNER_ONLY_ROLES = Object.freeze(new Set(['OWNER']));
const MAX_TOTAL_SCALED = 99999999999999n;
const MAX_PG_BIGINT = 9223372036854775807n;
const DEFAULT_PAGE_SIZE = 15;
const MAX_PAGE_SIZE = 100;
const MAX_PAGE = 100000;

/**
 * Normalizes a PostgreSQL BIGINT identifier into a safe JS number (when <= MAX_SAFE_INTEGER)
 * or an exact positive decimal string (when > MAX_SAFE_INTEGER).
 * Throws FinanceError(400) for invalid, zero, negative, unsafe numeric, or malformed values.
 */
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

/**
 * Parses a positive BIGINT parameter from request input (returns normalized number/string or null).
 */
function parsePositiveBigIntParam(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 && Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value === 'bigint') {
    if (value <= 0n || value > MAX_PG_BIGINT) return null;
    return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) {
      return null;
    }
    const asBigInt = BigInt(trimmed);
    if (asBigInt > MAX_PG_BIGINT) {
      return null;
    }
    return asBigInt <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(asBigInt) : trimmed;
  }
  return null;
}

function assertRole(userId, role, allowedSet = ALLOWED_FINANCE_ROLES) {
  const actorId = parsePositiveBigIntParam(userId);
  if (!actorId) {
    throw new FinanceError('Unauthorized: valid authenticated user is required.', { statusCode: 401 });
  }
  if (!allowedSet.has(role)) {
    throw new FinanceError('Forbidden: insufficient role for this Finance view.', { statusCode: 403 });
  }
  return actorId;
}

function parseRequiredMoneyScaled(value, fieldName = 'amount') {
  const scaled = parseScaledDecimal(value, { allowZero: true, maxScaled: MAX_TOTAL_SCALED });
  if (scaled === null) {
    throw new FinanceError(`Invalid monetary value in database for ${fieldName}.`, {
      statusCode: 500,
    });
  }
  return scaled;
}

function formatRequiredMoney(value, fieldName = 'amount') {
  return formatScaledDecimal(parseRequiredMoneyScaled(value, fieldName));
}

function formatOptionalMoney(value, fieldName = 'amount') {
  if (value === null || value === undefined) {
    return null;
  }
  return formatRequiredMoney(value, fieldName);
}

function computeRemainingScaled(limitScaled, effectivePaidScaled) {
  if (typeof limitScaled !== 'bigint' || typeof effectivePaidScaled !== 'bigint') {
    throw new FinanceError('Invalid monetary values for remaining balance calculation.', {
      statusCode: 500,
    });
  }
  return limitScaled > effectivePaidScaled ? limitScaled - effectivePaidScaled : 0n;
}

function parseOptionalTaxRate(value, fieldName = 'invoices.tax_rate') {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'string' && value.trim() === '') {
    throw new FinanceError(`Invalid ${fieldName} in database.`, { statusCode: 500 });
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    throw new FinanceError(`Invalid ${fieldName} in database.`, { statusCode: 500 });
  }
  return num;
}

function normalizePagination(page, pageSize) {
  let currentPage = 1;
  if (page !== undefined && page !== null && page !== '') {
    const parsedPage = parsePositiveBigIntParam(page);
    if (typeof parsedPage === 'number') {
      currentPage = Math.min(parsedPage, MAX_PAGE);
    } else if (typeof parsedPage === 'string') {
      currentPage = MAX_PAGE;
    }
  }

  let limit = DEFAULT_PAGE_SIZE;
  if (pageSize !== undefined && pageSize !== null && pageSize !== '') {
    const parsedSize = parsePositiveBigIntParam(pageSize);
    if (typeof parsedSize === 'number') {
      limit = Math.min(parsedSize, MAX_PAGE_SIZE);
    } else if (typeof parsedSize === 'string') {
      limit = MAX_PAGE_SIZE;
    }
  }

  const offset = (currentPage - 1) * limit;
  return { currentPage, limit, offset };
}

/**
 * Lists payments with project, customer, invoice, and latest reversal status.
 * Preserves NULL currency_code and NULL payment_number on legacy payments.
 */
async function listPayments({
  userId,
  userRole,
  search = '',
  paymentType = '',
  page = 1,
  pageSize = DEFAULT_PAGE_SIZE,
} = {}) {
  assertRole(userId, userRole, ALLOWED_FINANCE_ROLES);

  const cleanSearch = typeof search === 'string' ? search.trim() : '';
  const cleanType = typeof paymentType === 'string' ? paymentType.trim().toUpperCase() : '';
  const validType = cleanType === 'ADVANCE' || cleanType === 'FINAL' ? cleanType : '';
  const { currentPage, limit, offset } = normalizePagination(page, pageSize);

  const whereClauses = [];
  const params = [];

  if (cleanSearch) {
    params.push(`%${cleanSearch}%`);
    const idx = params.length;
    whereClauses.push(
      `(COALESCE(p.payment_number, '') ILIKE $${idx} OR pr.project_code ILIKE $${idx} OR pr.project_name ILIKE $${idx} OR c.full_name ILIKE $${idx} OR COALESCE(p.reference_number, '') ILIKE $${idx})`
    );
  }

  if (validType) {
    params.push(validType);
    whereClauses.push(`p.payment_type = $${params.length}`);
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

  const countSql = `
    SELECT COUNT(*)::int AS total_count
      FROM public.payments p
      JOIN public.projects pr ON pr.project_id = p.project_id
      JOIN public.customers c ON c.customer_id = pr.customer_id
      ${whereSql}
  `;

  const listSql = `
    SELECT p.payment_id,
           p.project_id,
           p.invoice_id,
           p.payment_number,
           p.payment_type,
           p.amount,
           p.payment_method,
           p.payment_date,
           p.reference_number,
           p.received_by,
           p.currency_code,
           p.created_at,
           pr.project_code,
           pr.project_name,
           pr.project_status,
           c.full_name AS customer_name,
           inv.invoice_number,
           u.full_name AS received_by_name,
           rev.reversal_id AS latest_reversal_id,
           rev.reversal_status AS latest_reversal_status
      FROM public.payments p
      JOIN public.projects pr ON pr.project_id = p.project_id
      JOIN public.customers c ON c.customer_id = pr.customer_id
      JOIN public.users u ON u.user_id = p.received_by
      LEFT JOIN public.invoices inv ON inv.invoice_id = p.invoice_id
      LEFT JOIN LATERAL (
        SELECT r.reversal_id, r.reversal_status
          FROM public.payment_reversals r
         WHERE r.payment_id = p.payment_id
         ORDER BY r.reversal_id DESC
         LIMIT 1
      ) rev ON TRUE
      ${whereSql}
     ORDER BY p.payment_date DESC, p.payment_id DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}
  `;

  const [countRes, rowsRes] = await Promise.all([
    db.query(countSql, params),
    db.query(listSql, [...params, limit, offset]),
  ]);

  const totalCount = Number(countRes.rows[0]?.total_count) || 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / limit));

  const payments = (rowsRes.rows || []).map((row) => {
    const paymentId = normalizeBigIntId(row.payment_id, 'payment_id');
    return {
      paymentId,
      projectId: normalizeBigIntId(row.project_id, 'project_id'),
      invoiceId: normalizeOptionalBigIntId(row.invoice_id, 'invoice_id'),
      invoiceNumber: row.invoice_number || null,
      paymentNumber: row.payment_number || null,
      isLegacyPayment: !row.payment_number,
      legacyReference: row.payment_number ? null : `Legacy Payment (ID ${paymentId})`,
      paymentType: row.payment_type,
      amount: formatRequiredMoney(row.amount, 'payments.amount'),
      currencyCode: row.currency_code || null,
      paymentMethod: row.payment_method,
      paymentDate: row.payment_date || null,
      referenceNumber: row.reference_number || null,
      receivedBy: normalizeBigIntId(row.received_by, 'received_by'),
      receivedByName: row.received_by_name || null,
      projectCode: row.project_code,
      projectName: row.project_name,
      projectStatus: row.project_status,
      customerName: row.customer_name,
      latestReversalId: normalizeOptionalBigIntId(row.latest_reversal_id, 'latest_reversal_id'),
      reversalStatus: row.latest_reversal_status || null,
    };
  });

  return {
    payments,
    filters: { search: cleanSearch, paymentType: validType },
    pagination: {
      page: currentPage,
      pageSize: limit,
      totalCount,
      totalPages,
    },
  };
}

/**
 * Lists ACTIVE projects eligible for payments:
 * - Projects with an ACCEPTED quotation (supports pre-invoice ADVANCE payments)
 * - Legacy projects with an existing invoice even without an ACCEPTED quotation
 */
async function listEligibleProjectsForPayment({ userId, userRole } = {}) {
  assertRole(userId, userRole, ALLOWED_FINANCE_ROLES);

  const sql = `
    SELECT pr.project_id,
           pr.project_code,
           pr.project_name,
           c.full_name AS customer_name,
           q.quotation_id,
           q.quotation_number,
           q.total_amount AS quotation_total,
           q.currency_code AS quotation_currency,
           inv.invoice_id,
           inv.invoice_number,
           inv.total_amount AS invoice_total,
           inv.currency_code AS invoice_currency,
           inv.balance_amount AS invoice_balance,
           public.get_project_effective_advance_total(pr.project_id) AS effective_advance_total,
           public.get_project_effective_paid_total(pr.project_id) AS effective_paid_total
      FROM public.projects pr
      JOIN public.customers c ON c.customer_id = pr.customer_id
      LEFT JOIN public.quotations q ON q.project_id = pr.project_id AND q.quotation_status = 'ACCEPTED'
      LEFT JOIN public.invoices inv ON inv.project_id = pr.project_id
     WHERE pr.project_status = 'ACTIVE'
       AND (inv.invoice_id IS NOT NULL OR q.quotation_id IS NOT NULL)
     ORDER BY pr.project_id DESC
  `;

  const { rows } = await db.query(sql);

  return (rows || []).map((row) => {
    const hasInvoice = row.invoice_id !== null && row.invoice_id !== undefined;
    const hasQuotation = row.quotation_id !== null && row.quotation_id !== undefined;

    const quotationTotalScaled = hasQuotation
      ? parseRequiredMoneyScaled(row.quotation_total, 'quotations.total_amount')
      : null;
    const requiredAdvanceScaled = quotationTotalScaled !== null
      ? computeRequiredAdvanceScaled(quotationTotalScaled)
      : null;

    const effectiveAdvanceScaled = parseRequiredMoneyScaled(
      row.effective_advance_total,
      'effective_advance_total'
    );
    const effectivePaidScaled = parseRequiredMoneyScaled(
      row.effective_paid_total,
      'effective_paid_total'
    );

    const invoiceTotalScaled = hasInvoice
      ? parseRequiredMoneyScaled(row.invoice_total, 'invoices.total_amount')
      : null;
    const storedInvoiceBalanceScaled = hasInvoice
      ? parseRequiredMoneyScaled(row.invoice_balance, 'invoices.balance_amount')
      : null;

    if (hasInvoice) {
      const expectedBalanceScaled = invoiceTotalScaled - effectivePaidScaled;
      if (storedInvoiceBalanceScaled !== expectedBalanceScaled) {
        throw new FinanceError(
          'Invoice balance integrity check failed: stored balance does not match invoice total minus effective payments.',
          { statusCode: 500 }
        );
      }
    }

    const limitTotalScaled = hasInvoice ? invoiceTotalScaled : quotationTotalScaled;
    const remainingEligibleScaled = computeRemainingScaled(limitTotalScaled, effectivePaidScaled);
    const advanceShortfallScaled = requiredAdvanceScaled !== null
      ? computeRemainingScaled(requiredAdvanceScaled, effectiveAdvanceScaled)
      : null;

    // Never fabricate a legacy invoice's missing currency from quotation or finance settings
    const currencyCode = hasInvoice
      ? (row.invoice_currency || null)
      : (row.quotation_currency || null);
    const canRecordPayment = currencyCode !== null;
    const paymentBlockedReason = canRecordPayment
      ? null
      : (hasInvoice
          ? 'Cannot record payment: legacy invoice is missing currency metadata.'
          : 'Cannot record payment: accepted quotation is missing currency metadata.');

    return {
      projectId: normalizeBigIntId(row.project_id, 'project_id'),
      projectCode: row.project_code,
      projectName: row.project_name,
      customerName: row.customer_name,
      quotationId: normalizeOptionalBigIntId(row.quotation_id, 'quotation_id'),
      quotationNumber: row.quotation_number || null,
      quotationTotal: quotationTotalScaled !== null ? formatScaledDecimal(quotationTotalScaled) : null,
      requiredAdvanceAmount: requiredAdvanceScaled !== null ? formatScaledDecimal(requiredAdvanceScaled) : null,
      effectiveAdvanceAmount: formatScaledDecimal(effectiveAdvanceScaled),
      advanceShortfallAmount: advanceShortfallScaled !== null ? formatScaledDecimal(advanceShortfallScaled) : null,
      effectivePaidAmount: formatScaledDecimal(effectivePaidScaled),
      remainingEligibleAmount: formatScaledDecimal(remainingEligibleScaled),
      hasInvoice,
      invoiceId: normalizeOptionalBigIntId(row.invoice_id, 'invoice_id'),
      invoiceNumber: row.invoice_number || null,
      invoiceTotal: invoiceTotalScaled !== null ? formatScaledDecimal(invoiceTotalScaled) : null,
      invoiceBalance: storedInvoiceBalanceScaled !== null ? formatScaledDecimal(storedInvoiceBalanceScaled) : null,
      currencyCode,
      canRecordPayment,
      paymentBlockedReason,
    };
  });
}

/**
 * Retrieves full payment details and full reversal history for a single payment.
 * Preserves NULL currency_code and NULL payment_number on legacy records.
 */
async function getPaymentDetails({ userId, userRole, paymentId } = {}) {
  assertRole(userId, userRole, ALLOWED_FINANCE_ROLES);

  const parsedId = parsePositiveBigIntParam(paymentId);
  if (!parsedId) {
    throw new FinanceError('Invalid payment ID.', { statusCode: 400 });
  }

  const paymentSql = `
    SELECT p.payment_id,
           p.project_id,
           p.invoice_id,
           p.payment_number,
           p.payment_type,
           p.amount,
           p.payment_method,
           p.payment_date,
           p.reference_number,
           p.received_by,
           p.payment_notes,
           p.idempotency_key,
           p.currency_code,
           p.created_at,
           pr.project_code,
           pr.project_name,
           pr.project_status,
           c.full_name AS customer_name,
           inv.invoice_number,
           u.full_name AS received_by_name
      FROM public.payments p
      JOIN public.projects pr ON pr.project_id = p.project_id
      JOIN public.customers c ON c.customer_id = pr.customer_id
      JOIN public.users u ON u.user_id = p.received_by
      LEFT JOIN public.invoices inv ON inv.invoice_id = p.invoice_id
     WHERE p.payment_id = $1
  `;

  const reversalsSql = `
    SELECT r.reversal_id,
           r.payment_id,
           r.project_id,
           r.reversal_status,
           r.reason,
           r.requested_by,
           req_u.full_name AS requested_by_name,
           r.requested_at,
           r.reviewed_by,
           rev_u.full_name AS reviewed_by_name,
           r.reviewed_at,
           r.review_notes,
           r.created_at
      FROM public.payment_reversals r
      JOIN public.users req_u ON req_u.user_id = r.requested_by
      LEFT JOIN public.users rev_u ON rev_u.user_id = r.reviewed_by
     WHERE r.payment_id = $1
     ORDER BY r.reversal_id DESC
  `;

  const [payRes, revRes] = await Promise.all([
    db.query(paymentSql, [parsedId]),
    db.query(reversalsSql, [parsedId]),
  ]);

  const row = payRes.rows[0];
  if (!row) {
    return null;
  }

  const reversals = (revRes.rows || []).map((r) => ({
    reversalId: normalizeBigIntId(r.reversal_id, 'reversal_id'),
    paymentId: normalizeBigIntId(r.payment_id, 'payment_id'),
    projectId: normalizeBigIntId(r.project_id, 'project_id'),
    reversalStatus: r.reversal_status,
    reason: r.reason,
    requestedBy: normalizeBigIntId(r.requested_by, 'requested_by'),
    requestedByName: r.requested_by_name || null,
    requestedAt: r.requested_at || null,
    reviewedBy: normalizeOptionalBigIntId(r.reviewed_by, 'reviewed_by'),
    reviewedByName: r.reviewed_by_name || null,
    reviewedAt: r.reviewed_at || null,
    reviewNotes: r.review_notes || null,
    createdAt: r.created_at || null,
  }));

  const pendingReversal = reversals.find((r) => r.reversalStatus === 'PENDING') || null;
  const approvedReversal = reversals.find((r) => r.reversalStatus === 'APPROVED') || null;
  const normalizedPaymentId = normalizeBigIntId(row.payment_id, 'payment_id');

  return {
    paymentId: normalizedPaymentId,
    projectId: normalizeBigIntId(row.project_id, 'project_id'),
    invoiceId: normalizeOptionalBigIntId(row.invoice_id, 'invoice_id'),
    invoiceNumber: row.invoice_number || null,
    paymentNumber: row.payment_number || null,
    isLegacyPayment: !row.payment_number,
    legacyReference: row.payment_number ? null : `Legacy Payment (ID ${normalizedPaymentId})`,
    paymentType: row.payment_type,
    amount: formatRequiredMoney(row.amount, 'payments.amount'),
    currencyCode: row.currency_code || null,
    paymentMethod: row.payment_method,
    paymentDate: row.payment_date || null,
    referenceNumber: row.reference_number || null,
    notes: row.payment_notes || null,
    idempotencyKey: row.idempotency_key || null,
    receivedBy: normalizeBigIntId(row.received_by, 'received_by'),
    receivedByName: row.received_by_name || null,
    createdAt: row.created_at || null,
    projectCode: row.project_code,
    projectName: row.project_name,
    projectStatus: row.project_status,
    customerName: row.customer_name,
    reversals,
    pendingReversal,
    approvedReversal,
    canRequestReversal: row.project_status === 'ACTIVE' && !pendingReversal && !approvedReversal,
  };
}

/**
 * Lists issued final invoices.
 * Preserves legacy NULL currency_code, invoice_status, tax_enabled, tax_name, and tax_rate.
 */
async function listInvoices({
  userId,
  userRole,
  search = '',
  page = 1,
  pageSize = DEFAULT_PAGE_SIZE,
} = {}) {
  assertRole(userId, userRole, ALLOWED_FINANCE_ROLES);

  const cleanSearch = typeof search === 'string' ? search.trim() : '';
  const { currentPage, limit, offset } = normalizePagination(page, pageSize);

  const whereClauses = [];
  const params = [];
  if (cleanSearch) {
    params.push(`%${cleanSearch}%`);
    const idx = params.length;
    whereClauses.push(
      `(inv.invoice_number ILIKE $${idx} OR pr.project_code ILIKE $${idx} OR pr.project_name ILIKE $${idx} OR c.full_name ILIKE $${idx})`
    );
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

  const countSql = `
    SELECT COUNT(*)::int AS total_count
      FROM public.invoices inv
      JOIN public.projects pr ON pr.project_id = inv.project_id
      JOIN public.customers c ON c.customer_id = pr.customer_id
      ${whereSql}
  `;

  const listSql = `
    SELECT inv.invoice_id,
           inv.project_id,
           inv.quotation_id,
           inv.invoice_number,
           inv.invoice_date,
           inv.invoice_status,
           inv.currency_code,
           inv.subtotal,
           inv.tax_enabled,
           inv.tax_name,
           inv.tax_rate,
           inv.tax_amount,
           inv.total_amount,
           inv.advance_paid,
           inv.balance_amount,
           inv.issued_by,
           inv.issued_at,
           pr.project_code,
           pr.project_name,
           c.full_name AS customer_name,
           q.quotation_number,
           u.full_name AS issued_by_name
      FROM public.invoices inv
      JOIN public.projects pr ON pr.project_id = inv.project_id
      JOIN public.customers c ON c.customer_id = pr.customer_id
      LEFT JOIN public.quotations q ON q.quotation_id = inv.quotation_id
      LEFT JOIN public.users u ON u.user_id = inv.issued_by
      ${whereSql}
     ORDER BY inv.invoice_date DESC, inv.invoice_id DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}
  `;

  const [countRes, rowsRes] = await Promise.all([
    db.query(countSql, params),
    db.query(listSql, [...params, limit, offset]),
  ]);

  const totalCount = Number(countRes.rows[0]?.total_count) || 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / limit));

  const invoices = (rowsRes.rows || []).map((row) => ({
    invoiceId: normalizeBigIntId(row.invoice_id, 'invoice_id'),
    projectId: normalizeBigIntId(row.project_id, 'project_id'),
    quotationId: normalizeOptionalBigIntId(row.quotation_id, 'quotation_id'),
    quotationNumber: row.quotation_number || null,
    invoiceNumber: row.invoice_number,
    invoiceDate: row.invoice_date || null,
    invoiceStatus: row.invoice_status || null,
    currencyCode: row.currency_code || null,
    subtotal: formatOptionalMoney(row.subtotal, 'invoices.subtotal'),
    taxEnabled: typeof row.tax_enabled === 'boolean' ? row.tax_enabled : null,
    taxName: row.tax_name || null,
    taxRate: parseOptionalTaxRate(row.tax_rate, 'invoices.tax_rate'),
    taxAmount: formatOptionalMoney(row.tax_amount, 'invoices.tax_amount'),
    totalAmount: formatRequiredMoney(row.total_amount, 'invoices.total_amount'),
    advancePaid: formatOptionalMoney(row.advance_paid, 'invoices.advance_paid'),
    balanceAmount: formatRequiredMoney(row.balance_amount, 'invoices.balance_amount'),
    issuedBy: normalizeOptionalBigIntId(row.issued_by, 'issued_by'),
    issuedByName: row.issued_by_name || null,
    issuedAt: row.issued_at || null,
    projectCode: row.project_code,
    projectName: row.project_name,
    customerName: row.customer_name,
  }));

  return {
    invoices,
    filters: { search: cleanSearch },
    pagination: {
      page: currentPage,
      pageSize: limit,
      totalCount,
      totalPages,
    },
  };
}

/**
 * Lists ACTIVE projects without an invoice and computes exact final-invoice eligibility
 * plus human-readable blocking reasons when requirements are not yet met.
 */
async function listInvoiceCandidates({ userId, userRole } = {}) {
  assertRole(userId, userRole, ALLOWED_FINANCE_ROLES);

  const sql = `
    SELECT pr.project_id,
           pr.project_code,
           pr.project_name,
           c.full_name AS customer_name,
           ps.stage_order,
           ps.stage_name,
           q.quotation_id,
           q.quotation_number,
           q.total_amount AS quotation_total,
           q.currency_code AS quotation_currency,
           COALESCE(inst.active_count, 0)::int AS active_installation_count,
           COALESCE(inst.incomplete_count, 0)::int AS incomplete_installation_count,
           COALESCE(inst.unverified_count, 0)::int AS unverified_installation_count,
           COALESCE(inst.completed_verified_count, 0)::int AS completed_verified_count
      FROM public.projects pr
      JOIN public.customers c ON c.customer_id = pr.customer_id
      JOIN public.project_stages ps ON ps.stage_id = pr.current_stage_id
      LEFT JOIN public.quotations q ON q.project_id = pr.project_id AND q.quotation_status = 'ACCEPTED'
      LEFT JOIN LATERAL (
        SELECT COUNT(*) FILTER (WHERE i.installation_status <> 'CANCELLED') AS active_count,
               COUNT(*) FILTER (WHERE i.installation_status = 'INCOMPLETE') AS incomplete_count,
               COUNT(*) FILTER (
                 WHERE i.installation_status = 'COMPLETED'
                   AND (i.verified_by IS NULL OR i.verified_at IS NULL)
               ) AS unverified_count,
               COUNT(*) FILTER (
                 WHERE i.installation_status = 'COMPLETED'
                   AND i.verified_by IS NOT NULL
                   AND i.verified_at IS NOT NULL
               ) AS completed_verified_count
          FROM public.installations i
         WHERE i.project_id = pr.project_id
      ) inst ON TRUE
     WHERE pr.project_status = 'ACTIVE'
       AND NOT EXISTS (SELECT 1 FROM public.invoices inv WHERE inv.project_id = pr.project_id)
     ORDER BY pr.project_id DESC
  `;

  const { rows } = await db.query(sql);

  return (rows || []).map((row) => {
    const reasons = [];
    if (!row.quotation_id) {
      reasons.push('Project does not have an ACCEPTED quotation.');
    }
    const activeCount = Number(row.active_installation_count) || 0;
    const incompleteCount = Number(row.incomplete_installation_count) || 0;
    const unverifiedCount = Number(row.unverified_installation_count) || 0;

    if (activeCount === 0) {
      reasons.push('At least one completed and OWNER-verified installation is required.');
    } else {
      if (incompleteCount > 0) {
        reasons.push(`${incompleteCount} installation(s) are still incomplete.`);
      }
      if (unverifiedCount > 0) {
        reasons.push(`${unverifiedCount} completed installation(s) await OWNER verification.`);
      }
    }

    return {
      projectId: normalizeBigIntId(row.project_id, 'project_id'),
      projectCode: row.project_code,
      projectName: row.project_name,
      customerName: row.customer_name,
      stageOrder: Number(row.stage_order),
      stageName: row.stage_name,
      quotationId: normalizeOptionalBigIntId(row.quotation_id, 'quotation_id'),
      quotationNumber: row.quotation_number || null,
      quotationTotal: row.quotation_id != null
        ? formatRequiredMoney(row.quotation_total, 'quotations.total_amount')
        : null,
      currencyCode: row.quotation_currency || null,
      eligible: reasons.length === 0,
      blockingReasons: reasons,
    };
  });
}

/**
 * Retrieves full read-only invoice details along with project payments.
 * Preserves legacy NULL metadata on invoices and payments.
 */
async function getInvoiceDetails({ userId, userRole, invoiceId } = {}) {
  assertRole(userId, userRole, ALLOWED_FINANCE_ROLES);

  const parsedId = parsePositiveBigIntParam(invoiceId);
  if (!parsedId) {
    throw new FinanceError('Invalid invoice ID.', { statusCode: 400 });
  }

  const invoiceSql = `
    SELECT inv.invoice_id,
           inv.project_id,
           inv.quotation_id,
           inv.invoice_number,
           inv.invoice_date,
           inv.invoice_status,
           inv.currency_code,
           inv.subtotal,
           inv.tax_enabled,
           inv.tax_name,
           inv.tax_rate,
           inv.tax_amount,
           inv.total_amount,
           inv.advance_paid,
           inv.balance_amount,
           inv.issued_by,
           inv.issued_at,
           inv.created_at,
           pr.project_code,
           pr.project_name,
           pr.project_status,
           c.full_name AS customer_name,
           q.quotation_number,
           q.currency_code AS quotation_currency_code,
           u.full_name AS issued_by_name,
           public.get_project_effective_advance_total(inv.project_id) AS effective_advance_paid,
           public.get_project_effective_paid_total(inv.project_id) AS effective_total_paid
      FROM public.invoices inv
      JOIN public.projects pr ON pr.project_id = inv.project_id
      JOIN public.customers c ON c.customer_id = pr.customer_id
      LEFT JOIN public.quotations q ON q.quotation_id = inv.quotation_id
      LEFT JOIN public.users u ON u.user_id = inv.issued_by
     WHERE inv.invoice_id = $1
  `;

  const invRes = await db.query(invoiceSql, [parsedId]);
  const row = invRes.rows[0];
  if (!row) {
    return null;
  }

  const projectId = normalizeBigIntId(row.project_id, 'project_id');

  const paymentsSql = `
    SELECT p.payment_id,
           p.payment_number,
           p.payment_type,
           p.amount,
           p.payment_method,
           p.payment_date,
           p.reference_number,
           p.currency_code,
           rev.reversal_status
      FROM public.payments p
      LEFT JOIN LATERAL (
        SELECT r.reversal_status
          FROM public.payment_reversals r
         WHERE r.payment_id = p.payment_id
         ORDER BY r.reversal_id DESC
         LIMIT 1
      ) rev ON TRUE
     WHERE p.project_id = $1
     ORDER BY p.payment_date DESC, p.payment_id DESC
  `;

  const payRes = await db.query(paymentsSql, [projectId]);

  const normalizeIsoCurrency = (val) => {
    if (typeof val !== 'string') return null;
    const clean = val.trim().toUpperCase();
    return /^[A-Z]{3}$/.test(clean) ? clean : null;
  };

  // Authoritative invoice currency: prefer invoice's stored currency; for legacy invoices
  // with NULL currency_code, inherit from the linked accepted quotation when available.
  const storedInvoiceCurrency = normalizeIsoCurrency(row.currency_code);
  const quotationCurrency = normalizeIsoCurrency(row.quotation_currency_code);
  const resolvedInvoiceCurrency = storedInvoiceCurrency || quotationCurrency || null;

  const payments = (payRes.rows || []).map((p) => {
    const pId = normalizeBigIntId(p.payment_id, 'payment_id');
    const storedPaymentCurrency = normalizeIsoCurrency(p.currency_code);
    return {
      paymentId: pId,
      paymentNumber: p.payment_number || null,
      isLegacyPayment: !p.payment_number,
      legacyReference: p.payment_number ? null : `Legacy Payment (ID ${pId})`,
      paymentType: p.payment_type,
      amount: formatRequiredMoney(p.amount, 'payments.amount'),
      paymentMethod: p.payment_method,
      paymentDate: p.payment_date || null,
      referenceNumber: p.reference_number || null,
      currencyCode: storedPaymentCurrency || resolvedInvoiceCurrency || null,
      storedCurrencyCode: storedPaymentCurrency,
      reversalStatus: p.reversal_status || null,
    };
  });

  const advanceSource = row.effective_advance_paid !== undefined && row.effective_advance_paid !== null
    ? row.effective_advance_paid
    : row.advance_paid;

  return {
    invoiceId: normalizeBigIntId(row.invoice_id, 'invoice_id'),
    projectId,
    quotationId: normalizeOptionalBigIntId(row.quotation_id, 'quotation_id'),
    quotationNumber: row.quotation_number || null,
    invoiceNumber: row.invoice_number,
    invoiceDate: row.invoice_date || null,
    invoiceStatus: row.invoice_status || null,
    currencyCode: resolvedInvoiceCurrency,
    storedCurrencyCode: storedInvoiceCurrency,
    subtotal: formatOptionalMoney(row.subtotal, 'invoices.subtotal'),
    taxEnabled: typeof row.tax_enabled === 'boolean' ? row.tax_enabled : null,
    taxName: row.tax_name || null,
    taxRate: parseOptionalTaxRate(row.tax_rate, 'invoices.tax_rate'),
    taxAmount: formatOptionalMoney(row.tax_amount, 'invoices.tax_amount'),
    totalAmount: formatRequiredMoney(row.total_amount, 'invoices.total_amount'),
    advancePaid: formatOptionalMoney(advanceSource, 'invoices.advance_paid'),
    effectiveTotalPaid: formatRequiredMoney(row.effective_total_paid, 'effective_total_paid'),
    balanceAmount: formatRequiredMoney(row.balance_amount, 'invoices.balance_amount'),
    issuedBy: normalizeOptionalBigIntId(row.issued_by, 'issued_by'),
    issuedByName: row.issued_by_name || null,
    issuedAt: row.issued_at || null,
    createdAt: row.created_at || null,
    projectCode: row.project_code,
    projectName: row.project_name,
    projectStatus: row.project_status,
    customerName: row.customer_name,
    payments,
  };
}

/**
 * Lists ACTIVE projects with ACCEPTED quotations for OWNER-only special production approval.
 */
async function listProductionApprovalCandidates({ userId, userRole } = {}) {
  assertRole(userId, userRole, OWNER_ONLY_ROLES);

  const sql = `
    SELECT pr.project_id,
           pr.project_code,
           pr.project_name,
           c.full_name AS customer_name,
           ps.stage_order,
           ps.stage_name,
           q.quotation_id,
           q.quotation_number,
           q.total_amount AS quotation_total,
           q.currency_code AS quotation_currency,
           public.get_project_effective_advance_total(pr.project_id) AS effective_advance_total,
           ppa.approval_id,
           ppa.required_advance_amount,
           ppa.effective_advance_at_approval,
           ppa.reason AS approval_reason,
           ppa.approved_at,
           u.full_name AS approved_by_name
      FROM public.projects pr
      JOIN public.customers c ON c.customer_id = pr.customer_id
      JOIN public.project_stages ps ON ps.stage_id = pr.current_stage_id
      JOIN public.quotations q ON q.project_id = pr.project_id AND q.quotation_status = 'ACCEPTED'
      LEFT JOIN public.project_production_approvals ppa
        ON ppa.project_id = pr.project_id
       AND ppa.quotation_id = q.quotation_id
      LEFT JOIN public.users u ON u.user_id = ppa.approved_by
     WHERE pr.project_status = 'ACTIVE'
     ORDER BY (ppa.approval_id IS NULL) DESC, pr.project_id DESC
  `;

  const { rows } = await db.query(sql);

  return (rows || []).map((row) => {
    const quotationTotalScaled = parseRequiredMoneyScaled(row.quotation_total, 'quotations.total_amount');
    const requiredAdvanceScaled = computeRequiredAdvanceScaled(quotationTotalScaled);
    const effectiveAdvanceScaled = parseRequiredMoneyScaled(
      row.effective_advance_total,
      'effective_advance_total'
    );
    const shortfallScaled = computeRemainingScaled(requiredAdvanceScaled, effectiveAdvanceScaled);
    const currencyCode = row.quotation_currency || null;

    const hasApproval = row.approval_id !== null && row.approval_id !== undefined;
    const meetsAdvanceThreshold = effectiveAdvanceScaled >= requiredAdvanceScaled;

    return {
      projectId: normalizeBigIntId(row.project_id, 'project_id'),
      projectCode: row.project_code,
      projectName: row.project_name,
      customerName: row.customer_name,
      stageOrder: Number(row.stage_order),
      stageName: row.stage_name,
      quotationId: normalizeBigIntId(row.quotation_id, 'quotation_id'),
      quotationNumber: row.quotation_number,
      quotationTotal: formatScaledDecimal(quotationTotalScaled),
      requiredAdvanceAmount: formatScaledDecimal(requiredAdvanceScaled),
      effectiveAdvanceAmount: formatScaledDecimal(effectiveAdvanceScaled),
      shortfallAmount: formatScaledDecimal(shortfallScaled),
      currencyCode,
      meetsAdvanceThreshold,
      hasApproval,
      canApprove: !hasApproval && !meetsAdvanceThreshold,
      approval: hasApproval
        ? {
            approvalId: normalizeBigIntId(row.approval_id, 'approval_id'),
            requiredAdvanceAmount: formatRequiredMoney(
              row.required_advance_amount,
              'project_production_approvals.required_advance_amount'
            ),
            effectiveAdvanceAtApproval: formatRequiredMoney(
              row.effective_advance_at_approval,
              'project_production_approvals.effective_advance_at_approval'
            ),
            reason: row.approval_reason,
            approvedAt: row.approved_at || null,
            approvedByName: row.approved_by_name || null,
          }
        : null,
    };
  });
}

module.exports = {
  MAX_PAGE_SIZE,
  MAX_PG_BIGINT,
  DEFAULT_PAGE_SIZE,
  normalizeBigIntId,
  normalizeOptionalBigIntId,
  parsePositiveBigIntParam,
  listPayments,
  listEligibleProjectsForPayment,
  getPaymentDetails,
  listInvoices,
  listInvoiceCandidates,
  getInvoiceDetails,
  listProductionApprovalCandidates,
};
