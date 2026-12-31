'use strict';

const db = require('../config/database');
const financeFoundationService = require('./financeFoundationService');
const { captureDocumentBrandingSnapshot } = require('./brandingSnapshotService');
const {
  parsePositiveInteger,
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
  validateCustomerDecisionInput,
  MAX_TOTAL_SCALED,
} = require('../validators/quotationValidator');

const ALLOWED_ROLES = new Set(['OWNER', 'ACCOUNTS']);
const READ_ALLOWED_ROLES = new Set(['OWNER', 'ACCOUNTS', 'PROJECT_MANAGER']);
const OWNER_ONLY_ROLES = new Set(['OWNER']);
const VALID_QUOTATION_STATUSES = new Set(['DRAFT', 'PENDING', 'APPROVED', 'SENT', 'ACCEPTED', 'REJECTED']);
const DEFAULT_PAGE_SIZE = 10;
const MAX_PAGE_SIZE = 50;
const STAGE_QUOTATION_ORDER = 4;
const STAGE_ADVANCE_PAYMENT_ORDER = 5;
const STAGE_ADVANCE_PAYMENT_NAME = 'ADVANCE_PAYMENT';

class QuotationError extends financeFoundationService.FinanceError {
  constructor(message, { statusCode = 400, fieldErrors = {} } = {}) {
    super(message, { statusCode, fieldErrors });
    this.name = 'QuotationError';
  }
}

function assertAuthorized(userId, role, allowed = ALLOWED_ROLES) {
  const parsedId = parsePositiveInteger(userId);
  if (!parsedId) {
    throw new QuotationError('Unauthorized: valid authenticated user is required.', { statusCode: 401 });
  }
  if (typeof role !== 'string' || !allowed.has(role)) {
    throw new QuotationError('Forbidden: insufficient role for Quotation Management.', { statusCode: 403 });
  }
  return parsedId;
}

function formatDateOnly(val) {
  if (!val) return null;
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return null;
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, '0');
    const d = String(val.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const str = String(val).trim();
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(str);
  return match ? match[1] : str.slice(0, 10);
}

