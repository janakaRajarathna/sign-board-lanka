'use strict';

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');

const databaseConfigPath = path.resolve(__dirname, '../../src/config/database.js');
const servicePath = path.resolve(__dirname, '../../src/services/financialReportsService.js');
const controllerPath = path.resolve(__dirname, '../../src/controllers/financialReportsController.js');

const originalDbCache = require.cache[databaseConfigPath];
const originalServiceCache = require.cache[servicePath];
const originalControllerCache = require.cache[controllerPath];

require.cache[databaseConfigPath] = {
  id: databaseConfigPath,
  filename: databaseConfigPath,
  loaded: true,
  exports: {
    query: async () => ({ rows: [] }),
    connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
  },
};

delete require.cache[servicePath];
const realService = require(servicePath);
let mockDashboardFn = async () => ({
  executiveSummary: { range: { timeframe: 'month', startDate: '2026-12-01', endDate: '2026-12-31' }, currencies: [] },
  paymentCollection: {
    range: { timeframe: 'month', startDate: '2026-12-01', endDate: '2026-12-31' },
    filters: { search: '' },
    pagination: { page: 1, pageSize: 15, totalCount: 0, totalPages: 1 },
    summariesByCurrency: [],
    rows: [],
  },
  outstandingInvoices: {
    mode: 'CURRENT',
    asAtDate: null,
    range: { timeframe: 'month', startDate: '2026-12-01', endDate: '2026-12-31' },
    filters: { search: '' },
    pagination: { page: 1, pageSize: 15, totalCount: 0, totalPages: 1 },
    summariesByCurrency: [],
    rows: [],
  },
  invoiceLedger: {
    range: { timeframe: 'month', startDate: '2026-12-01', endDate: '2026-12-31' },
    filters: { search: '' },
    pagination: { page: 1, pageSize: 15, totalCount: 0, totalPages: 1 },
    summariesByCurrency: [],
    rows: [],
  },
  reversalActivity: {
    range: { timeframe: 'month', startDate: '2026-12-01', endDate: '2026-12-31' },
    filters: { search: '' },
    pagination: { page: 1, pageSize: 15, totalCount: 0, totalPages: 1 },
    summariesByCurrency: [],
    rows: [],
  },
  projectFinancialDetails: null,
  projects: [],
  selectedProjectId: null,
});

let mockExportFn = async () => ({});

require.cache[servicePath] = {
  id: servicePath,
  filename: servicePath,
  loaded: true,
  exports: {
    ...realService,
    getFinancialReportsDashboard: (...args) => mockDashboardFn(...args),
    getFinancialReportExportData: (...args) => mockExportFn(...args),
  },
};

delete require.cache[controllerPath];
const financialReportsController = require('../../src/controllers/financialReportsController');
const { FinanceError } = require('../../src/services/financeFoundationService');

