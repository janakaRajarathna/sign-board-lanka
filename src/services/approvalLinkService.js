'use strict';

const crypto = require('crypto');
const pool = require('../config/database');
const designService = require('./designService');
const qrService = require('./qrService');
const { formatMoneyExact, formatTaxRate } = require('../utils/moneyFormat');

const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const DEFAULT_TTL_DAYS = 14;
const MAX_COMMENT_LENGTH = 2000;

const ALLOWED_RESOURCE_TYPES = new Set(['DESIGN', 'QUOTATION', 'INVOICE', 'PROJECT']);
const DESIGN_DECISIONS = new Set(['APPROVE', 'REJECT', 'REQUEST_REVISION']);
const QUOTATION_DECISIONS = new Set(['ACCEPT', 'REJECT', 'REQUEST_REVISION']);
const INVOICE_DECISIONS = new Set(['APPROVE', 'REJECT', 'REQUEST_REVISION']);

class ApprovalLinkError extends Error {
  constructor(message, { statusCode = 400, code = 'APPROVAL_LINK_ERROR' } = {}) {
    super(message);
    this.name = 'ApprovalLinkError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function parsePositiveId(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 && Number.isSafeInteger(value) ? String(value) : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) return null;
    return trimmed;
  }
  return null;
}

function generateRawToken() {
  return crypto.randomBytes(TOKEN_BYTES).toString('hex');
}

function isValidTokenFormat(token) {
  return typeof token === 'string' && TOKEN_PATTERN.test(token);
}

function hashApprovalToken(rawToken) {
  if (!isValidTokenFormat(rawToken)) {
    return null;
  }
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function normalizeBaseUrl(baseUrl) {
  const candidate = (typeof baseUrl === 'string' && baseUrl.trim()) || process.env.APP_BASE_URL || '';
  if (!candidate) {
    throw new ApprovalLinkError('APP_BASE_URL is not configured.', { statusCode: 500, code: 'MISSING_BASE_URL' });
  }
  const parsed = new URL(candidate);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ApprovalLinkError('APP_BASE_URL must use http or https.', { statusCode: 500, code: 'INVALID_BASE_URL' });
  }
  return parsed.origin;
}

function resolveTtlDays(ttlDays) {
  const envVal = Number(process.env.APPROVAL_LINK_TTL_DAYS);
  const raw = ttlDays !== undefined ? Number(ttlDays) : (Number.isInteger(envVal) && envVal > 0 ? envVal : DEFAULT_TTL_DAYS);
  if (!Number.isInteger(raw) || raw < 1) {
    return DEFAULT_TTL_DAYS;
  }
  return Math.min(raw, DEFAULT_TTL_DAYS);
}

function assertLinkAdminRole(role, resourceType) {
  if (!ALLOWED_RESOURCE_TYPES.has(resourceType)) {
    throw new ApprovalLinkError('Invalid resource type.', { statusCode: 400 });
  }
  if (resourceType === 'DESIGN' && role !== 'OWNER') {
    throw new ApprovalLinkError('Forbidden: only OWNER can manage design approval links.', { statusCode: 403 });
  }
  if ((resourceType === 'QUOTATION' || resourceType === 'INVOICE' || resourceType === 'PROJECT') && role !== 'OWNER' && role !== 'ACCOUNTS') {
    throw new ApprovalLinkError(`Forbidden: only OWNER or ACCOUNTS can manage ${resourceType.toLowerCase()} approval links.`, { statusCode: 403 });
  }
}