function escapeWildcard(raw) {
  return raw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function rethrowAsQuotationOrFinance(err) {
  if (err instanceof QuotationError) {
    throw err;
  }

  if (err && err.name === 'FinanceError') {
    throw new QuotationError(err.message, {
      statusCode: err.statusCode || 400,
      fieldErrors: err.fieldErrors || {},
    });
  }

  if (process.env.NODE_ENV !== 'production') {
    console.error('[Quotation DB Diagnostic]', {
      code: err?.code || null,
      message: err?.message || null,
      detail: err?.detail || null,
      constraint: err?.constraint || null,
      table: err?.table || null,
      column: err?.column || null,
    });
  }

  const mapped = financeFoundationService.mapFinanceDbError(
    err,
    'Unable to complete quotation operation.'
  );

  throw new QuotationError(mapped.message, {
    statusCode: mapped.statusCode || 500,
  });
}

async function runActorTx(userId, fn, fallbackMsg) {
  try {
    return await financeFoundationService.withFinanceActorTransaction(userId, fn, fallbackMsg);
  } catch (err) {
    rethrowAsQuotationOrFinance(err);
  }
}

/**
 * Resolves historical Finance Settings as of quotationDate without UTC date shift.
 * Falls back safely to taxEnabled=false, taxRate=null, currencyCode='LKR' when
 * no applicable settings snapshot exists.
 */
async function resolveHistoricalFinanceSettings(client, quotationDate) {
  const todayIso = todayColomboIso();
  let currencyCode = 'LKR';
  let taxEnabled = false;
  let taxName = null;
  let taxRate = null;

  const currencyHistRes = await client.query(
    `SELECT currency_code
       FROM public.finance_setting_history
      WHERE (changed_at AT TIME ZONE 'Asia/Colombo')::date <= $1::date
      ORDER BY changed_at DESC, history_id DESC
      LIMIT 1`,
    [quotationDate]
  );

  if (currencyHistRes.rows[0]?.currency_code) {
    currencyCode = currencyHistRes.rows[0].currency_code;
  } else if (quotationDate >= todayIso) {
    const currentRes = await client.query(
      `SELECT currency_code FROM public.finance_settings WHERE settings_id = 1`
    );
    if (currentRes.rows[0]?.currency_code) {
      currencyCode = currentRes.rows[0].currency_code;
    }
  }

  const taxHistRes = await client.query(
    `SELECT tax_enabled, tax_name, tax_rate
       FROM public.finance_setting_history
      WHERE (
        (tax_enabled = FALSE AND (changed_at AT TIME ZONE 'Asia/Colombo')::date <= $1::date)
        OR
        (tax_enabled = TRUE AND tax_effective_from <= $1::date)
      )
      ORDER BY changed_at DESC, history_id DESC
      LIMIT 1`,
    [quotationDate]
  );

  if (taxHistRes.rows[0]) {
    taxEnabled = Boolean(taxHistRes.rows[0].tax_enabled);
    taxName = taxEnabled ? taxHistRes.rows[0].tax_name || null : null;
    taxRate = taxEnabled && taxHistRes.rows[0].tax_rate != null ? String(taxHistRes.rows[0].tax_rate) : null;
  } else if (quotationDate >= todayIso) {
    const currentTaxRes = await client.query(
      `SELECT tax_enabled, tax_name, tax_rate, tax_effective_from
         FROM public.finance_settings
        WHERE settings_id = 1`
    );
    const cur = currentTaxRes.rows[0];
    if (cur && cur.tax_enabled && formatDateOnly(cur.tax_effective_from) <= quotationDate) {
      taxEnabled = true;
      taxName = cur.tax_name || null;
      taxRate = cur.tax_rate != null ? String(cur.tax_rate) : null;
    }
  }

  return { currencyCode, taxEnabled, taxName, taxRate };
}

async function recalculateQuotationTotals(client, quotationId, { taxEnabled, taxRate }) {
  const itemsRes = await client.query(
    `SELECT total_price FROM public.quotation_items WHERE quotation_id = $1`,
    [quotationId]
  );

  let subtotalScaled = 0n;
  for (const row of itemsRes.rows) {
    const lineScaled = parseScaledDecimal(row.total_price, { allowZero: true, maxScaled: MAX_TOTAL_SCALED });
    if (lineScaled !== null) {
      subtotalScaled += lineScaled;
    }
  }

  const taxRateScaled4 = taxEnabled ? parseTaxRateScaled4(taxRate) : 0n;
  const taxAmountScaled = taxEnabled ? computeTaxAmountScaled(subtotalScaled, taxRateScaled4) : 0n;
  const totalAmountScaled = subtotalScaled + taxAmountScaled;

  if (totalAmountScaled > MAX_TOTAL_SCALED) {
    throw new QuotationError('Quotation total exceeds maximum allowed numeric precision.', { statusCode: 400 });
  }

  const subtotalStr = formatScaledDecimal(subtotalScaled);
  const taxAmountStr = formatScaledDecimal(taxAmountScaled);
  const totalAmountStr = formatScaledDecimal(totalAmountScaled);

  await client.query(
    `UPDATE public.quotations
        SET subtotal = $1,
            tax_amount = $2,
            total_amount = $3
      WHERE quotation_id = $4`,
    [subtotalStr, taxAmountStr, totalAmountStr, quotationId]
  );

  return {
    subtotal: Number(subtotalStr),
    taxAmount: Number(taxAmountStr),
    totalAmount: Number(totalAmountStr),
  };
}

async function insertQuotationHistory(client, {
  quotationId,
  projectId,
  versionNumber,
  actionType,
  oldStatus = null,
  newStatus = null,
  details = null,
  reason = null,
  actorId,
}) {
  await client.query(
    `INSERT INTO public.quotation_history (
       quotation_id, project_id, version_number, action_type,
       old_status, new_status, details, reason, changed_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)`,
    [
      quotationId,
      projectId,
      versionNumber,
      actionType,
      oldStatus,
      newStatus,
      details !== null ? JSON.stringify(details) : null,
      reason,
      actorId,
    ]
  );
}

async function listQuotations({ userId, role, search = '', status = '', page = 1, pageSize = DEFAULT_PAGE_SIZE } = {}) {
  assertAuthorized(userId, role, READ_ALLOWED_ROLES);

  const parsedUserId = parsePositiveInteger(userId);
  const cleanSearch = typeof search === 'string' ? search.trim() : '';
  const rawStatus = typeof status === 'string' ? status.trim().toUpperCase() : '';
  const cleanStatus = VALID_QUOTATION_STATUSES.has(rawStatus) ? rawStatus : '';
  const parsedPage = parsePositiveInteger(page) || 1;
  let parsedPageSize = parsePositiveInteger(pageSize) || DEFAULT_PAGE_SIZE;
  if (parsedPageSize > MAX_PAGE_SIZE) parsedPageSize = MAX_PAGE_SIZE;

  const conditions = [];
  const params = [];
  if (role === 'PROJECT_MANAGER') {
    params.push(parsedUserId);
    conditions.push(`EXISTS (
      SELECT 1 FROM public.project_assignments pa
      WHERE pa.project_id = p.project_id
        AND pa.user_id = $${params.length}
        AND pa.ended_at IS NULL
    )`);
  }
  if (cleanSearch) {
    params.push(`%${escapeWildcard(cleanSearch)}%`);
    const p = `$${params.length}`;
    conditions.push(
      `(COALESCE(q.quotation_number, '') ILIKE ${p} ESCAPE '\\' OR p.project_code ILIKE ${p} ESCAPE '\\' OR p.project_name ILIKE ${p} ESCAPE '\\' OR c.full_name ILIKE ${p} ESCAPE '\\')`
    );
  }
  if (cleanStatus) {
    params.push(cleanStatus);
    conditions.push(`q.quotation_status = $${params.length}`);
  }
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  try {
    const countRes = await db.query(
      `SELECT COUNT(*)::int AS total_count
         FROM public.quotations q
         JOIN public.projects p ON p.project_id = q.project_id
         JOIN public.customers c ON c.customer_id = p.customer_id
        ${whereClause}`,
      params
    );
    const totalCount = Number(countRes.rows[0]?.total_count) || 0;
    const totalPages = Math.max(1, Math.ceil(totalCount / parsedPageSize));
    const safePage = Math.min(parsedPage, totalPages);
    const offset = (safePage - 1) * parsedPageSize;

    const listParams = [...params, parsedPageSize, offset];
    const { rows } = await db.query(
      `SELECT q.quotation_id,
              q.quotation_number,
              q.project_id,
              p.project_code,
              p.project_name,
              c.full_name AS customer_name,
              q.budget_id,
              b.version_number AS budget_version_number,
              q.version_number,
              q.quotation_date,
              q.valid_until,
              q.quotation_status,
              q.currency_code,
              q.tax_enabled,
              q.tax_name,
              q.tax_rate,
              q.subtotal,
              q.tax_amount,
              q.total_amount,
              q.created_at,
              u.full_name AS prepared_by_name
         FROM public.quotations q
         JOIN public.projects p ON p.project_id = q.project_id
         JOIN public.customers c ON c.customer_id = p.customer_id
         JOIN public.budgets b ON b.budget_id = q.budget_id
         LEFT JOIN public.users u ON u.user_id = q.prepared_by
        ${whereClause}
        ORDER BY q.created_at DESC, q.quotation_id DESC
        LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams
    );

    return {
      quotations: rows.map((r) => ({
        quotationId: Number(r.quotation_id),
        quotationNumber: r.quotation_number || null,
        projectId: Number(r.project_id),
        projectCode: r.project_code,
        projectName: r.project_name,
        customerName: r.customer_name,
        budgetId: Number(r.budget_id),
        budgetVersionNumber: Number(r.budget_version_number),
        versionNumber: Number(r.version_number),
        quotationDate: formatDateOnly(r.quotation_date),
        validUntil: formatDateOnly(r.valid_until),
        quotationStatus: r.quotation_status,
        currencyCode: r.currency_code || 'LKR',
        taxEnabled: Boolean(r.tax_enabled),
        taxName: r.tax_name || null,
        taxRate: r.tax_rate !== null && r.tax_rate !== undefined ? Number(r.tax_rate) : null,
        subtotal: Number(r.subtotal) || 0,
        taxAmount: Number(r.tax_amount) || 0,
        totalAmount: Number(r.total_amount) || 0,
        preparedByName: r.prepared_by_name || null,
        createdAt: r.created_at,
      })),
      pagination: { page: safePage, pageSize: parsedPageSize, totalCount, totalPages },
      filters: { search: cleanSearch, status: cleanStatus },
    };
  } catch (err) {
    rethrowAsQuotationOrFinance(err);
  }
}

async function listEligibleBudgetsForQuotation({ userId, role } = {}) {
  assertAuthorized(userId, role);
  try {
    const { rows } = await db.query(
      `SELECT b.budget_id,
              b.project_id,
              b.version_number AS budget_version_number,
              p.project_code,
              p.project_name,
              c.full_name AS customer_name
         FROM public.budgets b
         JOIN public.projects p ON p.project_id = b.project_id
         JOIN public.customers c ON c.customer_id = p.customer_id
         JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
        WHERE b.approval_status = 'APPROVED'
          AND p.project_status = 'ACTIVE'
          AND ps.stage_order = $1
          AND NOT EXISTS (
            SELECT 1 FROM public.quotations q
             WHERE q.project_id = p.project_id
               AND q.quotation_status IN ('DRAFT', 'PENDING', 'APPROVED', 'SENT', 'ACCEPTED')
          )
        ORDER BY p.project_code ASC, b.version_number DESC`,
      [STAGE_QUOTATION_ORDER]
    );

    return rows.map((r) => ({
      budgetId: Number(r.budget_id),
      projectId: Number(r.project_id),
      budgetVersionNumber: Number(r.budget_version_number),
      projectCode: r.project_code,
      projectName: r.project_name,
      customerName: r.customer_name,
    }));
  } catch (err) {
    rethrowAsQuotationOrFinance(err);
  }
}

async function getQuotationDetails({ userId, role, quotationId } = {}) {
  assertAuthorized(userId, role, READ_ALLOWED_ROLES);
  const parsedId = parsePositiveInteger(quotationId);
  if (!parsedId) {
    throw new QuotationError('Invalid quotation identifier.', { statusCode: 400 });
  }
  const isPm = role === 'PROJECT_MANAGER';
  const parsedUserId = parsePositiveInteger(userId);

  try {
    const { rows } = await db.query(
      `SELECT q.*,
              p.project_code,
              p.project_name,
              p.project_status,
              ps.stage_order,
              ps.stage_name,
              c.full_name AS customer_name,
              b.version_number AS budget_version_number,
              b.approval_status AS budget_approval_status,
              prep.full_name AS prepared_by_name,
              sub.full_name AS submitted_by_name,
              app.full_name AS approved_by_name,
              rej.full_name AS rejected_by_name,
              crej.full_name AS customer_rejected_by_name,
              cdrec.full_name AS customer_decision_recorded_by_name
         FROM public.quotations q
         JOIN public.projects p ON p.project_id = q.project_id
         JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
         JOIN public.customers c ON c.customer_id = p.customer_id
         JOIN public.budgets b ON b.budget_id = q.budget_id
         LEFT JOIN public.users prep ON prep.user_id = q.prepared_by
         LEFT JOIN public.users sub ON sub.user_id = q.submitted_by
         LEFT JOIN public.users app ON app.user_id = q.approved_by
         LEFT JOIN public.users rej ON rej.user_id = q.rejected_by
         LEFT JOIN public.users crej ON crej.user_id = q.customer_rejected_by
         LEFT JOIN public.users cdrec ON cdrec.user_id = q.customer_decision_recorded_by
        WHERE q.quotation_id = $1${isPm ? `
          AND EXISTS (
            SELECT 1 FROM public.project_assignments pa
            WHERE pa.project_id = p.project_id
              AND pa.user_id = $2
              AND pa.ended_at IS NULL
          )` : ''}`,
      isPm ? [parsedId, parsedUserId] : [parsedId]
    );
    const q = rows[0];
    if (!q) return null;

    const [itemsRes, historyRes, newerBudgetRes, activeChildRes] = await Promise.all([
      db.query(
        `SELECT quotation_item_id, item_name, description, quantity, unit_price, total_price
           FROM public.quotation_items
          WHERE quotation_id = $1
          ORDER BY quotation_item_id ASC`,
        [parsedId]
      ),
      db.query(
        `SELECT qh.history_id, qh.action_type, qh.old_status, qh.new_status, qh.details, qh.reason,
                qh.changed_by, u.full_name AS changed_by_name, qh.changed_at
           FROM public.quotation_history qh
           LEFT JOIN public.users u ON u.user_id = qh.changed_by
          WHERE qh.quotation_id = $1
          ORDER BY qh.changed_at DESC, qh.history_id DESC`,
        [parsedId]
      ),
      db.query(
        `SELECT budget_id, version_number
           FROM public.budgets
          WHERE project_id = $1
            AND approval_status = 'APPROVED'
            AND version_number > $2
          ORDER BY version_number DESC
          LIMIT 1`,
        [Number(q.project_id), Number(q.budget_version_number)]
      ),
      db.query(
        `SELECT quotation_id, version_number, quotation_status
           FROM public.quotations
          WHERE project_id = $1
            AND quotation_id <> $2
            AND quotation_status IN ('DRAFT', 'PENDING', 'APPROVED', 'SENT', 'ACCEPTED')
          LIMIT 1`,
        [Number(q.project_id), parsedId]
      ),
    ]);

    return {
      quotationId: Number(q.quotation_id),
      quotationNumber: q.quotation_number || null,
      projectId: Number(q.project_id),
      projectCode: q.project_code,
      projectName: q.project_name,
      projectStatus: q.project_status,
      stageOrder: Number(q.stage_order),
      stageName: q.stage_name,
      customerName: q.customer_name,
      budgetId: Number(q.budget_id),
      budgetVersionNumber: Number(q.budget_version_number),
      budgetApprovalStatus: q.budget_approval_status,
      versionNumber: Number(q.version_number),
      quotationDate: formatDateOnly(q.quotation_date),
      validUntil: formatDateOnly(q.valid_until),
      quotationStatus: q.quotation_status,
      currencyCode: q.currency_code || 'LKR',
      taxEnabled: Boolean(q.tax_enabled),
      taxName: q.tax_name || null,
      taxRate: q.tax_rate !== null && q.tax_rate !== undefined ? Number(q.tax_rate) : null,
      subtotal: Number(q.subtotal) || 0,
      taxAmount: Number(q.tax_amount) || 0,
      totalAmount: Number(q.total_amount) || 0,
      quotationNotes: q.quotation_notes || null,
      preparedBy: Number(q.prepared_by),
      preparedByName: q.prepared_by_name || null,
      submittedByName: q.submitted_by_name || null,
      submittedAt: q.submitted_at || null,
      approvedByName: q.approved_by_name || null,
      approvedAt: q.approved_at || null,
      rejectedByName: q.rejected_by_name || null,
      rejectedAt: q.rejected_at || null,
      revisionReason: q.revision_reason || null,
      sentAt: q.sent_at || null,
      acceptedAt: q.accepted_at || null,
      customerRejectedByName: q.customer_rejected_by_name || null,
      customerRejectedAt: q.customer_rejected_at || null,
      customerRejectionReason: q.customer_rejection_reason || null,
      customerDecisionSource: q.customer_decision_source || null,
      customerDecisionReceivedAt: q.customer_decision_received_at || null,
      customerDecisionRecordedAt: q.customer_decision_recorded_at || null,
      customerDecisionRecordedBy: q.customer_decision_recorded_by != null ? Number(q.customer_decision_recorded_by) : null,
      customerDecisionRecordedByName: q.customer_decision_recorded_by_name || null,
      customerDecisionNotes: q.customer_decision_notes || null,
      createdAt: q.created_at,
      newerApprovedBudget: newerBudgetRes.rows[0]
        ? {
            budgetId: Number(newerBudgetRes.rows[0].budget_id),
            versionNumber: Number(newerBudgetRes.rows[0].version_number),
          }
        : null,
      hasActiveSuccessor: Boolean(activeChildRes.rows[0]),
      items: itemsRes.rows.map((it) => ({
        quotationItemId: Number(it.quotation_item_id),
        itemName: it.item_name,
        description: it.description || null,
        quantity: Number(it.quantity),
        unitPrice: Number(it.unit_price),
        totalPrice: Number(it.total_price),
      })),
      history: historyRes.rows.map((h) => ({
        historyId: Number(h.history_id),
        actionType: h.action_type,
        oldStatus: h.old_status || null,
        newStatus: h.new_status || null,
        details: h.details || null,
        reason: h.reason || null,
        changedBy: Number(h.changed_by),
        changedByName: h.changed_by_name || null,
        changedAt: h.changed_at,
      })),
    };
  } catch (err) {
    rethrowAsQuotationOrFinance(err);
  }
}

async function createDraftQuotation({ userId, role, projectId, budgetId, quotationDate, validUntil, quotationNotes } = {}) {
  const actorId = assertAuthorized(userId, role);
  const validation = validateCreateQuotationInput({ projectId, budgetId, quotationDate, validUntil, quotationNotes });
  if (!validation.valid) {
    throw new QuotationError('Please fix the validation errors in the quotation form.', {
      statusCode: 400,
      fieldErrors: validation.fieldErrors,
    });
  }
  const clean = validation.value;

  return runActorTx(actorId, async (client) => {
    const projRes = await client.query(
      `SELECT p.project_id, p.project_status, ps.stage_order
         FROM public.projects p
         JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
        WHERE p.project_id = $1
        FOR UPDATE OF p`,
      [clean.projectId]
    );
    const project = projRes.rows[0];
    if (!project) throw new QuotationError('Project not found.', { statusCode: 404 });
    if (project.project_status !== 'ACTIVE') {
      throw new QuotationError('Quotations can only be created for ACTIVE projects.', { statusCode: 409 });
    }
    if (Number(project.stage_order) !== STAGE_QUOTATION_ORDER) {
      throw new QuotationError('Quotations can only be created when the project is at Stage 4 (BUDGET_AND_QUOTATION).', {
        statusCode: 409,
      });
    }

    const budgetRes = await client.query(
      `SELECT budget_id, project_id, approval_status
         FROM public.budgets
        WHERE budget_id = $1 AND project_id = $2`,
      [clean.budgetId, clean.projectId]
    );
    const budget = budgetRes.rows[0];
    if (!budget) {
      throw new QuotationError('Selected budget does not belong to this project.', { statusCode: 400 });
    }
    if (budget.approval_status !== 'APPROVED') {
      throw new QuotationError('Quotations can only be created from an OWNER-approved budget.', { statusCode: 409 });
    }

    const activeRes = await client.query(
      `SELECT quotation_id FROM public.quotations
        WHERE project_id = $1 AND quotation_status IN ('DRAFT', 'PENDING', 'APPROVED', 'SENT', 'ACCEPTED')
        LIMIT 1`,
      [clean.projectId]
    );
    if (activeRes.rows[0]) {
      throw new QuotationError('An active or accepted quotation already exists for this project.', { statusCode: 409 });
    }

    const verRes = await client.query(
      `SELECT COALESCE(MAX(version_number), 0)::int + 1 AS next_version
         FROM public.quotations WHERE project_id = $1`,
      [clean.projectId]
    );
    const nextVersion = Number(verRes.rows[0].next_version);
    const quotationNumber = await financeFoundationService.allocateDocumentNumber(client, 'QUOTATION');
    const settingsSnapshot = await resolveHistoricalFinanceSettings(client, clean.quotationDate);

    const insRes = await client.query(
      `INSERT INTO public.quotations (
         project_id, budget_id, version_number, quotation_number,
         quotation_date, valid_until, quotation_status, prepared_by, quotation_notes,
         currency_code, tax_enabled, tax_name, tax_rate, subtotal, tax_amount, total_amount
       ) VALUES ($1, $2, $3, $4, $5, $6, 'DRAFT', $7, $8, $9, $10, $11, $12, 0, 0, 0)
       RETURNING quotation_id`,
      [
        clean.projectId,
        clean.budgetId,
        nextVersion,
        quotationNumber,
        clean.quotationDate,
        clean.validUntil,
        actorId,
        clean.quotationNotes,
        settingsSnapshot.currencyCode,
        settingsSnapshot.taxEnabled,
        settingsSnapshot.taxName,
        settingsSnapshot.taxRate,
      ]
    );
    const quotationId = Number(insRes.rows[0].quotation_id);

    await insertQuotationHistory(client, {
      quotationId,
      projectId: clean.projectId,
      versionNumber: nextVersion,
      actionType: 'CREATED',
      newStatus: 'DRAFT',
      details: { quotationNumber, budgetId: clean.budgetId, currencyCode: settingsSnapshot.currencyCode },
      actorId,
    });

    await financeFoundationService.recordFinanceAudit(client, {
      entityType: 'QUOTATION',
      entityId: String(quotationId),
      actionType: 'CREATE',
      newValues: {
        quotationNumber,
        projectId: clean.projectId,
        budgetId: clean.budgetId,
        versionNumber: nextVersion,
        quotationStatus: 'DRAFT',
      },
    });

    return { quotationId, quotationNumber, versionNumber: nextVersion };
  }, 'Unable to create draft quotation.');
}

async function lockDraftQuotationForMutation(client, quotationId) {
  const res = await client.query(
    `SELECT quotation_id, project_id, budget_id, version_number, quotation_status,
            quotation_date, tax_enabled, tax_rate
       FROM public.quotations
      WHERE quotation_id = $1
      FOR UPDATE`,
    [quotationId]
  );
  const q = res.rows[0];
  if (!q) throw new QuotationError('Quotation not found.', { statusCode: 404 });
  if (q.quotation_status !== 'DRAFT') {
    throw new QuotationError(`Quotation cannot be edited in ${q.quotation_status} status.`, { statusCode: 409 });
  }
  return q;
}

async function updateDraftQuotationHeader({ userId, role, quotationId, quotationDate, validUntil, quotationNotes } = {}) {
  const actorId = assertAuthorized(userId, role);
  const parsedId = parsePositiveInteger(quotationId);
  if (!parsedId) throw new QuotationError('Invalid quotation identifier.', { statusCode: 400 });

  const validation = validateHeaderUpdateInput({ quotationDate, validUntil, quotationNotes });
  if (!validation.valid) {
    throw new QuotationError('Please fix the validation errors.', {
      statusCode: 400,
      fieldErrors: validation.fieldErrors,
    });
  }
  const clean = validation.value;

  return runActorTx(actorId, async (client) => {
    const q = await lockDraftQuotationForMutation(client, parsedId);
    const currentDate = formatDateOnly(q.quotation_date);
    let taxEnabled = Boolean(q.tax_enabled);
    let taxRate = q.tax_rate;

    if (clean.quotationDate !== currentDate) {
      const snap = await resolveHistoricalFinanceSettings(client, clean.quotationDate);
      taxEnabled = snap.taxEnabled;
      taxRate = snap.taxRate;
      await client.query(
        `UPDATE public.quotations
            SET quotation_date = $1,
                valid_until = $2,
                quotation_notes = $3,
                currency_code = $4,
                tax_enabled = $5,
                tax_name = $6,
                tax_rate = $7
          WHERE quotation_id = $8`,
        [clean.quotationDate, clean.validUntil, clean.quotationNotes, snap.currencyCode, snap.taxEnabled, snap.taxName, snap.taxRate, parsedId]
      );
    } else {
      await client.query(
        `UPDATE public.quotations
            SET valid_until = $1,
                quotation_notes = $2
          WHERE quotation_id = $3`,
        [clean.validUntil, clean.quotationNotes, parsedId]
      );
    }

    return recalculateQuotationTotals(client, parsedId, { taxEnabled, taxRate });
  }, 'Unable to update draft quotation.');
}

async function importBudgetItemsToQuotation({ userId, role, quotationId } = {}) {
  const actorId = assertAuthorized(userId, role);
  const parsedId = parsePositiveInteger(quotationId);
  if (!parsedId) throw new QuotationError('Invalid quotation identifier.', { statusCode: 400 });

  return runActorTx(actorId, async (client) => {
    const q = await lockDraftQuotationForMutation(client, parsedId);
    const budgetItemsRes = await client.query(
      `SELECT item_name, description, quantity, unit_cost, total_cost
         FROM public.budget_items
        WHERE budget_id = $1
        ORDER BY budget_item_id ASC`,
      [Number(q.budget_id)]
    );
    if (budgetItemsRes.rows.length === 0) {
      throw new QuotationError('Linked approved budget has no items to import.', { statusCode: 400 });
    }

    for (const bi of budgetItemsRes.rows) {
      const unitPrice = Number(bi.unit_cost) || 0;
      const quantity = Number(bi.quantity) || 0;
      const lineTotal =
        bi.total_cost !== null && bi.total_cost !== undefined
          ? Number(bi.total_cost)
          : Math.round(quantity * unitPrice * 100) / 100;
      await client.query(
        `INSERT INTO public.quotation_items (quotation_id, item_name, description, quantity, unit_price, total_price)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [parsedId, bi.item_name, bi.description, bi.quantity, unitPrice.toFixed(2), lineTotal.toFixed(2)]
      );
    }

    const totals = await recalculateQuotationTotals(client, parsedId, {
      taxEnabled: Boolean(q.tax_enabled),
      taxRate: q.tax_rate,
    });

    await insertQuotationHistory(client, {
      quotationId: parsedId,
      projectId: Number(q.project_id),
      versionNumber: Number(q.version_number),
      actionType: 'BUDGET_ITEMS_IMPORTED',
      oldStatus: 'DRAFT',
      newStatus: 'DRAFT',
      details: { budgetId: Number(q.budget_id), importedCount: budgetItemsRes.rows.length, ...totals },
      actorId,
    });

    await financeFoundationService.recordFinanceAudit(client, {
      entityType: 'QUOTATION_ITEM',
      entityId: String(parsedId),
      actionType: 'IMPORT_FROM_BUDGET',
      newValues: { budgetId: Number(q.budget_id), importedCount: budgetItemsRes.rows.length, ...totals },
    });

    return { importedCount: budgetItemsRes.rows.length, ...totals };
  }, 'Unable to import budget items.');
}

