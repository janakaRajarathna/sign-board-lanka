'use strict';

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const databaseConfigPath = path.resolve(__dirname, '../../src/config/database.js');
const servicePath = path.resolve(__dirname, '../../src/services/financialReportsService.js');

const originalDbCache = require.cache[databaseConfigPath];
const originalServiceCache = require.cache[servicePath];

let mockQuery = async () => ({ rows: [] });

require.cache[databaseConfigPath] = {
  id: databaseConfigPath,
  filename: databaseConfigPath,
  loaded: true,
  exports: {
    query: async (...args) => mockQuery(...args),
    connect: async () => ({
      query: async (...args) => mockQuery(...args),
      release: () => {},
    }),
  },
};

delete require.cache[servicePath];
const financialReportsService = require('../../src/services/financialReportsService');

describe('financialReportsService - Isolated Unit Tests', () => {
  beforeEach(() => {
    mockQuery = async () => ({ rows: [] });
  });

  after(() => {
    if (originalDbCache) require.cache[databaseConfigPath] = originalDbCache;
    if (originalServiceCache) require.cache[servicePath] = originalServiceCache;
  });

  it('allows OWNER and ACCOUNTS, rejects PROJECT_MANAGER (403) and invalid user (401)', async () => {
    await assert.rejects(
      () => financialReportsService.getExecutiveSummary({ userId: null, userRole: 'OWNER' }),
      (err) => err.statusCode === 401
    );
    await assert.rejects(
      () => financialReportsService.getExecutiveSummary({ userId: 2, userRole: 'PROJECT_MANAGER' }),
      (err) => err.statusCode === 403
    );

    const ownerRes = await financialReportsService.getExecutiveSummary({
      userId: 1,
      userRole: 'OWNER',
      timeframe: 'month',
    });
    assert.deepEqual(ownerRes.currencies, []);

    const accountsRes = await financialReportsService.getExecutiveSummary({
      userId: 3,
      userRole: 'ACCOUNTS',
      timeframe: 'month',
    });
    assert.deepEqual(accountsRes.currencies, []);
  });

  it('validates dates, timeframes, report modes, and pagination inputs', async () => {
    await assert.rejects(
      () =>
        financialReportsService.getExecutiveSummary({
          userId: 1,
          userRole: 'OWNER',
          timeframe: 'custom',
          startDate: '2026-02-30',
          endDate: '2026-03-01',
        }),
      (err) => err.statusCode === 400
    );

    await assert.rejects(
      () =>
        financialReportsService.getExecutiveSummary({
          userId: 1,
          userRole: 'OWNER',
          timeframe: 'custom',
          startDate: '2026-05-10',
          endDate: '2026-05-01',
        }),
      (err) => err.statusCode === 400
    );

    await assert.rejects(
      () =>
        financialReportsService.getExecutiveSummary({
          userId: 1,
          userRole: 'OWNER',
          timeframe: 'invalid_tf',
        }),
      (err) => err.statusCode === 400
    );

    await assert.rejects(
      () =>
        financialReportsService.getOutstandingInvoiceReport({
          userId: 1,
          userRole: 'OWNER',
          mode: 'INVALID_MODE',
        }),
      (err) => err.statusCode === 400
    );

    await assert.rejects(
      () =>
        financialReportsService.getOutstandingInvoiceReport({
          userId: 1,
          userRole: 'OWNER',
          mode: 'HISTORICAL',
          asAtDate: 'not-a-date',
        }),
      (err) => err.statusCode === 400
    );

    await assert.rejects(
      () =>
        financialReportsService.getPaymentCollectionReport({
          userId: 1,
          userRole: 'OWNER',
          page: '0',
        }),
      (err) => err.statusCode === 400
    );

    await assert.rejects(
      () =>
        financialReportsService.getPaymentCollectionReport({
          userId: 1,
          userRole: 'OWNER',
          pageSize: 'abc',
        }),
      (err) => err.statusCode === 400
    );
  });

  it('handles empty result sets cleanly', async () => {
    const res = await financialReportsService.getFinancialReportsDashboard({
      userId: 1,
      userRole: 'OWNER',
      timeframe: 'month',
    });
    assert.deepEqual(res.executiveSummary.currencies, []);
    assert.deepEqual(res.paymentCollection.rows, []);
    assert.deepEqual(res.outstandingInvoices.rows, []);
    assert.deepEqual(res.invoiceLedger.rows, []);
    assert.equal(res.projectFinancialDetails, null);
  });

  it('groups Executive Summary by multiple currencies and preserves NULL currency as Unknown currency', async () => {
    mockQuery = async (sql) => {
      if (sql.includes('FROM public.invoices inv')) {
        return {
          rows: [
            { invoice_id: '1', project_id: '10', currency_code: 'LKR', total_amount: '1000.50', effective_paid_amount: '400.25' },
            { invoice_id: '2', project_id: '11', currency_code: 'USD', total_amount: '500.00', effective_paid_amount: '100.00' },
            { invoice_id: '3', project_id: '12', currency_code: null, total_amount: '250.00', effective_paid_amount: '0.00' },
          ],
        };
      }
      if (sql.includes('FROM public.payments p')) {
        return {
          rows: [
            { payment_id: '1', payment_type: 'ADVANCE', amount: '400.25', currency_code: 'LKR' },
            { payment_id: '2', payment_type: 'FINAL', amount: '100.00', currency_code: 'USD' },
            { payment_id: '3', payment_type: 'ADVANCE', amount: '50.00', currency_code: null },
          ],
        };
      }
      return { rows: [] };
    };

    const summary = await financialReportsService.getExecutiveSummary({
      userId: 1,
      userRole: 'OWNER',
      timeframe: 'custom',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });

    assert.equal(summary.currencies.length, 3);
    const lkr = summary.currencies.find((c) => c.currencyCode === 'LKR');
    const usd = summary.currencies.find((c) => c.currencyCode === 'USD');
    const unk = summary.currencies.find((c) => c.currencyCode === null);

    assert.equal(lkr.totalInvoiced, '1000.50');
    assert.equal(lkr.totalCollected, '400.25');
    assert.equal(lkr.totalOutstanding, '600.25');
    assert.equal(lkr.advanceCollections, '400.25');
    assert.equal(lkr.finalCollections, '0.00');

    assert.equal(usd.totalInvoiced, '500.00');
    assert.equal(usd.totalCollected, '100.00');
    assert.equal(usd.totalOutstanding, '400.00');

    assert.equal(unk.currencyLabel, 'Unknown currency');
    assert.equal(unk.totalInvoiced, '250.00');
    assert.equal(unk.totalCollected, '50.00');
  });

  it('attributes approved reversals to original payment period and keeps pending/rejected reversals effective', async () => {
    mockQuery = async (sql) => {
      if (sql.includes('SELECT p.payment_type')) {
        return {
          rows: [
            { payment_type: 'ADVANCE', payment_method: 'CASH', amount: '1000.00', currency_code: 'LKR', reversal_status: 'APPROVED' },
            { payment_type: 'ADVANCE', payment_method: 'CASH', amount: '500.00', currency_code: 'LKR', reversal_status: 'PENDING' },
            { payment_type: 'FINAL', payment_method: 'BANK_TRANSFER', amount: '750.00', currency_code: 'LKR', reversal_status: 'REJECTED' },
            { payment_type: 'FINAL', payment_method: 'CHEQUE', amount: '250.00', currency_code: null, reversal_status: null },
          ],
        };
      }
      if (sql.includes('SELECT p.payment_id')) {
        return {
          rows: [
            {
              payment_id: '10',
              project_id: '1',
              invoice_id: null,
              payment_number: null,
              payment_type: 'ADVANCE',
              payment_method: 'CASH',
              amount: '1000.00',
              currency_code: 'LKR',
              payment_date: '2026-11-05T06:00:00Z',
              reference_number: 'LEG-001',
              project_code: 'PRJ-1',
              project_name: 'Sign A',
              customer_name: 'Client A',
              received_by_name: 'Accounts User',
              reversal_status: 'APPROVED',
            },
          ],
        };
      }
      return { rows: [] };
    };

    const report = await financialReportsService.getPaymentCollectionReport({
      userId: 3,
      userRole: 'ACCOUNTS',
      timeframe: 'custom',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      search: 'Sign',
      page: 1,
      pageSize: 10,
    });

    const lkrSummary = report.summariesByCurrency.find((s) => s.currencyCode === 'LKR');
    assert.equal(lkrSummary.totalCollected, '1250.00');
    assert.equal(lkrSummary.advanceCollected, '500.00');
    assert.equal(lkrSummary.finalCollected, '750.00');
    assert.equal(lkrSummary.effectiveTransactionCount, 2);
    assert.equal(lkrSummary.reversedTransactionCount, 1);

    const unkSummary = report.summariesByCurrency.find((s) => s.currencyCode === null);
    assert.equal(unkSummary.currencyLabel, 'Unknown currency');
    assert.equal(unkSummary.totalCollected, '250.00');

    assert.equal(report.rows[0].isEffective, false);
    assert.equal(report.rows[0].legacyReference, 'Legacy Payment (ID 10)');
  });

  it('uses Colombo next-day cutoff for historical outstanding and includes fully paid invoices', async () => {
    const capturedQueries = [];
    mockQuery = async (sql, params) => {
      capturedQueries.push({ sql, params });
      if (sql.includes('LIMIT $')) {
        return {
          rows: [
            {
              invoice_id: '101',
              project_id: '201',
              invoice_number: 'SBL-INV-0001',
              invoice_date: '2026-11-10',
              invoice_status: 'ISSUED',
              currency_code: 'LKR',
              total_amount: '1500.00',
              project_code: 'PRJ-201',
              project_name: 'Fully Paid Project',
              customer_name: 'Customer X',
              effective_paid_amount: '1500.00',
            },
          ],
        };
      }
      return {
        rows: [
          {
            invoice_id: '101',
            project_id: '201',
            invoice_number: 'SBL-INV-0001',
            invoice_date: '2026-11-10',
            invoice_status: 'ISSUED',
            currency_code: 'LKR',
            total_amount: '1500.00',
            project_code: 'PRJ-201',
            project_name: 'Fully Paid Project',
            customer_name: 'Customer X',
            effective_paid_amount: '1500.00',
          },
        ],
      };
    };

    const res = await financialReportsService.getOutstandingInvoiceReport({
      userId: 1,
      userRole: 'OWNER',
      mode: 'HISTORICAL',
      asAtDate: '2026-11-15',
      search: 'PRJ-201',
      page: 1,
      pageSize: 15,
    });

    assert.equal(res.mode, 'HISTORICAL');
    assert.equal(res.asAtDate, '2026-11-15');
    assert.equal(res.rows.length, 1);
    assert.equal(res.rows[0].outstandingAmount, '0.00');
    assert.equal(res.rows[0].paymentStatus, 'PAID');
    assert.equal(res.summariesByCurrency[0].paidCount, 1);

    const hasCutoffSql = capturedQueries.some(
      (q) =>
        q.sql.includes("AT TIME ZONE 'Asia/Colombo'") &&
        q.sql.includes('pr.reviewed_at <') &&
        q.params.includes('2026-11-15')
    );
    assert.equal(hasCutoffSql, true);
  });

  it('computes current outstanding and project financial details including legacy NULL invoice_id payments', async () => {
    mockQuery = async (sql) => {
      if (sql.includes('FROM public.projects pr') && sql.includes('WHERE pr.project_id = $1')) {
        return {
          rows: [
            {
              project_id: '55',
              project_code: 'PRJ-055',
              project_name: 'Legacy Signage',
              project_status: 'ACTIVE',
              customer_name: 'Legacy Corp',
              quotation_id: null,
              quotation_number: null,
              quotation_total: null,
              quotation_currency: null,
              invoice_id: '77',
              invoice_number: 'SBL-INV-TEST-002',
              invoice_date: '2026-10-01',
              invoice_status: null,
              invoice_total: '5000.00',
              invoice_currency: null,
            },
          ],
        };
      }
      if (sql.includes('FROM public.payments p') && sql.includes('WHERE p.project_id = $1')) {
        return {
          rows: [
            {
              payment_id: '1',
              invoice_id: null,
              payment_number: null,
              payment_type: 'ADVANCE',
              payment_method: 'CASH',
              amount: '1500.00',
              currency_code: null,
              payment_date: '2026-10-02T05:00:00Z',
              reference_number: null,
              received_by_name: 'Owner',
              reversal_status: null,
            },
            {
              payment_id: '2',
              invoice_id: '77',
              payment_number: 'SBL-PAY-0001',
              payment_type: 'FINAL',
              payment_method: 'BANK_TRANSFER',
              amount: '1000.00',
              currency_code: null,
              payment_date: '2026-10-05T05:00:00Z',
              reference_number: null,
              received_by_name: 'Accounts',
              reversal_status: 'PENDING',
            },
          ],
        };
      }
      return { rows: [] };
    };

    const details = await financialReportsService.getProjectFinancialDetails({
      userId: 1,
      userRole: 'OWNER',
      projectId: '55',
    });

    assert.equal(details.acceptedQuotationAmount, null);
    assert.equal(details.invoiceAmount, '5000.00');
    assert.equal(details.invoiceCurrencyLabel, 'Unknown currency');
    assert.equal(details.outstandingBalance, '2500.00');
    assert.equal(details.paymentSummariesByCurrency[0].effectiveAdvancePayments, '1500.00');
    assert.equal(details.paymentSummariesByCurrency[0].effectiveFinalPayments, '1000.00');
    assert.equal(details.paymentSummariesByCurrency[0].totalEffectivePayments, '2500.00');
    assert.equal(details.paymentLedger.length, 2);
  });

  it('maps database errors to FinanceError(500)', async () => {
    mockQuery = async () => {
      throw new Error('connection refused');
    };

    await assert.rejects(
      () =>
        financialReportsService.getExecutiveSummary({
          userId: 1,
          userRole: 'OWNER',
          timeframe: 'month',
        }),
      (err) => err.name === 'FinanceError' && err.statusCode === 500
    );
  });

  describe('FR-01 & FR-02 — Strict Same-Currency Matching (including NULL/Unknown)', () => {
    async function runProjectScenario(invoiceCurrency, paymentRows) {
      mockQuery = async (sql) => {
        if (sql.includes('FROM public.projects pr') && sql.includes('WHERE pr.project_id = $1')) {
          return {
            rows: [
              {
                project_id: '10',
                project_code: 'PRJ-10',
                project_name: 'Currency Test',
                project_status: 'ACTIVE',
                customer_name: 'Test Client',
                quotation_id: null,
                quotation_number: null,
                quotation_total: null,
                quotation_currency: null,
                invoice_id: '20',
                invoice_number: 'SBL-INV-0020',
                invoice_date: '2026-11-01',
                invoice_status: 'ISSUED',
                invoice_total: '1000.00',
                invoice_currency: invoiceCurrency,
              },
            ],
          };
        }
        if (sql.includes('FROM public.payments p') && sql.includes('WHERE p.project_id = $1')) {
          return { rows: paymentRows };
        }
        return { rows: [] };
      };
      return financialReportsService.getProjectFinancialDetails({
        userId: 1,
        userRole: 'OWNER',
        projectId: '10',
      });
    }

    it('1. NULL invoice currency + NULL payment currency deducts payment', async () => {
      const res = await runProjectScenario(null, [
        {
          payment_id: '1',
          invoice_id: null,
          payment_number: null,
          payment_type: 'ADVANCE',
          payment_method: 'CASH',
          amount: '300.00',
          currency_code: null,
          payment_date: '2026-11-02T05:00:00Z',
          reference_number: null,
          received_by_name: 'Owner',
          reversal_status: null,
        },
      ]);
      assert.equal(res.effectivePaidForInvoice, '300.00');
      assert.equal(res.outstandingBalance, '700.00');
    });

    it('2. NULL invoice currency + LKR payment does NOT deduct LKR from Unknown currency invoice', async () => {
      const res = await runProjectScenario(null, [
        {
          payment_id: '2',
          invoice_id: '20',
          payment_number: 'SBL-PAY-0002',
          payment_type: 'ADVANCE',
          payment_method: 'CASH',
          amount: '400.00',
          currency_code: 'LKR',
          payment_date: '2026-11-02T05:00:00Z',
          reference_number: null,
          received_by_name: 'Owner',
          reversal_status: null,
        },
      ]);
      assert.equal(res.effectivePaidForInvoice, '0.00');
      assert.equal(res.outstandingBalance, '1000.00');
    });

    it('3. LKR invoice + USD payment does NOT deduct USD from LKR invoice', async () => {
      const res = await runProjectScenario('LKR', [
        {
          payment_id: '3',
          invoice_id: '20',
          payment_number: 'SBL-PAY-0003',
          payment_type: 'FINAL',
          payment_method: 'BANK_TRANSFER',
          amount: '500.00',
          currency_code: 'USD',
          payment_date: '2026-11-02T05:00:00Z',
          reference_number: null,
          received_by_name: 'Owner',
          reversal_status: null,
        },
      ]);
      assert.equal(res.effectivePaidForInvoice, '0.00');
      assert.equal(res.outstandingBalance, '1000.00');
    });

    it('4. LKR invoice + NULL payment does NOT deduct Unknown currency from LKR invoice', async () => {
      const res = await runProjectScenario('LKR', [
        {
          payment_id: '4',
          invoice_id: null,
          payment_number: null,
          payment_type: 'ADVANCE',
          payment_method: 'CASH',
          amount: '250.00',
          currency_code: null,
          payment_date: '2026-11-02T05:00:00Z',
          reference_number: null,
          received_by_name: 'Owner',
          reversal_status: null,
        },
      ]);
      assert.equal(res.effectivePaidForInvoice, '0.00');
      assert.equal(res.outstandingBalance, '1000.00');
    });

    it('5. LKR invoice + LKR project-level payment (invoice_id IS NULL) deducts payment', async () => {
      const res = await runProjectScenario('LKR', [
        {
          payment_id: '5',
          invoice_id: null,
          payment_number: 'SBL-PAY-0005',
          payment_type: 'ADVANCE',
          payment_method: 'BANK_TRANSFER',
          amount: '350.00',
          currency_code: 'LKR',
          payment_date: '2026-11-02T05:00:00Z',
          reference_number: null,
          received_by_name: 'Accounts',
          reversal_status: null,
        },
      ]);
      assert.equal(res.effectivePaidForInvoice, '350.00');
      assert.equal(res.outstandingBalance, '650.00');
    });

    it('6. Multiple payment currencies in same project only apply matching currency to invoice balance', async () => {
      const res = await runProjectScenario('LKR', [
        {
          payment_id: '6',
          invoice_id: null,
          payment_number: 'SBL-PAY-0006',
          payment_type: 'ADVANCE',
          payment_method: 'CASH',
          amount: '200.00',
          currency_code: 'LKR',
          payment_date: '2026-11-02T05:00:00Z',
          reference_number: null,
          received_by_name: 'Accounts',
          reversal_status: null,
        },
        {
          payment_id: '7',
          invoice_id: '20',
          payment_number: 'SBL-PAY-0007',
          payment_type: 'FINAL',
          payment_method: 'BANK_TRANSFER',
          amount: '600.00',
          currency_code: 'USD',
          payment_date: '2026-11-03T05:00:00Z',
          reference_number: null,
          received_by_name: 'Accounts',
          reversal_status: null,
        },
        {
          payment_id: '8',
          invoice_id: null,
          payment_number: null,
          payment_type: 'ADVANCE',
          payment_method: 'CASH',
          amount: '150.00',
          currency_code: null,
          payment_date: '2026-11-04T05:00:00Z',
          reference_number: null,
          received_by_name: 'Accounts',
          reversal_status: null,
        },
      ]);
      assert.equal(res.effectivePaidForInvoice, '200.00');
      assert.equal(res.outstandingBalance, '800.00');
      assert.equal(res.paymentSummariesByCurrency.length, 3);
    });

    it('enforces NULL-safe currency equality (IS NOT DISTINCT FROM) in Executive Summary and Outstanding Reports', async () => {
      const sqlStatements = [];
      mockQuery = async (sql) => {
        sqlStatements.push(sql);
        return { rows: [] };
      };

      await financialReportsService.getExecutiveSummary({
        userId: 1,
        userRole: 'OWNER',
        timeframe: 'month',
      });
      await financialReportsService.getOutstandingInvoiceReport({
        userId: 1,
        userRole: 'OWNER',
        mode: 'CURRENT',
        timeframe: 'month',
      });
      await financialReportsService.getOutstandingInvoiceReport({
        userId: 1,
        userRole: 'OWNER',
        mode: 'HISTORICAL',
        asAtDate: '2026-11-15',
      });

      const matchingQueries = sqlStatements.filter((s) =>
        s.includes('p.currency_code IS NOT DISTINCT FROM inv.currency_code')
      );
      assert.ok(matchingQueries.length >= 3);
    });
  });

  describe('FR-04 — CSV Formula Injection Protection', () => {
    it('neutralizes formula prefixes (=, +, -, @) with optional leading whitespace/control chars while keeping numbers', () => {
      const { escapeCsvCell, buildCsvContent } = financialReportsService;

      assert.equal(escapeCsvCell('=CMD("calc")'), `"'=CMD(""calc"")"`);
      assert.equal(escapeCsvCell('  +1+1'), "'  +1+1");
      assert.equal(escapeCsvCell('\t-evil'), "'\t-evil");
      assert.equal(escapeCsvCell('\x01@SUM(A1:A2)'), "'\x01@SUM(A1:A2)");
      assert.equal(escapeCsvCell('Normal Client, "Quoted"\nLine2'), '"Normal Client, ""Quoted""\nLine2"');

      // Legitimate numeric values including negative numbers must NOT be corrupted
      assert.equal(escapeCsvCell('1250.50'), '1250.50');
      assert.equal(escapeCsvCell('-250.00'), '-250.00');
      assert.equal(escapeCsvCell(-42), '-42');

      const csv = buildCsvContent(
        ['Customer', 'Project', 'Ref', 'Reason', 'Amount'],
        [['=HYPERLINK("http://x")', '+Proj', '-Ref', '@Reason', '-100.00']]
      );
      assert.match(csv, /'=HYPERLINK/);
      assert.match(csv, /'\+Proj/);
      assert.match(csv, /'-Ref/);
      assert.match(csv, /'@Reason/);
      assert.match(csv, /,-100\.00\r\n$/);
    });
  });

  describe('FR-06 — Reversal Activity Report (Approval-Date Based)', () => {
    it('queries approved reversals by reviewed_at in Asia/Colombo and excludes pending/rejected', async () => {
      const captured = [];
      mockQuery = async (sql, params) => {
        captured.push({ sql, params });
        if (sql.includes('SELECT p.amount')) {
          return {
            rows: [
              { amount: '400.00', currency_code: 'LKR' },
              { amount: '100.00', currency_code: null },
            ],
          };
        }
        if (sql.includes('SELECT rev.reversal_id')) {
          return {
            rows: [
              {
                reversal_id: '91',
                payment_id: '15',
                project_id: '3',
                reason: 'Duplicate entry',
                requested_at: '2026-11-10T04:00:00Z',
                reviewed_at: '2026-11-12T10:00:00Z',
                review_notes: 'Confirmed by owner',
                payment_number: 'SBL-PAY-0015',
                reference_number: null,
                payment_date: '2026-11-01T06:00:00Z',
                payment_type: 'ADVANCE',
                payment_method: 'CASH',
                amount: '400.00',
                currency_code: 'LKR',
                project_code: 'PRJ-003',
                project_name: 'Neon Sign',
                customer_name: 'Client Z',
                requested_by_name: 'Accounts',
                reviewed_by_name: 'Owner',
              },
            ],
          };
        }
        return { rows: [] };
      };

      const res = await financialReportsService.getReversalActivityReport({
        userId: 1,
        userRole: 'OWNER',
        timeframe: 'custom',
        startDate: '2026-11-10',
        endDate: '2026-11-15',
        search: 'Neon',
        page: 1,
        pageSize: 15,
      });

      assert.equal(res.summariesByCurrency.length, 2);
      assert.equal(res.summariesByCurrency[0].totalReversedAmount, '400.00');
      assert.equal(res.summariesByCurrency[1].currencyLabel, 'Unknown currency');
      assert.equal(res.rows.length, 1);
      assert.equal(res.rows[0].approvalDateColombo, '2026-11-12');
      assert.equal(res.rows[0].paymentDateColombo, '2026-11-01');
      assert.equal(res.rows[0].reason, 'Duplicate entry');

      const hasApprovalBoundary = captured.some(
        (q) =>
          q.sql.includes("rev.reversal_status = 'APPROVED'") &&
          q.sql.includes("rev.reviewed_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Colombo')") &&
          q.sql.includes("rev.reviewed_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Colombo')")
      );
      assert.equal(hasApprovalBoundary, true);
    });
  });

  describe('Project CSV Export 50,000-row Limit', () => {
    function makePaymentRows(count) {
      const rows = new Array(count);
      for (let i = 0; i < count; i += 1) {
        rows[i] = {
          payment_id: String(i + 1),
          invoice_id: '20',
          payment_number: `SBL-PAY-${i + 1}`,
          payment_type: 'ADVANCE',
          payment_method: 'CASH',
          amount: '10.00',
          currency_code: 'LKR',
          payment_date: '2026-11-01T06:00:00Z',
          reference_number: null,
          received_by_name: 'Owner',
          reversal_status: null,
        };
      }
      return rows;
    }

    function makeHeaderRow() {
      return {
        project_id: '10',
        project_code: 'PRJ-10',
        project_name: 'Limit Test',
        project_status: 'ACTIVE',
        customer_name: 'Test Client',
        quotation_id: null,
        quotation_number: null,
        quotation_total: null,
        quotation_currency: null,
        invoice_id: '20',
        invoice_number: 'SBL-INV-0020',
        invoice_date: '2026-11-01',
        invoice_status: 'ISSUED',
        invoice_total: '1000000.00',
        invoice_currency: 'LKR',
      };
    }

    it('succeeds when Project CSV export payment ledger contains exactly 50,000 rows', async () => {
      const captured = [];
      mockQuery = async (sql, params) => {
        captured.push({ sql, params });
        if (sql.includes('FROM public.projects pr') && sql.includes('WHERE pr.project_id = $1')) {
          return { rows: [makeHeaderRow()] };
        }
        if (sql.includes('FROM public.payments p') && sql.includes('WHERE p.project_id = $1')) {
          return { rows: makePaymentRows(50000) };
        }
        return { rows: [] };
      };

      const res = await financialReportsService.getFinancialReportExportData({
        userId: 1,
        userRole: 'OWNER',
        section: 'project',
        projectId: '10',
      });

      assert.equal(res.projectFinancialDetails.paymentLedger.length, 50000);
      const payQuery = captured.find((q) => q.sql.includes('FROM public.payments p'));
      assert.ok(payQuery.sql.includes('LIMIT $2'));
      assert.deepEqual(payQuery.params, [10, 50001]);
    });

    it('rejects with FinanceError(400) when Project CSV export payment ledger contains 50,001 rows', async () => {
      mockQuery = async (sql) => {
        if (sql.includes('FROM public.projects pr') && sql.includes('WHERE pr.project_id = $1')) {
          return { rows: [makeHeaderRow()] };
        }
        if (sql.includes('FROM public.payments p') && sql.includes('WHERE p.project_id = $1')) {
          return { rows: makePaymentRows(50001) };
        }
        return { rows: [] };
      };

      await assert.rejects(
        () =>
          financialReportsService.getFinancialReportExportData({
            userId: 1,
            userRole: 'OWNER',
            section: 'project',
            projectId: '10',
          }),
        (err) => err.name === 'FinanceError' && err.statusCode === 400 && /50000/.test(err.message)
      );
    });

    it('does not apply the CSV-only row limit to normal getProjectFinancialDetails page queries', async () => {
      const captured = [];
      mockQuery = async (sql, params) => {
        captured.push({ sql, params });
        if (sql.includes('FROM public.projects pr') && sql.includes('WHERE pr.project_id = $1')) {
          return { rows: [makeHeaderRow()] };
        }
        if (sql.includes('FROM public.payments p') && sql.includes('WHERE p.project_id = $1')) {
          return { rows: makePaymentRows(50001) };
        }
        return { rows: [] };
      };

      const res = await financialReportsService.getProjectFinancialDetails({
        userId: 1,
        userRole: 'OWNER',
        projectId: '10',
      });

      assert.equal(res.paymentLedger.length, 50001);
      const payQuery = captured.find((q) => q.sql.includes('FROM public.payments p'));
      assert.equal(payQuery.sql.includes('LIMIT $2'), false);
      assert.deepEqual(payQuery.params, [10]);
    });
  });
});