async function withActorTransaction(userId, fn) {
  const actorId = parsePositiveId(userId);
  if (!actorId) {
    throw new ApprovalLinkError('Valid authenticated user is required.', { statusCode: 401 });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.current_user_id', $1, true)`, [actorId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function mapPgError(err) {
  if (!err || typeof err !== 'object') return err;
  if (err instanceof ApprovalLinkError) return err;
  if (err.code === '42501') {
    return new ApprovalLinkError(err.message || 'Forbidden', { statusCode: 403, code: 'FORBIDDEN' });
  }
  if (err.code === 'P0002') {
    return new ApprovalLinkError(err.message || 'Resource not found', { statusCode: 404, code: 'NOT_FOUND' });
  }
  if (err.code === '23514' || err.code === '22023') {
    return new ApprovalLinkError(err.message || 'Invalid approval link request', { statusCode: 400, code: 'INVALID_REQUEST' });
  }
  return err;
}

/**
 * Creates or rotates a public approval link and returns the one-time raw token,
 * approval URL, and QR code assets. Only SHA-256(token) is stored in PostgreSQL.
 */
async function createOrRotateApprovalLink({ userId, role, resourceType, resourceId, baseUrl, ttlDays } = {}) {
  const normalizedType = typeof resourceType === 'string' ? resourceType.trim().toUpperCase() : '';
  assertLinkAdminRole(role, normalizedType);

  const parsedId = parsePositiveId(resourceId);
  if (!parsedId) {
    throw new ApprovalLinkError('Invalid resource ID.', { statusCode: 400 });
  }

  const origin = normalizeBaseUrl(baseUrl);
  const rawToken = generateRawToken();
  const tokenHash = hashApprovalToken(rawToken);
  const effectiveTtl = resolveTtlDays(ttlDays);

  let row;
  try {
    row = await withActorTransaction(userId, async (client) => {
      const res = await client.query(
        `SELECT link_id, resource_type, project_id, design_id, quotation_id,
                version_number, status, expires_at, created_at
           FROM public.create_or_rotate_approval_link($1, $2, $3, $4)`,
        [normalizedType, parsedId, tokenHash, effectiveTtl]
      );
      return res.rows[0];
    });
  } catch (err) {
    throw mapPgError(err);
  }

  const approvalUrl = `${origin}/approve/${rawToken}`;
  const qrDataUrl = await qrService.generateQrDataUrl(approvalUrl);
  const qrSvg = await qrService.generateQrSvg(approvalUrl);

    return {
      linkId: String(row.link_id),
      resourceType: row.resource_type,
      projectId: String(row.project_id),
      designId: row.design_id ? String(row.design_id) : null,
      quotationId: row.quotation_id ? String(row.quotation_id) : null,
      invoiceId: normalizedType === 'INVOICE' ? String(parsedId) : null,
      versionNumber: Number(row.version_number),
      status: row.status,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      // One-time exposure only — never persisted in DB!
      rawToken,
      approvalUrl,
      qrDataUrl,
      qrSvg,
    };
}

/**
 * Revokes an ACTIVE approval link via the SECURITY DEFINER database workflow.
 */
async function revokeApprovalLink({ userId, role, linkId, reason } = {}) {
  const parsedLinkId = parsePositiveId(linkId);
  if (!parsedLinkId) {
    throw new ApprovalLinkError('Invalid approval link ID.', { statusCode: 400 });
  }
  const cleanReason = typeof reason === 'string' && reason.trim() !== '' ? reason.trim().slice(0, 1000) : null;

  try {
    const row = await withActorTransaction(userId, async (client) => {
      const meta = await client.query(
        `SELECT resource_type FROM public.approval_links WHERE link_id = $1`,
        [parsedLinkId]
      );
      if (!meta.rows[0]) {
        throw new ApprovalLinkError('Approval link not found.', { statusCode: 404 });
      }
      assertLinkAdminRole(role, meta.rows[0].resource_type);

      const res = await client.query(
        `SELECT link_id, status, revoked_at FROM public.revoke_approval_link($1, $2)`,
        [parsedLinkId, cleanReason]
      );
      return res.rows[0];
    });
    return {
      linkId: String(row.link_id),
      status: row.status,
      revokedAt: row.revoked_at,
    };
  } catch (err) {
    throw mapPgError(err);
  }
}

/**
 * Internal acknowledgement of an immutable customer portal decision.
 */
async function acknowledgeCustomerDecision({ userId, role, decisionId, notes } = {}) {
  const parsedDecisionId = parsePositiveId(decisionId);
  if (!parsedDecisionId) {
    throw new ApprovalLinkError('Invalid customer decision ID.', { statusCode: 400 });
  }
  const actorId = parsePositiveId(userId);
  if (!actorId) {
    throw new ApprovalLinkError('Valid authenticated user is required.', { statusCode: 401 });
  }
  const cleanNotes = typeof notes === 'string' && notes.trim() !== '' ? notes.trim().slice(0, 1000) : null;

  try {
    const row = await withActorTransaction(actorId, async (client) => {
      const meta = await client.query(
        `SELECT resource_type FROM public.customer_approval_decisions WHERE decision_id = $1`,
        [parsedDecisionId]
      );
      if (!meta.rows[0]) {
        throw new ApprovalLinkError('Customer decision not found.', { statusCode: 404 });
      }
      assertLinkAdminRole(role, meta.rows[0].resource_type);

      const res = await client.query(
        `INSERT INTO public.customer_decision_acknowledgements (decision_id, acknowledged_by, notes)
         VALUES ($1, $2, $3)
         RETURNING acknowledgement_id, decision_id, acknowledged_by, acknowledged_at, notes`,
        [parsedDecisionId, actorId, cleanNotes]
      );
      return res.rows[0];
    });
    return {
      acknowledgementId: String(row.acknowledgement_id),
      decisionId: String(row.decision_id),
      acknowledgedBy: String(row.acknowledged_by),
      acknowledgedAt: row.acknowledged_at,
      notes: row.notes || null,
    };
  } catch (err) {
    if (err && err.code === '23505') {
      throw new ApprovalLinkError('This customer decision has already been acknowledged.', { statusCode: 409 });
    }
    throw mapPgError(err);
  }
}

async function safeRecordPublicEvent({ linkId = null, eventType, ipHash = null, userAgent = null, metadata = null }) {
  try {
    await pool.query(
      `SELECT public.record_approval_link_event($1, $2, $3, $4, $5::jsonb)`,
      [linkId, eventType, ipHash, userAgent ? String(userAgent).slice(0, 500) : null, metadata ? JSON.stringify(metadata) : null]
    );
  } catch (_err) {
    // Non-fatal: never block generic error response or leak DB details on audit failure
  }
}

/**
 * Resolves a public approval link strictly from SHA-256(rawToken).
 * Returns null for ANY invalid, expired, revoked, used, or superseded token
 * so callers always return a uniform generic error response.
 */
async function resolvePublicLinkByToken(rawToken, { ipHash = null, userAgent = null, logView = false } = {}) {
  const tokenHash = hashApprovalToken(rawToken);
  if (!tokenHash) {
    await safeRecordPublicEvent({ eventType: 'INVALID_ACCESS', ipHash, userAgent });
    return null;
  }

  const linkRes = await pool.query(
    `SELECT al.link_id, al.resource_type, al.project_id, al.design_id, al.quotation_id,
            al.version_number, al.status, al.expires_at,
            p.project_code, p.project_name, c.full_name AS customer_name
       FROM public.approval_links al
       JOIN public.projects p ON p.project_id = al.project_id
       JOIN public.customers c ON c.customer_id = p.customer_id
      WHERE al.token_hash = $1`,
    [tokenHash]
  );

  const link = linkRes.rows[0];
  if (!link) {
    await safeRecordPublicEvent({ eventType: 'INVALID_ACCESS', ipHash, userAgent });
    return null;
  }

  if (link.status !== 'ACTIVE') {
    await safeRecordPublicEvent({
      linkId: link.link_id,
      eventType: 'INVALID_ACCESS',
      ipHash,
      userAgent,
      metadata: { reason: 'not_active' },
    });
    return null;
  }

  const now = Date.now();
  const expiresAtMs = new Date(link.expires_at).getTime();
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) {
    await safeRecordPublicEvent({ linkId: link.link_id, eventType: 'EXPIRED_ACCESS', ipHash, userAgent });
    return null;
  }

  if (link.resource_type === 'DESIGN') {
    const designRes = await pool.query(
      `SELECT dv.design_id, dv.project_id, dv.version_number, dv.approval_status,
              dv.original_filename, dv.stored_filename, dv.mime_type, dv.file_size,
              dv.design_notes, dv.created_at,
              EXISTS (
                SELECT 1 FROM public.design_versions dv2
                 WHERE dv2.project_id = dv.project_id
                   AND dv2.version_number > dv.version_number
              ) AS has_newer_version
         FROM public.design_versions dv
        WHERE dv.project_id = $1
          AND dv.design_id = $2
          AND dv.version_number = $3`,
      [link.project_id, link.design_id, link.version_number]
    );
    const d = designRes.rows[0];
    if (!d || d.approval_status !== 'APPROVED' || d.has_newer_version) {
      await safeRecordPublicEvent({ linkId: link.link_id, eventType: 'INVALID_ACCESS', ipHash, userAgent });
      return null;
    }

    if (logView) {
      await safeRecordPublicEvent({ linkId: link.link_id, eventType: 'VIEWED', ipHash, userAgent });
    }

    return {
      linkId: String(link.link_id),
      resourceType: 'DESIGN',
      projectCode: link.project_code,
      projectName: link.project_name,
      customerName: link.customer_name,
      versionNumber: Number(link.version_number),
      expiresAt: link.expires_at,
      design: {
        designId: String(d.design_id),
        versionNumber: Number(d.version_number),
        originalFilename: d.original_filename || null,
        storedFilename: d.stored_filename || null,
        mimeType: d.mime_type || null,
        fileSize: d.file_size !== null ? Number(d.file_size) : null,
        designNotes: d.design_notes || null,
        createdAt: d.created_at,
        isImage: d.mime_type === 'image/png' || d.mime_type === 'image/jpeg',
        isPdf: d.mime_type === 'application/pdf',
      },
    };
  }

  if (link.resource_type === 'QUOTATION') {
    // STRICT CUSTOMER-SAFE QUERY: never select budget, cost, margin, or internal approvals
    const quoteRes = await pool.query(
      `SELECT q.quotation_id, q.quotation_number, q.project_id, q.version_number,
              q.quotation_status, q.quotation_date, q.valid_until, q.currency_code,
              q.tax_enabled, q.tax_name, q.tax_rate, q.subtotal, q.tax_amount,
              q.total_amount, q.quotation_notes,
              EXISTS (
                SELECT 1 FROM public.quotations q2
                 WHERE q2.project_id = q.project_id
                   AND q2.version_number > q.version_number
              ) AS has_newer_version
         FROM public.quotations q
        WHERE q.project_id = $1
          AND q.quotation_id = $2
          AND q.version_number = $3`,
      [link.project_id, link.quotation_id, link.version_number]
    );
    const q = quoteRes.rows[0];
    if (!q || (q.quotation_status !== 'APPROVED' && q.quotation_status !== 'SENT') || q.has_newer_version) {
      await safeRecordPublicEvent({ linkId: link.link_id, eventType: 'INVALID_ACCESS', ipHash, userAgent });
      return null;
    }

    const itemsRes = await pool.query(
      `SELECT item_name, description, quantity, unit_price, total_price
         FROM public.quotation_items
        WHERE quotation_id = $1
        ORDER BY quotation_item_id ASC`,
      [q.quotation_id]
    );

    if (logView) {
      await safeRecordPublicEvent({ linkId: link.link_id, eventType: 'VIEWED', ipHash, userAgent });
    }

    return {
      linkId: String(link.link_id),
      resourceType: 'QUOTATION',
      projectCode: link.project_code,
      projectName: link.project_name,
      customerName: link.customer_name,
      versionNumber: Number(link.version_number),
      expiresAt: link.expires_at,
      quotation: {
        quotationNumber: q.quotation_number || `QT-${q.quotation_id}`,
        versionNumber: Number(q.version_number),
        quotationDate: q.quotation_date || null,
        validUntil: q.valid_until || null,
        currencyCode: q.currency_code || null,
        taxEnabled: Boolean(q.tax_enabled),
        taxName: q.tax_name || null,
        taxRateFormatted: formatTaxRate(q.tax_rate),
        subtotalFormatted: formatMoneyExact(q.currency_code, q.subtotal),
        taxAmountFormatted: formatMoneyExact(q.currency_code, q.tax_amount),
        totalAmountFormatted: formatMoneyExact(q.currency_code, q.total_amount),
        quotationNotes: q.quotation_notes || null,
        items: (itemsRes.rows || []).map((item) => ({
          itemName: item.item_name,
          description: item.description || null,
          quantity: String(item.quantity),
          unitPriceFormatted: formatMoneyExact(q.currency_code, item.unit_price),
          totalPriceFormatted: formatMoneyExact(q.currency_code, item.total_price),
        })),
      },
    };
  }

  if (link.resource_type === 'INVOICE') {
    const invRes = await pool.query(
      `SELECT i.invoice_id, i.invoice_number, i.project_id, i.invoice_status,
              i.invoice_date, i.currency_code, i.tax_enabled, i.tax_name, i.tax_rate,
              i.subtotal, i.tax_amount, i.total_amount, i.advance_paid, i.balance_amount
         FROM public.invoices i
        WHERE i.project_id = $1
          AND i.invoice_id = $2`,
      [link.project_id, link.invoice_id]
    );
    const inv = invRes.rows[0];
    if (!inv || inv.invoice_status === 'CANCELLED' || inv.invoice_status === 'VOID') {
      await safeRecordPublicEvent({ linkId: link.link_id, eventType: 'INVALID_ACCESS', ipHash, userAgent });
      return null;
    }

    if (logView) {
      await safeRecordPublicEvent({ linkId: link.link_id, eventType: 'VIEWED', ipHash, userAgent });
    }

    const totalNum = Number(inv.total_amount || 0);
    const balNum = Number(inv.balance_amount || 0);
    const paidStr = (Number.isFinite(totalNum) && Number.isFinite(balNum)) ? (totalNum - balNum).toFixed(2) : String(inv.advance_paid || '0.00');

    return {
      linkId: String(link.link_id),
      resourceType: 'INVOICE',
      projectCode: link.project_code,
      projectName: link.project_name,
      customerName: link.customer_name,
      versionNumber: 1,
      expiresAt: link.expires_at,
      invoice: {
        invoiceId: String(inv.invoice_id),
        invoiceNumber: inv.invoice_number || `INV-${inv.invoice_id}`,
        invoiceDate: inv.invoice_date || null,
        invoiceStatus: inv.invoice_status || 'ISSUED',
        currencyCode: inv.currency_code || null,
        taxEnabled: Boolean(inv.tax_enabled),
        taxName: inv.tax_name || null,
        taxRateFormatted: formatTaxRate(inv.tax_rate),
        subtotalFormatted: formatMoneyExact(inv.currency_code, inv.subtotal),
        taxAmountFormatted: formatMoneyExact(inv.currency_code, inv.tax_amount),
        totalAmountFormatted: formatMoneyExact(inv.currency_code, inv.total_amount),
        advancePaidFormatted: formatMoneyExact(inv.currency_code, inv.advance_paid),
        effectiveTotalPaidFormatted: formatMoneyExact(inv.currency_code, paidStr),
        balanceAmountFormatted: formatMoneyExact(inv.currency_code, inv.balance_amount),
      },
    };
  }

  if (link.resource_type === 'PROJECT') {
    const [designRes, quoteRes, invRes, decRes] = await Promise.all([
      pool.query(
        `SELECT dv.design_id, dv.version_number, dv.approval_status,
                dv.original_filename, dv.stored_filename, dv.mime_type, dv.file_size,
                dv.design_notes, dv.created_at
           FROM public.design_versions dv
          WHERE dv.project_id = $1
            AND dv.approval_status = 'APPROVED'
          ORDER BY dv.version_number DESC
          LIMIT 1`,
        [link.project_id]
      ),
      pool.query(
        `SELECT q.quotation_id, q.quotation_number, q.version_number,
                q.quotation_status, q.quotation_date, q.valid_until, q.currency_code,
                q.tax_enabled, q.tax_name, q.tax_rate, q.subtotal, q.tax_amount,
                q.total_amount, q.quotation_notes
           FROM public.quotations q
          WHERE q.project_id = $1
            AND q.quotation_status IN ('APPROVED', 'SENT', 'ACCEPTED')
          ORDER BY q.version_number DESC
          LIMIT 1`,
        [link.project_id]
      ),
      pool.query(
        `SELECT i.invoice_id, i.invoice_number, i.invoice_status,
                i.invoice_date, i.currency_code, i.tax_enabled, i.tax_name, i.tax_rate,
                i.subtotal, i.tax_amount, i.total_amount, i.advance_paid, i.balance_amount
           FROM public.invoices i
          WHERE i.project_id = $1
            AND (i.invoice_status IS NULL OR i.invoice_status NOT IN ('CANCELLED', 'VOID'))
          ORDER BY i.invoice_id DESC
          LIMIT 1`,
        [link.project_id]
      ),
      pool.query(
        `SELECT decision_id, resource_type, design_id, quotation_id, invoice_id,
                version_number, decision, customer_comment, submitted_at
           FROM public.customer_approval_decisions
          WHERE link_id = $1
          ORDER BY submitted_at DESC`,
        [link.link_id]
      ),
    ]);

    const decisions = decRes.rows || [];
    const findDecision = (type, idField, idVal) => {
      const hit = decisions.find((r) => r.resource_type === type && String(r[idField]) === String(idVal));
      if (!hit) return null;
      return {
        decisionId: String(hit.decision_id),
        resourceType: hit.resource_type,
        versionNumber: Number(hit.version_number),
        decision: hit.decision,
        customerComment: hit.customer_comment || null,
        submittedAt: hit.submitted_at,
      };
    };

    const d = designRes.rows[0] || null;
    const designPayload = d
      ? {
          designId: String(d.design_id),
          versionNumber: Number(d.version_number),
          originalFilename: d.original_filename || null,
          storedFilename: d.stored_filename || null,
          mimeType: d.mime_type || null,
          fileSize: d.file_size !== null ? Number(d.file_size) : null,
          designNotes: d.design_notes || null,
          createdAt: d.created_at,
          isImage: d.mime_type === 'image/png' || d.mime_type === 'image/jpeg',
          isPdf: d.mime_type === 'application/pdf',
          submittedDecision: findDecision('DESIGN', 'design_id', d.design_id),
          canDecide: !findDecision('DESIGN', 'design_id', d.design_id),
        }
      : null;

    const q = quoteRes.rows[0] || null;
    let quotationPayload = null;
    if (q) {
      const itemsRes = await pool.query(
        `SELECT item_name, description, quantity, unit_price, total_price
           FROM public.quotation_items
          WHERE quotation_id = $1
          ORDER BY quotation_item_id ASC`,
        [q.quotation_id]
      );
      const qDec = findDecision('QUOTATION', 'quotation_id', q.quotation_id);
      const validCapExpired = q.valid_until
        ? new Date(`${String(q.valid_until).slice(0, 10)}T23:59:59+05:30`).getTime() <= Date.now()
        : false;
      quotationPayload = {
        quotationId: String(q.quotation_id),
        quotationNumber: q.quotation_number || `QT-${q.quotation_id}`,
        versionNumber: Number(q.version_number),
        quotationStatus: q.quotation_status,
        quotationDate: q.quotation_date || null,
        validUntil: q.valid_until || null,
        currencyCode: q.currency_code || null,
        taxEnabled: Boolean(q.tax_enabled),
        taxName: q.tax_name || null,
        taxRateFormatted: formatTaxRate(q.tax_rate),
        subtotalFormatted: formatMoneyExact(q.currency_code, q.subtotal),
        taxAmountFormatted: formatMoneyExact(q.currency_code, q.tax_amount),
        totalAmountFormatted: formatMoneyExact(q.currency_code, q.total_amount),
        quotationNotes: q.quotation_notes || null,
        items: (itemsRes.rows || []).map((item) => ({
          itemName: item.item_name,
          description: item.description || null,
          quantity: String(item.quantity),
          unitPriceFormatted: formatMoneyExact(q.currency_code, item.unit_price),
          totalPriceFormatted: formatMoneyExact(q.currency_code, item.total_price),
        })),
        submittedDecision: qDec,
        canDecide: !qDec && (q.quotation_status === 'APPROVED' || q.quotation_status === 'SENT') && !validCapExpired,
      };
    }

    const inv = invRes.rows[0] || null;
    let invoicePayload = null;
    if (inv) {
      const totalNum = Number(inv.total_amount || 0);
      const balNum = Number(inv.balance_amount || 0);
      const paidStr = (Number.isFinite(totalNum) && Number.isFinite(balNum)) ? (totalNum - balNum).toFixed(2) : String(inv.advance_paid || '0.00');
      const iDec = findDecision('INVOICE', 'invoice_id', inv.invoice_id);
      invoicePayload = {
        invoiceId: String(inv.invoice_id),
        invoiceNumber: inv.invoice_number || `INV-${inv.invoice_id}`,
        invoiceDate: inv.invoice_date || null,
        invoiceStatus: inv.invoice_status || 'ISSUED',
        currencyCode: inv.currency_code || null,
        taxEnabled: Boolean(inv.tax_enabled),
        taxName: inv.tax_name || null,
        taxRateFormatted: formatTaxRate(inv.tax_rate),
        subtotalFormatted: formatMoneyExact(inv.currency_code, inv.subtotal),
        taxAmountFormatted: formatMoneyExact(inv.currency_code, inv.tax_amount),
        totalAmountFormatted: formatMoneyExact(inv.currency_code, inv.total_amount),
        advancePaidFormatted: formatMoneyExact(inv.currency_code, inv.advance_paid),
        effectiveTotalPaidFormatted: formatMoneyExact(inv.currency_code, paidStr),
        balanceAmountFormatted: formatMoneyExact(inv.currency_code, inv.balance_amount),
        submittedDecision: iDec,
        canDecide: !iDec,
      };
    }

    if (!designPayload && !quotationPayload && !invoicePayload) {
      await safeRecordPublicEvent({ linkId: link.link_id, eventType: 'INVALID_ACCESS', ipHash, userAgent });
      return null;
    }

    if (logView) {
      await safeRecordPublicEvent({ linkId: link.link_id, eventType: 'VIEWED', ipHash, userAgent });
    }

    return {
      linkId: String(link.link_id),
      resourceType: 'PROJECT',
      projectCode: link.project_code,
      projectName: link.project_name,
      customerName: link.customer_name,
      versionNumber: 1,
      expiresAt: link.expires_at,
      design: designPayload,
      quotation: quotationPayload,
      invoice: invoicePayload,
    };
  }

  return null;
}

