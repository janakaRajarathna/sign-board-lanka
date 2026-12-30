'use strict';

const db = require('../config/database');

const DEFAULT_PAGE_SIZE = 10;
const MAX_PAGE_SIZE = 50;
const VALID_APPROVAL_STATUSES = new Set(['DRAFT', 'PENDING', 'APPROVED', 'REJECTED']);
const ALLOWED_ROLES = new Set(['OWNER', 'ACCOUNTS']);
const READ_ALLOWED_ROLES = new Set(['OWNER', 'ACCOUNTS', 'PROJECT_MANAGER']);
const VALID_CATEGORIES = ['Materials', 'Labour', 'Transport', 'Installation', 'Other'];
const VALID_CATEGORY_SET = new Set(VALID_CATEGORIES);

const MAX_ITEM_NAME_LEN = 150;
const MAX_DESCRIPTION_LEN = 2000;
const MAX_NOTES_LEN = 2000;
const MAX_REVISION_REASON_LEN = 2000;
const MAX_NUMERIC_SCALED = 999999999999n; // 9,999,999,999.99 (NUMERIC(12,2))
const MAX_TOTAL_SCALED = 99999999999999n; // 999,999,999,999.99 (NUMERIC(14,2))
const BUDGET_STAGE_ORDER = 4;
const BUDGET_STAGE_NAME = 'BUDGET_AND_QUOTATION';

class BudgetError extends Error {
  constructor(message, { statusCode = 400, fieldErrors = {} } = {}) {
    super(message);
    this.name = 'BudgetError';
    this.statusCode = statusCode;
    this.fieldErrors = fieldErrors;
  }
}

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

function escapeWildcard(raw) {
  return raw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function roundCurrency(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function parseScaledDecimal(value, { allowZero = false } = {}) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return null;
  }
  const raw = typeof value === 'string' ? value.trim() : String(value);
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) {
    return null;
  }
  const [wholePart, fracPart = ''] = raw.split('.');
  const paddedFrac = fracPart.padEnd(2, '0');
  const scaled = BigInt(wholePart) * 100n + BigInt(paddedFrac);
  if (scaled > MAX_NUMERIC_SCALED) {
    return null;
  }
  if (allowZero ? scaled < 0n : scaled <= 0n) {
    return null;
  }
  return scaled;
}


function parseAggregateScaledDecimal(value) {
  // Accept string values only (as returned by node-postgres for NUMERIC).
  // SUM(NUMERIC) can exceed the precision of an individual NUMERIC(14,2) row,
  // so this parser intentionally has no per-item maximum.
  if (typeof value !== 'string') {
    return null;
  }

  const raw = value.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) {
    return null;
  }

  const [wholePart, fracPart = ''] = raw.split('.');
  const paddedFrac = fracPart.padEnd(2, '0');
  return BigInt(wholePart) * 100n + BigInt(paddedFrac);
}

function parseTotalScaledDecimal(value) {
  const scaled = parseAggregateScaledDecimal(value);
  return scaled !== null && scaled <= MAX_TOTAL_SCALED ? scaled : null;
}


function formatScaledDecimal(scaled) {
  const whole = scaled / 100n;
  const frac = (scaled % 100n).toString().padStart(2, '0');
  return `${whole}.${frac}`;
}

function computeLineTotalScaled(qtyScaled, unitCostScaled) {
  const productScaled4 = qtyScaled * unitCostScaled;
  // Half-up rounding to 2 decimal places matching PostgreSQL ROUND(quantity * unit_cost, 2)
  return (productScaled4 + 50n) / 100n;
}

function validateItemInput({ itemName, category, description, quantity, unitCost } = {}) {
  const fieldErrors = {};

  const cleanItemName = typeof itemName === 'string' ? itemName.trim() : '';
  if (!cleanItemName) {
    fieldErrors.itemName = 'Item name is required.';
  } else if (cleanItemName.length > MAX_ITEM_NAME_LEN) {
    fieldErrors.itemName = `Item name must not exceed ${MAX_ITEM_NAME_LEN} characters.`;
  }

  const cleanCategory = typeof category === 'string' ? category.trim() : '';
  if (!VALID_CATEGORY_SET.has(cleanCategory)) {
    fieldErrors.category = `Category must be one of: ${VALID_CATEGORIES.join(', ')}.`;
  }

  let cleanDescription = null;
  if (description !== undefined && description !== null) {
    if (typeof description !== 'string') {
      fieldErrors.description = 'Description must be text.';
    } else {
      const trimmedDesc = description.trim();
      if (trimmedDesc.length > MAX_DESCRIPTION_LEN) {
        fieldErrors.description = `Description must not exceed ${MAX_DESCRIPTION_LEN} characters.`;
      } else if (trimmedDesc.length > 0) {
        cleanDescription = trimmedDesc;
      }
    }
  }

  const qtyScaled = parseScaledDecimal(quantity, { allowZero: false });
  if (qtyScaled === null) {
    fieldErrors.quantity = 'Quantity must be a positive number up to 9,999,999,999.99 with at most 2 decimal places.';
  }

  const unitCostScaled = parseScaledDecimal(unitCost, { allowZero: true });
  if (unitCostScaled === null) {
    fieldErrors.unitCost = 'Unit cost must be between 0 and 9,999,999,999.99 with at most 2 decimal places.';
  }

  let totalScaled = null;
  if (qtyScaled !== null && unitCostScaled !== null) {
    totalScaled = computeLineTotalScaled(qtyScaled, unitCostScaled);
    if (totalScaled > MAX_TOTAL_SCALED) {
      fieldErrors.unitCost = 'Line total exceeds maximum supported amount (999,999,999,999.99).';
    }
  }

  if (Object.keys(fieldErrors).length > 0) {
    throw new BudgetError('Please correct the highlighted budget item fields.', {
      statusCode: 400,
      fieldErrors,
    });
  }

  const quantityStr = formatScaledDecimal(qtyScaled);
  const unitCostStr = formatScaledDecimal(unitCostScaled);
  const totalCostStr = formatScaledDecimal(totalScaled);

  return {
    itemName: cleanItemName,
    category: cleanCategory,
    description: cleanDescription,
    quantity: Number(quantityStr),
    unitCost: Number(unitCostStr),
    totalCost: Number(totalCostStr),
    quantitySql: quantityStr,
    unitCostSql: unitCostStr,
    totalCostSql: totalCostStr,
  };
}

