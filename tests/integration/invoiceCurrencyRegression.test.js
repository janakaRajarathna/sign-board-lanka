'use strict';

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');

const dbPath = path.resolve(__dirname, '../../src/config/database.js');
const financeQueryPath = path.resolve(__dirname, '../../src/services/financeQueryService.js');
const docRenderPath = path.resolve(__dirname, '../../src/services/documentRenderService.js');

const origDb = require.cache[dbPath];
const origQuery = require.cache[financeQueryPath];
const origRender = require.cache[docRenderPath];

let mockQuery = async () => ({ rows: [] });

require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: async (...args) => mockQuery(...args),
    connect: async () => ({ query: async (...args) => mockQuery(...args), release: () => {} }),
  },
};

delete require.cache[financeQueryPath];
delete require.cache[docRenderPath];

const financeQueryService = require('../../src/services/financeQueryService');
const documentRenderService = require('../../src/services/documentRenderService');

const INVOICE_DETAIL_VIEW = path.resolve(__dirname, '../../views/invoices/detail.ejs');

function buildInvoiceRow({
  invoiceCurrency = 'LKR',
  quotationCurrency = 'LKR',
  quotationId = '20',
  quotationNumber = 'SBL-QUO-0001',
} = {}) {
  return {
    invoice_id: '1',
    project_id: '10',
    quotation_id: quotationId,
    invoice_number: 'SBL-INV-TEST-002',
    invoice_date: '2026-12-15',
    invoice_status: invoiceCurrency ? 'ISSUED' : null,
    currency_code: invoiceCurrency,
    subtotal: '45000.00',
    tax_enabled: false,
    tax_name: null,
    tax_rate: '0.0000',
    tax_amount: '0.00',
    total_amount: '45000.00',
    advance_paid: '13500.00',
    balance_amount: '0.00',
    issued_by: '1',
    issued_at: '2026-12-15T10:00:00Z',
    created_at: '2026-12-15T10:00:00Z',
    project_code: 'PRJ-010',
    project_name: 'Main Fascia Sign',
    project_status: 'ACTIVE',
    customer_name: 'Acme Traders',
    quotation_number: quotationNumber,
    quotation_currency_code: quotationCurrency,
    issued_by_name: 'Owner User',
    effective_advance_paid: '13500.00',
    effective_total_paid: '45000.00',
  };
}

function buildPaymentRows(paymentCurrencies = [null, null]) {
  return [
    {
      payment_id: '2',
      payment_number: null,
      payment_type: 'FINAL',
      amount: '31500.00',
      payment_method: 'BANK_TRANSFER',
      payment_date: '2026-12-16T11:00:00Z',
      reference_number: 'BT-002',
      currency_code: paymentCurrencies[1],
      reversal_status: null,
    },
    {
      payment_id: '1',
      payment_number: null,
      payment_type: 'ADVANCE',
      amount: '13500.00',
      payment_method: 'BANK_TRANSFER',
      payment_date: '2026-12-10T09:00:00Z',
      reference_number: 'BT-001',
      currency_code: paymentCurrencies[0],
      reversal_status: null,
    },
  ];
}