function createMockRes() {
  const headers = {};
  const res = {
    statusCode: 200,
    headers,
    body: null,
    renderedView: null,
    renderedLocals: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(name, val) {
      headers[name.toLowerCase()] = val;
    },
    type() {
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
    render(view, locals) {
      this.renderedView = view;
      this.renderedLocals = locals;
      return this;
    },
  };
  return res;
}

describe('financialReportsController - Isolated Unit Tests', () => {
  beforeEach(() => {
    mockDashboardFn = async () => ({
      executiveSummary: { range: { timeframe: 'month', startDate: '2026-12-01', endDate: '2026-12-31' }, currencies: [] },
      paymentCollection: {
        range: { timeframe: 'month', startDate: '2026-12-01', endDate: '2026-12-31' },
        filters: { search: '' },
        pagination: { page: 1, pageSize: 15, totalCount: 0, totalPages: 1 },
        summariesByCurrency: [],
        rows: [],
      },
      outstandingInvoices: {
        mode: 'CURRENT',
        asAtDate: null,
        range: { timeframe: 'month', startDate: '2026-12-01', endDate: '2026-12-31' },
        filters: { search: '' },
        pagination: { page: 1, pageSize: 15, totalCount: 0, totalPages: 1 },
        summariesByCurrency: [],
        rows: [],
      },
      invoiceLedger: {
        range: { timeframe: 'month', startDate: '2026-12-01', endDate: '2026-12-31' },
        filters: { search: '' },
        pagination: { page: 1, pageSize: 15, totalCount: 0, totalPages: 1 },
        summariesByCurrency: [],
        rows: [],
      },
      projectFinancialDetails: null,
      projects: [],
      selectedProjectId: null,
    });
  });

  after(() => {
    if (originalDbCache) require.cache[databaseConfigPath] = originalDbCache;
    if (originalServiceCache) require.cache[servicePath] = originalServiceCache;
    if (originalControllerCache) require.cache[controllerPath] = originalControllerCache;
  });

  it('returns 401 for unauthenticated users and 403 for PROJECT_MANAGER', async () => {
    const reqUnauth = { session: {}, accepts: () => false };
    const resUnauth = createMockRes();
    await financialReportsController.getFinancialReports(reqUnauth, resUnauth, () => {});
    assert.equal(resUnauth.statusCode, 401);

    const reqPm = {
      session: { user: { userId: 2, role: 'PROJECT_MANAGER', fullName: 'PM' } },
      accepts: () => false,
    };
    const resPm = createMockRes();
    await financialReportsController.getFinancialReports(reqPm, resPm, () => {});
    assert.equal(resPm.statusCode, 403);
  });

  it('renders financial-reports/index for OWNER and ACCOUNTS', async () => {
    for (const role of ['OWNER', 'ACCOUNTS']) {
      const req = {
        session: { user: { userId: 1, role, fullName: 'Test User' }, csrfToken: 'tok' },
        query: { timeframe: 'month' },
        accepts: () => 'html',
      };
      const res = createMockRes();
      await financialReportsController.getFinancialReports(req, res, () => {});
      assert.equal(res.statusCode, 200);
      assert.equal(res.renderedView, 'financial-reports/index');
      assert.equal(res.renderedLocals.reportError, null);
    }
  });

  it('returns unpaginated CSV download when export=csv is requested (FR-03, FR-05, FR-06)', async () => {
    const manyPayments = Array.from({ length: 20 }, (_, i) => ({
      paymentDateColombo: '2026-12-05',
      displayReference: `SBL-PAY-${String(i + 1).padStart(4, '0')}`,
      projectCode: 'PRJ-1',
      projectName: '=FormulaProject',
      customerName: 'Client A',
      paymentType: 'ADVANCE',
      paymentMethod: 'CASH',
      amount: '100.00',
      currencyLabel: 'LKR',
      recordedBy: 'Owner',
      reversalStatus: null,
      isEffective: true,
    }));

    mockExportFn = async ({ section }) => {
      if (section === 'summary') {
        return {
          executiveSummary: {
            range: { timeframe: 'month', startDate: '2026-12-01', endDate: '2026-12-31' },
            currencies: [
              {
                currencyCode: null,
                currencyLabel: 'Unknown currency',
                totalInvoiced: '1000.00',
                totalCollected: '500.00',
                totalOutstanding: '500.00',
                advanceCollections: '500.00',
                finalCollections: '0.00',
                invoiceCount: 1,
                effectivePaymentCount: 1,
              },
            ],
          },
        };
      }
      if (section === 'payments') {
        return { paymentCollection: { rows: manyPayments } };
      }
      if (section === 'reversals') {
        return {
          reversalActivity: {
            rows: [
              {
                reversalId: 1,
                approvalDateColombo: '2026-12-10',
                paymentDateColombo: '2026-12-01',
                displayReference: 'SBL-PAY-0001',
                projectCode: 'PRJ-1',
                projectName: 'Sign A',
                customerName: 'Client A',
                paymentType: 'ADVANCE',
                paymentMethod: 'CASH',
                amount: '500.00',
                currencyLabel: 'LKR',
                reason: '@BadReason',
                requestedByName: 'Accounts',
                reviewedByName: 'Owner',
                reviewNotes: 'OK',
              },
            ],
          },
        };
      }
      if (section === 'project') {
        return {
          projectFinancialDetails: {
            projectCode: 'PRJ-99',
            projectName: 'Legacy Sign',
            customerName: 'Legacy Corp',
            projectStatus: 'ACTIVE',
            quotationNumber: 'SBL-QUO-0099',
            acceptedQuotationAmount: '3000.00',
            quotationCurrencyLabel: 'Unknown currency',
            invoiceNumber: 'SBL-INV-0099',
            invoiceDate: '2026-11-20',
            invoiceAmount: '3000.00',
            invoiceCurrencyLabel: 'Unknown currency',
            outstandingBalance: '2000.00',
            paymentSummariesByCurrency: [
              {
                currencyLabel: 'Unknown currency',
                effectiveAdvancePayments: '1000.00',
                effectiveFinalPayments: '0.00',
                totalEffectivePayments: '1000.00',
              },
            ],
            paymentLedger: [
              {
                paymentDateColombo: '2026-11-21',
                displayReference: 'Legacy Payment (ID 5)',
                paymentType: 'ADVANCE',
                paymentMethod: 'CASH',
                amount: '1000.00',
                currencyLabel: 'Unknown currency',
                recordedBy: 'Owner',
                reversalStatus: null,
                isEffective: true,
              },
            ],
          },
        };
      }
      return {};
    };

    const reqSummary = {
      session: { user: { userId: 1, role: 'OWNER', fullName: 'Owner' } },
      query: { export: 'csv', section: 'summary' },
      accepts: () => 'html',
    };
    const resSummary = createMockRes();
    await financialReportsController.getFinancialReports(reqSummary, resSummary, () => {});
    assert.equal(resSummary.statusCode, 200);
    assert.match(resSummary.headers['content-type'], /text\/csv/);
    assert.match(resSummary.body, /Unknown currency,1000\.00,500\.00,500\.00/);

    // FR-03: All 20 records exported even if page=1&pageSize=15
    const reqPayments = {
      session: { user: { userId: 1, role: 'ACCOUNTS', fullName: 'Accounts' } },
      query: { export: 'csv', section: 'payments', page: '1', pageSize: '15' },
      accepts: () => 'html',
    };
    const resPayments = createMockRes();
    await financialReportsController.getFinancialReports(reqPayments, resPayments, () => {});
    assert.equal(resPayments.statusCode, 200);
    assert.match(resPayments.body, /SBL-PAY-0020/);
    assert.match(resPayments.body, /'=FormulaProject/);

    // FR-06: Reversal Activity CSV
    const reqReversals = {
      session: { user: { userId: 1, role: 'OWNER', fullName: 'Owner' } },
      query: { export: 'csv', section: 'reversals' },
      accepts: () => 'html',
    };
    const resReversals = createMockRes();
    await financialReportsController.getFinancialReports(reqReversals, resReversals, () => {});
    assert.equal(resReversals.statusCode, 200);
    assert.match(resReversals.body, /'@BadReason/);

    // FR-05: Complete Project Financial Details CSV
    const reqProject = {
      session: { user: { userId: 1, role: 'OWNER', fullName: 'Owner' } },
      query: { export: 'csv', section: 'project', projectId: '99' },
      accepts: () => 'html',
    };
    const resProject = createMockRes();
    await financialReportsController.getFinancialReports(reqProject, resProject, () => {});
    assert.equal(resProject.statusCode, 200);
    assert.match(resProject.body, /Accepted Quotation Number,,SBL-QUO-0099/);
    assert.match(resProject.body, /Invoice Total,Unknown currency,3000\.00/);
    assert.match(resProject.body, /Outstanding Balance,Unknown currency,2000\.00/);
  });

  it('handles FinanceError(400) for invalid dates/mode and forwards unexpected errors to next(err)', async () => {
    mockDashboardFn = async () => {
      throw new FinanceError('Invalid outstanding report mode.', { statusCode: 400 });
    };

    const reqJson = {
      session: { user: { userId: 1, role: 'OWNER' } },
      query: { outstandingMode: 'BAD' },
      accepts: () => false,
    };
    const resJson = createMockRes();
    await financialReportsController.getFinancialReports(reqJson, resJson, () => {});
    assert.equal(resJson.statusCode, 400);
    assert.equal(resJson.body.error, 'Invalid outstanding report mode.');

    mockDashboardFn = async () => {
      throw new Error('Unexpected crash');
    };
    let forwarded = null;
    await financialReportsController.getFinancialReports(reqJson, createMockRes(), (err) => {
      forwarded = err;
    });
    assert.equal(forwarded.message, 'Unexpected crash');
  });

  it('renders views/financial-reports/index.ejs cleanly without mock data and escapes XSS', async () => {
    const viewPath = path.resolve(__dirname, '../../views/financial-reports/index.ejs');
    const html = await ejs.renderFile(viewPath, {
      user: { userId: 1, role: 'OWNER', fullName: 'Owner <script>alert(1)</script>' },
      csrfToken: 'csrf-123',
      activeTab: 'tab1',
      reportError: null,
      queryFilters: {
        timeframe: 'month',
        startDate: '2026-12-01',
        endDate: '2026-12-31',
        outstandingMode: 'CURRENT',
        asAtDate: '',
        search: '',
        page: 1,
        pageSize: 15,
        projectId: '',
      },
      data: {
        executiveSummary: {
          range: { timeframe: 'month', startDate: '2026-12-01', endDate: '2026-12-31' },
          currencies: [],
        },
        paymentCollection: {
          summariesByCurrency: [],
          rows: [],
          pagination: { page: 1, pageSize: 15, totalCount: 0, totalPages: 1 },
        },
        outstandingInvoices: {
          mode: 'CURRENT',
          asAtDate: null,
          summariesByCurrency: [],
          rows: [],
          pagination: { page: 1, pageSize: 15, totalCount: 0, totalPages: 1 },
        },
        invoiceLedger: {
          summariesByCurrency: [],
          rows: [],
          pagination: { page: 1, pageSize: 15, totalCount: 0, totalPages: 1 },
        },
        reversalActivity: {
          summariesByCurrency: [],
          rows: [],
          pagination: { page: 1, pageSize: 15, totalCount: 0, totalPages: 1 },
        },
        projectFinancialDetails: null,
        projects: [],
        selectedProjectId: null,
      },
    });

    assert.match(html, /Financial Reports/);
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
    assert.doesNotMatch(html, /Dialog Axiata/);
    assert.doesNotMatch(html, /Export PDF/);
    assert.doesNotMatch(html, /Export Excel/);
  });
});