function formatHistoryItemSummary({ itemName, category, quantity, unitCost, totalCost }) {
  const qtyNum = Number(quantity) || 0;
  const unitNum = Number(unitCost) || 0;
  const totalNum = Number(totalCost) || 0;
  return `${itemName} [${category || 'Other'}] x${qtyNum} @ ${unitNum.toFixed(2)} = ${totalNum.toFixed(2)}`;
}

function assertAuthorizedActor(userId, role, allowedRoles = ALLOWED_ROLES) {
  const parsedUserId = parsePositiveInteger(userId);
  if (!parsedUserId) {
    throw new BudgetError('Invalid or missing userId', { statusCode: 403 });
  }
  if (!allowedRoles.has(role)) {
    throw new BudgetError('Forbidden: insufficient role for this budget action.', { statusCode: 403 });
  }
  return parsedUserId;
}

function mapDatabaseError(err, fallbackMessage) {
  if (err instanceof BudgetError) {
    return err;
  }
  const code = err && typeof err.code === 'string' ? err.code : '';
  if (code === '23505') {
    return new BudgetError('A conflicting budget record already exists.', { statusCode: 409 });
  }
  if (code === '23503') {
    return new BudgetError('Referenced project, design, or user record was not found.', { statusCode: 400 });
  }
  if (code === '23514' || code === '22P02' || code === 'P0001') {
    return new BudgetError(fallbackMessage || 'Budget operation violates workflow or validation rules.', {
      statusCode: 400,
    });
  }
  return new BudgetError(fallbackMessage || 'Unable to complete budget operation.', { statusCode: 500 });
}

async function withActorTransaction(userId, fn, fallbackErrorMessage) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.current_user_id', $1, true)", [String(userId)]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_rollbackErr) {
      // Ignore rollback errors
    }
    throw mapDatabaseError(err, fallbackErrorMessage);
  } finally {
    client.release();
  }
}

/**
 * Retrieves a paginated, filtered list of budgets across projects.
 */
