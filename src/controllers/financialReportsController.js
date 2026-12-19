'use strict';

const financialReportsService = require('../services/financialReportsService');
const { FinanceError } = require('../services/financeFoundationService');
const { parsePositiveBigIntParam } = require('../services/financeQueryService');
const { generateToken } = require('../middleware/csrfProtection');

const ALL_SYSTEM_ROLES = new Set(['OWNER', 'PROJECT_MANAGER', 'ACCOUNTS']);
const ALLOWED_ROLES = new Set(['OWNER', 'ACCOUNTS']);
const ALLOWED_TABS = new Set(['tab1', 'tab2', 'tab3', 'tab4', 'tab5']);
const ALLOWED_EXPORT_SECTIONS = new Set([
  'summary',
  'payments',
  'outstanding',
  'invoices',
  'project',
  'reversals',
]);

function wantsJson(req) {
  return typeof req?.accepts === 'function' && !req.accepts('html');
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sendUnauthenticated(req, res) {
  res.status(401);
  if (wantsJson(req)) {
    res.json({ error: 'Unauthorized' });
    return null;
  }
  res.type('html').send('Unauthorized');
  return null;
}

function sendForbidden(req, res) {
  res.status(403);
  if (wantsJson(req)) {
    res.json({ error: 'Forbidden' });
    return null;
  }
  res.type('html').send('Forbidden');
  return null;
}

function requireAuthorizedUser(req, res) {
  const user = req && req.session ? req.session.user : null;
  if (
    !user ||
    typeof user !== 'object' ||
    Array.isArray(user) ||
    !parsePositiveBigIntParam(user.userId) ||
    typeof user.role !== 'string' ||
    !ALL_SYSTEM_ROLES.has(user.role)
  ) {
    return sendUnauthenticated(req, res);
  }
  if (!ALLOWED_ROLES.has(user.role)) {
    return sendForbidden(req, res);
  }
  return user;
}

function isFinanceError(err) {
  return Boolean(err && (err.name === 'FinanceError' || err instanceof FinanceError));
}

function buildCsvForSection(section, data) {
  const { buildCsvContent } = financialReportsService;

  if (section === 'summary') {
    const headers = [
      'Currency',
      'Total Invoiced',
      'Total Collected',
      'Total Outstanding',
      'Advance Collections',
      'Final Collections',
      'Invoice Count',
      'Effective Payment Count',
    ];
    const rows = (data.executiveSummary?.currencies || []).map((c) => [
      c.currencyLabel,
      c.totalInvoiced,
      c.totalCollected,
      c.totalOutstanding,
      c.advanceCollections,
      c.finalCollections,
      c.invoiceCount,
      c.effectivePaymentCount,
    ]);
    return { filename: 'executive-summary.csv', csv: buildCsvContent(headers, rows) };
  }

  if (section === 'payments') {
    const headers = [
      'Payment Date',
      'Payment Reference',
      'Project Code',
      'Project Name',
      'Customer Name',
      'Payment Type',
      'Payment Method',
      'Amount',
      'Currency',
      'Recorded By',
      'Reversal Status',
      'Effective',
    ];
    const rows = (data.paymentCollection?.rows || []).map((r) => [
      r.paymentDateColombo || '',
      r.displayReference || '',
      r.projectCode || '',
      r.projectName || '',
      r.customerName || '',
      r.paymentType || '',
      r.paymentMethod || '',
      r.amount || '',
      r.currencyLabel || '',
      r.recordedBy || '',
      r.reversalStatus || 'NONE',
      r.isEffective ? 'YES' : 'NO',
    ]);
    return { filename: 'payment-collection-report.csv', csv: buildCsvContent(headers, rows) };
  }

  if (section === 'outstanding') {
    const headers = [
      'Invoice Number',
      'Invoice Date',
      'Project Code',
      'Project Name',
      'Customer Name',
      'Invoice Amount',
      'Effective Paid',
      'Outstanding Balance',
      'Payment Status',
      'Currency',
    ];
    const rows = (data.outstandingInvoices?.rows || []).map((r) => [
      r.invoiceNumber || '',
      r.invoiceDate || '',
      r.projectCode || '',
      r.projectName || '',
      r.customerName || '',
      r.invoiceAmount || '',
      r.effectivePaidAmount || '',
      r.outstandingAmount || '',
      r.paymentStatus || '',
      r.currencyLabel || '',
    ]);
    return { filename: 'outstanding-invoice-report.csv', csv: buildCsvContent(headers, rows) };
  }

  if (section === 'invoices') {
    const headers = [
      'Invoice Number',
      'Project Code',
      'Project Name',
      'Customer Name',
      'Invoice Date',
      'Invoice Amount',
      'Effective Paid',
      'Outstanding Balance',
      'Invoice Status',
      'Payment Status',
      'Currency',
    ];
    const rows = (data.invoiceLedger?.rows || []).map((r) => [
      r.invoiceNumber || '',
      r.projectCode || '',
      r.projectName || '',
      r.customerName || '',
      r.invoiceDate || '',
      r.invoiceAmount || '',
      r.effectivePaidAmount || '',
      r.outstandingBalance || '',
      r.invoiceStatus || 'LEGACY',
      r.paymentStatus || '',
      r.currencyLabel || '',
    ]);
    return { filename: 'invoice-ledger.csv', csv: buildCsvContent(headers, rows) };
  }

  if (section === 'reversals') {
    const headers = [
      'Reversal ID',
      'Approval Date',
      'Original Payment Date',
      'Payment Reference',
      'Project Code',
      'Project Name',
      'Customer Name',
      'Payment Type',
      'Payment Method',
      'Amount',
      'Currency',
      'Reason',
      'Requested By',
      'Reviewed By',
      'Review Notes',
    ];
    const rows = (data.reversalActivity?.rows || []).map((r) => [
      r.reversalId || '',
      r.approvalDateColombo || '',
      r.paymentDateColombo || '',
      r.displayReference || '',
      r.projectCode || '',
      r.projectName || '',
      r.customerName || '',
      r.paymentType || '',
      r.paymentMethod || '',
      r.amount || '',
      r.currencyLabel || '',
      r.reason || '',
      r.requestedByName || '',
      r.reviewedByName || '',
      r.reviewNotes || '',
    ]);
    return { filename: 'reversal-activity-report.csv', csv: buildCsvContent(headers, rows) };
  }

  // project
  const p = data.projectFinancialDetails;
  if (!p) {
    return {
      filename: 'project-financial-details.csv',
      csv: buildCsvContent(['Notice'], [['No project financial details available']]),
    };
  }

  const summaryRows = [
    ['Project Summary', 'Project Code', '', p.projectCode || ''],
    ['Project Summary', 'Project Name', '', p.projectName || ''],
    ['Project Summary', 'Customer', '', p.customerName || ''],
    ['Project Summary', 'Project Status', '', p.projectStatus || ''],
    ['Project Summary', 'Accepted Quotation Number', '', p.quotationNumber || 'Not available'],
    [
      'Project Summary',
      'Accepted Quotation Amount',
      p.quotationCurrencyLabel || '',
      p.acceptedQuotationAmount !== null ? p.acceptedQuotationAmount : 'Not available',
    ],
    ['Project Summary', 'Invoice Number', '', p.invoiceNumber || 'Not invoiced'],
    ['Project Summary', 'Invoice Date', '', p.invoiceDate || 'Not invoiced'],
    [
      'Project Summary',
      'Invoice Total',
      p.invoiceCurrencyLabel || '',
      p.invoiceAmount !== null ? p.invoiceAmount : 'Not invoiced',
    ],
  ];

  const paymentSummaries = Array.isArray(p.paymentSummariesByCurrency)
    ? p.paymentSummariesByCurrency
    : [];
  if (paymentSummaries.length === 0) {
    summaryRows.push([
      'Currency Summary',
      'Effective Paid Amount',
      p.invoiceCurrencyLabel || '',
      '0.00',
    ]);
  } else {
    for (const ps of paymentSummaries) {
      summaryRows.push([
        'Currency Summary',
        'Effective Advance Payments',
        ps.currencyLabel || '',
        ps.effectiveAdvancePayments || '0.00',
      ]);
      summaryRows.push([
        'Currency Summary',
        'Effective Final Payments',
        ps.currencyLabel || '',
        ps.effectiveFinalPayments || '0.00',
      ]);
      summaryRows.push([
        'Currency Summary',
        'Total Effective Paid',
        ps.currencyLabel || '',
        ps.totalEffectivePayments || '0.00',
      ]);
    }
  }

  if (p.invoiceAmount !== null) {
    summaryRows.push([
      'Currency Summary',
      'Outstanding Balance',
      p.invoiceCurrencyLabel || '',
      p.outstandingBalance !== null ? p.outstandingBalance : '0.00',
    ]);
  }

  const ledgerHeader = [
    'Payment Date',
    'Payment Reference',
    'Payment Type',
    'Payment Method',
    'Amount',
    'Currency',
    'Recorded By',
    'Reversal Status',
    'Effective',
  ];

  const ledgerRows = (p.paymentLedger || []).map((r) => [
    r.paymentDateColombo || '',
    r.displayReference || '',
    r.paymentType || '',
    r.paymentMethod || '',
    r.amount || '',
    r.currencyLabel || '',
    r.recordedBy || '',
    r.reversalStatus || 'NONE',
    r.isEffective ? 'YES' : 'NO',
  ]);

  const summaryCsv = buildCsvContent(['Section', 'Field', 'Currency', 'Value'], summaryRows);
  const ledgerCsv = buildCsvContent(ledgerHeader, ledgerRows);
  return {
    filename: `project-financial-${p.projectCode || 'details'}.csv`,
    csv: `${summaryCsv}\r\n${ledgerCsv}`,
  };
}

function buildFallbackData() {
  return {
    executiveSummary: { range: { timeframe: 'month', startDate: '', endDate: '' }, currencies: [] },
    paymentCollection: {
      range: { timeframe: 'month', startDate: '', endDate: '' },
      filters: { search: '' },
      pagination: { page: 1, pageSize: 15, totalCount: 0, totalPages: 1 },
      summariesByCurrency: [],
      rows: [],
    },
    outstandingInvoices: {
      mode: 'CURRENT',
      asAtDate: null,
      range: { timeframe: 'month', startDate: '', endDate: '' },
      filters: { search: '' },
      pagination: { page: 1, pageSize: 15, totalCount: 0, totalPages: 1 },
      summariesByCurrency: [],
      rows: [],
    },
    invoiceLedger: {
      range: { timeframe: 'month', startDate: '', endDate: '' },
      filters: { search: '' },
      pagination: { page: 1, pageSize: 15, totalCount: 0, totalPages: 1 },
      summariesByCurrency: [],
      rows: [],
    },
    reversalActivity: {
      range: { timeframe: 'month', startDate: '', endDate: '' },
      filters: { search: '' },
      pagination: { page: 1, pageSize: 15, totalCount: 0, totalPages: 1 },
      summariesByCurrency: [],
      rows: [],
    },
    projectFinancialDetails: null,
    projects: [],
    selectedProjectId: null,
  };
}

async function getFinancialReports(req, res, next) {
  try {
    const user = requireAuthorizedUser(req, res);
    if (!user) return;

    const q = req.query || {};
    const timeframe = q.timeframe || 'month';
    const startDate = q.startDate || null;
    const endDate = q.endDate || null;
    const outstandingMode = q.outstandingMode || 'CURRENT';
    const asAtDate = q.asAtDate || null;
    const search = q.search || '';
    const page = q.page || 1;
    const pageSize = q.pageSize || 15;
    const projectId = q.projectId || null;
    const activeTab = ALLOWED_TABS.has(String(q.tab || '').trim()) ? String(q.tab).trim() : 'tab1';

    const exportFormat = typeof q.export === 'string' ? q.export.trim().toLowerCase() : '';
    if (exportFormat === 'csv') {
      const section =
        typeof q.section === 'string' && ALLOWED_EXPORT_SECTIONS.has(q.section.trim().toLowerCase())
          ? q.section.trim().toLowerCase()
          : 'summary';
      const exportData = await financialReportsService.getFinancialReportExportData({
        userId: user.userId,
        userRole: user.role,
        section,
        timeframe,
        startDate,
        endDate,
        outstandingMode,
        asAtDate,
        search,
        projectId,
      });
      const { filename, csv } = buildCsvForSection(section, exportData);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.status(200).send(csv);
    }

    const data = await financialReportsService.getFinancialReportsDashboard({
      userId: user.userId,
      userRole: user.role,
      timeframe,
      startDate,
      endDate,
      outstandingMode,
      asAtDate,
      search,
      page,
      pageSize,
      projectId,
    });

    if (wantsJson(req)) {
      return res.status(200).json(data);
    }

    return res.render('financial-reports/index', {
      user,
      csrfToken: generateToken(req),
      data,
      activeTab,
      queryFilters: {
        timeframe: data.executiveSummary?.range?.timeframe || 'month',
        startDate: data.executiveSummary?.range?.startDate || '',
        endDate: data.executiveSummary?.range?.endDate || '',
        outstandingMode: data.outstandingInvoices?.mode || 'CURRENT',
        asAtDate: data.outstandingInvoices?.asAtDate || '',
        search: data.paymentCollection?.filters?.search || '',
        page: data.paymentCollection?.pagination?.page || 1,
        pageSize: data.paymentCollection?.pagination?.pageSize || 15,
        projectId: data.selectedProjectId || '',
      },
      reportError: null,
    });
  } catch (err) {
    if (isFinanceError(err)) {
      if (wantsJson(req)) {
        return res.status(err.statusCode || 400).json({ error: err.message });
      }
      const user = req && req.session ? req.session.user : null;
      if (!user) {
        return res.status(err.statusCode || 400).type('html').send(escapeHtml(err.message));
      }
      try {
        return res.status(err.statusCode || 400).render('financial-reports/index', {
          user,
          csrfToken: generateToken(req),
          data: buildFallbackData(),
          activeTab: 'tab1',
          queryFilters: {
            timeframe: 'month',
            startDate: '',
            endDate: '',
            outstandingMode: 'CURRENT',
            asAtDate: '',
            search: '',
            page: 1,
            pageSize: 15,
            projectId: '',
          },
          reportError: err.message,
        });
      } catch (_renderErr) {
        return res.status(err.statusCode || 400).type('html').send(escapeHtml(err.message));
      }
    }
    return next(err);
  }
}

module.exports = {
  getFinancialReports,
};
