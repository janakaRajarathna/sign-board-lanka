'use strict';

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const databaseConfigPath = path.resolve(__dirname, '../../src/config/database.js');
const servicePath = path.resolve(__dirname, '../../src/services/financeQueryService.js');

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
const financeQueryService = require('../../src/services/financeQueryService');

describe('financeQueryService - Consolidated Audit Unit Tests', () => {
  beforeEach(() => {
    mockQuery = async () => ({ rows: [] });
  });

  after(() => {
    if (originalDbCache) require.cache[databaseConfigPath] = originalDbCache;
    if (originalServiceCache) require.cache[servicePath] = originalServiceCache;
  });

  it('throws 401 for missing/invalid userId and 403 for unauthorized role', async () => {
    await assert.rejects(
      () => financeQueryService.listPayments({ userId: null, userRole: 'OWNER' }),
      (err) => err.statusCode === 401
    );
    await assert.rejects(
      () => financeQueryService.listPayments({ userId: '0', userRole: 'OWNER' }),
      (err) => err.statusCode === 401
    );
    await assert.rejects(
      () => financeQueryService.listPayments({ userId: 2, userRole: 'PROJECT_MANAGER' }),
      (err) => err.statusCode === 403
    );
    await assert.rejects(
      () => financeQueryService.listProductionApprovalCandidates({ userId: 3, userRole: 'ACCOUNTS' }),
      (err) => err.statusCode === 403
    );
  });

  it('preserves legacy NULL payment_number and currency_code without fabricating PAY- or LKR', async () => {
    mockQuery = async (sql) => {
      if (sql.includes('COUNT(*)::int AS total_count')) {
        return { rows: [{ total_count: 1 }] };
      }
      if (sql.includes('FROM public.payments p')) {
        return {
          rows: [{
            payment_id: '42',
            project_id: '10',
            invoice_id: null,
            payment_number: null,
            payment_type: 'ADVANCE',
            amount: '0.00',
            payment_method: 'CASH',
            payment_date: null,
            reference_number: null,
            received_by: '3',
            currency_code: null,
            created_at: null,
            project_code: 'PRJ-010',
            project_name: 'Legacy Sign',
            project_status: 'ACTIVE',
            customer_name: 'Legacy Customer',
            invoice_number: null,
            received_by_name: 'Accounts',
            latest_reversal_id: null,
            latest_reversal_status: null,
          }],
        };
      }
      return { rows: [] };
    };

    const result = await financeQueryService.listPayments({ userId: 3, userRole: 'ACCOUNTS' });
    assert.strictEqual(result.payments.length, 1);
    const p = result.payments[0];
    assert.strictEqual(p.paymentNumber, null);
    assert.strictEqual(p.isLegacyPayment, true);
    assert.strictEqual(p.legacyReference, 'Legacy Payment (ID 42)');
    assert.strictEqual(p.currencyCode, null);
    assert.strictEqual(p.amount, '0.00');
  });

  it('preserves legacy NULL invoice currency, status, and tax metadata in listInvoices and getInvoiceDetails', async () => {
    mockQuery = async (sql) => {
      if (sql.includes('COUNT(*)::int AS total_count')) {
        return { rows: [{ total_count: 1 }] };
      }
      if (sql.includes('FROM public.invoices inv')) {
        return {
          rows: [{
            invoice_id: '99',
            project_id: '15',
            quotation_id: null,
            quotation_number: null,
            invoice_number: 'SBL-INV-TEST-002',
            invoice_date: '2026-01-01',
            invoice_status: null,
            currency_code: null,
            subtotal: null,
            tax_enabled: null,
            tax_name: null,
            tax_rate: null,
            tax_amount: null,
            total_amount: '50000.00',
            advance_paid: null,
            balance_amount: '0.00',
            issued_by: null,
            issued_by_name: null,
            issued_at: null,
            project_code: 'PRJ-015',
            project_name: 'Legacy Inv',
            project_status: 'ACTIVE',
            customer_name: 'Cust',
            effective_advance_paid: '0.00',
            effective_total_paid: '50000.00',
          }],
        };
      }
      return { rows: [] };
    };

    const list = await financeQueryService.listInvoices({ userId: 1, userRole: 'OWNER' });
    assert.strictEqual(list.invoices[0].currencyCode, null);
    assert.strictEqual(list.invoices[0].invoiceStatus, null);
    assert.strictEqual(list.invoices[0].taxEnabled, null);
    assert.strictEqual(list.invoices[0].taxRate, null);
    assert.strictEqual(list.invoices[0].balanceAmount, '0.00');

    const detail = await financeQueryService.getInvoiceDetails({ userId: 1, userRole: 'OWNER', invoiceId: 99 });
    assert.strictEqual(detail.currencyCode, null);
    assert.strictEqual(detail.invoiceStatus, null);
    assert.strictEqual(detail.taxEnabled, null);
    assert.strictEqual(detail.taxRate, null);
    assert.strictEqual(detail.subtotal, null);
    assert.strictEqual(detail.balanceAmount, '0.00');
  });

  it('includes legacy invoiced projects without an ACCEPTED quotation in listEligibleProjectsForPayment', async () => {
    let capturedSql = '';
    mockQuery = async (sql) => {
      capturedSql = sql;
      return {
        rows: [{
          project_id: '77',
          project_code: 'PRJ-077',
          project_name: 'Legacy Invoiced Project',
          customer_name: 'Legacy Client',
          quotation_id: null,
          quotation_number: null,
          quotation_total: null,
          quotation_currency: null,
          invoice_id: '12',
          invoice_number: 'SBL-INV-LEGACY-1',
          invoice_total: '25000.00',
          invoice_currency: null,
          invoice_balance: '10000.00',
          settings_currency: null,
          effective_advance_total: '0.00',
          effective_paid_total: '15000.00',
        }],
      };
    };

    const projects = await financeQueryService.listEligibleProjectsForPayment({ userId: 3, userRole: 'ACCOUNTS' });
    assert.match(capturedSql, /LEFT JOIN public\.quotations q/);
    assert.match(capturedSql, /\(inv\.invoice_id IS NOT NULL OR q\.quotation_id IS NOT NULL\)/);
    assert.strictEqual(projects.length, 1);
    assert.strictEqual(projects[0].hasInvoice, true);
    assert.strictEqual(projects[0].quotationId, null);
    assert.strictEqual(projects[0].quotationTotal, null);
    assert.strictEqual(projects[0].remainingEligibleAmount, '10000.00');
    assert.strictEqual(projects[0].currencyCode, null);
  });

  it('throws FinanceError when required database monetary fields are invalid instead of falling back to 0.00', async () => {
    mockQuery = async (sql) => {
      if (sql.includes('COUNT(*)::int AS total_count')) return { rows: [{ total_count: 1 }] };
      return {
        rows: [{
          payment_id: '1',
          project_id: '2',
          invoice_id: null,
          payment_number: 'SBL-PAY-1',
          payment_type: 'ADVANCE',
          amount: 'not-a-number',
          payment_method: 'CASH',
          received_by: '3',
          project_code: 'P1',
          project_name: 'N1',
          project_status: 'ACTIVE',
          customer_name: 'C1',
        }],
      };
    };

    await assert.rejects(
      () => financeQueryService.listPayments({ userId: 3, userRole: 'ACCOUNTS' }),
      (err) => err.name === 'FinanceError' && err.statusCode === 500
    );
  });

  it('preserves BIGINT identifiers beyond Number.MAX_SAFE_INTEGER as exact decimal strings', async () => {
    const bigId = '9007199254740993';
    let capturedParam = null;
    mockQuery = async (sql, params) => {
      if (sql.includes('FROM public.payments p')) {
        capturedParam = params[0];
        return {
          rows: [{
            payment_id: bigId,
            project_id: '9007199254740999',
            invoice_id: null,
            payment_number: 'SBL-PAY-BIG',
            payment_type: 'ADVANCE',
            amount: '100.00',
            payment_method: 'CASH',
            received_by: '3',
            project_code: 'P-BIG',
            project_name: 'Big ID Project',
            project_status: 'ACTIVE',
            customer_name: 'Cust',
          }],
        };
      }
      return { rows: [] };
    };

    const detail = await financeQueryService.getPaymentDetails({
      userId: 3,
      userRole: 'ACCOUNTS',
      paymentId: bigId,
    });
    assert.strictEqual(capturedParam, bigId);
    assert.strictEqual(detail.paymentId, bigId);
    assert.strictEqual(detail.projectId, '9007199254740999');

    await assert.rejects(
      () => financeQueryService.getPaymentDetails({ userId: 3, userRole: 'ACCOUNTS', paymentId: '0' }),
      (err) => err.statusCode === 400
    );
    await assert.rejects(
      () => financeQueryService.getPaymentDetails({ userId: 3, userRole: 'ACCOUNTS', paymentId: '-5' }),
      (err) => err.statusCode === 400
    );
  });

  it('safely normalizes invalid and excessively large pagination inputs', async () => {
    let capturedParams = null;
    mockQuery = async (sql, params) => {
      if (sql.includes('COUNT(*)::int')) return { rows: [{ total_count: 0 }] };
      if (sql.includes('LIMIT')) capturedParams = params;
      return { rows: [] };
    };

    const res = await financeQueryService.listPayments({
      userId: 1,
      userRole: 'OWNER',
      page: -5,
      pageSize: 999999,
    });

    assert.strictEqual(res.pagination.page, 1);
    assert.strictEqual(res.pagination.pageSize, 100);
    assert.deepStrictEqual(capturedParams, [100, 0]);
  });

  it('enforces PostgreSQL BIGINT range (max 9223372036854775807), rejects out-of-range and unsafe JS numbers', () => {
    const maxBigInt = '9223372036854775807';
    const aboveMaxBigInt = '9223372036854775808';
    const largeValid = '9007199254740993';
    const unsafeNum = Number.MAX_SAFE_INTEGER + 1;

    assert.strictEqual(financeQueryService.normalizeBigIntId(maxBigInt), maxBigInt);
    assert.strictEqual(financeQueryService.normalizeBigIntId(largeValid), largeValid);
    assert.strictEqual(financeQueryService.normalizeOptionalBigIntId(null), null);
    assert.strictEqual(financeQueryService.normalizeOptionalBigIntId(maxBigInt), maxBigInt);
    assert.strictEqual(financeQueryService.parsePositiveBigIntParam(maxBigInt), maxBigInt);

    for (const bad of [aboveMaxBigInt, unsafeNum, 0, '0', -1, '-5', '12.34', 'abc', '']) {
      assert.throws(() => financeQueryService.normalizeBigIntId(bad), (err) => err.statusCode === 400);
      assert.strictEqual(financeQueryService.parsePositiveBigIntParam(bad), null);
    }
    assert.throws(() => financeQueryService.normalizeOptionalBigIntId(aboveMaxBigInt), (err) => err.statusCode === 400);
  });

  it('never fabricates legacy invoice or quotation currency from finance_settings and blocks unknown invoice currency', async () => {
    mockQuery = async () => ({
      rows: [
        {
          project_id: '10',
          project_code: 'PRJ-010',
          project_name: 'Legacy Invoice Null Currency',
          customer_name: 'Cust A',
          quotation_id: '20',
          quotation_number: 'QT-20',
          quotation_total: '50000.00',
          quotation_currency: 'USD',
          invoice_id: '30',
          invoice_number: 'SBL-INV-OLD',
          invoice_total: '50000.00',
          invoice_currency: null,
          invoice_balance: '20000.00',
          effective_advance_total: '30000.00',
          effective_paid_total: '30000.00',
        },
        {
          project_id: '11',
          project_code: 'PRJ-011',
          project_name: 'Pre-Invoice Quotation Currency',
          customer_name: 'Cust B',
          quotation_id: '21',
          quotation_number: 'QT-21',
          quotation_total: '40000.00',
          quotation_currency: 'EUR',
          invoice_id: null,
          invoice_number: null,
          invoice_total: null,
          invoice_currency: null,
          invoice_balance: null,
          effective_advance_total: '0.00',
          effective_paid_total: '0.00',
        },
      ],
    });

    const eligible = await financeQueryService.listEligibleProjectsForPayment({ userId: 3, userRole: 'ACCOUNTS' });
    assert.strictEqual(eligible[0].currencyCode, null);
    assert.strictEqual(eligible[0].canRecordPayment, false);
    assert.match(eligible[0].paymentBlockedReason, /missing currency/i);

    assert.strictEqual(eligible[1].currencyCode, 'EUR');
    assert.strictEqual(eligible[1].canRecordPayment, true);
    assert.strictEqual(eligible[1].paymentBlockedReason, null);

    // Production approval candidates must not fabricate missing quotation currency
    mockQuery = async () => ({
      rows: [{
        project_id: '12',
        project_code: 'PRJ-012',
        project_name: 'No Currency Quote',
        customer_name: 'Cust C',
        stage_order: 5,
        stage_name: 'Production',
        quotation_id: '22',
        quotation_number: 'QT-22',
        quotation_total: '10000.00',
        quotation_currency: null,
        effective_advance_total: '0.00',
        approval_id: null,
      }],
    });
    const approvals = await financeQueryService.listProductionApprovalCandidates({ userId: 1, userRole: 'OWNER' });
    assert.strictEqual(approvals[0].currencyCode, null);
  });

  it('verifies invoice balance integrity in listEligibleProjectsForPayment and rejects mismatches with FinanceError(500)', async () => {
    // Legitimate zero balance passes
    mockQuery = async () => ({
      rows: [{
        project_id: '10',
        project_code: 'PRJ-010',
        project_name: 'Settled Invoice',
        customer_name: 'Cust A',
        quotation_id: null,
        invoice_id: '30',
        invoice_number: 'SBL-INV-030',
        invoice_total: '50000.00',
        invoice_currency: 'LKR',
        invoice_balance: '0.00',
        effective_advance_total: '15000.00',
        effective_paid_total: '50000.00',
      }],
    });
    const ok = await financeQueryService.listEligibleProjectsForPayment({ userId: 1, userRole: 'OWNER' });
    assert.strictEqual(ok[0].invoiceBalance, '0.00');
    assert.strictEqual(ok[0].remainingEligibleAmount, '0.00');

    // Mismatch throws FinanceError(500)
    mockQuery = async () => ({
      rows: [{
        project_id: '10',
        project_code: 'PRJ-010',
        project_name: 'Corrupt Balance',
        customer_name: 'Cust A',
        quotation_id: null,
        invoice_id: '30',
        invoice_number: 'SBL-INV-030',
        invoice_total: '50000.00',
        invoice_currency: 'LKR',
        invoice_balance: '10000.00', // should be 20000.00
        effective_advance_total: '30000.00',
        effective_paid_total: '30000.00',
      }],
    });
    await assert.rejects(
      () => financeQueryService.listEligibleProjectsForPayment({ userId: 1, userRole: 'OWNER' }),
      (err) => err.name === 'FinanceError' && err.statusCode === 500
    );
  });

  it('rejects invalid or non-finite tax_rate in database with FinanceError(500)', async () => {
    for (const badRate of ['abc', NaN, -1, 101, '']) {
      mockQuery = async (sql) => {
        if (sql.includes('COUNT(*)::int')) return { rows: [{ total_count: 1 }] };
        return {
          rows: [{
            invoice_id: '1',
            project_id: '2',
            invoice_number: 'SBL-INV-1',
            total_amount: '100.00',
            balance_amount: '100.00',
            tax_rate: badRate,
            project_code: 'P1',
            project_name: 'N1',
            customer_name: 'C1',
          }],
        };
      };
      await assert.rejects(
        () => financeQueryService.listInvoices({ userId: 1, userRole: 'OWNER' }),
        (err) => err.name === 'FinanceError' && err.statusCode === 500
      );
    }
  });
});
