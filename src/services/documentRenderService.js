'use strict';

const fs = require('fs');
const path = require('path');
const ejs = require('ejs');
const pool = require('../config/database');
const designService = require('./designService');
const quotationService = require('./quotationService');
const financeQueryService = require('./financeQueryService');
const { loadSafeLogoDataUrl } = require('./brandingSnapshotService');
const { formatMoneyExact, formatTaxRate, checkInvoiceBalanceIntegrity } = require('../utils/moneyFormat');

const VIEWS_DIR = path.join(__dirname, '..', '..', 'views');

const DEFAULT_BRANDING = {
  companyName: 'Sign Board Lanka',
  companyAddress: null,
  companyPhone: null,
  companyEmail: null,
  companyWebsite: null,
  companyTaxId: null,
  logoDataUrl: null,
  isSnapshot: false,
};

function formatDate(val) {
  if (!val) return '—';
  const dt = new Date(val);
  if (Number.isNaN(dt.getTime())) return String(val);
  return dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}

function formatDateTime(val) {
  if (!val) return '—';
  const dt = new Date(val);
  if (Number.isNaN(dt.getTime())) return String(val);
  return dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) +
    ', ' +
    dt.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });
}

async function loadDocumentBranding(documentType, documentId) {
  try {
    const snapRes = await pool.query(
      `SELECT company_name, company_address, company_phone, company_email,
              company_website, company_tax_id, company_logo_filename,
              company_logo_mime_type, company_logo_sha256, captured_at
         FROM public.document_branding_snapshots
        WHERE document_type = $1 AND document_id = $2
        LIMIT 1`,
      [documentType, documentId]
    );
    const snap = snapRes.rows[0];
    if (snap) {
      return {
        companyName: snap.company_name || DEFAULT_BRANDING.companyName,
        companyAddress: snap.company_address || null,
        companyPhone: snap.company_phone || null,
        companyEmail: snap.company_email || null,
        companyWebsite: snap.company_website || null,
        companyTaxId: snap.company_tax_id || null,
        logoDataUrl: loadSafeLogoDataUrl(
          snap.company_logo_filename,
          snap.company_logo_mime_type,
          snap.company_logo_sha256
        ),
        isSnapshot: true,
        capturedAt: snap.captured_at || null,
      };
    }
  } catch (_err) {
    // Migration 011 may not be applied yet — degrade gracefully without fabricating data
  }
  return { ...DEFAULT_BRANDING };
}

async function loadCustomerContactByProjectId(projectId) {
  try {
    const res = await pool.query(
      `SELECT c.full_name, c.email, c.phone, c.address
         FROM public.projects p
         JOIN public.customers c ON c.customer_id = p.customer_id
        WHERE p.project_id = $1`,
      [projectId]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      fullName: row.full_name || null,
      email: row.email || null,
      phone: row.phone || null,
      address: row.address || null,
    };
  } catch (_err) {
    return null;
  }
}

function loadDesignImageDataUrl(storedFilename, mimeType) {
  if (mimeType !== 'image/png' && mimeType !== 'image/jpeg') {
    return null;
  }
  const diskPath = designService.resolveSafeStoragePath(storedFilename);
  if (!diskPath) return null;
  try {
    if (!fs.existsSync(diskPath)) return null;
    const buf = fs.readFileSync(diskPath);
    return `data:${mimeType};base64,${buf.toString('base64')}`;
  } catch (_err) {
    return null;
  }
}

async function buildDesignDocumentViewModel({ userId, role, designId }) {
  const design = await designService.getDesignDetails({ userId, role, designId });
  if (!design) return null;

  const [branding, customer] = await Promise.all([
    loadDocumentBranding('DESIGN', design.designId),
    loadCustomerContactByProjectId(design.projectId),
  ]);

  const designImageDataUrl = loadDesignImageDataUrl(design.storedFilename, design.mimeType);

  return {
    documentType: 'DESIGN',
    documentTitle: `Design Sheet — ${design.projectCode} v${design.versionNumber}`,
    filename: `design-${design.projectCode}-v${design.versionNumber}.pdf`.replace(/[^a-zA-Z0-9._-]/g, '_'),
    branding,
    customer: customer || { fullName: design.customerName, email: null, phone: null, address: null },
    design: {
      designId: design.designId,
      projectCode: design.projectCode,
      projectName: design.projectName,
      versionNumber: design.versionNumber,
      approvalStatus: design.approvalStatus,
      statusLabel: design.statusLabel,
      originalFilename: design.originalFilename,
      mimeType: design.mimeType,
      designNotes: design.designNotes,
      revisionReason: design.revisionReason,
      createdByName: design.createdByName,
      createdAt: formatDateTime(design.createdAt),
      approvedByName: design.approvedByName,
      approvedAt: design.approvedAt ? formatDateTime(design.approvedAt) : null,
      rejectedByName: design.rejectedByName,
      rejectedAt: design.rejectedAt ? formatDateTime(design.rejectedAt) : null,
      imageDataUrl: designImageDataUrl,
    },
    generatedAt: formatDateTime(new Date()),
  };
}