async function addQuotationItem({ userId, role, quotationId, itemName, description, quantity, unitPrice } = {}) {
  const actorId = assertAuthorized(userId, role);
  const parsedId = parsePositiveInteger(quotationId);
  if (!parsedId) throw new QuotationError('Invalid quotation identifier.', { statusCode: 400 });

  const validation = validateQuotationItemInput({ itemName, description, quantity, unitPrice });
  if (!validation.valid) {
    throw new QuotationError('Please fix the item validation errors.', {
      statusCode: 400,
      fieldErrors: validation.fieldErrors,
    });
  }
  const item = validation.value;

  return runActorTx(actorId, async (client) => {
    const q = await lockDraftQuotationForMutation(client, parsedId);
    const insRes = await client.query(
      `INSERT INTO public.quotation_items (quotation_id, item_name, description, quantity, unit_price, total_price)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING quotation_item_id`,
      [parsedId, item.itemName, item.description, item.quantity, item.unitPrice, item.totalPrice]
    );
    const itemId = Number(insRes.rows[0].quotation_item_id);

    const totals = await recalculateQuotationTotals(client, parsedId, {
      taxEnabled: Boolean(q.tax_enabled),
      taxRate: q.tax_rate,
    });

    const snapshot = {
      quotationItemId: itemId,
      itemName: item.itemName,
      quantity: Number(item.quantity),
      unitPrice: Number(item.unitPrice),
      totalPrice: Number(item.totalPrice),
      ...totals,
    };

    await insertQuotationHistory(client, {
      quotationId: parsedId,
      projectId: Number(q.project_id),
      versionNumber: Number(q.version_number),
      actionType: 'ITEM_ADDED',
      oldStatus: 'DRAFT',
      newStatus: 'DRAFT',
      details: snapshot,
      actorId,
    });

    await financeFoundationService.recordFinanceAudit(client, {
      entityType: 'QUOTATION_ITEM',
      entityId: String(itemId),
      actionType: 'CREATE',
      newValues: snapshot,
    });

    return { quotationItemId: itemId, ...totals };
  }, 'Unable to add quotation item.');
}

