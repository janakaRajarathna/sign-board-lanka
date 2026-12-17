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

const paymentService = require('../../src/services/paymentService');
const { FinanceError } = require('../../src/services/financeFoundationService');

const VALID_UUID_V4 = '550e8400-e29b-41d4-a716-446655440000';

describe('paymentService', () => {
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

  function setupHappyPathMock({
    projectStatus = 'ACTIVE',
    existingPayment = null,
    invoice = null,
    acceptedQuotation = { quotation_id: 20, project_id: 11, total_amount: '100000.00', currency_code: 'LKR' },
    financeSettingsCurrency = null,
    effectivePaidTotal = '0.00',
    allocatedNumber = 'SBL-PAY-0001',
    insertFailError = null,
    auditFailError = null,
  } = {}) {
    mockClientQuery = async (sql, params) => {
      executed.push({ target: 'client', sql, params });

      if (sql.includes('FROM public.projects') && sql.includes('FOR UPDATE')) {
        return projectStatus ? { rows: [{ project_id: 11, project_status: projectStatus }] } : { rows: [] };
      }
      if (sql.includes('FROM public.payments') && sql.includes('idempotency_key')) {
        return { rows: existingPayment ? [existingPayment] : [] };
      }
      if (sql.includes('FROM public.invoices') && sql.includes('FOR UPDATE')) {
        return { rows: invoice ? [invoice] : [] };
      }
      if (sql.includes('FROM public.quotations') && sql.includes('ACCEPTED')) {
        return { rows: acceptedQuotation ? [acceptedQuotation] : [] };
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
      if (sql.includes('INSERT INTO public.payments')) {
        if (insertFailError) {
          throw insertFailError;
        }
        return {
          rows: [
            {
              payment_id: 101,
              project_id: params[0],
              invoice_id: params[1],
              payment_number: params[2],
              payment_type: params[3],
              amount: params[4],
              payment_method: params[5],
              payment_date: params[6] || '2026-12-16T10:00:00+05:30',
              reference_number: params[7],
              received_by: params[8],
              payment_notes: params[9],
              idempotency_key: params[10],
              currency_code: params[11],
              created_at: '2026-12-16T10:00:00Z',
            },
          ],
        };
      }
      if (sql.includes('INSERT INTO public.finance_audit_history')) {
        if (auditFailError) {
          throw auditFailError;
        }
        return { rows: [{ audit_id: 501 }] };
      }
      return { rows: [] };
    };
  }

  it('allows OWNER to create a pre-invoice ADVANCE payment with invoice_id = NULL, CUSTOMER_PAYMENT number, and Finance audit', async () => {
    setupHappyPathMock({
      acceptedQuotation: { quotation_id: 20, project_id: 11, total_amount: '150000.00', currency_code: 'USD' },
    });

    const result = await paymentService.createPayment({
      userId: 1,
      userRole: 'OWNER',
      projectId: 11,
      paymentType: 'ADVANCE',
      amount: '50000.00',
      paymentMethod: 'BANK_TRANSFER',
      referenceNumber: 'REF-100',
      notes: 'First advance',
      idempotencyKey: VALID_UUID_V4,
    });

    assert.strictEqual(result.paymentId, '101');
    assert.strictEqual(result.projectId, '11');
    assert.strictEqual(result.invoiceId, null);
    assert.strictEqual(result.paymentNumber, 'SBL-PAY-0001');
    assert.strictEqual(result.currencyCode, 'USD');
    assert.strictEqual(result.receivedBy, '1');
    assert.strictEqual(result.notes, 'First advance');
    assert.strictEqual(result.idempotentReplay, false);

    const docCall = executed.find((q) => q.sql.includes('next_finance_document_number'));
    assert.strictEqual(docCall.params[0], 'CUSTOMER_PAYMENT');

    const insertCall = executed.find((q) => q.sql.includes('INSERT INTO public.payments'));
    assert.ok(insertCall);
    const insertColumns = insertCall.sql.split('VALUES')[0];
    assert.ok(!insertColumns.includes('payment_id'));
    assert.ok(insertColumns.includes('payment_notes'));

    const auditCall = executed.find((q) => q.sql.includes('INSERT INTO public.finance_audit_history'));
    assert.ok(auditCall);
    assert.strictEqual(auditCall.params[0], 'PAYMENT');
    assert.strictEqual(auditCall.params[1], '101');
    assert.strictEqual(auditCall.params[2], 'CREATE');

    assert.ok(executed.some((q) => q.sql === 'COMMIT'));
    assert.strictEqual(mockClientReleased, true);
  });

  it('allows ACCOUNTS to create a post-invoice payment referencing the project invoice and deriving currency from invoice', async () => {
    setupHappyPathMock({
      invoice: { invoice_id: 77, project_id: 11, quotation_id: 20, total_amount: '100000.00', currency_code: 'EUR' },
      acceptedQuotation: { quotation_id: 20, project_id: 11, total_amount: '100000.00', currency_code: 'LKR' },
      effectivePaidTotal: '25000.00',
      allocatedNumber: 'SBL-PAY-0002',
    });

    const result = await paymentService.createPayment({
      userId: 3,
      userRole: 'ACCOUNTS',
      projectId: 11,
      paymentType: 'FINAL',
      amount: '75000.00',
      paymentMethod: 'CASH',
      idempotencyKey: VALID_UUID_V4,
    });

    assert.strictEqual(result.invoiceId, '77');
    assert.strictEqual(result.currencyCode, 'EUR');
    assert.strictEqual(result.receivedBy, '3');
    assert.strictEqual(result.paymentNumber, 'SBL-PAY-0002');
  });

  it('rejects PROJECT_MANAGER, invalid userId, and invalid roles', async () => {
    await assert.rejects(
      () =>
        paymentService.createPayment({
          userId: 2,
          userRole: 'PROJECT_MANAGER',
          projectId: 11,
          paymentType: 'ADVANCE',
          amount: '100.00',
          paymentMethod: 'CASH',
          idempotencyKey: VALID_UUID_V4,
        }),
      (err) => err instanceof FinanceError && err.statusCode === 403
    );

    await assert.rejects(
      () =>
        paymentService.createPayment({
          userId: 0,
          userRole: 'OWNER',
          projectId: 11,
          paymentType: 'ADVANCE',
          amount: '100.00',
          paymentMethod: 'CASH',
          idempotencyKey: VALID_UUID_V4,
        }),
      (err) => err instanceof FinanceError && err.statusCode === 401
    );

    await assert.rejects(
      () =>
        paymentService.createPayment({
          userId: 1,
          userRole: 'INSTALLER',
          projectId: 11,
          paymentType: 'ADVANCE',
          amount: '100.00',
          paymentMethod: 'CASH',
          idempotencyKey: VALID_UUID_V4,
        }),
      (err) => err instanceof FinanceError && err.statusCode === 403
    );
  });

  it('rejects invalid amount, paymentType, paymentMethod, and missing/invalid UUID v4 idempotencyKey', async () => {
    await assert.rejects(
      () =>
        paymentService.createPayment({
          userId: 1,
          userRole: 'OWNER',
          projectId: 11,
          paymentType: 'PARTIAL',
          amount: '0.00',
          paymentMethod: 'CARD',
          idempotencyKey: 'not-a-uuid',
        }),
      (err) =>
        err instanceof FinanceError &&
        err.statusCode === 400 &&
        Boolean(err.fieldErrors.amount) &&
        Boolean(err.fieldErrors.paymentType) &&
        Boolean(err.fieldErrors.paymentMethod) &&
        Boolean(err.fieldErrors.idempotencyKey)
    );
  });

  it('rejects missing project, inactive project, and missing ACCEPTED quotation', async () => {
    setupHappyPathMock({ projectStatus: null });
    await assert.rejects(
      () =>
        paymentService.createPayment({
          userId: 1,
          userRole: 'OWNER',
          projectId: 999,
          paymentType: 'ADVANCE',
          amount: '100.00',
          paymentMethod: 'CASH',
          idempotencyKey: VALID_UUID_V4,
        }),
      (err) => err instanceof FinanceError && err.statusCode === 404
    );

    setupHappyPathMock({ projectStatus: 'COMPLETED' });
    await assert.rejects(
      () =>
        paymentService.createPayment({
          userId: 1,
          userRole: 'OWNER',
          projectId: 11,
          paymentType: 'ADVANCE',
          amount: '100.00',
          paymentMethod: 'CASH',
          idempotencyKey: VALID_UUID_V4,
        }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );

    setupHappyPathMock({ invoice: null, acceptedQuotation: null });
    await assert.rejects(
      () =>
        paymentService.createPayment({
          userId: 1,
          userRole: 'OWNER',
          projectId: 11,
          paymentType: 'ADVANCE',
          amount: '100.00',
          paymentMethod: 'CASH',
          idempotencyKey: VALID_UUID_V4,
        }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );
  });

  it('returns existing payment on idempotent retry without allocating a new payment number (even when paymentDate is omitted)', async () => {
    setupHappyPathMock({
      existingPayment: {
        payment_id: 88,
        project_id: 11,
        invoice_id: null,
        payment_number: 'SBL-PAY-0088',
        payment_type: 'ADVANCE',
        amount: '25000.00',
        payment_method: 'CASH',
        payment_date: '2026-12-16T09:15:22.123Z',
        reference_number: 'RCP-88',
        received_by: 1,
        payment_notes: 'Advance cash',
        idempotency_key: VALID_UUID_V4,
        currency_code: 'LKR',
        created_at: '2026-12-16T09:15:22.123Z',
      },
    });

    const replay = await paymentService.createPayment({
      userId: 1,
      userRole: 'OWNER',
      projectId: 11,
      paymentType: 'ADVANCE',
      amount: '25000',
      paymentMethod: 'CASH',
      referenceNumber: 'RCP-88',
      notes: 'Advance cash',
      idempotencyKey: VALID_UUID_V4,
    });

    assert.strictEqual(replay.paymentId, '88');
    assert.strictEqual(replay.paymentNumber, 'SBL-PAY-0088');
    assert.strictEqual(replay.idempotentReplay, true);
    assert.ok(!executed.some((q) => q.sql.includes('next_finance_document_number')));
    assert.ok(!executed.some((q) => q.sql.includes('INSERT INTO public.payments')));
  });

  it('returns HTTP 409 when same idempotency key is reused with a different payload', async () => {
    setupHappyPathMock({
      existingPayment: {
        payment_id: 88,
        project_id: 11,
        invoice_id: null,
        payment_number: 'SBL-PAY-0088',
        payment_type: 'ADVANCE',
        amount: '25000.00',
        payment_method: 'CASH',
        payment_date: '2026-12-16T09:15:22.123Z',
        reference_number: null,
        received_by: 1,
        payment_notes: null,
        idempotency_key: VALID_UUID_V4,
        currency_code: 'LKR',
        created_at: '2026-12-16T09:15:22.123Z',
      },
    });

    await assert.rejects(
      () =>
        paymentService.createPayment({
          userId: 1,
          userRole: 'OWNER',
          projectId: 11,
          paymentType: 'ADVANCE',
          amount: '30000.00',
          paymentMethod: 'CASH',
          idempotencyKey: VALID_UUID_V4,
        }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );
  });

  it('rolls back transaction if payment insertion or finance audit fails', async () => {
    setupHappyPathMock({
      insertFailError: Object.assign(new Error('Payment limit exceeded'), { code: 'P0001' }),
    });

    await assert.rejects(
      () =>
        paymentService.createPayment({
          userId: 1,
          userRole: 'OWNER',
          projectId: 11,
          paymentType: 'ADVANCE',
          amount: '1000.00',
          paymentMethod: 'CASH',
          idempotencyKey: VALID_UUID_V4,
        }),
      (err) => err instanceof FinanceError && err.statusCode === 400
    );
    assert.ok(executed.some((q) => q.sql === 'ROLLBACK'));
    assert.strictEqual(mockClientReleased, true);

    executed = [];
    setupHappyPathMock({
      auditFailError: new Error('Audit insert failed'),
    });

    await assert.rejects(
      () =>
        paymentService.createPayment({
          userId: 1,
          userRole: 'OWNER',
          projectId: 11,
          paymentType: 'ADVANCE',
          amount: '1000.00',
          paymentMethod: 'CASH',
          idempotencyKey: VALID_UUID_V4,
        }),
      (err) => err instanceof FinanceError && err.statusCode === 500
    );
    assert.ok(executed.some((q) => q.sql === 'ROLLBACK'));
    assert.strictEqual(mockClientReleased, true);
  });

  it('locks project -> accepted quotation -> invoice in consistent order', async () => {
    setupHappyPathMock({
      invoice: { invoice_id: 77, project_id: 11, quotation_id: 20, total_amount: '100000.00', currency_code: 'LKR' },
      acceptedQuotation: { quotation_id: 20, project_id: 11, total_amount: '100000.00', currency_code: 'LKR' },
    });

    await paymentService.createPayment({
      userId: 1,
      userRole: 'OWNER',
      projectId: 11,
      paymentType: 'ADVANCE',
      amount: '1000.00',
      paymentMethod: 'CASH',
      idempotencyKey: VALID_UUID_V4,
    });

    const lockQueries = executed
      .filter((q) => q.sql.includes('FOR UPDATE'))
      .map((q) => {
        if (q.sql.includes('FROM public.projects')) return 'projects';
        if (q.sql.includes('FROM public.quotations')) return 'quotations';
        if (q.sql.includes('FROM public.invoices')) return 'invoices';
        return 'other';
      });

    assert.deepStrictEqual(lockQueries, ['projects', 'quotations', 'invoices']);
  });

  it('rejects pre-invoice FINAL payment with HTTP 409 before allocating a payment number or inserting', async () => {
    setupHappyPathMock({
      invoice: null,
      acceptedQuotation: { quotation_id: 20, project_id: 11, total_amount: '100000.00', currency_code: 'LKR' },
    });

    await assert.rejects(
      () =>
        paymentService.createPayment({
          userId: 1,
          userRole: 'OWNER',
          projectId: 11,
          paymentType: 'FINAL',
          amount: '50000.00',
          paymentMethod: 'BANK_TRANSFER',
          idempotencyKey: VALID_UUID_V4,
        }),
      (err) => err instanceof FinanceError && err.statusCode === 409 && /FINAL/i.test(err.message)
    );

    assert.ok(!executed.some((q) => q.sql.includes('next_finance_document_number')));
    assert.ok(!executed.some((q) => q.sql.includes('INSERT INTO public.payments')));
  });

  it('enforces strict currency integrity without falling back to quotation (when invoiced) or Finance Settings', async () => {
    // 1. Invoice with valid currency succeeds and never queries finance_settings
    setupHappyPathMock({
      invoice: { invoice_id: 77, project_id: 11, quotation_id: 20, total_amount: '100000.00', currency_code: 'SGD' },
      acceptedQuotation: { quotation_id: 20, project_id: 11, total_amount: '100000.00', currency_code: 'USD' },
      financeSettingsCurrency: 'AUD',
    });
    const resInvoice = await paymentService.createPayment({
      userId: 1,
      userRole: 'OWNER',
      projectId: 11,
      paymentType: 'FINAL',
      amount: '1000.00',
      paymentMethod: 'CASH',
      idempotencyKey: VALID_UUID_V4,
    });
    assert.strictEqual(resInvoice.currencyCode, 'SGD');
    assert.ok(!executed.some((q) => q.sql.includes('finance_settings')));

    // 2. Invoice with NULL currency rejects (409) even if accepted quotation and finance_settings have currencies
    executed = [];
    setupHappyPathMock({
      invoice: { invoice_id: 77, project_id: 11, quotation_id: 20, total_amount: '100000.00', currency_code: null },
      acceptedQuotation: { quotation_id: 20, project_id: 11, total_amount: '100000.00', currency_code: 'USD' },
      financeSettingsCurrency: 'AUD',
    });
    await assert.rejects(
      () =>
        paymentService.createPayment({
          userId: 1,
          userRole: 'OWNER',
          projectId: 11,
          paymentType: 'FINAL',
          amount: '1000.00',
          paymentMethod: 'CASH',
          idempotencyKey: VALID_UUID_V4,
        }),
      (err) => err instanceof FinanceError && err.statusCode === 409 && /invoice/i.test(err.message)
    );
    assert.ok(!executed.some((q) => q.sql.includes('finance_settings')));
    assert.ok(!executed.some((q) => q.sql.includes('next_finance_document_number')));
    assert.ok(!executed.some((q) => q.sql.includes('INSERT INTO public.payments')));

    // 3. Invoice with invalid currency rejects (409)
    executed = [];
    setupHappyPathMock({
      invoice: { invoice_id: 77, project_id: 11, quotation_id: 20, total_amount: '100000.00', currency_code: 'INVALID' },
      acceptedQuotation: { quotation_id: 20, project_id: 11, total_amount: '100000.00', currency_code: 'USD' },
    });
    await assert.rejects(
      () =>
        paymentService.createPayment({
          userId: 1,
          userRole: 'OWNER',
          projectId: 11,
          paymentType: 'FINAL',
          amount: '1000.00',
          paymentMethod: 'CASH',
          idempotencyKey: VALID_UUID_V4,
        }),
      (err) => err instanceof FinanceError && err.statusCode === 409 && /invoice/i.test(err.message)
    );
    assert.ok(!executed.some((q) => q.sql.includes('finance_settings')));
    assert.ok(!executed.some((q) => q.sql.includes('next_finance_document_number')));
    assert.ok(!executed.some((q) => q.sql.includes('INSERT INTO public.payments')));

    // 4. Pre-invoice ADVANCE with valid accepted quotation currency succeeds and never queries finance_settings
    executed = [];
    setupHappyPathMock({
      invoice: null,
      acceptedQuotation: { quotation_id: 20, project_id: 11, total_amount: '100000.00', currency_code: 'EUR' },
      financeSettingsCurrency: 'AUD',
    });
    const resPreInv = await paymentService.createPayment({
      userId: 1,
      userRole: 'OWNER',
      projectId: 11,
      paymentType: 'ADVANCE',
      amount: '1000.00',
      paymentMethod: 'CASH',
      idempotencyKey: VALID_UUID_V4,
    });
    assert.strictEqual(resPreInv.currencyCode, 'EUR');
    assert.ok(!executed.some((q) => q.sql.includes('finance_settings')));

    // 5. Pre-invoice payment with NULL quotation currency rejects (409) and never queries finance_settings
    executed = [];
    setupHappyPathMock({
      invoice: null,
      acceptedQuotation: { quotation_id: 20, project_id: 11, total_amount: '100000.00', currency_code: null },
      financeSettingsCurrency: 'AUD',
    });
    await assert.rejects(
      () =>
        paymentService.createPayment({
          userId: 1,
          userRole: 'OWNER',
          projectId: 11,
          paymentType: 'ADVANCE',
          amount: '1000.00',
          paymentMethod: 'CASH',
          idempotencyKey: VALID_UUID_V4,
        }),
      (err) => err instanceof FinanceError && err.statusCode === 409 && /quotation/i.test(err.message)
    );
    assert.ok(!executed.some((q) => q.sql.includes('finance_settings')));
    assert.ok(!executed.some((q) => q.sql.includes('next_finance_document_number')));
    assert.ok(!executed.some((q) => q.sql.includes('INSERT INTO public.payments')));

    // 6. Pre-invoice payment with invalid quotation currency rejects (409)
    executed = [];
    setupHappyPathMock({
      invoice: null,
      acceptedQuotation: { quotation_id: 20, project_id: 11, total_amount: '100000.00', currency_code: '12$' },
      financeSettingsCurrency: 'AUD',
    });
    await assert.rejects(
      () =>
        paymentService.createPayment({
          userId: 1,
          userRole: 'OWNER',
          projectId: 11,
          paymentType: 'ADVANCE',
          amount: '1000.00',
          paymentMethod: 'CASH',
          idempotencyKey: VALID_UUID_V4,
        }),
      (err) => err instanceof FinanceError && err.statusCode === 409 && /quotation/i.test(err.message)
    );
    assert.ok(!executed.some((q) => q.sql.includes('finance_settings')));
    assert.ok(!executed.some((q) => q.sql.includes('next_finance_document_number')));
    assert.ok(!executed.some((q) => q.sql.includes('INSERT INTO public.payments')));
  });

  it('rejects with HTTP 409 when invoice/quotation total or effective paid total is invalid or missing (fail-safe)', async () => {
    // 1. Invalid quotation/invoice total_amount
    setupHappyPathMock({
      acceptedQuotation: { quotation_id: 20, project_id: 11, total_amount: '-50.00', currency_code: 'LKR' },
      effectivePaidTotal: '0.00',
    });
    await assert.rejects(
      () =>
        paymentService.createPayment({
          userId: 1,
          userRole: 'OWNER',
          projectId: 11,
          paymentType: 'ADVANCE',
          amount: '100.00',
          paymentMethod: 'CASH',
          idempotencyKey: VALID_UUID_V4,
        }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );

    // 2. Missing effective_paid_total (must not default to 0n)
    setupHappyPathMock({
      acceptedQuotation: { quotation_id: 20, project_id: 11, total_amount: '100000.00', currency_code: 'LKR' },
      effectivePaidTotal: null,
    });
    await assert.rejects(
      () =>
        paymentService.createPayment({
          userId: 1,
          userRole: 'OWNER',
          projectId: 11,
          paymentType: 'ADVANCE',
          amount: '100.00',
          paymentMethod: 'CASH',
          idempotencyKey: VALID_UUID_V4,
        }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );

    // 3. Out-of-range effective_paid_total
    setupHappyPathMock({
      acceptedQuotation: { quotation_id: 20, project_id: 11, total_amount: '100000.00', currency_code: 'LKR' },
      effectivePaidTotal: '999999999999999.00',
    });
    await assert.rejects(
      () =>
        paymentService.createPayment({
          userId: 1,
          userRole: 'OWNER',
          projectId: 11,
          paymentType: 'ADVANCE',
          amount: '100.00',
          paymentMethod: 'CASH',
          idempotencyKey: VALID_UUID_V4,
        }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );
  });

  it('allows idempotent replay on a COMPLETED project after locking project row, while rejecting new payments on COMPLETED projects', async () => {
    // 1. Replay on COMPLETED project succeeds
    setupHappyPathMock({
      projectStatus: 'COMPLETED',
      existingPayment: {
        payment_id: 99,
        project_id: 11,
        invoice_id: 77,
        payment_number: 'SBL-PAY-0099',
        payment_type: 'FINAL',
        amount: '50000.00',
        payment_method: 'BANK_TRANSFER',
        payment_date: '2026-12-16T10:00:00Z',
        reference_number: 'TXN-99',
        received_by: 1,
        payment_notes: 'Final settlement',
        idempotency_key: VALID_UUID_V4,
        currency_code: 'LKR',
        created_at: '2026-12-16T10:00:00Z',
      },
    });

    const replay = await paymentService.createPayment({
      userId: 1,
      userRole: 'OWNER',
      projectId: 11,
      paymentType: 'FINAL',
      amount: '50000.00',
      paymentMethod: 'BANK_TRANSFER',
      referenceNumber: 'TXN-99',
      notes: 'Final settlement',
      idempotencyKey: VALID_UUID_V4,
    });

    assert.strictEqual(replay.paymentId, '99');
    assert.strictEqual(replay.idempotentReplay, true);
    assert.ok(!executed.some((q) => q.sql.includes('next_finance_document_number')));
    assert.ok(!executed.some((q) => q.sql.includes('INSERT INTO public.payments')));

    // 2. New payment on COMPLETED project is rejected with HTTP 409
    executed = [];
    setupHappyPathMock({
      projectStatus: 'COMPLETED',
      existingPayment: null,
    });
    await assert.rejects(
      () =>
        paymentService.createPayment({
          userId: 1,
          userRole: 'OWNER',
          projectId: 11,
          paymentType: 'FINAL',
          amount: '50000.00',
          paymentMethod: 'BANK_TRANSFER',
          idempotencyKey: VALID_UUID_V4,
        }),
      (err) => err instanceof FinanceError && err.statusCode === 409
    );
  });

  it('preserves PostgreSQL BIGINT IDs above MAX_SAFE_INTEGER as exact strings and rejects out-of-range IDs', async () => {
    const maxBigInt = '9223372036854775807';
    const aboveMax = '9223372036854775808';
    const bigProjectId = '9007199254740993';
    const bigInvoiceId = '9007199254740999';

    mockClientQuery = async (sql, params) => {
      executed.push({ target: 'client', sql, params });
      if (sql.includes('FROM public.projects') && sql.includes('FOR UPDATE')) {
        return { rows: [{ project_id: bigProjectId, project_status: 'ACTIVE' }] };
      }
      if (sql.includes('FROM public.payments') && sql.includes('idempotency_key')) {
        return { rows: [] };
      }
      if (sql.includes('FROM public.quotations')) {
        return { rows: [{ quotation_id: '9007199254740995', project_id: bigProjectId, total_amount: '100000.00', currency_code: 'LKR' }] };
      }
      if (sql.includes('FROM public.invoices')) {
        return { rows: [{ invoice_id: bigInvoiceId, project_id: bigProjectId, quotation_id: '9007199254740995', total_amount: '100000.00', currency_code: 'LKR' }] };
      }
      if (sql.includes('get_project_effective_paid_total')) {
        return { rows: [{ effective_paid_total: '0.00' }] };
      }
      if (sql.includes('next_finance_document_number')) {
        return { rows: [{ document_number: 'SBL-PAY-BIG' }] };
      }
      if (sql.includes('INSERT INTO public.payments')) {
        return {
          rows: [{
            payment_id: maxBigInt,
            project_id: params[0],
            invoice_id: params[1],
            payment_number: params[2],
            payment_type: params[3],
            amount: params[4],
            payment_method: params[5],
            payment_date: '2026-12-16T10:00:00Z',
            reference_number: params[7],
            received_by: params[8],
            payment_notes: params[9],
            idempotency_key: params[10],
            currency_code: params[11],
            created_at: '2026-12-16T10:00:00Z',
          }],
        };
      }
      if (sql.includes('INSERT INTO public.finance_audit_history')) {
        return { rows: [{ audit_id: 1 }] };
      }
      return { rows: [] };
    };

    const res = await paymentService.createPayment({
      userId: 1,
      userRole: 'OWNER',
      projectId: bigProjectId,
      paymentType: 'FINAL',
      amount: '50000.00',
      paymentMethod: 'CASH',
      idempotencyKey: VALID_UUID_V4,
    });

    assert.strictEqual(res.paymentId, maxBigInt);
    assert.strictEqual(res.projectId, bigProjectId);
    assert.strictEqual(res.invoiceId, bigInvoiceId);
    assert.strictEqual(res.receivedBy, '1');

    const auditCall = executed.find((q) => q.sql.includes('INSERT INTO public.finance_audit_history'));
    assert.strictEqual(auditCall.params[1], maxBigInt);
    const auditPayload = JSON.parse(auditCall.params[4]);
    assert.strictEqual(auditPayload.paymentId, maxBigInt);
    assert.strictEqual(auditPayload.projectId, bigProjectId);
    assert.strictEqual(auditPayload.invoiceId, bigInvoiceId);

    // Above PostgreSQL BIGINT maximum must be rejected with 400
    await assert.rejects(
      () => paymentService.createPayment({
        userId: 1,
        userRole: 'OWNER',
        projectId: aboveMax,
        paymentType: 'ADVANCE',
        amount: '100.00',
        paymentMethod: 'CASH',
        idempotencyKey: VALID_UUID_V4,
      }),
      (err) => err instanceof FinanceError && err.statusCode === 400 && Boolean(err.fieldErrors.projectId)
    );
  });

  it('rejects invoice/quotation association mismatch and missing association with 409 before number allocation or INSERT', async () => {
    // 1. Invoice quotation_id mismatch
    setupHappyPathMock({
      invoice: { invoice_id: 77, project_id: 11, quotation_id: 999, total_amount: '100000.00', currency_code: 'LKR' },
      acceptedQuotation: { quotation_id: 20, project_id: 11, total_amount: '100000.00', currency_code: 'LKR' },
    });
    await assert.rejects(
      () => paymentService.createPayment({
        userId: 1,
        userRole: 'OWNER',
        projectId: 11,
        paymentType: 'FINAL',
        amount: '1000.00',
        paymentMethod: 'CASH',
        idempotencyKey: VALID_UUID_V4,
      }),
      (err) => err instanceof FinanceError && err.statusCode === 409 && /associated/i.test(err.message)
    );
    assert.ok(!executed.some((q) => q.sql.includes('next_finance_document_number')));
    assert.ok(!executed.some((q) => q.sql.includes('INSERT INTO public.payments')));

    // 2. Invoice missing quotation_id
    executed = [];
    setupHappyPathMock({
      invoice: { invoice_id: 77, project_id: 11, quotation_id: null, total_amount: '100000.00', currency_code: 'LKR' },
      acceptedQuotation: { quotation_id: 20, project_id: 11, total_amount: '100000.00', currency_code: 'LKR' },
    });
    await assert.rejects(
      () => paymentService.createPayment({
        userId: 1,
        userRole: 'OWNER',
        projectId: 11,
        paymentType: 'FINAL',
        amount: '1000.00',
        paymentMethod: 'CASH',
        idempotencyKey: VALID_UUID_V4,
      }),
      (err) => err instanceof FinanceError && err.statusCode === 409 && /missing its quotation/i.test(err.message)
    );
    assert.ok(!executed.some((q) => q.sql.includes('next_finance_document_number')));
    assert.ok(!executed.some((q) => q.sql.includes('INSERT INTO public.payments')));

    // 3. Invoice exists without any ACCEPTED quotation
    executed = [];
    setupHappyPathMock({
      invoice: { invoice_id: 77, project_id: 11, quotation_id: 20, total_amount: '100000.00', currency_code: 'LKR' },
      acceptedQuotation: null,
    });
    await assert.rejects(
      () => paymentService.createPayment({
        userId: 1,
        userRole: 'OWNER',
        projectId: 11,
        paymentType: 'FINAL',
        amount: '1000.00',
        paymentMethod: 'CASH',
        idempotencyKey: VALID_UUID_V4,
      }),
      (err) => err instanceof FinanceError && err.statusCode === 409 && /ACCEPTED quotation/i.test(err.message)
    );
    assert.ok(!executed.some((q) => q.sql.includes('next_finance_document_number')));
    assert.ok(!executed.some((q) => q.sql.includes('INSERT INTO public.payments')));
  });

  it('normalizes canonical equivalent paymentDate representations for idempotent replay', async () => {
    // DB stores UTC timestamp corresponding to 2026-12-16 10:30:00+05:30 -> 2026-12-16T05:00:00.000Z
    setupHappyPathMock({
      existingPayment: {
        payment_id: '88',
        project_id: '11',
        invoice_id: null,
        payment_number: 'SBL-PAY-0088',
        payment_type: 'ADVANCE',
        amount: '25000.00',
        payment_method: 'CASH',
        payment_date: new Date('2026-12-16T05:00:00.000Z'),
        reference_number: 'RCP-88',
        received_by: '1',
        payment_notes: 'Advance cash',
        idempotency_key: VALID_UUID_V4,
        currency_code: 'LKR',
        created_at: '2026-12-16T05:00:00.000Z',
      },
    });

    const replay = await paymentService.createPayment({
      userId: 1,
      userRole: 'OWNER',
      projectId: 11,
      paymentType: 'ADVANCE',
      amount: '25000.00',
      paymentMethod: 'CASH',
      paymentDate: '2026-12-16 10:30',
      referenceNumber: 'RCP-88',
      notes: 'Advance cash',
      idempotencyKey: VALID_UUID_V4,
    });

    assert.strictEqual(replay.idempotentReplay, true);
    assert.strictEqual(replay.paymentId, '88');
  });

  it('validates actor BIGINT IDs up to 9223372036854775807 and rejects out-of-range, zero, negative, and malformed IDs with 401', async () => {
    const maxBigInt = '9223372036854775807';
    const aboveMax = '9223372036854775808';
    const largeActor = '9007199254740993';

    for (const badId of [aboveMax, 0, '0', -1, '-5', '12.34', 'abc', null, undefined]) {
      await assert.rejects(
        () => paymentService.createPayment({
          userId: badId,
          userRole: 'OWNER',
          projectId: 11,
          paymentType: 'ADVANCE',
          amount: '100.00',
          paymentMethod: 'CASH',
          idempotencyKey: VALID_UUID_V4,
        }),
        (err) => err instanceof FinanceError && err.statusCode === 401
      );
    }

    // Verify real withFinanceActorTransaction + recordFinanceAudit preserve exact BIGINT actor strings
    setupHappyPathMock({
      acceptedQuotation: { quotation_id: '20', project_id: '11', total_amount: '100000.00', currency_code: 'LKR' },
    });

    const r1 = await paymentService.createPayment({
      userId: largeActor,
      userRole: 'OWNER',
      projectId: 11,
      paymentType: 'ADVANCE',
      amount: '100.00',
      paymentMethod: 'CASH',
      idempotencyKey: VALID_UUID_V4,
    });
    assert.strictEqual(r1.receivedBy, largeActor);
    const setConfig1 = executed.find((q) => q.sql.includes("set_config('app.current_user_id'"));
    assert.strictEqual(setConfig1.params[0], largeActor);
    const audit1 = executed.find((q) => q.sql.includes('INSERT INTO public.finance_audit_history'));
    assert.strictEqual(audit1.params[6], largeActor);

    executed = [];
    setupHappyPathMock({
      acceptedQuotation: { quotation_id: '20', project_id: '11', total_amount: '100000.00', currency_code: 'LKR' },
    });
    const r2 = await paymentService.createPayment({
      userId: maxBigInt,
      userRole: 'ACCOUNTS',
      projectId: 11,
      paymentType: 'ADVANCE',
      amount: '100.00',
      paymentMethod: 'CASH',
      idempotencyKey: VALID_UUID_V4,
    });
    assert.strictEqual(r2.receivedBy, maxBigInt);
    const setConfig2 = executed.find((q) => q.sql.includes("set_config('app.current_user_id'"));
    assert.strictEqual(setConfig2.params[0], maxBigInt);
    const audit2 = executed.find((q) => q.sql.includes('INSERT INTO public.finance_audit_history'));
    assert.strictEqual(audit2.params[6], maxBigInt);
  });

  it('rejects multiple ACCEPTED quotations with 409 before document number allocation or payment INSERT', async () => {
    mockClientQuery = async (sql, params) => {
      executed.push({ target: 'client', sql, params });
      if (sql.includes('FROM public.projects') && sql.includes('FOR UPDATE')) {
        return { rows: [{ project_id: 11, project_status: 'ACTIVE' }] };
      }
      if (sql.includes('FROM public.payments') && sql.includes('idempotency_key')) {
        return { rows: [] };
      }
      if (sql.includes('FROM public.quotations') && sql.includes('ACCEPTED')) {
        return {
          rows: [
            { quotation_id: 20, project_id: 11, total_amount: '100000.00', currency_code: 'LKR' },
            { quotation_id: 21, project_id: 11, total_amount: '120000.00', currency_code: 'LKR' },
          ],
        };
      }
      return { rows: [] };
    };

    await assert.rejects(
      () => paymentService.createPayment({
        userId: 1,
        userRole: 'OWNER',
        projectId: 11,
        paymentType: 'ADVANCE',
        amount: '1000.00',
        paymentMethod: 'CASH',
        idempotencyKey: VALID_UUID_V4,
      }),
      (err) => err instanceof FinanceError && err.statusCode === 409 && /multiple ACCEPTED quotations/i.test(err.message)
    );

    assert.ok(!executed.some((q) => q.sql.includes('next_finance_document_number')));
    assert.ok(!executed.some((q) => q.sql.includes('INSERT INTO public.payments')));
  });
});