/**
 * Streams a design file strictly scoped to a valid public DESIGN or PROJECT approval token.
 */
async function getPublicDesignFileByToken(rawToken, { ipHash = null, userAgent = null } = {}) {
  const resolved = await resolvePublicLinkByToken(rawToken, { ipHash, userAgent, logView: false });
  if (
    !resolved ||
    (resolved.resourceType !== 'DESIGN' && resolved.resourceType !== 'PROJECT') ||
    !resolved.design ||
    !resolved.design.storedFilename
  ) {
    return null;
  }

  const diskPath = designService.resolveSafeStoragePath(resolved.design.storedFilename);
  if (!diskPath) {
    return null;
  }

  await safeRecordPublicEvent({ linkId: resolved.linkId, eventType: 'FILE_VIEWED', ipHash, userAgent });

  return {
    diskPath,
    originalFilename: resolved.design.originalFilename || 'design-file',
    mimeType: resolved.design.mimeType || 'application/octet-stream',
  };
}

/**
 * Submits an immutable customer decision via public.submit_public_approval_decision().
 * Does NOT update design_versions, quotations, or project stages.
 */
async function submitPublicDecision({ rawToken, decision, comment, targetResourceType = null, ipHash = null, userAgent = null } = {}) {
  const tokenHash = hashApprovalToken(rawToken);
  if (!tokenHash) {
    await safeRecordPublicEvent({ eventType: 'INVALID_ACCESS', ipHash, userAgent });
    return { ok: false, reason: 'INVALID' };
  }

  const normalizedDecision = typeof decision === 'string' ? decision.trim().toUpperCase() : '';
  if (!DESIGN_DECISIONS.has(normalizedDecision) && !QUOTATION_DECISIONS.has(normalizedDecision) && !INVOICE_DECISIONS.has(normalizedDecision)) {
    return { ok: false, reason: 'INVALID_DECISION', message: 'Please select a valid decision.' };
  }

  const normalizedTarget = typeof targetResourceType === 'string' && targetResourceType.trim() !== ''
    ? targetResourceType.trim().toUpperCase()
    : null;
  if (normalizedTarget && !['DESIGN', 'QUOTATION', 'INVOICE'].includes(normalizedTarget)) {
    return { ok: false, reason: 'INVALID_DECISION', message: 'Please select a valid document.' };
  }

  const cleanComment = typeof comment === 'string' ? comment.trim() : '';
  if (cleanComment.length > MAX_COMMENT_LENGTH) {
    return {
      ok: false,
      reason: 'INVALID_COMMENT',
      message: `Comments cannot exceed ${MAX_COMMENT_LENGTH} characters.`,
    };
  }
  if ((normalizedDecision === 'REJECT' || normalizedDecision === 'REQUEST_REVISION') && cleanComment.length === 0) {
    return {
      ok: false,
      reason: 'COMMENT_REQUIRED',
      message: 'Please provide a brief comment explaining your rejection or revision request.',
    };
  }

  try {
    const res = await pool.query(
      `SELECT outcome, decision_id, link_id, resource_type, project_id, design_id,
              quotation_id, version_number, decision, submitted_at
         FROM public.submit_public_approval_decision($1, $2, $3, $4, $5, $6)`,
      [
        tokenHash,
        normalizedDecision,
        cleanComment || null,
        ipHash,
        userAgent ? String(userAgent).slice(0, 500) : null,
        normalizedTarget,
      ]
    );
    const row = res.rows[0];
    if (!row) {
      return { ok: false, reason: 'INVALID' };
    }
    if (row.outcome === 'ALREADY_SUBMITTED') {
      return {
        ok: false,
        reason: 'ALREADY_SUBMITTED',
        message: `A decision has already been recorded for this ${String(row.resource_type || 'document').toLowerCase()}.`,
      };
    }
    if (row.outcome !== 'RECORDED') {
      return { ok: false, reason: 'INVALID' };
    }
    return {
      ok: true,
      decision: {
        decisionId: String(row.decision_id),
        resourceType: row.resource_type,
        versionNumber: Number(row.version_number),
        decision: row.decision,
        submittedAt: row.submitted_at,
      },
    };
  } catch (err) {
    if (err && err.code === 'P0002') {
      return { ok: false, reason: 'INVALID' };
    }
    if (err && err.code === '22023') {
      return { ok: false, reason: 'INVALID_DECISION', message: 'Please select a valid decision for this document.' };
    }
    throw err;
  }
}