async function updateQuotationItem({ userId, role, quotationId, itemId, itemName, description, quantity, unitPrice } = {}) {
  const actorId = assertAuthorized(userId, role);
  const parsedId = parsePositiveInteger(quotationId);
  const parsedItemId = parsePositiveInteger(itemId);
  if (!parsedId || !parsedItemId) {
    throw new QuotationError('Invalid quotation or item identifier.', { statusCode: 400 });
  }

  const validation = validateQuotationItemInput({ itemName, description, quantity, unitPrice });
  if (!validation.valid) {
    throw new QuotationError('Please fix the item validation errors.', {
      statusCode: 400,
      fieldErrors: validation.fieldErrors,
    });
  }
  const item = validation.value;

  return runActorTx(actorId, async (client) => {
    const q = await lockDraftQuotationForMutation(client, parsedId);
    const oldRes = await client.query(
      `SELECT quotation_item_id, item_name, description, quantity, unit_price, total_price
         FROM public.quotation_items
        WHERE quotation_item_id = $1 AND quotation_id = $2
        FOR UPDATE`,
      [parsedItemId, parsedId]
    );
    const oldItem = oldRes.rows[0];
    if (!oldItem) throw new QuotationError('Quotation item not found.', { statusCode: 404 });

    await client.query(
      `UPDATE public.quotation_items
          SET item_name = $1, description = $2, quantity = $3, unit_price = $4, total_price = $5
        WHERE quotation_item_id = $6 AND quotation_id = $7`,
      [item.itemName, item.description, item.quantity, item.unitPrice, item.totalPrice, parsedItemId, parsedId]
    );

    const totals = await recalculateQuotationTotals(client, parsedId, {
      taxEnabled: Boolean(q.tax_enabled),
      taxRate: q.tax_rate,
    });

    const oldSnap = {
      itemName: oldItem.item_name,
      quantity: Number(oldItem.quantity),
      unitPrice: Number(oldItem.unit_price),
      totalPrice: Number(oldItem.total_price),
    };
    const newSnap = {
      itemName: item.itemName,
      quantity: Number(item.quantity),
      unitPrice: Number(item.unitPrice),
      totalPrice: Number(item.totalPrice),
      ...totals,
    };

    await insertQuotationHistory(client, {
      quotationId: parsedId,
      projectId: Number(q.project_id),
      versionNumber: Number(q.version_number),
      actionType: 'ITEM_UPDATED',
      oldStatus: 'DRAFT',
      newStatus: 'DRAFT',
      details: { quotationItemId: parsedItemId, old: oldSnap, new: newSnap },
      actorId,
    });

    await financeFoundationService.recordFinanceAudit(client, {
      entityType: 'QUOTATION_ITEM',
      entityId: String(parsedItemId),
      actionType: 'UPDATE',
      oldValues: oldSnap,
      newValues: newSnap,
    });

    return { quotationItemId: parsedItemId, ...totals };
  }, 'Unable to update quotation item.');
}