describe('Invoice Detail & PDF Currency Regression', () => {
  beforeEach(() => {
    mockQuery = async () => ({ rows: [] });
  });

  after(() => {
    if (origDb) require.cache[dbPath] = origDb;
    if (origQuery) require.cache[financeQueryPath] = origQuery;
    if (origRender) require.cache[docRenderPath] = origRender;
  });

  it('resolves legacy payment NULL currency from parent stored invoice currency on Invoice Detail and A4/PDF HTML', async () => {
    mockQuery = async (sql) => {
      if (sql.includes('FROM public.invoices inv')) {
        return { rows: [buildInvoiceRow({ invoiceCurrency: 'LKR', quotationCurrency: 'LKR' })] };
      }
      if (sql.includes('FROM public.payments p')) {
        return { rows: buildPaymentRows([null, null]) };
      }
      if (sql.includes('FROM public.quotation_items')) {
        return {
          rows: [{ item_name: 'LED Sign', description: null, quantity: '1.00', unit_price: '45000.00', total_price: '45000.00' }],
        };
      }
      return { rows: [] };
    };

    const invoice = await financeQueryService.getInvoiceDetails({ userId: 1, userRole: 'OWNER', invoiceId: 1 });
    assert.equal(invoice.currencyCode, 'LKR');
    assert.equal(invoice.payments.length, 2);
    assert.equal(invoice.payments[0].currencyCode, 'LKR');
    assert.equal(invoice.payments[1].currencyCode, 'LKR');

    const detailHtml = await ejs.renderFile(INVOICE_DETAIL_VIEW, {
      user: { userId: 1, role: 'OWNER', fullName: 'Owner' },
      csrfToken: 'a'.repeat(64),
      invoice,
      flashMessage: null,
    });
    assert.ok(detailHtml.includes('Legacy Payment (ID 2)'));
    assert.ok(detailHtml.includes('Legacy Payment (ID 1)'));
    assert.ok(detailHtml.includes('LKR 31,500.00'));
    assert.ok(detailHtml.includes('LKR 13,500.00'));
    assert.ok(!detailHtml.includes('Unspecified currency'));

    const vm = await documentRenderService.buildInvoiceDocumentViewModel({ userId: 1, role: 'OWNER', invoiceId: 1 });
    const pdfHtml = await documentRenderService.renderDocumentHtml('documents/invoice-a4.ejs', { ...vm, isPdf: true });
    assert.ok(pdfHtml.includes('LKR 45,000.00'));
    assert.ok(pdfHtml.includes('LKR 31,500.00'));
    assert.ok(pdfHtml.includes('LKR 13,500.00'));
    assert.ok(pdfHtml.includes('LKR 0.00'));
    assert.ok(!pdfHtml.includes('Unspecified currency'));
  });

  it('inherits legacy invoice currency from linked accepted quotation (e.g. USD) for both invoice & legacy payments without fabricating LKR', async () => {
    mockQuery = async (sql) => {
      if (sql.includes('FROM public.invoices inv')) {
        return { rows: [buildInvoiceRow({ invoiceCurrency: null, quotationCurrency: 'USD' })] };
      }
      if (sql.includes('FROM public.payments p')) {
        return { rows: buildPaymentRows([null, 'USD']) };
      }
      return { rows: [] };
    };

    const invoice = await financeQueryService.getInvoiceDetails({ userId: 3, userRole: 'ACCOUNTS', invoiceId: 1 });
    assert.equal(invoice.currencyCode, 'USD');
    assert.equal(invoice.storedCurrencyCode, null);
    assert.equal(invoice.payments[0].currencyCode, 'USD');
    assert.equal(invoice.payments[1].currencyCode, 'USD');

    const vm = await documentRenderService.buildInvoiceDocumentViewModel({ userId: 3, role: 'ACCOUNTS', invoiceId: 1 });
    const pdfHtml = await documentRenderService.renderDocumentHtml('documents/invoice-a4.ejs', { ...vm, isPdf: true });
    assert.ok(pdfHtml.includes('USD 45,000.00'));
    assert.ok(pdfHtml.includes('USD 31,500.00'));
    assert.ok(pdfHtml.includes('USD 13,500.00'));
    assert.ok(!pdfHtml.includes('LKR'));
    assert.ok(!pdfHtml.includes('Unspecified currency'));
  });

  it('preserves explicit payment currency when stored and uses explicit Unspecified currency fallback when no reliable currency exists', async () => {
    mockQuery = async (sql) => {
      if (sql.includes('FROM public.invoices inv')) {
        return { rows: [buildInvoiceRow({ invoiceCurrency: null, quotationCurrency: null, quotationId: null, quotationNumber: null })] };
      }
      if (sql.includes('FROM public.payments p')) {
        return { rows: buildPaymentRows([null, 'EUR']) };
      }
      return { rows: [] };
    };

    const invoice = await financeQueryService.getInvoiceDetails({ userId: 1, userRole: 'OWNER', invoiceId: 1 });
    assert.equal(invoice.currencyCode, null);
    assert.equal(invoice.payments[0].currencyCode, 'EUR');
    assert.equal(invoice.payments[1].currencyCode, null);

    const detailHtml = await ejs.renderFile(INVOICE_DETAIL_VIEW, {
      user: { userId: 1, role: 'OWNER', fullName: 'Owner' },
      csrfToken: 'a'.repeat(64),
      invoice,
      flashMessage: null,
    });
    assert.ok(detailHtml.includes('EUR 31,500.00'));
    assert.ok(detailHtml.includes('13,500.00 (Unspecified currency)'));
    assert.ok(!detailHtml.includes('LKR'));

    const vm = await documentRenderService.buildInvoiceDocumentViewModel({ userId: 1, role: 'OWNER', invoiceId: 1 });
    const pdfHtml = await documentRenderService.renderDocumentHtml('documents/invoice-a4.ejs', { ...vm, isPdf: true });
    assert.ok(pdfHtml.includes('EUR 31,500.00'));
    assert.ok(pdfHtml.includes('13,500.00 (Unspecified currency)'));
    assert.ok(!pdfHtml.includes('LKR'));
  });
});