async function buildQuotationDocumentViewModel({ userId, role, quotationId }) {
  const q = await quotationService.getQuotationDetails({ userId, role, quotationId });
  if (!q) return null;

  const [branding, customer] = await Promise.all([
    loadDocumentBranding('QUOTATION', q.quotationId),
    loadCustomerContactByProjectId(q.projectId),
  ]);

  // Customer-safe view model: NEVER expose budgetId, budgetVersionNumber, or cost/margin fields.
  return {
    documentType: 'QUOTATION',
    documentTitle: `Quotation ${q.quotationNumber || 'QT-' + q.quotationId}`,
    filename: `quotation-${q.quotationNumber || q.quotationId}.pdf`.replace(/[^a-zA-Z0-9._-]/g, '_'),
    branding,
    customer: customer || { fullName: q.customerName, email: null, phone: null, address: null },
    quotation: {
      quotationId: q.quotationId,
      quotationNumber: q.quotationNumber || `QT-${q.quotationId}`,
      projectCode: q.projectCode,
      projectName: q.projectName,
      versionNumber: q.versionNumber,
      status: q.quotationStatus,
      quotationDate: formatDate(q.quotationDate),
      validUntil: formatDate(q.validUntil),
      currencyCode: q.currencyCode || null,
      taxEnabled: Boolean(q.taxEnabled),
      taxName: q.taxName || 'Tax',
      taxRateFormatted: formatTaxRate(q.taxRate),
      subtotalFormatted: formatMoneyExact(q.currencyCode, q.subtotal),
      taxAmountFormatted: formatMoneyExact(q.currencyCode, q.taxAmount),
      totalAmountFormatted: formatMoneyExact(q.currencyCode, q.totalAmount),
      quotationNotes: q.quotationNotes || null,
      items: (q.items || []).map((item) => ({
        itemName: item.itemName,
        description: item.description || null,
        quantity: String(item.quantity),
        unitPriceFormatted: formatMoneyExact(q.currencyCode, item.unitPrice),
        totalPriceFormatted: formatMoneyExact(q.currencyCode, item.totalPrice),
      })),
    },
    generatedAt: formatDateTime(new Date()),
  };
}

async function buildInvoiceDocumentViewModel({ userId, role, invoiceId }) {
  const inv = await financeQueryService.getInvoiceDetails({ userId, userRole: role, invoiceId });
  if (!inv) return null;

  const [branding, customer, itemsRes] = await Promise.all([
    loadDocumentBranding('INVOICE', inv.invoiceId),
    loadCustomerContactByProjectId(inv.projectId),
    inv.quotationId
      ? pool.query(
          `SELECT item_name, description, quantity, unit_price, total_price
             FROM public.quotation_items
            WHERE quotation_id = $1
            ORDER BY quotation_item_id ASC`,
          [inv.quotationId]
        )
      : Promise.resolve({ rows: [] }),
  ]);

  const balanceCheck = checkInvoiceBalanceIntegrity({
    totalAmount: inv.totalAmount,
    effectiveTotalPaid: inv.effectiveTotalPaid,
    balanceAmount: inv.balanceAmount,
  });

  // Never fabricate LKR when invoice or payment currency is null
  const items = (itemsRes.rows || []).map((it) => ({
    itemName: it.item_name,
    description: it.description || null,
    quantity: String(it.quantity),
    unitPriceFormatted: formatMoneyExact(inv.currencyCode, it.unit_price),
    totalPriceFormatted: formatMoneyExact(inv.currencyCode, it.total_price),
  }));

  const payments = (inv.payments || []).map((p) => ({
    referenceLabel: p.paymentNumber || p.legacyReference || `Legacy Payment (ID ${p.paymentId})`,
    paymentType: p.paymentType,
    paymentMethod: p.paymentMethod,
    paymentDate: formatDate(p.paymentDate),
    amountFormatted: formatMoneyExact(p.currencyCode || inv.currencyCode || null, p.amount),
    reversalStatus: p.reversalStatus || null,
  }));

  return {
    documentType: 'INVOICE',
    documentTitle: `Invoice ${inv.invoiceNumber || inv.invoiceId}`,
    filename: `invoice-${inv.invoiceNumber || inv.invoiceId}.pdf`.replace(/[^a-zA-Z0-9._-]/g, '_'),
    branding,
    customer: customer || { fullName: inv.customerName, email: null, phone: null, address: null },
    invoice: {
      invoiceId: inv.invoiceId,
      invoiceNumber: inv.invoiceNumber,
      quotationNumber: inv.quotationNumber || (inv.quotationId ? `QT-${inv.quotationId}` : null),
      projectCode: inv.projectCode,
      projectName: inv.projectName,
      invoiceDate: formatDate(inv.invoiceDate),
      invoiceStatus: inv.invoiceStatus || 'LEGACY',
      currencyCode: inv.currencyCode || null,
      taxEnabled: inv.taxEnabled,
      taxName: inv.taxName || 'Tax',
      taxRateFormatted: formatTaxRate(inv.taxRate),
      subtotalFormatted: formatMoneyExact(inv.currencyCode, inv.subtotal),
      taxAmountFormatted: formatMoneyExact(inv.currencyCode, inv.taxAmount),
      totalAmountFormatted: formatMoneyExact(inv.currencyCode, inv.totalAmount),
      effectiveAdvancePaidFormatted: formatMoneyExact(inv.currencyCode, inv.advancePaid),
      effectiveTotalPaidFormatted: formatMoneyExact(inv.currencyCode, inv.effectiveTotalPaid),
      balanceAmountFormatted: formatMoneyExact(inv.currencyCode, inv.balanceAmount),
      balanceIntegrityValid: balanceCheck.valid,
      balanceIntegrityWarning: balanceCheck.valid ? null : balanceCheck.reason,
      issuedByName: inv.issuedByName || null,
      items,
      itemsSourceNote: items.length > 0
        ? 'Line items sourced from linked accepted quotation (quotation_items).'
        : null,
      payments,
    },
    generatedAt: formatDateTime(new Date()),
  };
}

async function renderDocumentHtml(templateRelativePath, viewModel) {
  const templatePath = path.join(VIEWS_DIR, templateRelativePath);
  return ejs.renderFile(templatePath, viewModel, { async: true });
}

module.exports = {
  buildDesignDocumentViewModel,
  buildQuotationDocumentViewModel,
  buildInvoiceDocumentViewModel,
  renderDocumentHtml,
};
