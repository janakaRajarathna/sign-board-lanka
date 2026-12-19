'use strict';

const db = require('../config/database');
const {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  MAX_SEARCH_LENGTH,
  VALID_STATUSES,
  parsePositiveInteger,
} = require('../validators/customerValidator');

/**
 * Escapes special wildcard characters in a LIKE/ILIKE search string.
 *
 * @param {string} raw
 * @returns {string}
 */
function escapeWildcard(raw) {
  return raw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

/**
 * Retrieves a paginated, filtered list of customers with project counts.
 *
 * @param {Object} options
 * @param {string}        [options.search]   Search term for full_name, email, or phone (ILIKE)
 * @param {string}        [options.status]   'ACTIVE' (default) | 'INACTIVE' | 'ALL'
 * @param {number|string} [options.page]     1-based page number (default 1)
 * @param {number|string} [options.pageSize] Items per page (default 15, max 100)
 * @returns {Promise<Object>}
 */
async function listCustomers({ search, status, page, pageSize } = {}) {
  let parsedPage = parsePositiveInteger(page) || 1;
  let parsedPageSize = parsePositiveInteger(pageSize) || DEFAULT_PAGE_SIZE;
  if (parsedPageSize > MAX_PAGE_SIZE) {
    parsedPageSize = MAX_PAGE_SIZE;
  }

  const rawStatus = typeof status === 'string' ? status.trim().toUpperCase() : '';
  const normalizedStatus = VALID_STATUSES.has(rawStatus) ? rawStatus : 'ACTIVE';

  const cleanSearch = typeof search === 'string' && search.trim().length > 0
    ? search.trim().slice(0, MAX_SEARCH_LENGTH)
    : '';

  const conditions = [];
  const params = [];

  if (normalizedStatus === 'ACTIVE') {
    conditions.push('c.is_active = true');
  } else if (normalizedStatus === 'INACTIVE') {
    conditions.push('c.is_active = false');
  }

  if (cleanSearch) {
    const wildcard = `%${escapeWildcard(cleanSearch)}%`;
    params.push(wildcard);
    const idx = params.length;
    conditions.push(
      `(c.full_name ILIKE $${idx} ESCAPE '\\' OR COALESCE(c.email, '') ILIKE $${idx} ESCAPE '\\' OR COALESCE(c.phone, '') ILIKE $${idx} ESCAPE '\\')`
    );
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const countSql = `
    SELECT COUNT(*)::int AS total
    FROM public.customers c
    ${whereClause}
  `;

  const countResult = await db.query(countSql, params);
  const totalCount = Number(countResult?.rows?.[0]?.total) || 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / parsedPageSize));

  if (parsedPage > totalPages) {
    parsedPage = totalPages;
  }

  let customers = [];
  if (totalCount > 0) {
    const rawOffset = (parsedPage - 1) * parsedPageSize;
    const offset = Number.isSafeInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;

    const dataParams = [...params, parsedPageSize, offset];
    const limitIdx = dataParams.length - 1;
    const offsetIdx = dataParams.length;

    const dataSql = `
      SELECT
        c.customer_id,
        c.full_name,
        c.email,
        c.phone,
        c.address,
        c.is_active,
        COALESCE(proj.project_count, 0)::int AS project_count
      FROM public.customers c
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS project_count
        FROM public.projects p
        WHERE p.customer_id = c.customer_id
      ) proj ON TRUE
      ${whereClause}
      ORDER BY c.full_name ASC, c.customer_id ASC
      LIMIT $${limitIdx} OFFSET $${offsetIdx}
    `;

    const dataResult = await db.query(dataSql, dataParams);
    customers = (dataResult?.rows || []).map((row) => ({
      customerId: Number(row.customer_id),
      fullName: row.full_name,
      email: row.email || null,
      phone: row.phone || null,
      address: row.address || null,
      isActive: Boolean(row.is_active),
      projectCount: Number(row.project_count) || 0,
    }));
  }

  return {
    customers,
    pagination: {
      page: parsedPage,
      pageSize: parsedPageSize,
      totalCount,
      totalPages,
    },
    filters: {
      search: cleanSearch,
      status: normalizedStatus,
    },
  };
}

/**
 * Retrieves a single customer's profile and full project history (including completed/cancelled).
 *
 * @param {number|string} customerId
 * @returns {Promise<{ customer: Object, projects: Array<Object> }|null>}
 */
async function getCustomerDetails(customerId) {
  const parsedCustomerId = parsePositiveInteger(customerId);
  if (!parsedCustomerId) {
    return null;
  }

  const customerSql = `
    SELECT
      c.customer_id,
      c.full_name,
      c.email,
      c.phone,
      c.address,
      c.is_active
    FROM public.customers c
    WHERE c.customer_id = $1
  `;

  const projectsSql = `
    SELECT
      p.project_id,
      p.project_code,
      p.project_name,
      p.project_status,
      p.created_at,
      ps.stage_id,
      ps.stage_order,
      ps.stage_name
    FROM public.projects p
    JOIN public.project_stages ps ON p.current_stage_id = ps.stage_id
    WHERE p.customer_id = $1
    ORDER BY p.created_at DESC, p.project_id DESC
  `;

  const [customerResult, projectsResult] = await Promise.all([
    db.query(customerSql, [parsedCustomerId]),
    db.query(projectsSql, [parsedCustomerId]),
  ]);

  const row = customerResult?.rows?.[0];
  if (!row) {
    return null;
  }

  const customer = {
    customerId: Number(row.customer_id),
    fullName: row.full_name,
    email: row.email || null,
    phone: row.phone || null,
    address: row.address || null,
    isActive: Boolean(row.is_active),
  };

  const projects = (projectsResult?.rows || []).map((p) => ({
    projectId: Number(p.project_id),
    projectCode: p.project_code,
    projectName: p.project_name,
    projectStatus: p.project_status,
    createdAt: p.created_at,
    stageId: Number(p.stage_id),
    stageOrder: Number(p.stage_order),
    stageName: p.stage_name,
  }));

  return { customer, projects };
}

module.exports = {
  listCustomers,
  getCustomerDetails,
};