async function listBudgets({ userId, role, search, status, page, pageSize } = {}) {
  const parsedUserId = parsePositiveInteger(userId);
  if (!parsedUserId) {
    throw new Error('Invalid or missing userId');
  }
  if (!READ_ALLOWED_ROLES.has(role)) {
    throw new Error('Unauthorized role for budget listing');
  }

  let parsedPage = parsePositiveInteger(page) || 1;
  let parsedPageSize = parsePositiveInteger(pageSize) || DEFAULT_PAGE_SIZE;
  if (parsedPageSize > MAX_PAGE_SIZE) {
    parsedPageSize = MAX_PAGE_SIZE;
  }

  const cleanStatus =
    typeof status === 'string' && VALID_APPROVAL_STATUSES.has(status.trim()) ? status.trim() : '';
  const cleanSearch =
    typeof search === 'string' && search.trim().length > 0 ? search.trim().slice(0, 200) : '';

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

  if (cleanSearch !== '') {
    const wildcard = `%${escapeWildcard(cleanSearch)}%`;
    params.push(wildcard);
    const idx = params.length;
    conditions.push(
      `(p.project_code ILIKE $${idx} ESCAPE '\\' OR p.project_name ILIKE $${idx} ESCAPE '\\' OR c.full_name ILIKE $${idx} ESCAPE '\\' OR prep.full_name ILIKE $${idx} ESCAPE '\\')`
    );
  }

  if (cleanStatus !== '') {
    params.push(cleanStatus);
    conditions.push(`b.approval_status = $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const fromClause = `
    FROM public.budgets b
    JOIN public.projects p ON p.project_id = b.project_id
    JOIN public.customers c ON c.customer_id = p.customer_id
    JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
    JOIN public.users prep ON prep.user_id = b.prepared_by
    LEFT JOIN public.users app ON app.user_id = b.approved_by
  `;

  const countSql = `SELECT COUNT(*)::int AS total ${fromClause} ${whereClause}`;
  const countResult = await db.query(countSql, params);
  const totalCount = Number(countResult?.rows?.[0]?.total) || 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / parsedPageSize));
  if (parsedPage > totalPages) {
    parsedPage = totalPages;
  }

  const dataParams = [...params, parsedPageSize, (parsedPage - 1) * parsedPageSize];
  const limitIdx = dataParams.length - 1;
  const offsetIdx = dataParams.length;

  const dataSql = `
    SELECT
      b.budget_id,
      b.project_id,
      b.design_id,
      b.version_number,
      b.approval_status,
      b.prepared_by,
      b.created_at,
      b.submitted_at,
      b.approved_at,
      b.rejected_at,
      p.project_code,
      p.project_name,
      p.project_status,
      c.full_name AS customer_name,
      ps.stage_order,
      ps.stage_name,
      prep.full_name AS prepared_by_name,
      app.full_name AS approved_by_name,
      COALESCE(bi_agg.item_count, 0)::int AS item_count,
      COALESCE(bi_agg.total_cost, 0)::numeric AS total_cost
    ${fromClause}
    LEFT JOIN LATERAL (
      SELECT
        COUNT(*)::int AS item_count,
        COALESCE(SUM(bi.total_cost), 0)::numeric AS total_cost
      FROM public.budget_items bi
      WHERE bi.budget_id = b.budget_id
    ) bi_agg ON TRUE
    ${whereClause}
    ORDER BY b.created_at DESC, b.budget_id DESC
    LIMIT $${limitIdx} OFFSET $${offsetIdx}
  `;

  const dataResult = await db.query(dataSql, dataParams);

  const budgets = (dataResult?.rows || []).map((row) => {
    const totalScaled = parseAggregateScaledDecimal(row.total_cost);
    if (totalScaled === null) {
      throw new BudgetError('Invalid budget aggregate total_cost in database.', {
        statusCode: 500,
      });
    }
    const totalCostDecimal = formatScaledDecimal(totalScaled);

    return {
      budgetId: Number(row.budget_id),
      projectId: Number(row.project_id),
      designId: Number(row.design_id),
      versionNumber: Number(row.version_number),
      approvalStatus: row.approval_status,
      preparedBy: row.prepared_by != null ? Number(row.prepared_by) : null,
      createdAt: row.created_at,
      submittedAt: row.submitted_at || null,
      approvedAt: row.approved_at || null,
      rejectedAt: row.rejected_at || null,
      projectCode: row.project_code,
      projectName: row.project_name,
      projectStatus: row.project_status,
      customerName: row.customer_name,
      stageOrder: Number(row.stage_order),
      stageName: row.stage_name,
      preparedByName: row.prepared_by_name,
      approvedByName: row.approved_by_name || null,
      itemCount: Number(row.item_count) || 0,
      totalCost: Number(totalCostDecimal),
      totalCostDecimal,
    };
  });

  return {
    budgets,
    pagination: {
      page: parsedPage,
      pageSize: parsedPageSize,
      totalCount,
      totalPages,
    },
    filters: {
      search: cleanSearch,
      status: cleanStatus,
    },
  };
}

/**
 * Lists active projects with an approved design version that do not currently
 * have an active DRAFT, PENDING, or APPROVED budget (eligible for a new DRAFT budget).
 */
async function listEligibleProjectsForBudget(actor) {
  assertAuthorizedActor(actor?.userId, actor?.role);
  const sql = `
    SELECT
      p.project_id,
      p.project_code,
      p.project_name,
      c.full_name AS customer_name,
      dv.design_id,
      dv.version_number AS design_version_number,
      COALESCE(bv.max_version, 0)::int + 1 AS next_version_number
    FROM public.projects p
    JOIN public.customers c ON c.customer_id = p.customer_id
    JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
    JOIN LATERAL (
      SELECT d.design_id, d.version_number
      FROM public.design_versions d
      WHERE d.project_id = p.project_id
        AND d.approval_status = 'APPROVED'
      ORDER BY d.version_number DESC, d.design_id DESC
      LIMIT 1
    ) dv ON TRUE
    LEFT JOIN LATERAL (
      SELECT MAX(b.version_number)::int AS max_version
      FROM public.budgets b
      WHERE b.project_id = p.project_id
    ) bv ON TRUE
    WHERE p.project_status = 'ACTIVE'
      AND ps.is_active IS TRUE
      AND ps.stage_order = $1
      AND ps.stage_name = $2
      AND NOT EXISTS (
        SELECT 1
        FROM public.budgets b2
        WHERE b2.project_id = p.project_id
          AND b2.approval_status IN ('DRAFT', 'PENDING', 'APPROVED')
      )
    ORDER BY p.project_code ASC
  `;

  const result = await db.query(sql, [BUDGET_STAGE_ORDER, BUDGET_STAGE_NAME]);
  return (result?.rows || []).map((row) => ({
    projectId: Number(row.project_id),
    projectCode: row.project_code,
    projectName: row.project_name,
    customerName: row.customer_name,
    designId: Number(row.design_id),
    designVersionNumber: Number(row.design_version_number),
    nextVersionNumber: Number(row.next_version_number),
  }));
}

/**
 * Retrieves full details for a single budget including project, customer,
 * design version, line items, version history, and audit history.
 */
async function getBudgetDetails(budgetId, actor) {
  assertAuthorizedActor(actor?.userId, actor?.role, READ_ALLOWED_ROLES);
  const parsedBudgetId = parsePositiveInteger(budgetId);
  if (!parsedBudgetId) {
    return null;
  }

  const isPm = actor?.role === 'PROJECT_MANAGER';
  const actorUserId = parsePositiveInteger(actor?.userId);

  const budgetSql = `
    SELECT
      b.budget_id,
      b.project_id,
      b.design_id,
      b.version_number,
      b.approval_status,
      b.prepared_by,
      b.submitted_by,
      b.submitted_at,
      b.approved_by,
      b.approved_at,
      b.rejected_by,
      b.rejected_at,
      b.revision_reason,
      b.budget_notes,
      b.created_at,
      p.project_code,
      p.project_name,
      p.project_status,
      p.project_address,
      c.customer_id,
      c.full_name AS customer_name,
      c.email AS customer_email,
      c.phone AS customer_phone,
      c.address AS customer_address,
      ps.stage_id,
      ps.stage_order,
      ps.stage_name,
      dv.version_number AS design_version_number,
      dv.approval_status AS design_approval_status,
      prep.full_name AS prepared_by_name,
      sub.full_name AS submitted_by_name,
      app.full_name AS approved_by_name,
      rej.full_name AS rejected_by_name
    FROM public.budgets b
    JOIN public.projects p ON p.project_id = b.project_id
    JOIN public.customers c ON c.customer_id = p.customer_id
    JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
    JOIN public.design_versions dv ON dv.design_id = b.design_id
    JOIN public.users prep ON prep.user_id = b.prepared_by
    LEFT JOIN public.users sub ON sub.user_id = b.submitted_by
    LEFT JOIN public.users app ON app.user_id = b.approved_by
    LEFT JOIN public.users rej ON rej.user_id = b.rejected_by
    WHERE b.budget_id = $1${isPm ? `
      AND EXISTS (
        SELECT 1 FROM public.project_assignments pa
        WHERE pa.project_id = p.project_id
          AND pa.user_id = $2
          AND pa.ended_at IS NULL
      )` : ''}
  `;

  const itemsSql = `
    SELECT
      bi.budget_item_id,
      bi.budget_id,
      bi.item_name,
      bi.category,
      bi.description,
      bi.quantity,
      bi.unit_cost,
      bi.total_cost,
      bi.created_at
    FROM public.budget_items bi
    WHERE bi.budget_id = $1
    ORDER BY bi.budget_item_id ASC
  `;

  const historySql = `
    SELECT
      bh.history_id,
      bh.budget_id,
      bh.project_id,
      bh.action_type,
      bh.field_name,
      bh.old_value,
      bh.new_value,
      bh.change_reason,
      bh.changed_by,
      bh.changed_at,
      u.full_name AS changed_by_name
    FROM public.budget_history bh
    JOIN public.users u ON u.user_id = bh.changed_by
    WHERE bh.budget_id = $1
    ORDER BY bh.changed_at DESC, bh.history_id DESC
  `;

  const [budgetResult, itemsResult, historyResult] = await Promise.all([
    db.query(budgetSql, isPm ? [parsedBudgetId, actorUserId] : [parsedBudgetId]),
    db.query(itemsSql, [parsedBudgetId]),
    db.query(historySql, [parsedBudgetId]),
  ]);

  const row = budgetResult?.rows?.[0];
  if (!row) {
    return null;
  }

  const items = (itemsResult?.rows || []).map((item) => ({
    budgetItemId: Number(item.budget_item_id),
    itemName: item.item_name,
    category: item.category || 'Other',
    description: item.description || null,
    quantity: Number(item.quantity) || 0,
    unitCost: Number(item.unit_cost) || 0,
    totalCost: Number(item.total_cost) || 0,
    createdAt: item.created_at,
  }));

  const history = (historyResult?.rows || []).map((entry) => ({
    historyId: Number(entry.history_id),
    actionType: entry.action_type,
    fieldName: entry.field_name || null,
    oldValue: entry.old_value || null,
    newValue: entry.new_value || null,
    changeReason: entry.change_reason || null,
    changedBy: Number(entry.changed_by),
    changedByName: entry.changed_by_name || null,
    changedAt: entry.changed_at,
  }));


  const totalScaled = (itemsResult?.rows || []).reduce((sum, item) => {
    const scaled = parseTotalScaledDecimal(item.total_cost);

    // Validate each database item against NUMERIC(14,2).
    // The aggregate of multiple valid items may exceed this limit.
    if (scaled === null || scaled > MAX_TOTAL_SCALED) {
      throw new BudgetError('Invalid budget item total_cost in database.', {
        statusCode: 500,
      });
    }

    // BigInt keeps the aggregate exact, without imposing the
    // individual NUMERIC(14,2) column limit on the total.
    return sum + scaled;
  }, 0n);

  const totalCostDecimal = formatScaledDecimal(totalScaled);
  const totalCost = Number(totalCostDecimal);


  return {
    budgetId: Number(row.budget_id),
    versionNumber: Number(row.version_number),
    approvalStatus: row.approval_status,
    budgetNotes: row.budget_notes || null,
    createdAt: row.created_at,
    submittedAt: row.submitted_at || null,
    approvedAt: row.approved_at || null,
    rejectedAt: row.rejected_at || null,
    revisionReason: row.revision_reason || null,
    preparedBy: row.prepared_by != null ? Number(row.prepared_by) : null,
    submittedBy: row.submitted_by != null ? Number(row.submitted_by) : null,
    approvedBy: row.approved_by != null ? Number(row.approved_by) : null,
    rejectedBy: row.rejected_by != null ? Number(row.rejected_by) : null,
    preparedByName: row.prepared_by_name,
    submittedByName: row.submitted_by_name || null,
    approvedByName: row.approved_by_name || null,
    rejectedByName: row.rejected_by_name || null,
    itemCount: items.length,
    totalCost,
    totalCostDecimal,
    project: {
      projectId: Number(row.project_id),
      projectCode: row.project_code,
      projectName: row.project_name,
      projectStatus: row.project_status,
      projectAddress: row.project_address || null,
    },
    customer: {
      customerId: Number(row.customer_id),
      fullName: row.customer_name,
      email: row.customer_email || null,
      phone: row.customer_phone || null,
      address: row.customer_address || null,
    },
    stage: {
      stageId: Number(row.stage_id),
      stageOrder: Number(row.stage_order),
      stageName: row.stage_name,
    },
    design: {
      designId: Number(row.design_id),
      versionNumber: Number(row.design_version_number),
      approvalStatus: row.design_approval_status,
    },
    items,
    history,
  };
}

/**
 * Creates a new DRAFT budget for an active project with an approved design version.
 */
async function createDraftBudget({ userId, role, projectId, designId, budgetNotes } = {}) {
  const actorId = assertAuthorizedActor(userId, role);
  const parsedProjectId = parsePositiveInteger(projectId);
  const parsedDesignId = parsePositiveInteger(designId);

  const fieldErrors = {};
  if (!parsedProjectId) {
    fieldErrors.projectId = 'Please select a valid project.';
  }
  if (designId !== undefined && designId !== null && designId !== '' && !parsedDesignId) {
    fieldErrors.designId = 'Invalid design version identifier.';
  }

  let cleanNotes = null;
  if (budgetNotes !== undefined && budgetNotes !== null) {
    if (typeof budgetNotes !== 'string') {
      fieldErrors.budgetNotes = 'Budget notes must be text.';
    } else {
      const trimmed = budgetNotes.trim();
      if (trimmed.length > MAX_NOTES_LEN) {
        fieldErrors.budgetNotes = `Budget notes must not exceed ${MAX_NOTES_LEN} characters.`;
      } else if (trimmed.length > 0) {
        cleanNotes = trimmed;
      }
    }
  }

  if (Object.keys(fieldErrors).length > 0) {
    throw new BudgetError('Please correct the highlighted fields.', { statusCode: 400, fieldErrors });
  }

  return withActorTransaction(
    actorId,
    async (client) => {
      const projRes = await client.query(
        `SELECT
           p.project_id,
           p.project_status,
           p.current_stage_id,
           ps.stage_order,
           ps.stage_name,
           ps.is_active AS stage_is_active
         FROM public.projects p
         LEFT JOIN public.project_stages ps ON ps.stage_id = p.current_stage_id
         WHERE p.project_id = $1
         FOR UPDATE OF p`,
        [parsedProjectId]
      );
      const proj = projRes?.rows?.[0];
      if (!proj) {
        throw new BudgetError('Project not found.', { statusCode: 404 });
      }
      if (proj.project_status !== 'ACTIVE') {
        throw new BudgetError('Budgets can only be created for ACTIVE projects.', { statusCode: 409 });
      }
      if (
        proj.stage_is_active !== true ||
        Number(proj.stage_order) !== BUDGET_STAGE_ORDER ||
        proj.stage_name !== BUDGET_STAGE_NAME
      ) {
        throw new BudgetError(
          `Budgets can only be created when the project is at Stage ${BUDGET_STAGE_ORDER} (${BUDGET_STAGE_NAME}).`,
          { statusCode: 409 }
        );
      }

      const existingActiveRes = await client.query(
        `SELECT budget_id, approval_status
         FROM public.budgets
         WHERE project_id = $1
           AND approval_status IN ('DRAFT', 'PENDING', 'APPROVED')
         LIMIT 1`,
        [parsedProjectId]
      );
      if (existingActiveRes?.rows?.[0]) {
        const existingStatus = existingActiveRes.rows[0].approval_status;
        throw new BudgetError(
          `Project already has a ${existingStatus} budget. Only rejected budgets can be superseded by a new version.`,
          { statusCode: 409 }
        );
      }

      let resolvedDesignId = parsedDesignId;
      if (resolvedDesignId) {
        const designRes = await client.query(
          `SELECT design_id, approval_status
           FROM public.design_versions
           WHERE design_id = $1 AND project_id = $2`,
          [resolvedDesignId, parsedProjectId]
        );
        const designRow = designRes?.rows?.[0];
        if (!designRow) {
          throw new BudgetError('Selected design version does not belong to this project.', { statusCode: 400 });
        }
        if (designRow.approval_status !== 'APPROVED') {
          throw new BudgetError('Cannot create budget: Design must be APPROVED first.', { statusCode: 409 });
        }
      } else {
        const latestDesignRes = await client.query(
          `SELECT design_id
           FROM public.design_versions
           WHERE project_id = $1 AND approval_status = 'APPROVED'
           ORDER BY version_number DESC, design_id DESC
           LIMIT 1`,
          [parsedProjectId]
        );
        if (!latestDesignRes?.rows?.[0]) {
          throw new BudgetError('Cannot create budget: Project has no APPROVED design version.', { statusCode: 409 });
        }
        resolvedDesignId = Number(latestDesignRes.rows[0].design_id);
      }

      const versionRes = await client.query(
        'SELECT COALESCE(MAX(version_number), 0)::int + 1 AS next_version FROM public.budgets WHERE project_id = $1',
        [parsedProjectId]
      );
      const nextVersion = Number(versionRes?.rows?.[0]?.next_version) || 1;

      const insertRes = await client.query(
        `INSERT INTO public.budgets (
           project_id, design_id, version_number, approval_status, prepared_by, budget_notes
         ) VALUES ($1, $2, $3, 'DRAFT', $4, $5)
         RETURNING budget_id, project_id, design_id, version_number, approval_status`,
        [parsedProjectId, resolvedDesignId, nextVersion, actorId, cleanNotes]
      );
      const created = insertRes?.rows?.[0];
      if (!created) {
        throw new BudgetError('Failed to create draft budget.', { statusCode: 500 });
      }

      const createdBudgetId = Number(created.budget_id);
      await client.query(
        `INSERT INTO public.budget_history (
           budget_id, project_id, action_type, field_name, old_value, new_value, change_reason, changed_by
         ) VALUES ($1, $2, 'CREATE', 'approval_status', NULL, $3, $4, $5)`,
        [createdBudgetId, parsedProjectId, `DRAFT (v${nextVersion})`, cleanNotes, actorId]
      );

      return {
        budgetId: createdBudgetId,
        projectId: parsedProjectId,
        designId: resolvedDesignId,
        versionNumber: nextVersion,
        approvalStatus: 'DRAFT',
      };
    },
    'Unable to create draft budget.'
  );
}

async function lockDraftBudgetForActor(client, budgetId, actorId, role) {
  const res = await client.query(
    `SELECT budget_id, project_id, approval_status, prepared_by
     FROM public.budgets
     WHERE budget_id = $1
     FOR UPDATE`,
    [budgetId]
  );
  const budget = res?.rows?.[0];
  if (!budget) {
    throw new BudgetError('Budget not found.', { statusCode: 404 });
  }
  if (budget.approval_status !== 'DRAFT') {
    throw new BudgetError(
      `Only DRAFT budgets can be modified (current status: ${budget.approval_status}).`,
      { statusCode: 409 }
    );
  }
  if (role !== 'OWNER' && Number(budget.prepared_by) !== actorId) {
    throw new BudgetError('Forbidden: only the budget preparer or OWNER can modify this DRAFT budget.', {
      statusCode: 403,
    });
  }
  return {
    budgetId: Number(budget.budget_id),
    projectId: Number(budget.project_id),
    preparedBy: Number(budget.prepared_by),
  };
}

/**
 * Adds a line item to a DRAFT budget and records ITEM_ADD history in the same transaction.
 */
async function addBudgetItem({ userId, role, budgetId, itemName, category, description, quantity, unitCost } = {}) {
  const actorId = assertAuthorizedActor(userId, role);
  const parsedBudgetId = parsePositiveInteger(budgetId);
  if (!parsedBudgetId) {
    throw new BudgetError('Invalid budget identifier.', { statusCode: 400 });
  }

  const item = validateItemInput({ itemName, category, description, quantity, unitCost });

  return withActorTransaction(
    actorId,
    async (client) => {
      const budget = await lockDraftBudgetForActor(client, parsedBudgetId, actorId, role);

      const insertRes = await client.query(
        `INSERT INTO public.budget_items (
           budget_id, item_name, category, description, quantity, unit_cost, total_cost
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING budget_item_id, budget_id, item_name, category, description, quantity, unit_cost, total_cost`,
        [
          budget.budgetId,
          item.itemName,
          item.category,
          item.description,
          item.quantitySql,
          item.unitCostSql,
          item.totalCostSql,
        ]
      );
      const inserted = insertRes?.rows?.[0];
      if (!inserted) {
        throw new BudgetError('Failed to add budget item.', { statusCode: 500 });
      }

      await client.query(
        `INSERT INTO public.budget_history (
           budget_id, project_id, action_type, field_name, old_value, new_value, change_reason, changed_by
         ) VALUES ($1, $2, 'ITEM_ADD', 'budget_item', NULL, $3, NULL, $4)`,
        [budget.budgetId, budget.projectId, formatHistoryItemSummary(item), actorId]
      );

      return {
        budgetItemId: Number(inserted.budget_item_id),
        budgetId: budget.budgetId,
        itemName: inserted.item_name,
        category: inserted.category,
        description: inserted.description || null,
        quantity: Number(inserted.quantity),
        unitCost: Number(inserted.unit_cost),
        totalCost: Number(inserted.total_cost),
      };
    },
    'Unable to add budget item.'
  );
}

/**
 * Updates a line item on a DRAFT budget and records ITEM_UPDATE history in the same transaction.
 */
async function updateBudgetItem({
  userId,
  role,
  budgetId,
  budgetItemId,
  itemName,
  category,
  description,
  quantity,
  unitCost,
} = {}) {
  const actorId = assertAuthorizedActor(userId, role);
  const parsedBudgetId = parsePositiveInteger(budgetId);
  const parsedItemId = parsePositiveInteger(budgetItemId);
  if (!parsedBudgetId || !parsedItemId) {
    throw new BudgetError('Invalid budget or item identifier.', { statusCode: 400 });
  }

  const item = validateItemInput({ itemName, category, description, quantity, unitCost });

  return withActorTransaction(
    actorId,
    async (client) => {
      const budget = await lockDraftBudgetForActor(client, parsedBudgetId, actorId, role);

      const existingRes = await client.query(
        `SELECT budget_item_id, item_name, category, description, quantity, unit_cost, total_cost
         FROM public.budget_items
         WHERE budget_item_id = $1 AND budget_id = $2
         FOR UPDATE`,
        [parsedItemId, budget.budgetId]
      );
      const existing = existingRes?.rows?.[0];
      if (!existing) {
        throw new BudgetError('Budget item not found.', { statusCode: 404 });
      }

      const oldSummary = formatHistoryItemSummary({
        itemName: existing.item_name,
        category: existing.category,
        quantity: existing.quantity,
        unitCost: existing.unit_cost,
        totalCost: existing.total_cost,
      });

      const updateRes = await client.query(
        `UPDATE public.budget_items
         SET item_name = $1,
             category = $2,
             description = $3,
             quantity = $4,
             unit_cost = $5,
             total_cost = $6
         WHERE budget_item_id = $7 AND budget_id = $8
         RETURNING budget_item_id, budget_id, item_name, category, description, quantity, unit_cost, total_cost`,
        [
          item.itemName,
          item.category,
          item.description,
          item.quantitySql,
          item.unitCostSql,
          item.totalCostSql,
          parsedItemId,
          budget.budgetId,
        ]
      );
      const updated = updateRes?.rows?.[0];
      if (!updated) {
        throw new BudgetError('Failed to update budget item.', { statusCode: 500 });
      }

      await client.query(
        `INSERT INTO public.budget_history (
           budget_id, project_id, action_type, field_name, old_value, new_value, change_reason, changed_by
         ) VALUES ($1, $2, 'ITEM_UPDATE', 'budget_item', $3, $4, NULL, $5)`,
        [budget.budgetId, budget.projectId, oldSummary, formatHistoryItemSummary(item), actorId]
      );

      return {
        budgetItemId: Number(updated.budget_item_id),
        budgetId: budget.budgetId,
        itemName: updated.item_name,
        category: updated.category,
        description: updated.description || null,
        quantity: Number(updated.quantity),
        unitCost: Number(updated.unit_cost),
        totalCost: Number(updated.total_cost),
      };
    },
    'Unable to update budget item.'
  );
}

/**
 * Deletes a line item from a DRAFT budget via public.delete_draft_budget_item(BIGINT, BIGINT)
 * and records ITEM_REMOVE history in the same transaction.
 */
async function deleteBudgetItem({ userId, role, budgetId, budgetItemId } = {}) {
  const actorId = assertAuthorizedActor(userId, role);
  const parsedBudgetId = parsePositiveInteger(budgetId);
  const parsedItemId = parsePositiveInteger(budgetItemId);
  if (!parsedBudgetId || !parsedItemId) {
    throw new BudgetError('Invalid budget or item identifier.', { statusCode: 400 });
  }

  return withActorTransaction(
    actorId,
    async (client) => {
      const budget = await lockDraftBudgetForActor(client, parsedBudgetId, actorId, role);

      const existingRes = await client.query(
        `SELECT budget_item_id, item_name, category, quantity, unit_cost, total_cost
         FROM public.budget_items
         WHERE budget_item_id = $1 AND budget_id = $2
         FOR UPDATE`,
        [parsedItemId, budget.budgetId]
      );
      const existing = existingRes?.rows?.[0];
      if (!existing) {
        throw new BudgetError('Budget item not found.', { statusCode: 404 });
      }

      const oldSummary = formatHistoryItemSummary({
        itemName: existing.item_name,
        category: existing.category,
        quantity: existing.quantity,
        unitCost: existing.unit_cost,
        totalCost: existing.total_cost,
      });

      await client.query('SELECT public.delete_draft_budget_item($1, $2)', [parsedItemId, budget.budgetId]);

      await client.query(
        `INSERT INTO public.budget_history (
           budget_id, project_id, action_type, field_name, old_value, new_value, change_reason, changed_by
         ) VALUES ($1, $2, 'ITEM_REMOVE', 'budget_item', $3, NULL, NULL, $4)`,
        [budget.budgetId, budget.projectId, oldSummary, actorId]
      );

      return {
        budgetId: budget.budgetId,
        deletedBudgetItemId: parsedItemId,
      };
    },
    'Unable to remove budget item.'
  );
}

/**
 * Submits a DRAFT budget for OWNER review (DRAFT -> PENDING) and records SUBMIT history.
 */
async function submitBudget({ userId, role, budgetId } = {}) {
  const actorId = assertAuthorizedActor(userId, role);
  const parsedBudgetId = parsePositiveInteger(budgetId);
  if (!parsedBudgetId) {
    throw new BudgetError('Invalid budget identifier.', { statusCode: 400 });
  }

  return withActorTransaction(
    actorId,
    async (client) => {
      const budget = await lockDraftBudgetForActor(client, parsedBudgetId, actorId, role);

      const itemsCountRes = await client.query(
        'SELECT COUNT(*)::int AS item_count FROM public.budget_items WHERE budget_id = $1',
        [budget.budgetId]
      );
      const itemCount = Number(itemsCountRes?.rows?.[0]?.item_count) || 0;
      if (itemCount === 0) {
        throw new BudgetError('Cannot submit an empty budget. Add at least one line item first.', {
          statusCode: 400,
        });
      }

      await client.query(
        `UPDATE public.budgets
         SET approval_status = 'PENDING',
             submitted_by = $1,
             submitted_at = CURRENT_TIMESTAMP
         WHERE budget_id = $2`,
        [actorId, budget.budgetId]
      );

      await client.query(
        `INSERT INTO public.budget_history (
           budget_id, project_id, action_type, field_name, old_value, new_value, change_reason, changed_by
         ) VALUES ($1, $2, 'SUBMIT', 'approval_status', 'DRAFT', 'PENDING', NULL, $3)`,
        [budget.budgetId, budget.projectId, actorId]
      );

      return {
        budgetId: budget.budgetId,
        approvalStatus: 'PENDING',
      };
    },
    'Unable to submit budget.'
  );
}

/**
 * Approves a PENDING budget (OWNER only) and records APPROVE history.
 */
async function approveBudget({ userId, role, budgetId } = {}) {
  const actorId = assertAuthorizedActor(userId, role, new Set(['OWNER']));
  const parsedBudgetId = parsePositiveInteger(budgetId);
  if (!parsedBudgetId) {
    throw new BudgetError('Invalid budget identifier.', { statusCode: 400 });
  }

  return withActorTransaction(
    actorId,
    async (client) => {
      const res = await client.query(
        `SELECT budget_id, project_id, approval_status
         FROM public.budgets
         WHERE budget_id = $1
         FOR UPDATE`,
        [parsedBudgetId]
      );
      const budget = res?.rows?.[0];
      if (!budget) {
        throw new BudgetError('Budget not found.', { statusCode: 404 });
      }
      if (budget.approval_status !== 'PENDING') {
        throw new BudgetError(
          `Only PENDING budgets can be approved (current status: ${budget.approval_status}).`,
          { statusCode: 409 }
        );
      }

      await client.query(
        `UPDATE public.budgets
         SET approval_status = 'APPROVED',
             approved_by = $1,
             approved_at = CURRENT_TIMESTAMP
         WHERE budget_id = $2`,
        [actorId, parsedBudgetId]
      );

      await client.query(
        `INSERT INTO public.budget_history (
           budget_id, project_id, action_type, field_name, old_value, new_value, change_reason, changed_by
         ) VALUES ($1, $2, 'APPROVE', 'approval_status', 'PENDING', 'APPROVED', NULL, $3)`,
        [parsedBudgetId, Number(budget.project_id), actorId]
      );

      return {
        budgetId: parsedBudgetId,
        approvalStatus: 'APPROVED',
      };
    },
    'Unable to approve budget.'
  );
}

/**
 * Requests revisions on a PENDING budget with a mandatory reason (OWNER only)
 * and records REQUEST_REVISION history.
 */
async function requestBudgetRevision({ userId, role, budgetId, revisionReason } = {}) {
  const actorId = assertAuthorizedActor(userId, role, new Set(['OWNER']));
  const parsedBudgetId = parsePositiveInteger(budgetId);
  if (!parsedBudgetId) {
    throw new BudgetError('Invalid budget identifier.', { statusCode: 400 });
  }

  const cleanReason = typeof revisionReason === 'string' ? revisionReason.trim() : '';
  if (!cleanReason) {
    throw new BudgetError('A revision reason is required.', {
      statusCode: 400,
      fieldErrors: { revisionReason: 'Revision reason is required.' },
    });
  }
  if (cleanReason.length > MAX_REVISION_REASON_LEN) {
    throw new BudgetError(`Revision reason must not exceed ${MAX_REVISION_REASON_LEN} characters.`, {
      statusCode: 400,
      fieldErrors: { revisionReason: `Revision reason must not exceed ${MAX_REVISION_REASON_LEN} characters.` },
    });
  }

  return withActorTransaction(
    actorId,
    async (client) => {
      const res = await client.query(
        `SELECT budget_id, project_id, approval_status
         FROM public.budgets
         WHERE budget_id = $1
         FOR UPDATE`,
        [parsedBudgetId]
      );
      const budget = res?.rows?.[0];
      if (!budget) {
        throw new BudgetError('Budget not found.', { statusCode: 404 });
      }
      if (budget.approval_status !== 'PENDING') {
        throw new BudgetError(
          `Only PENDING budgets can be returned for revision (current status: ${budget.approval_status}).`,
          { statusCode: 409 }
        );
      }

      await client.query(
        `UPDATE public.budgets
         SET approval_status = 'REJECTED',
             rejected_by = $1,
             rejected_at = CURRENT_TIMESTAMP,
             revision_reason = $2
         WHERE budget_id = $3`,
        [actorId, cleanReason, parsedBudgetId]
      );

      await client.query(
        `INSERT INTO public.budget_history (
           budget_id, project_id, action_type, field_name, old_value, new_value, change_reason, changed_by
         ) VALUES ($1, $2, 'REQUEST_REVISION', 'approval_status', 'PENDING', 'REJECTED', $3, $4)`,
        [parsedBudgetId, Number(budget.project_id), cleanReason, actorId]
      );

      return {
        budgetId: parsedBudgetId,
        approvalStatus: 'REJECTED',
        revisionReason: cleanReason,
      };
    },
    'Unable to request budget revision.'
  );
}

module.exports = {
  BudgetError,
  VALID_CATEGORIES,
  parsePositiveInteger,
  listBudgets,
  listEligibleProjectsForBudget,
  getBudgetDetails,
  createDraftBudget,
  addBudgetItem,
  updateBudgetItem,
  deleteBudgetItem,
  submitBudget,
  approveBudget,
  requestBudgetRevision,
};