async function deleteQuotationItem({ userId, role, quotationId, itemId } = {}) {
  const actorId = assertAuthorized(userId, role);
  const parsedId = parsePositiveInteger(quotationId);
  const parsedItemId = parsePositiveInteger(itemId);
  if (!parsedId || !parsedItemId) {
    throw new QuotationError('Invalid quotation or item identifier.', { statusCode: 400 });
  }

  return runActorTx(actorId, async (client) => {
    const q = await lockDraftQuotationForMutation(client, parsedId);
    const oldRes = await client.query(
      `SELECT quotation_item_id, item_name, quantity, unit_price, total_price
         FROM public.quotation_items
        WHERE quotation_item_id = $1 AND quotation_id = $2
        FOR UPDATE`,
      [parsedItemId, parsedId]
    );
    const oldItem = oldRes.rows[0];
    if (!oldItem) throw new QuotationError('Quotation item not found.', { statusCode: 404 });

    await client.query('SELECT public.delete_draft_quotation_item($1, $2)', [parsedItemId, parsedId]);

    const totals = await recalculateQuotationTotals(client, parsedId, {
      taxEnabled: Boolean(q.tax_enabled),
      taxRate: q.tax_rate,
    });

    const oldSnap = {
      quotationItemId: parsedItemId,
      itemName: oldItem.item_name,
      quantity: Number(oldItem.quantity),
      unitPrice: Number(oldItem.unit_price),
      totalPrice: Number(oldItem.total_price),
    };

    await insertQuotationHistory(client, {
      quotationId: parsedId,
      projectId: Number(q.project_id),
      versionNumber: Number(q.version_number),
      actionType: 'ITEM_REMOVED',
      oldStatus: 'DRAFT',
      newStatus: 'DRAFT',
      details: { ...oldSnap, ...totals },
      actorId,
    });

    await financeFoundationService.recordFinanceAudit(client, {
      entityType: 'QUOTATION_ITEM',
      entityId: String(parsedItemId),
      actionType: 'DELETE',
      oldValues: oldSnap,
      newValues: totals,
    });

    return totals;
  }, 'Unable to remove quotation item.');
}

