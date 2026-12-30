'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

// Stub database pool so unit tests never touch PostgreSQL or Live DB
const dbModulePath = require.resolve('../../src/config/database');
require.cache[dbModulePath] = {
  id: dbModulePath,
  filename: dbModulePath,
  loaded: true,
  exports: {
    query: async () => ({ rows: [] }),
    connect: async () => { throw new Error('Unexpected DB connect in unit test'); },
  },
};

const { renderDocumentHtml } = require('../../src/services/documentRenderService');

describe('documentRenderService (shared A4 templates)', () => {
  const branding = {
    companyName: 'Sign Board Lanka',
    companyAddress: 'Colombo, Sri Lanka',
    companyPhone: '+94 11 000 0000',
    companyEmail: 'info@signboard.example',
    companyTaxId: 'TIN-12345',
    logoDataUrl: null,
    isSnapshot: true,
  };

  const customer = {
    fullName: '<script>alert("xss")</script> Acme Corp',
    email: 'buyer@acme.example',
    phone: '0771234567',
    address: '123 Main St',
  };

  it('renders quotation-a4.ejs consistently for preview & PDF with XSS escaping and no internal budget leak', async () => {
    const vm = {
      documentType: 'QUOTATION',
      documentTitle: 'Quotation SBL-QUO-0001',
      filename: 'quotation-SBL-QUO-0001.pdf',
      branding,
      customer,
      quotation: {
        quotationNumber: 'SBL-QUO-0001',
        projectCode: 'PRJ-1',
        projectName: 'Main Signboard',
        versionNumber: 2,
        status: 'SENT',
        quotationDate: '01 Dec 2026',
        validUntil: '15 Dec 2026',
        currencyCode: 'LKR',
        taxEnabled: true,
        taxName: 'VAT',
        taxRateFormatted: '18',
        subtotalFormatted: 'LKR 100,000.00',
        taxAmountFormatted: 'LKR 18,000.00',
        totalAmountFormatted: 'LKR 118,000.00',
        quotationNotes: '50% advance required.',
        items: [
          {
            itemName: 'LED Channel Letter',
            description: 'Acrylic face',
            quantity: '2.00',
            unitPriceFormatted: 'LKR 50,000.00',
            totalPriceFormatted: 'LKR 100,000.00',
          },
        ],
      },
      generatedAt: '23 Dec 2026, 09:00 AM',
    };

    const previewHtml = await renderDocumentHtml('documents/quotation-a4.ejs', { ...vm, isPdf: false });
    const pdfHtml = await renderDocumentHtml('documents/quotation-a4.ejs', { ...vm, isPdf: true });

    assert.ok(previewHtml.includes('toolbar'));
    assert.ok(!pdfHtml.includes('class="toolbar"'));
    assert.ok(!pdfHtml.includes('[object Promise]'));
    assert.ok(pdfHtml.includes('<style>'));
    assert.ok(pdfHtml.includes('class="doc-header"'));
    assert.ok(pdfHtml.includes('class="kv-table"'));
    assert.ok(pdfHtml.includes('class="totals-table"'));
    assert.ok(pdfHtml.includes('&lt;script&gt;alert('));
    assert.ok(!pdfHtml.includes('<script>'));
    assert.ok(pdfHtml.includes('LKR 118,000.00'));
    const bodyText = pdfHtml
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]*>/g, ' ')
      .toLowerCase();
    assert.ok(!bodyText.includes('budget_id'));
    assert.ok(!bodyText.includes('margin'));
  });

  it('renders invoice-a4.ejs with legacy payment reference, unspecified currency, and balance warning', async () => {
    const vm = {
      documentType: 'INVOICE',
      documentTitle: 'Invoice SBL-INV-TEST-002',
      filename: 'invoice-SBL-INV-TEST-002.pdf',
      branding,
      customer,
      invoice: {
        invoiceNumber: 'SBL-INV-TEST-002',
        quotationNumber: 'QT-1',
        projectCode: 'PRJ-LEGACY',
        projectName: 'Legacy Sign',
        invoiceDate: '10 Jan 2026',
        invoiceStatus: 'LEGACY',
        currencyCode: null,
        taxEnabled: false,
        taxName: 'Tax',
        taxRateFormatted: null,
        subtotalFormatted: '50,000.00 (Unspecified currency)',
        taxAmountFormatted: '0.00 (Unspecified currency)',
        totalAmountFormatted: '50,000.00 (Unspecified currency)',
        effectiveAdvancePaidFormatted: '15,000.00 (Unspecified currency)',
        effectiveTotalPaidFormatted: '15,000.00 (Unspecified currency)',
        balanceAmountFormatted: '35,000.00 (Unspecified currency)',
        balanceIntegrityValid: false,
        balanceIntegrityWarning: 'Stored balance mismatch detected',
        issuedByName: 'Owner',
        items: [],
        itemsSourceNote: null,
        payments: [
          {
            referenceLabel: 'Legacy Payment (ID 7)',
            paymentType: 'ADVANCE',
            paymentMethod: 'CASH',
            paymentDate: '05 Jan 2026',
            amountFormatted: '15,000.00 (Unspecified currency)',
            reversalStatus: 'REJECTED',
          },
        ],
      },
      generatedAt: '23 Dec 2026, 09:00 AM',
    };

    const html = await renderDocumentHtml('documents/invoice-a4.ejs', { ...vm, isPdf: true });
    assert.ok(html.includes('Legacy Payment (ID 7)'));
    assert.ok(html.includes('Unspecified currency'));
    assert.ok(!html.includes('LKR'));
    assert.ok(html.includes('Stored balance mismatch detected'));
    assert.ok(html.includes('REVERSAL REJECTED'));
  });

  it('renders design-a4.ejs cleanly without external resources', async () => {
    const html = await renderDocumentHtml('documents/design-a4.ejs', {
      documentType: 'DESIGN',
      documentTitle: 'Design Sheet — PRJ-1 v1',
      filename: 'design-PRJ-1-v1.pdf',
      branding,
      customer,
      design: {
        designId: '10',
        projectCode: 'PRJ-1',
        projectName: 'Storefront Banner',
        versionNumber: 1,
        approvalStatus: 'PENDING',
        statusLabel: 'Pending Review',
        originalFilename: 'artwork.pdf',
        mimeType: 'application/pdf',
        designNotes: 'Check brand colors.',
        revisionReason: null,
        createdByName: 'PM User',
        createdAt: '23 Dec 2026, 09:00 AM',
        approvedByName: null,
        approvedAt: null,
        rejectedByName: null,
        rejectedAt: null,
        imageDataUrl: null,
      },
      generatedAt: '23 Dec 2026, 09:00 AM',
      isPdf: true,
    });

    assert.ok(html.includes('Storefront Banner'));
    assert.ok(html.includes('Check brand colors.'));
    assert.ok(!html.includes('https://'));
    assert.ok(!html.includes('http://'));
  });
});
