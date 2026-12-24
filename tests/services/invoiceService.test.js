'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const dbPath = path.resolve(__dirname, '../../src/config/database.js');
let mockQuery = async () => ({ rows: [] });
let mockClientQuery = async () => ({ rows: [] });
let mockClientReleased = false;

require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: async (...args) => mockQuery(...args),
    connect: async () => {
      mockClientReleased = false;
      return {
        query: async (...args) => mockClientQuery(...args),
        release: () => {
          mockClientReleased = true;
        },
      };
    },
  },
};

const invoiceService = require('../../src/services/invoiceService');
const { FinanceError } = require('../../src/services/financeFoundationService');

describe('invoiceService', () => {
  let executed;

  beforeEach(() => {
    executed = [];
    mockClientReleased = false;
    mockQuery = async (sql, params) => {
      executed.push({ target: 'pool', sql, params });
      return { rows: [] };
    };
    mockClientQuery = async (sql, params) => {
      executed.push({ target: 'client', sql, params });
      return { rows: [] };
    };
  });

  function setupMock({
    projectStatus = 'ACTIVE',
    acceptedQuotation = {
      quotation_id: 20,
      project_id: 11,
      quotation_status: 'ACCEPTED',
      currency_code: 'LKR',
      tax_enabled: true,
      tax_name: 'VAT',
      tax_rate: '18.0000',
      subtotal: '100000.00',
      tax_amount: '18000.00',
      total_amount: '118000.00',
    },
    installations = [
      { installation_id: 1, installation_status: 'COMPLETED', verified_by: 1, verified_at: '2026-12-15T10:00:00Z' },
      { installation_id: 2, installation_status: 'CANCELLED', verified_by: null, verified_at: null },
    ],
    existingInvoice = null,
    financeSettingsCurrency = null,
    effectivePaidTotal = '30000.00',
    allocatedNumber = 'SBL-INV-0001',
    insertError = null,
    auditError = null,
  } = {}) {
    mockClientQuery = async (sql, params) => {
      executed.push({ target: 'client', sql, params });

      if (sql.includes('FROM public.projects') && sql.includes('FOR UPDATE')) {
        return projectStatus ? { rows: [{ project_id: 11, project_status: projectStatus }] } : { rows: [] };
      }
      if (sql.includes('FROM public.quotations') && sql.includes('ACCEPTED')) {
        return { rows: acceptedQuotation ? [acceptedQuotation] : [] };
      }
      if (sql.includes('FROM public.installations') && sql.includes('FOR UPDATE')) {
        return { rows: installations };
      }
      if (sql.includes('FROM public.invoices') && sql.includes('FOR UPDATE')) {
        return { rows: existingInvoice ? [existingInvoice] : [] };
      }
      if (sql.includes('FROM public.finance_settings')) {
        return { rows: financeSettingsCurrency ? [{ currency_code: financeSettingsCurrency }] : [] };
      }
      if (sql.includes('get_project_effective_paid_total')) {
        return { rows: [{ effective_paid_total: effectivePaidTotal }] };
      }
      if (sql.includes('next_finance_document_number')) {
        return { rows: [{ document_number: allocatedNumber }] };
      }
      if (sql.includes('INSERT INTO public.invoices')) {
        if (insertError) {
          throw insertError;
        }
        const totalNum = Number(params[7]);
        const paidNum = Number(effectivePaidTotal || 0);
        const balStr = (totalNum - paidNum).toFixed(2);
        return {
          rows: [
            {
              invoice_id: 301,
              project_id: params[0],
              quotation_id: params[1],
              invoice_number: params[2],
              invoice_date: params[3],
              subtotal: params[4],
              tax_rate: params[5],
              tax_amount: params[6],
              total_amount: params[7],
              advance_paid: effectivePaidTotal || '0.00',
              balance_amount: balStr,
              issued_by: params[8],
              currency_code: params[9],
              tax_enabled: params[10],
              tax_name: params[11],
              issued_at: '2026-12-16T12:00:00Z',
              invoice_status: 'ISSUED',
              created_at: '2026-12-16T12:00:00Z',
            },
          ],
        };
      }
      if (sql.includes('INSERT INTO public.finance_audit_history')) {
        if (auditError) {
          throw auditError;
        }
        return { rows: [{ audit_id: 601 }] };
      }
      if (sql.includes('capture_document_branding_snapshot')) {
        return { rows: [{ snapshot_id: '701' }] };
      }
      return { rows: [] };
    };
  }

  it('allows OWNER and ACCOUNTS to create final invoice, excluding CANCELLED installations, preserving quotation amounts, and recording audit', async () => {
    for (const [userId, userRole] of [[1, 'OWNER'], [3, 'ACCOUNTS']]) {
      executed = [];
      setupMock();

      const res = await invoiceService.createFinalInvoice({
        userId,
        userRole,
        projectId: 11,
      });

      assert.strictEqual(res.invoiceId, 301);
      assert.strictEqual(res.invoiceNumber, 'SBL-INV-0001');
      assert.strictEqual(res.projectId, 11);
      assert.strictEqual(res.quotationId, 20);
      assert.strictEqual(res.invoiceStatus, 'ISSUED');
      assert.strictEqual(res.currencyCode, 'LKR');
      assert.strictEqual(res.subtotal, '100000.00');
      assert.strictEqual(res.taxAmount, '18000.00');
      assert.strictEqual(res.totalAmount, '118000.00');
      assert.strictEqual(res.amountPaid, '30000.00');
      assert.strictEqual(res.balanceAmount, '88000.00');
      assert.strictEqual(res.issuedBy, userId);

      const lockOrder = executed
        .filter((q) => q.sql.includes('FOR UPDATE'))
        .map((q) => {
          if (q.sql.includes('FROM public.projects')) return 'projects';
          if (q.sql.includes('FROM public.quotations')) return 'quotations';
          if (q.sql.includes('FROM public.installations')) return 'installations';
          if (q.sql.includes('FROM public.invoices')) return 'invoices';
          return 'other';
        });
      assert.deepStrictEqual(lockOrder, ['projects', 'quotations', 'installations', 'invoices']);

      const docCall = executed.find((q) => q.sql.includes('next_finance_document_number'));
      assert.strictEqual(docCall.params[0], 'INVOICE');

      const insertCall = executed.find((q) => q.sql.includes('INSERT INTO public.invoices'));
      const insertCols = insertCall.sql.split('VALUES')[0];
      assert.ok(!insertCols.includes('invoice_id'));
      assert.ok(!insertCols.includes('advance_paid'));
      assert.ok(!insertCols.includes('balance_amount'));
      assert.ok(!insertCols.includes('issued_at'));
      assert.ok(!insertCols.includes('invoice_status'));

      assert.ok(!executed.some((q) => q.sql.includes('reconcile_invoice_payment_totals')));
      assert.ok(!executed.some((q) => q.sql.includes('UPDATE public.payments')));
      assert.ok(!executed.some((q) => q.sql.includes('DELETE FROM public.payments')));

      const auditCall = executed.find((q) => q.sql.includes('INSERT INTO public.finance_audit_history'));
      assert.ok(auditCall);
      assert.strictEqual(auditCall.params[0], 'INVOICE');
      assert.strictEqual(auditCall.params[1], '301');
      assert.strictEqual(auditCall.params[2], 'CREATE');

      assert.ok(executed.some((q) => q.sql === 'COMMIT'));
      assert.strictEqual(mockClientReleased, true);
    }
  });

  it('denies PROJECT_MANAGER and invalid/missing authenticated users', async () => {
    await assert.rejects(
      () => invoiceService.createFinalInvoice({ userId: 2, userRole: 'PROJECT_MANAGER', projectId: 11 }),
      (err) => err instanceof FinanceError && err.statusCode === 403
    );

    await assert.rejects(
      () => invoiceService.createFinalInvoice({ userId: 0, userRole: 'OWNER', projectId: 11 }),
      (err) => err instanceof FinanceError && err.statusCode === 401
    );

    await assert.rejects(
      () => invoiceService.createFinalInvoice({ userId: 1, userRole: 'OWNER', projectId: 'bad' }),
      (err) => err instanceof FinanceError && err.statusCode === 400 && Boolean(err.fieldErrors.projectId)
    );
  });

  it('rejects missing project, inactive project, missing ACCEPTED quotation, and existing invoice without allocating invoice number', async () => {
    setupMock({ projectStatus: null });
    await assert.rejects(
      () => invoiceService.createFinalInvoice({ userId: 1, userRole: 'OWNER', projectId: 11 }),
      (err) => err instanceof FinanceError && err.statusCode === 404
    );
    assert.ok(!executed.some((q) => q.sql.includes('next_finance_document_number')));

    executed = [];
    setupMock({ projectStatus: 'COMPLETED' });
    await assert.rejects(
      () => invoiceService.createFinalInvoice({ userId: 1, userRole: 'OWNER', projectId: 11 }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );
    assert.ok(!executed.some((q) => q.sql.includes('next_finance_document_number')));

    executed = [];
    setupMock({ acceptedQuotation: null });
    await assert.rejects(
      () => invoiceService.createFinalInvoice({ userId: 1, userRole: 'OWNER', projectId: 11 }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );
    assert.ok(!executed.some((q) => q.sql.includes('next_finance_document_number')));

    executed = [];
    setupMock({ existingInvoice: { invoice_id: 90, invoice_number: 'SBL-INV-0090' } });
    await assert.rejects(
      () => invoiceService.createFinalInvoice({ userId: 1, userRole: 'OWNER', projectId: 11 }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );
    assert.ok(!executed.some((q) => q.sql.includes('next_finance_document_number')));
  });

  it('enforces installation eligibility: blocks no visits, all CANCELLED, INCOMPLETE, and unverified COMPLETED visits', async () => {
    const invalidInstallationSets = [
      [],
      [{ installation_id: 1, installation_status: 'CANCELLED', verified_by: null, verified_at: null }],
      [
        { installation_id: 1, installation_status: 'COMPLETED', verified_by: 1, verified_at: '2026-12-15T10:00:00Z' },
        { installation_id: 2, installation_status: 'INCOMPLETE', verified_by: null, verified_at: null },
      ],
      [
        { installation_id: 1, installation_status: 'COMPLETED', verified_by: 1, verified_at: '2026-12-15T10:00:00Z' },
        { installation_id: 2, installation_status: 'COMPLETED', verified_by: null, verified_at: null },
      ],
    ];

    for (const installations of invalidInstallationSets) {
      executed = [];
      setupMock({ installations });
      await assert.rejects(
        () => invoiceService.createFinalInvoice({ userId: 1, userRole: 'OWNER', projectId: 11 }),
        (err) => err instanceof FinanceError && err.statusCode === 409
      );
      assert.ok(!executed.some((q) => q.sql.includes('next_finance_document_number')));
      assert.ok(!executed.some((q) => q.sql.includes('INSERT INTO public.invoices')));
    }
  });

  it('accepts valid tax-disabled quotation (tax_enabled=false, tax_name=null, tax_rate=null) and preserves quotation snapshot without recalculation', async () => {
    setupMock({
      acceptedQuotation: {
        quotation_id: 20,
        project_id: 11,
        quotation_status: 'ACCEPTED',
        currency_code: 'USD',
        tax_enabled: false,
        tax_name: null,
        tax_rate: null,
        subtotal: '50000.00',
        tax_amount: '0.00',
        total_amount: '50000.00',
      },
      effectivePaidTotal: '0.00',
    });

    const ok = await invoiceService.createFinalInvoice({ userId: 1, userRole: 'OWNER', projectId: 11 });
    assert.strictEqual(ok.currencyCode, 'USD');
    assert.strictEqual(ok.taxEnabled, false);
    assert.strictEqual(ok.taxName, null);
    assert.strictEqual(ok.taxRate, 0);
    assert.strictEqual(ok.subtotal, '50000.00');
    assert.strictEqual(ok.taxAmount, '0.00');
    assert.strictEqual(ok.totalAmount, '50000.00');
    assert.ok(!executed.some((q) => q.sql.includes('FROM public.finance_settings')));
  });

  it('rejects NULL tax_enabled, NULL tax_name when tax enabled, NULL tax_rate when tax enabled, NULL currency_code, and inconsistent totals before allocating INVOICE number', async () => {
    const invalidQuotations = [
      // 1. NULL tax_enabled
      {
        quotation_id: 20,
        project_id: 11,
        quotation_status: 'ACCEPTED',
        currency_code: 'LKR',
        tax_enabled: null,
        tax_name: null,
        tax_rate: null,
        subtotal: '50000.00',
        tax_amount: '0.00',
        total_amount: '50000.00',
      },
      // 2. NULL tax_name when tax_enabled = true
      {
        quotation_id: 20,
        project_id: 11,
        quotation_status: 'ACCEPTED',
        currency_code: 'LKR',
        tax_enabled: true,
        tax_name: null,
        tax_rate: '18.0000',
        subtotal: '50000.00',
        tax_amount: '9000.00',
        total_amount: '59000.00',
      },
      // 3. NULL tax_rate when tax_enabled = true
      {
        quotation_id: 20,
        project_id: 11,
        quotation_status: 'ACCEPTED',
        currency_code: 'LKR',
        tax_enabled: true,
        tax_name: 'VAT',
        tax_rate: null,
        subtotal: '50000.00',
        tax_amount: '9000.00',
        total_amount: '59000.00',
      },
      // 4. NULL currency_code
      {
        quotation_id: 20,
        project_id: 11,
        quotation_status: 'ACCEPTED',
        currency_code: null,
        tax_enabled: false,
        tax_name: null,
        tax_rate: null,
        subtotal: '50000.00',
        tax_amount: '0.00',
        total_amount: '50000.00',
      },
      // 5. Inconsistent subtotal + tax_amount !== total_amount
      {
        quotation_id: 20,
        project_id: 11,
        quotation_status: 'ACCEPTED',
        currency_code: 'LKR',
        tax_enabled: true,
        tax_name: 'VAT',
        tax_rate: '18.0000',
        subtotal: '50000.00',
        tax_amount: '9000.00',
        total_amount: '60000.00',
      },
    ];

    for (const acceptedQuotation of invalidQuotations) {
      executed = [];
      setupMock({ acceptedQuotation });
      await assert.rejects(
        () => invoiceService.createFinalInvoice({ userId: 1, userRole: 'OWNER', projectId: 11 }),
        (err) => err instanceof FinanceError && err.statusCode === 409
      );
      assert.ok(!executed.some((q) => q.sql.includes('next_finance_document_number')));
      assert.ok(!executed.some((q) => q.sql.includes('INSERT INTO public.invoices')));
    }

    // Effective paid exceeds total
    executed = [];
    setupMock({ effectivePaidTotal: '200000.00' });
    await assert.rejects(
      () => invoiceService.createFinalInvoice({ userId: 1, userRole: 'OWNER', projectId: 11 }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );
    assert.ok(!executed.some((q) => q.sql.includes('next_finance_document_number')));
  });

  it('rolls back on invoice insert failure, unique constraint conflict (409), or audit failure', async () => {
    setupMock({
      insertError: Object.assign(new Error('duplicate key'), { code: '23505' }),
    });
    await assert.rejects(
      () => invoiceService.createFinalInvoice({ userId: 1, userRole: 'OWNER', projectId: 11 }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );
    assert.ok(executed.some((q) => q.sql === 'ROLLBACK'));
    assert.strictEqual(mockClientReleased, true);

    executed = [];
    setupMock({
      auditError: new Error('Audit write failed'),
    });
    await assert.rejects(
      () => invoiceService.createFinalInvoice({ userId: 1, userRole: 'OWNER', projectId: 11 }),
      (err) => err instanceof FinanceError && err.statusCode === 500
    );
    assert.ok(executed.some((q) => q.sql === 'ROLLBACK'));
    assert.strictEqual(mockClientReleased, true);
  });

  it('rolls back invoice creation when branding snapshot capture fails', async () => {
    setupMock();
    const baseMock = mockClientQuery;
    mockClientQuery = async (sql, params) => {
      if (sql.includes('capture_document_branding_snapshot')) {
        const err = new Error('Finance Settings have not been initialized');
        err.code = '23514';
        throw err;
      }
      return baseMock(sql, params);
    };

    await assert.rejects(
      () => invoiceService.createFinalInvoice({ userId: 1, userRole: 'OWNER', projectId: 11 }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );
    assert.ok(executed.some((q) => q.sql === 'ROLLBACK'));
    assert.ok(!executed.some((q) => q.sql === 'COMMIT'));
    assert.strictEqual(mockClientReleased, true);
  });
});