async function submitQuotation({ userId, role, quotationId } = {}) {
  const actorId = assertAuthorized(userId, role);
  const parsedId = parsePositiveInteger(quotationId);
  if (!parsedId) throw new QuotationError('Invalid quotation identifier.', { statusCode: 400 });

  return runActorTx(actorId, async (client) => {
    const q = await lockDraftQuotationForMutation(client, parsedId);
    const cntRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM public.quotation_items WHERE quotation_id = $1`,
      [parsedId]
    );
    if ((Number(cntRes.rows[0]?.cnt) || 0) === 0) {
      throw new QuotationError('Add at least one line item before submitting for Owner approval.', { statusCode: 400 });
    }

    await client.query(
      `UPDATE public.quotations
          SET quotation_status = 'PENDING',
              submitted_by = $1,
              submitted_at = CURRENT_TIMESTAMP
        WHERE quotation_id = $2`,
      [actorId, parsedId]
    );

    await insertQuotationHistory(client, {
      quotationId: parsedId,
      projectId: Number(q.project_id),
      versionNumber: Number(q.version_number),
      actionType: 'SUBMITTED',
      oldStatus: 'DRAFT',
      newStatus: 'PENDING',
      actorId,
    });

    await financeFoundationService.recordFinanceAudit(client, {
      entityType: 'QUOTATION',
      entityId: String(parsedId),
      actionType: 'SUBMIT',
      oldValues: { quotationStatus: 'DRAFT' },
      newValues: { quotationStatus: 'PENDING' },
    });

    return { quotationId: parsedId, quotationStatus: 'PENDING' };
  }, 'Unable to submit quotation.');
}

async function approveQuotation({ userId, role, quotationId } = {}) {
  const actorId = assertAuthorized(userId, role, OWNER_ONLY_ROLES);
  const parsedId = parsePositiveInteger(quotationId);
  if (!parsedId) throw new QuotationError('Invalid quotation identifier.', { statusCode: 400 });

  return runActorTx(actorId, async (client) => {
    const res = await client.query(
      `SELECT quotation_id, project_id, version_number, quotation_status
         FROM public.quotations WHERE quotation_id = $1 FOR UPDATE`,
      [parsedId]
    );
    const q = res.rows[0];
    if (!q) throw new QuotationError('Quotation not found.', { statusCode: 404 });
    if (q.quotation_status !== 'PENDING') {
      throw new QuotationError(`Only PENDING quotations can be approved (current: ${q.quotation_status}).`, {
        statusCode: 409,
      });
    }

    await client.query(
      `UPDATE public.quotations
          SET quotation_status = 'APPROVED',
              approved_by = $1,
              approved_at = CURRENT_TIMESTAMP
        WHERE quotation_id = $2`,
      [actorId, parsedId]
    );

    await insertQuotationHistory(client, {
      quotationId: parsedId,
      projectId: Number(q.project_id),
      versionNumber: Number(q.version_number),
      actionType: 'APPROVED',
      oldStatus: 'PENDING',
      newStatus: 'APPROVED',
      actorId,
    });

    await financeFoundationService.recordFinanceAudit(client, {
      entityType: 'QUOTATION',
      entityId: String(parsedId),
      actionType: 'APPROVE',
      oldValues: { quotationStatus: 'PENDING' },
      newValues: { quotationStatus: 'APPROVED' },
    });

    return { quotationId: parsedId, quotationStatus: 'APPROVED' };
  }, 'Unable to approve quotation.');
}

async function requestQuotationRevision({ userId, role, quotationId, revisionReason } = {}) {
  const actorId = assertAuthorized(userId, role, OWNER_ONLY_ROLES);
  const parsedId = parsePositiveInteger(quotationId);
  if (!parsedId) throw new QuotationError('Invalid quotation identifier.', { statusCode: 400 });

  const reasonCheck = validateRevisionReason(revisionReason);
  if (!reasonCheck.valid) {
    throw new QuotationError(reasonCheck.error, {
      statusCode: 400,
      fieldErrors: { revisionReason: reasonCheck.error },
    });
  }

  return runActorTx(actorId, async (client) => {
    const res = await client.query(
      `SELECT quotation_id, project_id, version_number, quotation_status
         FROM public.quotations WHERE quotation_id = $1 FOR UPDATE`,
      [parsedId]
    );
    const q = res.rows[0];
    if (!q) throw new QuotationError('Quotation not found.', { statusCode: 404 });
    if (q.quotation_status !== 'PENDING') {
      throw new QuotationError(`Only PENDING quotations can be returned for revision (current: ${q.quotation_status}).`, {
        statusCode: 409,
      });
    }

    await client.query(
      `UPDATE public.quotations
          SET quotation_status = 'REJECTED',
              rejected_by = $1,
              rejected_at = CURRENT_TIMESTAMP,
              revision_reason = $2
        WHERE quotation_id = $3`,
      [actorId, reasonCheck.value, parsedId]
    );

    await insertQuotationHistory(client, {
      quotationId: parsedId,
      projectId: Number(q.project_id),
      versionNumber: Number(q.version_number),
      actionType: 'REVISION_REQUESTED',
      oldStatus: 'PENDING',
      newStatus: 'REJECTED',
      reason: reasonCheck.value,
      actorId,
    });

    await financeFoundationService.recordFinanceAudit(client, {
      entityType: 'QUOTATION',
      entityId: String(parsedId),
      actionType: 'REQUEST_REVISION',
      oldValues: { quotationStatus: 'PENDING' },
      newValues: { quotationStatus: 'REJECTED' },
      reason: reasonCheck.value,
    });

    return { quotationId: parsedId, quotationStatus: 'REJECTED' };
  }, 'Unable to request quotation revision.');
}

async function sendQuotation({ userId, role, quotationId } = {}) {
  const actorId = assertAuthorized(userId, role);
  const parsedId = parsePositiveInteger(quotationId);
  if (!parsedId) throw new QuotationError('Invalid quotation identifier.', { statusCode: 400 });

  return runActorTx(actorId, async (client) => {
    const res = await client.query(
      `SELECT quotation_id, project_id, version_number, quotation_status
         FROM public.quotations WHERE quotation_id = $1 FOR UPDATE`,
      [parsedId]
    );
    const q = res.rows[0];
    if (!q) throw new QuotationError('Quotation not found.', { statusCode: 404 });
    if (q.quotation_status !== 'APPROVED') {
      throw new QuotationError(`Only OWNER-approved quotations can be sent (current: ${q.quotation_status}).`, {
        statusCode: 409,
      });
    }

    await client.query(
      `UPDATE public.quotations
          SET quotation_status = 'SENT',
              sent_at = CURRENT_TIMESTAMP
        WHERE quotation_id = $1`,
      [parsedId]
    );

    await insertQuotationHistory(client, {
      quotationId: parsedId,
      projectId: Number(q.project_id),
      versionNumber: Number(q.version_number),
      actionType: 'SENT',
      oldStatus: 'APPROVED',
      newStatus: 'SENT',
      actorId,
    });

    await financeFoundationService.recordFinanceAudit(client, {
      entityType: 'QUOTATION',
      entityId: String(parsedId),
      actionType: 'SEND',
      oldValues: { quotationStatus: 'APPROVED' },
      newValues: { quotationStatus: 'SENT' },
    });

    await captureDocumentBrandingSnapshot(client, {
      documentType: 'QUOTATION',
      documentId: String(parsedId),
    });

    return { quotationId: parsedId, quotationStatus: 'SENT' };
  }, 'Unable to mark quotation as sent.');
}

async function acceptQuotation({
  userId,
  role,
  quotationId,
  customerDecisionSource,
  customerDecisionReceivedAt,
  customerDecisionNotes,
} = {}) {
  const actorId = assertAuthorized(userId, role);
  const parsedId = parsePositiveInteger(quotationId);
  if (!parsedId) throw new QuotationError('Invalid quotation identifier.', { statusCode: 400 });

  const decisionCheck = validateCustomerDecisionInput({
    customerDecisionSource,
    customerDecisionReceivedAt,
    customerDecisionNotes,
    requireRejectionReason: false,
  });
  if (!decisionCheck.valid) {
    throw new QuotationError('Please fix the customer acceptance details.', {
      statusCode: 400,
      fieldErrors: decisionCheck.fieldErrors,
    });
  }
  const decision = decisionCheck.value;

  return runActorTx(actorId, async (client) => {
    const res = await client.query(
      `SELECT quotation_id, project_id, version_number, quotation_status
         FROM public.quotations WHERE quotation_id = $1 FOR UPDATE`,
      [parsedId]
    );
    const q = res.rows[0];
    if (!q) throw new QuotationError('Quotation not found.', { statusCode: 404 });
    if (q.quotation_status !== 'SENT') {
      throw new QuotationError(`Only SENT quotations can be accepted by the customer (current: ${q.quotation_status}).`, {
        statusCode: 409,
      });
    }

    const projRes = await client.query(
      `SELECT p.project_id, p.project_status, ps.stage_order
         FROM public.projects p
         JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
        WHERE p.project_id = $1
        FOR UPDATE OF p`,
      [Number(q.project_id)]
    );
    const project = projRes.rows[0];
    if (!project || project.project_status !== 'ACTIVE') {
      throw new QuotationError('Quotation acceptance is only allowed for ACTIVE projects.', { statusCode: 409 });
    }
    if (Number(project.stage_order) !== STAGE_QUOTATION_ORDER) {
      throw new QuotationError('Quotation acceptance is only allowed at Stage 4 (BUDGET_AND_QUOTATION).', {
        statusCode: 409,
      });
    }

    const updRes = await client.query(
      `UPDATE public.quotations
          SET quotation_status = 'ACCEPTED',
              accepted_at = CURRENT_TIMESTAMP,
              customer_decision_source = $2,
              customer_decision_received_at = $3::timestamptz,
              customer_decision_recorded_at = CURRENT_TIMESTAMP,
              customer_decision_recorded_by = $4,
              customer_decision_notes = $5
        WHERE quotation_id = $1
        RETURNING customer_decision_recorded_at`,
      [
        parsedId,
        decision.customerDecisionSource,
        decision.customerDecisionReceivedAt,
        actorId,
        decision.customerDecisionNotes,
      ]
    );
    const recordedAt = updRes.rows[0]?.customer_decision_recorded_at || null;

    const stageRes = await client.query(
      `SELECT stage_id FROM public.project_stages
        WHERE stage_order = $1 AND stage_name = $2 AND is_active = TRUE
        LIMIT 1`,
      [STAGE_ADVANCE_PAYMENT_ORDER, STAGE_ADVANCE_PAYMENT_NAME]
    );
    const stage5Id = stageRes.rows[0]?.stage_id;
    if (!stage5Id) {
      throw new QuotationError('Target stage ADVANCE_PAYMENT (Stage 5) is not configured.', { statusCode: 500 });
    }

    await client.query('SELECT public.change_project_stage($1, $2, $3, $4, $5)', [
      Number(q.project_id),
      actorId,
      Number(stage5Id),
      false,
      `Quotation v${Number(q.version_number)} accepted by customer.`,
    ]);

    const decisionMeta = {
      customerDecisionSource: decision.customerDecisionSource,
      customerDecisionReceivedAt: decision.customerDecisionReceivedAt,
      customerDecisionNotes: decision.customerDecisionNotes,
      customerDecisionRecordedAt: recordedAt,
      customerDecisionRecordedBy: actorId,
    };

    await insertQuotationHistory(client, {
      quotationId: parsedId,
      projectId: Number(q.project_id),
      versionNumber: Number(q.version_number),
      actionType: 'ACCEPTED',
      oldStatus: 'SENT',
      newStatus: 'ACCEPTED',
      details: decisionMeta,
      actorId,
    });

    await financeFoundationService.recordFinanceAudit(client, {
      entityType: 'QUOTATION',
      entityId: String(parsedId),
      actionType: 'ACCEPT',
      oldValues: { quotationStatus: 'SENT', stageOrder: STAGE_QUOTATION_ORDER },
      newValues: { quotationStatus: 'ACCEPTED', stageOrder: STAGE_ADVANCE_PAYMENT_ORDER, ...decisionMeta },
    });

    return { quotationId: parsedId, quotationStatus: 'ACCEPTED', stageAdvanced: true, ...decisionMeta };
  }, 'Unable to record quotation acceptance.');
}

async function rejectQuotationByCustomer({
  userId,
  role,
  quotationId,
  customerDecisionSource,
  customerDecisionReceivedAt,
  customerDecisionNotes,
  customerRejectionReason,
} = {}) {
  const actorId = assertAuthorized(userId, role);
  const parsedId = parsePositiveInteger(quotationId);
  if (!parsedId) throw new QuotationError('Invalid quotation identifier.', { statusCode: 400 });

  const decisionCheck = validateCustomerDecisionInput({
    customerDecisionSource,
    customerDecisionReceivedAt,
    customerDecisionNotes,
    customerRejectionReason,
    requireRejectionReason: true,
  });
  if (!decisionCheck.valid) {
    throw new QuotationError('Please fix the customer rejection details.', {
      statusCode: 400,
      fieldErrors: decisionCheck.fieldErrors,
    });
  }
  const decision = decisionCheck.value;

  return runActorTx(actorId, async (client) => {
    const res = await client.query(
      `SELECT quotation_id, project_id, version_number, quotation_status
         FROM public.quotations WHERE quotation_id = $1 FOR UPDATE`,
      [parsedId]
    );
    const q = res.rows[0];
    if (!q) throw new QuotationError('Quotation not found.', { statusCode: 404 });
    if (q.quotation_status !== 'SENT') {
      throw new QuotationError(`Only SENT quotations can be marked as customer-rejected (current: ${q.quotation_status}).`, {
        statusCode: 409,
      });
    }

    const updRes = await client.query(
      `UPDATE public.quotations
          SET quotation_status = 'REJECTED',
              customer_rejected_by = $1,
              customer_rejected_at = CURRENT_TIMESTAMP,
              customer_rejection_reason = $2,
              customer_decision_source = $3,
              customer_decision_received_at = $4::timestamptz,
              customer_decision_recorded_at = CURRENT_TIMESTAMP,
              customer_decision_recorded_by = $1,
              customer_decision_notes = $5
        WHERE quotation_id = $6
        RETURNING customer_decision_recorded_at`,
      [
        actorId,
        decision.customerRejectionReason,
        decision.customerDecisionSource,
        decision.customerDecisionReceivedAt,
        decision.customerDecisionNotes,
        parsedId,
      ]
    );
    const recordedAt = updRes.rows[0]?.customer_decision_recorded_at || null;

    const decisionMeta = {
      customerDecisionSource: decision.customerDecisionSource,
      customerDecisionReceivedAt: decision.customerDecisionReceivedAt,
      customerDecisionNotes: decision.customerDecisionNotes,
      customerDecisionRecordedAt: recordedAt,
      customerDecisionRecordedBy: actorId,
    };

    await insertQuotationHistory(client, {
      quotationId: parsedId,
      projectId: Number(q.project_id),
      versionNumber: Number(q.version_number),
      actionType: 'CUSTOMER_REJECTED',
      oldStatus: 'SENT',
      newStatus: 'REJECTED',
      details: decisionMeta,
      reason: decision.customerRejectionReason,
      actorId,
    });

    await financeFoundationService.recordFinanceAudit(client, {
      entityType: 'QUOTATION',
      entityId: String(parsedId),
      actionType: 'CUSTOMER_REJECT',
      oldValues: { quotationStatus: 'SENT' },
      newValues: { quotationStatus: 'REJECTED', ...decisionMeta },
      reason: decision.customerRejectionReason,
    });

    return { quotationId: parsedId, quotationStatus: 'REJECTED', ...decisionMeta };
  }, 'Unable to record customer rejection.');
}

async function createRevisionFromQuotation({ userId, role, quotationId, budgetId = null } = {}) {
  const actorId = assertAuthorized(userId, role);
  const parsedId = parsePositiveInteger(quotationId);
  if (!parsedId) throw new QuotationError('Invalid quotation identifier.', { statusCode: 400 });

  return runActorTx(actorId, async (client) => {
    const srcRes = await client.query(
      `SELECT quotation_id, project_id, budget_id, version_number, quotation_status, quotation_notes
         FROM public.quotations WHERE quotation_id = $1 FOR UPDATE`,
      [parsedId]
    );
    const src = srcRes.rows[0];
    if (!src) throw new QuotationError('Source quotation not found.', { statusCode: 404 });
    if (src.quotation_status !== 'REJECTED') {
      throw new QuotationError('Only REJECTED quotations can be revised into a new version.', { statusCode: 409 });
    }

    const projectId = Number(src.project_id);
    const projRes = await client.query(
      `SELECT p.project_id, p.project_status, ps.stage_order
         FROM public.projects p
         JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
        WHERE p.project_id = $1 FOR UPDATE OF p`,
      [projectId]
    );
    const project = projRes.rows[0];
    if (!project || project.project_status !== 'ACTIVE' || Number(project.stage_order) !== STAGE_QUOTATION_ORDER) {
      throw new QuotationError('Revisions can only be created for ACTIVE projects at Stage 4.', { statusCode: 409 });
    }

    const activeRes = await client.query(
      `SELECT quotation_id FROM public.quotations
        WHERE project_id = $1 AND quotation_status IN ('DRAFT', 'PENDING', 'APPROVED', 'SENT', 'ACCEPTED')
        LIMIT 1`,
      [projectId]
    );
    if (activeRes.rows[0]) {
      throw new QuotationError('An active or accepted quotation version already exists for this project.', {
        statusCode: 409,
      });
    }

    let targetBudgetId = parsePositiveInteger(budgetId);
    if (!targetBudgetId) {
      const latestApprovedRes = await client.query(
        `SELECT budget_id FROM public.budgets
          WHERE project_id = $1 AND approval_status = 'APPROVED'
          ORDER BY version_number DESC LIMIT 1`,
        [projectId]
      );
      targetBudgetId = latestApprovedRes.rows[0] ? Number(latestApprovedRes.rows[0].budget_id) : Number(src.budget_id);
    }

    const budgetCheck = await client.query(
      `SELECT budget_id, approval_status FROM public.budgets WHERE budget_id = $1 AND project_id = $2`,
      [targetBudgetId, projectId]
    );
    if (!budgetCheck.rows[0] || budgetCheck.rows[0].approval_status !== 'APPROVED') {
      throw new QuotationError('Target budget must be OWNER-approved for this project.', { statusCode: 409 });
    }

    const verRes = await client.query(
      `SELECT COALESCE(MAX(version_number), 0)::int + 1 AS next_version
         FROM public.quotations WHERE project_id = $1`,
      [projectId]
    );
    const nextVersion = Number(verRes.rows[0].next_version);
    const quotationNumber = await financeFoundationService.allocateDocumentNumber(client, 'QUOTATION');
    const quotationDate = todayColomboIso();
    const settingsSnapshot = await resolveHistoricalFinanceSettings(client, quotationDate);

    const insRes = await client.query(
      `INSERT INTO public.quotations (
         project_id, budget_id, version_number, quotation_number,
         quotation_date, quotation_status, prepared_by, quotation_notes,
         currency_code, tax_enabled, tax_name, tax_rate, subtotal, tax_amount, total_amount
       ) VALUES ($1, $2, $3, $4, $5, 'DRAFT', $6, $7, $8, $9, $10, $11, 0, 0, 0)
       RETURNING quotation_id`,
      [
        projectId,
        targetBudgetId,
        nextVersion,
        quotationNumber,
        quotationDate,
        actorId,
        src.quotation_notes,
        settingsSnapshot.currencyCode,
        settingsSnapshot.taxEnabled,
        settingsSnapshot.taxName,
        settingsSnapshot.taxRate,
      ]
    );
    const newQuotationId = Number(insRes.rows[0].quotation_id);

    const srcItemsRes = await client.query(
      `SELECT item_name, description, quantity, unit_price, total_price
         FROM public.quotation_items WHERE quotation_id = $1 ORDER BY quotation_item_id ASC`,
      [parsedId]
    );
    for (const it of srcItemsRes.rows) {
      await client.query(
        `INSERT INTO public.quotation_items (quotation_id, item_name, description, quantity, unit_price, total_price)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [newQuotationId, it.item_name, it.description, it.quantity, it.unit_price, it.total_price]
      );
    }

    const totals = await recalculateQuotationTotals(client, newQuotationId, {
      taxEnabled: settingsSnapshot.taxEnabled,
      taxRate: settingsSnapshot.taxRate,
    });

    await insertQuotationHistory(client, {
      quotationId: newQuotationId,
      projectId,
      versionNumber: nextVersion,
      actionType: 'CREATED',
      newStatus: 'DRAFT',
      details: {
        quotationNumber,
        revisedFromQuotationId: parsedId,
        revisedFromVersion: Number(src.version_number),
        budgetId: targetBudgetId,
        copiedItems: srcItemsRes.rows.length,
        ...totals,
      },
      actorId,
    });

    await financeFoundationService.recordFinanceAudit(client, {
      entityType: 'QUOTATION',
      entityId: String(newQuotationId),
      actionType: 'CREATE_REVISION',
      oldValues: { quotationId: parsedId, versionNumber: Number(src.version_number) },
      newValues: { quotationId: newQuotationId, quotationNumber, versionNumber: nextVersion, budgetId: targetBudgetId },
    });

    return { quotationId: newQuotationId, quotationNumber, versionNumber: nextVersion };
  }, 'Unable to create quotation revision.');
}

module.exports = {
  QuotationError,
  VALID_QUOTATION_STATUSES,
  resolveHistoricalFinanceSettings,
  recalculateQuotationTotals,
  listQuotations,
  listEligibleBudgetsForQuotation,
  getQuotationDetails,
  createDraftQuotation,
  updateDraftQuotationHeader,
  importBudgetItemsToQuotation,
  addQuotationItem,
  updateQuotationItem,
  deleteQuotationItem,
  submitQuotation,
  approveQuotation,
  requestQuotationRevision,
  sendQuotation,
  acceptQuotation,
  rejectQuotationByCustomer,
  createRevisionFromQuotation,
};