/**
 * Lists approval links (hash omitted) and customer decisions for internal detail views.
 * For DESIGN, QUOTATION, or INVOICE, also includes unified PROJECT links for the same project.
 */
async function listApprovalLinksForResource({ userId, role, resourceType, resourceId } = {}) {
  const normalizedType = typeof resourceType === 'string' ? resourceType.trim().toUpperCase() : '';
  assertLinkAdminRole(role, normalizedType);
  const parsedId = parsePositiveId(resourceId);
  if (!parsedId) {
    throw new ApprovalLinkError('Invalid resource ID.', { statusCode: 400 });
  }

  let projectId = null;
  if (normalizedType === 'PROJECT') {
    projectId = parsedId;
  } else if (normalizedType === 'DESIGN') {
    const pRes = await pool.query(`SELECT project_id FROM public.design_versions WHERE design_id = $1`, [parsedId]);
    projectId = pRes.rows[0] ? String(pRes.rows[0].project_id) : null;
  } else if (normalizedType === 'QUOTATION') {
    const pRes = await pool.query(`SELECT project_id FROM public.quotations WHERE quotation_id = $1`, [parsedId]);
    projectId = pRes.rows[0] ? String(pRes.rows[0].project_id) : null;
  } else if (normalizedType === 'INVOICE') {
    const pRes = await pool.query(`SELECT project_id FROM public.invoices WHERE invoice_id = $1`, [parsedId]);
    projectId = pRes.rows[0] ? String(pRes.rows[0].project_id) : null;
  }

  let linksRes;
  let decisionsRes;

  if (normalizedType === 'PROJECT') {
    linksRes = await pool.query(
      `SELECT al.link_id, al.resource_type, al.project_id, al.design_id, al.quotation_id,
              al.version_number, al.status, al.expires_at, al.created_at, al.used_at,
              al.revoked_at, al.revoke_reason,
              uc.full_name AS created_by_name,
              ur.full_name AS revoked_by_name
         FROM public.approval_links al
         LEFT JOIN public.users uc ON uc.user_id = al.created_by
         LEFT JOIN public.users ur ON ur.user_id = al.revoked_by
        WHERE al.project_id = $1
          AND al.resource_type = 'PROJECT'
        ORDER BY al.created_at DESC, al.link_id DESC`,
      [parsedId]
    );
    decisionsRes = await pool.query(
      `SELECT cad.decision_id, cad.link_id, cad.resource_type, cad.version_number, cad.decision,
              cad.customer_comment, cad.submitted_at,
              cda.acknowledgement_id, cda.acknowledged_at, cda.notes AS ack_notes,
              ua.full_name AS acknowledged_by_name
         FROM public.customer_approval_decisions cad
         LEFT JOIN public.customer_decision_acknowledgements cda ON cda.decision_id = cad.decision_id
         LEFT JOIN public.users ua ON ua.user_id = cda.acknowledged_by
        WHERE cad.project_id = $1
        ORDER BY cad.submitted_at DESC, cad.decision_id DESC`,
      [parsedId]
    );
  } else {
    const col =
      normalizedType === 'DESIGN'
        ? 'al.design_id'
        : normalizedType === 'QUOTATION'
          ? 'al.quotation_id'
          : 'al.invoice_id';

    const decCol =
      normalizedType === 'DESIGN'
        ? 'cad.design_id'
        : normalizedType === 'QUOTATION'
          ? 'cad.quotation_id'
          : 'cad.invoice_id';

    linksRes = await pool.query(
      `SELECT al.link_id, al.resource_type, al.project_id, al.design_id, al.quotation_id,
              al.version_number, al.status, al.expires_at, al.created_at, al.used_at,
              al.revoked_at, al.revoke_reason,
              uc.full_name AS created_by_name,
              ur.full_name AS revoked_by_name
         FROM public.approval_links al
         LEFT JOIN public.users uc ON uc.user_id = al.created_by
         LEFT JOIN public.users ur ON ur.user_id = al.revoked_by
        WHERE (al.resource_type = $1 AND ${col} = $2)
           OR ($3::BIGINT IS NOT NULL AND al.resource_type = 'PROJECT' AND al.project_id = $3::BIGINT)
        ORDER BY al.created_at DESC, al.link_id DESC`,
      [normalizedType, parsedId, projectId]
    );

    decisionsRes = await pool.query(
      `SELECT cad.decision_id, cad.link_id, cad.resource_type, cad.version_number, cad.decision,
              cad.customer_comment, cad.submitted_at,
              cda.acknowledgement_id, cda.acknowledged_at, cda.notes AS ack_notes,
              ua.full_name AS acknowledged_by_name
         FROM public.customer_approval_decisions cad
         LEFT JOIN public.customer_decision_acknowledgements cda ON cda.decision_id = cad.decision_id
         LEFT JOIN public.users ua ON ua.user_id = cda.acknowledged_by
        WHERE cad.resource_type = $1
          AND ${decCol} = $2
        ORDER BY cad.submitted_at DESC, cad.decision_id DESC`,
      [normalizedType, parsedId]
    );
  }

  return {
    links: (linksRes.rows || []).map((r) => ({
      linkId: String(r.link_id),
      resourceType: r.resource_type,
      versionNumber: Number(r.version_number),
      status: r.status,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
      usedAt: r.used_at || null,
      revokedAt: r.revoked_at || null,
      revokeReason: r.revoke_reason || null,
      createdByName: r.created_by_name || null,
      revokedByName: r.revoked_by_name || null,
    })),
    decisions: (decisionsRes.rows || []).map((d) => ({
      decisionId: String(d.decision_id),
      linkId: String(d.link_id),
      resourceType: d.resource_type,
      versionNumber: Number(d.version_number),
      decision: d.decision,
      customerComment: d.customer_comment || null,
      submittedAt: d.submitted_at,
      isAcknowledged: Boolean(d.acknowledgement_id),
      acknowledgedAt: d.acknowledged_at || null,
      acknowledgedByName: d.acknowledged_by_name || null,
      ackNotes: d.ack_notes || null,
    })),
  };
}

module.exports = {
  ApprovalLinkError,
  generateRawToken,
  isValidTokenFormat,
  hashApprovalToken,
  createOrRotateApprovalLink,
  revokeApprovalLink,
  acknowledgeCustomerDecision,
  resolvePublicLinkByToken,
  getPublicDesignFileByToken,
  submitPublicDecision,
  listApprovalLinksForResource,
};
